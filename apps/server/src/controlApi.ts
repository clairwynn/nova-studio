import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CoreCapabilityRegistry, NovaDatabase, PluginManager } from '@nova/core';

export interface ControlApiDeps {
  app: FastifyInstance;
  db: NovaDatabase;
  registry: CoreCapabilityRegistry;
  plugins: PluginManager;
  dataDir: string;
  launchId: string;
}

export function checkExternalControlPermission(opts: {
  expectedToken: string;
  authHeader: string | undefined;
  controlEnabled: boolean;
  changesEnabled: boolean;
  mutating: boolean;
}): { ok: true } | { ok: false; status: number; code: string; message: string } {
  const provided = opts.authHeader?.startsWith('Bearer ') ? opts.authHeader.slice(7).trim() : '';
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(opts.expectedToken, 'utf8');
  if (!provided || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, code: 'unauthorized', message: '缺少或无效的本机控制令牌 (Bearer Token)' };
  }
  if (!opts.controlEnabled) {
    return {
      ok: false,
      status: 403,
      code: 'control_not_allowed',
      message: '请先在星枢「系统设置」中开启「允许外部 CLI / MCP 控制（只读）」',
    };
  }
  if (opts.mutating && !opts.changesEnabled) {
    return {
      ok: false,
      status: 403,
      code: 'changes_not_allowed',
      message: '请先在星枢「系统设置」中开启「允许外部 CLI / MCP 修改（开卡/停卡/执行）」',
    };
  }
  return { ok: true };
}

/**
 * Registers local Bearer-token protected `/api/control/*` endpoints gated by
 * two-stage user permissions (read-only toggle + mutating toggle) for nova-ctl & nova-mcp.
 */
