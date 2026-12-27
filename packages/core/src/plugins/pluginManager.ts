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
import { stagePluginFromFolder, stagePluginFromZip, validatePluginDir, type StagedUserPlugin } from './pluginInstaller.js';
import { assertUpgradeAllowed, PluginUpgradeConflictError } from './pluginRelease.js';
import { enablePendingUpgrade, pluginStateRecord, upgradePlugin, type ActivationFailure, type PluginInstallation, type PluginUpgradeTarget } from './pluginUpgrade.js';
import { PluginUpgradeActivation } from './pluginUpgradeActivation.js';
import { snapshotExternalServerRoot } from './pluginRuntimePath.js';
import { findPendingDisabledUpgrade, readPluginUpgradeHistory, recoverPendingUpgrades, type PluginUpgradeSummary } from './pluginUpgradeFiles.js';
import {
  PluginLifecycleKernelError,
  resolvePluginLifecycleError,
} from './lifecycleError.js';
import {
  collectSecretFieldKeys,
  runSettingsMigrationBeforeActivate,
  withTimeout,
} from './settingsMigration.js';

type RuntimeSnapshot = ReturnType<typeof snapshotExternalServerRoot>;

interface PreviousActivation {
  module: PluginServerModule | null;
  snapshot?: RuntimeSnapshot;
}

