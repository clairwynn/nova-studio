import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { PluginActionOptionsSchema } from '@stelaxis/plugin-sdk';
import {
  CoreCapabilityRegistry,
  LegacyRunHistory,
  type LegacyImportResult,
  EventBus,
  StelaxisDatabase,
  PluginInUseError,
  PluginManager,
  PluginUpgradeRollbackError,
  RunOrchestrator,
} from '@stelaxis/core';
import { readActivationVersion, registerPluginRoutes } from './pluginRoutes.js';
import { registerRunRoutes } from './runRoutes.js';
import { registerControlApi } from './controlApi.js';
import { registerCapabilities } from './capabilities.js';
import { registerCoreDiscoveryRoutes } from './coreDiscoveryRoutes.js';
import { pluginCompatibilityMap, registerPluginDiagnosticsExport } from './pluginDiagnosticsExport.js';
import { getDashboardBusiness } from './coreDashboard.js';
import { registerSystemRoutes } from './systemRoutes.js';
import { registerCoreSettingsRoutes } from './settingsRoutes.js';
import { registerRunSearchRoute } from './spotlightRunRoute.js';
import { registerPluginInstallRoutes } from './pluginInstallRoutes.js';
import { registerErrorResponses } from './errorResponses.js';
import { registerLoopbackAccess } from './loopbackAccess.js';
import { registerEventStream } from './eventStream.js';
import { createServiceLog } from './serviceLog.js';
import { serverVersion } from './serverVersion.js';
import { registerComputeRoutes } from './computeRoutes.js';
import type { LegacyImportPaths } from './legacyImportWorker.js';

export interface StelaxisServerOptions {
  rootDir: string;
  dataDir: string;
  builtinPluginsDir?: string;
  userPluginsDir?: string;
  webDistDir?: string;
  dbPath?: string;
  legacyDbPath?: string;
  legacyImporter?: (paths: LegacyImportPaths) => Promise<LegacyImportResult>;
  kernelLogPath?: string;
  deferReady?: boolean;
}

export interface KernelInstance { protocol: 1; pid: number; launchId: string; }

export interface StelaxisServerContext {
  app: FastifyInstance;
  db: StelaxisDatabase;
  events: EventBus;
  registry: CoreCapabilityRegistry;
  runs: RunOrchestrator;
  plugins: PluginManager;
  controlToken: string;
  controlTokenFile: string;
  instance: Readonly<KernelInstance>;
  getEventStreamSnapshot: ReturnType<typeof registerEventStream>['snapshot'];
  publishControlToken: (port: number) => void;
  importLegacyHistory: () => void;
  close: () => Promise<void>;
}

export async function createStelaxisServer(opts: StelaxisServerOptions): Promise<StelaxisServerContext> {
  const dataDir = path.resolve(opts.dataDir);
  const builtinPluginsDir = opts.builtinPluginsDir ?? path.join(opts.rootDir, 'plugins');
  const userPluginsDir = opts.userPluginsDir ?? path.join(dataDir, 'user-plugins');
  const dbPath = opts.dbPath ?? path.join(dataDir, 'stelaxis.db');
  const webDistDir = opts.webDistDir ?? path.join(opts.rootDir, 'apps', 'web', 'dist');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userPluginsDir, { recursive: true });

  const db = new StelaxisDatabase(dbPath, { legacyDbPath: opts.legacyDbPath });
  const history = new LegacyRunHistory(db);
  let historyStatus: LegacyImportResult = opts.deferReady
    ? { status: opts.legacyDbPath ? 'pending' : 'missing', runs: 0, events: 0 }
    : history.importOnce(opts.legacyDbPath);
  let importing: Promise<void> | undefined;
  const events = new EventBus();
  const registry = new CoreCapabilityRegistry();
  const runs = new RunOrchestrator(db, events, opts.deferReady);
  const plugins = new PluginManager(
    { builtinPluginsDir, userPluginsDir, appDataRoot: dataDir },
    db,
    events,
    registry,
    runs,
  );

  const logFiles = { server: path.join(dataDir, 'logs', 'server.log'), kernel: opts.kernelLogPath };
  const serviceLog = createServiceLog(logFiles.server);
  const app = Fastify({
    logger: { level: 'info', stream: serviceLog },
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    bodyLimit: 4 * 1024 * 1024,
  });

  let ready = !opts.deferReady;
  const instance: Readonly<KernelInstance> = Object.freeze({
    protocol: 1, pid: process.pid, launchId: randomBytes(16).toString('hex'),
  });
  registerErrorResponses(app);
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
      name: 'Stelaxis',
      product: 'Stelaxis',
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
  registerCapabilities(app, registry);
  registerCoreDiscoveryRoutes({ app, plugins, registry, serverVersion, getCompatibility: () => pluginCompatibilityMap(plugins, db) });
  registerPluginDiagnosticsExport(app, plugins, db);
  registerSystemRoutes(app, { dataDir, plugins, db, registry, logFiles });
  app.get('/api/core/dashboard', async () => getDashboardBusiness(registry));

  // --- Plugin Management API ---
  app.post('/api/core/plugins/scan', async () => {
    const list = await plugins.discoverAndLoadAll();
    return { ok: true, plugins: list };
  });

  registerPluginInstallRoutes(app, plugins, dataDir);

  const pluginActionBody = PluginActionOptionsSchema.optional().default({});
  app.post('/api/core/plugins/:pluginId/:action', async (req, reply) => {
    const { pluginId, action } = req.params as { pluginId: string; action: string };
    const parsed = pluginActionBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, code: 'INVALID_PLUGIN_ACTION', error: '插件操作参数无效' });
    const force = parsed.data.force === true;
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

  registerComputeRoutes(app, registry, runs);

  // --- Core & Plugin Settings ---
  registerCoreSettingsRoutes({ app, db, events, plugins });

  registerRunSearchRoute({ app, db, plugins });

  registerRunRoutes(app, runs, history, async () => { await importing; return historyStatus; });

  // --- External CLI / MCP Control Plane (two-stage gated + Bearer token) ---
  const controlApi = registerControlApi({ app, db, registry, plugins, dataDir, launchId: instance.launchId });

  registerPluginRoutes(app, plugins);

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
      app.log.info({ code: 'SERVER_READY' });
    },
    importLegacyHistory: () => {
      if (closing || importing || !opts.deferReady || !opts.legacyDbPath) return;
      const source = opts.legacyDbPath;
      importing = Promise.resolve().then(() => opts.legacyImporter && dbPath !== ':memory:'
        ? opts.legacyImporter({ source, destination: db.dbPath }) : history.importInBackground(source))
        .catch((): LegacyImportResult => ({ status: 'unavailable', runs: 0, events: 0 }))
        .then(status => {
          historyStatus = status;
          if (status.status === 'unavailable') app.log.warn({ code: 'LEGACY_IMPORT_FAILED' });
        });
    },
    close: () => {
      if (closing) return closing;
      ready = false;
      closing = (async () => {
        try {
          await eventStream.close();
          await importing;
          await plugins.shutdownAll();
        } finally {
          try {
            app.server.closeAllConnections?.();
            await app.close();
          } finally {
            await serviceLog.close();
            controlApi.cleanup();
            try { runs.flushLogs(); } finally { db.close(); }
          }
        }
      })();
      return closing;
    },
  };
}
