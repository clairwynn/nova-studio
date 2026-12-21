import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  Disposable,
  PluginContext,
  PluginDescriptor,
  PluginManifest,
  PluginRouteDefinition,
  PluginServerModule,
} from '@nova/plugin-sdk';
import type { NovaDatabase } from '../db/database.js';
import type { EventBus } from '../events/eventBus.js';
import type { CoreCapabilityRegistry } from '../registry/capabilityRegistry.js';
import type { RunOrchestrator } from '../runs/runOrchestrator.js';
import {
  installPluginFromFolder,
  installPluginFromZipBuffer,
  validatePluginDir,
} from './pluginInstaller.js';

interface LoadedPluginEntry {
  descriptor: PluginDescriptor;
  module: PluginServerModule | null;
  subscriptions: Disposable[];
  routes: PluginRouteDefinition[];
  cancelScope?: () => void;
}

export interface PluginManagerOptions {
  builtinPluginsDir: string;
  userPluginsDir: string;
  appDataRoot: string;
}

export class PluginInUseError extends Error {
  readonly code = 'PLUGIN_IN_USE';
  constructor(
    readonly pluginId: string,
    readonly activeRuns: { id: string; title: string; status: string; pluginId: string }[],
  ) {
    const names = activeRuns.map((r) => `${r.title} (${r.status})`).join('、');
    super(`插件「${pluginId}」正被 ${activeRuns.length} 个活跃任务使用（${names}），为防云卡失管已拦截操作`);
    this.name = 'PluginInUseError';
  }
}

function resolveContainedRealFile(rootDir: string, relativeEntry: string): string | null {
  if (
    !relativeEntry ||
    relativeEntry.includes('\0') ||
    path.isAbsolute(relativeEntry) ||
    relativeEntry.split(/[\\/]/).includes('..')
  ) {
    return null;
  }
  const candidate = path.resolve(rootDir, relativeEntry);
  if (!fs.existsSync(candidate)) return null;
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(candidate);
    const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    if (!realTarget.toLowerCase().startsWith(prefix.toLowerCase())) {
      return null;
    }
    return fs.statSync(realTarget).isFile() ? realTarget : null;
  } catch {
    return null;
  }
}

export class PluginManager {
  private readonly entries = new Map<string, LoadedPluginEntry>();
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private loadSeq = 0;

