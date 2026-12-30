import crypto from 'node:crypto';
import fs from 'node:fs';
import fileIO from 'node:fs/promises';
import path from 'node:path';
import type { StelaxisDatabase } from '../db/database.js';
import type { StagedUserPlugin } from './pluginInstaller.js';
import { validatePluginDir } from './pluginInstaller.js';
import { assertExternalRelease } from './pluginRelease.js';

const pluginIdPattern = /^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const journalPrefix = '.upgrade-journal-';

type UpgradeOutcome = 'pending' | 'committed' | 'rolled_back' | 'rollback_failed' | 'discarded';

export interface PluginUpgradeSummary {
  backupId: string;
  previousVersion: string;
  targetVersion: string;
  outcome: UpgradeOutcome;
  createdAt: number;
}

interface UpgradeRecord extends PluginUpgradeSummary {
  pluginId: string;
  folder: string;
  previousEnabled: boolean;
  previousSchemaVersion: number;
  previousSettingsCount: number;
}

function ensureDirectory(p: string): void {
  fs.mkdirSync(p, { recursive: true });
  if (!fs.lstatSync(p).isDirectory()) throw new Error('插件升级目录必须是实际目录');
}

function childDirectory(root: string, name: string): string {
  const resolved = path.resolve(root, name);
  if (!name || name.startsWith('.') || path.basename(name) !== name || path.dirname(resolved) !== root) {
    throw new Error('插件安装位置必须位于用户插件目录下');
  }
  return resolved;
}

