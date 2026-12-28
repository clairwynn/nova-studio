import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_LOSS_HISTORY_POINTS,
  type CloudDownloadProgress,
  type LossHistoryPoint,
  type RunRecord,
  type RunStatus,
  type SampleImageEvent,
} from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus, StelaxisDatabase, RunOrchestrator } from '../src/index.js';

const tmpDirs: string[] = [];
const openDbs: StelaxisDatabase[] = [];

function makeDbPath(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p02-metrics-'));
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

function makeLossPoints(startStep: number, count: number): LossHistoryPoint[] {
  return Array.from({ length: count }, (_, idx) => {
    const step = startStep + idx;
    return { step, loss: Number((1 / (step + 1)).toFixed(6)), ts: 1_700_000_000_000 + step * 1000 };
  });
}

function createRun(orch: RunOrchestrator, id: string, opts?: { status?: RunStatus; metrics?: RunRecord['metrics'] }): RunRecord {
  return orch.createRun({
    id, pluginId: 'ext.trainer', kind: 'train', title: `Metrics Run ${id}`, status: opts?.status ?? 'running',
    providerId: 'ext.compute', engineId: 'ext.engine', session: null, config: {}, metrics: opts?.metrics ?? {}, autoStop: true,
  });
}

function makeSample(step: number, promptIndex: number): SampleImageEvent {
  return { step, promptIndex, remotePath: `/content/runs/samples/s${step}_p${promptIndex}.png`, localPreviewPath: `/tmp/samples/s${step}_p${promptIndex}.png`, createdAt: 1_700_000_010_000 + step * 100 + promptIndex };
}

function makeProgress(stage: CloudDownloadProgress['stage'], downloadedBytes: number): CloudDownloadProgress {
  return { taskId: 'dl-task-1', assetRole: 'base_model', sourceLabel: 'model.safetensors', downloadedBytes, totalBytes: 1_000_000, speedBytesPerSec: 250_000, cacheHit: false, stage };
}

afterEach(() => {
  while (openDbs.length > 0) openDbs.pop()?.close();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P02 run metrics persistence, 200-point window, and legacy compatibility', () => {
  it('enforces the 200-point lossHistory sliding window on single-pass arrays across restart', () => {
    expect(MAX_LOSS_HISTORY_POINTS).toBe(200);
    const dbPath = makeDbPath('window-single.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());

    const cases = [
      { id: 'win-199', count: 199, first: 1, last: 199 },
      { id: 'win-200', count: 200, first: 1, last: 200 },
      { id: 'win-201', count: 201, first: 2, last: 201 },
      { id: 'win-350', count: 350, first: 151, last: 350 },
    ] as const;

    for (const c of cases) {
      const len = Math.min(c.count, 200);
      const history = createRun(orch1, c.id, { metrics: { lossHistory: makeLossPoints(1, c.count) } }).metrics.lossHistory;
      expect(history).toHaveLength(len);
      expect(history?.[0]?.step).toBe(c.first);
      expect(history?.[len - 1]?.step).toBe(c.last);
    }

    const updated = orch1.updateRun('win-199', { metrics: { lossHistory: makeLossPoints(1, 350) } })?.metrics.lossHistory;
    expect(updated).toHaveLength(200);
    expect([updated?.[0]?.step, updated?.[199]?.step]).toEqual([151, 350]);
    closeDb(db1);

    const db2 = openDb(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    for (const c of cases) {
      const history = orch2.getRun(c.id)?.metrics.lossHistory;
      const expected = c.id === 'win-199' ? [200, 151, 350] : [Math.min(c.count, 200), c.first, c.last];
      expect([history?.length, history?.[0]?.step, history?.[expected[0]! - 1]?.step]).toEqual(expected);
    }
    closeDb(db2);
  });

  it('caps sequential updateRun({ metrics: { step, loss } }) appends at latest 200 points and deduplicates tail', () => {
    const dbPath = makeDbPath('window-seq.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());

    createRun(orch1, 'seq-350', { metrics: { lossHistory: makeLossPoints(1, 100) } });
    for (let step = 101; step <= 350; step += 1) {
      orch1.updateRun('seq-350', { metrics: { step, loss: Number((1 / (step + 1)).toFixed(6)) } });
    }
    orch1.updateRun('seq-350', { metrics: { step: 350, loss: Number((1 / 351).toFixed(6)) } });
    const h350 = orch1.getRun('seq-350')?.metrics.lossHistory;
    expect([h350?.length, h350?.[0]?.step, h350?.[199]?.step]).toEqual([200, 151, 350]);

    createRun(orch1, 'seq-250');
    for (let step = 1; step <= 250; step += 1) {
      orch1.updateRun('seq-250', { metrics: { step, loss: step * 0.01 } });
    }
    const h250 = orch1.getRun('seq-250')?.metrics.lossHistory;
    expect([h250?.length, h250?.[0]?.step, h250?.[199]?.step]).toEqual([200, 51, 250]);
    closeDb(db1);

    const db2 = openDb(dbPath);
    const reloaded = new RunOrchestrator(db2, new EventBus()).getRun('seq-350')?.metrics.lossHistory;
    expect([reloaded?.length, reloaded?.[0]?.step, reloaded?.[199]?.step]).toEqual([200, 151, 350]);
    closeDb(db2);
  });

  it('filters invalid NaN and Infinity loss points without polluting history', () => {
    const dbPath = makeDbPath('invalid-points.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());
    const dirtyPoints: LossHistoryPoint[] = [
      { step: 1, loss: 0.9, ts: 1001 },
      { step: Number.NaN, loss: 0.5 },
      { step: 2, loss: Number.POSITIVE_INFINITY },
      { step: Number.NEGATIVE_INFINITY, loss: 0.4 },
      { step: 3, loss: Number.NaN },
      { step: 4, loss: Number.NEGATIVE_INFINITY },
      { step: 5, loss: 0.25, ts: 1005 },
    ];
    expect(createRun(orch1, 'dirty-1', { metrics: { lossHistory: dirtyPoints } }).metrics.lossHistory).toEqual([
      { step: 1, loss: 0.9, ts: 1001 },
      { step: 5, loss: 0.25, ts: 1005 },
    ]);

    orch1.updateRun('dirty-1', { metrics: { step: 6, loss: Number.NaN } });
    orch1.updateRun('dirty-1', { metrics: { step: Number.POSITIVE_INFINITY, loss: 0.1 } });
    orch1.updateRun('dirty-1', { metrics: { step: 7, loss: 0.12 } });
    closeDb(db1);

    const db2 = openDb(dbPath);
    const loaded = new RunOrchestrator(db2, new EventBus()).getRun('dirty-1')?.metrics.lossHistory ?? [];
    expect(loaded.map((p) => p.step)).toEqual([1, 5, 7]);
    expect(loaded.every((p) => Number.isFinite(p.step) && Number.isFinite(p.loss))).toBe(true);
    closeDb(db2);
  });

  it('persists all 4 new metrics across restart, keeps them on partial update, and allows null clear', () => {
    const dbPath = makeDbPath('full-metrics.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());

    const lossHistory = makeLossPoints(10, 5);
    const samples = [makeSample(10, 0), makeSample(20, 1)];
    const progress = makeProgress('downloading', 450_000);
    createRun(orch1, 'full-1', {
      metrics: { step: 14, totalSteps: 100, loss: 0.066667, lossHistory, samples, preflightOk: true, downloadProgress: progress },
    });
    lossHistory.push({ step: 999, loss: 9.9 });
    samples.push(makeSample(999, 9));
    progress.downloadedBytes = 1;
    closeDb(db1);

    const db2 = openDb(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    const expected = {
      step: 14,
      totalSteps: 100,
      loss: 0.066667,
      lossHistory: makeLossPoints(10, 5),
      samples: [makeSample(10, 0), makeSample(20, 1)],
      preflightOk: true,
      downloadProgress: makeProgress('downloading', 450_000),
    };
    expect(orch2.getRun('full-1')?.metrics).toEqual(expected);

    orch2.updateRun('full-1', { metrics: { message: 'step 10' } });
    expect(orch2.getRun('full-1')?.metrics).toEqual({ ...expected, message: 'step 10' });

    orch2.updateRun('full-1', { metrics: { downloadProgress: null } });
    closeDb(db2);

    const db3 = openDb(dbPath);
    expect(new RunOrchestrator(db3, new EventBus()).getRun('full-1')?.metrics).toEqual({
      ...expected,
      message: 'step 10',
      downloadProgress: null,
    });
    closeDb(db3);
  });

  it('safely reads legacy v1 metrics_json and trims legacy >200-point lossHistory rows', () => {
    const db = openDb(makeDbPath('legacy-rows.db'));
    const insertSql = `INSERT INTO runs (
      id, plugin_id, kind, title, status, provider_id, engine_id,
      session_json, remote_run_dir, log_offset, config_json, metrics_json,
      auto_stop, started_at, updated_at, finished_at
    ) VALUES (?, 'ext.trainer', 'train', ?, 'completed', 'ext.compute', NULL, NULL, NULL, 0, '{}', ?, 1, ?, ?, ?)`;
    const now = Date.now();
    const oversized = [...makeLossPoints(1, 260), { step: null, loss: 0.3 }, { step: 999, loss: 'bad' }];
    db.db.prepare(insertSql).run('legacy-v1', 'Legacy V1', '{"step":10,"message":"old"}', now - 3000, now - 3000, now - 2000);
    db.db.prepare(insertSql).run('legacy-260', 'Legacy 260', JSON.stringify({ step: 260, lossHistory: oversized }), now - 2000, now - 2000, now - 1000);
    db.db.prepare(insertSql).run('legacy-corrupt', 'Legacy Corrupt', '{not-json', now - 1000, now - 1000, now - 500);

    const orch = new RunOrchestrator(db, new EventBus());
    expect(orch.getRun('legacy-v1')?.metrics).toEqual({ step: 10, message: 'old' });
    expect(orch.getRun('legacy-corrupt')?.metrics).toEqual({});
    const trimmed = orch.getRun('legacy-260')?.metrics.lossHistory;
    expect([trimmed?.length, trimmed?.[0]?.step, trimmed?.[199]?.step]).toEqual([200, 61, 260]);

    const listed = orch.listRuns({ limit: 10 });
    const listed260 = listed.find((r) => r.id === 'legacy-260')?.metrics.lossHistory;
    expect([listed260?.length, listed260?.[0]?.step]).toEqual([200, 61]);
    expect(listed.find((r) => r.id === 'legacy-v1')?.metrics).toEqual({ step: 10, message: 'old' });
    closeDb(db);
  });

  it('counts preflight/downloading as active and blocks terminal regressions while preserving metrics', () => {
    const dbPath = makeDbPath('terminal-guard.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());
    const baseMetrics: RunRecord['metrics'] = {
      step: 20, loss: 0.15, lossHistory: makeLossPoints(1, 5), samples: [makeSample(20, 0)],
      preflightOk: true, downloadProgress: makeProgress('done', 1_000_000),
    };

    createRun(orch1, 'act-pre', { status: 'preflight', metrics: baseMetrics });
    createRun(orch1, 'act-dl', { status: 'downloading', metrics: baseMetrics });
    createRun(orch1, 'act-fail', { status: 'running', metrics: baseMetrics });
    expect(orch1.countActiveRuns()).toBe(3);
    expect(orch1.listActiveRunsForPlugin('ext.trainer').map((r) => r.id).sort()).toEqual(['act-dl', 'act-fail', 'act-pre']);
    expect(orch1.listActiveRunsForPlugin('ext.compute')).toHaveLength(3);
    closeDb(db1);

    const db2 = openDb(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    expect(orch2.countActiveRuns()).toBe(3);
    const transitions: readonly { id: string; terminal: RunStatus; attempt: RunStatus }[] = [
      { id: 'act-pre', terminal: 'completed', attempt: 'running' },
      { id: 'act-dl', terminal: 'stopped', attempt: 'downloading' },
      { id: 'act-fail', terminal: 'failed', attempt: 'preflight' },
    ];
    for (const t of transitions) {
      const done = orch2.updateRun(t.id, { status: t.terminal });
      expect(done?.status).toBe(t.terminal);
      expect(done?.finishedAt).not.toBeNull();
      const blocked = orch2.updateRun(t.id, {
        status: t.attempt,
        metrics: { message: 'stale-after-terminal', step: 999, loss: 9.9, preflightOk: false },
      });
      expect(blocked?.status).toBe(t.terminal);
      expect(blocked?.finishedAt).toBe(done?.finishedAt);
      expect(blocked?.metrics).toEqual(baseMetrics);
    }
    expect(orch2.countActiveRuns()).toBe(0);
    expect(orch2.listActiveRunsForPlugin('ext.trainer')).toHaveLength(0);
    closeDb(db2);
  });
});
