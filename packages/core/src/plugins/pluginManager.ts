import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  Disposable,
  PluginContext,
  PluginDescriptor,
  PluginGroupSummary,
  PluginManifest,
  PluginRouteDefinition,
  PluginServerModule,
  SidebarNavItem,
} from '@nova/plugin-sdk';
import type { NovaDatabase } from '../db/database.js';
import { SETTINGS_SCHEMA_VERSION_KEY } from '../db/settingsStore.js';
import type { EventBus } from '../events/eventBus.js';
import type { CoreCapabilityRegistry } from '../registry/capabilityRegistry.js';
import type { RunOrchestrator } from '../runs/runOrchestrator.js';
import { buildPluginGroupsView, buildSidebarNavigation } from './pluginGrouping.js';
import { installPluginFromFolder, installPluginFromZipBuffer, validatePluginDir } from './pluginInstaller.js';
import {
  PluginLifecycleKernelError,
  resolvePluginLifecycleError,
} from './lifecycleError.js';
import {
  collectSecretFieldKeys,
  runSettingsMigrationBeforeActivate,
  withTimeout,
} from './settingsMigration.js';

interface LoadedPluginEntry {
  descriptor: PluginDescriptor;
  module: PluginServerModule | null;
  subscriptions: Disposable[];
  routes: PluginRouteDefinition[];
  cancelScope?: () => void;
  routeScope?: AbortController;
  transitioning?: boolean;
}

interface RetiredActivation {
  version: number;
  hasClient: boolean;
  routes: Array<Pick<PluginRouteDefinition, 'method' | 'path'>>;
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
  private readonly retired = new Map<string, RetiredActivation[]>();
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private loadSeq = 0;
  private catalogRevision = 0;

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

  listPluginGroups(): PluginGroupSummary[] {
    return buildPluginGroupsView(this.listPlugins());
  }

  listSidebarNavigation(): SidebarNavItem[] {
    return buildSidebarNavigation(this.listPlugins());
  }

  getClientBundlePath(pluginId: string): string | null {
    const entry = this.entries.get(pluginId);
    if (!entry || entry.descriptor.status !== 'active' || !entry.descriptor.manifest.entry.client) {
      return null;
    }
    return resolveContainedRealFile(entry.descriptor.sourcePath, entry.descriptor.manifest.entry.client);
  }

  isRetiredRoute(pluginId: string, version: number | undefined, method: string, subPath: string): boolean {
    const activations = this.retired.get(pluginId);
    const retired = version === undefined
      ? (this.entries.get(pluginId)?.transitioning ? activations?.at(-1) : undefined)
      : activations?.find((activation) => activation.version === version);
    return retired?.routes.some((route) => route.method === method.toUpperCase()
      && matchPathTemplate(route.path, subPath) !== null) ?? false;
  }

  isRetiredClient(pluginId: string, version: number): boolean {
    return this.retired.get(pluginId)?.some((activation) => activation.version === version && activation.hasClient) ?? false;
  }

  matchRoute(
    pluginId: string,
    method: string,
    subPath: string,
  ): { route: PluginRouteDefinition; params: Record<string, string>; signal: AbortSignal } | null {
    const entry = this.entries.get(pluginId);
    if (!entry || entry.descriptor.status !== 'active' || !entry.routeScope || entry.transitioning) return null;

    const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
    for (const route of entry.routes) {
      if (route.method !== method.toUpperCase()) continue;
      const params = matchPathTemplate(route.path, cleanSub);
      if (params !== null) {
        return { route, params, signal: entry.routeScope.signal };
      }
    }
    return null;
  }

