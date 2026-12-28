import { spawn } from 'node:child_process';
import path from 'node:path';
import type { ProxyMode, WslProxyBridge } from './wslProxyBridge.js';
import { runWslScript, shellQuote, stripAnsi, winPathToWsl } from './wslTransport.js';
import {
  buildColabResolveSnippet, isCliVersionSupported, listWslDistros, type CliInstallMethod, type EnvironmentReport,
} from './wslRuntime.js';
export * from './wslRuntime.js';

export async function runPatchScript(
  distro: string,
  pluginRootDir: string,
  colabPath?: string,
  pythonPath?: string,
): Promise<{ ok: boolean; degraded: boolean; summary: string }> {
  const patchScript = path.join(pluginRootDir, 'scripts', 'patch_colab_cli.py');
  const wslPatch = winPathToWsl(patchScript);
  const res = await runWslScript(
    distro,
    `${buildColabResolveSnippet(colabPath, pythonPath)}
if [ -z "$STELAXIS_PY" ]; then echo '{"ok":false,"error":"python missing"}'; exit 1; fi
"$STELAXIS_PY" ${shellQuote(wslPatch)}`,
    { timeoutMs: 25_000 },
  );
  try {
    const parsed = JSON.parse(res.stdout.split(/\r?\n/).pop() || '{}') as {
      ok?: boolean;
      degraded?: boolean;
      results?: { name: string; status: string }[];
    };
    if (parsed.ok) {
      return { ok: true, degraded: false, summary: 'WSL 3 项热修复补丁就绪（wsclient V3 / exec / drive_xsrf）' };
    }
    if (parsed.degraded) {
      return {
        ok: false,
        degraded: true,
        summary: `上游 CLI 有变动，部分补丁已降级跳过（${(parsed.results ?? []).map((r) => `${r.name}:${r.status}`).join(', ')}）`,
      };
    }
  } catch {
    // ignore
  }
  return { ok: false, degraded: false, summary: `热补丁校验失败：${res.stderr || res.stdout || '未找到 colab CLI'}` };
}

export async function probeWslEnvironment(opts: {
  distro: string;
  pluginRootDir: string;
  colabPath?: string;
  pythonPath?: string;
  configuredProxyUrl?: string;
  proxyBridge?: WslProxyBridge;
  forceNetworkProbe?: boolean;
}): Promise<EnvironmentReport> {
  const distros = await listWslDistros();
  const wslOk = distros.length > 0 && distros.includes(opts.distro);
  if (!wslOk) {
    return {
      wslOk: false,
      wslDistro: opts.distro,
      distros,
      shellToolsOk: false,
      shellToolsDetail:
        distros.length === 0
          ? '未检测到可用的 WSL2 发行版'
          : `未找到发行版 ${opts.distro}（检测到：${distros.join(', ')}）`,
      cliOk: false,
      cliVersion: null,
      cliPath: null,
      pythonPath: null,
      cliVersionSupported: false,
      patchOk: false,
      patchDegraded: false,
      patchSummary: '需先就绪 WSL2 与 google-colab-cli',
      networkOk: false,
      proxyMode: 'unreachable',
      networkDetail: '需先就绪 WSL2 发行版',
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
if [ -n "$STELAXIS_COLAB" ] && [ -x "$STELAXIS_COLAB" ]; then
  CLI_VER=$("$STELAXIS_COLAB" version 2>/dev/null | head -n 1 || true)
fi
printf 'STELAXIS_ENV:%s|%s|%s|%s|%s|%s|%s|%s\\n' "$HAS_BASH" "$HAS_SSH" "$HAS_KEYGEN" "$HAS_UV" "$HAS_PIP" "$STELAXIS_COLAB" "$STELAXIS_PY" "$CLI_VER"`;

  const res = await runWslScript(opts.distro, probeScript, { timeoutMs: 20_000 });
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('STELAXIS_ENV:')) || '';
  if (!res.ok || !line) {
    const errDetail = (res.stderr || res.stdout || 'WSL 环境探测超时').slice(-200);
    return {
      wslOk: true,
      wslDistro: opts.distro,
      distros,
      shellToolsOk: false,
      shellToolsDetail: `WSL2 探测失败：${errDetail}`,
      cliOk: false,
      cliVersion: null,
      cliPath: null,
      pythonPath: null,
      cliVersionSupported: false,
      patchOk: false,
      patchDegraded: false,
      patchSummary: 'WSL2 探测未完成',
      networkOk: false,
      proxyMode: 'unreachable',
      networkDetail: 'WSL2 探测未完成',
      uvAvailable: false,
      pipAvailable: false,
    };
  }

  const parts = line.replace('STELAXIS_ENV:', '').split('|');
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

  const [patchRes, netRes] = await Promise.all([
    cliPath
      ? runPatchScript(opts.distro, opts.pluginRootDir, opts.colabPath, opts.pythonPath)
      : Promise.resolve({ ok: false, degraded: false, summary: '尚未安装 google-colab-cli' }),
    opts.proxyBridge
      ? opts.proxyBridge.resolveEffectiveProxy({
          distro: opts.distro,
          pluginRootDir: opts.pluginRootDir,
          configuredProxyUrl: opts.configuredProxyUrl,
          forceProbe: opts.forceNetworkProbe,
        })
      : Promise.resolve({
          effectiveProxyUrl: opts.configuredProxyUrl ?? '',
          mode: 'direct' as ProxyMode,
          networkOk: true,
          detail: '未启用代理探测',
        }),
  ]);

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
    patchDegraded: patchRes.degraded,
    patchSummary: patchRes.summary,
    networkOk: netRes.networkOk,
    proxyMode: netRes.mode,
    networkDetail: netRes.detail,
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
    ? `STELAXIS_PROXY=${shellQuote(opts.proxyUrl.trim())}\nexport HTTP_PROXY="$STELAXIS_PROXY" HTTPS_PROXY="$STELAXIS_PROXY" ALL_PROXY="$STELAXIS_PROXY" http_proxy="$STELAXIS_PROXY" https_proxy="$STELAXIS_PROXY" all_proxy="$STELAXIS_PROXY"`
    : '';
  let cmd = '';
  if (opts.method === 'uv') {
    cmd =
      'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; uv tool install --upgrade --with keyrings.alt google-colab-cli';
  } else if (opts.method === 'uv_install') {
    cmd =
      'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; curl -LsSf https://astral.sh/uv/install.sh | sh && uv tool install --upgrade --with keyrings.alt google-colab-cli';
  } else {
    cmd =
      'export PATH="$HOME/.local/bin:$PATH"; python3 -m pip install --user --upgrade --break-system-packages google-colab-cli keyrings.alt || python3 -m pip install --user --upgrade google-colab-cli keyrings.alt';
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