export function registerControlApi(
  deps: ControlApiDeps,
): { tokenFile: string; token: string; publishTokenFile: (port?: number) => void; cleanup: () => void } {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(deps.dataDir, 'control-token.json');
  let published = false;

  // Both publish and removal use the data directory's SQLite writer lock. This
  // keeps an older process from unlinking a newer owner's atomically replaced file.
  const withTokenFileLock = (update: () => void) => {
    deps.db.db.exec('BEGIN IMMEDIATE');
    try {
      update();
      deps.db.db.exec('COMMIT');
    } catch (err) {
      try { deps.db.db.exec('ROLLBACK'); } catch { /* keep the original error */ }
      throw err;
    }
  };

  const publishTokenFile = (port?: number) => {
    const listenPort = port ?? Number(process.env.NOVA_PORT || process.env.PORT || 8675);
    fs.mkdirSync(deps.dataDir, { recursive: true });
    const temporary = path.join(deps.dataDir, '.control-token-' + crypto.randomUUID());
    try {
      const owner = { token, port: listenPort, pid: process.pid, launchId: deps.launchId };
      fs.writeFileSync(temporary, JSON.stringify(owner, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      withTokenFileLock(() => fs.renameSync(temporary, tokenFile));
      published = true;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  };

  const cleanup = () => {
    if (!published) return;
    try {
      withTokenFileLock(() => {
        if (!fs.existsSync(tokenFile)) return;
        const meta = JSON.parse(fs.readFileSync(tokenFile, 'utf8')) as { pid?: number; token?: string; launchId?: string };
        if (meta.pid === process.pid && meta.launchId === deps.launchId && meta.token === token) {
          fs.unlinkSync(tokenFile);
        }
      });
    } catch {
      // A stale file will be replaced on the next successful launch.
    }
  };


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

  const extractRequestedProviderId = (req: FastifyRequest): string | undefined => {
    const q = req.query as { providerId?: string } | undefined;
    if (q?.providerId && typeof q.providerId === 'string') return q.providerId;
    const b = req.body as { providerId?: string } | undefined;
    if (b?.providerId && typeof b.providerId === 'string') return b.providerId;
    return undefined;
  };

  const resolveProvider = (req: FastifyRequest) => {
    const reqId = extractRequestedProviderId(req);
    return { reqId, provider: deps.registry.getComputeProvider(reqId) };
  };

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
    if (!matched) return null;
    const abortCtrl = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) abortCtrl.abort();
    };
    reply.raw.on('close', onClose);
    try {
      return await matched.route.handler({
        method,
        path: subPath,
        query,
        params: matched.params,
        body,
        headers: {},
        rawRequest: req,
        rawReply: reply,
        signal: abortCtrl.signal,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { status: 500, body: { ok: false, error: { code: 'internal_error', message } } };
    } finally {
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
      if (routeRes && (routeRes.status ?? 200) < 400) {
        providerData = routeRes.body;
      } else {
        try {
          providerData = { overview: await provider.getOverview() };
        } catch (err) {
          providerData = { error: err instanceof Error ? err.message : String(err) };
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
    if (!provider) {
      return reply.code(503).send({
        ok: false,
        error: { code: 'provider_unavailable', message: reqId ? `算力插件未启用：${reqId}` : '未启用任何算力插件' },
      });
    }
    try {
      const ov = await provider.getOverview();
      return { ok: true, providerId: provider.id, data: { accounts: ov.accounts ?? [], active: ov.activeAccountId ?? null } };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: err instanceof Error ? err.message : String(err) } });
    }
  });

  deps.app.get('/api/control/sessions', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const { reqId, provider } = resolveProvider(req);
    if (!provider) {
      return reply.code(503).send({
        ok: false,
        error: { code: 'provider_unavailable', message: reqId ? `算力插件未启用：${reqId}` : '未启用任何算力插件' },
      });
    }
    try {
      const ov = await provider.getOverview();
      return { ok: true, providerId: provider.id, data: { sessions: ov.sessions ?? [], forwards: ov.forwards ?? [] } };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: err instanceof Error ? err.message : String(err) } });
    }
  });

  deps.app.get('/api/control/usage', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const { reqId, provider } = resolveProvider(req);
    if (!provider) {
      return reply.code(503).send({
        ok: false,
        error: { code: 'provider_unavailable', message: reqId ? `算力插件未启用：${reqId}` : '未启用任何算力插件' },
      });
    }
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
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: err instanceof Error ? err.message : String(err) } });
    }
  });

  deps.app.post('/api/control/refresh', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const { reqId, provider } = resolveProvider(req);
    if (!provider) {
      return reply.code(503).send({
        ok: false,
        error: { code: 'provider_unavailable', message: reqId ? `算力插件未启用：${reqId}` : '未启用任何算力插件' },
      });
    }
    try {
      const ov = await provider.getOverview({ bypassCache: true });
      return { ...ov, ok: true, providerId: provider.id };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: err instanceof Error ? err.message : String(err) } });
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
      const { reqId, provider } = resolveProvider(req);
      if (!provider) {
        return reply.code(503).send({
          ok: false,
          error: { code: 'provider_unavailable', message: reqId ? `算力插件未启用：${reqId}` : '未启用任何算力插件' },
        });
      }
      const routeRes = await dispatchProviderRoute(provider.id, req, reply, item.method ?? 'POST', item.target, req.body, {});
      if (routeRes) {
        return reply.code(routeRes.status ?? 200).send(routeRes.body);
      }
      // Generic ComputeProvider SDK fallback for non-Colab compute plugins
      const body = (req.body ?? {}) as Record<string, unknown>;
      try {
        if (item.route === '/api/control/stop') {
          const ov = await provider.getOverview();
          const target = ov.sessions.find(
            (s) => s.name === body.sessionName || (body.endpoint && s.endpoint === body.endpoint),
          );
          if (!target) return reply.code(404).send({ ok: false, error: { code: 'not_found', message: '找不到目标会话' } });
          await provider.release(target);
          return { ok: true };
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
          error: { code: 'internal_error', message: err instanceof Error ? err.message : String(err) },
        });
      }
    });
  }

  return { tokenFile, token, publishTokenFile, cleanup };
}
