import { notifyProvisionObserver } from './provisionObserver.js';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { PortForwardInfo } from '@stelaxis/plugin-sdk';
import { assertAccountId, assertOptionalHealthPath } from './validators.js';
import { stripAnsi, winPathToWsl } from './wslTransport.js';
import { buildSshTunnelScript, isLocalTcpOpen, validateTunnelPorts, type ManagedTunnel, type TunnelManagerDeps } from './tunnelSetup.js';
export { buildSshTunnelScript, ensureSshKeyInWsl, RESERVED_VM_PORT, validateTunnelPorts, type TunnelManagerDeps } from './tunnelSetup.js';

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_BUSY_429 = 5;
const MAX_QUICK_FAILS = 8;

export class ColabTunnelManager {
  private readonly tunnels = new Map<number, ManagedTunnel>();
  private readonly openingPorts = new Set<number>();

  constructor(private readonly deps: TunnelManagerDeps) {}

  list(): PortForwardInfo[] {
    return Array.from(this.tunnels.values()).map((t) => ({ ...t.info }));
  }

  async open(opts: {
    sessionName: string;
    accountId: string;
    remotePort: number;
    localPort: number;
    healthPath?: string;
  }): Promise<PortForwardInfo> {
    const check = validateTunnelPorts(opts.localPort, opts.remotePort);
    if (!check.ok) throw new Error(check.error);
    const safeAccountId = assertAccountId(opts.accountId);
    const safeHealthPath = assertOptionalHealthPath(opts.healthPath);

    if (this.openingPorts.has(opts.localPort)) {
      throw new Error(`本机端口 ${opts.localPort} 正在建立转发中，请勿重复提交`);
    }
    this.openingPorts.add(opts.localPort);
    try {
      if (this.tunnels.has(opts.localPort)) {
        await this.close(opts.localPort);
      }
      if (await isLocalTcpOpen(opts.localPort, 250)) {
        throw new Error(`本机端口 ${opts.localPort} 已被其他进程占用`);
      }

      await this.deps.keepalive.ensure(this.deps.getDistro());
      const info: PortForwardInfo = {
        id: `tun-${opts.localPort}`,
        localPort: opts.localPort,
        remotePort: opts.remotePort,
        sessionName: opts.sessionName,
        accountId: safeAccountId,
        url: `http://127.0.0.1:${opts.localPort}`,
        healthPath: safeHealthPath,
        health: 'unknown',
        state: 'starting',
      };
      const entry: ManagedTunnel = {
        info,
        child: null,
        closed: false,
        hasConnectedOnce: false,
        busy429Count: 0,
        quickFailCount: 0,
        attempt: 0,
        forceNext429: false,
      };
      this.tunnels.set(opts.localPort, entry);

      const handshake = async (): Promise<PortForwardInfo> => {
        this.spawnTunnelProcess(entry, false);
        this.deps.onChange();

        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          if (entry.closed || entry.info.state === 'error') {
            const msg = entry.info.error || `建立端口转发 ${opts.localPort} 失败`;
            if (this.tunnels.get(opts.localPort) === entry) await this.close(opts.localPort);
            throw new Error(msg);
          }
          if (await isLocalTcpOpen(opts.localPort, 300)) {
            entry.hasConnectedOnce = true;
            entry.info.state = 'up';
            entry.info.error = undefined;
            this.startHealthProbe(entry);
            this.deps.onChange();
            return { ...entry.info };
          }
          await new Promise((r) => setTimeout(r, 400));
        }

        if (this.tunnels.get(opts.localPort) === entry) await this.close(opts.localPort);
        throw new Error(`等待本地转发端口 ${opts.localPort} 就绪超时`);
      };

      return await (this.deps.slotLock ? this.deps.slotLock.acquireRead(handshake) : handshake());
    } finally {
      this.openingPorts.delete(opts.localPort);
    }
  }

  private spawnTunnelProcess(entry: ManagedTunnel, isReconnect: boolean): void {
    if (entry.closed) return;
    const proxyGuardWsl = winPathToWsl(path.join(this.deps.pluginRootDir, 'scripts', 'stelaxis_proxy_guard.py'));
    const script = buildSshTunnelScript({
      sessionName: entry.info.sessionName,
      accountId: entry.info.accountId || '',
      localPort: entry.info.localPort,
      remotePort: entry.info.remotePort,
      proxyGuardWslPath: proxyGuardWsl,
      colabPath: this.deps.getColabPath(),
      pythonPath: this.deps.getPythonPath(),
      proxyUrl: this.deps.getProxyUrl?.(),
      forceSshSlot: entry.forceNext429,
    });
    entry.forceNext429 = false;
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    const startedAt = Date.now();
    const child = spawn(
      'wsl.exe',
      ['-d', this.deps.getDistro(), '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
      { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
    );
    entry.child = child;
    child.stdin?.on('error', () => {});

    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 16_384) stderrBuf += stripAnsi(chunk.toString('utf8'));
    });

    if (isReconnect) {
      void this.watchReconnectReady(entry, child);
    }

    child.once('error', (err) => {
      if (entry.child === child) entry.child = null;
      if (entry.closed) return;
      entry.info.state = 'error';
      entry.info.error = `启动 WSL 隧道失败：${err.message}`;
      this.deps.onChange();
    });

    child.once('exit', (code) => {
      if (entry.child === child) entry.child = null;
      if (entry.healthTimer) {
        clearInterval(entry.healthTimer);
        entry.healthTimer = undefined;
      }
      if (entry.closed) return;
      const aliveMs = Date.now() - startedAt;
      if (aliveMs >= 30_000) {
        entry.attempt = 0;
        entry.quickFailCount = 0;
        entry.busy429Count = 0;
      }
      const fatal =
        code === 3 ||
        code === 4 ||
        /refused to create a runtime|session not in state|unsupported colab CLI|port forwarding failed|Could not request local forwarding|Address already in use/i.test(
          stderrBuf,
        );
      if (fatal) {
        entry.info.state = 'error';
        entry.info.error = stderrBuf.trim().slice(-240) || `隧道异常退出（code ${code}）`;
        this.deps.onChange();
        return;
      }
      const is429 = /429|too many|busy/i.test(stderrBuf);
      if (is429) {
        entry.busy429Count++;
        entry.forceNext429 = true;
      } else {
        entry.busy429Count = 0;
      }

      // If initial handshake has never succeeded and this is not a transient 429 retry, fail fast with real SSH error
      if (!entry.hasConnectedOnce && (!is429 || entry.busy429Count > 2)) {
        entry.info.state = 'error';
        entry.info.error = stderrBuf.trim().slice(-240) || `SSH 隧道建立失败（code ${code}）`;
        this.deps.onChange();
        return;
      }

      if (aliveMs < 10_000) entry.quickFailCount++;
      else entry.quickFailCount = 0;

      if (entry.busy429Count >= MAX_BUSY_429 || entry.quickFailCount >= MAX_QUICK_FAILS) {
        entry.info.state = 'error';
        entry.info.error = stderrBuf.trim().slice(-200) || '隧道多次重连失败，已停止自动重连';
        this.deps.onChange();
        return;
      }

      const delay = BACKOFF_MS[Math.min(entry.attempt, BACKOFF_MS.length - 1)]!;
      entry.attempt++;
      entry.info.state = 'reconnecting';
      entry.info.health = 'unknown';
      this.deps.onChange();
      entry.reconnectTimer = setTimeout(() => this.spawnTunnelProcess(entry, true), delay);
    });
  }

  private async watchReconnectReady(entry: ManagedTunnel, child: ChildProcess): Promise<void> {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (entry.closed || entry.child !== child) return;
      if (await isLocalTcpOpen(entry.info.localPort, 300)) {
        if (entry.closed || entry.child !== child) return;
        entry.info.state = 'up';
        entry.info.error = undefined;
        this.startHealthProbe(entry);
        this.deps.onChange();
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // Handshake stalled during reconnect: kill child so exit handler drives backoff retry
    if (!entry.closed && entry.child === child) {
      try {
        child.stdin?.end();
        child.kill();
      } catch {
        // ignore
      }
    }
  }

  private startHealthProbe(entry: ManagedTunnel): void {
    if (entry.healthTimer) clearInterval(entry.healthTimer);
    if (!entry.info.healthPath) return;
    const probe = async () => {
      if (entry.closed || entry.info.state !== 'up') return;
      const prevHealth = entry.info.health;
      try {
        const res = await fetch(`http://127.0.0.1:${entry.info.localPort}${entry.info.healthPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        entry.info.health = res.status < 500 ? 'healthy' : 'unhealthy';
      } catch {
        entry.info.health = 'unhealthy';
      }
      if (entry.info.health !== prevHealth) {
        this.deps.onChange();
      }
    };
    void probe();
    entry.healthTimer = setInterval(() => void probe(), 15_000);
  }

  async close(localPort: number): Promise<void> {
    const entry = this.tunnels.get(localPort);
    if (!entry) return;
    entry.closed = true;
    if (entry.healthTimer) clearInterval(entry.healthTimer);
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    const child = entry.child;
    if (child) {
      try {
        child.stdin?.end();
        child.kill();
      } catch {
        // ignore
      }
      entry.child = null;
    }
    this.tunnels.delete(localPort);
    notifyProvisionObserver(() => this.deps.onChange());
    // Wait briefly for WSL's background ssh process (FD-3 monitor) to release the local port
    const releaseDeadline = Date.now() + 1_500;
    while (Date.now() < releaseDeadline) {
      if (!(await isLocalTcpOpen(localPort, 120))) break;
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  async closeForSession(sessionName: string, accountId: string): Promise<void> {
    const matched = [...this.tunnels.values()].filter(t => t.info.sessionName === sessionName && t.info.accountId === accountId);
    for (const tunnel of matched) {
      if (this.tunnels.get(tunnel.info.localPort) === tunnel) await this.close(tunnel.info.localPort);
    }
  }

  async closeAll(): Promise<void> {
    for (const p of Array.from(this.tunnels.keys())) {
      await this.close(p);
    }
  }
}
