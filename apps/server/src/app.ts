import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import {
  CoreCapabilityRegistry,
  EventBus,
  NovaDatabase,
  PluginInUseError,
  PluginManager,
  RunOrchestrator,
} from '@nova/core';
import type { ComputeSession } from '@nova/plugin-sdk';
import { registerControlApi } from './controlApi.js';
import { registerCoreDiscoveryRoutes } from './coreDiscoveryRoutes.js';
import { getDashboardBusiness } from './coreDashboard.js';
import { registerCoreSettingsRoutes } from './settingsRoutes.js';
import { registerRunSearchRoute } from './spotlightRunRoute.js';

export interface NovaServerOptions {
  rootDir: string;
  dataDir: string;
  builtinPluginsDir?: string;
  userPluginsDir?: string;
  webDistDir?: string;
  dbPath?: string;
}

export interface NovaServerContext {
  app: FastifyInstance;
  db: NovaDatabase;
  events: EventBus;
  registry: CoreCapabilityRegistry;
  runs: RunOrchestrator;
  plugins: PluginManager;
  controlToken: string;
  controlTokenFile: string;
  publishControlToken: (port: number) => void;
  close: () => Promise<void>;
}

function readActivationVersion(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return undefined;
  const version = Number(value);
  return Number.isSafeInteger(version) ? version : undefined;
}

