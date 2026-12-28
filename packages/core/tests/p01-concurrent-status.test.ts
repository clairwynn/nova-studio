import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACTIVE_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  isActiveRunStatus,
  isTerminalRunStatus,
  type ComputeSession,
  type RunStatus,
} from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus, StelaxisDatabase, RunOrchestrator } from '../src/index.js';

const tmpDirs: string[] = [];
const openDbs: StelaxisDatabase[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p01-concurrent-'));
  tmpDirs.push(dir);
  return dir;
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

function addRun(orch: RunOrchestrator, id: string, status: RunStatus, session: ComputeSession | null = null): void {
  orch.createRun({
    id,
    pluginId: 'stelaxis.trainer-studio',
    kind: 'train',
    title: `Run ${id}`,
    status,
    providerId: 'stelaxis.provider-colab',
    session,
    config: {},
    metrics: {},
    autoStop: true,
  });
}

afterEach(() => {
  while (openDbs.length > 0) openDbs.pop()?.close();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P01 cold-restart recovery and concurrent full-DB active run counting', () => {
  it('keeps preflight/downloading count exact across cold restart (>50 history) and zeroes orphans on reconcile', async () => {
    const dbPath = path.join(makeTmpDir(), 'cold-restart.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());

    addRun(orch1, 'orphan-preflight', 'preflight');
    addRun(orch1, 'orphan-downloading', 'downloading');
    db1.db
      .prepare('UPDATE runs SET started_at = started_at - 10000 WHERE id IN (?, ?)')
      .run('orphan-preflight', 'orphan-downloading');

    const nonActive: readonly RunStatus[] = [...TERMINAL_RUN_STATUSES, 'idle'];
    for (let i = 0; i < 56; i++) addRun(orch1, `hist-${i}`, nonActive[i % nonActive.length]!);

    expect(orch1.listRuns({ limit: 50 }).filter((r) => isActiveRunStatus(r.status))).toHaveLength(0);
    expect(orch1.countActiveRuns()).toBe(2);
    closeDb(db1);

    const db2 = openDb(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    expect(orch2.countActiveRuns()).toBe(2);
    expect(orch2.getRun('orphan-preflight')?.status).toBe('preflight');
    expect(orch2.getRun('orphan-downloading')?.status).toBe('downloading');

    const summary = await orch2.reconcileActiveRuns();
    expect(summary).toEqual({ reattached: 0, orphaned: 2, deferred: 0 });
    expect(orch2.getRun('orphan-preflight')?.status).toBe('stopped');
    expect(orch2.getRun('orphan-preflight')?.finishedAt).not.toBeNull();
    expect(orch2.getRun('orphan-downloading')?.status).toBe('stopped');
    expect(orch2.getRun('orphan-downloading')?.finishedAt).not.toBeNull();
    expect(orch2.countActiveRuns()).toBe(0);
    closeDb(db2);

    const db3 = openDb(dbPath);
    expect(new RunOrchestrator(db3, new EventBus()).countActiveRuns()).toBe(0);
    closeDb(db3);
  });

  it('reconciles session-less preflight/downloading orphans while preserving reattached running sessions', async () => {
    const dbPath = path.join(makeTmpDir(), 'mixed-reconcile.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());

    const liveSession: ComputeSession = {
      id: 'sess-live-1', name: 'stelaxis-l4-live', providerId: 'stelaxis.provider-colab', hardware: 'L4', status: 'running',
    };
    addRun(orch1, 'orphan-pre', 'preflight');
    addRun(orch1, 'orphan-dl', 'downloading');
    addRun(orch1, 'live-running', 'running', liveSession);
    for (let i = 0; i < 52; i++) addRun(orch1, `done-${i}`, 'completed');
    expect(orch1.countActiveRuns()).toBe(3);
    closeDb(db1);

    const db2 = openDb(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    const reattachedIds: string[] = [];
    orch2.registerReattachHandler('stelaxis.trainer-studio', async (run) => {
      reattachedIds.push(run.id);
    });
    expect(orch2.countActiveRuns()).toBe(3);

    const summary = await orch2.reconcileActiveRuns();
    expect(summary).toEqual({ reattached: 1, orphaned: 2, deferred: 0 });
    expect(reattachedIds).toEqual(['live-running']);
    expect(orch2.getRun('orphan-pre')?.status).toBe('stopped');
    expect(orch2.getRun('orphan-dl')?.status).toBe('stopped');
    expect(orch2.getRun('live-running')?.status).toBe('running');
    expect(orch2.countActiveRuns()).toBe(1);

    orch2.updateRun('live-running', { status: 'completed' });
    expect(orch2.countActiveRuns()).toBe(0);
    closeDb(db2);
  });

  it('maintains exact full-DB active count across 64 concurrent and interleaved state transitions', async () => {
    const dbPath = path.join(makeTmpDir(), 'concurrent-64.db');
    const db1 = openDb(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());
    const expected = new Map<string, RunStatus>();
    const countExpected = (): number => Array.from(expected.values()).filter(isActiveRunStatus).length;
    const applyTransition = (orch: RunOrchestrator, id: string, next: RunStatus): void => {
      const prev = expected.get(id)!;
      const updated = orch.updateRun(id, { status: next });
      const effective = isTerminalRunStatus(prev) && isActiveRunStatus(next) ? prev : next;
      expected.set(id, effective);
      expect(updated?.status).toBe(effective);
      expect(orch.countActiveRuns()).toBe(countExpected());
    };

    for (let i = 0; i < 64; i++) {
      const id = `job-${String(i).padStart(2, '0')}`;
      const status: RunStatus =
        i < 40 ? ACTIVE_RUN_STATUSES[i % ACTIVE_RUN_STATUSES.length]!
          : i < 52 ? 'idle'
            : TERMINAL_RUN_STATUSES[i % TERMINAL_RUN_STATUSES.length]!;
      addRun(orch1, id, status);
      expected.set(id, status);
      expect(orch1.countActiveRuns()).toBe(countExpected());
    }
    expect(orch1.countActiveRuns()).toBe(40);

    await Promise.all(
      Array.from({ length: 64 }, async (_, i) => {
        const id = `job-${String(i).padStart(2, '0')}`;
        const steps: readonly RunStatus[] =
          i < 20 ? ['preflight', 'downloading', 'running', TERMINAL_RUN_STATUSES[i % TERMINAL_RUN_STATUSES.length]!]
            : i < 40 ? ['downloading', 'mounting', 'running', 'cancelling']
              : i < 52 ? ['preflight', 'downloading']
                : ['preflight', 'downloading', 'running'];
        for (const step of steps) {
          await Promise.resolve();
          applyTransition(orch1, id, step);
        }
      }),
    );
    expect(orch1.countActiveRuns()).toBe(32);
    closeDb(db1);

    const db2 = openDb(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    expect(orch2.countActiveRuns()).toBe(32);

    await Promise.all(
      Array.from(expected.entries()).map(async ([id, status], idx) => {
        if (!isActiveRunStatus(status)) return;
        await Promise.resolve();
        applyTransition(orch2, id, idx % 2 === 0 ? 'finishing' : 'downloading');
        await Promise.resolve();
        applyTransition(orch2, id, TERMINAL_RUN_STATUSES[idx % TERMINAL_RUN_STATUSES.length]!);
      }),
    );

    expect(orch2.countActiveRuns()).toBe(0);
    expect(orch2.listRuns({ limit: 100 })).toHaveLength(64);
    closeDb(db2);
  });
});
