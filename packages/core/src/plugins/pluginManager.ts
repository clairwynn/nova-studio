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
}

export interface PluginManagerOptions {
  builtinPluginsDir: string;
  userPluginsDir: string;
  appDataRoot: string;
}

export class PluginManager {
  private readonly entries = new Map<string, LoadedPluginEntry>();

  constructor(
    private readonly opts: PluginManagerOptions,
    private readonly storage: NovaDatabase,
    private readonly events: EventBus,
    private readonly registry: CoreCapabilityRegistry,
    private readonly runs: RunOrchestrator,
  ) {}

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
    const resolved = path.resolve(entry.descriptor.sourcePath, entry.descriptor.manifest.entry.client);
    const root = path.resolve(entry.descriptor.sourcePath);
    if (!resolved.toLowerCase().startsWith(root.toLowerCase() + path.sep)) return null;
    return fs.existsSync(resolved) ? resolved : null;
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

  async discoverAndLoadAll(): Promise<PluginDescriptor[]> {
    const found = this.scanDirectories();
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

    // Activate compute/dataset/training-engine providers first, workloads second
    const priority: Record<PluginManifest['category'], number> = {
      'compute-provider': 10,
      dataset: 20,
      'training-engine': 30,
      workload: 40,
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
  }

  async enablePlugin(pluginId: string): Promise<PluginDescriptor> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error(`找不到插件：${pluginId}`);
    entry.descriptor.enabled = true;
    await this.activateEntry(entry);
    this.broadcastChange();
    return entry.descriptor;
  }

  async disablePlugin(pluginId: string): Promise<PluginDescriptor> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error(`找不到插件：${pluginId}`);
    await this.deactivateEntry(entry);
    entry.descriptor.enabled = false;
    entry.descriptor.status = 'disabled';
    entry.descriptor.lastError = null;
    this.persistState(entry.descriptor);
    this.broadcastChange();
    return entry.descriptor;
  }

  async reloadPlugin(pluginId: string): Promise<PluginDescriptor> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error(`找不到插件：${pluginId}`);
    await this.deactivateEntry(entry);
    // Re-read manifest on hot reload
    const freshManifest = validatePluginDir(entry.descriptor.sourcePath);
    entry.descriptor.manifest = freshManifest;
    entry.descriptor.enabled = true;
    await this.activateEntry(entry);
    this.broadcastChange();
    return entry.descriptor;
  }

  async installFromFolder(folderPath: string): Promise<PluginDescriptor> {
    const { manifest, installDir } = installPluginFromFolder(folderPath, this.opts.userPluginsDir);
    return this.registerAndActivateUserPlugin(manifest, installDir);
  }

  async installFromZip(zipBuffer: Buffer): Promise<PluginDescriptor> {
    const { manifest, installDir } = installPluginFromZipBuffer(zipBuffer, this.opts.userPluginsDir);
    return this.registerAndActivateUserPlugin(manifest, installDir);
  }

  async uninstallPlugin(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry) throw new Error(`找不到插件：${pluginId}`);
    if (entry.descriptor.sourceType !== 'user') {
      throw new Error('内置官方插件不能卸载，请使用「停用」功能');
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
  }

  async shutdownAll(): Promise<void> {
    for (const entry of this.entries.values()) {
      await this.deactivateEntry(entry);
    }
  }

  private async registerAndActivateUserPlugin(
    manifest: PluginManifest,
    installDir: string,
  ): Promise<PluginDescriptor> {
    const existing = this.entries.get(manifest.id);
    if (existing) {
      await this.deactivateEntry(existing);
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
    this.broadcastChange();
    return entry.descriptor;
  }

  private async activateEntry(entry: LoadedPluginEntry): Promise<void> {
    await this.deactivateEntry(entry);
    const { manifest, sourcePath } = entry.descriptor;
    try {
      if (manifest.entry.server) {
        const serverPath = path.resolve(sourcePath, manifest.entry.server);
        if (!fs.existsSync(serverPath)) {
          throw new Error(`找不到后端入口文件：${manifest.entry.server}`);
        }
        const modUrl = `${pathToFileURL(serverPath).href}?v=${Date.now()}`;
        const imported = (await import(modUrl)) as { default?: PluginServerModule };
        const pluginMod = imported.default;
        if (!pluginMod || typeof pluginMod.activate !== 'function') {
          throw new Error('插件后端入口必须默认导出 defineServerPlugin({ activate })');
        }
        const ctx = this.createScopedContext(entry);
        await withTimeout(Promise.resolve(pluginMod.activate(ctx)), 15_000, `插件 ${manifest.id} 激活超时`);
        entry.module = pluginMod;
      }
      entry.descriptor.status = 'active';
      entry.descriptor.lastError = null;
      entry.descriptor.loadedAt = Date.now();
    } catch (err) {
      await this.disposeSubscriptions(entry);
      entry.module = null;
      entry.descriptor.status = 'error';
      entry.descriptor.lastError = err instanceof Error ? err.message : String(err);
    }
    this.persistState(entry.descriptor);
  }

  private async deactivateEntry(entry: LoadedPluginEntry): Promise<void> {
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

  private createScopedContext(entry: LoadedPluginEntry): PluginContext {
    const { manifest, sourcePath } = entry.descriptor;
    const pluginDataDir = path.join(this.opts.appDataRoot, 'plugin-data', manifest.id);
    fs.mkdirSync(pluginDataDir, { recursive: true });

    const subs = entry.subscriptions;
    const scopedRegistry: PluginContext['registry'] = {
      registerComputeProvider: (p) => {
        const d = this.registry.registerComputeProvider(p);
        subs.push(d);
        return d;
      },
      getComputeProvider: (id) => this.registry.getComputeProvider(id),
      listComputeProviders: () => this.registry.listComputeProviders(),
      registerTrainingEngine: (e) => {
        const d = this.registry.registerTrainingEngine(e);
        subs.push(d);
        return d;
      },
      getTrainingEngine: (id) => this.registry.getTrainingEngine(id),
      listTrainingEngines: () => this.registry.listTrainingEngines(),
      registerDatasetProvider: (dp) => {
        const d = this.registry.registerDatasetProvider(dp);
        subs.push(d);
        return d;
      },
      getDatasetProvider: () => this.registry.getDatasetProvider(),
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
        if (lock) subs.push(lock);
        return lock;
      },
      registerReattachHandler: (pid, h) => {
        const d = this.runs.registerReattachHandler(pid, h);
        subs.push(d);
        return d;
      },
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
      events: this.events.createScoped(subs),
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
          this.storage.setSetting(manifest.id, key, value, Boolean(opts?.secret));
          this.events.emit({ type: 'settings.changed', scope: manifest.id });
        },
        getCore: <T = unknown>(key: string, fallback?: T): T =>
          this.storage.getSetting<T>('core', key, fallback),
      },
      registry: scopedRegistry,
      runs: scopedRuns,
      subscriptions: subs,
      registerRoute: (route) => {
        entry.routes.push(route);
        const d: Disposable = {
          dispose: () => {
            entry.routes = entry.routes.filter((r) => r !== route);
          },
        };
        subs.push(d);
        return d;
      },
      registerInterval: (fn, intervalMs) => {
        const timer = setInterval(() => {
          Promise.resolve(fn()).catch((e) => console.error(`[plugin:${manifest.id}] interval error`, e));
        }, intervalMs);
        const d: Disposable = {
          dispose: () => clearInterval(timer),
        };
        subs.push(d);
        return d;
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
          if (seen.has(manifest.id)) continue;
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
      params[t.slice(1)] = decodeURIComponent(a);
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