export async function createNovaServer(opts: NovaServerOptions): Promise<NovaServerContext> {
  const dataDir = path.resolve(opts.dataDir);
  const builtinPluginsDir = opts.builtinPluginsDir ?? path.join(opts.rootDir, 'plugins');
  const userPluginsDir = opts.userPluginsDir ?? path.join(dataDir, 'user-plugins');
  const dbPath = opts.dbPath ?? path.join(dataDir, 'nova.db');
  const webDistDir = opts.webDistDir ?? path.join(opts.rootDir, 'apps', 'web', 'dist');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userPluginsDir, { recursive: true });

  const db = new NovaDatabase(dbPath);
  const events = new EventBus();
  const registry = new CoreCapabilityRegistry();
  const runs = new RunOrchestrator(db, events);
  const plugins = new PluginManager(
    { builtinPluginsDir, userPluginsDir, appDataRoot: dataDir },
    db,
    events,
    registry,
    runs,
  );

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });

  const allowedOrigins = new Set([
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:8675',
    'http://127.0.0.1:8675',
    'http://[::1]:8675',
    'http://tauri.localhost',
    'https://tauri.localhost',
    'tauri://localhost',
  ]);
  const isLoopbackHost = (host: string): boolean => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
  const isTrustedOrigin = (origin: string | undefined, host?: string): boolean => {
    if (!origin) return false;
    const norm = origin.replace(/\/+$/, '');
    if (allowedOrigins.has(norm)) return true;
    if (host && isLoopbackHost(host) && norm.toLowerCase() === `http://${host.toLowerCase()}`) {
      return true;
    }
    return false;
  };
  const isAllowedOrigin = (origin: string | undefined, host?: string): boolean => {
    if (!origin) return true;
    return isTrustedOrigin(origin, host);
  };

  // Security guard: block DNS rebinding (invalid Host) and untrusted cross-origin CSRF
  // Registered BEFORE @fastify/cors so Host/Origin checks and PNA headers also run on OPTIONS preflight.
  app.addHook('onRequest', async (req, reply) => {
    const host = typeof req.headers.host === 'string' ? req.headers.host : '';
    if (host && !isLoopbackHost(host)) {
      return reply.code(403).send({ ok: false, error: { code: 'forbidden_host', message: '拒绝非本机 Host 访问' } });
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (origin && !isTrustedOrigin(origin, host)) {
      return reply.code(403).send({ ok: false, error: { code: 'forbidden_origin', message: '拒绝跨站 Origin 访问' } });
    }
    // Support Chromium / WebView2 Private Network Access preflight for trusted app origins
    if (
      req.method === 'OPTIONS' &&
      req.headers['access-control-request-private-network'] === 'true' &&
      isTrustedOrigin(origin, host)
    ) {
      reply.header('Access-Control-Allow-Private-Network', 'true');
    }
    const fetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : '';
    const isSafeMethod = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
    const hasTrustedOrigin = isTrustedOrigin(origin, host);
    if (!isSafeMethod && fetchSite === 'cross-site' && !hasTrustedOrigin && !req.headers.authorization) {
      return reply.code(403).send({ ok: false, error: { code: 'csrf_blocked', message: '拒绝跨站写操作请求' } });
    }
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      cb(null, isAllowedOrigin(origin));
    },
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  // Accept raw octet-stream & zip MIME variants for plugin installs & archive streaming
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser('application/zip', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser('application/x-zip-compressed', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // --- Core Health ---
  app.get('/api/core/health', async () => {
    const list = plugins.listPlugins();
    return {
      ok: true,
      name: 'Nova Studio',
      version: '2.0.0',
      uptimeSec: Math.floor(process.uptime()),
      pluginsTotal: list.length,
      pluginsActive: list.filter((p) => p.status === 'active').length,
      runsActive: runs.countActiveRuns(),
    };
  });

  // --- Unified SSE Event Bus ---
  const activeSseCleanup = new Set<() => void>();
  app.get('/api/core/events', (req, reply) => {
    reply.hijack();
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    };
    if (origin && isTrustedOrigin(origin, host)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }
    reply.raw.writeHead(200, headers);
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

    const sub = events.subscribeAll((ev) => {
      try {
        reply.raw.write(`event: nova\ndata: ${JSON.stringify(ev)}\n\n`);
      } catch {
        // client disconnected
      }
    });
    const ping = setInterval(() => {
      try {
        reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        // ignore
      }
    }, 20_000);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      activeSseCleanup.delete(cleanup);
      clearInterval(ping);
      sub.dispose();
      try {
        if (!reply.raw.writableEnded) reply.raw.end();
      } catch {
        // ignore
      }
    };
    activeSseCleanup.add(cleanup);
    reply.raw.on('close', cleanup);
    req.raw.on('close', cleanup);
  });

  // --- Core Discovery API (/plugins, /capabilities, /diagnostics) ---
  registerCoreDiscoveryRoutes({ app, plugins, registry });
  app.get('/api/core/dashboard', async () => getDashboardBusiness(registry));

  // --- Plugin Management API ---
  app.post('/api/core/plugins/scan', async () => {
    const list = await plugins.discoverAndLoadAll();
    return { ok: true, plugins: list };
  });

  app.post('/api/core/plugins/install-folder', async (req, reply) => {
    const body = (req.body ?? {}) as { folderPath?: string };
    if (!body.folderPath || typeof body.folderPath !== 'string') {
      return reply.code(400).send({ ok: false, error: '请提供有效的本地插件文件夹路径' });
    }
    try {
      const desc = await plugins.installFromFolder(body.folderPath);
      return { ok: true, plugin: desc };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/core/plugins/install-zip', { bodyLimit: 512 * 1024 * 1024 }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return reply.code(400).send({ ok: false, error: '请上传有效的 .zip 插件压缩包' });
    }
    try {
      const desc = await plugins.installFromZip(req.body);
      return { ok: true, plugin: desc };
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/core/plugins/:pluginId/:action', async (req, reply) => {
    const { pluginId, action } = req.params as { pluginId: string; action: string };
    const body = (req.body ?? {}) as { force?: boolean };
    const force = Boolean(body?.force);
    try {
      if (action === 'enable') return { ok: true, plugin: await plugins.enablePlugin(pluginId) };
      if (action === 'disable') return { ok: true, plugin: await plugins.disablePlugin(pluginId, { force }) };
      if (action === 'reload') return { ok: true, plugin: await plugins.reloadPlugin(pluginId) };
      if (action === 'uninstall') {
        await plugins.uninstallPlugin(pluginId, { force });
        return { ok: true };
      }
      return reply.code(400).send({ ok: false, error: `未知插件操作：${action}` });
    } catch (err) {
      if (err instanceof PluginInUseError) {
        return reply.code(409).send({
          ok: false,
          code: err.code,
          error: err.message,
          activeRuns: err.activeRuns,
        });
      }
      return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/core/plugins/:pluginId/client.mjs', async (req, reply) => {
    const { pluginId } = req.params as { pluginId: string };
    const version = readActivationVersion((req.query as { v?: unknown }).v);
    const retired = () => version !== undefined && plugins.isRetiredClient(pluginId, version);
    const retiredModule = () => reply.header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Cache-Control', 'no-store').send('export default { retired: true };');
    if (retired()) return retiredModule();
    const filePath = plugins.getClientBundlePath(pluginId);
    if (!filePath) {
      return reply.code(404).send({ error: '插件客户端模块不可用' });
    }
    try {
      const content = await fs.promises.readFile(filePath, 'utf8');
      if (retired()) return retiredModule();
      return reply
        .header('Content-Type', 'application/javascript; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send(content);
    } catch {
      if (retired()) return retiredModule();
      return reply.code(404).send({ error: '插件客户端模块不可用' });
    }
  });

  // --- Provider-Agnostic Compute Aggregation (used by QuitGuard & multi-provider tooling) ---
  app.get('/api/core/compute/sessions', async (req) => {
    const q = req.query as { fresh?: string };
    const bypassCache = q.fresh === '1' || q.fresh === 'true';
    const providers = registry.listComputeProviders();
    const settled = await Promise.allSettled(
      providers.map(async (p) => ({
        providerId: p.id,
        displayName: p.displayName,
        overview: await p.getOverview({ bypassCache }),
      })),
    );
    const sessions: ComputeSession[] = [];
    const errors: { providerId: string; error: string }[] = [];
    settled.forEach((res, idx) => {
      const p = providers[idx]!;
      if (res.status === 'fulfilled') {
        for (const s of res.value.overview.sessions) {
          sessions.push({ ...s, providerId: s.providerId || p.id });
        }
      } else {
        errors.push({
          providerId: p.id,
          error: res.reason instanceof Error ? res.reason.message : String(res.reason),
        });
      }
    });
    return { providersCount: providers.length, sessions, errors };
  });

  app.post('/api/core/compute/stop', async (req, reply) => {
    const body = (req.body ?? {}) as { providerId?: string; session?: ComputeSession };
    const providerId = body.providerId || body.session?.providerId;
    if (!providerId || !body.session) {
      return reply.code(400).send({ ok: false, error: '缺少 providerId 或 session 参数' });
    }
    const provider = registry.getComputeProvider(providerId);
    if (!provider) {
      return reply.code(404).send({ ok: false, error: `算力提供器未启用：${providerId}` });
    }
    try {
      await provider.release(body.session);
      return { ok: true };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Core & Plugin Settings ---
  registerCoreSettingsRoutes({ app, db, events, plugins });

  registerRunSearchRoute({ app, db, plugins });

  // --- Unified Runs API ---
  app.get('/api/core/runs', async (req) => {
    const q = req.query as { kind?: string; pluginId?: string; limit?: string };
    const parsedLimit = q.limit !== undefined ? Number(q.limit) : 50;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    return { runs: runs.listRuns({ kind: q.kind, pluginId: q.pluginId, limit }) };
  });

  app.get('/api/core/runs/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = runs.getRun(runId);
    if (!run) return reply.code(404).send({ error: '找不到该运行记录' });
    return { run, logs: runs.listLogs(runId, { limit: 400, tail: true }) };
  });

  app.get('/api/core/runs/:runId/logs', async (req) => {
    const { runId } = req.params as { runId: string };
    const q = req.query as { sinceSeq?: string; limit?: string; tail?: string };
    const parsedSince = q.sinceSeq !== undefined ? Number(q.sinceSeq) : 0;
    const parsedLimit = q.limit !== undefined ? Number(q.limit) : 400;
    return {
      logs: runs.listLogs(runId, {
        sinceSeq: Number.isFinite(parsedSince) ? parsedSince : 0,
        limit: Number.isFinite(parsedLimit) ? parsedLimit : 400,
        tail: q.tail === '1',
      }),
    };
  });

  // --- External CLI / MCP Control Plane (two-stage gated + Bearer token) ---
  const controlApi = registerControlApi({ app, db, registry, plugins, dataDir });

  // --- Dynamic Plugin Route Dispatcher ---
  app.all('/api/plugins/:pluginId/*', { bodyLimit: 512 * 1024 * 1024 }, async (req, reply) => {
    const params = req.params as { pluginId: string; '*': string };
    const retiredResponse = { ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED', error: '插件状态已变更，请重试' };
    const subPath = `/${params['*'] || ''}`;
    const version = readActivationVersion(req.headers['x-nova-plugin-activation']);
    if (plugins.isRetiredRoute(params.pluginId, version, req.method, subPath)) return retiredResponse;
    const matched = plugins.matchRoute(params.pluginId, req.method, subPath);
    if (!matched) return reply.code(404).send({ ok: false, error: `插件路由未找到或插件未启用：${params.pluginId}/${params['*']}` });
    if (version !== undefined && version !== plugins.getPlugin(params.pluginId)?.loadedAt) {
      return reply.code(409).send({ ok: false, code: 'PLUGIN_VERSION_MISMATCH', error: retiredResponse.error });
    }
    if (matched.signal.aborted) return retiredResponse;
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
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(500).send({ ok: false, error: message });
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  // --- Static Web Frontend (production) ---
  if (fs.existsSync(path.join(webDistDir, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDistDir, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'API route not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return {
    app,
    db,
    events,
    registry,
    runs,
    plugins,
    controlToken: controlApi.token,
    controlTokenFile: controlApi.tokenFile,
    publishControlToken: (port: number) => {
      allowedOrigins.add(`http://127.0.0.1:${port}`);
      allowedOrigins.add(`http://localhost:${port}`);
      allowedOrigins.add(`http://[::1]:${port}`);
      controlApi.publishTokenFile(port);
    },
    close: async () => {
      try {
        for (const cleanup of Array.from(activeSseCleanup)) {
          cleanup();
        }
        await plugins.shutdownAll();
        if (typeof app.server?.closeAllConnections === 'function') {
          app.server.closeAllConnections();
        }
        await app.close();
      } finally {
        controlApi.cleanup();
        db.close();
      }
    },
  };
}
