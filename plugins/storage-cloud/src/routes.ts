import type { ModelAssetSource, PluginContext, PluginHttpResponse, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import { archiveArtifacts } from './artifactArchiver.js';
import {CacheKeySchema,computeModelCacheKey} from './cacheIndex.js';
import {assertUnused,type CacheOps} from './cacheOperations.js';
import { ModelLibraryError, toModelAssetSource } from './modelLibrary.js';
import { buildStorageFavorite } from './favoriteIdentity.js';
import {

  resolveBatchDownloadTargets,
  validateRemoteTargetDir,
} from './remoteDownloader.js';
import {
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
  const register=(route:PluginRouteDefinition)=>ctx.registerRoute({...route,async handler(req){
    let result:PluginHttpResponse;
    try{result=await route.handler(req);}
    catch(error){result={status:409,body:{error:error instanceof Error?error.message:'存储操作失败'}};}
    const current=result.body&&typeof result.body==='object'&&!Array.isArray(result.body)?
      result.body as Record<string,unknown>:{};
    if((result.status??200)<400&&current.ok!==false)return result;
    const status=result.status??200;
    const raw=current.message??current.error??current.detail;
    const message=typeof raw==='string'?sanitizeSecretText(raw):'存储操作失败';
    const code=status===404?'NOT_FOUND':status===400?'INVALID_INPUT':status===409?'STORAGE_CONFLICT':
      status===502?'TRANSFER_FAILED':'SOURCE_UNAVAILABLE';
    return {...result,body:{...current,ok:false,code,message,error:message}};
  }});
  register({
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
      // Local marker reads and the bounded provider status are independent.
      // Keep remote scans serial with provider polling to avoid competing requests.
      const details=cache.inventory(storage);
      const provider=()=>buildSourceProviderStatus(ctx,storage);
      const [entries,status]=await Promise.all([details,storage.localCacheVolumeDir?provider():details.then(provider)]);
      const inventory=new Map(entries.filter(item=>item.valid).map(item=>[item.sourceKey??item.key,item]));
      const listed = sources.map((entry) => {
        const favorite = buildStorageFavorite(entry, toModelAssetSource(entry), endpoint);
        const cached=favorite&&inventory.get(computeModelCacheKey(favorite.asset));
        const present=cached&&(!entry.sha256||entry.sha256.toLowerCase()===cached.sha256);
        const place=!present?'仅云端链接':storage.localCacheVolumeDir?'本机缓存':storage.cacheMode==='remote_drive'?'云盘缓存':'会话临时盘';
        return favorite ? { ...entry, revision:favorite.asset.revision,filename:favorite.asset.filename,identity: favorite.identity,place } : { ...entry, repoOrUrl: '请重新核对模型源地址',place };
      });
      return { status: 200, body: { ok: true, sources: listed, status } };
    },
  });

  register({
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

  register({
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

  register({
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
      const requiresAuth=source?.requiresAuth??d.requiresAuth??Boolean(d.token);
      try {
        resolveModelAssetSource(
          { role: source?.role ?? 'transformer', sourceType: sourceType!, repoOrUrl: repoOrUrl!, revision: revision ?? 'main', filename, targetSubdir: '', requiresAuth },
          { hfEndpoint: settings.hfEndpoint, preferMirror: d.preferMirror },
        );
      } catch (err) {
        const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err), [d.token]);
        return { status: 400, body: { ok: false, error: msg, detail: msg } };
      }
      const token = requiresAuth ? d.token ?? pickTokenForSource(sourceType!,ctx,settings) : undefined;
      const res = await checkSourceAccess({
        sourceType: sourceType!, repoOrUrl: repoOrUrl!, revision, filename, token,
        role: source?.role, requiresAuth, signal: req.signal,
        hfEndpoint: settings.hfEndpoint, preferMirror: d.preferMirror,
      });
      return { status: 200, body: res };
    },
  });

  register({
    method: 'GET',
    path: '/cache',
    handler:async(req)=>{
      try{return {body:req.query.live==='1'?await cache.status(req.signal,req.query.refresh==='1'):await cache.cachedStatus(),status:200};}
      catch(e){return {status:409,body:{ok:false,error:e instanceof Error?e.message:'无法读取缓存'}};}
    },
  });

  register({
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
      return { status: 200, body: { ok: true, key: parsedKey.data, evicted: true } };
    },
  });

  register({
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

  register({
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
        },d.concurrency,d.forceRefresh);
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
