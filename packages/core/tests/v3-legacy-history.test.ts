import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EventBus, isLegacyRunId, LegacyDatabaseOverlapError, LegacyRunHistory, RunOrchestrator, StelaxisDatabase,
} from '../src/index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const oldSchema = [
  'PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;',
  'CREATE TABLE settings (value TEXT); INSERT INTO settings VALUES (\'private-setting\');',
  'CREATE TABLE runs (id TEXT PRIMARY KEY, plugin_id TEXT, kind TEXT, title TEXT, status TEXT,',
  'provider_id TEXT, engine_id TEXT, session_json TEXT, config_json TEXT, metrics_json TEXT,',
  'started_at INTEGER, updated_at INTEGER, finished_at INTEGER);',
  'CREATE TABLE run_events (id INTEGER PRIMARY KEY, run_id TEXT, seq INTEGER, level TEXT,',
  'message TEXT, step INTEGER, loss REAL, created_at INTEGER);',
  'PRAGMA wal_checkpoint(TRUNCATE);',
].join(' ');

function addRecord(db: InstanceType<typeof DatabaseSync>, id: string, status: string, time: number): void {
  db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, 'old.trainer', 'train', '旧任务 ' + id, status, 'old.cloud', 'old.engine-headless-lora',
    '{"name":"private-session","accountEmail":"private-email"}', '{"token":"private-key"}',
    JSON.stringify({ authUrl: 'private-url', authAccountEmail: 'private-email', message: 'private-message',
      step: 27, totalSteps: 80, loss: 0.12, localOutputPath: 'D:\\项目\\结果', driveOutputPath: '/run/目录' }),
    time, time + 10, status === 'completed' ? time + 10 : null,
  );
  const log = db.prepare('INSERT INTO run_events VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)');
  log.run(id, 1, 'info', '训练开始 ' + '甲'.repeat(500) + ' 最后一行', null, null, time);
  log.run(id, 2, 'warn', 'token=private-token https://user:private-proxy@host/path?api_key=private-api', null, null, time + 3);
  log.run(id, 3, 'metric', 'loss 0.12', 27, 0.12, time + 9);
}

function fingerprint(folder: string): Record<string, unknown> {
  return Object.fromEntries(fs.readdirSync(folder).sort().map((name) => {
    const file = path.join(folder, name);
    const { mtimeNs, ctimeNs, ino, size, mode } = fs.statSync(file, { bigint: true });
    return [name, { mtimeNs, ctimeNs, ino, size, mode, hash: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }];
  }));
}

