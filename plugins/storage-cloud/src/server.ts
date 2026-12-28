import {
  defineServerPlugin,
  type PluginContext,
  type PluginDiagnosticItem,
  type StorageCloudProvider,
} from '@stelaxis/plugin-sdk';
import { archiveArtifacts } from './artifactArchiver.js';
import { evictCacheEntry, listCachedModels } from './cacheIndex.js';
import { buildStorageFavorite } from './favoriteIdentity.js';
import { createModelLibrary, toModelAssetSource } from './modelLibrary.js';
import { executeRemoteDownload } from './remoteDownloader.js';
import { registerStorageRoutes } from './routes.js';
import {
  buildCacheStatusResponse,
  formatByteSummary,
  pickTokenForSource,
  readCoreHfToken,
  readStorageSettings,
  resolveManageableCacheRoot,
} from './runtimeContext.js';
import { checkSourceAccess } from './sources.js';
import { STORAGE_DISPLAY_NAME, STORAGE_PLUGIN_ID } from './types.js';

const activeAbortCleanups = new Set<() => void>();

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const library = createModelLibrary({ dataDir: ctx.dataDir, logger: ctx.logger });
    const activeControllers = new Set<AbortController>();
    let active = true;
    const abortAll = (): void => {
      active = false;
      for (const ctrl of activeControllers) ctrl.abort();
      activeControllers.clear();
      activeAbortCleanups.delete(abortAll);
    };
    activeAbortCleanups.add(abortAll);
    ctx.subscriptions.push({ dispose: abortAll });
    const withActiveRequest = async <T>(signal: AbortSignal | undefined, run: (scoped: AbortSignal) => Promise<T>): Promise<T> => {
      const ctrl = new AbortController();
      const abort = () => ctrl.abort();
      if (!active || signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      activeControllers.add(ctrl);
      try { return await run(ctrl.signal); }
      finally { activeControllers.delete(ctrl); signal?.removeEventListener('abort', abort); }
    };

    const provider: StorageCloudProvider = {
      id: STORAGE_PLUGIN_ID,
      displayName: STORAGE_DISPLAY_NAME,
      resolveStorageFavorite: async (id) => {
        if (!active) return null;
        const entry = library.get(id);
        return entry ? buildStorageFavorite(entry, toModelAssetSource(entry), readStorageSettings(ctx).hfEndpoint) : null;
      },
      ensureAssetsOnSession: (req) => withActiveRequest(req.signal, async (signal) => {
        const settings = readStorageSettings(ctx);
        const computeProvider = ctx.registry.getComputeProvider(req.session?.providerId);
        const result = await executeRemoteDownload({
          computeProvider,
          request: {
            ...req,
            signal,
            onProgress: (progress) => { if (active && !signal.aborted) req.onProgress?.(progress); },
            hfToken: req.hfToken ?? (readCoreHfToken(ctx) || undefined),
            civitaiToken: req.civitaiToken ?? (settings.civitaiToken || undefined),
          },
          hfEndpoint: settings.hfEndpoint,
          modelscopeToken: settings.modelscopeToken || undefined,
          concurrency: settings.downloadConcurrency,
          remoteCacheEnabled: settings.remoteCacheEnabled,
          remoteCacheDir: settings.remoteCacheDir,
          remoteCacheWriteBack: settings.remoteCacheWriteBack,
          onEmitEvent: (ev) => { if (active && !signal.aborted) ctx.events.emit(ev); },
          logger: ctx.logger,
        });
        if (
          active && result.ok &&
          (result.cacheHits > 0 ||
            (settings.remoteCacheEnabled && settings.remoteCacheWriteBack && req.useRemoteCache !== false))
        ) {
          ctx.events.emit({ type: 'storage.cache.changed' });
        }
        return result;
      }),
      listCachedModels: async () => {
        const { cacheDir, shouldInspect } = resolveManageableCacheRoot(readStorageSettings(ctx));
        return shouldInspect ? listCachedModels(cacheDir) : [];
      },
      evictCacheEntry: async (key) => {
        const { cacheDir, shouldInspect } = resolveManageableCacheRoot(readStorageSettings(ctx));
        if (!shouldInspect) return false;
        const evicted = evictCacheEntry(cacheDir, key);
        if (evicted) ctx.events.emit({ type: 'storage.cache.changed' });
        return evicted;
      },
      archiveArtifacts: async (req) => {
        const settings = readStorageSettings(ctx);
        return archiveArtifacts(req, {
          cloudArchiveRootDir: settings.cloudArchiveRootDir || undefined,
          defaultComfyLoraDir: settings.comfyLoraDir || undefined,
          useDefaultComfyLoraDir: false,
          logger: ctx.logger,
        });
      },
      checkSourceAccess: (opts) => withActiveRequest(opts.signal, async (signal) => {
        if (signal.aborted) return { ok: false, detail: '源站探测已取消' };
        const settings = readStorageSettings(ctx);
        const token = opts.token ?? pickTokenForSource(opts.sourceType, ctx, settings);
        const res = await checkSourceAccess({ ...opts, signal, token, hfEndpoint: settings.hfEndpoint });
        return { ok: res.ok, detail: res.detail, statusCode: res.statusCode };
      }),
    };

    ctx.registry.registerStorageProvider(provider);

    ctx.registerDiagnostic(async (): Promise<PluginDiagnosticItem[]> => {
      const settings = readStorageSettings(ctx);
      const sourcesCount = library.list().length;
      const hfReady = readCoreHfToken(ctx).length > 0 ? '已配置' : '公开模式';
      const msReady = settings.modelscopeToken.length > 0 ? '已配置' : '公开模式';
      const civReady = settings.civitaiToken.length > 0 ? '已配置' : '未配置 Token';
      const computeProviders = ctx.registry.listComputeProviders();
      const cacheState = buildCacheStatusResponse(ctx);
      const invalidNote =
        cacheState.invalidCount && cacheState.invalidCount > 0
          ? ` · 忽略 ${cacheState.invalidCount} 条损坏项`
          : '';
      return [
        {
          id: `${STORAGE_PLUGIN_ID}:sources`,
          label: '多源模型下载引擎',
          ok: true,
          severity: 'ok',
          detail: `端点 ${settings.hfEndpoint} · 收藏 ${sourcesCount} 个源 · 并发 ${settings.downloadConcurrency} · HF(${hfReady}) / MS(${msReady}) / Civitai(${civReady})`,
        },
        {
          id: `${STORAGE_PLUGIN_ID}:cache`,
          label: '云端持久化缓存',
          ok: true,
          severity:
            cacheState.invalidCount && cacheState.invalidCount > 0
              ? 'warning'
              : cacheState.mounted
                ? 'ok'
                : 'info',
          detail: `缓存${cacheState.enabled ? '已启用' : '已关闭'} · 写回${cacheState.writeBack ? '开启' : '关闭'} · 卷${cacheState.mounted ? '已挂载' : '未挂载'} · ${cacheState.entryCount} 项（${formatByteSummary(cacheState.totalBytes)}）${invalidNote}`,
        },
        {
          id: `${STORAGE_PLUGIN_ID}:compute`,
          label: '云端直下算力绑定',
          ok: true,
          severity: computeProviders.length > 0 ? 'ok' : 'info',
          detail:
            computeProviders.length > 0
              ? `已发现 ${computeProviders.length} 个云端算力提供器`
              : '未启用云端算力提供器（源站探测与收藏可用，云端直下需启用算力插件）',
        },
      ];
    });

    registerStorageRoutes(ctx, library, activeControllers);
  },
  deactivate() {
    for (const cleanup of Array.from(activeAbortCleanups)) {
      cleanup();
    }
  },
});
