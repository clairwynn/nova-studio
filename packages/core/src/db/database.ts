import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import {
  SETTINGS_SCHEMA_VERSION_KEY,
  applyScopeSettingsPatch as applyScopeSettingsPatchTx,
  commitMigratedSettings as commitScopeMigratedSettings,
  getScopeSchemaVersion as readScopeSchemaVersion,
  getScopeSecretKeys as readScopeSecretKeys,
  getScopeSettingsSnapshot,
  readScopeSettingsBaseline,
  replaceScopeSettingsBaseline,
  writeScopeSetting,
  type CommitMigratedSettingsParams,
  type CommitMigratedSettingsResult,
  type ScopeSettingsBaseline,
} from './settingsStore.js';

import type { RunCapabilityReference } from '../registry/runCapabilityOwnership.js';

const _require = createRequire(import.meta.url);
const { DatabaseSync } = _require('node:sqlite') as typeof import('node:sqlite');

export interface SettingRow {
  scope: string;
  key: string;
  value_json: string;
  is_secret: number;
  updated_at: number;
}

export interface PluginStateRow {
  id: string;
  enabled: number;
  source_type: string;
  source_path: string;
  version: string;
  status: string;
  last_error: string | null;
  updated_at: number;
}

export interface RunRow {
  id: string;
  plugin_id: string;
  kind: string;
  title: string;
  status: string;
  provider_id: string;
  engine_id: string | null;
  session_json: string | null;
  remote_run_dir: string | null;
  log_offset: number;
  config_json: string;
  metrics_json: string;
  auto_stop: number;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
}

export interface RunEventRow {
  id: number;
  run_id: string;
  seq: number;
  level: string;
  message: string;
  step: number | null;
  loss: number | null;
  created_at: number;
}

function writeTransaction(db: NodeDatabaseSync, write: () => void): void {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT nova_atomic_write' : 'BEGIN IMMEDIATE');
  try {
    write();
    db.exec(nested ? 'RELEASE SAVEPOINT nova_atomic_write' : 'COMMIT');
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec(nested ? 'ROLLBACK TO SAVEPOINT nova_atomic_write; RELEASE SAVEPOINT nova_atomic_write;' : 'ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'SQLite write and rollback both failed');
      }
    }
    throw error;
  }
}

