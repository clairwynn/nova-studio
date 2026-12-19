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

  const publishTokenFile = (port?: number) => {
    const listenPort = port ?? Number(process.env.NOVA_PORT || process.env.PORT || 8675);
    fs.mkdirSync(deps.dataDir, { recursive: true });
    fs.writeFileSync(
      tokenFile,
      JSON.stringify({ token, port: listenPort, pid: process.pid }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
  };

  const cleanup = () => {
    try {
      if (!fs.existsSync(tokenFile)) return;
      const meta = JSON.parse(fs.readFileSync(tokenFile, 'utf8')) as { pid?: number };
      if (meta.pid === process.pid) {
        fs.unlinkSync(tokenFile);
      }
    } catch {
      // ignore cleanup error on shutdown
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

  const dispatchColab = async (
    req: FastifyRequest,
    reply: FastifyReply,
    method: 'GET' | 'POST',
    subPath: string,
    body?: unknown,
    query: Record<string, string | undefined> = {},
  ) => {
    const matched = deps.plugins.matchRoute('nova.provider-colab', method, subPath);
    if (!matched) {
      return { status: 503, body: { ok: false, error: { code: 'provider_unavailable', message: 'Colab 算力插件未启用' } } };
    }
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

  deps.app.get('/api/control/status', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const res = await dispatchColab(req, reply, 'GET', '/state');
    const status = res.status ?? 200;
    if (status >= 400) return reply.code(status).send(res.body);
    return reply.code(status).send({
      ok: true,
      changesAllowed: Boolean(deps.db.getSetting<boolean>('core', 'externalChangesEnabled', false)),
      data: res.body,
    });
  });

  deps.app.get('/api/control/accounts', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const res = await dispatchColab(req, reply, 'GET', '/overview');
    const status = res.status ?? 200;
    if (status >= 400) return reply.code(status).send(res.body);
    const ov = res.body as { accounts?: unknown[]; activeAccountId?: string };
    return { ok: true, data: { accounts: ov.accounts ?? [], active: ov.activeAccountId ?? null } };
  });

  deps.app.get('/api/control/sessions', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const res = await dispatchColab(req, reply, 'GET', '/overview');
    const status = res.status ?? 200;
    if (status >= 400) return reply.code(status).send(res.body);
    const ov = res.body as { sessions?: unknown[]; forwards?: unknown[] };
    return { ok: true, data: { sessions: ov.sessions ?? [], forwards: ov.forwards ?? [] } };
  });

  deps.app.get('/api/control/usage', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const res = await dispatchColab(req, reply, 'GET', '/overview', undefined, { fresh: '1' });
    const status = res.status ?? 200;
    if (status >= 400) return reply.code(status).send(res.body);
    const ov = res.body as {
      accounts?: unknown[];
      totalBalanceCu?: number | null;
      totalBurnRateCuPerHour?: number | null;
    };
    return {
      ok: true,
      data: {
        accounts: ov.accounts ?? [],
        totalBalanceCu: ov.totalBalanceCu ?? null,
        totalBurnRateCuPerHour: ov.totalBurnRateCuPerHour ?? null,
      },
    };
  });

  deps.app.post('/api/control/refresh', async (req, reply) => {
    const denied = guard(req, reply, false);
    if (denied) return denied;
    const res = await dispatchColab(req, reply, 'GET', '/overview', undefined, { fresh: '1' });
    return reply.code(res.status ?? 200).send(res.body);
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
      const res = await dispatchColab(req, reply, item.method ?? 'POST', item.target, req.body, {});
      return reply.code(res.status ?? 200).send(res.body);
    });
  }

  return { tokenFile, token, publishTokenFile, cleanup };
}
