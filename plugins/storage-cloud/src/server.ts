import {
  defineServerPlugin,
  type PluginContext,
  type PluginDiagnosticItem,
  type StorageCloudProvider,
} from '@stelaxis/plugin-sdk';
import { archiveArtifacts } from './artifactArchiver.js';
import { buildStorageFavorite } from './favoriteIdentity.js';
import { createModelLibrary, toModelAssetSource } from './modelLibrary.js';
import {artifactCatalog} from './artifacts.js';
import {registerArtifacts} from './artifactRoutes.js';
import {createTransfers} from './transfers.js';
import {cacheOperations} from './cacheOperations.js';
import {registerTransfers} from './storageRoutesV3.js';
import { registerCatalogRoutes } from './catalogRoutes.js';
import {createCatalogProofs,type CatalogProofService} from './catalogProof.js';
import { registerStorageRoutes } from './routes.js';
import {
  formatByteSummary,
  pickTokenForSource,
  readCoreHfToken,
  readStorageSettings,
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

    const transfers=createTransfers(ctx,library);
    const catalog=artifactCatalog(ctx);
    const cache=cacheOperations(ctx,library,transfers);
    const proofs=createCatalogProofs(ctx);
    const proofProvider:CatalogProofService={
      verifyCatalogSource:(request,options)=>withActiveRequest(options?.signal,signal=>proofs.verifyCatalogSource(request,{signal})),
      inspectCatalogShardIndex:(asset,options)=>withActiveRequest(options?.signal,signal=>proofs.inspectCatalogShardIndex(asset,{signal})),
      listCatalogFiles:(query,options)=>withActiveRequest(options?.signal,signal=>proofs.listCatalogFiles(query,{signal})),
      readCatalogFile:(request,options)=>withActiveRequest(options?.signal,signal=>proofs.readCatalogFile(request,{signal})),
      resolveCivitaiModelForVersion:(version,requiresAuth,options)=>withActiveRequest(options?.signal,
        signal=>proofs.resolveCivitaiModelForVersion(version,requiresAuth,{signal})),
    };
    const provider: StorageCloudProvider & CatalogProofService = {
      ...proofProvider,
      id: STORAGE_PLUGIN_ID,
      displayName: STORAGE_DISPLAY_NAME,
      listSessionCache:cache.forSession,evictSessionCache:cache.evictForSession,
      listArtifacts:catalog.list,readArtifactManifest:id=>withActiveRequest(undefined,signal=>catalog.readVerified(id,signal)),deleteArtifact:catalog.remove,
      listModelSources:async()=>{
        if(!active)return [];
        const endpoint=readStorageSettings(ctx).hfEndpoint;
        return library.list().flatMap(s=>{
          const favorite=buildStorageFavorite(s,toModelAssetSource(s),endpoint);
          return favorite?[favorite]:[];
        });
      },
      resolveStorageFavorite: async (id) => {
        if (!active) return null;
        const entry = library.get(id);
        return entry ? buildStorageFavorite(entry, toModelAssetSource(entry), readStorageSettings(ctx).hfEndpoint) : null;
      },
      ensureAssetsOnSession: transfers.ensureAssetsOnSession,
      enqueueDownloads:transfers.enqueueDownloads,
      controlDownloadTask:transfers.controlDownloadTask,
      uploadLocalToSession:transfers.uploadLocalToSession,
      returnFile:transfers.returnFile,
      getCacheMode:()=>readStorageSettings(ctx).cacheMode??'ephemeral',
      getLocalCacheDirectory:()=>readStorageSettings(ctx).localCacheVolumeDir||undefined,
      getRemoteCacheDirectory:()=>readStorageSettings(ctx).remoteCacheDir,
      listCachedModels: async () => active ? (await cache.inventory()).filter(entry=>entry.valid) : [],
      evictCacheEntry:(key)=>cache.evict(key),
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
        const token = opts.token ?? (opts.requiresAuth ? pickTokenForSource(opts.sourceType, ctx, settings) : undefined);
        const res = await checkSourceAccess({ ...opts, signal, token, hfEndpoint: settings.hfEndpoint });
        return { ok: res.ok, detail: res.detail, statusCode: res.statusCode, metadata:res.metadata };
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
      const cacheState = await cache.cachedStatus();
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
          label: '模型缓存',
          ok: true,
          severity:
            cacheState.invalidCount && cacheState.invalidCount > 0
              ? 'warning'
              : cacheState.mounted
                ? 'ok'
                : 'info',
          detail: settings.cacheMode!=='remote_drive'?(settings.cacheMode==='local'?'使用本机缓存':'仅使用会话临时盘'):
          `缓存${cacheState.enabled ? '已启用' : '已关闭'} · 写回${cacheState.writeBack ? '开启' : '关闭'} · 卷${cacheState.mounted ? '已挂载' : '未挂载'} · ${cacheState.entryCount} 项（${formatByteSummary(cacheState.totalBytes)}）${invalidNote}`,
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

    registerStorageRoutes(ctx,library,activeControllers,cache,transfers);
    registerTransfers(ctx,library,transfers,provider,cache);
    registerArtifacts(ctx,catalog);
    registerCatalogRoutes(ctx,undefined,proofProvider);
  },
  deactivate() {
    for (const cleanup of Array.from(activeAbortCleanups)) {
      cleanup();
    }
  },
});