let root: string, oldFolder: string, oldFile: string, liveFile: string;
let former: InstanceType<typeof DatabaseSync>;
const live: StelaxisDatabase[] = [];
function fresh(): StelaxisDatabase {
  const db = new StelaxisDatabase(liveFile, { legacyDbPath: oldFile });
  live.push(db);
  return db;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-legacy-test-'));
  oldFolder = path.join(root, '旧 版');
  fs.mkdirSync(oldFolder);
  oldFile = path.join(oldFolder, 'old.db');
  liveFile = path.join(root, 'live.db');
  former = new DatabaseSync(oldFile);
  former.exec(oldSchema);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (former.isOpen) former.close();
  for (const db of live.splice(0)) if (db.db.isOpen) db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('old database import and isolated history', () => {
  it('imports committed WAL data once, never attaches historical rows, and keeps a colliding current ID intact', async () => {
    addRecord(former, 'same', 'running', 1234);
    addRecord(former, 'second', 'completed', 3456);
    expect(fs.statSync(oldFile + '-wal').size).toBeGreaterThan(32);
    const original = fingerprint(oldFolder);
    const db = fresh();
    const runs = new RunOrchestrator(db, new EventBus());
    runs.createRun({ id: 'same', pluginId: 'ext.test', kind: 'train', title: '当前', status: 'completed',
      providerId: 'mock', session: null, autoStop: false, config: {}, metrics: {} });
    runs.appendLog('same', 'info', '当前日志');
    const history = new LegacyRunHistory(db);
    expect(history.importOnce(oldFile)).toEqual({ status: 'imported', runs: 2, events: 6 });
    expect(history.listRuns().map(({ title }) => title)).toEqual(['旧任务 second', '旧任务 same']);
    expect(history.listRuns({ kind: 'comfyui' })).toEqual([]);
    const record = history.listRuns({ limit: 1, offset: 1, kind: 'train' })[0]!;
    expect(record).toMatchObject({ title: '旧任务 same', status: 'stopped', legacyStatus: 'running', legacyReadOnly: true,
      config: {}, session: null, remoteRunDir: null, autoStop: false,
      metrics: { step: 27, totalSteps: 80, loss: 0.12, localOutputPath: 'D:\\项目\\结果', driveOutputPath: '/run/目录' } });
    expect(history.getRun(record.id)).toEqual(record);
    expect(isLegacyRunId(record.id)).toBe(true);
    expect(history.getRun('same')).toBeNull();
    expect(history.getRun('legacy:01')).toBeNull();
    expect(history.listLogs('same')).toEqual([]);
    expect(history.listLogs(record.id, { tail: true, limit: 2 }).map((log) => log.seq)).toEqual([2, 3]);
    expect(history.listLogs(record.id, { sinceSeq: 2 })).toMatchObject([{ runId: record.id, step: 27, loss: 0.12 }]);
    expect(history.listLogs(record.id)[0]?.message).toBe('训练开始 ' + '甲'.repeat(500) + ' 最后一行');
    expect(history.listLogs(record.id)[1]?.message).toContain('__REDACTED__');
    const records = db.db.prepare('SELECT * FROM legacy_history_runs').all();
    const logs = db.db.prepare('SELECT * FROM legacy_history_events').all();
    expect(JSON.stringify({ records, logs })).not.toContain('private-');
    expect(db.db.prepare('SELECT * FROM settings').all()).toEqual([]);
    expect(runs.getRun(record.id)).toBeNull();
    expect(runs.getRun('same')?.title).toBe('当前');
    expect(runs.listLogs('same').map((log) => log.message)).toEqual(['当前日志']);
    expect(runs.listRuns()).toHaveLength(1);
    expect(runs.countActiveRuns()).toBe(0);
    expect(runs.listActiveRunsForPlugin('old.trainer')).toEqual([]);
    const reattach = vi.fn(async () => {});
    runs.registerReattachHandler('old.trainer', reattach);
    expect(await runs.reconcileActiveRuns()).toEqual({ reattached: 0, orphaned: 0, deferred: 0 });
    expect(reattach).not.toHaveBeenCalled();
    expect(fingerprint(oldFolder)).toEqual(original);
    db.close();
    addRecord(former, 'later', 'failed', 5000);
    const reopened = new LegacyRunHistory(fresh());
    expect(reopened.importOnce(oldFile)).toEqual({ status: 'already_imported', runs: 2, events: 6 });
    expect(reopened.getRun(record.id)).toEqual(record);
    expect(reopened.listRuns()).toHaveLength(2);
  });

  it('reads an unclean shutdown with WAL and no SHM, leaves the source alone, and discards uncommitted changes', () => {
    addRecord(former, 'saved', 'completed', 100);
    former.exec('BEGIN IMMEDIATE');
    addRecord(former, 'pending', 'running', 200);
    const snapshot = path.join(oldFolder, 'abandoned.db');
    for (const suffix of ['', '-wal']) fs.copyFileSync(oldFile + suffix, snapshot + suffix);
    former.exec('ROLLBACK');
    former.close();
    const previous = fingerprint(oldFolder);
    const history = new LegacyRunHistory(fresh());
    expect(history.importOnce(snapshot)).toEqual({ status: 'imported', runs: 1, events: 3 });
    expect(history.listRuns()[0]?.title).toBe('旧任务 saved');
    expect(fingerprint(oldFolder)).toEqual(previous);
  });

  it('never opens aliases of the source for a writable live connection, including sidecar hard links', () => {
    addRecord(former, 'same', 'running', 1);
    former.close();
    fs.linkSync(oldFile, liveFile);
    const source = fingerprint(oldFolder);
    expect(() => new StelaxisDatabase(oldFile, { legacyDbPath: oldFile })).toThrow(LegacyDatabaseOverlapError);
    expect(() => fresh()).toThrow(LegacyDatabaseOverlapError);
    expect(() => new StelaxisDatabase(oldFile + '-wal', { legacyDbPath: oldFile })).toThrow(LegacyDatabaseOverlapError);
    expect(fingerprint(oldFolder)).toEqual(source);
  });

  it('retries missing, incomplete or inconsistent inputs without recording an import or leaving partial rows', () => {
    const db = fresh();
    const history = new LegacyRunHistory(db);
    expect(history.importOnce().status).toBe('missing');
    expect(history.importOnce(liveFile).status).toBe('same_file');
    expect(history.importOnce(path.join(oldFolder, 'missing.db')).status).toBe('missing');
    addRecord(former, 'good', 'completed', 1);
    former.prepare("INSERT INTO run_events VALUES (NULL, 'absent', 4, 'info', 'orphan', NULL, NULL, 2)").run();
    expect(history.importOnce(oldFile).status).toBe('unavailable');
    expect(history.listRuns()).toEqual([]);
    expect(db.db.prepare('SELECT * FROM legacy_history_events').all()).toEqual([]);
    former.exec("DELETE FROM run_events WHERE run_id = 'absent'");
    const truncated = path.join(oldFolder, 'damaged.db');
    fs.copyFileSync(oldFile, truncated);
    fs.writeFileSync(truncated + '-wal', Buffer.alloc(31));
    expect(history.importOnce(truncated).status).toBe('unavailable');
    expect(history.listRuns()).toEqual([]);
    expect(history.importOnce(oldFile)).toEqual({ status: 'imported', runs: 1, events: 3 });
  });

  it('rejects a moving WAL instead of freezing a partial snapshot', () => {
    addRecord(former, 'first', 'running', 1);
    const history = new LegacyRunHistory(fresh());
    const copy = fs.copyFileSync;
    vi.spyOn(fs, 'copyFileSync').mockImplementationOnce((src, dest, mode) => {
      copy(src, dest, mode);
      addRecord(former, 'during-copy', 'running', 2);
    });
    expect(history.importOnce(oldFile).status).toBe('unavailable');
    expect(history.listRuns()).toEqual([]);
    expect(history.importOnce(oldFile)).toEqual({ status: 'imported', runs: 2, events: 6 });
  });
});
