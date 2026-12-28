import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { protect, reveal } from './settingCipher.js';

import {
  assertValidScope, assertWritableSettingKey, isPlainObject, parseSchemaVersionJson,
  REDACTED_SECRET_PLACEHOLDER, safeParseSettingJson, serializeSettingValue, SETTINGS_SCHEMA_VERSION_KEY,
} from './settingsGuard.js';
export { SETTINGS_SCHEMA_VERSION_KEY, REDACTED_SECRET_PLACEHOLDER } from './settingsGuard.js';

export interface ScopeSettingsSnapshotOptions { maskSecrets?: boolean; includeInternal?: boolean; extraSecretKeys?: ReadonlySet<string>; }
export interface ScopeSettingFingerprintEntry { key: string; valueJson: string; isSecret: number; }
export interface ScopeSettingsBaseline { version: number; entries: ScopeSettingFingerprintEntry[]; }
export type SettingsMigrationConflictReason = 'version_changed' | 'settings_changed';

export interface CommitMigratedSettingsParams {
  targetVersion: number; nextValues?: Record<string, unknown>;
  secretKeys?: ReadonlySet<string>; expectedBaseline?: ScopeSettingsBaseline;
}

export interface CommitMigratedSettingsResult {
  applied: boolean; conflict: boolean; conflictReason?: SettingsMigrationConflictReason;
  previousVersion: number; currentVersion: number;
}

interface RawSettingRow { key: string; value_json: string; is_secret: number; }
interface SettingWriteStatements {
  db: NodeDatabaseSync;
  selectSecret: ReturnType<NodeDatabaseSync['prepare']>;
  upsert: ReturnType<NodeDatabaseSync['prepare']>;
  del: ReturnType<NodeDatabaseSync['prepare']>;
}

const SELECT_SCOPE_ROWS_SQL = 'SELECT key, value_json, is_secret FROM settings WHERE scope = ? ORDER BY key';
const SELECT_SETTING_SECRET_SQL = 'SELECT is_secret, value_json FROM settings WHERE scope = ? AND key = ?';
const DELETE_SETTING_SQL = 'DELETE FROM settings WHERE scope = ? AND key = ?';
const UPSERT_SETTING_SQL = `INSERT INTO settings (scope, key, value_json, is_secret, updated_at)
 VALUES (?, ?, ?, ?, ?)
 ON CONFLICT(scope, key) DO UPDATE SET
   value_json = excluded.value_json,
   is_secret = MAX(settings.is_secret, excluded.is_secret),
   updated_at = excluded.updated_at`;

function readScopeRows(db: NodeDatabaseSync, scope: string): RawSettingRow[] {
  const rows=db.prepare(SELECT_SCOPE_ROWS_SQL).all(scope) as unknown as RawSettingRow[];
  for(const row of rows)row.value_json=reveal(db,scope,row.key,row.value_json);
  return rows;
}

function areBaselineEntriesEqual(
  actual: readonly ScopeSettingFingerprintEntry[], expected: readonly ScopeSettingFingerprintEntry[],
): boolean {
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < actual.length; i++) {
    const left = actual[i];
    const right = expected[i];
    if (!left || !right || left.key !== right.key || left.valueJson !== right.valueJson || left.isSecret !== right.isSecret) {
      return false;
    }
  }
  return true;
}

function runImmediateTransaction<T>(db: NodeDatabaseSync, fn: () => { commit: boolean; value: T }): T {
  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    const outcome = fn();
    db.exec(outcome.commit ? 'COMMIT' : 'ROLLBACK');
    inTransaction = false;
    return outcome.value;
  } catch (err) {
    if (inTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back */ }
    }
    throw err;
  }
}

function prepareSettingWriteStatements(db: NodeDatabaseSync): SettingWriteStatements {
  return {
    selectSecret: db.prepare(SELECT_SETTING_SECRET_SQL),
    upsert: db.prepare(UPSERT_SETTING_SQL),
    del: db.prepare(DELETE_SETTING_SQL),
    db,
  };
}

function upsertSettingRowInTx(
  stmts: SettingWriteStatements, scope: string, key: string, value: unknown, isSecret: boolean, now: number,
): boolean {
  assertWritableSettingKey(key);
  if (value === undefined) { stmts.del.run(scope, key); return true; }
  const existing = stmts.selectSecret.get(scope, key) as { is_secret: number; value_json: string } | undefined;
  const effectiveSecret = isSecret || existing?.is_secret === 1 ? 1 : 0;
  if (value === REDACTED_SECRET_PLACEHOLDER && effectiveSecret === 1) {
    if (existing && existing.is_secret === 0 && isSecret) {
      stmts.upsert.run(scope,key,protect(stmts.db,scope,key,existing.value_json,1),1,now);
      return true;
    }
    return false;
  }
  stmts.upsert.run(scope, key, protect(stmts.db,scope,key,serializeSettingValue(key,value),effectiveSecret), effectiveSecret, now);
  return true;
}

