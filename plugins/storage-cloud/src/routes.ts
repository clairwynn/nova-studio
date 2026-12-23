import type { ModelAssetSource, PluginContext, PluginHttpResponse } from '@nova/plugin-sdk';
import { ModelLibraryError, toModelAssetSource } from './modelLibrary.js';
import {
  executeRemoteDownload,
  resolveBatchDownloadTargets,
  validateRemoteTargetDir,
} from './remoteDownloader.js';
import {
  buildSourceProviderStatus,
  pickTokenForSource,
  readCoreHfToken,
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
    body: {
      ok: false,
      resolvedPaths: {},
      cacheHits: 0,
      downloadedBytes: 0,
      elapsedMs: 0,
      error,
    },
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
      if (cat && !cat.success) {
        return { status: 400, body: { ok: false, error: '无效的模型分类筛选参数' } };
      }
      const st = req.query.sourceType ? CloudSourceTypeSchema.safeParse(req.query.sourceType) : null;
      if (st && !st.success) {
        return { status: 400, body: { ok: false, error: '无效的源站类型筛选参数' } };
      }
      const sources = library.list({
        category: cat?.data,
        sourceType: st?.data,
        query: req.query.q?.trim() || undefined,
      });
      return { status: 200, body: { ok: true, sources, status: await buildSourceProviderStatus(ctx) } };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/sources',
    handler: async (req) => {
      const parsed = CreateModelSourceInputSchema.safeParse(req.body);
      if (!parsed.success) {
        return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
      }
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
        if (err instanceof ModelLibraryError) {
          return { status: err.status, body: { ok: false, error: err.message } };
        }
        if (err instanceof SourceValidationError) {
          return { status: 400, body: { ok: false, error: err.message } };
        }
        const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err));
        return { status: 400, body: { ok: false, error: msg } };
      }
    },
  });

  ctx.registerRoute({
    method: 'DELETE',
    path: '/sources/:id',
    handler: async (req) => {
      const parsedId = SourceIdSchema.safeParse(req.params.id ?? '');
      if (!parsedId.success) return { status: 400, body: { ok: false, error: '无效的模型源 ID' } };
      if (!library.remove(parsedId.data)) {
        return { status: 404, body: { ok: false, error: `模型源「${parsedId.data}」不存在` } };
      }
      return { status: 200, body: { ok: true, id: parsedId.data } };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/check-access',
    handler: async (req) => {
      const parsed = CheckAccessRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return { status: 400, body: { ok: false, error: formatZodError(parsed.error.issues) } };
      }
      const d = parsed.data;
      const settings = readStorageSettings(ctx);
      let { sourceType, repoOrUrl, revision, filename } = d;
      if (d.sourceId) {
        const entry = library.get(d.sourceId);
        if (!entry) return { status: 404, body: { ok: false, error: `模型源「${d.sourceId}」不存在` } };
        sourceType = entry.sourceType;
        repoOrUrl = entry.repoOrUrl;
        revision = revision ?? entry.revision;
        filename = filename ?? entry.filename;
      }
      try {
        resolveModelAssetSource(
          {
            role: 'transformer',
            sourceType: sourceType!,
            repoOrUrl: repoOrUrl!,
            revision: revision ?? 'main',
            filename,
            targetSubdir: '',
            requiresAuth: false,
          },
          { hfEndpoint: settings.hfEndpoint, preferMirror: d.preferMirror },
        );
      } catch (err) {
        const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err), [d.token]);
        return { status: 400, body: { ok: false, error: msg, detail: msg } };
      }
      const token = d.token ?? pickTokenForSource(sourceType!, ctx, settings);
      const res = await checkSourceAccess({
        sourceType: sourceType!,
        repoOrUrl: repoOrUrl!,
        revision,
        filename,
        token,
        hfEndpoint: settings.hfEndpoint,
        preferMirror: d.preferMirror,
      });
      return { status: 200, body: res };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/download-to-session',
    handler: async (req) => {
      const parsed = DownloadToSessionRequestSchema.safeParse(req.body);
      if (!parsed.success) return downloadErrorResponse(400, formatZodError(parsed.error.issues));
      const d = parsed.data;
      const assets: ModelAssetSource[] = [...(d.assets ?? [])];
      for (const id of d.sourceIds ?? []) {
        const entry = library.get(id);
        if (!entry) return downloadErrorResponse(404, `模型源「${id}」不存在`);
        assets.push(toModelAssetSource(entry));
      }
      const settings = readStorageSettings(ctx);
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
        providerId: d.providerId,
        sessionId: d.sessionId,
        sessionName: d.sessionName,
      });
      if ('error' in target) return downloadErrorResponse(400, target.error);

      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      if (req.signal.aborted) {
        ctrl.abort();
      } else {
        req.signal.addEventListener('abort', onAbort, { once: true });
      }
      activeControllers.add(ctrl);
      try {
        const result = await executeRemoteDownload({
          computeProvider: ctx.registry.getComputeProvider(target.providerId),
          request: {
            session: target.session,
            assets,
            remoteTargetDir: d.remoteTargetDir,
            preferMirror: d.preferMirror,
            hfToken: readCoreHfToken(ctx) || undefined,
            civitaiToken: settings.civitaiToken || undefined,
            signal: ctrl.signal,
          },
          hfEndpoint: settings.hfEndpoint,
          modelscopeToken: settings.modelscopeToken || undefined,
          concurrency: d.concurrency ?? settings.downloadConcurrency,
          onEmitEvent: (ev) => ctx.events.emit(ev),
          logger: ctx.logger,
        });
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
