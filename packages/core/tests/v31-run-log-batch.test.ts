import { expect, it, vi } from 'vitest';
import { StelaxisDatabase } from '../src/db/database.js';
import { EventBus } from '../src/events/eventBus.js';
import { RunOrchestrator } from '../src/runs/runOrchestrator.js';

it('writes batches in sequence, flushes before completion and returns the final row IDs', () => {
  const db = new StelaxisDatabase(':memory:');
  const bus = new EventBus();
  const observed: number[] = [];
  bus.on('run.log', ({ entry }) => observed.push(entry.id));
  const runs = new RunOrchestrator(db, bus, true);
  try {
    db.db.prepare(`INSERT INTO runs (id, plugin_id,kind,title,status,provider_id,started_at,updated_at)
      VALUES ('batch','offline.fixture','train','Offline','running','offline.provider',1,1)`).run();
    const expected = Array.from({ length: 51 }, (_, i) => runs.appendLog('batch', 'info', String(i)));
    expect(observed).toEqual(expected.slice(0, 50).map(x => x.id));
    runs.updateRun('batch', { status: 'completed' });
    expect(observed).toEqual(expected.map(x => x.id));
    expect(runs.listLogs('batch')).toEqual(expected);
  } finally {
    runs.flushLogs();
    db.close();
  }
});

it('retries a buffered write after temporary SQLite contention without duplicating it', () => {
  vi.useFakeTimers();
  const db = new StelaxisDatabase(':memory:');
  const bus = new EventBus();
  const observed: number[] = [];
  bus.on('run.log', ({ entry }) => observed.push(entry.id));
  const runs = new RunOrchestrator(db, bus, true);
  try {
    db.db.prepare(`INSERT INTO runs (id, plugin_id,kind,title,status,provider_id,started_at,updated_at)
      VALUES ('batch','offline.fixture','train','Offline','running','offline.provider',1,1)`).run();
    const record = runs.appendLog('batch', 'info', 'fixture');
    const exec = vi.spyOn(db.db, 'exec').mockImplementationOnce(() => {
      throw Object.assign(new Error('Fixture SQLite lock'), { errcode: 5 });
    });
    vi.advanceTimersByTime(100);
    expect(observed).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(observed).toEqual([record.id]);
    expect(runs.listLogs('batch')).toEqual([record]);
    exec.mockRestore();
  } finally {
    runs.flushLogs();
    db.close();
    vi.useRealTimers();
  }
});