  discoverAndLoadAll(): Promise<PluginDescriptor[]> {
    return this.enqueue(async () => {
      const found = this.scanDirectories();
      const foundIds = new Set(found.map((f) => f.manifest.id));
      for (const [id, entry] of this.entries) {
        if (!foundIds.has(id) && entry.descriptor.status === 'active') this.assertNotInUse(id);
      }
      for (const [id, entry] of this.entries) {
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
      if (entry.descriptor.status === 'active') return entry.descriptor;
      entry.descriptor.enabled = true;
      await this.activateEntry(entry);
      this.broadcastChange();
      this.reconcileIfActive(entry);
      return entry.descriptor;
    });
  }

  disablePlugin(pluginId: string, opts?: { force?: boolean }): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      this.assertNotInUse(pluginId, opts?.force);
      await this.deactivateEntry(entry);
      entry.descriptor.enabled = false;
      entry.descriptor.status = 'disabled';
      entry.descriptor.lastError = null;
      entry.transitioning = false;
      this.persistState(entry.descriptor);
      this.broadcastChange();
      return entry.descriptor;
    });
  }

  reloadPlugin(pluginId: string): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      if (!entry.descriptor.enabled) return entry.descriptor;
      this.assertNotInUse(pluginId);
      await this.deactivateEntry(entry);
      try {
        const freshManifest = validatePluginDir(entry.descriptor.sourcePath);
        if (freshManifest.id !== pluginId) {
          throw new PluginLifecycleKernelError(
            'RELOAD_ID_MISMATCH',
            `热重载禁止变更插件 ID（期望 ${pluginId}，实际 ${freshManifest.id}）`,
          );
        }
        entry.descriptor.manifest = freshManifest;
      } catch (err) {
        const safeError =
          err instanceof PluginLifecycleKernelError
            ? err
            : new PluginLifecycleKernelError(
                'RELOAD_MANIFEST_INVALID',
                resolvePluginLifecycleError({
                  pluginId,
                  stage: 'reload',
                  err,
                  hasSensitiveConfig: true,
                }),
              );
        entry.descriptor.status = 'error';
        entry.descriptor.lastError = safeError.message;
        entry.transitioning = false;
        this.persistState(entry.descriptor);
        this.broadcastChange();
        throw safeError;
      }
      await this.activateEntry(entry);
      this.broadcastChange();
      this.reconcileIfActive(entry);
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
      this.assertNotInUse(pluginId, opts?.force);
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

  private assertNotInUse(pluginId: string, force?: boolean): void {
    if (force) return;
    const active = this.runs.listActiveRunsForPlugin(pluginId);
    if (active.length > 0) {
      throw new PluginInUseError(
        pluginId,
        active.map((r) => ({ id: r.id, title: r.title, status: r.status, pluginId: r.pluginId })),
      );
    }
  }

  private reconcileIfActive(entry: LoadedPluginEntry): void {
    if (entry.descriptor.status === 'active') {
      void this.runs
        .reconcileActiveRuns({
          pluginId: entry.descriptor.manifest.id,
          isPluginDisabled: (id) => this.isPluginDisabled(id),
        })
        .catch(() => {});
    }
  }

  private hasSensitivePluginConfig(manifest: PluginManifest, accessedSensitiveSettings: boolean): boolean {
    if (accessedSensitiveSettings) return true;
    try {
      if (collectSecretFieldKeys(manifest).size > 0) return true;
      return this.storage.getScopeSecretKeys(manifest.id).size > 0;
    } catch {
      return true;
    }
  }

  private async activateEntry(entry: LoadedPluginEntry): Promise<void> {
    await this.deactivateEntry(entry);
    entry.transitioning = true;
    const { manifest, sourcePath } = entry.descriptor;
    const seq = ++this.loadSeq;
    let scopeDisposed = false;
    entry.routeScope = new AbortController();
    entry.cancelScope = () => {
      scopeDisposed = true;
    };
    let stage: 'load' | 'migrate' | 'activate' = 'load';
    let accessedSensitiveSettings = false;
    const hadSensitiveBefore = this.hasSensitivePluginConfig(manifest, false);
    try {
      let pluginMod: PluginServerModule | null = null;
      if (manifest.entry.server) {
        const serverPath = resolveContainedRealFile(sourcePath, manifest.entry.server);
        if (!serverPath) {
          throw new PluginLifecycleKernelError(
            'INVALID_SERVER_ENTRY',
            `找不到或非法越界的后端入口文件：${manifest.entry.server}`,
          );
        }
        const modUrl = `${pathToFileURL(serverPath).href}?v=${Date.now()}-${seq}`;
        const imported = (await import(modUrl)) as { default?: PluginServerModule };
        if (!imported.default || typeof imported.default.activate !== 'function') {
          throw new PluginLifecycleKernelError(
            'INVALID_SERVER_EXPORT',
            '插件后端入口必须默认导出 defineServerPlugin({ activate })',
          );
        }
        pluginMod = imported.default;
      }
      stage = 'migrate';
      await runSettingsMigrationBeforeActivate({ manifest, pluginMod, storage: this.storage, events: this.events });
      if (pluginMod) {
        stage = 'activate';
        const ctx = this.createScopedContext(
          entry,
          () => scopeDisposed,
          () => {
            accessedSensitiveSettings = true;
          },
        );
        await withTimeout(
          Promise.resolve(pluginMod.activate(ctx)),
          15_000,
          () => new PluginLifecycleKernelError('ACTIVATE_TIMEOUT', `插件 ${manifest.id} 激活超时`),
        );
        entry.module = pluginMod;
      }
      entry.descriptor.status = 'active';
      entry.descriptor.lastError = null;
      entry.descriptor.loadedAt = Date.now() * 1000 + (seq % 1000);
    } catch (err) {
      scopeDisposed = true;
      entry.routeScope.abort();
      await this.disposeSubscriptions(entry);
      entry.module = null;
      entry.descriptor.status = 'error';
      const hasSensitiveConfig =
        hadSensitiveBefore || this.hasSensitivePluginConfig(manifest, accessedSensitiveSettings);
      entry.descriptor.lastError = resolvePluginLifecycleError({
        pluginId: manifest.id,
        stage,
        err,
        hasSensitiveConfig,
      });
    }
    entry.transitioning = false;
    this.persistState(entry.descriptor);
  }

  private async deactivateEntry(entry: LoadedPluginEntry): Promise<void> {
    const { manifest, loadedAt, status } = entry.descriptor;
    if (status === 'active') entry.transitioning = true;
    if (status === 'active' && loadedAt !== null && entry.routeScope && !entry.routeScope.signal.aborted) {
      const records = this.retired.get(manifest.id) ?? [];
      records.push({ version: loadedAt, hasClient: Boolean(manifest.entry.client),
        routes: entry.routes.map(({ method, path }) => ({ method, path })) });
      this.retired.set(manifest.id, records.slice(-8));
    }
    entry.routeScope?.abort();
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
    entry.routeScope = undefined;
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

  private createScopedContext(
    entry: LoadedPluginEntry,
    isDisposed: () => boolean,
    onSensitiveAccess?: () => void,
  ): PluginContext {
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

    const trackRegister = (fn: () => Disposable): Disposable => (isDisposed() ? { dispose: () => {} } : track(fn()));

    const secretFieldKeys = collectSecretFieldKeys(manifest);

    const registerCapability = <T extends { id: string }>(
      kind: string,
      item: T,
      lookup: (id: string) => unknown,
      register: () => Disposable,
    ): Disposable => {
      if (isDisposed()) return { dispose: () => {} };
      try {
        return track(register());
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
        registerCapability('算力提供器', p, (id) => this.registry.getComputeProvider(id), () => this.registry.registerComputeProvider(p)),
      getComputeProvider: (id) => this.registry.getComputeProvider(id),
      listComputeProviders: () => this.registry.listComputeProviders(),
      registerTrainingEngine: (e) =>
        registerCapability('训练器引擎', e, (id) => this.registry.getTrainingEngine(id), () => this.registry.registerTrainingEngine(e)),
      getTrainingEngine: (id) => this.registry.getTrainingEngine(id),
      listTrainingEngines: () => this.registry.listTrainingEngines(),
      registerDatasetProvider: (dp) =>
        registerCapability('数据集提供器', dp, (id) => this.registry.getDatasetProvider(id), () => this.registry.registerDatasetProvider(dp)),
      getDatasetProvider: (id) => this.registry.getDatasetProvider(id),
      listDatasetProviders: () => this.registry.listDatasetProviders(),
      registerStorageProvider: (sp) =>
        registerCapability('存储提供器', sp, (id) => this.registry.getStorageProvider(id), () => this.registry.registerStorageProvider(sp)),
      getStorageProvider: (id) => this.registry.getStorageProvider(id),
      listStorageProviders: () => this.registry.listStorageProviders(),
      registerWorkflowPort: (wp) =>
        registerCapability('工作流端口', wp, (id) => this.registry.getWorkflowPort(id), () => this.registry.registerWorkflowPort(wp)),
      getWorkflowPort: (id) => this.registry.getWorkflowPort(id),
      listWorkflowPorts: () => this.registry.listWorkflowPorts(),
      registerTrainingWorkload: (tw) =>
        registerCapability('训练工作负载', tw, (id) => this.registry.getTrainingWorkload(id), () => this.registry.registerTrainingWorkload(tw)),
      getTrainingWorkload: (id) => this.registry.getTrainingWorkload(id),
      listTrainingWorkloads: () => this.registry.listTrainingWorkloads(),
    };

    const scopedRuns: PluginContext['runs'] = {
      createRun: (input) => this.runs.createRun(input),
      getRun: (id) => this.runs.getRun(id),
      listRuns: (f) => this.runs.listRuns(f),
      updateRun: (id, p) => this.runs.updateRun(id, p),
      appendLog: (r, l, m, met) => this.runs.appendLog(r, l, m, met),
      listLogs: (r, o) => this.runs.listLogs(r, o),
      acquireGlobalGrabLock: (owner) => {
        if (isDisposed()) return null;
        const lock = this.runs.acquireGlobalGrabLock(owner);
        return lock ? track(lock) : null;
      },
      registerReattachHandler: (pid, h) => trackRegister(() => this.runs.registerReattachHandler(pid, h)),
    };

    const scopedEvents: PluginContext['events'] = {
      emit: (ev) => {
        if (!isDisposed()) this.events.emit(ev);
      },
      on: (type, handler) => trackRegister(() => this.events.on(type, handler)),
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
            if (field.key === SETTINGS_SCHEMA_VERSION_KEY) continue;
            if (field.defaultValue !== undefined) {
              defaults[field.key] = field.defaultValue;
            }
          }
          return { ...defaults, ...this.storage.getScopeSettings(manifest.id, false) };
        },
        get: <T = unknown>(key: string, fallback?: T): T => {
          if (key === SETTINGS_SCHEMA_VERSION_KEY) return fallback as T;
          const manifestDefault = manifest.contributes.settings.find((f) => f.key === key)?.defaultValue;
          const resolvedFallback = (fallback !== undefined ? fallback : manifestDefault) as T;
          return this.storage.getSetting<T>(manifest.id, key, resolvedFallback);
        },
        set: (key, value, opts) => {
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
          this.storage.setSetting(manifest.id, key, value, isSecret);
          this.events.emit({ type: 'settings.changed', scope: manifest.id });
        },
        getCore: <T = unknown>(key: string, fallback?: T): T => {
          onSensitiveAccess?.();
          return this.storage.getSetting<T>('core', key, fallback);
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
      registerInterval: (fn, intervalMs) => {
        if (isDisposed()) return { dispose: () => {} };
        const timer = setInterval(() => {
          if (isDisposed()) return;
          Promise.resolve(fn()).catch((e) => console.error(`[plugin:${manifest.id}] interval error`, e));
        }, intervalMs);
        return track({ dispose: () => clearInterval(timer) });
      },
      registerDiagnostic: (fn) => trackRegister(() => this.registry.registerDiagnostic(manifest.id, fn)),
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
    this.events.emit({ type: 'plugin.changed', plugins: this.listPlugins().map((plugin) => ({ ...plugin })), revision: ++this.catalogRevision });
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
