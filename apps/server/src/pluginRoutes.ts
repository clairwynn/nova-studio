import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PluginUpload } from '@stelaxis/plugin-sdk';
import { acceptBinaryUploads, archiveLimit, ordinaryLimit, requestLifetime, UploadError, withBinaryUpload } from './binaryUpload.js';
import { LegacyRunReadOnlyError, type PluginManager } from '@stelaxis/core';
import { writesLegacyRun, rejectLegacyWrite } from './runRoutes.js';
import { handlerFailure } from './serviceLog.js';

export function readActivationVersion(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return undefined;
  const version = Number(value);
  return Number.isSafeInteger(version) ? version : undefined;
}

// Keep request streams out of JSON validation, including legacy history checks.
// Unmodified plugins still see the same Buffer via both body and rawRequest.body.
function takeBinaryBody(req: FastifyRequest) {
  if (!(req.body instanceof Readable)) return;
  const stream = req.body;
  req.body = undefined;
  return { stream, setLegacyBody(value: Buffer) { req.body = value; } };
}

export function registerPluginRoutes(app: FastifyInstance, plugins: PluginManager, dataDir: string) {
  void app.register(async scope => {
    acceptBinaryUploads(scope);
    registerDispatcher(scope, plugins, dataDir);
  });
}

function registerDispatcher(app: FastifyInstance, plugins: PluginManager, dataDir: string) {
  app.all('/api/plugins/:pluginId/*', { bodyLimit: ordinaryLimit }, async (req, reply) => {
    const params = req.params as { pluginId: string; '*': string };
    const retiredResponse = { ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED', message: '插件状态已变更，请重试', error: '插件状态已变更，请重试' };
    const retired = () => reply.code(409).send(retiredResponse);
    // Fastify has decoded the wildcard already. The catalog's route matcher
    // decodes named segments, so pass literal percent signs through intact.
    const path = `/${params['*'] || ''}`;
    const subPath = path.replaceAll('%', '%25');
    const version = readActivationVersion(req.headers['x-stelaxis-plugin-activation']);
    if (plugins.isRetiredRoute(params.pluginId, version, req.method, subPath)) return retired();
    const matched = plugins.matchRoute(params.pluginId, req.method, subPath);
    if (!matched) return reply.code(404).send({ ok: false, error: `插件路由未找到或插件未启用：${params.pluginId}/${params['*']}` });
    if (version !== undefined && version !== plugins.getPlugin(params.pluginId)?.loadedAt) {
      return reply.code(409).send({ ok: false, code: 'PLUGIN_VERSION_MISMATCH', message: retiredResponse.message, error: retiredResponse.error });
    }
    if (matched.signal.aborted) return retired();
    const binary = takeBinaryBody(req);
    if (writesLegacyRun(req, matched.params)) return rejectLegacyWrite(reply);
    const lifetime = requestLifetime(req, reply, matched.signal);
    try {
      const dispatch = async (upload?: PluginUpload) => matched.route.handler({
        method: req.method,
        path,
        query: (req.query ?? {}) as Record<string, string | undefined>,
        params: matched.params,
        body: req.body,
        upload,
        headers: req.headers as Record<string, string | undefined>,
        rawRequest: req,
        rawReply: reply,
        signal: lifetime.signal,
      });
      const staged = matched.route.binaryUpload === 'staged';
      const limit = staged || matched.route.rawBody === true ? archiveLimit : ordinaryLimit;
      const res = binary ? await withBinaryUpload(binary.stream, req.headers, {
        dataDir, limit, allowEmpty: !staged, signal: lifetime.signal,
      }, async file => {
        if (staged) return dispatch(file.upload);
        binary.setLegacyBody(await file.legacyBody());
        lifetime.signal.throwIfAborted();
        return dispatch();
      }) : await dispatch();
      if (res.handled || reply.sent) return;
      if (matched.signal.aborted) return retired();
      if (res.headers) {
        for (const [hk, hv] of Object.entries(res.headers)) {
          reply.header(hk, hv);
        }
      }
      return reply.code(res.status ?? 200).send(res.body ?? { ok: true });
    } catch (err) {
      if (reply.sent) return;
      if (matched.signal.aborted) return retired();
      if (lifetime.signal.aborted) return;
      if (err instanceof UploadError) {
        if (!req.raw.complete) reply.header('connection', 'close');
        return reply.code(err.statusCode).send({ ok: false, error: err.message });
      }
      if (err instanceof LegacyRunReadOnlyError) return rejectLegacyWrite(reply);
      req.log.error(handlerFailure('PLUGIN_HANDLER_FAILED', err));
      return reply.code(500).send({
        ok: false, code: 'PLUGIN_HANDLER_FAILED',
        message: '插件处理请求时出错，请核对插件状态', error: '插件处理请求时出错，请核对插件状态',
      });
    } finally {
      lifetime.dispose();
    }
  });
}