export function getScopeSchemaVersion(db: NodeDatabaseSync, scope: string): number {
  const row = db.prepare('SELECT value_json FROM settings WHERE scope = ? AND key = ?')
    .get(scope, SETTINGS_SCHEMA_VERSION_KEY) as { value_json: string } | undefined;
  return row ? parseSchemaVersionJson(row.value_json) : 0;
}

export function readScopeSettingsBaseline(db: NodeDatabaseSync, scope: string): ScopeSettingsBaseline {
  let version = 0;
  const entries: ScopeSettingFingerprintEntry[] = [];
  for (const row of readScopeRows(db, scope)) {
    if (row.key === SETTINGS_SCHEMA_VERSION_KEY) version = parseSchemaVersionJson(row.value_json);
    else entries.push({ key: row.key, valueJson: row.value_json, isSecret: row.is_secret });
  }
  return { version, entries };
}

export function replaceScopeSettingsBaseline(
  db: NodeDatabaseSync, scope: string, next: ScopeSettingsBaseline,
  expected?: ScopeSettingsBaseline, persist?: () => void,
): boolean {
  assertValidScope(scope);
  return runImmediateTransaction(db, () => {
    if (expected) {
      const current = readScopeSettingsBaseline(db, scope);
      if (current.version !== expected.version || !areBaselineEntriesEqual(current.entries, expected.entries)) {
        return { commit: false, value: false };
      }
      // Disabled upgrades and unchanged activations need no settings rewrite.
      if (current.version === next.version && areBaselineEntriesEqual(current.entries, next.entries)) {
        persist?.();
        return { commit: true, value: true };
      }
    }
    db.prepare('DELETE FROM settings WHERE scope = ?').run(scope);
    const insert = db.prepare(UPSERT_SETTING_SQL);
    const now = Date.now();
    for (const entry of next.entries) {
      assertWritableSettingKey(entry.key);
      insert.run(scope, entry.key, protect(db,scope,entry.key,entry.valueJson,entry.isSecret), entry.isSecret, now);
    }
    if (next.version > 0) insert.run(scope, SETTINGS_SCHEMA_VERSION_KEY, JSON.stringify(next.version), 0, now);
    persist?.();
    return { commit: true, value: true };
  });
}

export function getScopeSecretKeys(db: NodeDatabaseSync, scope: string): Set<string> {
  const rows = db.prepare('SELECT key FROM settings WHERE scope = ? AND is_secret = 1 AND key != ?')
    .all(scope, SETTINGS_SCHEMA_VERSION_KEY) as unknown as { key: string }[];
  return new Set(rows.map((row) => row.key));
}

export function getScopeSettingsSnapshot(
  db: NodeDatabaseSync, scope: string, opts?: ScopeSettingsSnapshotOptions,
): Record<string, unknown> {
  const maskSecrets = Boolean(opts?.maskSecrets);
  const includeInternal = Boolean(opts?.includeInternal);
  const extraSecretKeys = opts?.extraSecretKeys;
  const result: Record<string, unknown> = {};
  for (const r of readScopeRows(db, scope)) {
    if (!includeInternal && r.key === SETTINGS_SCHEMA_VERSION_KEY) continue;
    const isSecretField =
      r.key !== SETTINGS_SCHEMA_VERSION_KEY && (r.is_secret === 1 || Boolean(extraSecretKeys?.has(r.key)));
    const parsed = safeParseSettingJson(r.value_json);
    result[r.key] = maskSecrets && isSecretField
      ? (parsed !== '' && parsed !== null && parsed !== undefined ? REDACTED_SECRET_PLACEHOLDER : '')
      : parsed;
  }
  return result;
}

export function writeScopeSetting(
  db: NodeDatabaseSync, scope: string, key: string, value: unknown, isSecret = false,
): boolean {
  assertValidScope(scope);
  assertWritableSettingKey(key);
  return runImmediateTransaction(db, () => {
    if (value === undefined) {
      db.prepare(DELETE_SETTING_SQL).run(scope, key);
      return { commit: true, value: true };
    }
    const changed = upsertSettingRowInTx(
      prepareSettingWriteStatements(db), scope, key, value, Boolean(isSecret), Date.now(),
    );
    return { commit: changed, value: changed };
  });
}

