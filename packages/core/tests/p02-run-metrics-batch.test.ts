import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_LOSS_HISTORY_POINTS, type LossHistoryPoint, type RunRecord } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendLossHistoryPoints,
  EventBus,
  mergeRunMetrics,
  StelaxisDatabase,
  RunOrchestrator,
} from '../src/index.js';

const tmpDirs: string[] = [];
const openDbs: StelaxisDatabase[] = [];

function makeDbPath(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p02-metrics-batch-'));
  tmpDirs.push(dir);
  return path.join(dir, name);
}

function openDb(dbPath: string): StelaxisDatabase {
  const db = new StelaxisDatabase(dbPath);
  openDbs.push(db);
  return db;
}

function closeDb(db: StelaxisDatabase): void {
  const idx = openDbs.indexOf(db);
  if (idx >= 0) openDbs.splice(idx, 1);
  db.close();
}

function makePoints(startStep: number, count: number, loss?: number): LossHistoryPoint[] {
  return Array.from({ length: count }, (_, idx) => {
    const step = startStep + idx;
    return {
      step,
      loss: loss ?? Number((1 / (step + 1)).toFixed(6)),
      ts: 1_700_000_000_000 + step * 1000,
    };
  });
}

afterEach(() => {
  while (openDbs.length > 0) openDbs.pop()?.close();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P02 appendLossHistoryPoints and mergeRunMetrics batch semantics', () => {
  it('filters NaN/Infinity/malformed items and defensively clones input and output points', () => {
    const existingSeed: LossHistoryPoint = { step: 1, loss: 0.9, ts: 1001 };
    const incomingSeed: LossHistoryPoint = { step: 5, loss: 0.25, ts: 1005 };
    const dirtyExisting: unknown[] = [
      existingSeed,
      { step: 2, loss: 0.8, ts: Number.NaN },
      { step: Number.NaN, loss: 0.5 },
      { step: 3, loss: Number.POSITIVE_INFINITY },
      null,
      'invalid',
      { step: '4', loss: 0.3 },
    ];
    const dirtyIncoming: unknown[] = [
      undefined,
      42,
      [],
      { step: Number.NEGATIVE_INFINITY, loss: 0.4 },
      { step: 4, loss: Number.NEGATIVE_INFINITY },
      { step: 4, loss: Number.NaN },
      { step: 4 },
      incomingSeed,
      { step: 6, loss: 0.2, ts: Number.POSITIVE_INFINITY },
    ];

    const result = appendLossHistoryPoints(
      dirtyExisting as unknown as readonly LossHistoryPoint[],
      dirtyIncoming as unknown as readonly LossHistoryPoint[],
    );

    expect(result).toEqual([
      { step: 1, loss: 0.9, ts: 1001 },
      { step: 2, loss: 0.8 },
      { step: 5, loss: 0.25, ts: 1005 },
      { step: 6, loss: 0.2 },
    ]);
    expect('ts' in (result[1] ?? {})).toBe(false);
    expect('ts' in (result[3] ?? {})).toBe(false);

    // Defensive clone isolation in both directions
    existingSeed.loss = 999;
    incomingSeed.step = 999;
    expect(result[0]?.loss).toBe(0.9);
    expect(result[2]?.step).toBe(5);
    if (result[0]) result[0].loss = -1;
    expect(existingSeed.loss).toBe(999);
  });

  it('deduplicates consecutive identical (step, loss), keeps same loss across steps, and caps at 200', () => {
    expect(MAX_LOSS_HISTORY_POINTS).toBe(200);

    const deduped = appendLossHistoryPoints(
      [{ step: 10, loss: 0.31, ts: 1000 }],
      [
        { step: 10, loss: 0.31, ts: 1001 }, // consecutive duplicate at seam -> skip
        { step: 11, loss: 0.31, ts: 1002 }, // different step, same loss -> keep
        { step: 12, loss: 0.31, ts: 1003 }, // different step, same loss -> keep
        { step: 12, loss: 0.31, ts: 1004 }, // consecutive duplicate in batch -> skip
        { step: 12, loss: 0.29, ts: 1005 }, // same step, different loss -> keep
        { step: 10, loss: 0.31, ts: 1006 }, // non-consecutive repeat -> keep
      ],
    );

    expect(deduped).toEqual([
      { step: 10, loss: 0.31, ts: 1000 },
      { step: 11, loss: 0.31, ts: 1002 },
      { step: 12, loss: 0.31, ts: 1003 },
      { step: 12, loss: 0.29, ts: 1005 },
      { step: 10, loss: 0.31, ts: 1006 },
    ]);

    // 150 existing + 80 incoming (all same loss 0.101) -> strictly latest 200 points (31..230)
    const combined = appendLossHistoryPoints(makePoints(1, 150, 0.101), makePoints(151, 80, 0.101));
    expect(combined).toHaveLength(200);
    expect(combined.map((p) => p.step)).toEqual(Array.from({ length: 200 }, (_, i) => i + 31));
    expect(combined.every((p) => p.loss === 0.101)).toBe(true);

    // Oversized single incoming and oversized existing both cap to 200
    const singleOverflow = appendLossHistoryPoints(undefined, makePoints(1, 230, 0.101));
    expect([singleOverflow.length, singleOverflow[0]?.step, singleOverflow[199]?.step]).toEqual([200, 31, 230]);

    const existingOverflow = appendLossHistoryPoints(makePoints(1, 230, 0.101), []);
    expect([existingOverflow.length, existingOverflow[0]?.step, existingOverflow[199]?.step]).toEqual([200, 31, 230]);

    // Custom positive maxPoints and fallback for invalid/non-positive maxPoints
    const customCapped = appendLossHistoryPoints(makePoints(1, 3), makePoints(4, 5), 5);
    expect(customCapped.map((p) => p.step)).toEqual([4, 5, 6, 7, 8]);

    for (const badLimit of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const fallbackCapped = appendLossHistoryPoints(undefined, makePoints(1, 230), badLimit);
      expect([fallbackCapped.length, fallbackCapped[0]?.step, fallbackCapped[199]?.step]).toEqual([200, 31, 230]);
    }
  });

  it('never double-counts or forges points when mergeRunMetrics receives explicit lossHistory with scalar step/loss', () => {
    // Explicit empty array [] alongside scalar (step, loss) must NOT implicitly append
    const emptyOnBlank = mergeRunMetrics({}, { step: 10, loss: 0.31, lossHistory: [] });
    expect(emptyOnBlank.step).toBe(10);
    expect(emptyOnBlank.loss).toBe(0.31);
    expect(emptyOnBlank.lossHistory).toEqual([]);

    const emptyOnExisting = mergeRunMetrics(
      { step: 1, loss: 0.9, lossHistory: [{ step: 1, loss: 0.9, ts: 1000 }] },
      { step: 2, loss: 0.8, lossHistory: [] },
    );
    expect(emptyOnExisting.lossHistory).toEqual([]);

    // Explicit batch matching scalar tail -> zero double-counting
    const batchMatch = mergeRunMetrics(
      { step: 9, loss: 0.4, lossHistory: [{ step: 9, loss: 0.4, ts: 900 }] },
      {
        step: 11,
        loss: 0.28,
        lossHistory: [
          { step: 9, loss: 0.4, ts: 900 },
          { step: 10, loss: 0.31, ts: 1000 },
          { step: 11, loss: 0.28, ts: 1100 },
        ],
      },
    );
    expect(batchMatch.lossHistory).toEqual([
      { step: 9, loss: 0.4, ts: 900 },
      { step: 10, loss: 0.31, ts: 1000 },
      { step: 11, loss: 0.28, ts: 1100 },
    ]);

    // Explicit batch when latest scalar step moved past last paired loss -> never forge [11, 0.31]
    const partialBatchInput: LossHistoryPoint[] = [{ step: 10, loss: 0.31, ts: 1000 }];
    const partialMerged = mergeRunMetrics(
      {},
      { step: 11, totalSteps: 100, loss: 0.31, lossHistory: partialBatchInput },
    );
    partialBatchInput.push({ step: 99, loss: 9.9 });
    expect(partialMerged.step).toBe(11);
    expect(partialMerged.loss).toBe(0.31);
    expect(partialMerged.lossHistory).toEqual([{ step: 10, loss: 0.31, ts: 1000 }]);

    // Explicit oversized batch (230 valid + dirty items) + scalar -> capped at 200, no 201st point
    const oversizedBatch: LossHistoryPoint[] = [
      ...makePoints(1, 230, 0.101),
      { step: Number.NaN, loss: 0.5 },
      { step: 231, loss: Number.POSITIVE_INFINITY },
    ];
    const cappedMerged = mergeRunMetrics({}, { step: 230, loss: 0.101, lossHistory: oversizedBatch });
    expect(cappedMerged.lossHistory).toHaveLength(200);
    expect([cappedMerged.lossHistory?.[0]?.step, cappedMerged.lossHistory?.[199]?.step]).toEqual([31, 230]);

    // Explicit non-array malformed lossHistory must still block implicit append branch
    const malformedPatch = {
      step: 12,
      loss: 0.2,
      lossHistory: 'not-an-array',
    } as unknown as RunRecord['metrics'];
    const malformedMerged = mergeRunMetrics(
      { step: 10, loss: 0.31, lossHistory: [{ step: 10, loss: 0.31, ts: 1000 }] },
      malformedPatch,
    );
    expect(malformedMerged.lossHistory).toEqual([{ step: 10, loss: 0.31, ts: 1000 }]);
  });

  it('implicitly appends only when lossHistory is omitted and patch provides both finite step and loss', () => {
    const base: RunRecord['metrics'] = {
      step: 10,
      totalSteps: 100,
      loss: 0.31,
      lossHistory: [{ step: 10, loss: 0.31, ts: 1000 }],
    };

    // Patch has only step: must NOT cross-pair old loss (0.31) with new step (11)
    const stepOnly = mergeRunMetrics(base, { step: 11, totalSteps: 100 });
    expect(stepOnly.step).toBe(11);
    expect(stepOnly.loss).toBe(0.31);
    expect(stepOnly.lossHistory).toEqual([{ step: 10, loss: 0.31, ts: 1000 }]);

    // Patch has only loss: must NOT cross-pair old step (10) with new loss (0.25)
    const lossOnly = mergeRunMetrics(base, { loss: 0.25 });
    expect(lossOnly.step).toBe(10);
    expect(lossOnly.loss).toBe(0.25);
    expect(lossOnly.lossHistory).toEqual([{ step: 10, loss: 0.31, ts: 1000 }]);

    // Non-finite step or loss in patch -> no implicit append
    expect(mergeRunMetrics(base, { step: 12, loss: Number.NaN }).lossHistory).toEqual(base.lossHistory);
    expect(mergeRunMetrics(base, { step: Number.POSITIVE_INFINITY, loss: 0.2 }).lossHistory).toEqual(base.lossHistory);

    // Consecutive duplicate scalar (10, 0.31) -> deduplicated
    expect(mergeRunMetrics(base, { step: 10, loss: 0.31 }).lossHistory).toHaveLength(1);

    // Both finite step and loss in patch (new step, same loss) -> appended
    const paired = mergeRunMetrics(base, { step: 11, loss: 0.31 });
    expect(paired.lossHistory?.map((p) => [p.step, p.loss])).toEqual([
      [10, 0.31],
      [11, 0.31],
    ]);
    expect(typeof paired.lossHistory?.[1]?.ts).toBe('number');

    // Legacy metrics without lossHistory do not gain undefined lossHistory on unrelated patch
    const legacy = mergeRunMetrics({ step: 5 }, { message: 'heartbeat' });
    expect('lossHistory' in legacy).toBe(false);
  });

  it('persists explicit batch lossHistory and prevents cross-pair forging across SQLite reopen', () => {
    const dbPath = makeDbPath('batch-reopen.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());

    orch1.createRun({
      id: 'batch-sql-1',
      pluginId: 'ext.trainer',
      kind: 'train',
      title: 'Batch SQLite Run',
      status: 'running',
      providerId: 'ext.compute',
      engineId: 'ext.engine',
      session: null,
      config: {},
      metrics: {},
      autoStop: false,
    });

    orch1.updateRun('batch-sql-1', {
      metrics: {
        step: 11,
        totalSteps: 100,
        loss: 0.31,
        lossHistory: [{ step: 10, loss: 0.31, ts: 1000 }],
      },
    });
    orch1.updateRun('batch-sql-1', { metrics: { step: 12, totalSteps: 100 } });
    closeDb(db1);

    const db2 = openDb(dbPath);
    const loaded = new RunOrchestrator(db2, new EventBus()).getRun('batch-sql-1');
    expect(loaded?.metrics.step).toBe(12);
    expect(loaded?.metrics.loss).toBe(0.31);
    expect(loaded?.metrics.lossHistory).toEqual([{ step: 10, loss: 0.31, ts: 1000 }]);
    closeDb(db2);
  });

  it('retains paired validation loss across SQLite reopen, merge, and history truncation', () => {
    const dbPath = makeDbPath('validation-reopen.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());
    const id = 'validation-sql-1';
    const oversized = makePoints(1, MAX_LOSS_HISTORY_POINTS + 3).map((point) => ({
      ...point,
      validationLoss: point.step === 4 ? 0 : point.step === 202 ? Number.POSITIVE_INFINITY : point.step === 203 ? -1 : point.step / 1000,
    }));
    orch1.createRun({
      id, pluginId: 'ext.trainer', kind: 'train', title: 'Paired validation history',
      status: 'running', providerId: 'ext.compute', session: null, config: {}, metrics: {}, autoStop: false,
    });
    orch1.updateRun(id, { metrics: { lossHistory: [
      ...oversized,
      { step: 204, loss: Number.NaN, validationLoss: 0.4 },
    ] } });
    closeDb(db1);

    const db2 = openDb(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    const history = orch2.getRun(id)?.metrics.lossHistory;
    expect(history).toHaveLength(MAX_LOSS_HISTORY_POINTS);
    expect(history?.[0]).toEqual({ ...oversized[3], validationLoss: 0 });
    expect(history?.at(-3)).toEqual(oversized[200]);
    expect(history?.at(-2)).toEqual(makePoints(202, 1)[0]);
    expect(history?.at(-1)).toEqual(makePoints(203, 1)[0]);

    const last = oversized.at(-1)!;
    const later = { step: 204, loss: 0.01, validationLoss: 0.41, ts: 204_000 };
    const merged = appendLossHistoryPoints(history, [
      { step: last.step, loss: last.loss, validationLoss: 0.4 },
      { step: last.step, loss: last.loss, validationLoss: Number.NaN },
      later,
    ]);
    orch2.updateRun(id, { metrics: { step: later.step, loss: later.loss, lossHistory: merged } });
    closeDb(db2);
    const db3 = openDb(dbPath);
    const resolved = new RunOrchestrator(db3, new EventBus()).getRun(id)?.metrics.lossHistory;
    expect(resolved).toHaveLength(MAX_LOSS_HISTORY_POINTS);
    expect(resolved?.[0]?.step).toBe(5);
    expect(resolved?.slice(-2)).toEqual([{ ...last, validationLoss: 0.4 }, later]);
    closeDb(db3);
  });

});
