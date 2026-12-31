import { checkExternalControlPermission, createControlAccess } from './controlAccess.js';
export { checkExternalControlPermission } from './controlAccess.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ComputeStopRequestSchema, PluginActionOptionsSchema } from '@stelaxis/plugin-sdk';
import { rejectLegacyWrite, writesLegacyPayload } from './runRoutes.js';
import type { CoreCapabilityRegistry, StelaxisDatabase, PluginManager, RunOrchestrator } from '@stelaxis/core';
import { releaseVerifiedCompute } from './computeRoutes.js';
import { handlerFailure } from './serviceLog.js';
import { controlReply } from './controlReply.js';

function controlError(req: FastifyRequest, err: unknown) {
  req.log.error(handlerFailure('CONTROL_HANDLER_FAILED', err));
  return '算力插件处理请求失败';
}

const controlBodySchema = PluginActionOptionsSchema.pick({}).passthrough().optional().default({});

export interface ControlApiDeps {
  app: FastifyInstance;
  db: StelaxisDatabase;
  registry: CoreCapabilityRegistry;
  plugins: PluginManager;
  runs: RunOrchestrator;
  dataDir: string;
  launchId: string;
}

/**
 * Registers local Bearer-token protected `/api/control/*` endpoints gated by
 * two-stage user permissions (read-only toggle + mutating toggle) for stelaxis-ctl & stelaxis-mcp.
 */
