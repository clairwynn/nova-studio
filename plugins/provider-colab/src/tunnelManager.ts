import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import type { PortForwardInfo } from '@nova/plugin-sdk';
import type { SlotLock } from './accountStore.js';
import { assertAccountId, assertOptionalHealthPath } from './validators.js';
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
  proxyUrl?: string;
  forceSshSlot?: boolean;
}): string {
  const safeAccountId = assertAccountId(opts.accountId);
  const stateExpr = buildAccountStatePathExpr(safeAccountId);
  const forceFlag = opts.forceSshSlot ? ' --force' : '';
  return `set -euo pipefail
${buildColabResolveSnippet(opts.colabPath, opts.pythonPath, opts.proxyUrl)}
if [ -z "$NOVA_PY" ]; then
  echo "[nova-studio] colab python not found" >&2
  exit 3
fi
STATE=${stateExpr}
GUARD_PY=${shellQuote(opts.proxyGuardWslPath)}
SESS_NAME=${shellQuote(opts.sessionName)}
if [ ! -f "$STATE" ] || ! "$NOVA_PY" -c 'import json,sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    ok = isinstance(d, dict) and (sys.argv[2] in d or (isinstance(d.get("sessions"), dict) and sys.argv[2] in d["sessions"]))
except Exception:
    ok = False
sys.exit(0 if ok else 1)' "$STATE" "$SESS_NAME"; then
  echo "[nova-studio] session not in state file" >&2
  exit 4
fi
if [ ! -f "$HOME/.ssh/id_ed25519.pub" ] && [ ! -f "$HOME/.ssh/id_ecdsa.pub" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  ssh-keygen -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519" >/dev/null 2>&1
fi
# POSIX single-quote helper (avoids bash-only $'...' on non-ASCII paths like D:\\云端 for /bin/sh ProxyCommand)
sq() { printf "'%s'" "\${1//\\'/\\'\\\\\\'\\'}"; }
RAW_PROXY="PYTHONSAFEPATH=1 $(sq "$NOVA_PY") $(sq "$GUARD_PY") --config $(sq "$STATE") ssh --proxy-mode${forceFlag} -s $(sq "$SESS_NAME")"
# OpenSSH expands % tokens inside ProxyCommand; escape literal % to %%
PROXY_CMD="\${RAW_PROXY//%/%%}"
# Duplicate stdin to FD 3 so the background orphan guard inherits the real parent pipe.
exec 3<&0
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
  root@colab-runtime </dev/null &
SSH_PID=$!
( cat <&3 >/dev/null 2>&1; kill -TERM "$SSH_PID" 2>/dev/null || true; sleep 1; kill -KILL "$SSH_PID" 2>/dev/null || true ) &
MON_PID=$!
exec 3<&-
RC=0
wait "$SSH_PID" || RC=$?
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
  hasConnectedOnce: boolean;
  healthTimer?: ReturnType<typeof setInterval>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  busy429Count: number;
  quickFailCount: number;
  attempt: number;
  forceNext429: boolean;
}

export interface TunnelManagerDeps {
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  getProxyUrl?: () => string;
  slotLock?: SlotLock;
  keepalive: WslHostKeepalive;
  onChange: () => void;
}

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
    const proxyGuardWsl = winPathToWsl(path.join(this.deps.pluginRootDir, 'scripts', 'nova_proxy_guard.py'));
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
    this.deps.onChange();
    // Wait briefly for WSL's background ssh process (FD-3 monitor) to release the local port
    const releaseDeadline = Date.now() + 1_500;
    while (Date.now() < releaseDeadline) {
      if (!(await isLocalTcpOpen(localPort, 120))) break;
      await new Promise((r) => setTimeout(r, 120));
    }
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
