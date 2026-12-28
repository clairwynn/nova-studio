import type { ModelAssetSource, PluginContext, PluginHttpResponse } from '@stelaxis/plugin-sdk';
import { archiveArtifacts } from './artifactArchiver.js';
import {CacheKeySchema,computeModelCacheKey,verifyCacheEntry} from './cacheIndex.js';
import {assertUnused,type CacheOps} from './cacheOperations.js';
import { ModelLibraryError, toModelAssetSource } from './modelLibrary.js';
import { buildStorageFavorite } from './favoriteIdentity.js';
import {

  resolveBatchDownloadTargets,
  validateRemoteTargetDir,
} from './remoteDownloader.js';
import {
  buildCacheStatusResponse,
  buildSourceProviderStatus,
  pickTokenForSource,

  readStorageSettings,

  resolveTargetSession,
} from './runtimeContext.js';
import {
  SourceValidationError,
  checkSourceAccess,
  resolveModelAssetSource,
  sanitizeSecretText,
} from './sources.js';
import {
  ArchiveArtifactRequestSchema,
  CheckAccessRequestSchema,
  CloudSourceTypeSchema,
  CreateModelSourceInputSchema,
  DownloadToSessionRequestSchema,
  ModelSourceCategorySchema,
  SourceIdSchema,
  type ModelLibrary,
} from './types.js';

function formatZodError(issues: readonly { message: string }[]): string {
  return issues.map((i) => i.message).filter(Boolean).join('；') || '请求参数校验失败';
}

function downloadErrorResponse(status: number, error: string): PluginHttpResponse {
  return {
    status,
    body: { ok: false, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 0, error },
  };
}

