import { z } from 'zod';
import path from 'node:path';
import type { ProxyMode, WslProxyBridge } from './wslProxyBridge.js';
import { runWslScript, shellQuote, stripAnsi, superviseWslCommand, winPathToWsl } from './wslTransport.js';
import {
  buildColabResolveSnippet, isCliVersionSupported, listWslDistros, parseSemverTuple,
  type CliInstallMethod, type EnvironmentReport, type PatchCommands, type PatchItemReport, type PatchState,
} from './wslRuntime.js';
export * from './wslRuntime.js';

const PINNED_CLI_SPEC = "'google-colab-cli>=0.8.1,<0.9'";
const PATCH_LABELS: Record<string, string> = { wsclient_connect: 'WebSocket 连接', exec_bootstrap: '执行超时', drive_fresh_xsrf: '云盘授权' };
const PATCH_STATUSES: Record<string, string> = {
  active: '已就绪', patched: '已修复', legacy_active: '旧补丁生效', missing: '缺少文件', needs_patch: '待修复',
  unrecognized: '布局尚未适配', error: '处理失败', rolled_back: '已回退', untouched: '原文件', rollback_unavailable: '缺少完好原件',
};
const PATCH_IMPACTS: Record<string, string> = {
  wsclient_connect: '缺少保活重连与旧连接隔离，长时训练或弱网下易握手超时断连',
  exec_bootstrap: '引导命令缺少超时与失败释放，云端卡死时可能泄漏内核连接',
  drive_fresh_xsrf: '挂载云盘前未刷新 XSRF 令牌，授权阶段可能被 403 拒绝',
};

const patchResult = z.object({
  ok: z.boolean(),
  state: z.enum(['active', 'legacy_active', 'degraded']),
  results: z.array(z.object({ name: z.string(), status: z.string(), impact: z.string().optional() })),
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
  items?: PatchItemReport[];
  commands?: PatchCommands;
}

function buildPatchCommands(distro: string, patchScript: string, pythonPath?: string, dependencyMismatch = false): PatchCommands {
  const py = shellQuote(pythonPath?.trim() || 'python3');
  const script = shellQuote(patchScript);
  const base = `wsl -d ${shellQuote(distro)} -- ${py} -B ${script}`;
  return {
    apply: `${base} --apply`,
    rollback: `${base} --rollback`,
    ...(dependencyMismatch ? { syncDeps: `wsl -d ${shellQuote(distro)} -- uv tool install --force --with keyrings.alt ${PINNED_CLI_SPEC}` } : {}),
  };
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
      const items: PatchItemReport[] = results.map(({ name, status, impact }) => ({
        name,
        label: PATCH_LABELS[name] ?? name,
        status,
        statusLabel: PATCH_STATUSES[status] ?? status,
        impact: impact || PATCH_IMPACTS[name] || '',
      }));
      const report = items.map((item) => `${item.label}：${item.statusLabel}`).join('，');
      const mismatch = dependencyMismatch ? `；内核依赖实装 ${versions.kernel ?? '缺失'}，CLI 要求 ${versions.requiredKernel}` : '';
      const commands = buildPatchCommands(distro, patchScript, pythonPath, dependencyMismatch);
      return { ok: ok && res.ok, degraded: state === 'degraded', state, versions, dependencyMismatch, items, commands, summary: report + mismatch };
    } catch {
      // The wrapper may print unrelated login-shell output.
    }
  }
  return {
    ok: false, degraded: true, state: 'degraded',
    commands: buildPatchCommands(distro, patchScript, pythonPath, false),
    summary: '无法读取 CLI 补丁状态',
  };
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
  const localOnly = process.env.STELAXIS_DESKTOP_LOCAL_ONLY === '1';
  const distros = localOnly ? [] : await listWslDistros();
  const wslOk = distros.length > 0 && distros.includes(opts.distro);
  if (!wslOk) {
    return {
      wslOk: false,
      wslDistro: opts.distro,
      distros,
      shellToolsOk: false,
      shellToolsDetail: localOnly ? '本地模式未启动 WSL 或检查云端账号' :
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

  const [patchRes, netRes] = await Promise.all([
    cliPath
      ? runPatchScript(opts.distro, opts.pluginRootDir, opts.colabPath, opts.pythonPath || pythonPath || undefined)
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

  const resolvedCliVersion =
    cliVersion && parseSemverTuple(cliVersion) ? cliVersion : (patchRes.versions?.cli || cliVersion);
  const cliVersionSupported = isCliVersionSupported(resolvedCliVersion);
  const cliOk = Boolean(cliPath) && cliVersionSupported;

  return {
    wslOk: true,
    wslDistro: opts.distro,
    distros,
    shellToolsOk,
    shellToolsDetail: shellToolsOk ? 'bash / ssh / ssh-keygen 全部就绪' : `缺少：${missingTools.join(', ')}`,
    cliOk,
    cliVersion: resolvedCliVersion,
    cliPath,
    pythonPath,
    cliVersionSupported,
    patchOk: patchRes.ok,
    patchDegraded: patchRes.degraded,
    patchSummary: patchRes.summary,
    patchState: patchRes.state,
    patchVersions: patchRes.versions,
    patchDependencyMismatch: patchRes.dependencyMismatch,
    patchItems: patchRes.items,
    patchCommands: patchRes.commands,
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
  const uv = `uv tool install --force --with keyrings.alt ${PINNED_CLI_SPEC}`;
  const command = opts.method === 'uv' ? uv
    : opts.method === 'uv_install' ? `curl -LsSf https://astral.sh/uv/install.sh | sh && ${uv}`
    : `python3 -m pip install --user --break-system-packages ${PINNED_CLI_SPEC} keyrings.alt || python3 -m pip install --user ${PINNED_CLI_SPEC} keyrings.alt`;
  const wrapped = superviseWslCommand(`set -euo pipefail\n${proxySnippet}\n${command}\ncolab version`, 180);
  const res = await runWslScript(opts.distro, wrapped, {
    timeoutMs: 191_000, signal: opts.signal, supervise: true,
    onOutput: (chunk) => {
      for (const line of stripAnsi(chunk).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) opts.onLog(line);
    },
  });
  return res.ok ? { ok: true } : { ok: false, error: opts.signal?.aborted ? '安装已取消' : `安装退出码 ${res.exitCode ?? '未知'}` };
}