export function registerControlApi(
  deps: ControlApiDeps,
): { tokenFile: string; token: string; publishTokenFile: (port?: number) => void; cleanup: () => void } {
  const { tokenFile, token, publishTokenFile, cleanup } = createControlAccess(deps);

  const guard = (req: FastifyRequest, reply: FastifyReply, mutating: boolean): FastifyReply | null => {
    const check = checkExternalControlPermission({
      expectedToken: token,
      authHeader: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      controlEnabled: Boolean(deps.db.getSetting<boolean>('core', 'externalControlEnabled', false)),
      changesEnabled: Boolean(deps.db.getSetting<boolean>('core', 'externalChangesEnabled', false)),
      mutating,
    });
    if (!check.ok) {
      return reply.code(check.status).send({ ok: false, error: { code: check.code, message: check.message } });
    }
    return null;
  };

  const extractRequestedProviderId = (req: FastifyRequest, body?: Record<string, unknown>): string | undefined => {
    const q = req.query as { providerId?: string } | undefined;
    if (q?.providerId && typeof q.providerId === 'string') return q.providerId;
    if (typeof body?.providerId === 'string' && body.providerId) return body.providerId;
    return undefined;
  };

  const resolveProvider = (req: FastifyRequest, body?: Record<string, unknown>) => {
    const reqId = extractRequestedProviderId(req, body);
    return { reqId, provider: deps.registry.getComputeProvider(reqId) };
  };

  const providerUnavailable = (reply: FastifyReply, reqId?: string) =>
    reply.code(503).send({
      ok: false,
      error: { code: 'provider_unavailable', message: reqId ? `算力插件未启用：${reqId}` : '未启用任何算力插件' },
    });

  const dispatchProviderRoute = async (
    pluginId: string,
    req: FastifyRequest,
    reply: FastifyReply,
    method: 'GET' | 'POST',
    subPath: string,
    body?: unknown,
    query: Record<string, string | undefined> = {},
  ) => {
    const matched = deps.plugins.matchRoute(pluginId, method, subPath);
    if (!matched) {
      return deps.plugins.isRetiredRoute(pluginId, undefined, method, subPath)
        ? { status: 409, body: { ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED', message: '插件状态已变更' } }
        : null;
    }
    if (writesLegacyPayload(method, matched.params, query, body)) {
      rejectLegacyWrite(reply);
      return { handled: true };
    }
    const contentType = req.headers['content-type'];
    const abortCtrl = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) abortCtrl.abort();
    };
    reply.raw.on('close', onClose);
    const signal = AbortSignal.any([abortCtrl.signal, matched.signal]);
    const bridge = controlReply(reply, signal);
    try {
      const result = await matched.route.handler({
        method,
        path: subPath,
        query,
        params: matched.params,
        body,
        headers: typeof contentType === 'string' ? { 'content-type': contentType } : {},
        rawReply: bridge.response,
        signal,
      });
      if (reply.sent) return { handled: true };
      if (result.handled) throw new Error('控制响应未发出');
      if (!matched.signal.aborted) return result;
      return { status: 409, body: { ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED', message: '插件状态已变更' } };
    } catch (error) {
      if (reply.sent) return { handled: true };
      req.log.error(handlerFailure('CONTROL_HANDLER_FAILED', error));
      if (matched.signal.aborted) {
        return { status: 409, body: { ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED', message: '插件状态已变更' } };
      }
      return { status: 500, body: { ok: false, error: { code: 'internal_error', message: '算力插件处理请求失败' } } };
    } finally {
      bridge.close();
      reply.raw.off('close', onClose);
    }
  };

  // Always available even in 0-plugin mode
  deps.app.get('/api/control/status', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const pluginList = deps.plugins.listPlugins();
    const providers = deps.registry.listComputeProviders();
    const { provider } = resolveProvider(req);
    let providerData: unknown = null;
    if (provider) {
      const routeRes = await dispatchProviderRoute(provider.id, req, reply, 'GET', '/state');
      if (routeRes?.handled || reply.sent) return;
      if (routeRes?.status === 409) return reply.code(409).send(routeRes.body);
      if (routeRes && (routeRes.status ?? 200) < 400) {
        providerData = routeRes.body;
      } else {
        try {
          providerData = { overview: await provider.getOverview() };
        } catch (err) {
          providerData = { error: controlError(req, err) };
        }
      }
    }
    return reply.code(200).send({
      ok: true,
      changesAllowed: Boolean(deps.db.getSetting<boolean>('core', 'externalChangesEnabled', false)),
      plugins: pluginList.map((p) => ({
        id: p.manifest.id,
        name: p.manifest.name,
        version: p.manifest.version,
        category: p.manifest.category,
        status: p.status,
        enabled: p.enabled,
      })),
      computeProviders: providers.map((p) => ({ id: p.id, displayName: p.displayName })),
      activeProviderId: provider?.id ?? null,
      data: providerData,
    });
  });

  deps.app.get('/api/control/accounts', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const { reqId, provider } = resolveProvider(req);
    if (!provider) return providerUnavailable(reply, reqId);
    try {
      const ov = await provider.getOverview();
      return { ok: true, providerId: provider.id, data: { accounts: ov.accounts ?? [], active: ov.activeAccountId ?? null } };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: controlError(req, err) } });
    }
  });

  deps.app.get('/api/control/sessions', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const { reqId, provider } = resolveProvider(req);
    if (!provider) return providerUnavailable(reply, reqId);
    try {
      const ov = await provider.getOverview();
      return { ok: true, providerId: provider.id, data: { sessions: ov.sessions ?? [], forwards: ov.forwards ?? [] } };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: controlError(req, err) } });
    }
  });

  deps.app.get('/api/control/usage', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const { reqId, provider } = resolveProvider(req);
    if (!provider) return providerUnavailable(reply, reqId);
    try {
      const ov = await provider.getOverview({ bypassCache: true });
      return {
        ok: true,
        providerId: provider.id,
        data: {
          accounts: ov.accounts ?? [],
          totalBalanceCu: ov.totalBalanceCu ?? null,
          totalBurnRateCuPerHour: ov.totalBurnRateCuPerHour ?? null,
        },
      };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: controlError(req, err) } });
    }
  });

  deps.app.post('/api/control/refresh', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const parsed = controlBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: { code: 'invalid_body', message: '请求载荷必须是 JSON 对象' } });
    }
    const { reqId, provider } = resolveProvider(req, parsed.data);
    if (!provider) return providerUnavailable(reply, reqId);
    try {
      const ov = await provider.getOverview({ bypassCache: true });
      return { ...ov, ok: true, providerId: provider.id };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: controlError(req, err) } });
    }
  });

  const mutatingMap: { route: string; target: string; method?: 'GET' | 'POST' }[] = [
    { route: '/api/control/start', target: '/sessions/start' },
    { route: '/api/control/stop', target: '/stop' },
    { route: '/api/control/extend', target: '/extend' },
    { route: '/api/control/set-auto-stop', target: '/sessions/set-auto-stop' },
    { route: '/api/control/cancel-auto-stop', target: '/sessions/cancel-auto-stop' },
    { route: '/api/control/forward', target: '/forward' },
    { route: '/api/control/close-forward', target: '/close-forward' },
    { route: '/api/control/switch-account', target: '/switch-account' },
    { route: '/api/control/exec', target: '/exec' },
    { route: '/api/control/cancel', target: '/sessions/cancel-provision' },
  ];

  for (const item of mutatingMap) {
    deps.app.post(item.route, async (req, reply) => {
      const denied = guard(req, reply, true);
      if (denied) return denied;
      const parsed = controlBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, error: { code: 'invalid_body', message: '请求载荷必须是 JSON 对象' } });
      }
      const body = parsed.data;
      if (writesLegacyPayload(req.method, {}, req.query, body)) return rejectLegacyWrite(reply);
      const { reqId, provider } = resolveProvider(req, body);
      if (!provider) return providerUnavailable(reply, reqId);
      const routeRes = await dispatchProviderRoute(provider.id, req, reply, item.method ?? 'POST', item.target, body, {});
      if (routeRes?.handled || reply.sent) return;
      if (routeRes) {
        return reply.code(routeRes.status ?? 200).send(routeRes.body);
      }
      // Generic ComputeProvider SDK fallback for non-Colab compute plugins
      try {
        if (item.route === '/api/control/stop') {
          const stop = ComputeStopRequestSchema.passthrough().safeParse(body);
          if (!stop.success) return reply.code(400).send({ ok: false, error: '缺少 providerId 或 session 参数' });
          return releaseVerifiedCompute(deps.registry, deps.runs, stop.data, reply, provider);
        }
        if (item.route === '/api/control/extend') {
          const ov = await provider.getOverview();
          const target = ov.sessions.find((s) => s.name === body.sessionName);
          if (!target) return reply.code(404).send({ ok: false, error: { code: 'not_found', message: '找不到目标会话' } });
          return await provider.extend(target);
        }
        if (item.route === '/api/control/close-forward') {
          await provider.closePortForward(Number(body.localPort));
          return { ok: true };
        }
        if (item.route === '/api/control/switch-account' && provider.switchAccount) {
          return await provider.switchAccount(String(body.accountId || ''));
        }
        if (item.route === '/api/control/exec') {
          const ov = await provider.getOverview();
          const target = ov.sessions.find((s) => s.name === body.sessionName);
          if (!target) return reply.code(404).send({ ok: false, error: { code: 'not_found', message: '找不到目标会话' } });
          return await provider.exec(target, String(body.code || ''));
        }
        return reply.code(501).send({
          ok: false,
          error: { code: 'not_supported', message: `当前算力插件 ${provider.id} 未实现扩展控制指令 ${item.route}` },
        });
      } catch (err) {
        return reply.code(500).send({
          ok: false,
          error: { code: 'internal_error', message: controlError(req, err) },
        });
      }
    });
  }

  return { tokenFile, token, publishTokenFile, cleanup };
}
