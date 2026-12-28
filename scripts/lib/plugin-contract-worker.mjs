import fs from 'node:fs';
import path from 'node:path';
import { createHook } from 'node:async_hooks';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as core from '../../packages/core/dist/index.js';

const workspace = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const capabilityMethods = [
  'registerComputeProvider', 'registerTrainingEngine', 'registerDatasetProvider',
  'registerStorageProvider', 'registerWorkflowPort', 'registerTrainingWorkload', 'registerDiagnostic',
  'registerResourceRefProvider', 'registerDatasetTaggerProvider', 'registerDatasetCollectorProvider', 'registerComfyWorkload',
];

function blockNetwork() {
  let attempted = false;
  const deny = () => {
    attempted = true;
    throw new Error('离线契约验证不允许网络请求');
  };
  for (const [moduleName, methods] of [
    ['http', ['request', 'get', 'createServer']],
    ['https', ['request', 'get', 'createServer']],
    ['http2', ['connect', 'createServer', 'createSecureServer']],
    ['net', ['connect', 'createConnection', 'createServer']],
    ['tls', ['connect', 'createServer']],
    ['dgram', ['createSocket']],
    ['dns', ['lookup', 'resolve', 'reverse']],
    ['dns/promises', ['lookup', 'resolve', 'reverse']],
  ]) {
    const mod = require('node:' + moduleName);
    for (const key of methods) mod[key] = deny;
  }
  const net = require('node:net');
  net.Socket.prototype.connect = deny;
  net.Server.prototype.listen = deny;
  if (globalThis.WebSocket) globalThis.WebSocket = class { constructor() { deny(); } };
  if (globalThis.EventSource) globalThis.EventSource = class { constructor() { deny(); } };
  globalThis.fetch = deny;
  syncBuiltinESMExports();
  return () => attempted;
}

function installRegistrationProbe(target, methods, live) {
  for (const name of methods) {
    if (typeof target[name] !== 'function') continue;
    const call = target[name].bind(target);
    target[name] = (...args) => {
      const registration = call(...args);
      if (!registration || typeof registration.dispose !== 'function') return registration;
      const key = { name };
      live.add(key);
      return {
        dispose: () => {
          const outcome = registration.dispose();
          if (outcome && typeof outcome.then === 'function') {
            return outcome.then(() => { live.delete(key); });
          }
          live.delete(key);
          return outcome;
        },
      };
    };
  }
}

function trackTimers(id) {
  const tracked = new Map();
  const needle = '/' + id + '/';
  const hook = createHook({
    init(asyncId, type, _parent, resource) {
      if (type !== 'Timeout' && type !== 'Immediate') return;
      if (new Error().stack?.replaceAll('\\', '/').includes(needle)) tracked.set(asyncId, { type, resource });
    },
    destroy(asyncId) { tracked.delete(asyncId); },
  });
  hook.enable();
  return {
    snapshot: () => new Set([...tracked].filter(([, { resource }]) => !resource._destroyed).map(([id]) => id)),
    close: () => {
      hook.disable();
      for (const { type, resource } of tracked.values()) {
        if (type === 'Immediate') clearImmediate(resource);
        else clearTimeout(resource);
      }
    },
  };
}

function listenerSnapshot() {
  return new Set(process.eventNames().flatMap((event) => process.rawListeners(event)));
}

function assertBackendActive(manager, id) {
  const plugin = manager.getPlugin(id);
  if (!plugin || plugin.status !== 'active' || !plugin.enabled) {
    throw new Error('插件激活失败: ' + (plugin?.lastError ? redactMessage(plugin.lastError) : '缺少活动状态'));
  }
  return plugin;
}

