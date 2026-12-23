import {
  defineServerPlugin,
  type PluginContext,
  type PluginDiagnosticItem,
  type StorageCloudProvider,
} from '@nova/plugin-sdk';
import { createModelLibrary } from './modelLibrary.js';
import { executeRemoteDownload } from './remoteDownloader.js';
import { registerStorageRoutes } from './routes.js';
import {
  pickTokenForSource,
  readCoreHfToken,
  readStorageSettings,
} from './runtimeContext.js';
import { checkSourceAccess } from './sources.js';
import {
  P12_ARCHIVE_UNAVAILABLE_ERROR,
  STORAGE_DISPLAY_NAME,
  STORAGE_PLUGIN_ID,
} from './types.js';

const activeAbortCleanups = new Set<() => void>();

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const library = createModelLibrary({ dataDir: ctx.dataDir, logger: ctx.logger });
    const activeControllers = new Set<AbortController>();
    const abortAll = (): void => {
      for (const ctrl of activeControllers) ctrl.abort();
      activeControllers.clear();
      activeAbortCleanups.delete(abortAll);
    };
    activeAbortCleanups.add(abortAll);
    ctx.subscriptions.push({ dispose: abortAll });

    const provider: StorageCloudProvider = {
      id: STORAGE_PLUGIN_ID,
      displayName: STORAGE_DISPLAY_NAME,
      ensureAssetsOnSession: async (req) => {
        const settings = readStorageSettings(ctx);
        const computeProvider =
          ctx.registry.getComputeProvider(req.session?.providerId) ??
          ctx.registry.getComputeProvider();
        return executeRemoteDownload({
          computeProvider,
          request: {
            ...req,
            hfToken: req.hfToken ?? (readCoreHfToken(ctx) || undefined),
            civitaiToken: req.civitaiToken ?? (settings.civitaiToken || undefined),
          },
          hfEndpoint: settings.hfEndpoint,
          modelscopeToken: settings.modelscopeToken || undefined,
          concurrency: settings.downloadConcurrency,
          onEmitEvent: (ev) => ctx.events.emit(ev),
          logger: ctx.logger,
        });
      },
      listCachedModels: async () => [],
      evictCacheEntry: async () => false,
      archiveArtifacts: async () => ({
        ok: false,
        destinations: [],
        error: P12_ARCHIVE_UNAVAILABLE_ERROR,
      }),
      checkSourceAccess: async (opts) => {
        const settings = readStorageSettings(ctx);
        const token = opts.token ?? pickTokenForSource(opts.sourceType, ctx, settings);
        const res = await checkSourceAccess({ ...opts, token, hfEndpoint: settings.hfEndpoint });
        return { ok: res.ok, detail: res.detail };
      },
    };

    ctx.registry.registerStorageProvider(provider);

    ctx.registerDiagnostic(async (): Promise<PluginDiagnosticItem[]> => {
      const settings = readStorageSettings(ctx);
      const sourcesCount = library.list().length;
      const hfReady = readCoreHfToken(ctx).length > 0 ? '已配置' : '公开模式';
      const msReady = settings.modelscopeToken.length > 0 ? '已配置' : '公开模式';
      const civReady = settings.civitaiToken.length > 0 ? '已配置' : '未配置 Token';
      const computeProviders = ctx.registry.listComputeProviders();
      return [
        {
          id: `${STORAGE_PLUGIN_ID}:sources`,
          label: '多源模型下载引擎',
          ok: true,
          severity: 'ok',
          detail: `端点 ${settings.hfEndpoint} · 收藏 ${sourcesCount} 个源 · 并发 ${settings.downloadConcurrency} · HF(${hfReady}) / MS(${msReady}) / Civitai(${civReady})`,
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
