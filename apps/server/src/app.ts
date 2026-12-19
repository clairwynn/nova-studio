import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import {
  CoreCapabilityRegistry,
  EventBus,
  NovaDatabase,
  PluginManager,
  RunOrchestrator,
} from '@nova/core';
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

  const app = Fastify({ logger: false, bodyLimit: 512 * 1024 * 1024 });

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  });

  // Accept raw octet-stream for zip plugin installs & archive streaming
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser('application/zip', { parseAs: 'buffer' }, (_req, body, done) => {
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
  app.get('/api/core/events', (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': req.headers.origin || '*',
    });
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

    req.raw.on('close', () => {
      clearInterval(ping);
      sub.dispose();
    });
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

  app.post('/api/core/plugins/install-zip', async (req, reply) => {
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
    try {
      if (action === 'enable') return { ok: true, plugin: await plugins.enablePlugin(pluginId) };
      if (action === 'disable') return { ok: true, plugin: await plugins.disablePlugin(pluginId) };
      if (action === 'reload') return { ok: true, plugin: await plugins.reloadPlugin(pluginId) };
      if (action === 'uninstall') {
        await plugins.uninstallPlugin(pluginId);
        return { ok: true };
      }
      return reply.code(400).send({ ok: false, error: `未知插件操作：${action}` });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/core/plugins/:pluginId/client.mjs', async (req, reply) => {
    const { pluginId } = req.params as { pluginId: string };
    const filePath = plugins.getClientBundlePath(pluginId);
    if (!filePath) {
      return reply.code(404).send({ error: '插件客户端模块不可用' });
    }
    const content = fs.readFileSync(filePath, 'utf8');
    return reply
      .header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(content);
  });

  // --- Capabilities & Settings ---
  app.get('/api/core/capabilities', async () => ({
    computeProviders: registry.listComputeProviders().map((p) => ({ id: p.id, displayName: p.displayName })),
    trainingEngines: await Promise.all(
      registry.listTrainingEngines().map(async (e) => ({
        id: e.id,
        displayName: e.displayName,
        description: e.description,
        versionInfo: await e.getVersionInfo(),
      })),
    ),
    hasDatasetProvider: registry.getDatasetProvider() !== null,
  }));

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
          fields: p.manifest.contributes.settings,
          values: db.getScopeSettings(p.manifest.id, true),
        })),
    ];
    return { scopes };
  });

  app.put('/api/core/settings/:scope', async (req) => {
    const { scope } = req.params as { scope: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pluginDesc = scope === 'core' ? null : plugins.getPlugin(scope);
    const fields = scope === 'core' ? CORE_SETTINGS_SCHEMA : (pluginDesc?.manifest.contributes.settings ?? []);
    const secretKeys = new Set(fields.filter((f) => f.secret).map((f) => f.key));

    for (const [k, v] of Object.entries(body)) {
      if (secretKeys.has(k) && v === '__REDACTED__') continue;
      db.setSetting(scope, k, v, secretKeys.has(k));
    }
    events.emit({ type: 'settings.changed', scope });
    return { ok: true, values: db.getScopeSettings(scope, true) };
  });

  // --- Unified Runs API ---
  app.get('/api/core/runs', async (req) => {
    const q = req.query as { kind?: 'train' | 'comfyui' | 'workload'; limit?: string };
    return { runs: runs.listRuns({ kind: q.kind, limit: q.limit ? Number(q.limit) : 50 }) };
  });

  app.get('/api/core/runs/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = runs.getRun(runId);
    if (!run) return reply.code(404).send({ error: '找不到该运行记录' });
    return { run, logs: runs.listLogs(runId, { limit: 400 }) };
  });

  app.get('/api/core/runs/:runId/logs', async (req) => {
    const { runId } = req.params as { runId: string };
    const q = req.query as { sinceSeq?: string; limit?: string };
    return {
      logs: runs.listLogs(runId, {
        sinceSeq: q.sinceSeq ? Number(q.sinceSeq) : 0,
        limit: q.limit ? Number(q.limit) : 400,
      }),
    };
  });

  // --- External CLI / MCP Control Plane (two-stage gated + Bearer token) ---
  registerControlApi({ app, db, registry, plugins, dataDir });

  // --- Dynamic Plugin Route Dispatcher ---
  app.all('/api/plugins/:pluginId/*', async (req, reply) => {
    const params = req.params as { pluginId: string; '*': string };
    const matched = plugins.matchRoute(params.pluginId, req.method, `/${params['*'] || ''}`);
    if (!matched) {
      return reply.code(404).send({ ok: false, error: `插件路由未找到或插件未启用：${params.pluginId}/${params['*']}` });
    }
    const abortCtrl = new AbortController();
    req.raw.on('close', () => {
      if (!reply.raw.writableEnded) abortCtrl.abort();
    });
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
    close: async () => {
      await plugins.shutdownAll();
      await app.close();
      db.close();
    },
  };
}
