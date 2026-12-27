import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { ComputeSession } from '@nova/plugin-sdk';
import {
  CoreCapabilityRegistry,
  EventBus,
  NovaDatabase,
  PluginInUseError,
  PluginManager,
  PluginUpgradeRollbackError,
  RunOrchestrator,
} from '@nova/core';
import { registerControlApi } from './controlApi.js';
import { registerCoreDiscoveryRoutes } from './coreDiscoveryRoutes.js';
import { pluginCompatibilityMap, registerPluginDiagnosticsExport } from './pluginDiagnosticsExport.js';
import { getDashboardBusiness } from './coreDashboard.js';
import { registerCoreSettingsRoutes } from './settingsRoutes.js';
import { registerRunSearchRoute } from './spotlightRunRoute.js';
import { registerPluginInstallRoutes } from './pluginInstallRoutes.js';
import { registerLoopbackAccess } from './loopbackAccess.js';
import { registerEventStream } from './eventStream.js';
import { serverVersion } from './serverVersion.js';
import { confirmReleaseTarget, readComputeSessions } from './computeSessionOverview.js';

export interface NovaServerOptions {
  rootDir: string;
  dataDir: string;
  builtinPluginsDir?: string;
  userPluginsDir?: string;
  webDistDir?: string;
  dbPath?: string;
  deferReady?: boolean;
}

export interface KernelInstance { protocol: 1; pid: number; launchId: string; }

export interface NovaServerContext {
  app: FastifyInstance;
  db: NovaDatabase;
  events: EventBus;
  registry: CoreCapabilityRegistry;
  runs: RunOrchestrator;
  plugins: PluginManager;
  controlToken: string;
  controlTokenFile: string;
  instance: Readonly<KernelInstance>;
  getEventStreamSnapshot: ReturnType<typeof registerEventStream>['snapshot'];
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

  let ready = !opts.deferReady;
  const instance: Readonly<KernelInstance> = Object.freeze({
    protocol: 1, pid: process.pid, launchId: randomBytes(16).toString('hex'),
  });
  await registerLoopbackAccess(app, () => ready);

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
      version: serverVersion,
      instance,
      uptimeSec: Math.floor(process.uptime()),
      pluginsTotal: list.length,
      pluginsActive: list.filter((p) => p.status === 'active').length,
      runsActive: runs.countActiveRuns(),
    };
  });

  const eventStream = registerEventStream(app, events);

  // --- Core Discovery API (/plugins, /capabilities, /diagnostics) ---
  registerCoreDiscoveryRoutes({ app, plugins, registry, serverVersion, getCompatibility: () => pluginCompatibilityMap(plugins, db) });
  registerPluginDiagnosticsExport(app, plugins, db);
  app.get('/api/core/dashboard', async () => getDashboardBusiness(registry));

  // --- Plugin Management API ---
  app.post('/api/core/plugins/scan', async () => {
    const list = await plugins.discoverAndLoadAll();
    return { ok: true, plugins: list };
  });

  registerPluginInstallRoutes(app, plugins);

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
      if (err instanceof PluginUpgradeRollbackError) {
        return reply.code(err.rolledBack ? 422 : 500).send({
          ok: false, code: err.code, error: err.message, stage: err.stage,
          rolledBack: err.rolledBack, restoredVersion: err.restoredVersion,
        });
      }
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

  const isReusedSession = (session: ComputeSession): boolean => session.reused === true ||
    runs.listActiveRunsForPlugin(session.providerId).some((run) => {
      const attached = run.session;
      if (!attached?.reused || attached.providerId !== session.providerId) return false;
      if (attached.accountId && session.accountId && attached.accountId !== session.accountId) return false;
      return attached.endpoint && session.endpoint ? attached.endpoint === session.endpoint : attached.id === session.id;
    });

  // --- Provider-Agnostic Compute Aggregation (used by QuitGuard & multi-provider tooling) ---
  app.get('/api/core/compute/sessions', async (req) => {
    const q = req.query as { fresh?: string };
    const bypassCache = q.fresh === '1' || q.fresh === 'true';
    const overview = await readComputeSessions(registry.listComputeProviders(), bypassCache);
    return { ...overview, sessions: overview.sessions.map((session) =>
      isReusedSession(session) ? { ...session, reused: true } : session) };
  });

  app.post('/api/core/compute/stop', async (req, reply) => {
    const body = (req.body ?? {}) as { providerId?: unknown; session?: unknown };
    if (typeof body.providerId !== 'string' || !body.providerId || body.session === undefined) {
      return reply.code(400).send({ ok: false, error: '缺少 providerId 或 session 参数' });
    }
    const provider = registry.getComputeProvider(body.providerId);
    const changed = () => reply.code(409).send({
      ok: false, code: 'compute_session_changed', error: '云端会话无法核实或已变化，本次未发出停卡命令',
    });
    if (!provider?.releaseConfirmedSession) return changed();
    const target = await confirmReleaseTarget(provider, body.session);
    if (!target || isReusedSession(target.session) || registry.getComputeProvider(body.providerId) !== provider || reply.raw.destroyed) return changed();

    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    reply.raw.once('close', abort);
    try {
      await provider.releaseConfirmedSession({
        ...target, deadlineMs: Date.now() + 8_000, signal: cancellation.signal,
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'compute_session_changed') return changed();
      return reply.code(502).send({ ok: false, error: '停卡结果未能确认，请重新核查会话状态' });
    } finally {
      reply.raw.off('close', abort);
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
  const controlApi = registerControlApi({ app, db, registry, plugins, dataDir, launchId: instance.launchId });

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

  let closing: Promise<void> | undefined;
  return {
    app, db, events, registry, runs, plugins, instance,
    controlToken: controlApi.token,
    controlTokenFile: controlApi.tokenFile,
    getEventStreamSnapshot: eventStream.snapshot,
    publishControlToken: (port: number) => {
      if (closing) throw new Error('微内核正在退出');
      controlApi.publishTokenFile(port);
      ready = true;
    },
    close: () => {
      if (closing) return closing;
      ready = false;
      closing = (async () => {
        try {
          await eventStream.close();
          await plugins.shutdownAll();
        } finally {
          try {
            app.server.closeAllConnections?.();
            await app.close();
          } finally {
            controlApi.cleanup();
            db.close();
          }
        }
      })();
      return closing;
    },
  };
}
