import type { ChildProcess } from 'node:child_process';
import net from 'node:net';
import type { PortForwardInfo } from '@stelaxis/plugin-sdk';
import type { SlotLock } from './accountStore.js';
import { assertAccountId } from './validators.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet, type WslHostKeepalive } from './wslHost.js';
import { runWslScript, shellQuote } from './wslTransport.js';

export const RESERVED_VM_PORT = 8080;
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
if [ -z "$STELAXIS_PY" ]; then
  echo "[stelaxis] colab python not found" >&2
  exit 3
fi
STATE=${stateExpr}
GUARD_PY=${shellQuote(opts.proxyGuardWslPath)}
SESS_NAME=${shellQuote(opts.sessionName)}
if [ ! -f "$STATE" ] || ! "$STELAXIS_PY" -c 'import json,sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    ok = isinstance(d, dict) and (sys.argv[2] in d or (isinstance(d.get("sessions"), dict) and sys.argv[2] in d["sessions"]))
except Exception:
    ok = False
sys.exit(0 if ok else 1)' "$STATE" "$SESS_NAME"; then
  echo "[stelaxis] session not in state file" >&2
  exit 4
fi
if [ ! -f "$HOME/.ssh/id_ed25519.pub" ] && [ ! -f "$HOME/.ssh/id_ecdsa.pub" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  ssh-keygen -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519" >/dev/null 2>&1
fi
# POSIX single-quote helper (avoids bash-only $'...' on non-ASCII paths like D:\\云端 for /bin/sh ProxyCommand)
sq() { printf "'%s'" "\${1//\\'/\\'\\\\\\'\\'}"; }
RAW_PROXY="PYTHONSAFEPATH=1 $(sq "$STELAXIS_PY") $(sq "$GUARD_PY") --config $(sq "$STATE") ssh --proxy-mode${forceFlag} -s $(sq "$SESS_NAME")"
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

export function isLocalTcpOpen(port: number, timeoutMs = 400): Promise<boolean> {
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

export interface ManagedTunnel {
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
