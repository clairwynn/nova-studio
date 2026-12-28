import fs from 'node:fs';
import type { RunEventRecord } from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase } from './database.js';
import { copyHistoryRows, readHistoryLog, readHistoryRow, type LegacyRunRecord } from './legacyRows.js';
import { assertSeparateDatabase, LegacyDatabaseOverlapError, withLegacySnapshot } from './legacySnapshot.js';
import { writeTransaction } from './transaction.js';
import { legacyRowId } from '../runs/legacyIdentity.js';

export interface LegacyImportResult {
  status: 'imported' | 'already_imported' | 'missing' | 'unavailable' | 'same_file';
  runs: number;
  events: number;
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
  constructor(private readonly storage: StelaxisDatabase) {}

  private previousImport(): LegacyImportResult | null {
    const found = this.storage.db.prepare('SELECT runs, events FROM legacy_history_import WHERE id = 1').get();
    return found ? { status: 'already_imported', runs: Number(found.runs), events: Number(found.events) } : null;
  }

  importOnce(legacyDbPath?: string): LegacyImportResult {
    const existing = this.previousImport();
    if (existing) return existing;
    if (!legacyDbPath) return empty('missing');
    try {
      assertSeparateDatabase(this.storage.dbPath, legacyDbPath);
      if (!fs.lstatSync(legacyDbPath, { throwIfNoEntry: false })) return empty('missing');
      return withLegacySnapshot(legacyDbPath, (snapshot) => {
        let result = empty('unavailable');
        writeTransaction(this.storage.db, () => {
          const raced = this.previousImport();
          if (raced) {
            result = raced;
            return;
          }
          const counts = copyHistoryRows(snapshot, this.storage.db);
          this.storage.db.prepare('INSERT INTO legacy_history_import (id, runs, events) VALUES (1, ?, ?)')
            .run(counts.runs, counts.events);
          result = { status: 'imported', ...counts };
        });
        return result;
      });
    } catch (error) {
      // No raw SQLite error, source path or legacy value is sent to the UI. A failed import is retryable.
      return empty(error instanceof LegacyDatabaseOverlapError ? 'same_file' : 'unavailable');
    }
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