export function applyScopeSettingsPatch(
  db: NodeDatabaseSync, scope: string, body: Record<string, unknown>, declaredSecretKeys?: ReadonlySet<string>,
): void {
  assertValidScope(scope);
  if (!isPlainObject(body)) throw new Error('设置载荷必须是非空非数组普通对象');
  if (Object.prototype.hasOwnProperty.call(body, SETTINGS_SCHEMA_VERSION_KEY)) {
    throw new Error(`禁止直接修改内部保留设置键：${SETTINGS_SCHEMA_VERSION_KEY}`);
  }
  runImmediateTransaction(db, () => {
    const now = Date.now();
    const stmts = prepareSettingWriteStatements(db);
    for (const [key, value] of Object.entries(body)) {
      const normalized = value === null ? undefined : value;
      const isDeclaredSecret = Boolean(declaredSecretKeys?.has(key)) && key !== SETTINGS_SCHEMA_VERSION_KEY;
      upsertSettingRowInTx(stmts, scope, key, normalized, isDeclaredSecret, now);
    }
    return { commit: true, value: undefined };
  });
}

export function commitMigratedSettings(
  db: NodeDatabaseSync, scope: string, params: CommitMigratedSettingsParams,
): CommitMigratedSettingsResult {
  assertValidScope(scope);
  if (!Number.isSafeInteger(params.targetVersion) || params.targetVersion <= 0) {
    throw new Error('非法的设置迁移目标版本');
  }
  const abort = (
    storedVersion: number,
    conflictReason?: SettingsMigrationConflictReason,
  ): { commit: false; value: CommitMigratedSettingsResult } => ({
    commit: false,
    value: conflictReason
      ? { applied: false, conflict: true, conflictReason, previousVersion: storedVersion, currentVersion: storedVersion }
      : { applied: false, conflict: false, previousVersion: storedVersion, currentVersion: storedVersion },
  });
  return runImmediateTransaction(db, () => {
    const { version: storedVersion, entries: currentEntries } = readScopeSettingsBaseline(db, scope);
    if (params.expectedBaseline) {
      if (storedVersion !== params.expectedBaseline.version) return abort(storedVersion, 'version_changed');
      if (!areBaselineEntriesEqual(currentEntries, params.expectedBaseline.entries)) {
        return abort(storedVersion, 'settings_changed');
      }
    }
    if (storedVersion >= params.targetVersion) return abort(storedVersion);
    const now = Date.now();
    const upsertStmt = db.prepare(UPSERT_SETTING_SQL);
    if (params.nextValues !== undefined) {
      if (!isPlainObject(params.nextValues)) throw new Error('迁移后的设置对象必须是非空非数组普通对象');
      const existingByKey = new Map(currentEntries.map((entry) => [entry.key, entry]));
      const preparedRows: { key: string; valueJson: string; isSecret: number }[] = [];
      for (const [key, value] of Object.entries(params.nextValues)) {
        if (key === SETTINGS_SCHEMA_VERSION_KEY || value === undefined) continue;
        if (!key) throw new Error('迁移后的设置项键名不能为空');
        const existing = existingByKey.get(key);
        const isSecret = params.secretKeys?.has(key) || existing?.isSecret === 1 ? 1 : 0;
        if (value === REDACTED_SECRET_PLACEHOLDER && isSecret === 1) {
          if (existing) preparedRows.push({ key, valueJson: existing.valueJson, isSecret: 1 });
          continue;
        }
        preparedRows.push({ key, valueJson: serializeSettingValue(key, value), isSecret });
      }
      if (currentEntries.length > 0 && preparedRows.length === 0) {
        throw new Error('设置迁移结果不能为空对象，已拒绝清空存量设置');
      }
      db.prepare('DELETE FROM settings WHERE scope = ? AND key != ?').run(scope, SETTINGS_SCHEMA_VERSION_KEY);
      for (const row of preparedRows) upsertStmt.run(scope, row.key, protect(db,scope,row.key,row.valueJson,row.isSecret), row.isSecret, now);
    } else if (params.secretKeys && params.secretKeys.size > 0) {
      for(const row of currentEntries){
        if(row.isSecret===0&&params.secretKeys.has(row.key))
          upsertStmt.run(scope,row.key,protect(db,scope,row.key,row.valueJson,1),1,now);
      }
    }
    upsertStmt.run(scope, SETTINGS_SCHEMA_VERSION_KEY, JSON.stringify(params.targetVersion), 0, now);
    return {
      commit: true,
      value: { applied: true, conflict: false, previousVersion: storedVersion, currentVersion: params.targetVersion },
    };
  });
}
