import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { LegacyRunHistory, StelaxisDatabase } from '@stelaxis/core';
import { expect, it } from 'vitest';
import { legacyImportInWorker, runLegacyImport } from '../src/legacyImportWorker.js';

it('imports through a second connection and rejects a source that aliases the live database', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stelaxis-legacy-worker-'));
  const source = path.join(root, 'nova.db');
  const destination = path.join(root, 'stelaxis.db');
  const live = new StelaxisDatabase(destination);
  try {
    const former = new DatabaseSync(source);
    try {
      former.exec(`
        CREATE TABLE runs (id TEXT, plugin_id TEXT, kind TEXT, title TEXT, status TEXT, provider_id TEXT,
          engine_id TEXT, metrics_json TEXT, started_at INTEGER, updated_at INTEGER, finished_at INTEGER);
        CREATE TABLE run_events (id INTEGER, run_id TEXT, seq INTEGER, level TEXT, message TEXT, step INTEGER, loss REAL, created_at INTEGER);
        INSERT INTO runs VALUES ('source','offline.fixture','train','Fixture','completed','offline.provider',NULL,'{}',1,2,2);
        INSERT INTO run_events VALUES (1,'source',1,'info','fixture log',NULL,NULL,2);
      `);
    } finally { former.close(); }
    const alias = path.join(root, 'alias.db');
    await fs.link(destination, alias);
    expect(await runLegacyImport({ destination, source: alias })).toMatchObject({ status: 'same_file' });
    expect(await runLegacyImport({ destination, source })).toEqual({ status: 'imported', runs: 1, events: 1 });
    expect(new LegacyRunHistory(live).listRuns()[0]?.title).toBe('Fixture');

    const worker = path.join(root, 'reply.mjs');
    await fs.writeFile(worker, `import { parentPort, workerData } from 'node:worker_threads';
      if (!workerData.source.endsWith('nova.db')) throw new Error();
      parentPort.postMessage({ status: 'already_imported', runs: 1, events: 1 });`);
    expect(await legacyImportInWorker(pathToFileURL(worker), { destination, source }))
      .toEqual({ status: 'already_imported', runs: 1, events: 1 });
  } finally {
    live.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
