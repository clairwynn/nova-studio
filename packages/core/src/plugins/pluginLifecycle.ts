import { pathToFileURL } from 'node:url';
import type { PluginDescriptor, PluginManifest, PluginServerModule } from '@stelaxis/plugin-sdk';
import type { ActivationFailure } from './pluginUpgrade.js';
import { pluginStateRecord } from './pluginUpgrade.js';
import type { PluginUpgradeActivation } from './pluginUpgradeActivation.js';
import { createScopedContext } from './scopedContext.js';
import { resolveContainedRealFile, type PreviousActivation, type LoadedPluginEntry, type RuntimeSnapshot, type RetiredActivation, type PluginManagerOptions } from './pluginEntry.js';
import type { StelaxisDatabase } from '../db/database.js';
import type { EventBus } from '../events/eventBus.js';
import type { CoreCapabilityRegistry } from '../registry/capabilityRegistry.js';
import type { RunOrchestrator } from '../runs/runOrchestrator.js';
import { snapshotExternalServerRoot } from './pluginRuntimePath.js';
import {
  PluginLifecycleKernelError,
  resolvePluginLifecycleError,
} from './lifecycleError.js';
import {
  collectSecretFieldKeys,
  runSettingsMigrationBeforeActivate,
  withTimeout,
} from './settingsMigration.js';

export class PluginLifecycle {
  private loadSeq = 0;

  constructor(
    private readonly entries: Map<string, LoadedPluginEntry>,
    private readonly retired: Map<string, RetiredActivation[]>,
    private readonly opts: PluginManagerOptions,
    private readonly storage: StelaxisDatabase,
    private readonly events: EventBus,
    private readonly registry: CoreCapabilityRegistry,
    private readonly runs: RunOrchestrator,
  ) {}

  private hasSensitivePluginConfig(manifest: PluginManifest, accessedSensitiveSettings: boolean): boolean {
    if (accessedSensitiveSettings) return true;
    try {
      if (collectSecretFieldKeys(manifest).size > 0) return true;
      return this.storage.getScopeSecretKeys(manifest.id).size > 0;
    } catch {
      return true;
    }
  }

  async activateEntry(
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
        entry.snapshot = await snapshotExternalServerRoot(sourcePath, this.opts.userPluginsDir, manifest.id);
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
          const url = pathToFileURL(modulePath).href;
          const modUrl = entry.snapshot ? url : `${url}?v=${Date.now()}-${seq}`;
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
        const ctx = createScopedContext(
          { opts: this.opts, storage: this.storage, registry: this.registry, events: this.events, runs: this.runs },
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
      if (stage === 'activate' && pluginMod?.deactivate) {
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

  async deactivateEntry(entry: LoadedPluginEntry): Promise<void> {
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

  async disposeSnapshot(snapshot: RuntimeSnapshot): Promise<void> {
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

  persistState(desc: PluginDescriptor): void {
    const references = desc.status === 'active' ? this.registry.referencesForRunDependency(desc.manifest.id) : [];
    this.storage.savePluginState(pluginStateRecord(desc), references);
  }
}
