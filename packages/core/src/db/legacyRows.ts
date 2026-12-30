import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import { redactSensitiveText } from '../plugins/lifecycleError.js';
import { LEGACY_PREFIX } from '../runs/legacyIdentity.js';

type Row = Record<string, SQLOutputValue>;
export interface LegacyRunRecord extends RunRecord {
  readonly legacyReadOnly: true;
  readonly legacyStatus: string;
}

function text(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('旧版数据字段格式异常');
  return redactSensitiveText(raw).replaceAll('[REDACTED]', '__REDACTED__');
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('旧版历史数字格式异常');
  return value;
}

function eventLevel(value: unknown): RunEventRecord['level'] {
  return value === 'warn' || value === 'error' || value === 'metric' ? value : 'info';
}

function safeMetrics(raw: unknown): RunRecord['metrics'] {
  if (typeof raw !== 'string') return {};
  let source: unknown;
  try { source = JSON.parse(raw); } catch { return {}; }
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const metrics = source as Record<string, unknown>;
  const next: RunRecord['metrics'] = {};
  for (const key of ['step', 'totalSteps', 'loss'] as const) {
    const value = metrics[key];
    if (typeof value === 'number' && Number.isFinite(value)) next[key] = value;
  }
  for (const key of ['localOutputPath', 'driveOutputPath'] as const) {
    const value = metrics[key];
    if (typeof value === 'string' && value) next[key] = text(value);
  }
  return next;
}

export function readHistoryRow(row: Row): LegacyRunRecord {
  const original = text(row.original_status);
  return {
    id: LEGACY_PREFIX + integer(row.id), legacyReadOnly: true, legacyStatus: original,
    status: original === 'completed' || original === 'failed' ? original : 'stopped',
    pluginId: text(row.plugin_id), kind: text(row.kind), title: text(row.title), providerId: text(row.provider_id),
    engineId: row.engine_id === null ? null : text(row.engine_id), session: null, remoteRunDir: null,
    config: {}, metrics: safeMetrics(row.metrics_json), autoStop: false, logOffset: 0,
    startedAt: integer(row.started_at), updatedAt: integer(row.updated_at),
    finishedAt: row.finished_at === null ? null : integer(row.finished_at),
  };
}

export function readHistoryLog(row: Row): RunEventRecord {
  return {
    id: integer(row.id), runId: LEGACY_PREFIX + integer(row.run_id), seq: integer(row.seq),
    level: eventLevel(row.level), message: text(row.message),
    step: row.step === null ? null : integer(row.step),
    loss: typeof row.loss === 'number' && Number.isFinite(row.loss) ? row.loss : null,
    createdAt: integer(row.created_at),
  };
}

// Only copy display fields. Never import a previous session, credentials, launch parameters or settings.
export function copyHistoryRows(source: DatabaseSync, target: DatabaseSync): { runs: number; events: number; orphanEvents?: number } {
  const readRuns = source.prepare(`SELECT id, plugin_id, kind, title, status, provider_id, engine_id, metrics_json,
    started_at, updated_at, finished_at FROM runs`);
  const readEvents = source.prepare(`SELECT run_id, seq, level, message, step, loss, created_at
    FROM run_events ORDER BY run_id, seq, id`);
  const insertRun = target.prepare(`INSERT INTO legacy_history_runs (plugin_id, kind, title, original_status,
    provider_id, engine_id, metrics_json, started_at, updated_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertEvent = target.prepare(`INSERT INTO legacy_history_events (run_id, seq, level, message, step, loss, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const runIds = new Map<string, number | bigint>();
  let orphanEvents = 0;
  let runs = 0;
  let events = 0;
  for (const row of readRuns.iterate()) {
    if (typeof row.id !== 'string' || !row.id) throw new Error('旧版历史标识无效');
    const imported = insertRun.run(
      text(row.plugin_id), text(row.kind), text(row.title), text(row.status), text(row.provider_id),
      row.engine_id === null ? null : text(row.engine_id), JSON.stringify(safeMetrics(row.metrics_json)),
      integer(row.started_at), integer(row.updated_at), row.finished_at === null ? null : integer(row.finished_at),
    );
    runIds.set(row.id, imported.lastInsertRowid);
    runs++;
  }
  for (const event of readEvents.iterate()) {
    const importedId = typeof event.run_id === 'string' ? runIds.get(event.run_id) : undefined;
    if (importedId === undefined) { orphanEvents++; continue; }
    insertEvent.run(
        importedId, integer(event.seq), eventLevel(event.level), text(event.message),
        event.step === null ? null : integer(event.step),
        typeof event.loss === 'number' && Number.isFinite(event.loss) ? event.loss : null,
        integer(event.created_at),
      );
    events++;
  }
  return { runs, events, ...(orphanEvents ? { orphanEvents } : {}) };
}
