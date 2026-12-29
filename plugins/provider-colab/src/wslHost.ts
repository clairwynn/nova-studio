import { z } from 'zod';
import path from 'node:path';
import type { ProxyMode, WslProxyBridge } from './wslProxyBridge.js';
import { runWslScript, shellQuote, stripAnsi, superviseWslCommand, winPathToWsl } from './wslTransport.js';
import {
  buildColabResolveSnippet, isCliVersionSupported, listWslDistros, type CliInstallMethod, type EnvironmentReport, type PatchState,
} from './wslRuntime.js';
export * from './wslRuntime.js';

const patchResult = z.object({
  ok: z.boolean(),
  state: z.enum(['active', 'legacy_active', 'degraded']),
  results: z.array(z.object({ name: z.string(), status: z.string() })),
  versions: z.object({ cli: z.string().nullable(), kernel: z.string().nullable(), requiredKernel: z.string().nullable() }),
  dependencyMismatch: z.boolean(),
});

export interface PatchCheck {
  ok: boolean;
  degraded: boolean;
  summary: string;
  state?: PatchState;
  versions?: { cli: string | null; kernel: string | null; requiredKernel: string | null };
  dependencyMismatch?: boolean;
}

export async function runPatchScript(
  distro: string,
  pluginRootDir: string,
  colabPath?: string,
  pythonPath?: string,
  action: 'status' | 'apply' | 'rollback' = 'status',
): Promise<PatchCheck> {
  const patchScript = winPathToWsl(path.join(pluginRootDir, 'scripts', 'patch_colab_cli.py'));
  const res = await runWslScript(
    distro,
    `${buildColabResolveSnippet(colabPath, pythonPath)}
if [ -z "$STELAXIS_PY" ]; then exit 1; fi
"$STELAXIS_PY" -B ${shellQuote(patchScript)} --${action}`,
    { timeoutMs: 25_000 },
  );
  for (const line of res.stdout.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const { ok, state, versions, results, dependencyMismatch } = patchResult.parse(JSON.parse(line));
      const labels: Record<string, string> = { wsclient_connect: 'WebSocket 连接', exec_bootstrap: '执行超时', drive_fresh_xsrf: '云盘授权' };
      const statuses: Record<string, string> = {
        active: '已就绪', patched: '已修复', legacy_active: '旧补丁生效', missing: '缺少文件', needs_patch: '待修复',
        unrecognized: '布局尚未适配', error: '处理失败', rolled_back: '已回退', untouched: '原文件',
        rollback_unavailable: '缺少完好原件',
      };
      const report = results.map(({ name, status }) => `${labels[name] ?? name}：${statuses[status] ?? status}`).join('，');
      const mismatch = dependencyMismatch ? `；内核依赖实装 ${versions.kernel ?? '缺失'}，CLI 要求 ${versions.requiredKernel}` : '';
      return { ok: ok && res.ok, degraded: state === 'degraded', state, versions, dependencyMismatch, summary: report + mismatch };
    } catch {
      // The wrapper may print unrelated login-shell output.
    }
  }
  return { ok: false, degraded: true, state: 'degraded', summary: '无法读取 CLI 补丁状态' };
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
      patchState: 'degraded',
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
      patchState: 'degraded',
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
      : Promise.resolve<PatchCheck>({ ok: false, degraded: true, state: 'degraded', summary: '尚未安装 google-colab-cli' }),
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
    patchState: patchRes.state,
    patchVersions: patchRes.versions,
    patchDependencyMismatch: patchRes.dependencyMismatch,
    networkOk: netRes.networkOk,
    proxyMode: netRes.mode,
    networkDetail: netRes.detail,
    uvAvailable,
    pipAvailable,
  };
}

export async function installColabCliInWsl(opts: {
  distro: string;
  method: CliInstallMethod;
  proxyUrl?: string;
  onLog: (line: string) => void;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; error?: string }> {
  const proxySnippet = buildColabResolveSnippet(undefined, undefined, opts.proxyUrl);
  const requirements = "'google-colab-cli>=0.8.1,<0.9'";
  const uv = `uv tool install --with keyrings.alt ${requirements}`;
  const command = opts.method === 'uv' ? uv
    : opts.method === 'uv_install' ? `curl -LsSf https://astral.sh/uv/install.sh | sh && ${uv}`
    : `python3 -m pip install --user --break-system-packages ${requirements} keyrings.alt || python3 -m pip install --user ${requirements} keyrings.alt`;
  const wrapped = superviseWslCommand(`set -euo pipefail\n${proxySnippet}\n${command}\ncolab version`, 180);
  const res = await runWslScript(opts.distro, wrapped, {
    timeoutMs: 191_000, signal: opts.signal, supervise: true,
    onOutput: (chunk) => {
      for (const line of stripAnsi(chunk).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) opts.onLog(line);
    },
  });
  return res.ok ? { ok: true } : { ok: false, error: opts.signal?.aborted ? '安装已取消' : `安装退出码 ${res.exitCode ?? '未知'}` };
}
