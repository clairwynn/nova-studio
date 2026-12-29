import path from 'node:path';
import type { ComputeSession, ModelAssetSource, PluginContext } from '@stelaxis/plugin-sdk';
import { inspectCacheVolume } from './cacheIndex.js';
import { clampConcurrency } from './remoteDownloader.js';
import { resolveHfEndpoint, sanitizeSecretText } from './sources.js';
import {
  DEFAULT_DOWNLOAD_CONCURRENCY,
  DEFAULT_HF_ENDPOINT,
  DEFAULT_REMOTE_CACHE_DIR,
  HF_MIRROR_ENDPOINT,
  type ActiveSessionBrief,
  type CacheStatusResponse,
  type SourceProviderStatus,
  type StorageCloudSettings,
} from './types.js';

export function readStorageSettings(ctx: PluginContext): StorageCloudSettings {
  const rawEndpoint = String(ctx.settings.get<string>('hfEndpoint', DEFAULT_HF_ENDPOINT) ?? '').trim();
  let hfEndpoint = DEFAULT_HF_ENDPOINT;
  if (rawEndpoint) {
    try {
      hfEndpoint = resolveHfEndpoint(rawEndpoint, false);
    } catch {
      hfEndpoint = DEFAULT_HF_ENDPOINT;
    }
  }
  const rawConc = Number(ctx.settings.get<number>('downloadConcurrency', DEFAULT_DOWNLOAD_CONCURRENCY));
  const rawCacheDir = String(ctx.settings.get<string>('remoteCacheDir', DEFAULT_REMOTE_CACHE_DIR) ?? '').trim();
  const mode=ctx.settings.get<string>('cacheMode','');
  const cacheMode=mode==='ephemeral'||mode==='local'||mode==='remote_drive'?mode:
    ctx.settings.get<boolean>('remoteCacheEnabled',false)===true?'remote_drive':'ephemeral';
  const local=String(ctx.settings.get<string>('localCacheVolumeDir','')??'').trim();
  const rate=Number(ctx.settings.get<number>('maxMBps',0));
  return {
    cacheMode,maxMBps:Number.isFinite(rate)&&rate>0?Math.max(0.01,Math.min(100000,rate)):0,
    hfEndpoint,
    civitaiToken: String(ctx.settings.get<string>('civitaiToken', '') ?? '').trim(),
    modelscopeToken: String(ctx.settings.get<string>('modelscopeToken', '') ?? '').trim(),
    downloadConcurrency: clampConcurrency(rawConc),
    remoteCacheEnabled: cacheMode==='remote_drive',
    remoteCacheDir: rawCacheDir || DEFAULT_REMOTE_CACHE_DIR,
    remoteCacheWriteBack: ctx.settings.get<boolean>('remoteCacheWriteBack', false) === true,
    localCacheVolumeDir: cacheMode==='local'?local||path.join(ctx.appDataRoot,'model-cache'):mode?'':local,
    cloudArchiveRootDir: String(ctx.settings.get<string>('cloudArchiveRootDir', '') ?? '').trim(),
    comfyLoraDir: String(ctx.settings.get<string>('comfyLoraDir', '') ?? '').trim(),
  };
}

export function resolveManageableCacheRoot(settings: StorageCloudSettings): {
  cacheDir: string;
  shouldInspect: boolean;
} {
  if (settings.localCacheVolumeDir) {
    return { cacheDir: settings.localCacheVolumeDir, shouldInspect: true };
  }
  if (settings.remoteCacheEnabled) {
    return { cacheDir: settings.remoteCacheDir, shouldInspect: true };
  }
  return { cacheDir: settings.remoteCacheDir, shouldInspect: false };
}

export function buildCacheStatusResponse(ctx: PluginContext, includeInvalid = false): CacheStatusResponse {
  const settings = readStorageSettings(ctx);
  const { cacheDir, shouldInspect } = resolveManageableCacheRoot(settings);
  if (!shouldInspect || !settings.localCacheVolumeDir) {
    return {
      mode:settings.cacheMode,maxMBps:settings.maxMBps,
      ok: true,
      enabled: settings.remoteCacheEnabled,
      mounted: false,
      cacheDir,
      writeBack: settings.remoteCacheWriteBack,
      totalBytes: 0,
      entryCount: 0,
      invalidCount: 0,
      lastHitAt: null,
      entries: [],
    };
  }
  // An inventory is advisory. Integrity is verified at use and before destructive actions.
  const summary = inspectCacheVolume(cacheDir, { includeInvalid, verifySha256: false });
  return {
    mode:settings.cacheMode,maxMBps:settings.maxMBps,
    ok: true,
    enabled: settings.remoteCacheEnabled,
    mounted: summary.mounted,
    cacheDir,
    writeBack: settings.remoteCacheWriteBack,
    totalBytes: summary.totalBytes,
    entryCount: summary.entryCount,
    invalidCount: summary.invalidCount,
    lastHitAt: summary.lastHitAt ?? null,
    entries: summary.entries,
  };
}

