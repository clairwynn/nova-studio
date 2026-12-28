import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeProvider, ComputeSession, ModelAssetSource, PluginContext } from '@stelaxis/plugin-sdk';
import type { ComfyCustomNodeSpec } from './comfyPresets.js';
import { buildRemoteLoraPath, shQuote } from './helpers.js';
import { resolveLocalLoraFile, resolveWorkflowFiles } from './localDesktopReader.js';

export async function defaultProbeComfyLocal(localPort: number): Promise<boolean> {
  try {
    const resp = await fetch(`http://127.0.0.1:${localPort}/system_stats`, { signal: AbortSignal.timeout(2_500) });
    return resp.ok;
  } catch {
    return false;
  }
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('已取消')); return; }
    const onAbort = () => { clearTimeout(timer); reject(new Error('已取消')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildInstallScript(
  comfyRef: string,
  nodes: ComfyCustomNodeSpec[],
  extraPip: string[],
  driveOutDir?: string,
): string {
  const lines = [
    'set -euo pipefail',
    'if [ ! -d /content/ComfyUI/.git ]; then',
    '  git clone --depth 1 https://github.com/comfyanonymous/ComfyUI.git /content/ComfyUI',
    'fi',
    'cd /content/ComfyUI',
    `git fetch --depth 1 -- origin ${shQuote(comfyRef)}`,
    'git checkout FETCH_HEAD',
    'pip install -q -r requirements.txt',
    `mkdir -p /content/ComfyUI/user/default/workflows /content/ComfyUI/models/loras/stelaxis /content/ComfyUI/models /content/ComfyUI/custom_nodes${driveOutDir ? ` ${shQuote(driveOutDir)}` : ''}`,
  ];
  for (const node of nodes) {
    const dir = shQuote(`/content/ComfyUI/custom_nodes/${node.name}`);
    const repo = shQuote(node.repoUrl);
    const ref = shQuote(node.ref);
    lines.push(
      `if [ ! -d ${dir}/.git ]; then git clone --depth 1 -- ${repo} ${dir}; fi`,
      `git -C ${dir} fetch --depth 1 -- origin ${ref}`,
      `git -C ${dir} checkout FETCH_HEAD`,
    );
    if (node.installRequirements !== false) {
      lines.push(`if [ -f ${dir}/requirements.txt ]; then pip install -q -r ${dir}/requirements.txt; fi`);
    }
  }
  if (extraPip.length > 0) lines.push(`pip install -q -- ${extraPip.map(shQuote).join(' ')}`);
  return lines.join('\n');
}

export function buildStartComfyScript(driveOutDir?: string): string {
  const outputArg = driveOutDir ? `--output-directory ${shQuote(driveOutDir)}` : '';
  return `set -euo pipefail
if [ -f /content/comfyui.pid ]; then kill "$(cat /content/comfyui.pid)" 2>/dev/null || true; rm -f /content/comfyui.pid; fi
pkill -f 'main\\.py.*--port 8188' 2>/dev/null || true
cat <<'SH' > /content/_start_comfy.sh
#!/usr/bin/env bash
trap 'rm -f /content/comfy_secrets.env' EXIT
if [ -f /content/comfy_secrets.env ]; then
  chmod 600 /content/comfy_secrets.env
  set -a; source /content/comfy_secrets.env; set +a
  rm -f /content/comfy_secrets.env
fi
cd /content/ComfyUI
exec python3 main.py --listen 127.0.0.1 --port 8188 ${outputArg}
SH
chmod +x /content/_start_comfy.sh
setsid bash /content/_start_comfy.sh > /content/comfyui.log 2>&1 < /dev/null &
echo $! > /content/comfyui.pid
for i in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8188/system_stats >/dev/null 2>&1; then echo "COMFY_READY"; exit 0; fi
  sleep 2
done
echo "COMFY_TIMEOUT" >&2
exit 1`;
}

export async function uploadComfySecrets(
  provider: ComputeProvider,
  session: ComputeSession,
  hfToken: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!hfToken) return false;
  const tmpSec = path.join(os.tmpdir(), `stelaxis-comfy-sec-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.env`);
  fs.writeFileSync(tmpSec, `export HF_TOKEN=${shQuote(hfToken)}\n`, 'utf8');
  let uploaded = false;
  try {
    await provider.uploadFile(session, tmpSec, '/content/comfy_secrets.env', { signal });
    uploaded = true;
    await provider.exec(session, 'chmod 600 /content/comfy_secrets.env', { timeoutMs: 15_000, signal });
    return true;
  } catch (err) {
    if (uploaded) {
      await provider.exec(session, 'rm -f /content/comfy_secrets.env', { timeoutMs: 15_000, ignoreCancel: true }).catch(() => {});
    }
    throw err;
  } finally {
    fs.rmSync(tmpSec, { force: true });
  }
}

export async function mountDriveInteractive(
  ctx: PluginContext,
  opts: {
    runId: string;
    provider: ComputeProvider;
    session: ComputeSession;
    driveSubdir: string;
    signal: AbortSignal;
    setConfirmHook: (fn: (() => void) | undefined) => void;
  },
): Promise<void> {
  if (!opts.provider.mountStorage) return;
  ctx.runs.updateRun(opts.runId, { status: 'mounting', metrics: { message: '正在挂载云端存储...' } });
  const m = await opts.provider.mountStorage(opts.session, { subdir: opts.driveSubdir, maxAttempts: 3 }, {
    signal: opts.signal,
    onLog: (line) => ctx.runs.appendLog(opts.runId, 'info', line),
    onAuthUrl: (url, email) => ctx.runs.updateRun(opts.runId, {
      status: 'awaiting_auth',
      metrics: { authUrl: url, authAccountEmail: email, message: '请完成 Drive 授权后点击确认' },
    }),
    waitForConfirm: () => new Promise<void>((resolve, reject) => {
      if (opts.signal.aborted) { reject(new Error('已取消')); return; }
      const onAbort = () => { opts.setConfirmHook(undefined); reject(new Error('已取消')); };
      opts.setConfirmHook(() => { opts.signal.removeEventListener('abort', onAbort); resolve(); });
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }),
  });
  ctx.runs.updateRun(opts.runId, { metrics: { authUrl: undefined, authAccountEmail: undefined } });
  if (!m.ok) throw new Error(m.error || 'Drive 挂载失败');
}

export async function ensureCloudModelAssets(
  ctx: PluginContext,
  opts: {
    runId: string;
    session: ComputeSession;
    assets: ModelAssetSource[];
    hfToken: string;
    signal: AbortSignal;
    favorite?: import('./comfySelections.js').ResolvedComfyFavorite;
  },
): Promise<void> {
  if (opts.assets.length === 0) return;
  const storage = opts.favorite?.provider ?? ctx.registry.getStorageProvider();
  if (!storage) {
    ctx.runs.appendLog(opts.runId, 'warn', `[!] 未启用 storage-cloud 插件，已跳过 ${opts.assets.length} 项云端底模直下`);
    return;
  }
  ctx.runs.updateRun(opts.runId, { status: 'downloading', metrics: { message: '正在云端直下底模资产...' } });
  const ensured = await storage.ensureAssetsOnSession({
    session: opts.session,
    assets: opts.assets,
    remoteTargetDir: opts.favorite?.targetDir ?? '/content/ComfyUI/models',
    hfToken: opts.hfToken || undefined,
    signal: opts.signal,
    onProgress: (p) => {
      const progress = opts.favorite ? {
        taskId: p.taskId, assetRole: p.assetRole, sourceLabel: '已选模型收藏',
        downloadedBytes: p.downloadedBytes, totalBytes: p.totalBytes, speedBytesPerSec: p.speedBytesPerSec,
        cacheHit: p.cacheHit, stage: p.stage,
      } : p;
      ctx.runs.updateRun(opts.runId, { metrics: { downloadProgress: progress } });
      ctx.events.emit({ type: 'storage.download.progress', runId: opts.runId, progress });
    },
  }).catch((error: unknown) => {
    if (opts.favorite) throw new Error('收藏模型下载失败，请在存储中核对');
    throw error;
  });
  if (opts.favorite) {
    const selected = opts.favorite;
    const resolved = ensured.resolvedPaths[selected.asset.role];
    if (!ensured.ok || resolved !== selected.targetDir + '/' + selected.targetFile) throw new Error('收藏模型下载失败或文件位置不符，请核对收藏');
  } else if (!ensured.ok) throw new Error(ensured.error || '云端底模拉取失败');
  ctx.runs.appendLog(opts.runId, 'info', `[+] 云端底模就绪（缓存命中 ${ensured.cacheHits} 项）`);
}

export function validateRelativePathsInput(
  raw: unknown,
  ext: '.json' | '.safetensors',
  requireNonEmpty: boolean,
): { ok: true; items: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: `参数必须为 ${ext} 路径数组` };
  if (requireNonEmpty && raw.length === 0) return { ok: false, error: `请至少选择一个有效的 ${ext} 文件` };
  const items: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) return { ok: false, error: '路径项不能为空' };
    const trimmed = entry.trim();
    if (!trimmed.toLowerCase().endsWith(ext)) return { ok: false, error: `仅允许 ${ext} 文件：${trimmed}` };
    try { buildRemoteLoraPath(trimmed); } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    items.push(trimmed);
  }
  return { ok: true, items };
}