function atomicJson(file: string, body: object): void {
  const temporary = file + '.' + crypto.randomUUID() + '.next';
  try {
    fs.writeFileSync(temporary, JSON.stringify(body) + '\n', { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function recordFolder(root: string, id: string): string {
  if (!pluginIdPattern.test(id)) throw new Error('无效的插件标识');
  return path.join(root, 'plugin-backups', id);
}

function writeHistory(root: string, record: UpgradeRecord): void {
  const dir = recordFolder(root, record.pluginId);
  ensureDirectory(path.dirname(dir));
  ensureDirectory(dir);
  atomicJson(path.join(dir, record.backupId + '.json'), record);
}

function readRecord(file: string): UpgradeRecord | null {
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 4096) return null;
    const item = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<UpgradeRecord>;
    if (!item.backupId || !uuidPattern.test(item.backupId) || !item.pluginId || !pluginIdPattern.test(item.pluginId) ||
      typeof item.previousVersion !== 'string' || typeof item.targetVersion !== 'string' || typeof item.folder !== 'string' ||
      !['pending', 'committed', 'rolled_back', 'rollback_failed', 'discarded'].includes(item.outcome ?? '') ||
      !Number.isSafeInteger(item.createdAt)) return null;
    assertExternalRelease(item.previousVersion);
    assertExternalRelease(item.targetVersion);
    return item as UpgradeRecord;
  } catch {
    return null;
  }
}

export function readPluginUpgradeHistory(appDataRoot: string, pluginId: string): PluginUpgradeSummary[] {
  const folder = recordFolder(appDataRoot, pluginId);
  if (!fs.existsSync(folder) || !fs.lstatSync(folder).isDirectory()) return [];
  return fs.readdirSync(folder).filter((name) => uuidPattern.test(path.basename(name, '.json')) && name.endsWith('.json'))
    .map((name) => readRecord(path.join(folder, name)))
    .filter((item): item is UpgradeRecord => Boolean(item && item.pluginId === pluginId))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5)
    .map(({ backupId, previousVersion, targetVersion, outcome, createdAt }) => ({ backupId, previousVersion, targetVersion, outcome, createdAt }));
}

function trimHistory(root: string, record: UpgradeRecord): void {
  const folder = recordFolder(root, record.pluginId);
  const keep = new Set(readPluginUpgradeHistory(root, record.pluginId).map((item) => item.backupId));
  for (const file of fs.readdirSync(folder)) {
    const id = path.basename(file, '.json');
    if (file.endsWith('.json') && uuidPattern.test(id) && !keep.has(id)) fs.rmSync(path.join(folder, file), { force: true });
  }
}

export function startUpgradeDirectory(params: {
  userPluginsDir: string; appDataRoot: string; oldDir: string; previousEnabled: boolean;
  previousVersion: string; previousSchemaVersion: number; previousSettingsCount: number; incoming: StagedUserPlugin;
}): {
  id: string; installDir: string; swap(): void; restore(): void; finish(outcome: UpgradeOutcome): Promise<void>;
} {
  const { appDataRoot, previousEnabled, previousVersion, previousSchemaVersion, previousSettingsCount, incoming } = params;
  const root = fs.realpathSync(params.userPluginsDir);
  const folder = path.basename(params.oldDir);
  const installDir = childDirectory(root, folder);
  if (fs.realpathSync(params.oldDir) !== installDir || !fs.lstatSync(installDir).isDirectory()) {
    throw new Error('插件安装目录已变动，已停止升级');
  }
  const current = validatePluginDir(installDir);
  if (current.id !== incoming.manifest.id || current.version !== previousVersion) throw new Error('插件安装版本已变动，已停止升级');
  const id = crypto.randomUUID();
  const backup = path.join(root, '.upgrade-bak-' + id);
  const journal = path.join(root, journalPrefix + id + '.json');
  const record: UpgradeRecord = {
    backupId: id, pluginId: incoming.manifest.id, folder, previousEnabled, previousVersion,
    previousSchemaVersion, previousSettingsCount, targetVersion: incoming.manifest.version, outcome: 'pending',
    createdAt: Date.now(),
  };
  writeHistory(appDataRoot, record);
  atomicJson(journal, record);
  let oldMoved = false;
  let newMoved = false;
  return {
    id, installDir,
    swap() {
      fs.renameSync(installDir, backup);
      oldMoved = true;
      fs.renameSync(incoming.stagedDir, installDir);
      newMoved = true;
    },
    restore() {
      if (newMoved) {
        fs.renameSync(installDir, incoming.stagedDir);
        newMoved = false;
      }
      if (oldMoved) {
        fs.renameSync(backup, installDir);
        oldMoved = false;
      }
    },
    finish: (outcome) => finishPendingRecord(root, appDataRoot, record, outcome),
  };
}

export interface PendingDisabledUpgrade {
  previousVersion: string;
  restore(): { manifest: ReturnType<typeof validatePluginDir>; sourcePath: string };
  finish(outcome: Exclude<UpgradeOutcome, 'pending'>): Promise<void>;
}

function assertRecordVersion(p: string, id: string, version: string): ReturnType<typeof validatePluginDir> {
  if (!fs.lstatSync(p).isDirectory()) throw new Error('恢复位置不是普通目录');
  const manifest = validatePluginDir(p);
  if (manifest.id !== id || manifest.version !== version) throw new Error('恢复目录版本不符');
  return manifest;
}

function restorePreviousDirectory(root: string, record: UpgradeRecord) {
  const live = childDirectory(root, record.folder);
  const backup = path.join(root, '.upgrade-bak-' + record.backupId);
  const discarded = path.join(root, '.upgrade-discard-' + record.backupId);
  const manifest = assertRecordVersion(backup, record.pluginId, record.previousVersion);
  if (fs.existsSync(live)) {
    assertRecordVersion(live, record.pluginId, record.targetVersion);
    fs.renameSync(live, discarded);
  }
  fs.renameSync(backup, live);
  return { manifest, sourcePath: live };
}

async function finishPendingRecord(root: string, appDataRoot: string, record: UpgradeRecord, outcome: UpgradeOutcome): Promise<void> {
  writeHistory(appDataRoot, { ...record, outcome });
  if (outcome === 'committed' || outcome === 'discarded') {
    await fileIO.rm(path.join(root, '.upgrade-bak-' + record.backupId), { recursive: true, force: true, maxRetries: 3 });
  }
  if (outcome !== 'pending' && outcome !== 'rollback_failed') {
    await fileIO.rm(path.join(root, '.upgrade-discard-' + record.backupId), { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(path.join(root, journalPrefix + record.backupId + '.json'), { force: true });
  }
  trimHistory(appDataRoot, record);
}

export function findPendingDisabledUpgrade(
  userPluginsDir: string, appDataRoot: string, pluginId: string, installedVersion: string,
): PendingDisabledUpgrade | null {
  if (!fs.existsSync(userPluginsDir)) return null;
  const root = fs.realpathSync(userPluginsDir);
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith(journalPrefix) || !name.endsWith('.json')) continue;
    const record = readRecord(path.join(root, name));
    if (!record || name !== journalPrefix + record.backupId + '.json' || record.previousEnabled ||
      record.targetVersion !== installedVersion || record.pluginId !== pluginId) continue;
    return {
      previousVersion: record.previousVersion,
      restore: () => restorePreviousDirectory(root, record),
      finish: (outcome) => finishPendingRecord(root, appDataRoot, record, outcome),
    };
  }
  return null;
}

/** SQLite's committed descriptor version disambiguates a process interruption during a directory swap. */
export async function recoverPendingUpgrades(userPluginsDir: string, appDataRoot: string, storage: StelaxisDatabase): Promise<Set<string>> {
  const blocked = new Set<string>();
  const root = await fileIO.realpath(userPluginsDir).catch(() => undefined);
  if (!root) return blocked;
  for (const name of await fileIO.readdir(root)) {
    if (!name.startsWith(journalPrefix) || !name.endsWith('.json')) continue;
    const file = path.join(root, name);
    const record = readRecord(file);
    if (!record || name !== journalPrefix + record.backupId + '.json') continue;
    const { backupId, pluginId, previousVersion, targetVersion } = record;
    try {
      const live = childDirectory(root, record.folder);
      const backup = path.join(root, '.upgrade-bak-' + backupId);
      const persisted = storage.getPluginState(pluginId);
      const dbVersion = persisted?.version;
      const committed = dbVersion === targetVersion;
      if (dbVersion !== previousVersion && !committed) throw new Error('插件保存版本与升级记录不符');
      const discarded = path.join(root, '.upgrade-discard-' + backupId);
      if (committed && !record.previousEnabled && persisted?.enabled === 0) {
        // A disabled candidate can survive restart without running any module code.
        if (fs.existsSync(backup) && fs.existsSync(live) && !fs.existsSync(discarded)) {
          assertRecordVersion(backup, pluginId, previousVersion);
          assertRecordVersion(live, pluginId, targetVersion);
          continue;
        }
        // A prior process was interrupted while restoring the disabled old package.
        if (fs.existsSync(backup)) restorePreviousDirectory(root, record);
        assertRecordVersion(live, pluginId, previousVersion);
        storage.upsertPluginState({ id: pluginId, enabled: 0, source_type: 'user', source_path: live,
          version: previousVersion, status: 'disabled', last_error: null });
        await finishPendingRecord(root, appDataRoot, record, 'rolled_back');
        continue;
      }
      if (!committed && fs.existsSync(backup)) restorePreviousDirectory(root, record);
      assertRecordVersion(live, pluginId, committed ? targetVersion : previousVersion);
      await finishPendingRecord(root, appDataRoot, record, committed ? 'committed' : 'rolled_back');
    } catch {
      blocked.add(pluginId);
    }
  }
  return blocked;
}
