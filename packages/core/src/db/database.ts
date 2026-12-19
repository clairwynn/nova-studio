import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';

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

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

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

CREATE TABLE IF NOT EXISTS datasets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  local_path TEXT NOT NULL,
  import_mode TEXT NOT NULL,
  source_path TEXT,
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS recipes (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  name TEXT NOT NULL,
  model_arch TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recipes_engine ON recipes(engine_id);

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
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  // --- Settings ---
  getSetting<T = unknown>(scope: string, key: string, fallback?: T): T {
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

  getScopeSettings(scope: string, maskSecrets = false): Record<string, unknown> {
    const rows = this.db
      .prepare('SELECT key, value_json, is_secret FROM settings WHERE scope = ? ORDER BY key')
      .all(scope) as unknown as { key: string; value_json: string; is_secret: number }[];
    const result: Record<string, unknown> = {};
    for (const r of rows) {
      if (maskSecrets && r.is_secret === 1) {
        const parsed = this.safeParse(r.value_json);
        result[r.key] = parsed ? '__REDACTED__' : '';
      } else {
        result[r.key] = this.safeParse(r.value_json);
      }
    }
    return result;
  }

  setSetting(scope: string, key: string, value: unknown, isSecret = false): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO settings (scope, key, value_json, is_secret, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET
           value_json = excluded.value_json,
           is_secret = excluded.is_secret,
           updated_at = excluded.updated_at`,
      )
      .run(scope, key, JSON.stringify(value), isSecret ? 1 : 0, now);
  }

  // --- Plugins ---
  getPluginState(id: string): PluginStateRow | null {
    const row = this.db.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginStateRow | undefined;
    return row ?? null;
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

  deletePluginState(id: string): void {
    this.db.prepare('DELETE FROM plugins WHERE id = ?').run(id);
  }

  private safeParse(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
}
