import fs from 'node:fs';
import path from 'node:path';
import type { Disposable, PluginContext } from '@stelaxis/plugin-sdk';
import type { LoadedPluginEntry, PluginManagerOptions } from './pluginEntry.js';
import type { PluginUpgradeActivation } from './pluginUpgradeActivation.js';
import { PluginLifecycleKernelError } from './lifecycleError.js';
import { collectSecretFieldKeys } from './settingsMigration.js';
import type { StelaxisDatabase } from '../db/database.js';
import { SETTINGS_SCHEMA_VERSION_KEY } from '../db/settingsStore.js';
import type { EventBus } from '../events/eventBus.js';
import type { CoreCapabilityRegistry } from '../registry/capabilityRegistry.js';
import type { RunOrchestrator } from '../runs/runOrchestrator.js';

interface ActivationServices {
  opts: PluginManagerOptions;
  storage: StelaxisDatabase;
  registry: CoreCapabilityRegistry;
  events: EventBus;
  runs: RunOrchestrator;
}

export function createScopedContext(
  { opts, registry, storage, runs, events }: ActivationServices,
  entry: LoadedPluginEntry,
  isDisposed: () => boolean,
  onSensitiveAccess?: () => void,
  trial?: PluginUpgradeActivation,
  restoredRoot?: string,
): PluginContext {
  const { manifest, sourcePath } = entry.descriptor;
  const pluginDataDir = path.join(opts.appDataRoot, 'plugin-data', manifest.id);
  fs.mkdirSync(pluginDataDir, { recursive: true });

  const subs = entry.subscriptions;
  const track = (d: Disposable): Disposable => {
    if (isDisposed()) {
      void Promise.resolve(d.dispose()).catch(() => {});
      return { dispose: () => {} };
    }
    let done = false;
    const wrapped: Disposable = {
      dispose: () => {
        if (done) return;
        done = true;
        const idx = subs.indexOf(wrapped);
        if (idx >= 0) subs.splice(idx, 1);
        return d.dispose();
      },
    };
    subs.push(wrapped);
    return wrapped;
  };

  const trackRegister = (fn: () => Disposable): Disposable =>
    isDisposed() ? { dispose: () => {} } : track(trial ? trial.register(fn) : fn());
  const emit = (event: Parameters<EventBus['emit']>[0]) => {
    if (trial) trial.emit(event);
    else events.emit(event);
  };

  const secretFieldKeys = new Set([...collectSecretFieldKeys(manifest), ...trial?.preservedSecretKeys ?? []]);

  const registerCapability = <T extends { id: string }>(
    kind: string,
    item: T,
    lookup: (id: string) => unknown,
    register: () => Disposable,
    registerLocal: () => Disposable | undefined,
  ): Disposable => {
    if (isDisposed()) return { dispose: () => {} };
    try {
      if (trial?.pending) {
        if (lookup(item.id)) throw new Error('duplicate capability');
        const provisional = registerLocal();
        const deferred = trial.register(register);
        return track({ dispose: () => { provisional?.dispose(); return deferred.dispose(); } });
      }
      const tracked = track(register());
      if (!entry.transitioning && entry.descriptor.status === 'active') storage.rememberPluginRunCapabilities(manifest.id, registry.referencesForRunDependency(manifest.id));
      return tracked;
    } catch (err) {
      let occupied = false;
      try {
        occupied = Boolean(item && typeof item.id === 'string' && item.id.length > 0 && lookup(item.id));
      } catch {
        occupied = false;
      }
      if (occupied) {
        throw new PluginLifecycleKernelError(
          'CAPABILITY_CONFLICT',
          `插件 ${manifest.id} 注册${kind}失败：目标能力 ID 已被其他活跃插件占用`,
        );
      }
      throw err;
    }
  };

  const scopedRegistry: PluginContext['registry'] = {
    registerComputeProvider: (p) =>
      registerCapability('算力提供器', p, (id) => registry.getComputeProvider(id), () => registry.registerComputeProvider(p, manifest.id), () => trial?.registry.registerComputeProvider(p)),
    getComputeProvider: (id) => (trial?.pending ? trial.registry.getComputeProvider(id) : undefined) ?? registry.getComputeProvider(id),
    listComputeProviders: () => [...registry.listComputeProviders(), ...(trial?.pending ? trial.registry.listComputeProviders() : [])],
    registerTrainingEngine: (e) =>
      registerCapability('训练器引擎', e, (id) => registry.getTrainingEngine(id), () => registry.registerTrainingEngine(e, manifest.id), () => trial?.registry.registerTrainingEngine(e)),
    getTrainingEngine: (id) => (trial?.pending ? trial.registry.getTrainingEngine(id) : undefined) ?? registry.getTrainingEngine(id),
    listTrainingEngines: () => [...registry.listTrainingEngines(), ...(trial?.pending ? trial.registry.listTrainingEngines() : [])],
    registerDatasetProvider: (dp) =>
      registerCapability('数据集提供器', dp, (id) => registry.getDatasetProvider(id), () => registry.registerDatasetProvider(dp, manifest.id), () => trial?.registry.registerDatasetProvider(dp)),
    getDatasetProvider: (id) => (trial?.pending ? trial.registry.getDatasetProvider(id) : undefined) ?? registry.getDatasetProvider(id),
    listDatasetProviders: () => [...registry.listDatasetProviders(), ...(trial?.pending ? trial.registry.listDatasetProviders() : [])],
    registerStorageProvider: (sp) =>
      registerCapability('存储提供器', sp, (id) => registry.getStorageProvider(id), () => registry.registerStorageProvider(sp, manifest.id), () => trial?.registry.registerStorageProvider(sp)),
    getStorageProvider: (id) => (trial?.pending ? trial.registry.getStorageProvider(id) : undefined) ?? registry.getStorageProvider(id),
    listStorageProviders: () => [...registry.listStorageProviders(), ...(trial?.pending ? trial.registry.listStorageProviders() : [])],
    registerWorkflowPort: (wp) =>
      registerCapability('工作流端口', wp, (id) => registry.getWorkflowPort(id), () => registry.registerWorkflowPort(wp), () => trial?.registry.registerWorkflowPort(wp)),
    getWorkflowPort: (id) => (trial?.pending ? trial.registry.getWorkflowPort(id) : undefined) ?? registry.getWorkflowPort(id),
    listWorkflowPorts: () => [...registry.listWorkflowPorts(), ...(trial?.pending ? trial.registry.listWorkflowPorts() : [])],
    registerTrainingWorkload: (tw) =>
      registerCapability('训练工作负载', tw, (id) => registry.getTrainingWorkload(id), () => registry.registerTrainingWorkload(tw), () => trial?.registry.registerTrainingWorkload(tw)),
    getTrainingWorkload: (id) => (trial?.pending ? trial.registry.getTrainingWorkload(id) : undefined) ?? registry.getTrainingWorkload(id),
    listTrainingWorkloads: () => [...registry.listTrainingWorkloads(), ...(trial?.pending ? trial.registry.listTrainingWorkloads() : [])],
    registerDatasetTaggerProvider: (item) =>
      registerCapability('打标服务', item, (id) => registry.getDatasetTaggerProvider(id), () => registry.registerDatasetTaggerProvider(item), () => trial?.registry.registerDatasetTaggerProvider(item)),
    getDatasetTaggerProvider: (id) => (trial?.pending ? trial.registry.getDatasetTaggerProvider(id) : undefined) ?? registry.getDatasetTaggerProvider(id),
    listDatasetTaggerProviders: () => [...registry.listDatasetTaggerProviders(), ...(trial?.pending ? trial.registry.listDatasetTaggerProviders() : [])],
    registerDatasetCollectorProvider: (item) =>
      registerCapability('采集服务', item, (id) => registry.getDatasetCollectorProvider(id), () => registry.registerDatasetCollectorProvider(item), () => trial?.registry.registerDatasetCollectorProvider(item)),
    getDatasetCollectorProvider: (id) => (trial?.pending ? trial.registry.getDatasetCollectorProvider(id) : undefined) ?? registry.getDatasetCollectorProvider(id),
    listDatasetCollectorProviders: () => [...registry.listDatasetCollectorProviders(), ...(trial?.pending ? trial.registry.listDatasetCollectorProviders() : [])],
    registerComfyWorkload: (item) =>
      registerCapability('ComfyUI 工作负载', item, (id) => registry.getComfyWorkload(id), () => registry.registerComfyWorkload(item), () => trial?.registry.registerComfyWorkload(item)),
    getComfyWorkload: (id) => (trial?.pending ? trial.registry.getComfyWorkload(id) : undefined) ?? registry.getComfyWorkload(id),
    listComfyWorkloads: () => [...registry.listComfyWorkloads(), ...(trial?.pending ? trial.registry.listComfyWorkloads() : [])],
    registerResourceRefProvider: (fn) => trackRegister(() => registry.registerResourceRefProvider(fn)),
    listResourceRefs: (kind, id) => registry.listResourceRefs(kind, id),
  };

  const guardRunWrite = () => {
    if (isDisposed()) throw new PluginLifecycleKernelError('PLUGIN_SCOPE_ENDED', '插件已停用，不能继续写入任务数据');
    trial?.protectRunWrites();
  };

  const scopedRuns: PluginContext['runs'] = {
    createRun: (input) => { guardRunWrite(); return runs.createRun(input); },
    getRun: (id) => runs.getRun(id),
    listRuns: (f) => runs.listRuns(f),
    updateRun: (id, p) => { guardRunWrite(); return runs.updateRun(id, p); },
    appendLog: (r, l, m, met) => { guardRunWrite(); return runs.appendLog(r, l, m, met); },
    listLogs: (r, o) => runs.listLogs(r, o),
    acquireGlobalGrabLock: (owner) => {
      if (isDisposed() || trial?.pending) return null;
      const lock = runs.acquireGlobalGrabLock(owner);
      return lock ? track(lock) : null;
    },
    acquireSessionLock: (key, owner, label) => {
      if (isDisposed() || trial?.pending) return null;
      const lock = runs.acquireSessionLock(key, owner, label);
      return lock ? track(lock) : null;
    },
    getSessionLockOwner: (key) => runs.getSessionLockOwner(key),
    getSessionReleaseHold: (session) => runs.getSessionReleaseHold(session),
    registerReattachHandler: (pid, h) => trackRegister(() => runs.registerReattachHandler(pid, h)),
  };

  const scopedEvents: PluginContext['events'] = {
    emit: (ev) => {
      if (!isDisposed()) emit(ev);
    },
    on: (type, handler) => trackRegister(() => events.on(type, handler)),
  };

  return {
    pluginId: manifest.id,
    manifest,
    rootDir: restoredRoot ?? sourcePath,
    dataDir: pluginDataDir,
    appDataRoot: opts.appDataRoot,
    logger: {
      info: (msg, meta) => console.log(`[plugin:${manifest.id}] ${msg}`, meta ?? ''),
      warn: (msg, meta) => console.warn(`[warn] [plugin:${manifest.id}] ${msg}`, meta ?? ''),
      error: (msg, meta) => console.error(`[plugin:${manifest.id}] ${msg}`, meta ?? ''),
    },
    events: scopedEvents,
    settings: {
      getAll: () => {
        const defaults: Record<string, unknown> = {};
        for (const field of manifest.contributes.settings) {
          if (field.key === SETTINGS_SCHEMA_VERSION_KEY) continue;
          if (field.defaultValue !== undefined) {
            defaults[field.key] = field.defaultValue;
          }
        }
        return { ...defaults, ...(trial?.settings ?? storage).getScopeSettings(manifest.id, false) };
      },
      get: <T = unknown>(key: string, fallback?: T): T => {
        if (key === SETTINGS_SCHEMA_VERSION_KEY) return fallback as T;
        const manifestDefault = manifest.contributes.settings.find((f) => f.key === key)?.defaultValue;
        const resolvedFallback = (fallback !== undefined ? fallback : manifestDefault) as T;
        return (trial?.settings ?? storage).getSetting<T>(manifest.id, key, resolvedFallback);
      },
      set: (key, value, opts) => {
        if (isDisposed()) return;
        let explicitSecret = false;
        try {
          explicitSecret = Boolean(opts?.secret);
        } catch (err) {
          onSensitiveAccess?.();
          throw err;
        }
        const isSecret = explicitSecret || secretFieldKeys.has(key);
        if (isSecret) {
          onSensitiveAccess?.();
        }
        if (key === SETTINGS_SCHEMA_VERSION_KEY) {
          throw new Error(`禁止直接修改内部保留设置键：${SETTINGS_SCHEMA_VERSION_KEY}`);
        }
        (trial?.settings ?? storage).setSetting(manifest.id, key, value, isSecret);
        emit({ type: 'settings.changed', scope: manifest.id });
      },
      getCore: <T = unknown>(key: string, fallback?: T): T => {
        onSensitiveAccess?.();
        return storage.getSetting<T>('core', key, fallback);
      },
    },
    registry: scopedRegistry,
    runs: scopedRuns,
    subscriptions: subs,
    registerRoute: (route) => {
      if (isDisposed()) return { dispose: () => {} };
      entry.routes.push(route);
      return track({
        dispose: () => {
          entry.routes = entry.routes.filter((r) => r !== route);
        },
      });
    },
    registerInterval: (fn, intervalMs) => trackRegister(() => {
      if (!Number.isFinite(intervalMs) || intervalMs < 250 || intervalMs > 2_147_483_647) {
        throw new RangeError('插件定时任务的间隔须在 250ms 到 2147483647ms 之间');
      }
      let inFlight = false;
      const timer = setInterval(() => {
        if (isDisposed() || inFlight) return;
        inFlight = true;
        Promise.resolve().then(() => {
          if (!isDisposed()) return fn();
        }).catch(() => console.warn(`[plugin:${manifest.id}] interval failed`))
          .finally(() => { inFlight = false; });
      }, intervalMs);
      return { dispose: () => clearInterval(timer) };
    }),
    registerDiagnostic: (fn) => trackRegister(() => registry.registerDiagnostic(manifest.id, fn)),
  };
}
