import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { RunEventRecord } from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase } from './database.js';
import { copyHistoryRows, readHistoryLog, readHistoryRow, type LegacyRunRecord } from './legacyRows.js';
import { assertSeparateDatabase, LegacyDatabaseOverlapError, LegacySchemaError, withLegacySnapshot, withLegacySnapshotAsync } from './legacySnapshot.js';
import { writeTransaction } from './transaction.js';
import { legacyRowId } from '../runs/legacyIdentity.js';

export interface LegacyImportResult {
  status: 'pending' | 'imported' | 'already_imported' | 'missing' | 'unavailable' | 'same_file';
  runs: number;
  events: number;
  orphanEvents?: number;
}

function empty(status: LegacyImportResult['status']): LegacyImportResult {
  return { status, runs: 0, events: 0 };
}

function bounded(value: number | undefined, fallback: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

/** A separate read model. It deliberately does not implement RunOrchestratorPort. */
export class LegacyRunHistory {
  constructor(private readonly storage: Pick<StelaxisDatabase, 'db' | 'dbPath'>) {}

  private previousImport(): LegacyImportResult | null {
    const found = this.storage.db.prepare(
      'SELECT l.runs, l.events, s.orphan_events FROM legacy_history_import l LEFT JOIN legacy_history_import_status s ON l.id = s.id WHERE l.id = 1',
    ).get();
    if (!found) return null;
    const orphanEvents = Number(found.orphan_events ?? 0);
    return { status: 'already_imported', runs: Number(found.runs), events: Number(found.events), ...(orphanEvents ? { orphanEvents } : {}) };
  }

  importOnce(legacyDbPath?: string): LegacyImportResult {
    const existing = this.previousImport();
    if (existing) return existing;
    if (!legacyDbPath) return empty('missing');
    let stamp: string | undefined;
    try {
      assertSeparateDatabase(this.storage.dbPath, legacyDbPath);
      stamp = this.sourceStamp(legacyDbPath);
      if (!stamp) return empty('missing');
      if (this.failedVersion(stamp)) return empty('unavailable');
      return withLegacySnapshot(legacyDbPath, snapshot => this.commit(snapshot));
    } catch (error) {
      if (stamp && error instanceof LegacySchemaError) this.recordFailedVersion(stamp);
      return empty(error instanceof LegacyDatabaseOverlapError ? 'same_file' : 'unavailable');
    }
  }

  async importInBackground(legacyDbPath?: string): Promise<LegacyImportResult> {
    const existing = this.previousImport();
    if (existing) return existing;
    if (!legacyDbPath) return empty('missing');
    let stamp: string | undefined;
    try {
      assertSeparateDatabase(this.storage.dbPath, legacyDbPath);
      stamp = this.sourceStamp(legacyDbPath);
      if (!stamp) return empty('missing');
      if (this.failedVersion(stamp)) return empty('unavailable');
      return await withLegacySnapshotAsync(legacyDbPath, snapshot => this.commit(snapshot));
    } catch (error) {
      if (stamp && error instanceof LegacySchemaError) this.recordFailedVersion(stamp);
      return empty(error instanceof LegacyDatabaseOverlapError ? 'same_file' : 'unavailable');
    }
  }

  private sourceStamp(source: string) {
    const db = fs.lstatSync(source, { throwIfNoEntry: false, bigint: true });
    if (!db) return undefined;
    const wal = fs.lstatSync(source + '-wal', { throwIfNoEntry: false, bigint: true });
    const hash = createHash('sha256');
    for (const stat of [db, wal]) {
      hash.update(stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : 'missing');
      hash.update('\0');
    }
    return hash.digest('hex');
  }

  private failedVersion(stamp: string) {
    return this.storage.db.prepare(
      "SELECT 1 FROM legacy_history_import_status WHERE id = 1 AND state = 'failed_version' AND source_stamp = ?",
    ).get(stamp) !== undefined;
  }

  private recordFailedVersion(stamp: string) {
    try {
      this.storage.db.prepare(`
        INSERT INTO legacy_history_import_status (id, state, source_stamp) VALUES (1, 'failed_version', ?)
        ON CONFLICT(id) DO UPDATE SET state = excluded.state, source_stamp = excluded.source_stamp
        WHERE legacy_history_import_status.state != 'done'
      `).run(stamp);
    } catch { /* A transient destination error must not hide the source outcome. */ }
  }

  private commit(snapshot: DatabaseSync): LegacyImportResult {
    let result = empty('unavailable');
    writeTransaction(this.storage.db, () => {
      const raced = this.previousImport();
      if (raced) { result = raced; return; }
      const counts = copyHistoryRows(snapshot, this.storage.db);
      this.storage.db.prepare('INSERT INTO legacy_history_import (id, runs, events) VALUES (1, ?, ?)')
        .run(counts.runs, counts.events);
      this.storage.db.prepare(`
        INSERT INTO legacy_history_import_status (id, state, orphan_events) VALUES (1, 'done', ?)
        ON CONFLICT(id) DO UPDATE SET state = 'done', source_stamp = NULL, orphan_events = excluded.orphan_events
      `).run(counts.orphanEvents ?? 0);
      result = { status: 'imported', ...counts };
    });
    return result;
  }

  listRuns(filter: { kind?: string; limit?: number; offset?: number } = {}): LegacyRunRecord[] {
    const limit = bounded(filter.limit, 50, 1, 200);
    const offset = bounded(filter.offset, 0);
    const args = filter.kind ? [filter.kind, limit, offset] : [limit, offset];
    return this.storage.db.prepare(
      `SELECT * FROM legacy_history_runs ${filter.kind ? 'WHERE kind = ?' : ''} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...args).map(readHistoryRow);
  }

  getRun(id: string): LegacyRunRecord | null {
    const key = legacyRowId(id);
    if (key === null) return null;
    const row = this.storage.db.prepare('SELECT * FROM legacy_history_runs WHERE id = ?').get(key);
    return row ? readHistoryRow(row) : null;
  }

  listLogs(id: string, opts: { sinceSeq?: number; limit?: number; tail?: boolean } = {}): RunEventRecord[] {
    const key = legacyRowId(id);
    if (key === null) return [];
    const order = opts.tail ? 'DESC' : 'ASC';
    const rows = this.storage.db.prepare(
      `SELECT * FROM legacy_history_events WHERE run_id = ? AND seq > ? ORDER BY seq ${order}, id ${order} LIMIT ?`,
    ).all(key, bounded(opts.sinceSeq, 0), bounded(opts.limit, 300, 1, 2000));
    return (opts.tail ? rows.reverse() : rows).map(readHistoryLog);
  }
}
