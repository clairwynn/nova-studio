import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { assertAccountId } from './validators.js';
import { runWslScript, shellQuote, stripAnsi, winPathToWsl } from './wslTransport.js';

export type CliInstallMethod = 'uv' | 'uv_install' | 'pip_user';

export interface EnvironmentReport {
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
  patchSummary: string;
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
  return `"\${XDG_DATA_HOME:-$HOME/.local/share}/nova-studio/accounts/${safeId}/sessions.json"`;
}

export function buildColabResolveSnippet(colabPath?: string, pythonPath?: string, proxyUrl?: string): string {
  const customColab = colabPath?.trim() ? shellQuote(colabPath.trim()) : '""';
  const customPy = pythonPath?.trim() ? shellQuote(pythonPath.trim()) : '""';
  const customProxy = proxyUrl?.trim() ? shellQuote(proxyUrl.trim()) : '""';
  return `
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
NOVA_PROXY=${customProxy}
if [ -n "$NOVA_PROXY" ]; then
  export HTTP_PROXY="$NOVA_PROXY" HTTPS_PROXY="$NOVA_PROXY" ALL_PROXY="$NOVA_PROXY" http_proxy="$NOVA_PROXY" https_proxy="$NOVA_PROXY" all_proxy="$NOVA_PROXY"
fi
NOVA_COLAB=${customColab}
if [ -z "$NOVA_COLAB" ]; then
  NOVA_COLAB="$(command -v colab 2>/dev/null || true)"
fi
NOVA_PY=${customPy}
if [ -z "$NOVA_PY" ] && [ -n "$NOVA_COLAB" ] && [ -f "$NOVA_COLAB" ]; then
  SHEBANG="$(head -n 1 "$NOVA_COLAB" | sed 's/^#!//; s/\\r$//')"
  case "$SHEBANG" in
    "/usr/bin/env "*) NOVA_PY="$(command -v "\${SHEBANG#/usr/bin/env }" 2>/dev/null || true)" ;;
    "/bin/sh"*|"/usr/bin/sh"*)
      # Handle uv/pip #!/bin/sh + '''exec' trampoline scripts for long/spaced venv paths
      EXEC_LINE="$(head -n 5 "$NOVA_COLAB" | grep -m 1 "'''exec'" || true)"
      NOVA_PY="$(printf '%s' "$EXEC_LINE" | sed -n "s/.*'''exec' '\\([^']*\\)'.*/\\1/p")"
      if [ -z "$NOVA_PY" ]; then NOVA_PY="$(command -v python3 2>/dev/null || true)"; fi
      ;;
    *) NOVA_PY="$SHEBANG" ;;
  esac
fi
`.trim();
}