export function formatByteSummary(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${Math.round(bytes)} B`;
}

export function readCoreHfToken(ctx: PluginContext): string {
  return String(ctx.settings.getCore<string>('hfToken', '') ?? '').trim();
}

export function pickTokenForSource(
  sourceType: ModelAssetSource['sourceType'],
  ctx: PluginContext,
  settings: StorageCloudSettings,
): string | undefined {
  if (sourceType === 'huggingface') return readCoreHfToken(ctx) || undefined;
  if (sourceType === 'modelscope') return settings.modelscopeToken || undefined;
  if (sourceType === 'civitai') return settings.civitaiToken || undefined;
  return undefined;
}

export async function listActiveSessions(ctx: PluginContext): Promise<{
  computeAvailable: boolean;
  activeSessions: ActiveSessionBrief[];
}> {
  const providers = ctx.registry.listComputeProviders();
  if (providers.length === 0) return { computeAvailable: false, activeSessions: [] };
  const activeSessions: ActiveSessionBrief[] = [];
  await Promise.allSettled(
    providers.map(async (provider) => {
      const overview = await provider.getOverview();
      for (const s of overview.sessions) {
        if (s.status === 'running') {
          activeSessions.push({
            id: s.id,
            name: s.name,
            providerId: s.providerId || provider.id,
            hardware: s.hardware,
            status: s.status,
          });
        }
      }
    }),
  );
  return { computeAvailable: true, activeSessions };
}

const lastSessions = new WeakMap<PluginContext, {at: number; result: Awaited<ReturnType<typeof listActiveSessions>>}>();
const loading = new WeakMap<PluginContext, Promise<Awaited<ReturnType<typeof listActiveSessions>>>>();

async function recentSessions(ctx: PluginContext) {
  const cached = lastSessions.get(ctx);
  if (cached && Date.now() - cached.at < 3000) return cached.result;
  let active = loading.get(ctx);
  if (!active) {
    active = listActiveSessions(ctx).then(result => {
      lastSessions.set(ctx, {at: Date.now(), result});
      return result;
    }).finally(() => loading.delete(ctx));
    loading.set(ctx, active);
  }
  // Never hold the model library behind a WSL/remote round trip.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = {computeAvailable: ctx.registry.listComputeProviders().length > 0, activeSessions: []};
  try {
    return await Promise.race([active, new Promise<typeof fallback>(resolve => {
      timer = setTimeout(() => resolve(fallback), 25);
    })]);
  } finally { clearTimeout(timer); }
}
export async function buildSourceProviderStatus(ctx: PluginContext): Promise<SourceProviderStatus> {
  const settings = readStorageSettings(ctx);
  const { computeAvailable, activeSessions } = await recentSessions(ctx);
  return {
    hfEndpoint: settings.hfEndpoint,
    usingMirror: settings.hfEndpoint === HF_MIRROR_ENDPOINT,
    hfTokenConfigured: readCoreHfToken(ctx).length > 0,
    modelscopeTokenConfigured: settings.modelscopeToken.length > 0,
    civitaiTokenConfigured: settings.civitaiToken.length > 0,
    downloadConcurrency: settings.downloadConcurrency,
    computeAvailable,
    activeSessions,
    trainFavoritesAvailable: ctx.registry.listTrainingEngines().some((engine) => engine.supportsStorageFavorite === true),
    remoteCacheEnabled: settings.remoteCacheEnabled,
    remoteCacheWriteBack: settings.remoteCacheWriteBack,
  };
}

export async function resolveTargetSession(
  ctx: PluginContext,
  opts: { providerId?: string; sessionId?: string; sessionName?: string },
): Promise<{ providerId: string; session: ComputeSession } | { error: string }> {
  const provider = ctx.registry.getComputeProvider(opts.providerId);
  if (!provider) {
    return { error: '当前未启用云端算力提供器，无法执行云端模型直下' };
  }
  let overview;
  try {
    overview = await provider.getOverview();
  } catch (err) {
    const detail = sanitizeSecretText(err instanceof Error ? err.message : String(err));
    return { error: `获取云端算力会话失败：${detail}` };
  }
  const sessions = overview.sessions ?? [];
  const requestedId = opts.sessionId?.trim();
  const requestedName = opts.sessionName?.trim();

  if (requestedId) {
    const byId = sessions.find((s) => s.id === requestedId);
    if (!byId) {
      return { error: `指定的云端算力会话（ID: ${sanitizeSecretText(requestedId)}）不存在，已拒绝回落到其他会话` };
    }
    if (byId.status !== 'running') {
      return {
        error: `指定的云端算力会话（ID: ${sanitizeSecretText(requestedId)}）当前未处于运行中状态（${byId.status}）`,
      };
    }
    if (requestedName && byId.name !== requestedName) {
      return {
        error: `指定的云端算力会话（ID: ${sanitizeSecretText(requestedId)}）名称与请求的 sessionName 不一致，已拒绝回落`,
      };
    }
    return { providerId: byId.providerId || provider.id, session: byId };
  }

  const running = sessions.filter((s) => s.status === 'running');
  if (running.length === 0) {
    return { error: '当前没有运行中的云端算力会话，请先开启云端 GPU 会话' };
  }
  if (requestedName) {
    const nameMatches = running.filter((s) => s.name === requestedName);
    if (nameMatches.length === 0) {
      return { error: '指定的云端算力会话不存在或未处于运行中状态' };
    }
    if (nameMatches.length > 1) {
      return {
        error: `存在多个同名运行中会话（${sanitizeSecretText(requestedName)}），请显式指定 sessionId`,
      };
    }
    const matched = nameMatches[0]!;
    return { providerId: matched.providerId || provider.id, session: matched };
  }
  const first = running[0]!;
  return { providerId: first.providerId || provider.id, session: first };
}
