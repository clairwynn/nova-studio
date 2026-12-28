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
  app.all('/api/plugins/:pluginId/*', { bodyLimit: 512 * 1024 * 1024 }, async (req, reply) => {
    const params = req.params as { pluginId: string; '*': string };
    const retiredResponse = { ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED', error: '插件状态已变更，请重试' };
    const subPath = `/${params['*'] || ''}`;
    const version = readActivationVersion(req.headers['x-stelaxis-plugin-activation']);
    if (plugins.isRetiredRoute(params.pluginId, version, req.method, subPath)) return retiredResponse;
    const matched = plugins.matchRoute(params.pluginId, req.method, subPath);
    if (!matched) return reply.code(404).send({ ok: false, error: `插件路由未找到或插件未启用：${params.pluginId}/${params['*']}` });
    if (version !== undefined && version !== plugins.getPlugin(params.pluginId)?.loadedAt) {
      return reply.code(409).send({ ok: false, code: 'PLUGIN_VERSION_MISMATCH', error: retiredResponse.error });
    }
    if (matched.signal.aborted) return retiredResponse;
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
      if (matched.signal.aborted) return retiredResponse;
      if (res.headers) {
        for (const [hk, hv] of Object.entries(res.headers)) {
          reply.header(hk, hv);
        }
      }
      return reply.code(res.status ?? 200).send(res.body ?? { ok: true });
    } catch (err) {
      if (reply.sent) return;
      if (matched.signal.aborted) return retiredResponse;
      if (err instanceof LegacyRunReadOnlyError) return rejectLegacyWrite(reply);
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(500).send({ ok: false, error: message });
    } finally {
      reply.raw.off('close', onClose);
    }
  });
}
