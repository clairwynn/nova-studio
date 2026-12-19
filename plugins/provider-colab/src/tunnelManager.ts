import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import type { PortForwardInfo } from '@nova/plugin-sdk';
import { buildAccountStatePathExpr, buildColabResolveSnippet, type WslHostKeepalive } from './wslHost.js';
import { runWslScript, shellQuote, stripAnsi, winPathToWsl } from './wslTransport.js';

export const RESERVED_VM_PORT = 8080;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_BUSY_429 = 5;
const MAX_QUICK_FAILS = 8;

export function validateTunnelPorts(localPort: number, remotePort: number): { ok: boolean; error?: string } {
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    return { ok: false, error: '本地端口必须是 1-65535 之间的整数' };
  }
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    return { ok: false, error: '云端端口必须是 1-65535 之间的整数' };
  }
  if (remotePort === RESERVED_VM_PORT) {
    return { ok: false, error: '云端端口 8080 为 Colab 内部保留端口，禁止转发' };
  }
  return { ok: true };
}

export function buildSshTunnelScript(opts: {
  sessionName: string;
  accountId: string;
  localPort: number;
  remotePort: number;
  proxyGuardWslPath: string;
  colabPath?: string;
  pythonPath?: string;
}): string {
  const stateExpr = buildAccountStatePathExpr(opts.accountId);
  return `set -euo pipefail
${buildColabResolveSnippet(opts.colabPath, opts.pythonPath)}
STATE=${stateExpr}
if [ ! -f "$STATE" ] || ! grep -q -- ${shellQuote(opts.sessionName)} "$STATE"; then
  echo "[nova-studio] session not in state file" >&2
  exit 4
fi
if [ ! -f "$HOME/.ssh/id_ed25519.pub" ] && [ ! -f "$HOME/.ssh/id_ecdsa.pub" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  ssh-keygen -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519" >/dev/null 2>&1
fi
PROXY_CMD="$NOVA_PY -P ${shellQuote(opts.proxyGuardWslPath)} --config $STATE ssh --proxy-mode -s ${shellQuote(opts.sessionName)}"
# FD-3 EOF orphan guard: if parent Node/wsl dies, immediately kill ssh so Colab SSH slot is released
ssh -N -T -F /dev/null \\
  -o ExitOnForwardFailure=yes \\
  -o ServerAliveInterval=30 \\
  -o ServerAliveCountMax=3 \\
  -o StrictHostKeyChecking=no \\
  -o UserKnownHostsFile=/dev/null \\
  -o LogLevel=ERROR \\
  -o BatchMode=yes \\
  -o ConnectTimeout=60 \\
  -o "ProxyCommand=$PROXY_CMD" \\
  -L 127.0.0.1:${opts.localPort}:127.0.0.1:${opts.remotePort} \\
  root@colab-runtime &
SSH_PID=$!
( cat >/dev/null 2>&1; kill -TERM "$SSH_PID" 2>/dev/null || true; sleep 1; kill -KILL "$SSH_PID" 2>/dev/null || true ) &
MON_PID=$!
wait "$SSH_PID"
RC=$?
kill "$MON_PID" 2>/dev/null || true
exit "$RC"`;
}