const CONNECTION_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  is_secret INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  source_type TEXT NOT NULL DEFAULT 'builtin',
  source_path TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '0.0.0',
  status TEXT NOT NULL DEFAULT 'disabled',
  last_error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_run_capabilities (
  plugin_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  PRIMARY KEY (plugin_id, kind, capability_id),
  CONSTRAINT plugin_run_capabilities_owner FOREIGN KEY (plugin_id) REFERENCES plugins(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  engine_id TEXT,
  session_json TEXT,
  remote_run_dir TEXT,
  log_offset INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  auto_stop INTEGER NOT NULL DEFAULT 1,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE INDEX IF NOT EXISTS idx_runs_plugin ON runs(plugin_id);

CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  step INTEGER,
  loss REAL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_run_events_run_seq ON run_events(run_id, seq);
`;

export class NovaDatabase {
  readonly db: NodeDatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(CONNECTION_SQL);
      writeTransaction(this.db, () => this.db.exec(SCHEMA_SQL));
    } catch (error) {
      try {
        this.db.close();
      } catch (closeError) {
        throw new AggregateError([error, closeError], 'SQLite initialization and connection close both failed');
      }
      throw error;
    }
  }

  close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore on read-only or :memory: databases
    }
    this.db.close();
  }

  // --- Settings ---
  getSetting<T = unknown>(scope: string, key: string, fallback?: T): T {
    if (key === SETTINGS_SCHEMA_VERSION_KEY) {
      return fallback as T;
    }
    const row = this.db
      .prepare('SELECT value_json FROM settings WHERE scope = ? AND key = ?')
      .get(scope, key) as { value_json: string } | undefined;
    if (!row) return fallback as T;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback as T;
    }
  }

  getScopeSettings(
    scope: string,
    maskSecrets = false,
    extraSecretKeys?: ReadonlySet<string>,
  ): Record<string, unknown> {
    return getScopeSettingsSnapshot(this.db, scope, {
      maskSecrets,
      includeInternal: false,
      extraSecretKeys,
    });
  }

  getScopeSettingsBaseline(scope: string): ScopeSettingsBaseline {
    return readScopeSettingsBaseline(this.db, scope);
  }

  seedUpgradeSettings(scope: string, baseline: ScopeSettingsBaseline): void {
    if (this.dbPath !== ':memory:') throw new Error('升级配置预演仅支持内存数据库');
    replaceScopeSettingsBaseline(this.db, scope, baseline);
  }

  commitPluginUpgrade(
    row: Omit<PluginStateRow, 'updated_at'>, expected: ScopeSettingsBaseline, next: ScopeSettingsBaseline,
    references: readonly RunCapabilityReference[],
  ): boolean {
    return replaceScopeSettingsBaseline(this.db, row.id, next, expected, () => {
      this.upsertPluginState(row);
      this.rememberPluginRunCapabilities(row.id, references);
    });
  }

  getScopeSecretKeys(scope: string): Set<string> {
    return readScopeSecretKeys(this.db, scope);
  }

  applyScopeSettingsPatch(
    scope: string,
    body: Record<string, unknown>,
    declaredSecretKeys?: ReadonlySet<string>,
  ): void {
    applyScopeSettingsPatchTx(this.db, scope, body, declaredSecretKeys);
  }

  getScopeSchemaVersion(scope: string): number {
    return readScopeSchemaVersion(this.db, scope);
  }

  commitMigratedSettings(
    scope: string,
    params: CommitMigratedSettingsParams,
  ): CommitMigratedSettingsResult {
    return commitScopeMigratedSettings(this.db, scope, params);
  }

  setSetting(scope: string, key: string, value: unknown, isSecret = false): void {
    writeScopeSetting(this.db, scope, key, value, isSecret);
  }

  deleteSetting(scope: string, key: string): void {
    if (key === SETTINGS_SCHEMA_VERSION_KEY) {
      throw new Error(`禁止直接删除内部保留设置键：${SETTINGS_SCHEMA_VERSION_KEY}`);
    }
    this.db.prepare('DELETE FROM settings WHERE scope = ? AND key = ?').run(scope, key);
  }

  deleteScopeSettings(scope: string): void {
    this.db.prepare('DELETE FROM settings WHERE scope = ?').run(scope);
  }

  // --- Plugins ---
  getPluginState(id: string): PluginStateRow | null {
    const row = this.db.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginStateRow | undefined;
    return row ?? null;
  }

  savePluginState(row: Omit<PluginStateRow, 'updated_at'>, references: readonly RunCapabilityReference[]): void {
    if (references.length === 0) {
      this.upsertPluginState(row);
      return;
    }
    writeTransaction(this.db, () => {
      this.upsertPluginState(row);
      this.rememberPluginRunCapabilities(row.id, references);
    });
  }

  upsertPluginState(row: Omit<PluginStateRow, 'updated_at'>): void {
    this.db
      .prepare(
        `INSERT INTO plugins (id, enabled, source_type, source_path, version, status, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           source_type = excluded.source_type,
           source_path = excluded.source_path,
           version = excluded.version,
           status = excluded.status,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(row.id, row.enabled, row.source_type, row.source_path, row.version, row.status, row.last_error, Date.now());
  }

  getPluginRunCapabilities(pluginId: string): RunCapabilityReference[] {
    return this.db.prepare('SELECT kind, capability_id AS id FROM plugin_run_capabilities WHERE plugin_id = ?')
      .all(pluginId) as unknown as RunCapabilityReference[];
  }

  rememberPluginRunCapabilities(pluginId: string, references: readonly RunCapabilityReference[]): void {
    if (!references.length) return;
    const insert = this.db.prepare('INSERT OR IGNORE INTO plugin_run_capabilities (plugin_id, kind, capability_id) VALUES (?, ?, ?)');
    for (const { kind, id } of references) insert.run(pluginId, kind, id);
  }

  deletePluginState(id: string): void {
    this.db.prepare('DELETE FROM plugins WHERE id = ?').run(id);
  }
}
