import fs from 'node:fs';
import files from 'node:fs/promises';
import { validatePluginDirAsync } from './pluginValidation.js';
import path from 'node:path';
import type { PluginDescriptor, PluginManifest } from '@stelaxis/plugin-sdk';
import type { LoadedPluginEntry, PreviousActivation } from './pluginEntry.js';
import { PluginCatalog } from './pluginCatalog.js';
import { stagePluginFolderAsync, stagePluginFromZip, stagePluginZipFile, type StagedUserPlugin } from './pluginInstaller.js';
import { assertUpgradeAllowed, PluginUpgradeConflictError } from './pluginRelease.js';
import { enablePendingUpgrade, pluginStateRecord, upgradePlugin, type ActivationFailure, type PluginInstallation, type PluginUpgradeTarget } from './pluginUpgrade.js';
import { PluginUpgradeActivation } from './pluginUpgradeActivation.js';
import { findPendingDisabledUpgrade, readPluginUpgradeHistory, type PluginUpgradeSummary } from './pluginUpgradeFiles.js';
import {
  PluginLifecycleKernelError,
  resolvePluginLifecycleError,
} from './lifecycleError.js';

export { PluginInUseError } from './pluginCatalog.js';
export type { PluginManagerOptions } from './pluginEntry.js';

function stateSaveError(): PluginLifecycleKernelError {
  return new PluginLifecycleKernelError('PLUGIN_STATE_SAVE_FAILED', '插件状态保存失败，请重试');
}

export class PluginManager extends PluginCatalog {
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
          activate: (candidate, trial) => this.lifecycle.activateEntry(candidate, trial),
          deactivate: (candidate) => this.lifecycle.deactivateEntry(candidate),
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
        freshManifest = await validatePluginDirAsync(entry.descriptor.sourcePath);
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
      const staged = await stagePluginFolderAsync(folderPath, this.opts.userPluginsDir, await this.getBuiltinIdSet());
      return (await this.installStaged(staged)).plugin;
    });
  }

  installFromZip(zipBuffer: Buffer): Promise<PluginDescriptor> {
    return this.installZipWithUpgrade(zipBuffer).then(({ plugin }) => plugin);
  }

  installZipWithUpgrade(zipBuffer: Buffer, target: PluginUpgradeTarget = {}): Promise<PluginInstallation> {
    return this.enqueue(async () => this.installStaged(
      stagePluginFromZip(zipBuffer, this.opts.userPluginsDir, await this.getBuiltinIdSet()), target,
    ));
  }

  installZipFileWithUpgrade(filename: string, target: PluginUpgradeTarget = {}): Promise<PluginInstallation> {
    return this.enqueue(async () => this.installStaged(
      await stagePluginZipFile(filename, this.opts.userPluginsDir, await this.getBuiltinIdSet()), target,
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
      await this.pendingDisabledUpgrade(entry)?.finish('discarded');
      await this.lifecycle.deactivateEntry(entry);
      this.entries.delete(pluginId);
      this.storage.deletePluginState(pluginId);
      this.storage.deleteScopeSettings(pluginId);
      const pluginDataDir = path.join(this.opts.appDataRoot, 'plugin-data', pluginId);
      const remove = (dir: string) => files.rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 });
      await remove(pluginDataDir);
      await remove(entry.descriptor.sourcePath);
      this.broadcastChange();
    });
  }

  shutdownAll(): Promise<void> {
    return this.enqueue(async () => {
      for (const entry of this.entries.values()) {
        await this.lifecycle.deactivateEntry(entry);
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
          activate: (entry, trial, restoring) => this.lifecycle.activateEntry(entry, trial, restoring),
          deactivate: (entry) => this.lifecycle.deactivateEntry(entry),
          publish: (entry) => this.publishInstallation(entry),
        });
      }
      if (target.expectedPluginId !== undefined) {
        throw new PluginUpgradeConflictError('PLUGIN_UPGRADE_TARGET_MISSING', '目标插件已不存在，请刷新后重试');
      }
      if (fs.lstatSync(installDir, { throwIfNoEntry: false })) throw new Error('插件安装位置已被占用');
      await files.rename(staged.stagedDir, installDir);
      const entry = this.makeUserEntry(manifest, installDir, true);
      this.entries.set(manifest.id, entry);
      await this.lifecycle.activateEntry(entry);
      this.broadcastChange();
      return { plugin: entry.descriptor };
    } finally {
      try { await staged.dispose(); } catch { /* hidden staging cannot participate in plugin discovery */ }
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

  private async commitInactiveState(entry: LoadedPluginEntry, descriptor: PluginDescriptor): Promise<void> {
    // An unsuccessful write must preserve even the old in-flight requests.
    try { this.lifecycle.persistState(descriptor); }
    catch { throw stateSaveError(); }
    await this.lifecycle.deactivateEntry(entry);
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
        await this.lifecycle.deactivateEntry(previous);
      }
      failure = await this.lifecycle.activateEntry(candidate, trial);
      if (failure) {
        this.lifecycle.persistState(candidate.descriptor);
      } else {
        // Revoke provisional registrations before yielding if persistence fails.
        trial.startRegistrations();
        trial.commit(pluginStateRecord(candidate.descriptor), this.registry.referencesForRunDependency(manifest.id));
      }
    } catch {
      trial.revokeRegistrations();
      await this.lifecycle.deactivateEntry(candidate);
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
    if (saved?.snapshot) await this.lifecycle.disposeSnapshot(saved.snapshot);
    return candidate.descriptor;
  }

  private async restoreActivation(entry: LoadedPluginEntry, saved: PreviousActivation): Promise<void> {
    let replay: PluginUpgradeActivation | undefined;
    try {
      replay = new PluginUpgradeActivation(this.storage, entry.descriptor.manifest.id, this.events);
      const failure = await this.lifecycle.activateEntry(entry, replay, true, undefined, saved);
      if (failure) throw new Error('旧插件激活失败');
      replay.startRegistrations();
    } catch {
      // If recovery fails, expose no working routes from either generation.
      replay?.revokeRegistrations();
      if (!replay && saved.snapshot) await this.lifecycle.disposeSnapshot(saved.snapshot);
      await this.lifecycle.deactivateEntry(entry);
      entry.descriptor.status = 'error';
      entry.descriptor.loadedAt = null;
      entry.descriptor.lastError = '插件状态保存失败，旧运行未能恢复，请重试';
    } finally {
      replay?.release(false);
    }
    this.publishInstallation(entry);
  }
}
