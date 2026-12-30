import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CoreCapabilityRegistry,
  EventBus,
  LegacyRunHistory,
  PluginManager,
  RunOrchestrator,
  StelaxisDatabase,
} from '../src/index.js';
import { clearOrphanPluginSnapshots, snapshotExternalServerRoot } from '../src/plugins/pluginRuntimePath.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Doc 02 core hardening regressions', () => {
  it('creates runs query indexes and reconciles active runs matched via capability references', async () => {
    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const runs = new RunOrchestrator(db, events);
    try {
      const indexes = db.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs'")
        .all()
        .map((row) => String(row.name));
      expect(indexes).toContain('idx_runs_started_at');
      expect(indexes).toContain('idx_runs_kind_plugin_started');

      runs.createRun({
        id: 'alias-run-1',
        pluginId: 'ext.trainer',
        kind: 'train',
        title: 'Alias Compute Run',
        status: 'running',
        providerId: 'ext.compute-alias',
        engineId: null,
        session: {
          id: 'sess-1',
          name: 'gpu-1',
          providerId: 'ext.compute-alias',
          hardware: 'L4',
          status: 'running',
        },
        autoStop: false,
        config: {},
        metrics: {},
      });

      const seen: string[] = [];
      runs.registerReattachHandler('ext.trainer', async (run) => {
        seen.push(run.id);
      });

      // Without references, provider plugin ID alone does not match capability alias.
      const withoutRefs = await runs.reconcileActiveRuns({ pluginId: 'ext.compute-plugin' });
      expect(withoutRefs).toEqual({ reattached: 0, orphaned: 0, deferred: 0 });
      expect(seen).toEqual([]);

      // With references forwarded, alias-matched active run is reconciled and reattached.
      const withRefs = await runs.reconcileActiveRuns({
        pluginId: 'ext.compute-plugin',
        references: [{ kind: 'compute', id: 'ext.compute-alias' }],
      });
      expect(withRefs).toEqual({ reattached: 1, orphaned: 0, deferred: 0 });
      expect(seen).toEqual(['alias-run-1']);
    } finally {
      db.close();
    }
  });

  it('validates registerInterval bounds, skips overlapping in-flight ticks, and disposes cleanly', async () => {
    vi.useFakeTimers();
    const root = tempDir('stelaxis-interval-');
    const pluginDir = path.join(root, 'plugins', 'interval-demo');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'stelaxis.plugin.json'),
      JSON.stringify({
        id: 'ext.interval-demo',
        name: 'Interval Demo',
        version: '1.0.0',
        apiVersion: '3',
        category: 'utility',
        entry: { server: 'server.mjs' },
        contributes: { group: 'system' },
        permissions: [],
      }),
    );

    const stateKey = Symbol.for('stelaxis.test.v31-interval-state');
    let releaseFirst!: () => void;
    const firstTick = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const probe = {
      invalidRejected: [] as string[],
      starts: 0,
      firstTick,
    };
    (globalThis as Record<symbol, unknown>)[stateKey] = probe;

    fs.writeFileSync(
      path.join(pluginDir, 'server.mjs'),
      `const state = globalThis[Symbol.for('stelaxis.test.v31-interval-state')];
export default {
  activate(ctx) {
    for (const bad of [0, 100, 249, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      try {
        ctx.registerInterval(() => {}, bad);
      } catch (err) {
        state.invalidRejected.push(err.name);
      }
    }
    ctx.registerInterval(async () => {
      state.starts += 1;
      if (state.starts === 1) await state.firstTick;
    }, 250);
  },
};`,
    );

    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const registry = new CoreCapabilityRegistry();
    const runs = new RunOrchestrator(db, events);
    const manager = new PluginManager(
      { builtinPluginsDir: path.join(root, 'plugins'), userPluginsDir: path.join(root, 'user'), appDataRoot: root },
      db,
      events,
      registry,
      runs,
    );
    try {
      await manager.discoverAndLoadAll();
      expect(manager.getPlugin('ext.interval-demo')?.status).toBe('active');
      expect(probe.invalidRejected).toEqual(Array(6).fill('RangeError'));

      await vi.advanceTimersByTimeAsync(250);
      expect(probe.starts).toBe(1);
      // While first tick is still in flight, subsequent ticks must be skipped.
      await vi.advanceTimersByTimeAsync(750);
      expect(probe.starts).toBe(1);

      releaseFirst();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(250);
      expect(probe.starts).toBe(2);

      await manager.disablePlugin('ext.interval-demo');
      await vi.advanceTimersByTimeAsync(1000);
      expect(probe.starts).toBe(2);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[stateKey];
      await manager.shutdownAll();
      db.close();
    }
  });

  it('records legacy_history_import_status failed_version and skips repeated snapshot copies', () => {
    const root = tempDir('stelaxis-legacy-status-');
    const oldFile = path.join(root, 'incompatible.db');
    const liveFile = path.join(root, 'live.db');
    const bad = new DatabaseSync(oldFile);
    try {
      bad.exec('CREATE TABLE runs (id TEXT PRIMARY KEY);');
    } finally {
      bad.close();
    }

    const db = new StelaxisDatabase(liveFile, { legacyDbPath: oldFile });
    try {
      const history = new LegacyRunHistory(db);
      const copySpy = vi.spyOn(fs, 'copyFileSync');
      expect(history.importOnce(oldFile)).toEqual({ status: 'unavailable', runs: 0, events: 0 });
      expect(copySpy).toHaveBeenCalledTimes(1);

      const statusRow = db.db
        .prepare('SELECT state, source_stamp FROM legacy_history_import_status WHERE id = 1')
        .get();
      expect(statusRow?.state).toBe('failed_version');
      expect(typeof statusRow?.source_stamp).toBe('string');

      copySpy.mockClear();
      expect(history.importOnce(oldFile)).toEqual({ status: 'unavailable', runs: 0, events: 0 });
      expect(copySpy).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('reuses identical external plugin runtime snapshots and clears orphan directories', async () => {
    const root = tempDir('stelaxis-runtime-snap-');
    const userDir = path.join(root, 'user-plugins');
    const pluginDir = path.join(userDir, 'ext.cached');
    await fsp.mkdir(pluginDir, { recursive: true });
    await fsp.writeFile(path.join(pluginDir, 'server.mjs'), 'export default { activate() {} };\n');

    const orphan = path.join(userDir, `.runtime-${process.pid}-aaaaaaaaaaaaaaaaaaaaaaaa`);
    await fsp.mkdir(orphan, { recursive: true });
    await clearOrphanPluginSnapshots(userDir);
    expect(fs.existsSync(orphan)).toBe(false);

    const first = await snapshotExternalServerRoot(pluginDir, userDir, 'ext.cached');
    const second = await snapshotExternalServerRoot(pluginDir, userDir, 'ext.cached');
    expect(second.root).toBe(first.root);
    await first.dispose();
    expect(fs.existsSync(first.root)).toBe(true);
    await second.dispose();
    expect(fs.existsSync(path.dirname(first.root))).toBe(false);
  });
});