interface LoadedPluginEntry {
  descriptor: PluginDescriptor;
  module: PluginServerModule | null;
  subscriptions: Disposable[];
  routes: PluginRouteDefinition[];
  cancelScope?: () => void;
  routeScope?: AbortController;
  snapshot?: RuntimeSnapshot;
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

function stateSaveError(): PluginLifecycleKernelError {
  return new PluginLifecycleKernelError('PLUGIN_STATE_SAVE_FAILED', '插件状态保存失败，请重试');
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

  runtimeCounts(): { active: number; routes: number; disposables: number } {
    let active = 0, routes = 0, disposables = 0;
    for (const entry of this.entries.values()) {
      if (entry.descriptor.status === 'active') active++;
      routes += entry.routes.length;
      disposables += entry.subscriptions.length;
    }
    return { active, routes, disposables };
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
    if (!entry || entry.transitioning || entry.descriptor.status !== 'active' || !entry.descriptor.manifest.entry.client) {
      return null;
    }
    return resolveContainedRealFile(entry.snapshot?.root ?? entry.descriptor.sourcePath, entry.descriptor.manifest.entry.client);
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

  discoverAndLoadAll(trace?: (phase: string) => void): Promise<PluginDescriptor[]> {
    return this.enqueue(async () => {
      const blocked = recoverPendingUpgrades(this.opts.userPluginsDir, this.opts.appDataRoot, this.storage);
      const found = this.scanDirectories().filter((item) => !blocked.has(item.manifest.id));
      trace?.('plugins.scanned');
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
          const traceEntry = trace ? (phase: string) => trace(item.descriptor.manifest.id + '.' + phase) : undefined;
          await this.activateEntry(item, undefined, false, traceEntry);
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
      const pending = this.pendingDisabledUpgrade(entry);
      if (pending) {
        const { manifest, sourcePath } = entry.descriptor;
        return enablePendingUpgrade({
          candidate: this.makeUserEntry(manifest, sourcePath, true), pending, storage: this.storage, events: this.events,
          capabilityReferences: () => this.registry.referencesForRunDependency(manifest.id),
          create: (m, source, enabled) => this.makeUserEntry(m, source, enabled),
          activate: (candidate, trial) => this.activateEntry(candidate, trial),
          deactivate: (candidate) => this.deactivateEntry(candidate),
          publish: (candidate) => this.publishInstallation(candidate),
        });
      }
      return this.activateAndCommit(entry, entry.descriptor.manifest);
    });
  }

  disablePlugin(pluginId: string, opts?: { force?: boolean }): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      this.assertNotInUse(pluginId, opts?.force);
      const disabled: PluginDescriptor = { ...entry.descriptor, enabled: false, status: 'disabled', lastError: null };
      await this.commitInactiveState(entry, disabled);
      return entry.descriptor;
    });
  }

  reloadPlugin(pluginId: string): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      if (!entry.descriptor.enabled) return entry.descriptor;
      this.assertNotInUse(pluginId);
      let freshManifest: PluginManifest;
      try {
        freshManifest = validatePluginDir(entry.descriptor.sourcePath);
        if (freshManifest.id !== pluginId) {
          throw new PluginLifecycleKernelError(
            'RELOAD_ID_MISMATCH',
            `热重载禁止变更插件 ID（期望 ${pluginId}，实际 ${freshManifest.id}）`,
          );
        }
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
        const invalid: PluginDescriptor = { ...entry.descriptor, status: 'error', lastError: safeError.message };
        await this.commitInactiveState(entry, invalid);
        throw safeError;
      }
      return this.activateAndCommit(entry, freshManifest);
    });
  }

  installFromFolder(folderPath: string): Promise<PluginDescriptor> {
    return this.enqueue(async () => {
      const staged = stagePluginFromFolder(folderPath, this.opts.userPluginsDir, this.getBuiltinIdSet());
      return (await this.installStaged(staged)).plugin;
    });
  }

  installFromZip(zipBuffer: Buffer): Promise<PluginDescriptor> {
    return this.installZipWithUpgrade(zipBuffer).then(({ plugin }) => plugin);
  }

  installZipWithUpgrade(zipBuffer: Buffer, target: PluginUpgradeTarget = {}): Promise<PluginInstallation> {
    return this.enqueue(() => this.installStaged(
      stagePluginFromZip(zipBuffer, this.opts.userPluginsDir, this.getBuiltinIdSet()), target,
    ));
  }

  getUpgradeHistory(pluginId: string): PluginUpgradeSummary[] {
    if (!this.entries.has(pluginId)) return [];
    return readPluginUpgradeHistory(this.opts.appDataRoot, pluginId);
  }

  uninstallPlugin(pluginId: string, opts?: { force?: boolean }): Promise<void> {
    return this.enqueue(async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) throw new Error(`找不到插件：${pluginId}`);
      if (entry.descriptor.sourceType !== 'user') {
        throw new Error('内置官方插件不能卸载，请使用「停用」功能');
      }
      this.assertNotInUse(pluginId, opts?.force);
      this.pendingDisabledUpgrade(entry)?.finish('discarded');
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

  private async installStaged(staged: StagedUserPlugin, target: PluginUpgradeTarget = {}): Promise<PluginInstallation> {
    const { manifest, installDir } = staged;
    try {
      if (target.expectedPluginId !== undefined && target.expectedPluginId !== manifest.id) {
        throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_ID_MISMATCH', '升级压缩包与目标插件标识不一致');
      }
      const existing = this.entries.get(manifest.id);
      if (target.expectedVersion !== undefined && target.expectedVersion !== existing?.descriptor.manifest.version) {
        throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_VERSION_CHANGED', '当前插件版本已变动，请刷新后重试');
      }
      if (existing) {
        if (existing.descriptor.sourceType !== 'user') throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_BUILTIN', '内置插件不能从此入口升级');
        if (this.pendingDisabledUpgrade(existing)) {
          throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_PENDING_ENABLE', '已有待启用的升级，请先完成首次启用');
        }
        this.assertNotInUse(manifest.id);
        assertUpgradeAllowed(existing.descriptor.manifest, manifest, this.storage.getScopeSchemaVersion(manifest.id));
        return await upgradePlugin({
          old: existing, incoming: staged, storage: this.storage, events: this.events,
          capabilityReferences: () => this.registry.referencesForRunDependency(manifest.id),
          userPluginsDir: this.opts.userPluginsDir, appDataRoot: this.opts.appDataRoot,
          create: (m, source, enabled) => this.makeUserEntry(m, source, enabled),
          activate: (entry, trial, restoring) => this.activateEntry(entry, trial, restoring),
          deactivate: (entry) => this.deactivateEntry(entry),
          publish: (entry) => this.publishInstallation(entry),
        });
      }
      if (target.expectedPluginId !== undefined) {
        throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_TARGET_MISSING', '目标插件已不存在，请刷新后重试');
      }
      if (fs.lstatSync(installDir, { throwIfNoEntry: false })) throw new Error('插件安装位置已被占用');
      fs.renameSync(staged.stagedDir, installDir);
      const entry = this.makeUserEntry(manifest, installDir, true);
      this.entries.set(manifest.id, entry);
      await this.activateEntry(entry);
      this.broadcastChange();
      return { plugin: entry.descriptor };
    } finally {
      try { staged.dispose(); } catch { /* hidden staging cannot participate in plugin discovery */ }
    }
  }

  private pendingDisabledUpgrade(entry: LoadedPluginEntry) {
    const { enabled, manifest, sourceType } = entry.descriptor;
    return enabled || sourceType !== 'user' ? null
      : findPendingDisabledUpgrade(this.opts.userPluginsDir, this.opts.appDataRoot, manifest.id, manifest.version);
  }

  private publishInstallation(entry: LoadedPluginEntry): void {
    entry.transitioning = false;
    this.entries.set(entry.descriptor.manifest.id, entry);
    this.broadcastChange();
  }

  private makeUserEntry(manifest: PluginManifest, sourcePath: string, enabled: boolean): LoadedPluginEntry {
    return {
      descriptor: { manifest, sourceType: 'user', sourcePath, enabled, status: 'disabled', lastError: null, loadedAt: null },
      module: null, subscriptions: [], routes: [],
    };
  }

  private assertNotInUse(pluginId: string, force?: boolean): void {
    if (force) return;
    const active = this.runs.listActiveRunsForPlugin(pluginId, [
      ...this.storage.getPluginRunCapabilities(pluginId),
      ...this.registry.referencesForRunDependency(pluginId),
    ]);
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

  private async commitInactiveState(entry: LoadedPluginEntry, descriptor: PluginDescriptor): Promise<void> {
    // An unsuccessful write must preserve even the old in-flight requests.
    try { this.persistState(descriptor); }
    catch { throw stateSaveError(); }
    await this.deactivateEntry(entry);
    entry.descriptor = descriptor;
    this.publishInstallation(entry);
  }

  private async activateAndCommit(previous: LoadedPluginEntry, manifest: PluginManifest): Promise<PluginDescriptor> {
    let trial: PluginUpgradeActivation;
    try { trial = new PluginUpgradeActivation(this.storage, manifest.id, this.events); }
    catch { throw stateSaveError(); }
    const candidate: LoadedPluginEntry = {
      descriptor: { ...previous.descriptor, manifest, enabled: true, status: 'disabled', lastError: null, loadedAt: null },
      module: null, subscriptions: [], routes: [],
    };
    const saved: PreviousActivation | undefined = previous.descriptor.status === 'active'
      ? { module: previous.module, snapshot: previous.snapshot } : undefined;
    let failure: ActivationFailure | null;
    try {
      if (saved) {
        previous.snapshot = undefined;
        await this.deactivateEntry(previous);
      }
      failure = await this.activateEntry(candidate, trial);
      if (failure) {
        this.persistState(candidate.descriptor);
      } else {
        // Revoke provisional registrations before yielding if persistence fails.
        trial.startRegistrations();
        trial.commit(pluginStateRecord(candidate.descriptor), this.registry.referencesForRunDependency(manifest.id));
      }
    } catch {
      trial.revokeRegistrations();
      await this.deactivateEntry(candidate);
      trial.release(false);
      if (saved) await this.restoreActivation(previous, saved);
      throw stateSaveError();
    }

    if (failure) {
      trial.release(false);
      this.publishInstallation(candidate);
    } else {
      trial.release(true, () => this.publishInstallation(candidate));
      this.reconcileIfActive(candidate);
    }
    if (saved?.snapshot) await this.disposeSnapshot(saved.snapshot);
    return candidate.descriptor;
  }

  private async restoreActivation(entry: LoadedPluginEntry, saved: PreviousActivation): Promise<void> {
    let replay: PluginUpgradeActivation | undefined;
    try {
      replay = new PluginUpgradeActivation(this.storage, entry.descriptor.manifest.id, this.events);
      const failure = await this.activateEntry(entry, replay, true, undefined, saved);
      if (failure) throw new Error('旧插件激活失败');
      replay.startRegistrations();
    } catch {
      // If recovery fails, expose no working routes from either generation.
      replay?.revokeRegistrations();
      if (!replay && saved.snapshot) await this.disposeSnapshot(saved.snapshot);
      await this.deactivateEntry(entry);
      entry.descriptor.status = 'error';
      entry.descriptor.loadedAt = null;
      entry.descriptor.lastError = '插件状态保存失败，旧运行未能恢复，请重试';
    } finally {
      replay?.release(false);
    }
    this.publishInstallation(entry);
  }

  private async activateEntry(
    entry: LoadedPluginEntry, trial?: PluginUpgradeActivation, restoring = false,
    trace?: (phase: string) => void, saved?: PreviousActivation,
  ): Promise<ActivationFailure | null> {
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
    let failure: ActivationFailure | null = null;
    let pluginMod: PluginServerModule | null = null;
    trace?.('start');
    try {
      entry.snapshot = saved?.snapshot;
      if (!saved && entry.descriptor.sourceType === 'user' && (manifest.entry.server || manifest.entry.client)) {
        entry.snapshot = snapshotExternalServerRoot(sourcePath, this.opts.userPluginsDir, manifest.id);
      }
      if (manifest.entry.server) {
        if (!entry.snapshot && saved?.module) {
          pluginMod = saved.module;
        } else {
          const modulePath = resolveContainedRealFile(entry.snapshot?.root ?? sourcePath, manifest.entry.server);
          if (!modulePath) {
            throw new PluginLifecycleKernelError(
              'INVALID_SERVER_ENTRY',
              `找不到或非法越界的后端入口文件：${manifest.entry.server}`,
            );
          }
          const modUrl = `${pathToFileURL(modulePath).href}?v=${Date.now()}-${seq}`;
          const imported = (await import(modUrl)) as { default?: PluginServerModule };
          if (!imported.default || typeof imported.default.activate !== 'function') {
            throw new PluginLifecycleKernelError('INVALID_SERVER_EXPORT', '插件后端入口必须默认导出 defineServerPlugin({ activate })');
          }
          pluginMod = imported.default;
        }
      }
      trace?.('loaded');
      stage = 'migrate';
      if (!restoring && manifest.settingsSchemaVersion !== undefined) await runSettingsMigrationBeforeActivate({
        manifest, pluginMod, storage: trial?.settings ?? this.storage, events: trial?.migrationEvents ?? this.events,
      });
      trace?.('migrated');
      if (pluginMod) {
        stage = 'activate';
        const ctx = this.createScopedContext(
          entry,
          () => scopeDisposed,
          () => {
            accessedSensitiveSettings = true;
          },
          trial,
          saved?.snapshot?.root,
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
      failure = { stage };
      scopeDisposed = true;
      entry.routeScope.abort();
      if (trial && stage === 'activate' && pluginMod?.deactivate) {
        try { await withTimeout(Promise.resolve(pluginMod.deactivate()), 5_000, 'deactivate timeout'); }
        catch { /* isolate candidate cleanup errors */ }
      }
      await this.disposeSubscriptions(entry);
      if (entry.snapshot) await this.disposeSnapshot(entry.snapshot);
      entry.snapshot = undefined;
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
    entry.transitioning = Boolean(trial);
    trace?.('activated');
    if (!trial) this.persistState(entry.descriptor);
    trace?.('persisted');
    return failure;
  }

  private async deactivateEntry(entry: LoadedPluginEntry): Promise<void> {
    const { manifest, loadedAt, status } = entry.descriptor;
    if (status === 'active') entry.transitioning = true;
    if (status === 'active' && this.entries.get(manifest.id) === entry && loadedAt !== null && entry.routeScope && !entry.routeScope.signal.aborted) {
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
    if (entry.snapshot) await this.disposeSnapshot(entry.snapshot);
    entry.snapshot = undefined;
    entry.module = null;
    entry.routes = [];
    entry.routeScope = undefined;
  }

  private async disposeSnapshot(snapshot: RuntimeSnapshot): Promise<void> {
    try { await snapshot.dispose(); }
    catch { /* hidden runtime snapshots cannot participate in discovery */ }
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
    trial?: PluginUpgradeActivation,
    restoredRoot?: string,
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

    const trackRegister = (fn: () => Disposable): Disposable =>
      isDisposed() ? { dispose: () => {} } : track(trial ? trial.register(fn) : fn());
    const emit = (event: Parameters<EventBus['emit']>[0]) => {
      if (trial) trial.emit(event);
      else this.events.emit(event);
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
        if (!entry.transitioning && entry.descriptor.status === 'active') this.rememberCapabilityOwners(manifest.id);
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
        registerCapability('算力提供器', p, (id) => this.registry.getComputeProvider(id), () => this.registry.registerComputeProvider(p, manifest.id), () => trial?.registry.registerComputeProvider(p)),
      getComputeProvider: (id) => (trial?.pending ? trial.registry.getComputeProvider(id) : undefined) ?? this.registry.getComputeProvider(id),
      listComputeProviders: () => [...this.registry.listComputeProviders(), ...(trial?.pending ? trial.registry.listComputeProviders() : [])],
      registerTrainingEngine: (e) =>
        registerCapability('训练器引擎', e, (id) => this.registry.getTrainingEngine(id), () => this.registry.registerTrainingEngine(e, manifest.id), () => trial?.registry.registerTrainingEngine(e)),
      getTrainingEngine: (id) => (trial?.pending ? trial.registry.getTrainingEngine(id) : undefined) ?? this.registry.getTrainingEngine(id),
      listTrainingEngines: () => [...this.registry.listTrainingEngines(), ...(trial?.pending ? trial.registry.listTrainingEngines() : [])],
      registerDatasetProvider: (dp) =>
        registerCapability('数据集提供器', dp, (id) => this.registry.getDatasetProvider(id), () => this.registry.registerDatasetProvider(dp, manifest.id), () => trial?.registry.registerDatasetProvider(dp)),
      getDatasetProvider: (id) => (trial?.pending ? trial.registry.getDatasetProvider(id) : undefined) ?? this.registry.getDatasetProvider(id),
      listDatasetProviders: () => [...this.registry.listDatasetProviders(), ...(trial?.pending ? trial.registry.listDatasetProviders() : [])],
      registerStorageProvider: (sp) =>
        registerCapability('存储提供器', sp, (id) => this.registry.getStorageProvider(id), () => this.registry.registerStorageProvider(sp, manifest.id), () => trial?.registry.registerStorageProvider(sp)),
      getStorageProvider: (id) => (trial?.pending ? trial.registry.getStorageProvider(id) : undefined) ?? this.registry.getStorageProvider(id),
      listStorageProviders: () => [...this.registry.listStorageProviders(), ...(trial?.pending ? trial.registry.listStorageProviders() : [])],
      registerWorkflowPort: (wp) =>
        registerCapability('工作流端口', wp, (id) => this.registry.getWorkflowPort(id), () => this.registry.registerWorkflowPort(wp), () => trial?.registry.registerWorkflowPort(wp)),
      getWorkflowPort: (id) => (trial?.pending ? trial.registry.getWorkflowPort(id) : undefined) ?? this.registry.getWorkflowPort(id),
      listWorkflowPorts: () => [...this.registry.listWorkflowPorts(), ...(trial?.pending ? trial.registry.listWorkflowPorts() : [])],
      registerTrainingWorkload: (tw) =>
        registerCapability('训练工作负载', tw, (id) => this.registry.getTrainingWorkload(id), () => this.registry.registerTrainingWorkload(tw), () => trial?.registry.registerTrainingWorkload(tw)),
      getTrainingWorkload: (id) => (trial?.pending ? trial.registry.getTrainingWorkload(id) : undefined) ?? this.registry.getTrainingWorkload(id),
      listTrainingWorkloads: () => [...this.registry.listTrainingWorkloads(), ...(trial?.pending ? trial.registry.listTrainingWorkloads() : [])],
    };

    const guardRunWrite = () => {
      if (isDisposed()) throw new PluginLifecycleKernelError('PLUGIN_SCOPE_ENDED', '插件已停用，不能继续写入任务数据');
      trial?.protectRunWrites();
    };

    const scopedRuns: PluginContext['runs'] = {
      createRun: (input) => { guardRunWrite(); return this.runs.createRun(input); },
      getRun: (id) => this.runs.getRun(id),
      listRuns: (f) => this.runs.listRuns(f),
      updateRun: (id, p) => { guardRunWrite(); return this.runs.updateRun(id, p); },
      appendLog: (r, l, m, met) => { guardRunWrite(); return this.runs.appendLog(r, l, m, met); },
      listLogs: (r, o) => this.runs.listLogs(r, o),
      acquireGlobalGrabLock: (owner) => {
        if (isDisposed() || trial?.pending) return null;
        const lock = this.runs.acquireGlobalGrabLock(owner);
        return lock ? track(lock) : null;
      },
      registerReattachHandler: (pid, h) => trackRegister(() => this.runs.registerReattachHandler(pid, h)),
    };

    const scopedEvents: PluginContext['events'] = {
      emit: (ev) => {
        if (!isDisposed()) emit(ev);
      },
      on: (type, handler) => trackRegister(() => this.events.on(type, handler)),
    };

    return {
      pluginId: manifest.id,
      manifest,
      rootDir: restoredRoot ?? sourcePath,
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
          return { ...defaults, ...(trial?.settings ?? this.storage).getScopeSettings(manifest.id, false) };
        },
        get: <T = unknown>(key: string, fallback?: T): T => {
          if (key === SETTINGS_SCHEMA_VERSION_KEY) return fallback as T;
          const manifestDefault = manifest.contributes.settings.find((f) => f.key === key)?.defaultValue;
          const resolvedFallback = (fallback !== undefined ? fallback : manifestDefault) as T;
          return (trial?.settings ?? this.storage).getSetting<T>(manifest.id, key, resolvedFallback);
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
          (trial?.settings ?? this.storage).setSetting(manifest.id, key, value, isSecret);
          emit({ type: 'settings.changed', scope: manifest.id });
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
      registerInterval: (fn, intervalMs) => trackRegister(() => {
        const timer = setInterval(() => {
          if (isDisposed()) return;
          Promise.resolve(fn()).catch((e) => console.error(`[plugin:${manifest.id}] interval error`, e));
        }, intervalMs);
        return { dispose: () => clearInterval(timer) };
      }),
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
    const references = desc.status === 'active' ? this.registry.referencesForRunDependency(desc.manifest.id) : [];
    this.storage.savePluginState(pluginStateRecord(desc), references);
  }

  private rememberCapabilityOwners(pluginId: string): void {
    this.storage.rememberPluginRunCapabilities(pluginId, this.registry.referencesForRunDependency(pluginId));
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