/**
 * Keeps one idle WSL process open so the distro and its D-Bus SecretService session
 * stay alive and unlocked across consecutive Nova Studio operations.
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
for i in $(seq 1 40); do
  if [ -n "\${DBUS_SESSION_BUS_ADDRESS:-}" ]; then break; fi
  sleep 0.25
done
echo "__NOVA_KEEPALIVE_READY__"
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
        if (buf.includes('__NOVA_KEEPALIVE_READY__')) {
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
        resolve(names);
      },
    );
  });
}

export async function runPatchScript(
  distro: string,
  pluginRootDir: string,
  colabPath?: string,
  pythonPath?: string,
): Promise<{ ok: boolean; summary: string }> {
  const patchScript = path.join(pluginRootDir, 'scripts', 'patch_colab_cli.py');
  const wslPatch = winPathToWsl(patchScript);
  const res = await runWslScript(
    distro,
    `${buildColabResolveSnippet(colabPath, pythonPath)}
if [ -z "$NOVA_PY" ]; then echo '{"ok":false,"error":"python missing"}'; exit 1; fi
"$NOVA_PY" ${shellQuote(wslPatch)}`,
    { timeoutMs: 25_000 },
  );
  try {
    const parsed = JSON.parse(res.stdout.split(/\r?\n/).pop() || '{}') as {
      ok?: boolean;
      degraded?: boolean;
      results?: { name: string; status: string }[];
    };
    if (parsed.ok) {
      return { ok: true, summary: 'WSL 3 项热修复补丁就绪（wsclient V2 / exec / drive_xsrf）' };
    }
    if (parsed.degraded) {
      return {
        ok: false,
        summary: `上游 CLI 有变动，部分补丁未命中（${(parsed.results ?? []).map((r) => `${r.name}:${r.status}`).join(', ')}）`,
      };
    }
  } catch {
    // ignore
  }
  return { ok: false, summary: `热补丁校验失败：${res.stderr || res.stdout || '未找到 colab CLI'}` };
}

export async function probeWslEnvironment(opts: {
  distro: string;
  pluginRootDir: string;
  colabPath?: string;
  pythonPath?: string;
}): Promise<EnvironmentReport> {
  const distros = await listWslDistros();
  const wslOk = distros.length > 0 && distros.includes(opts.distro);
  if (!wslOk) {
    return {
      wslOk: false,
      wslDistro: opts.distro,
      distros,
      shellToolsOk: false,
      shellToolsDetail: distros.length === 0 ? '未检测到可用的 WSL2 发行版' : `未找到发行版 ${opts.distro}`,
      cliOk: false,
      cliVersion: null,
      cliPath: null,
      pythonPath: null,
      cliVersionSupported: false,
      patchOk: false,
      patchSummary: '需先就绪 WSL2 与 google-colab-cli',
      uvAvailable: false,
      pipAvailable: false,
    };
  }

  const probeScript = `${buildColabResolveSnippet(opts.colabPath, opts.pythonPath)}
HAS_BASH=$(command -v bash >/dev/null 2>&1 && echo 1 || echo 0)
HAS_SSH=$(command -v ssh >/dev/null 2>&1 && echo 1 || echo 0)
HAS_KEYGEN=$(command -v ssh-keygen >/dev/null 2>&1 && echo 1 || echo 0)
HAS_UV=$(command -v uv >/dev/null 2>&1 && echo 1 || echo 0)
HAS_PIP=$(python3 -m pip --version >/dev/null 2>&1 && echo 1 || echo 0)
CLI_VER=""
if [ -n "$NOVA_COLAB" ] && [ -x "$NOVA_COLAB" ]; then
  CLI_VER=$("$NOVA_COLAB" version 2>/dev/null | head -n 1 || true)
fi
printf 'NOVA_ENV:%s|%s|%s|%s|%s|%s|%s|%s\\n' "$HAS_BASH" "$HAS_SSH" "$HAS_KEYGEN" "$HAS_UV" "$HAS_PIP" "$NOVA_COLAB" "$NOVA_PY" "$CLI_VER"`;

  const res = await runWslScript(opts.distro, probeScript, { timeoutMs: 15_000 });
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('NOVA_ENV:')) || '';
  const parts = line.replace('NOVA_ENV:', '').split('|');
  const hasBash = parts[0] === '1';
  const hasSsh = parts[1] === '1';
  const hasKeygen = parts[2] === '1';
  const uvAvailable = parts[3] === '1';
  const pipAvailable = parts[4] === '1';
  const cliPath = parts[5] || null;
  const pythonPath = parts[6] || null;
  const cliVersion = parts[7]?.trim() || null;

  const missingTools = [!hasBash && 'bash', !hasSsh && 'ssh', !hasKeygen && 'ssh-keygen'].filter(Boolean);
  const shellToolsOk = missingTools.length === 0;
  const cliVersionSupported = isCliVersionSupported(cliVersion);
  const cliOk = Boolean(cliPath) && cliVersionSupported;

  const patchRes = cliPath
    ? await runPatchScript(opts.distro, opts.pluginRootDir, opts.colabPath, opts.pythonPath)
    : { ok: false, summary: '尚未安装 google-colab-cli' };

  return {
    wslOk: true,
    wslDistro: opts.distro,
    distros,
    shellToolsOk,
    shellToolsDetail: shellToolsOk ? 'bash / ssh / ssh-keygen 全部就绪' : `缺少：${missingTools.join(', ')}`,
    cliOk,
    cliVersion,
    cliPath,
    pythonPath,
    cliVersionSupported,
    patchOk: patchRes.ok,
    patchSummary: patchRes.summary,
    uvAvailable,
    pipAvailable,
  };
}

export function installColabCliInWsl(opts: {
  distro: string;
  method: CliInstallMethod;
  proxyUrl?: string;
  onLog: (line: string) => void;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; error?: string }> {
  if (opts.signal?.aborted) {
    return Promise.resolve({ ok: false, error: '安装已取消' });
  }
  const proxySnippet = opts.proxyUrl?.trim()
    ? `NOVA_PROXY=${shellQuote(opts.proxyUrl.trim())}\nexport HTTP_PROXY="$NOVA_PROXY" HTTPS_PROXY="$NOVA_PROXY" ALL_PROXY="$NOVA_PROXY" http_proxy="$NOVA_PROXY" https_proxy="$NOVA_PROXY" all_proxy="$NOVA_PROXY"`
    : '';
  let cmd = '';
  if (opts.method === 'uv') {
    cmd = 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; uv tool install --upgrade google-colab-cli';
  } else if (opts.method === 'uv_install') {
    cmd =
      'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; curl -LsSf https://astral.sh/uv/install.sh | sh && uv tool install --upgrade google-colab-cli';
  } else {
    cmd =
      'export PATH="$HOME/.local/bin:$PATH"; python3 -m pip install --user --upgrade --break-system-packages google-colab-cli || python3 -m pip install --user --upgrade google-colab-cli';
  }
  const b64 = Buffer.from(`set -euo pipefail\n${proxySnippet}\n${cmd}\ncolab version`, 'utf8').toString('base64');

  return new Promise((resolve) => {
    const child = spawn(
      'wsl.exe',
      ['-d', opts.distro, '--', 'bash', '-lc', `source <(echo ${b64} | base64 -d)`],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } },
    );
    let settled = false;
    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ ok, error });
    };
    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(false, '安装已取消');
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const emitChunk = (buf: Buffer) => {
      for (const raw of stripAnsi(buf.toString('utf8')).split(/\r?\n/)) {
        const clean = raw.trim();
        if (clean) opts.onLog(clean);
      }
    };
    child.stdout?.on('data', emitChunk);
    child.stderr?.on('data', emitChunk);
    child.on('error', (err) => finish(false, err.message));
    child.on('close', (code) => finish(code === 0, code === 0 ? undefined : `安装退出码 ${code}`));
  });
}
