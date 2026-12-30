import type { PluginDescriptor, PluginManifest } from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase, PluginStateRow } from '../db/database.js';
import type { EventBus } from '../events/eventBus.js';
import type { RunCapabilityReference } from '../registry/runCapabilityOwnership.js';
import type { StagedUserPlugin } from './pluginInstaller.js';
import { PluginUpgradeActivation } from './pluginUpgradeActivation.js';
import { startUpgradeDirectory, type PendingDisabledUpgrade } from './pluginUpgradeFiles.js';
import { PluginUpgradeRollbackError, type PluginUpgradeStage } from './pluginRelease.js';

export interface PluginInstallation {
  plugin: PluginDescriptor;
  upgrade?: { previousVersion: string; targetVersion: string; backupId: string };
}

export interface PluginUpgradeTarget {
  expectedPluginId?: string;
  expectedVersion?: string;
}

export type ActivationFailure = { stage: 'load' | 'migrate' | 'activate' };

export function pluginStateRecord(desc: PluginDescriptor): Omit<PluginStateRow, 'updated_at'> {
  return {
    id: desc.manifest.id,
    enabled: desc.enabled ? 1 : 0,
    source_type: desc.sourceType,
    source_path: desc.sourcePath,
    version: desc.manifest.version,
    status: desc.status,
    last_error: desc.lastError,
  };
}

interface UpgradeEntry { descriptor: PluginDescriptor; transitioning?: boolean; }

export async function upgradePlugin<T extends UpgradeEntry>(input: {
  old: T;
  incoming: StagedUserPlugin;
  storage: StelaxisDatabase;
  events: EventBus;
  capabilityReferences: () => readonly RunCapabilityReference[];
  userPluginsDir: string;
  appDataRoot: string;
  create: (manifest: PluginManifest, sourcePath: string, enabled: boolean) => T;
  activate: (entry: T, trial: PluginUpgradeActivation, restoring?: boolean) => Promise<ActivationFailure | null>;
  deactivate: (entry: T) => Promise<void>;
  publish: (entry: T) => void;
}): Promise<PluginInstallation> {
  const { old, incoming, storage, events } = input;
  const { manifest, sourcePath, enabled, status } = old.descriptor;
  const baseline = storage.getScopeSettingsBaseline(manifest.id);
  const directory = startUpgradeDirectory({
    userPluginsDir: input.userPluginsDir, appDataRoot: input.appDataRoot, oldDir: sourcePath,
    previousVersion: manifest.version, previousEnabled: enabled,
    previousSchemaVersion: baseline.version, previousSettingsCount: baseline.entries.length, incoming,
  });

  let stage: PluginUpgradeStage = 'swap';
  let candidate: T | undefined;
  let trial: PluginUpgradeActivation | undefined;
  let stopped = false;
  try {
    trial = new PluginUpgradeActivation(storage, manifest.id, events);
    stopped = true;
    await input.deactivate(old);
    directory.swap();
    candidate = input.create(incoming.manifest, directory.installDir, enabled);
    if (enabled) {
      stage = 'load';
      const failure = await input.activate(candidate, trial);
      if (failure) {
        stage = failure.stage;
        throw new Error();
      }
      stage = 'activate';
      trial.startRegistrations();
    }
    stage = 'commit';
    trial.commit(pluginStateRecord(candidate.descriptor), input.capabilityReferences());
  } catch {
    if (candidate) await input.deactivate(candidate);
    trial?.release(false);
    let restored = false;
    try {
      directory.restore();
      if (stopped && status === 'active') {
        // Restoring an active version recreates its handlers without replaying its writes or events.
        const replay = new PluginUpgradeActivation(storage, manifest.id, events);
        try {
          const failure = await input.activate(old, replay, true);
          if (failure) throw new Error('旧版运行状态复原失败');
          replay.startRegistrations();
        } catch (err) {
          await input.deactivate(old);
          throw err;
        } finally {
          replay.release(false);
        }
      }
      input.publish(old);
      restored = true;
    } catch {
      // Keep the original files and restart journal available for an independent recovery attempt.
      old.descriptor.status = 'error';
      old.descriptor.lastError = '插件升级后的恢复没有完成，请重启应用后检查';
      input.publish(old);
    }
    try { await directory.finish(restored ? 'rolled_back' : 'rollback_failed'); } catch { /* journal kept */ }
    throw new PluginUpgradeRollbackError(stage, restored, manifest.version);
  }

  // The DB transaction is the commit point. Cleanup failures are recoverable from the journal on restart.
  trial.release(true, () => input.publish(candidate));
  try { await directory.finish(enabled ? 'committed' : 'pending'); } catch { /* journal kept */ }
  return {
    plugin: candidate.descriptor,
    upgrade: {
      previousVersion: manifest.version,
      targetVersion: incoming.manifest.version,
      backupId: directory.id,
    },
  };
}

export async function enablePendingUpgrade<T extends UpgradeEntry>(input: {
  candidate: T;
  pending: PendingDisabledUpgrade;
  storage: StelaxisDatabase;
  events: EventBus;
  capabilityReferences: () => readonly RunCapabilityReference[];
  create: (manifest: PluginManifest, sourcePath: string, enabled: boolean) => T;
  activate: (entry: T, trial: PluginUpgradeActivation) => Promise<ActivationFailure | null>;
  deactivate: (entry: T) => Promise<void>;
  publish: (entry: T) => void;
}): Promise<PluginDescriptor> {
  const { candidate, pending, storage, events } = input;
  const id = candidate.descriptor.manifest.id;
  const trial = new PluginUpgradeActivation(storage, id, events);
  let stage: PluginUpgradeStage = 'load';
  try {
    const failure = await input.activate(candidate, trial);
    if (failure) {
      stage = failure.stage;
      throw new Error();
    }
    stage = 'activate';
    trial.startRegistrations();
    stage = 'commit';
    trial.commit(pluginStateRecord(candidate.descriptor), input.capabilityReferences());
  } catch {
    await input.deactivate(candidate);
    trial.release(false);
    let restored = false;
    try {
      const previous = pending.restore();
      const disabled = input.create(previous.manifest, previous.sourcePath, false);
      storage.upsertPluginState(pluginStateRecord(disabled.descriptor));
      input.publish(disabled);
      restored = true;
    } catch {
      // The persisted old configuration and restart journal are still available.
    }
    try { await pending.finish(restored ? 'rolled_back' : 'rollback_failed'); } catch { /* journal kept */ }
    throw new PluginUpgradeRollbackError(stage, restored, pending.previousVersion);
  }

  trial.release(true, () => input.publish(candidate));
  try { await pending.finish('committed'); } catch { /* journal kept */ }
  return candidate.descriptor;
}
