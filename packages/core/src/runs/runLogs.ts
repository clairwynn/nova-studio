import type { RunEventRecord } from '@stelaxis/plugin-sdk';
import type { RunEventRow, StelaxisDatabase } from '../db/database.js';
import { writeTransaction } from '../db/transaction.js';
import type { EventBus } from '../events/eventBus.js';
import { assertLiveRun } from './legacyIdentity.js';

const maxEvents = 5000;
const batchSize = 50;
const batchDelay = 100;

export class RunLogs {
  private readonly seqCounter = new Map<string, number>();
  private pending: RunEventRecord[] = [];
  private pendingBytes = 0;
  private timer: NodeJS.Timeout | undefined;
  private nextId = 0;
  private lastId = 0;

  constructor(
    private readonly storage: StelaxisDatabase,
    private readonly events: EventBus,
    private readonly batching: boolean,
  ) {}

  finish(runId: string) {
    this.flush();
    this.seqCounter.delete(runId);
  }

  // Reserve IDs through SQLite's AUTOINCREMENT sequence so a caller receives
  // the same ID as its persisted row even when the batch is written later.
  private allocateId() {
    if (this.nextId > this.lastId || this.nextId === 0) {
      const db = this.storage.db;
      writeTransaction(db, () => {
        db.exec("INSERT INTO sqlite_sequence (name,seq) SELECT 'run_events',0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='run_events')");
        const row = db.prepare("UPDATE sqlite_sequence SET seq=seq+? WHERE name='run_events' RETURNING seq").get(batchSize);
        const last = Number(row?.seq);
        if (!Number.isSafeInteger(last) || last < batchSize) throw new Error('日志记录号无效');
        this.lastId = last;
        this.nextId = this.lastId - batchSize + 1;
      });
    }
    return this.nextId++;
  }

  append(
    runId: string, level: RunEventRecord['level'], message: string,
    metric?: { step?: number; loss?: number },
  ): RunEventRecord {
    assertLiveRun(runId);
    const db = this.storage.db;
    const record: RunEventRecord = {
      runId, id: 0, seq: 0, level, message, step: metric?.step ?? null,
      loss: metric?.loss ?? null, createdAt: Date.now(),
    };
    if (!db.prepare('SELECT 1 FROM runs WHERE id = ?').get(runId)) return record;
    const readSeq = () => Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?').get(runId)?.seq ?? 0);
    record.seq = (this.seqCounter.get(runId) ?? readSeq()) + 1;
    if (!this.batching) {
      this.persist(record);
      this.seqCounter.set(runId, record.seq);
      this.events.emit({ type: 'run.log', runId, entry: record });
      return record;
    }
    if (this.pending.length >= batchSize || this.pendingBytes >= 256 * 1024) this.flush();
    record.id = this.allocateId();
    this.seqCounter.set(runId, record.seq);
    this.pending.push(record);
    this.pendingBytes += Buffer.byteLength(message);
    if (this.pending.length >= batchSize || this.pendingBytes >= 256 * 1024 || level === 'warn' || level === 'error') {
      this.flush();
    } else {
      this.scheduleBatch();
    }
    return { ...record };
  }

  private scheduleBatch(delay = batchDelay) {
    this.timer ??= setTimeout(() => {
      try { this.flush(); }
      catch (error) {
        // SQLite may briefly hold its writer lock during legacy import. Keep
        // the batch and retry only lock contention, with bounded backoff.
        const busy = error instanceof Error && ('errcode' in error && (error.errcode === 5 || error.errcode === 6) ||
          'code' in error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED'));
        if (busy) this.scheduleBatch(Math.min(1000, delay * 2));
        else console.error('[stelaxis-server] run log batch write failed');
      }
    }, delay).unref();
  }

  private persist(entry: RunEventRecord) {
    const { id, runId, seq, level, message, step, loss, createdAt } = entry;
    const db = this.storage.db;
    const row = db.prepare(
      'INSERT INTO run_events (id, run_id, seq, level, message, step, loss, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id || null, runId, seq, level, message, step ?? null, loss ?? null, createdAt);
    if (!id) entry.id = Number(row.lastInsertRowid);
    if (seq > maxEvents && seq % 250 === 0) {
      db.prepare('DELETE FROM run_events WHERE run_id = ? AND seq <= ?').run(runId, seq - maxEvents);
    }
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.length) return;
    const committed = this.pending;
    writeTransaction(this.storage.db, () => {
      for (const entry of committed) this.persist(entry);
    });
    this.pending = [];
    this.pendingBytes = 0;
    for (const entry of committed) this.events.emit({ type: 'run.log', runId: entry.runId, entry });
  }

  listLogs(runId: string, opts?: { sinceSeq?: number; limit?: number; tail?: boolean }): RunEventRecord[] {
    this.flush();
    const rawSince = typeof opts?.sinceSeq === 'number' && Number.isFinite(opts.sinceSeq) ? opts.sinceSeq : 0;
    const sinceSeq = Math.max(0, Math.round(rawSince));
    const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 300;
    const limit = Math.min(Math.max(Math.round(rawLimit), 1), 2000);

    const rows = opts?.tail
      ? (
          this.storage.db
            .prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?')
            .all(runId, sinceSeq, limit) as unknown as RunEventRow[]
        ).reverse()
      : (this.storage.db
          .prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
          .all(runId, sinceSeq, limit) as unknown as RunEventRow[]);

    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      seq: r.seq,
      level: r.level as RunEventRecord['level'],
      message: r.message,
      step: r.step,
      loss: r.loss,
      createdAt: r.created_at,
    }));
  }
}