function routeTests(manager, id) {
  const routes = manager.entries?.get(id)?.routes;
  if (!Array.isArray(routes)) throw new Error('微内核路由核验接口不可用');
  const seen = new Set();
  return routes.map((route) => {
    const concrete = route.path.split('/').map((segment) => segment.startsWith(':') ? 'verify' : segment).join('/');
    const key = route.method + ' ' + route.path;
    if (!/^\//u.test(route.path) || seen.has(key)) throw new Error('插件重复登记路由或路由无效');
    seen.add(key);
    const current = manager.matchRoute(id, route.method, concrete);
    if (!current || current.signal.aborted) throw new Error('活动路由不可匹配');
    return { method: route.method, path: concrete, signal: current.signal };
  });
}

function unchangedRoutes(manager, id, retired, expectedNew = []) {
  for (const route of retired) {
    if (!route.signal.aborted) throw new Error('旧的插件路由未取消');
    const matched = manager.matchRoute(id, route.method, route.path);
    if (expectedNew.length ? !matched || matched.signal.aborted : matched) {
      throw new Error('热停用或重载后的路由状态异常');
    }
  }
}

async function checkClient(manager, plugin) {
  if (!plugin.manifest.entry.client) return false;
  const file = manager.getClientBundlePath(plugin.manifest.id);
  if (!file) throw new Error('活动插件的前端产物不可用');
  const React = require('react');
  globalThis.__STELAXIS_HOST__ = {
    React,
    ReactDOM: require('react-dom'),
    jsxRuntime: require('react/jsx-runtime'),
    ui: await import('../../packages/ui/dist/index.js'),
    icons: require('lucide-react'),
    defineClientPlugin: (module) => module,
  };
  const mod = (await import(pathToFileURL(file).href)).default;
  if (!mod || typeof mod !== 'object'
      || (plugin.manifest.contributes.navItems.length > 0 && typeof mod.Page !== 'function')
      || (plugin.manifest.contributes.topbarWidget && typeof mod.TopbarWidget !== 'function')) {
    throw new Error('前端产物默认导出与清单贡献不一致');
  }
  return true;
}

async function run() {
  const [sandbox, source, id, official] = process.argv.slice(2);
  const builtinPluginsDir = official === 'all' ? path.join(workspace, 'plugins') : path.join(sandbox, 'none');
  const requestedOfficialCount = official === 'all'
    ? fs.readdirSync(builtinPluginsDir, { withFileTypes: true }).filter((entry) => (
        entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join(builtinPluginsDir, entry.name, 'stelaxis.plugin.json'))
      )).length
    : 0;
  if (official === 'all' && requestedOfficialCount === 0) throw new Error('官方插件目录为空');
  const triedNetwork = blockNetwork();
  const db = new core.StelaxisDatabase(':memory:');
  const events = new core.EventBus();
  const registry = new core.CoreCapabilityRegistry();
  const runs = new core.RunOrchestrator(db, events);
  const liveRegistrations = new Set();
  installRegistrationProbe(events, ['on', 'subscribeAll'], liveRegistrations);
  installRegistrationProbe(registry, capabilityMethods, liveRegistrations);
  installRegistrationProbe(runs, ['registerReattachHandler', 'acquireGlobalGrabLock', 'acquireSessionLock'], liveRegistrations);
  const timers = trackTimers(id);
  const manager = new core.PluginManager({
    builtinPluginsDir,
    userPluginsDir: path.join(sandbox, 'plugins'),
    appDataRoot: path.join(sandbox, 'state'),
  }, db, events, registry, runs);
  try {
    const builtins = await manager.discoverAndLoadAll();
    if (builtins.length !== requestedOfficialCount || builtins.some((p) => p.status !== 'active' || p.manifest.apiVersion !== '3')) {
      throw new Error('官方插件实际活动数与模式不匹配，all 模式需先完整构建');
    }
    const baseline = new Set(liveRegistrations);
    const baselineListeners = listenerSnapshot();
    const externalRegistrations = () => [...liveRegistrations].filter((item) => !baseline.has(item));
    const checkReleased = async () => {
      await nextTurn();
      await nextTurn();
      if (externalRegistrations().length || timers.snapshot().size
          || [...listenerSnapshot()].some((ref) => !baselineListeners.has(ref))) {
        throw new Error('热卸载后仍有事件订阅、能力、计时器或进程监听未释放');
      }
    };

    await manager.installFromFolder(source);
    const plugin = assertBackendActive(manager, id);
    const clientExecuted = await checkClient(manager, plugin);
    const firstRoutes = routeTests(manager, id);
    const checkStatus = async () => {
      const statusRoute = manager.matchRoute(id, 'GET', '/status');
      if (!statusRoute) return;
      const response = await statusRoute.route.handler({
        method: 'GET', path: '/status', query: {}, params: statusRoute.params, body: null,
        headers: {}, signal: statusRoute.signal,
      });
      if (!response || (response.status != null && (response.status < 200 || response.status >= 300))) {
        throw new Error('插件状态路由响应异常');
      }
    };
    await checkStatus();
    const firstRegistrations = externalRegistrations();
    const firstTimers = timers.snapshot();
    await manager.reloadPlugin(id);
    assertBackendActive(manager, id);
    const reloadedRoutes = routeTests(manager, id);
    await checkStatus();
    unchangedRoutes(manager, id, firstRoutes, reloadedRoutes);
    if (firstRoutes.length !== reloadedRoutes.length
        || firstRegistrations.length !== externalRegistrations().length
        || firstRegistrations.some((registration) => liveRegistrations.has(registration))
        || [...timers.snapshot()].some((timer) => firstTimers.has(timer))) {
      throw new Error('热重载后路由或登记异常，仍有旧计时器或订阅未释放');
    }

    const retired = routeTests(manager, id);
    await manager.disablePlugin(id);
    unchangedRoutes(manager, id, retired);
    if (manager.getClientBundlePath(id)) throw new Error('停用后仍可装载前端产物');
    await checkReleased();
    await manager.reloadPlugin(id);
    if (manager.getPlugin(id)?.status !== 'disabled') throw new Error('重载意外开启已停用插件');
    await manager.enablePlugin(id);
    assertBackendActive(manager, id);
    const lastRoutes = routeTests(manager, id);
    await checkStatus();
    await manager.uninstallPlugin(id);
    unchangedRoutes(manager, id, lastRoutes);
    if (manager.getPlugin(id) || fs.existsSync(path.join(sandbox, 'plugins', id))) {
      throw new Error('卸载后仍留有插件目录或登记项');
    }
    await checkReleased();
    if (triedNetwork()) throw new Error('插件尝试发起离线验证所禁止的网络请求');
    return {
      officialActive: requestedOfficialCount,
      serverExecuted: Boolean(plugin.manifest.entry.server),
      clientExecuted,
      routes: firstRoutes.length,
      registrations: firstRegistrations.length,
      retainedResources: 0,
    };
  } finally {
    try { await manager.shutdownAll(); } finally {
      timers.close();
      db.close();
    }
  }
}

function redactMessage(value) {
  return String(value ?? '')
    .replace(/(?:[a-z]:[/\\]|file:\/\/\/|\/(?:tmp|home|Users)\/)[^\r\n"'、，。]+/gi, '[path]')
    .replace(/(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '[email]')
    .replace(/\b(?:https?:\/\/|(?:token|password|api[_ -]?key)\s*[=:]|bearer\s+)[^\s,;]+/gi, '[private]')
    .slice(0, 220);
}

try {
  const result = await run();
  process.stdout.write('STELAXIS_CONTRACT ' + JSON.stringify({ ok: true, result }) + '\n', () => process.exit(0));
} catch (error) {
  const msg = error?.message?.startsWith('离线') || error?.message?.startsWith('插件')
    || error?.message?.includes('路由') || error?.message?.includes('热') || error?.message?.startsWith('官方')
    || error?.code === 'ERR_ACCESS_DENIED' ? redactMessage(error.message) : '外部插件产物运行异常';
  process.stdout.write('STELAXIS_CONTRACT ' + JSON.stringify({ ok: false, error: msg }) + '\n', () => process.exit(1));
}
