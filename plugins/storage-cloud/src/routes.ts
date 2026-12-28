import type { ModelAssetSource, PluginContext, PluginHttpResponse } from '@stelaxis/plugin-sdk';
import { archiveArtifacts } from './artifactArchiver.js';
import { CacheKeySchema, evictCacheEntry } from './cacheIndex.js';
import { ModelLibraryError, toModelAssetSource } from './modelLibrary.js';
import { buildStorageFavorite } from './favoriteIdentity.js';
import {
  executeRemoteDownload,
  resolveBatchDownloadTargets,
  validateRemoteTargetDir,
} from './remoteDownloader.js';
import {
  buildCacheStatusResponse,
  buildSourceProviderStatus,
  pickTokenForSource,
  readCoreHfToken,
  readStorageSettings,
  resolveManageableCacheRoot,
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
      const endpoint = readStorageSettings(ctx).hfEndpoint;
      const listed = sources.map((entry) => {
        const favorite = buildStorageFavorite(entry, toModelAssetSource(entry), endpoint);
        return favorite ? { ...entry, identity: favorite.identity } : { ...entry, repoOrUrl: '请重新核对模型源地址' };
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
      const token = d.token ?? pickTokenForSource(sourceType!, ctx, settings);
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
    handler: async () => ({ status: 200, body: buildCacheStatusResponse(ctx) }),
  });

  ctx.registerRoute({
    method: 'DELETE',
    path: '/cache/:key',
    handler: async (req) => {
      const parsedKey = CacheKeySchema.safeParse(req.params.key ?? '');
      if (!parsedKey.success) {
        return { status: 400, body: { ok: false, error: '无效的缓存键（必须为 64 位小写十六进制 SHA-256）' } };
      }
      const { cacheDir, shouldInspect } = resolveManageableCacheRoot(readStorageSettings(ctx));
      if (!shouldInspect || !evictCacheEntry(cacheDir, parsedKey.data)) {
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
        const result = await executeRemoteDownload({
          computeProvider: ctx.registry.getComputeProvider(target.providerId),
          request: {
            session: target.session,
            assets,
            remoteTargetDir: d.remoteTargetDir,
            preferMirror: d.preferMirror,
            useRemoteCache: d.useRemoteCache,
            hfToken: readCoreHfToken(ctx) || undefined,
            civitaiToken: settings.civitaiToken || undefined,
            signal: ctrl.signal,
          },
          hfEndpoint: settings.hfEndpoint,
          modelscopeToken: settings.modelscopeToken || undefined,
          concurrency: d.concurrency ?? settings.downloadConcurrency,
          remoteCacheEnabled: settings.remoteCacheEnabled,
          remoteCacheDir: settings.remoteCacheDir,
          remoteCacheWriteBack: settings.remoteCacheWriteBack,
          onEmitEvent: (ev) => ctx.events.emit(ev),
          logger: ctx.logger,
        });
        if (
          result.ok &&
          (result.cacheHits > 0 ||
            (settings.remoteCacheEnabled && settings.remoteCacheWriteBack && d.useRemoteCache !== false))
        ) {
          ctx.events.emit({ type: 'storage.cache.changed' });
        }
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
