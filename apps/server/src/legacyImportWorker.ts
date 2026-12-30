import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { assertSeparateDatabase, LegacyDatabaseOverlapError, LegacyRunHistory, type LegacyImportResult } from '@stelaxis/core';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export interface LegacyImportPaths { source: string; destination: string }
const unavailable = (): LegacyImportResult => ({ status: 'unavailable', runs: 0, events: 0 });

export async function runLegacyImport(input: unknown): Promise<LegacyImportResult> {
  if (!input || typeof input !== 'object' || !('source' in input) || !('destination' in input) ||
      typeof input.source !== 'string' || typeof input.destination !== 'string' ||
      !input.source || !input.destination || input.destination === ':memory:') return unavailable();
  try {
    assertSeparateDatabase(input.destination, input.source);
    const db = new DatabaseSync(input.destination, { allowExtension: false });
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF');
      return await new LegacyRunHistory({ db, dbPath: input.destination }).importInBackground(input.source);
    } finally { db.close(); }
  } catch (error) {
    return error instanceof LegacyDatabaseOverlapError ? { status: 'same_file', runs: 0, events: 0 } : unavailable();
  }
}

function parseResult(input: unknown): LegacyImportResult {
  if (!input || typeof input !== 'object') return unavailable();
  const { status, runs, events, orphanEvents } = input as Partial<LegacyImportResult>;
  if (status !== 'imported' && status !== 'already_imported' && status !== 'unavailable' &&
      status !== 'missing' && status !== 'same_file') return unavailable();
  if (typeof runs !== 'number' || typeof events !== 'number' ||
      !Number.isSafeInteger(runs) || runs < 0 || !Number.isSafeInteger(events) || events < 0) return unavailable();
  return { status, runs, events, ...(typeof orphanEvents === 'number' && Number.isSafeInteger(orphanEvents) &&
    orphanEvents > 0 ? { orphanEvents } : {}) };
}

export function legacyImportInWorker(entry: URL, paths: LegacyImportPaths): Promise<LegacyImportResult> {
  return new Promise(resolve => {
    const worker = new Worker(entry, { workerData: paths });
    let result: LegacyImportResult | undefined;
    worker.once('message', (data: unknown) => { result = parseResult(data); });
    worker.once('error', () => { result = unavailable(); });
    worker.once('exit', code => resolve(code === 0 && result ? result : unavailable()));
  });
}
