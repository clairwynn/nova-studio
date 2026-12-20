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
import type { ComputeSession, PluginDiagnosticItem } from '@nova/plugin-sdk';
import { registerControlApi } from './controlApi.js';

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

const CORE_SETTINGS_SCHEMA = [
  {
    key: 'theme',
    label: '界面外观主题',
    description: '默认采用 Apple 浅色极简风格，可随时切换深色或跟随系统',
    type: 'select' as const,
    defaultValue: 'light',
    options: [
      { label: '浅色（Apple 极简优先）', value: 'light' },
      { label: '深色（哑光深空）', value: 'dark' },
      { label: '跟随系统', value: 'system' },
    ],
  },
  {
    key: 'hfToken',
    label: 'Hugging Face 访问令牌 (HF_TOKEN)',
    description: '用于云端下载受限底模，仅以 0600 临时文件注入云端并在退出时销毁',
    type: 'password' as const,
    secret: true,
    placeholder: 'hf_...（选填）',
  },
  {
    key: 'outputDir',
    label: '本地训练产物目录',
    description: '云端训练完成后自动分片回传并解压到此目录（留空则使用默认 data/output）',
    type: 'folder' as const,
    placeholder: '默认使用 data/output',
  },
  {
    key: 'closeToTray',
    label: '点击关闭按钮时最小化到系统托盘',
    description: '开启后点 X 将窗口收起到托盘保持后台监控；关闭后点 X 直接触发退出与计费云卡检查',
    type: 'boolean' as const,
    defaultValue: true,
  },
  {
    key: 'externalControlEnabled',
    label: '允许外部 CLI / MCP 控制（只读查询）',
    description: '开启后本机脚本或 MCP 客户端可携带 data/control-token.json 令牌查询账号、CU 余额与会话',
    type: 'boolean' as const,
    defaultValue: false,
  },
  {
    key: 'externalChangesEnabled',
    label: '允许外部 CLI / MCP 修改（开卡 / 停卡 / 执行 / 转发）',
    description: '仅在上方「只读控制」同时开启时生效；用于让 AI 助手或命令行自动开卡、停卡与执行命令',
    type: 'boolean' as const,
    defaultValue: false,
  },
];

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
    const activeRuns = runs
      .listRuns({ limit: 50 })
      .filter((r) =>
        ['grabbing', 'mounting', 'awaiting_auth', 'uploading', 'installing', 'running', 'finishing', 'cancelling'].includes(
          r.status,
        ),
      );
    return {
      ok: true,
      name: 'Nova Studio',
      version: '2.0.0',
      uptimeSec: Math.floor(process.uptime()),
      pluginsTotal: list.length,
      pluginsActive: list.filter((p) => p.status === 'active').length,
      runsActive: activeRuns.length,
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

  // --- Plugin Management API ---
  app.get('/api/core/plugins', async () => ({ plugins: plugins.listPlugins() }));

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
    const filePath = plugins.getClientBundlePath(pluginId);
    if (!filePath) {
      return reply.code(404).send({ error: '插件客户端模块不可用' });
    }
    try {
      const content = await fs.promises.readFile(filePath, 'utf8');
      return reply
        .header('Content-Type', 'application/javascript; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send(content);
    } catch {
      return reply.code(404).send({ error: '插件客户端模块不可用' });
    }
  });

  // --- Capabilities & Settings ---
  app.get('/api/core/capabilities', async () => {
    const engines = registry.listTrainingEngines();
    const settled = await Promise.allSettled(
      engines.map(async (e) => ({
        id: e.id,
        displayName: e.displayName,
        description: e.description,
        versionInfo: await e.getVersionInfo(),
      })),
    );
    const trainingEngines = settled
      .filter((r): r is PromiseFulfilledResult<{
        id: string;
        displayName: string;
        description: string;
        versionInfo: Awaited<ReturnType<(typeof engines)[number]['getVersionInfo']>>;
      }> => r.status === 'fulfilled')
      .map((r) => r.value);
    return {
      computeProviders: registry.listComputeProviders().map((p) => ({
        id: p.id,
        displayName: p.displayName,
        supportsStorageMount: Boolean(p.mountStorage),
        supportsDirTransfer: Boolean(p.packAndUploadDir && p.downloadAndExtractDir),
      })),
      trainingEngines,
      datasetProviders: registry.listDatasetProviders().map((d) => ({ id: d.id })),
      hasDatasetProvider: registry.listDatasetProviders().length > 0,
    };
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

  // --- Unified Provider & Plugin Diagnostics (zero hardcoded plugin IDs) ---
  app.get('/api/core/diagnostics', async () => {
    const list = plugins.listPlugins();
    const activeCount = list.filter((p) => p.status === 'active').length;
    const checks: PluginDiagnosticItem[] = [
      {
        id: 'core',
        label: 'Nova Studio 微内核服务',
        ok: true,
        severity: 'ok',
        detail: `v2.0.0 · ${activeCount} / ${list.length} 个插件活跃`,
      },
    ];

    const computeProviders = registry.listComputeProviders();
    if (computeProviders.length === 0) {
      checks.push({
        id: 'compute:none',
        label: '云端算力插件（可选）',
        ok: true,
        severity: 'info',
        detail: '当前未启用任何算力插件，可在插件中心按需安装或启用',
      });
    } else {
      const cpSettled = await Promise.allSettled(
        computeProviders.map(async (cp) => {
          if (cp.checkHealth) {
            const res = await cp.checkHealth();
            return res.checks.map((c) => ({
              id: `${cp.id}:${c.id}`,
              label: c.label,
              ok: c.ok,
              severity: (c.ok ? 'ok' : 'warning') as PluginDiagnosticItem['severity'],
              detail: c.detail,
            }));
          }
          return [
            {
              id: `${cp.id}:ready`,
              label: cp.displayName,
              ok: true,
              severity: 'ok' as const,
              detail: '已注册（未声明自定义健康探测）',
            },
          ];
        }),
      );
      cpSettled.forEach((res, idx) => {
        const cp = computeProviders[idx]!;
        if (res.status === 'fulfilled') {
          checks.push(...res.value);
        } else {
          checks.push({
            id: `${cp.id}:error`,
            label: cp.displayName,
            ok: false,
            severity: 'warning',
            detail: res.reason instanceof Error ? res.reason.message : String(res.reason),
          });
        }
      });
    }

    const pluginDiags = await registry.collectDiagnostics();
    checks.push(...pluginDiags);

    const dsProviders = registry.listDatasetProviders();
    if (dsProviders.length === 0) {
      checks.push({
        id: 'datasets:none',
        label: '数据集插件（可选）',
        ok: true,
        severity: 'info',
        detail: '当前未启用数据集提供器插件',
      });
    } else if (!pluginDiags.some((d) => dsProviders.some((dp) => d.id.startsWith(`${dp.id}:`)))) {
      const dsSettled = await Promise.allSettled(dsProviders.map((dp) => dp.listDatasets()));
      const totalDatasets = dsSettled.reduce(
        (sum, r) => sum + (r.status === 'fulfilled' ? r.value.length : 0),
        0,
      );
      checks.push({
        id: 'datasets:summary',
        label: `数据集提供器 (${dsProviders.length})`,
        ok: true,
        severity: 'ok',
        detail: `已就绪，共发现 ${totalDatasets} 个数据集`,
      });
    }

    const ok = checks.every((c) => c.ok);
    return { ok, checks };
  });

  app.get('/api/core/settings', async () => {
    const scopes = [
      {
        scope: 'core',
        title: '通用与外观',
        description: 'Nova Studio 桌面客户端基础偏好与全局凭据',
        fields: CORE_SETTINGS_SCHEMA,
        values: db.getScopeSettings('core', true),
      },
      ...plugins
        .listPlugins()
        .filter((p) => p.manifest.contributes.settings.length > 0)
        .map((p) => ({
          scope: p.manifest.id,
          title: p.manifest.name,
          description: p.manifest.description,
          pluginStatus: p.status,
          pluginEnabled: p.enabled,
          fields: p.manifest.contributes.settings,
          values: db.getScopeSettings(p.manifest.id, true),
        })),
    ];
    return { scopes };
  });

  app.put('/api/core/settings/:scope', async (req, reply) => {
    const { scope } = req.params as { scope: string };
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return reply.code(400).send({ ok: false, error: '设置载荷必须是 JSON 对象' });
    }
    const body = req.body as Record<string, unknown>;
    const pluginDesc = scope === 'core' ? null : plugins.getPlugin(scope);
    if (scope !== 'core' && !pluginDesc) {
      return reply.code(404).send({ ok: false, error: `未知设置作用域：${scope}` });
    }
    const fields = scope === 'core' ? CORE_SETTINGS_SCHEMA : (pluginDesc?.manifest.contributes.settings ?? []);
    const secretKeys = new Set(fields.filter((f) => f.secret || f.type === 'password').map((f) => f.key));

    for (const [k, v] of Object.entries(body)) {
      if (secretKeys.has(k) && v === '__REDACTED__') continue;
      if (v === null || v === undefined) {
        db.deleteSetting(scope, k);
      } else {
        db.setSetting(scope, k, v, secretKeys.has(k));
      }
    }
    events.emit({ type: 'settings.changed', scope });
    return { ok: true, values: db.getScopeSettings(scope, true) };
  });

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
    const matched = plugins.matchRoute(params.pluginId, req.method, `/${params['*'] || ''}`);
    if (!matched) {
      return reply.code(404).send({ ok: false, error: `插件路由未找到或插件未启用：${params.pluginId}/${params['*']}` });
    }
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
        signal: abortCtrl.signal,
      });
      if (res.handled) return;
      if (res.headers) {
        for (const [hk, hv] of Object.entries(res.headers)) {
          reply.header(hk, hv);
        }
      }
      return reply.code(res.status ?? 200).send(res.body ?? { ok: true });
    } catch (err) {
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