  constructor(
    private readonly opts: PluginManagerOptions,
    private readonly storage: NovaDatabase,
    private readonly events: EventBus,
    private readonly registry: CoreCapabilityRegistry,
    private readonly runs: RunOrchestrator,
  ) {}

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.mutationQueue.then(fn, fn);
    this.mutationQueue = task.catch(() => {});
    return task;
  }

  private getBuiltinIdSet(): Set<string> {
    const ids = new Set<string>();
    for (const [id, entry] of this.entries.entries()) {
      if (entry.descriptor.sourceType === 'builtin') ids.add(id);
    }
    if (fs.existsSync(this.opts.builtinPluginsDir)) {
      for (const dirent of fs.readdirSync(this.opts.builtinPluginsDir, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
        try {
          const m = validatePluginDir(path.join(this.opts.builtinPluginsDir, dirent.name));
          ids.add(m.id);
        } catch {
          // ignore invalid dir
        }
      }
    }
    return ids;
  }

  listPlugins(): PluginDescriptor[] {
    return Array.from(this.entries.values())
      .map((e) => e.descriptor)
      .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  getPlugin(pluginId: string): PluginDescriptor | null {
    return this.entries.get(pluginId)?.descriptor ?? null;
  }

  getClientBundlePath(pluginId: string): string | null {
    const entry = this.entries.get(pluginId);
    if (!entry || entry.descriptor.status !== 'active' || !entry.descriptor.manifest.entry.client) {
      return null;
    }
    return resolveContainedRealFile(entry.descriptor.sourcePath, entry.descriptor.manifest.entry.client);
  }

  matchRoute(
    pluginId: string,
    method: string,
    subPath: string,
  ): { route: PluginRouteDefinition; params: Record<string, string> } | null {
    const entry = this.entries.get(pluginId);
    if (!entry || entry.descriptor.status !== 'active') return null;

    const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
    for (const route of entry.routes) {
      if (route.method !== method.toUpperCase()) continue;
      const params = matchPathTemplate(route.path, cleanSub);
      if (params !== null) {
        return { route, params };
      }
    }
    return null;
  }

  discoverAndLoadAll(): Promise<PluginDescriptor[]> {
    return this.enqueue(async () => {
      const found = this.scanDirectories();
      const foundIds = new Set(found.map((f) => f.manifest.id));
      for (const [id, entry] of Array.from(this.entries.entries())) {
        if (!foundIds.has(id)) {
          if (entry.descriptor.status === 'active') {
            await this.deactivateEntry(entry);
          }
          this.entries.delete(id);
        }
      }
      for (const item of found) {
        const saved = this.storage.getPluginState(item.manifest.id);
        const enabled = saved ? saved.enabled === 1 : true;
        const existing = this.entries.get(item.manifest.id);
        if (existing && existing.descriptor.status === 'active') {
          continue;
        }
        this.entries.set(item.manifest.id, {
          descriptor: {
            manifest: item.manifest,
            sourceType: item.sourceType,
            sourcePath: item.sourcePath,
            enabled,
            status: 'disabled',
            lastError: null,
            loadedAt: null,
          },
          module: null,
          subscriptions: [],
          routes: [],
        });
      }

      const priority: Record<PluginManifest['category'], number> = {
        'compute-provider': 10,
        storage: 15,
        dataset: 20,
        'training-engine': 30,
        workload: 40,
        automation: 45,
        utility: 50,
      };
      const ordered = Array.from(this.entries.values()).sort(
        (a, b) => priority[a.descriptor.manifest.category] - priority[b.descriptor.manifest.category],
      );

      for (const item of ordered) {
        if (item.descriptor.enabled && item.descriptor.status !== 'active') {
          await this.activateEntry(item);
        } else if (!item.descriptor.enabled) {
          this.persistState(item.descriptor);
        }
      }

      this.broadcastChange();
      return this.listPlugins();
    });
  }

  isPluginDisabled(pluginId: string): boolean {
    const entry = this.entries.get(pluginId);
    return Boolean(entry && (!entry.descriptor.enabled || entry.descriptor.status !== 'active'));
  }

  enablePlugin(pluginId: string): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      entry.descriptor.enabled = true;
      await this.activateEntry(entry);
      this.broadcastChange();
      if (entry.descriptor.status === 'active') {
        void this.runs
          .reconcileActiveRuns({ pluginId, isPluginDisabled: (id) => this.isPluginDisabled(id) })
          .catch(() => {});
      }
      return entry.descriptor;
    });
  }

  disablePlugin(pluginId: string, opts?: { force?: boolean }): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      if (!opts?.force) {
        const active = this.runs.listActiveRunsForPlugin(pluginId);
        if (active.length > 0) {
          throw new PluginInUseError(
            pluginId,
            active.map((r) => ({ id: r.id, title: r.title, status: r.status, pluginId: r.pluginId })),
          );
        }
      }
      await this.deactivateEntry(entry);
      entry.descriptor.enabled = false;
      entry.descriptor.status = 'disabled';
      entry.descriptor.lastError = null;
      this.persistState(entry.descriptor);
      this.broadcastChange();
      return entry.descriptor;
    });
  }

  reloadPlugin(pluginId: string): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      await this.deactivateEntry(entry);
      try {
        const freshManifest = validatePluginDir(entry.descriptor.sourcePath);
        if (freshManifest.id !== pluginId) {
          throw new Error(`热重载禁止变更插件 ID（期望 ${pluginId}，实际 ${freshManifest.id}）`);
        }
        entry.descriptor.manifest = freshManifest;
      } catch (err) {
        entry.descriptor.status = 'error';
        entry.descriptor.lastError = err instanceof Error ? err.message : String(err);
        this.persistState(entry.descriptor);
        this.broadcastChange();
        throw err;
      }
      entry.descriptor.enabled = true;
      await this.activateEntry(entry);
      this.broadcastChange();
      if (entry.descriptor.status === 'active') {
        void this.runs
          .reconcileActiveRuns({ pluginId, isPluginDisabled: (id) => this.isPluginDisabled(id) })
          .catch(() => {});
      }
      return entry.descriptor;
    });
  }

  installFromFolder(folderPath: string): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const { manifest, installDir } = installPluginFromFolder(
        folderPath,
        this.opts.userPluginsDir,
        this.getBuiltinIdSet(),
      );
      return this.registerAndActivateUserPlugin(manifest, installDir);
    });
  }

  installFromZip(zipBuffer: Buffer): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const { manifest, installDir } = installPluginFromZipBuffer(
        zipBuffer,
        this.opts.userPluginsDir,
        this.getBuiltinIdSet(),
      );
      return this.registerAndActivateUserPlugin(manifest, installDir);
    });
  }

  uninstallPlugin(pluginId: string, opts?: { force?: boolean }): Promise<void> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      if (entry.descriptor.sourceType !== 'user') {
        throw new Error('内置官方插件不能卸载，请使用「停用」功能');
      }
      if (!opts?.force) {
        const active = this.runs.listActiveRunsForPlugin(pluginId);
        if (active.length > 0) {
          throw new PluginInUseError(
            pluginId,
            active.map((r) => ({ id: r.id, title: r.title, status: r.status, pluginId: r.pluginId })),
          );
        }
      }
      await this.deactivateEntry(entry);
      this.entries.delete(pluginId);
      this.storage.deletePluginState(pluginId);
      this.storage.deleteScopeSettings(pluginId);
      const pluginDataDir = path.join(this.opts.appDataRoot, 'plugin-data', pluginId);
      if (fs.existsSync(pluginDataDir)) {
        fs.rmSync(pluginDataDir, { recursive: true, force: true });
      }
      if (fs.existsSync(entry.descriptor.sourcePath)) {
        fs.rmSync(entry.descriptor.sourcePath, { recursive: true, force: true });
      }
      this.broadcastChange();
    });
  }

  shutdownAll(): Promise<void> {
    return this.enqueue(async () => {
      for (const entry of this.entries.values()) {
        await this.deactivateEntry(entry);
      }
    });
  }

  private async registerAndActivateUserPlugin(
    manifest: PluginManifest,
    installDir: string,
  ): Promise<PluginDescriptor> {
    const existing = this.entries.get(manifest.id);
    let legacyUserDirToRemove: string | null = null;
    if (existing) {
      if (existing.descriptor.sourceType === 'builtin') {
        throw new Error(`插件 ID「${manifest.id}」与内置官方插件冲突`);
      }
      await this.deactivateEntry(existing);
      const oldResolved = path.resolve(existing.descriptor.sourcePath);
      const newResolved = path.resolve(installDir);
      const userRoot = path.resolve(this.opts.userPluginsDir);
      if (
        oldResolved.toLowerCase() !== newResolved.toLowerCase() &&
        oldResolved.toLowerCase().startsWith(userRoot.toLowerCase() + path.sep)
      ) {
        legacyUserDirToRemove = oldResolved;
      }
    }
    const entry: LoadedPluginEntry = {
      descriptor: {
        manifest,
        sourceType: 'user',
        sourcePath: installDir,
        enabled: true,
        status: 'disabled',
        lastError: null,
        loadedAt: null,
      },
      module: null,
      subscriptions: [],
      routes: [],
    };
    this.entries.set(manifest.id, entry);
    await this.activateEntry(entry);
    if (legacyUserDirToRemove && fs.existsSync(legacyUserDirToRemove)) {
      fs.rmSync(legacyUserDirToRemove, { recursive: true, force: true });
    }
    this.broadcastChange();
    return entry.descriptor;
  }

  private async activateEntry(entry: LoadedPluginEntry): Promise<void> {
    await this.deactivateEntry(entry);
    const { manifest, sourcePath } = entry.descriptor;
    const seq = ++this.loadSeq;
    let scopeDisposed = false;
    entry.cancelScope = () => {
      scopeDisposed = true;
    };
    try {
      if (manifest.entry.server) {
        const serverPath = resolveContainedRealFile(sourcePath, manifest.entry.server);
        if (!serverPath) {
          throw new Error(`找不到或非法越界的后端入口文件：${manifest.entry.server}`);
        }
        const modUrl = `${pathToFileURL(serverPath).href}?v=${Date.now()}-${seq}`;
        const imported = (await import(modUrl)) as { default?: PluginServerModule };
        const pluginMod = imported.default;
        if (!pluginMod || typeof pluginMod.activate !== 'function') {
          throw new Error('插件后端入口必须默认导出 defineServerPlugin({ activate })');
        }
        const ctx = this.createScopedContext(entry, () => scopeDisposed);
        await withTimeout(Promise.resolve(pluginMod.activate(ctx)), 15_000, `插件 ${manifest.id} 激活超时`);
        entry.module = pluginMod;
      }
      entry.descriptor.status = 'active';
      entry.descriptor.lastError = null;
      entry.descriptor.loadedAt = Date.now() * 1000 + (seq % 1000);
    } catch (err) {
      scopeDisposed = true;
      await this.disposeSubscriptions(entry);
      entry.module = null;
      entry.descriptor.status = 'error';
      entry.descriptor.lastError = err instanceof Error ? err.message : String(err);
    }
    this.persistState(entry.descriptor);
  }

  private async deactivateEntry(entry: LoadedPluginEntry): Promise<void> {
    entry.cancelScope?.();
    entry.cancelScope = undefined;
    if (entry.module?.deactivate) {
      try {
        await withTimeout(Promise.resolve(entry.module.deactivate()), 5_000, 'deactivate timeout');
      } catch {
        // isolate plugin deactivate failures
      }
    }
    await this.disposeSubscriptions(entry);
    entry.module = null;
    entry.routes = [];
  }

  private async disposeSubscriptions(entry: LoadedPluginEntry): Promise<void> {
    const subs = entry.subscriptions.splice(0).reverse();
    for (const d of subs) {
      try {
        await d.dispose();
      } catch {
        // isolate cleanup failures
      }
    }
    entry.routes = [];
  }

  private createScopedContext(entry: LoadedPluginEntry, isDisposed: () => boolean): PluginContext {
    const { manifest, sourcePath } = entry.descriptor;
    const pluginDataDir = path.join(this.opts.appDataRoot, 'plugin-data', manifest.id);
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

    const secretFieldKeys = new Set(
      manifest.contributes.settings.filter((f) => f.secret || f.type === 'password').map((f) => f.key),
    );

    const scopedRegistry: PluginContext['registry'] = {
      registerComputeProvider: (p) => track(this.registry.registerComputeProvider(p)),
      getComputeProvider: (id) => this.registry.getComputeProvider(id),
      listComputeProviders: () => this.registry.listComputeProviders(),
      registerTrainingEngine: (e) => track(this.registry.registerTrainingEngine(e)),
      getTrainingEngine: (id) => this.registry.getTrainingEngine(id),
      listTrainingEngines: () => this.registry.listTrainingEngines(),
      registerDatasetProvider: (dp) => track(this.registry.registerDatasetProvider(dp)),
      getDatasetProvider: (id) => this.registry.getDatasetProvider(id),
      listDatasetProviders: () => this.registry.listDatasetProviders(),
      registerStorageProvider: (sp) => track(this.registry.registerStorageProvider(sp)),
      getStorageProvider: (id) => this.registry.getStorageProvider(id),
      listStorageProviders: () => this.registry.listStorageProviders(),
      registerWorkflowPort: (wp) => track(this.registry.registerWorkflowPort(wp)),
      getWorkflowPort: (id) => this.registry.getWorkflowPort(id),
      listWorkflowPorts: () => this.registry.listWorkflowPorts(),
    };

    const scopedRuns: PluginContext['runs'] = {
      createRun: (input) => this.runs.createRun(input),
      getRun: (id) => this.runs.getRun(id),
      listRuns: (f) => this.runs.listRuns(f),
      updateRun: (id, p) => this.runs.updateRun(id, p),
      appendLog: (r, l, m, met) => this.runs.appendLog(r, l, m, met),
      listLogs: (r, o) => this.runs.listLogs(r, o),
      acquireGlobalGrabLock: (owner) => {
        const lock = this.runs.acquireGlobalGrabLock(owner);
        return lock ? track(lock) : null;
      },
      registerReattachHandler: (pid, h) => track(this.runs.registerReattachHandler(pid, h)),
    };

    const baseEvents = this.events.createScoped(subs);
    const scopedEvents: PluginContext['events'] = {
      emit: (ev) => {
        if (!isDisposed()) baseEvents.emit(ev);
      },
      on: (type, handler) => track(this.events.on(type, handler)),
    };

    return {
      pluginId: manifest.id,
      manifest,
      rootDir: sourcePath,
      dataDir: pluginDataDir,
      appDataRoot: this.opts.appDataRoot,
      logger: {
        info: (msg, meta) => console.log(`[plugin:${manifest.id}] ${msg}`, meta ?? ''),
        warn: (msg, meta) => console.warn(`[plugin:${manifest.id}] ${msg}`, meta ?? ''),
        error: (msg, meta) => console.error(`[plugin:${manifest.id}] ${msg}`, meta ?? ''),
      },
      events: scopedEvents,
      settings: {
        getAll: () => {
          const defaults: Record<string, unknown> = {};
          for (const field of manifest.contributes.settings) {
            if (field.defaultValue !== undefined) {
              defaults[field.key] = field.defaultValue;
            }
          }
          return { ...defaults, ...this.storage.getScopeSettings(manifest.id, false) };
        },
        get: <T = unknown>(key: string, fallback?: T): T => {
          const manifestDefault = manifest.contributes.settings.find((f) => f.key === key)?.defaultValue;
          const resolvedFallback = (fallback !== undefined ? fallback : manifestDefault) as T;
          return this.storage.getSetting<T>(manifest.id, key, resolvedFallback);
        },
        set: (key, value, opts) => {
          const isSecret = Boolean(opts?.secret) || secretFieldKeys.has(key);
          this.storage.setSetting(manifest.id, key, value, isSecret);
          this.events.emit({ type: 'settings.changed', scope: manifest.id });
        },
        getCore: <T = unknown>(key: string, fallback?: T): T =>
          this.storage.getSetting<T>('core', key, fallback),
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
      registerInterval: (fn, intervalMs) => {
        if (isDisposed()) return { dispose: () => {} };
        const timer = setInterval(() => {
          if (isDisposed()) return;
          Promise.resolve(fn()).catch((e) => console.error(`[plugin:${manifest.id}] interval error`, e));
        }, intervalMs);
        return track({
          dispose: () => clearInterval(timer),
        });
      },
      registerDiagnostic: (fn) => {
        if (isDisposed()) return { dispose: () => {} };
        return track(this.registry.registerDiagnostic(manifest.id, fn));
      },
    };
  }

  private scanDirectories(): { manifest: PluginManifest; sourceType: 'builtin' | 'user'; sourcePath: string }[] {
    const out: { manifest: PluginManifest; sourceType: 'builtin' | 'user'; sourcePath: string }[] = [];
    const seen = new Set<string>();
    const roots: { dir: string; type: 'builtin' | 'user' }[] = [
      { dir: this.opts.builtinPluginsDir, type: 'builtin' },
      { dir: this.opts.userPluginsDir, type: 'user' },
    ];
    for (const root of roots) {
      if (!fs.existsSync(root.dir)) continue;
      for (const dirent of fs.readdirSync(root.dir, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
        const full = path.join(root.dir, dirent.name);
        if (!fs.existsSync(path.join(full, 'nova.plugin.json'))) continue;
        try {
          const manifest = validatePluginDir(full);
          if (seen.has(manifest.id)) {
            console.warn(
              `[PluginManager] 检测到重复插件 ID「${manifest.id}」，已跳过后扫描目录：${full}`,
            );
            continue;
          }
          seen.add(manifest.id);
          out.push({ manifest, sourceType: root.type, sourcePath: full });
        } catch (err) {
          console.warn(`[PluginManager] 跳过无效插件目录 ${full}:`, err instanceof Error ? err.message : err);
        }
      }
    }
    return out;
  }

  private persistState(desc: PluginDescriptor): void {
    this.storage.upsertPluginState({
      id: desc.manifest.id,
      enabled: desc.enabled ? 1 : 0,
      source_type: desc.sourceType,
      source_path: desc.sourcePath,
      version: desc.manifest.version,
      status: desc.status,
      last_error: desc.lastError,
    });
  }

  private broadcastChange(): void {
    this.events.emit({ type: 'plugin.changed', plugins: this.listPlugins() });
  }
}

function matchPathTemplate(template: string, actual: string): Record<string, string> | null {
  const tSegs = template.split('/').filter(Boolean);
  const aSegs = actual.split('/').filter(Boolean);
  if (tSegs.length !== aSegs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < tSegs.length; i++) {
    const t = tSegs[i]!;
    const a = aSegs[i]!;
    if (t.startsWith(':')) {
      try {
        params[t.slice(1)] = decodeURIComponent(a);
      } catch {
        return null;
      }
    } else if (t !== a) {
      return null;
    }
  }
  return params;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
