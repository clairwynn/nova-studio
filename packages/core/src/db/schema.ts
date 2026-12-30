export const CONNECTION_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
`;

export const SCHEMA_SQL = `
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
CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_kind_plugin_started ON runs(kind, plugin_id, started_at DESC);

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

-- Historical rows are never visible to the live runs table, queues, or capability recovery.
CREATE TABLE IF NOT EXISTS legacy_history_import (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  runs INTEGER NOT NULL,
  events INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS legacy_history_import_status (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  state TEXT NOT NULL,
  source_stamp TEXT,
  orphan_events INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS legacy_history_runs (
  id INTEGER PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  original_status TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  engine_id TEXT,
  metrics_json TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_legacy_history_started ON legacy_history_runs(started_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS legacy_history_events (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES legacy_history_runs(id),
  seq INTEGER NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  step INTEGER,
  loss REAL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_legacy_history_seq ON legacy_history_events(run_id, seq, id);
`;