export async function syncAssetsToSession(
  ctx: PluginContext,
  opts: {
    runId: string;
    provider: ComputeProvider;
    session: ComputeSession;
    workflowsDir: string;
    outputDir: string;
    localLorasDir?: string;
    syncWorkflows?: boolean | string[];
    syncLoras: string[];
    strictMissing?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ workflowFiles: number; loraFiles: number; uploaded: { relPath: string; remotePath: string }[] }> {
  let workflowFiles = 0;
  const uploaded: { relPath: string; remotePath: string }[] = [];
  if (opts.syncWorkflows && opts.workflowsDir && opts.provider.packAndUploadDir) {
    const files = resolveWorkflowFiles(opts.workflowsDir, opts.syncWorkflows);
    if (files.length > 0) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-wf-'));
      try {
        for (const f of files) {
          const dest = path.join(tmpDir, f.relPath);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(f.fullPath, dest);
        }
        const up = await opts.provider.packAndUploadDir(
          opts.session, tmpDir, '/content/ComfyUI/user/default/workflows', { signal: opts.signal },
        );
        workflowFiles = up.fileCount;
        ctx.runs.appendLog(opts.runId, 'info', `[+] 已同步本机 .json 工作流（${up.fileCount} 文件）`);
      } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
  }

  const roots = { outputDir: opts.outputDir, localLorasDir: opts.localLorasDir || undefined };
  const resolvedItems: { relPath: string; fullPath: string; remotePath: string }[] = [];
  for (const rel of opts.syncLoras) {
    if (!rel.toLowerCase().endsWith('.safetensors')) throw new Error(`非法 LoRA 扩展名：${rel}`);
    buildRemoteLoraPath(rel);
    const found = resolveLocalLoraFile(rel, roots);
    if (!found) {
      if (opts.strictMissing) throw new Error(`找不到或无权读取本地 LoRA 文件：${rel}`);
      ctx.runs.appendLog(opts.runId, 'warn', `[!] 跳过无法读取或越界的本地 LoRA：${rel}`);
      continue;
    }
    resolvedItems.push({ relPath: rel, fullPath: found.fullPath, remotePath: found.remotePath });
  }

  for (const item of resolvedItems) {
    await opts.provider.uploadFile(opts.session, item.fullPath, item.remotePath, { signal: opts.signal });
    uploaded.push({ relPath: item.relPath, remotePath: item.remotePath });
    ctx.runs.appendLog(opts.runId, 'info', `[+] 已热同步 LoRA → ${item.remotePath}`);
  }
  return { workflowFiles, loraFiles: uploaded.length, uploaded };
}

export async function verifyAndReattachSession(
  ctx: PluginContext,
  opts: {
    run: { id: string; status: string; providerId: string; session: ComputeSession | null; metrics: { localPort?: number } };
    defaultPort: number;
    probeLocal: (port: number) => Promise<boolean>;
    waitForLocalStats: (port: number) => Promise<boolean>;
    checkOccupied: (port: number) => Promise<boolean>;
  },
): Promise<{ provider: ComputeProvider; live: ComputeSession; localPort: number }> {
  const { run } = opts;
  if (run.status !== 'running') throw new Error(`ComfyUI 在部署阶段（${run.status}）中断，无法自动续接`);
  const provider = ctx.registry.getComputeProvider(run.providerId);
  if (!provider || !run.session) throw new Error('无可用算力提供器或会话');
  const ov = await provider.getOverview({ bypassCache: true });
  const live = ov.sessions.find((s) => s.name === run.session?.name);
  if (!live) throw new Error(`云端会话 ${run.session.name} 已停止`);
  if (live.accountId && ov.activeAccountId && live.accountId !== ov.activeAccountId) {
    throw new Error(`云端会话 ${live.name} 属于其他账号`);
  }
  const localPort = run.metrics.localPort || opts.defaultPort;
  const managedFwd = ov.forwards.find((f) => f.localPort === localPort && f.remotePort === 8188 && f.sessionName === live.name);
  let alive = managedFwd ? await opts.probeLocal(localPort) : false;
  if (!alive) {
    if (!managedFwd && (await opts.checkOccupied(localPort))) {
      throw new Error(`本机端口 :${localPort} 已被占用，无法重建 ComfyUI 隧道`);
    }
    await provider.openPortForward(live, 8188, localPort, '/system_stats').catch(() => {});
    alive = await opts.waitForLocalStats(localPort);
  }
  if (!alive) throw new Error(`ComfyUI 本地隧道 :${localPort} /system_stats 探活失败`);
  return { provider, live, localPort };
}
