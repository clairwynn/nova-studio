import { Transform } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { LegacyRunReadOnlyError, type PluginManager } from '@stelaxis/core';
import { writesLegacyRun, rejectLegacyWrite } from './runRoutes.js';

export function readActivationVersion(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return undefined;
  const version = Number(value);
  return Number.isSafeInteger(version) ? version : undefined;
}

export function registerPluginRoutes(app: FastifyInstance, plugins: PluginManager) {
  // --- Dynamic Plugin Route Dispatcher ---
  app.all('/api/plugins/:pluginId/*', {
    bodyLimit: 512 * 1024 * 1024,
    preParsing: (request, _reply, payload, done) => {
      const content = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
      if (content === 'application/octet-stream' || content === 'application/zip' || content === 'application/x-zip-compressed') {
        done(null, payload);
        return;
      }
      let size = 0;
      const bounded = Object.assign(new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          bounded.receivedEncodedLength = size;
          if (size > 4 * 1024 * 1024) {
            callback(Object.assign(new Error('插件请求体超过 4 MiB'), { statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE' }));
          } else callback(null, chunk);
        },
      }), { receivedEncodedLength: 0 });
      payload.on('error', error => bounded.destroy(error));
      bounded.once('close', () => payload.unpipe(bounded));
      done(null, payload.pipe(bounded));
    },
  }, async (req, reply) => {
    const params = req.params as { pluginId: string; '*': string };
    const retiredResponse = { ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED', message: '插件状态已变更，请重试', error: '插件状态已变更，请重试' };
    const retired = () => reply.code(409).send(retiredResponse);
    const subPath = `/${params['*'] || ''}`;
    const version = readActivationVersion(req.headers['x-stelaxis-plugin-activation']);
    if (plugins.isRetiredRoute(params.pluginId, version, req.method, subPath)) return retired();
    const matched = plugins.matchRoute(params.pluginId, req.method, subPath);
    if (!matched) return reply.code(404).send({ ok: false, error: `插件路由未找到或插件未启用：${params.pluginId}/${params['*']}` });
    if (version !== undefined && version !== plugins.getPlugin(params.pluginId)?.loadedAt) {
      return reply.code(409).send({ ok: false, code: 'PLUGIN_VERSION_MISMATCH', message: retiredResponse.message, error: retiredResponse.error });
    }
    if (matched.signal.aborted) return retired();
    if (writesLegacyRun(req, matched.params)) return rejectLegacyWrite(reply);
    const abortCtrl = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) abortCtrl.abort();
    };
    reply.raw.on('close', onClose);
    try {
      const res = await matched.route.handler({
        method: req.method,
        path: `/${params['*'] || ''}`,
        query: (req.query ?? {}) as Record<string, string | undefined>,
        params: matched.params,
        body: req.body,
        headers: req.headers as Record<string, string | undefined>,
        rawRequest: req,
        rawReply: reply,
        signal: AbortSignal.any([abortCtrl.signal, matched.signal]),
      });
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
      if (err instanceof LegacyRunReadOnlyError) return rejectLegacyWrite(reply);
      req.log.error({ code: 'PLUGIN_HANDLER_FAILED' });
      return reply.code(500).send({
        ok: false, code: 'PLUGIN_HANDLER_FAILED',
        message: '插件处理请求时出错，请核对插件状态', error: '插件处理请求时出错，请核对插件状态',
      });
    } finally {
      reply.raw.off('close', onClose);
    }
  });
}