export function registerStorageRoutes(
  ctx: PluginContext,
  library: ModelLibrary,
  activeControllers: Set<AbortController>,
  cache:CacheOps,transfers:import('./transfers.js').Transfers,
): void {
  ctx.registerRoute({
    method: 'GET',
    path: '/sources',
    handler: async (req) => {
      const cat = req.query.category ? ModelSourceCategorySchema.safeParse(req.query.category) : null;
      if (cat && !cat.success) return { status: 400, body: { ok: false, error: '无效的模型分类筛选参数' } };
      const st = req.query.sourceType ? CloudSourceTypeSchema.safeParse(req.query.sourceType) : null;
      if (st && !st.success) return { status: 400, body: { ok: false, error: '无效的源站类型筛选参数' } };
      const sources = library.list({
        category: cat?.data,
        sourceType: st?.data,
        query: req.query.q?.trim() || undefined,
      });
      const storage=readStorageSettings(ctx),endpoint=storage.hfEndpoint;
      const cloud=storage.cacheMode==='remote_drive'&&!storage.localCacheVolumeDir?
        await cache.status(req.signal).catch(()=>null):null;
      const available=new Set(cloud?.entries.filter(item=>item.valid).map(e=>e.sourceKey??e.key));
      const listed = sources.map((entry) => {
        const favorite = buildStorageFavorite(entry, toModelAssetSource(entry), endpoint);
        const local=storage.localCacheVolumeDir;
        const place=local&&favorite&&verifyCacheEntry(local,computeModelCacheKey(entry),{expectedSha256:entry.sha256,
          verifySha256:true}).valid?'本机':favorite&&available.has(computeModelCacheKey(entry))?'云盘':'仅链接';
        return favorite ? { ...entry, identity: favorite.identity,place } : { ...entry, repoOrUrl: '请重新核对模型源地址',place };
      });
      return { status: 200, body: { ok: true, sources: listed, status: await buildSourceProviderStatus(ctx) } };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/sources',
    handler: async (req) => {
      const parsed = CreateModelSourceInputSchema.safeParse(req.body);
      if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
      const d = parsed.data;
      try {
        resolveModelAssetSource(
          {
            role: d.role,
            sourceType: d.sourceType,
            repoOrUrl: d.repoOrUrl,
            revision: d.revision ?? 'main',
            filename: d.filename,
            targetSubdir: d.targetSubdir ?? '',
            requiresAuth: d.requiresAuth ?? false,
            sha256: d.sha256,
            approxBytes: d.approxBytes,
          },
          { hfEndpoint: readStorageSettings(ctx).hfEndpoint },
        );
        return { status: 201, body: { ok: true, source: library.add(d) } };
      } catch (err) {
        if (err instanceof ModelLibraryError) return { status: err.status, body: { ok: false, error: err.message } };
        if (err instanceof SourceValidationError) return { status: 400, body: { ok: false, error: err.message } };
        return { status: 400, body: { ok: false, error: sanitizeSecretText(err instanceof Error ? err.message : String(err)) } };
      }
    },
  });

  ctx.registerRoute({
    method: 'DELETE',
    path: '/sources/:id',
    handler: async (req) => {
      const parsedId = SourceIdSchema.safeParse(req.params.id ?? '');
      if (!parsedId.success) return { status: 400, body: { ok: false, error: '无效的模型源 ID' } };
      const entry=library.get(parsedId.data);
      if(entry){
        try{await assertUnused(ctx,'model_source',entry.id,computeModelCacheKey(entry));}
        catch(e){return {status:409,body:{ok:false,error:e instanceof Error?e.message:'模型源已被引用'}};}
      }
      if (!library.remove(parsedId.data)) return { status: 404, body: { ok: false, error: `模型源「${parsedId.data}」不存在` } };
      return { status: 200, body: { ok: true, id: parsedId.data } };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/check-access',
    handler: async (req) => {
      const parsed = CheckAccessRequestSchema.safeParse(req.body);
      if (!parsed.success) return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
      const d = parsed.data;
      const settings = readStorageSettings(ctx);
      let { sourceType, repoOrUrl, revision, filename } = d;
      let source: ReturnType<typeof library.get> = null;
      if (d.sourceId) {
        source = library.get(d.sourceId);
        if (!source) return { status: 404, body: { ok: false, error: `模型源「${d.sourceId}」不存在` } };
        if (!buildStorageFavorite(source, toModelAssetSource(source), settings.hfEndpoint)) {
          return { status: 400, body: { ok: false, error: '模型收藏的源地址需要重新核对' } };
        }
        sourceType = source.sourceType;
        repoOrUrl = source.repoOrUrl;
        revision = revision ?? source.revision;
        filename = filename ?? source.filename;
      }
      try {
        resolveModelAssetSource(
          { role: source?.role ?? 'transformer', sourceType: sourceType!, repoOrUrl: repoOrUrl!, revision: revision ?? 'main', filename, targetSubdir: '', requiresAuth: source?.requiresAuth ?? false },
          { hfEndpoint: settings.hfEndpoint, preferMirror: d.preferMirror },
        );
      } catch (err) {
        const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err), [d.token]);
        return { status: 400, body: { ok: false, error: msg, detail: msg } };
      }
      const token = d.token ?? (source?.requiresAuth === false ? undefined : pickTokenForSource(sourceType!, ctx, settings));
      const res = await checkSourceAccess({
        sourceType: sourceType!, repoOrUrl: repoOrUrl!, revision, filename, token,
        role: source?.role, requiresAuth: source?.requiresAuth, signal: req.signal,
        hfEndpoint: settings.hfEndpoint, preferMirror: d.preferMirror,
      });
      return { status: 200, body: res };
    },
  });

  ctx.registerRoute({
    method: 'GET',
    path: '/cache',
    handler:async(req)=>{
      try{return {body:req.query.live==='1'?await cache.status(req.signal):buildCacheStatusResponse(ctx),status:200};}
      catch(e){return {status:409,body:{ok:false,error:e instanceof Error?e.message:'无法读取缓存'}};}
    },
  });

  ctx.registerRoute({
    method: 'DELETE',
    path: '/cache/:key',
    handler: async (req) => {
      const parsedKey = CacheKeySchema.safeParse(req.params.key ?? '');
      if (!parsedKey.success) {
        return { status: 400, body: { ok: false, error: '无效的缓存键（必须为 64 位小写十六进制 SHA-256）' } };
      }
      let evicted=false;
      try{evicted=await cache.evict(parsedKey.data,false,req.signal);}
      catch(e){return {status:409,body:{error:e instanceof Error?e.message:'资源被占用'}};}
      if (!evicted) {
        return { status: 404, body: { ok: false, error: '缓存卷未挂载或指定缓存条目不存在' } };
      }
      ctx.events.emit({ type: 'storage.cache.changed' });
      return { status: 200, body: { ok: true, key: parsedKey.data, evicted: true } };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/archive',
    handler: async (req) => {
      const parsed = ArchiveArtifactRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            ok: false, destinations: [], failures: [], fileCount: 0, weightCount: 0,
            totalBytes: 0, skippedTargets: [], error: formatZodError(parsed.error.issues),
          },
        };
      }
      const d = parsed.data;
      const settings = readStorageSettings(ctx);
      const result = await archiveArtifacts(
        { localArtifactDir: d.localArtifactDir, runId: d.runId, jobName: d.jobName, targets: d.targets },
        {
          cloudArchiveRootDir: settings.cloudArchiveRootDir || undefined,
          defaultComfyLoraDir: settings.comfyLoraDir || undefined,
          useDefaultComfyLoraDir: d.useDefaultComfyLoraDir === true,
          logger: ctx.logger,
        },
      );
      const status = result.ok
        ? 200
        : result.failures.length > 0 && result.failures.every((f) => f.code === 'conflict_preserved')
          ? 409
          : 400;
      return { status, body: result };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/download-to-session',
    handler: async (req) => {
      const parsed = DownloadToSessionRequestSchema.safeParse(req.body);
      if (!parsed.success) return downloadErrorResponse(400, formatZodError(parsed.error.issues));
      const d = parsed.data;
      const settings = readStorageSettings(ctx);
      const assets: ModelAssetSource[] = [...(d.assets ?? [])];
      for (const id of d.sourceIds ?? []) {
        const entry = library.get(id);
        if (!entry) return downloadErrorResponse(404, `模型源「${id}」不存在`);
        const favorite = buildStorageFavorite(entry, toModelAssetSource(entry), settings.hfEndpoint);
        if (!favorite) return downloadErrorResponse(400, '模型收藏的源地址需要重新核对');
        assets.push(favorite.asset);
      }
      try {
        validateRemoteTargetDir(d.remoteTargetDir);
        const plans = assets.map((a) =>
          resolveModelAssetSource(a, { hfEndpoint: settings.hfEndpoint, preferMirror: d.preferMirror }),
        );
        resolveBatchDownloadTargets(plans, d.remoteTargetDir);
      } catch (err) {
        return downloadErrorResponse(400, sanitizeSecretText(err instanceof Error ? err.message : String(err)));
      }
      const target = await resolveTargetSession(ctx, {
        providerId: d.providerId, sessionId: d.sessionId, sessionName: d.sessionName,
      });
      if ('error' in target) return downloadErrorResponse(400, target.error);

      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      if (req.signal.aborted) ctrl.abort();
      else req.signal.addEventListener('abort', onAbort, { once: true });
      activeControllers.add(ctrl);
      try {
        const result=await transfers.ensureAssetsOnSession({
          session:target.session,assets,remoteTargetDir:d.remoteTargetDir,preferMirror:d.preferMirror,
          useRemoteCache:d.useRemoteCache,signal:ctrl.signal,
        },d.concurrency);
        return {
          status: result.ok ? 200 : 502,
          body: { ...result, sessionId: target.session.id, sessionName: target.session.name },
        };
      } finally {
        req.signal.removeEventListener('abort', onAbort);
        activeControllers.delete(ctrl);
      }
    },
  });
}
