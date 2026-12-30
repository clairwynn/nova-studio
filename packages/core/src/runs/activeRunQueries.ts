import {
  ACTIVE_RUN_STATUSES,
  type ComputeSession,
  type RunEventRecord,
  type RunRecord,
  type RunStatus,
} from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase, RunRow } from '../db/database.js';
import { normalizeRunMetrics } from './runMetrics.js';
import type { RunCapabilityKind, RunCapabilityReference } from '../registry/runCapabilityOwnership.js';

const ACTIVE_STATUS_SQL_PLACEHOLDERS = ACTIVE_RUN_STATUSES.map(() => '?').join(',');
const REATTACH_TIMEOUT_MS = 15_000;

export interface ReconcileActiveRunsOptions {
  pluginId?: string;
  references?: readonly RunCapabilityReference[];
  isPluginDisabled?: (id: string) => boolean;
}

export interface ReconcileActiveRunsSummary {
  reattached: number;
  orphaned: number;
  deferred: number;
}

export interface ReconcileActiveRunsDeps {
  reattachHandlers: ReadonlyMap<string, (run: RunRecord) => Promise<void>>;
  appendLog: (runId: string, level: RunEventRecord['level'], message: string) => RunEventRecord;
  updateRun: (id: string, patch: Partial<Pick<RunRecord, 'status' | 'metrics'>>) => RunRecord | null;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapRunRow(row: RunRow): RunRecord {
  return {
    id: row.id,
    pluginId: row.plugin_id,
    kind: row.kind as RunRecord['kind'],
    title: row.title,
    status: row.status as RunStatus,
    providerId: row.provider_id,
    engineId: row.engine_id,
    session: safeJsonParse<ComputeSession | null>(row.session_json, null),
    remoteRunDir: row.remote_run_dir,
    logOffset: row.log_offset,
    config: safeJsonParse<Record<string, unknown>>(row.config_json, {}),
    metrics: normalizeRunMetrics(safeJsonParse<RunRecord['metrics']>(row.metrics_json, {})),
    autoStop: row.auto_stop === 1,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export function countActiveRunsInDb(storage: StelaxisDatabase): number {
  const row = storage.db
    .prepare(`SELECT COUNT(*) AS count FROM runs WHERE status IN (${ACTIVE_STATUS_SQL_PLACEHOLDERS})`)
    .get(...ACTIVE_RUN_STATUSES) as { count: number } | undefined;
  return Number(row?.count ?? 0);
}

export function listActiveRunsForPluginInDb(
  storage: StelaxisDatabase, pluginId: string, references: readonly RunCapabilityReference[] = [],
): RunRecord[] {
  const ids = (kind: RunCapabilityKind) => JSON.stringify([
    pluginId, ...references.filter((ref) => ref.kind === kind).map((ref) => ref.id),
  ]);
  const compute = ids('compute');
  const rows = storage.db
    .prepare(
      `SELECT * FROM runs
       WHERE status IN (${ACTIVE_STATUS_SQL_PLACEHOLDERS})
         AND (plugin_id = ?
           OR provider_id IN (SELECT value FROM json_each(?))
           OR engine_id IN (SELECT value FROM json_each(?))
           OR CASE WHEN json_valid(session_json) THEN json_extract(session_json, '$.providerId') END IN (SELECT value FROM json_each(?))
           OR CASE WHEN json_valid(config_json) THEN json_extract(config_json, '$.__stelaxisStorageProviderId') END IN (SELECT value FROM json_each(?))
           OR CASE WHEN json_valid(config_json) THEN json_extract(config_json, '$.datasetProviderId') END IN (SELECT value FROM json_each(?)))
       ORDER BY started_at DESC`,
    )
    .all(...ACTIVE_RUN_STATUSES, pluginId, compute, ids('engine'), compute, ids('storage'), ids('dataset')) as unknown as RunRow[];
  return rows.map((row) => mapRunRow(row));
}

export async function reconcileActiveRunsInDb(
  storage: StelaxisDatabase,
  deps: ReconcileActiveRunsDeps,
  opts?: ReconcileActiveRunsOptions,
): Promise<ReconcileActiveRunsSummary> {
  const activeRuns = opts?.pluginId
    ? listActiveRunsForPluginInDb(storage, opts.pluginId, opts.references)
    : (
        storage.db
          .prepare(`SELECT * FROM runs WHERE status IN (${ACTIVE_STATUS_SQL_PLACEHOLDERS})`)
          .all(...ACTIVE_RUN_STATUSES) as unknown as RunRow[]
      ).map((row) => mapRunRow(row));

  let reattached = 0;
  let orphaned = 0;
  let deferred = 0;
  // A previous asynchronous handler may have paused this job or moved it to a different session.
  const probe = storage.db.prepare('SELECT status, session_json, remote_run_dir, config_json FROM runs WHERE id = ?');
  for (const run of activeRuns) {
    const stillCurrent = (): boolean => {
      const state = probe.get(run.id);
      if (!state || state.status !== run.status || state.remote_run_dir !== run.remoteRunDir) return false;
      const config = safeJsonParse<Record<string, unknown>>(
        typeof state.config_json === 'string' ? state.config_json : null, {},
      );
      if (config.launchAttempt !== run.config.launchAttempt || config.launchPending !== run.config.launchPending) return false;
      const session = safeJsonParse<ComputeSession | null>(
        typeof state.session_json === 'string' ? state.session_json : null, null,
      );
      return session?.id === run.session?.id && session?.name === run.session?.name &&
        session?.providerId === run.session?.providerId && session?.accountId === run.session?.accountId &&
        session?.endpoint === run.session?.endpoint && session?.startedAt === run.session?.startedAt;
    };
    if (!stillCurrent()) continue;
    const isDepDisabled =
      Boolean(opts?.isPluginDisabled?.(run.pluginId)) ||
      Boolean(run.providerId && opts?.isPluginDisabled?.(run.providerId)) ||
      Boolean(run.engineId && opts?.isPluginDisabled?.(run.engineId));

    const launchPending = run.kind === 'train' && run.config.launchPending === true;
    if ((run.status === 'running' || launchPending) && run.session && isDepDisabled) {
      deps.appendLog(
        run.id,
        'warn',
        '[*] 所属插件或依赖算力/引擎当前处于停用状态，已保留运行记录，待重新启用后自动重附着',
      );
      deferred++;
      continue;
    }

    const handler = deps.reattachHandlers.get(run.pluginId);
    if (handler && run.session) {
      try {
        const handled = await new Promise<boolean>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('重附着探测超时（15s）')), REATTACH_TIMEOUT_MS);
          Promise.resolve()
            .then(async () => {
              if (!stillCurrent()) return false;
              await handler(run);
              return true;
            })
            .then(
              (called) => {
                clearTimeout(timer);
                resolve(called);
              },
              (err) => {
                clearTimeout(timer);
                reject(err);
              },
            );
        });
        if (handled) reattached++;
        continue;
      } catch (err) {
        if (!stillCurrent()) continue;
        const msg = err instanceof Error ? err.message : String(err);
        deps.appendLog(run.id, 'warn', `重启恢复重附着失败：${msg}`);
      }
    }
    if (!stillCurrent()) continue;
    // The remote launch may have succeeded even when its acknowledgement was lost.
    if (launchPending) {
      deps.appendLog(run.id, 'warn', '训练启动结果待核对，已保留原任务和会话。请接回原会话确认。');
      deferred++;
      continue;
    }
    deps.updateRun(run.id, {
      status: 'stopped',
      metrics: { message: '服务重启后未检测到可续接的云端会话，已标记为已停止' },
    });
    orphaned++;
  }
  return { reattached, orphaned, deferred };
}