function isLocalTcpOpen(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

interface ManagedTunnel {
  info: PortForwardInfo;
  child: ChildProcess | null;
  closed: boolean;
  healthTimer?: ReturnType<typeof setInterval>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  busy429Count: number;
  quickFailCount: number;
  attempt: number;
}

export interface TunnelManagerDeps {
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  keepalive: WslHostKeepalive;
  onChange: () => void;
}

export class ColabTunnelManager {
  private readonly tunnels = new Map<number, ManagedTunnel>();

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
      accountId: opts.accountId,
      url: `http://127.0.0.1:${opts.localPort}`,
      healthPath: opts.healthPath?.trim() || undefined,
      health: 'unknown',
      state: 'starting',
    };
    const entry: ManagedTunnel = {
      info,
      child: null,
      closed: false,
      busy429Count: 0,
      quickFailCount: 0,
      attempt: 0,
    };
    this.tunnels.set(opts.localPort, entry);
    this.spawnTunnelProcess(entry);
    this.deps.onChange();

    // Wait up to 45s for local port to open (or early fatal error)
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (entry.closed || entry.info.state === 'error') {
        throw new Error(entry.info.error || `建立端口转发 ${opts.localPort} 失败`);
      }
      if (await isLocalTcpOpen(opts.localPort, 300)) {
        entry.info.state = 'up';
        entry.info.error = undefined;
        this.startHealthProbe(entry);
        this.deps.onChange();
        return { ...entry.info };
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    await this.close(opts.localPort);
    throw new Error(`等待本地转发端口 ${opts.localPort} 就绪超时`);
  }

  private spawnTunnelProcess(entry: ManagedTunnel): void {
    if (entry.closed) return;
    const proxyGuardWsl = winPathToWsl(path.join(this.deps.pluginRootDir, 'scripts', 'nova_proxy_guard.py'));
    const script = buildSshTunnelScript({
      sessionName: entry.info.sessionName,
      accountId: entry.info.accountId || '',
      localPort: entry.info.localPort,
      remotePort: entry.info.remotePort,
      proxyGuardWslPath: proxyGuardWsl,
      colabPath: this.deps.getColabPath(),
      pythonPath: this.deps.getPythonPath(),
    });
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    const startedAt = Date.now();
    const child = spawn(
      'wsl.exe',
      ['-d', this.deps.getDistro(), '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
      { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
    );
    entry.child = child;

    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 16_384) stderrBuf += stripAnsi(chunk.toString('utf8'));
    });

    child.once('exit', (code) => {
      if (entry.child === child) entry.child = null;
      if (entry.closed) return;
      const aliveMs = Date.now() - startedAt;
      const fatal =
        code === 3 ||
        code === 4 ||
        /refused to create a runtime|session not in state|unsupported colab CLI|port forwarding failed/i.test(stderrBuf);
      if (fatal) {
        entry.info.state = 'error';
        entry.info.error = stderrBuf.trim().slice(-240) || `隧道异常退出（code ${code}）`;
        this.deps.onChange();
        return;
      }
      if (/429|too many|busy/i.test(stderrBuf)) entry.busy429Count++;
      else entry.busy429Count = 0;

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
      entry.reconnectTimer = setTimeout(() => this.spawnTunnelProcess(entry), delay);
    });
  }

  private startHealthProbe(entry: ManagedTunnel): void {
    if (entry.healthTimer) clearInterval(entry.healthTimer);
    if (!entry.info.healthPath) return;
    const probe = async () => {
      if (entry.closed || entry.info.state !== 'up') return;
      try {
        const res = await fetch(`http://127.0.0.1:${entry.info.localPort}${entry.info.healthPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        entry.info.health = res.status < 500 ? 'healthy' : 'unhealthy';
      } catch {
        entry.info.health = 'unhealthy';
      }
      this.deps.onChange();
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
    if (entry.child) {
      try {
        entry.child.stdin?.end();
        entry.child.kill();
      } catch {
        // ignore
      }
      entry.child = null;
    }
    this.tunnels.delete(localPort);
    this.deps.onChange();
  }

  async closeForSession(sessionName: string): Promise<void> {
    const ports = Array.from(this.tunnels.values())
      .filter((t) => t.info.sessionName === sessionName)
      .map((t) => t.info.localPort);
    for (const p of ports) await this.close(p);
  }

  async closeAll(): Promise<void> {
    for (const p of Array.from(this.tunnels.keys())) {
      await this.close(p);
    }
  }
}

export async function ensureSshKeyInWsl(distro: string): Promise<boolean> {
  const r = await runWslScript(
    distro,
    `if [ ! -f "$HOME/.ssh/id_ed25519.pub" ] && [ ! -f "$HOME/.ssh/id_ecdsa.pub" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  ssh-keygen -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519" >/dev/null 2>&1
fi
ls -1 "$HOME/.ssh/"id_*.pub`,
    { timeoutMs: 12_000 },
  );
  return r.ok;
}
