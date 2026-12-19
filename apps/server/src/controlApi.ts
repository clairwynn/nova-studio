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
  if (!provided || provided !== opts.expectedToken) {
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
export function registerControlApi(deps: ControlApiDeps): { tokenFile: string; token: string } {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(deps.dataDir, 'control-token.json');
  fs.mkdirSync(deps.dataDir, { recursive: true });
  fs.writeFileSync(
    tokenFile,
    JSON.stringify({ token, port: Number(process.env.NOVA_PORT || 8675), pid: process.pid }, null, 2),
    { encoding: 'utf8', mode: 0o600 },
  );

  const guard = (req: FastifyRequest, reply: FastifyReply, mutating: boolean): boolean => {
    const check = checkExternalControlPermission({
      expectedToken: token,
      authHeader: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      controlEnabled: Boolean(deps.db.getSetting<boolean>('core', 'externalControlEnabled', false)),
      changesEnabled: Boolean(deps.db.getSetting<boolean>('core', 'externalChangesEnabled', false)),
      mutating,
    });
    if (!check.ok) {
      void reply.code(check.status).send({ ok: false, error: { code: check.code, message: check.message } });
      return false;
    }
    return true;
  };

  const dispatchColab = async (
    method: 'GET' | 'POST',
    subPath: string,
    body?: unknown,
    query: Record<string, string | undefined> = {},
  ) => {
    const matched = deps.plugins.matchRoute('nova.provider-colab', method, subPath);
    if (!matched) {
      return { status: 503, body: { ok: false, error: { code: 'provider_unavailable', message: 'Colab 算力插件未启用' } } };
    }
    return matched.route.handler({
      method,
      path: subPath,
      query,
      params: matched.params,
      body,
      headers: {},
      rawRequest: {},
      rawReply: {},
      signal: new AbortController().signal,
    });
  };

  deps.app.get('/api/control/status', async (req, reply) => {
    if (!guard(req, reply, false)) return;
    const res = await dispatchColab('GET', '/state');
    return reply.code(res.status ?? 200).send({
      ok: true,
      changesAllowed: Boolean(deps.db.getSetting<boolean>('core', 'externalChangesEnabled', false)),
      data: res.body,
    });
  });

  deps.app.get('/api/control/accounts', async (req, reply) => {
    if (!guard(req, reply, false)) return;
    const res = await dispatchColab('GET', '/overview');
    const ov = res.body as { accounts?: unknown[]; activeAccountId?: string };
    return { ok: true, data: { accounts: ov.accounts ?? [], active: ov.activeAccountId ?? null } };
  });

  deps.app.get('/api/control/sessions', async (req, reply) => {
    if (!guard(req, reply, false)) return;
    const res = await dispatchColab('GET', '/overview');
    const ov = res.body as { sessions?: unknown[]; forwards?: unknown[] };
    return { ok: true, data: { sessions: ov.sessions ?? [], forwards: ov.forwards ?? [] } };
  });

  deps.app.get('/api/control/usage', async (req, reply) => {
    if (!guard(req, reply, false)) return;
    const res = await dispatchColab('GET', '/overview', undefined, { fresh: '1' });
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

  const mutatingMap: { route: string; target: string; method?: 'GET' | 'POST' }[] = [
    { route: '/api/control/refresh', target: '/overview', method: 'GET' },
    { route: '/api/control/start', target: '/sessions/start' },
    { route: '/api/control/stop', target: '/stop' },
    { route: '/api/control/extend', target: '/extend' },
    { route: '/api/control/set-auto-stop', target: '/sessions/set-auto-stop' },
    { route: '/api/control/forward', target: '/forward' },
    { route: '/api/control/close-forward', target: '/close-forward' },
    { route: '/api/control/switch-account', target: '/switch-account' },
    { route: '/api/control/exec', target: '/exec' },
    { route: '/api/control/cancel', target: '/sessions/cancel-provision' },
  ];

  for (const item of mutatingMap) {
    deps.app.post(item.route, async (req, reply) => {
      if (!guard(req, reply, true)) return;
      const res = await dispatchColab(
        item.method ?? 'POST',
        item.target,
        req.body,
        item.route === '/api/control/refresh' ? { fresh: '1' } : {},
      );
      return reply.code(res.status ?? 200).send(res.body);
    });
  }

  return { tokenFile, token };
}
