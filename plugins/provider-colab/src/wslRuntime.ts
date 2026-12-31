import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { assertAccountId } from './validators.js';
import type { ProxyMode } from './wslProxyBridge.js';
import { shellQuote } from './wslTransport.js';

export type CliInstallMethod = 'uv' | 'uv_install' | 'pip_user';

export type PatchState = 'active' | 'legacy_active' | 'degraded';

export interface PatchItemReport {
  name: string;
  label: string;
  status: string;
  statusLabel: string;
  impact: string;
}

export interface PatchCommands {
  apply: string;
  rollback: string;
  syncDeps?: string;
}

export interface EnvironmentReport {
  patchState?: PatchState;
  patchVersions?: { cli: string | null; kernel: string | null; requiredKernel: string | null };
  patchDependencyMismatch?: boolean;
  patchItems?: PatchItemReport[];
  patchCommands?: PatchCommands;
  wslOk: boolean;
  wslDistro: string;
  distros: string[];
  shellToolsOk: boolean;
  shellToolsDetail: string;
  cliOk: boolean;
  cliVersion: string | null;
  cliPath: string | null;
  pythonPath: string | null;
  cliVersionSupported: boolean;
  patchOk: boolean;
  patchDegraded: boolean;
  patchSummary: string;
  networkOk: boolean;
  proxyMode: ProxyMode;
  networkDetail: string;
  uvAvailable: boolean;
  pipAvailable: boolean;
}

const MIN_CLI_VERSION: [number, number, number] = [0, 8, 1];

export function parseSemverTuple(raw: string): [number, number, number] | null {
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isCliVersionSupported(raw: string | null): boolean {
  if (!raw) return false;
  const v = parseSemverTuple(raw);
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i]! > MIN_CLI_VERSION[i]!) return true;
    if (v[i]! < MIN_CLI_VERSION[i]!) return false;
  }
  return true;
}

export function buildAccountStatePathExpr(accountId: string): string {
  const safeId = assertAccountId(accountId);
  return `"\${XDG_DATA_HOME:-$HOME/.local/share}/stelaxis-candidate31/accounts/${safeId}/sessions.json"`;
}

export function buildColabResolveSnippet(colabPath?: string, pythonPath?: string, proxyUrl?: string): string {
  const customColab = colabPath?.trim() ? shellQuote(colabPath.trim()) : '""';
  const customPy = pythonPath?.trim() ? shellQuote(pythonPath.trim()) : '""';
  const customProxy = proxyUrl?.trim() ? shellQuote(proxyUrl.trim()) : '""';
  return `
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
STELAXIS_PROXY=${customProxy}
if [ -n "$STELAXIS_PROXY" ]; then
  export HTTP_PROXY="$STELAXIS_PROXY" HTTPS_PROXY="$STELAXIS_PROXY" ALL_PROXY="$STELAXIS_PROXY" http_proxy="$STELAXIS_PROXY" https_proxy="$STELAXIS_PROXY" all_proxy="$STELAXIS_PROXY"
fi
STELAXIS_COLAB=${customColab}
if [ -z "$STELAXIS_COLAB" ]; then
  STELAXIS_COLAB="$(command -v colab 2>/dev/null || true)"
fi
STELAXIS_PY=${customPy}
if [ -z "$STELAXIS_PY" ] && [ -n "$STELAXIS_COLAB" ] && [ -f "$STELAXIS_COLAB" ]; then
  SHEBANG="$(head -n 1 "$STELAXIS_COLAB" | sed 's/^#![[:space:]]*//; s/\\r$//')"
  case "$SHEBANG" in
    "/usr/bin/env "*)
      ENV_REST="\${SHEBANG#/usr/bin/env }"
      ENV_REST="\${ENV_REST#-S }"
      ENV_BIN="\${ENV_REST%% *}"
      STELAXIS_PY="$(command -v "$ENV_BIN" 2>/dev/null || true)"
      ;;
    "/bin/sh"*|"/usr/bin/sh"*)
      # Handle uv/pip #!/bin/sh + '''exec' trampoline scripts for long/spaced venv paths
      EXEC_LINE="$(head -n 5 "$STELAXIS_COLAB" | grep -m 1 "'''exec'" || true)"
      STELAXIS_PY="$(printf '%s' "$EXEC_LINE" | sed -n "s/.*'''exec' '\\([^']*\\)'.*/\\1/p")"
      if [ -z "$STELAXIS_PY" ]; then STELAXIS_PY="$(command -v python3 2>/dev/null || true)"; fi
      ;;
    *)
      if [ -x "$SHEBANG" ]; then
        STELAXIS_PY="$SHEBANG"
      else
        STELAXIS_PY="\${SHEBANG%% *}"
      fi
      ;;
  esac
fi
`.trim();
}

/**
 * Keeps one idle WSL process open so the distro and its D-Bus SecretService session
 * stay alive and unlocked across consecutive Stelaxis operations.
 */
export class WslHostKeepalive {
  private child: ChildProcess | null = null;
  private activeDistro: string | null = null;
  private readyPromise: Promise<void> | null = null;

  async ensure(distro: string): Promise<void> {
    if (this.child && !this.child.killed && this.child.exitCode === null && this.activeDistro === distro) {
      return this.readyPromise ?? Promise.resolve();
    }
    this.stop();
    this.activeDistro = distro;
    const boot = `
BUS="/run/user/$(id -u)/bus"
if [ -z "\${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "$BUS" ]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$BUS"
fi
echo "__STELAXIS_KEEPALIVE_READY__"
exec cat >/dev/null
`.trim();
    const b64 = Buffer.from(boot, 'utf8').toString('base64');
    const child = spawn(
      'wsl.exe',
      ['-d', distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, WSL_UTF8: '1' } },
    );
    this.child = child;
    child.stdin?.on('error', () => {});
    child.on('error', () => {
      if (this.child === child) {
        this.child = null;
        this.readyPromise = null;
      }
    });
    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.readyPromise = null;
      }
    });
    this.readyPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 6_000);
      let buf = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('__STELAXIS_KEEPALIVE_READY__')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('error', () => {
        clearTimeout(timer);
        resolve();
      });
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.readyPromise;
  }

  stop(): void {
    if (this.child) {
      try {
        this.child.stdin?.end();
        this.child.kill();
      } catch {
        // ignore
      }
      this.child = null;
      this.readyPromise = null;
      this.activeDistro = null;
    }
  }
}

export function filterUsableWslDistros(names: string[]): string[] {
  return names.filter((n) => !/^docker-desktop(-data)?$/i.test(n.trim()));
}

export function listWslDistros(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(
      'wsl.exe',
      ['-l', '-q'],
      { timeout: 8_000, windowsHide: true, encoding: 'buffer' },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        // wsl.exe -l -q outputs UTF-16LE on Windows
        const text = stdout.includes(0) ? stdout.toString('utf16le') : stdout.toString('utf8');
        const names = text
          .replace(/\uFEFF/g, '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        resolve(filterUsableWslDistros(names));
      },
    );
  });
}
