import type {
  ComputeSession,
  Disposable,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  RunStatus,
} from '@nova/plugin-sdk';
import type { NovaDatabase, RunEventRow, RunRow } from '../db/database.js';
import type { EventBus } from '../events/eventBus.js';

const ACTIVE_STATUSES: ReadonlySet<RunStatus> = new Set([
  'grabbing',
  'mounting',
  'awaiting_auth',
  'uploading',
  'installing',
  'running',
  'finishing',
  'cancelling',
]);

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(['completed', 'stopped', 'failed']);
const MAX_EVENTS_PER_RUN = 5000;
const REATTACH_TIMEOUT_MS = 15_000;

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class RunOrchestrator implements RunOrchestratorPort {
  private globalGrabOwner: string | null = null;
  private readonly reattachHandlers = new Map<string, (run: RunRecord) => Promise<void>>();
  private readonly seqCounter = new Map<string, number>();

  constructor(
    private readonly storage: NovaDatabase,
    private readonly events: EventBus,
  ) {}

  createRun(
    input: Omit<RunRecord, 'startedAt' | 'updatedAt' | 'finishedAt' | 'logOffset'>,
  ): RunRecord {
    const now = Date.now();
    this.storage.db
      .prepare(
        `INSERT INTO runs (
           id, plugin_id, kind, title, status, provider_id, engine_id,
           session_json, remote_run_dir, log_offset, config_json, metrics_json,
           auto_stop, started_at, updated_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.id,
        input.pluginId,
        input.kind,
        input.title,
        input.status,
        input.providerId,
        input.engineId ?? null,
        input.session ? JSON.stringify(input.session) : null,
        input.remoteRunDir ?? null,
        JSON.stringify(input.config ?? {}),
        JSON.stringify(input.metrics ?? {}),
        input.autoStop ? 1 : 0,
        now,
        now,
      );
    this.seqCounter.set(input.id, 0);
    const created = this.getRun(input.id)!;
    this.events.emit({ type: 'run.updated', run: created });
    return created;
  }

  getRun(id: string): RunRecord | null {
    const row = this.storage.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? this.mapRunRow(row) : null;
  }

  listRuns(filter?: { kind?: RunRecord['kind']; pluginId?: string; limit?: number }): RunRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.kind) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter?.pluginId) {
      where.push('plugin_id = ?');
      params.push(filter.pluginId);
    }
    const rawLimit = typeof filter?.limit === 'number' && Number.isFinite(filter.limit) ? filter.limit : 50;
    const limit = Math.min(Math.max(Math.round(rawLimit), 1), 200);
    const sql = `SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC LIMIT ?`;
    params.push(limit);
    const rows = this.storage.db.prepare(sql).all(...params) as unknown as RunRow[];
    return rows.map((r) => this.mapRunRow(r));
  }

  updateRun(
    id: string,
    patch: Partial<
      Pick<
        RunRecord,
        'status' | 'session' | 'remoteRunDir' | 'logOffset' | 'config' | 'metrics' | 'finishedAt'
      >
    >,
  ): RunRecord | null {
    const existing = this.getRun(id);
    if (!existing) return null;
    const now = Date.now();
    // Prevent terminal runs from regressing back to an active state unless finishedAt is explicitly cleared
    const requestedStatus = patch.status ?? existing.status;
    const nextStatus =
      TERMINAL_STATUSES.has(existing.status) && ACTIVE_STATUSES.has(requestedStatus) && patch.finishedAt !== null
        ? existing.status
        : requestedStatus;
    const nextSession = patch.session !== undefined ? patch.session : existing.session;
    const nextRemoteDir = patch.remoteRunDir !== undefined ? patch.remoteRunDir : existing.remoteRunDir;
    const nextLogOffset = patch.logOffset !== undefined ? patch.logOffset : existing.logOffset;
    const nextConfig = patch.config ? { ...existing.config, ...patch.config } : existing.config;
    const nextMetrics = patch.metrics ? { ...existing.metrics, ...patch.metrics } : existing.metrics;
    const nextFinished =
      patch.finishedAt !== undefined
        ? patch.finishedAt
        : !ACTIVE_STATUSES.has(nextStatus) && existing.finishedAt === null
          ? now
          : existing.finishedAt;

    this.storage.db
      .prepare(
        `UPDATE runs SET
           status = ?, session_json = ?, remote_run_dir = ?, log_offset = ?,
           config_json = ?, metrics_json = ?, updated_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        nextStatus,
        nextSession ? JSON.stringify(nextSession) : null,
        nextRemoteDir ?? null,
        nextLogOffset,
        JSON.stringify(nextConfig),
        JSON.stringify(nextMetrics),
        now,
        nextFinished,
        id,
      );

    if (TERMINAL_STATUSES.has(nextStatus)) {
      this.seqCounter.delete(id);
    }

    const updated = this.getRun(id)!;
    this.events.emit({ type: 'run.updated', run: updated });
    return updated;
  }

  appendLog(
    runId: string,
    level: RunEventRecord['level'],
    message: string,
    metric?: { step?: number; loss?: number },
  ): RunEventRecord {
    const now = Date.now();
    const exists = this.storage.db.prepare('SELECT 1 FROM runs WHERE id = ?').get(runId);
    if (!exists) {
      return {
        id: 0,
        runId,
        seq: 0,
        level,
        message,
        step: metric?.step ?? null,
        loss: metric?.loss ?? null,
        createdAt: now,
      };
    }

    let seq = this.seqCounter.get(runId);
    if (seq === undefined) {
      const row = this.storage.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM run_events WHERE run_id = ?')
        .get(runId) as { max_seq: number } | undefined;
      seq = row?.max_seq ?? 0;
    }
    seq += 1;
    this.seqCounter.set(runId, seq);

    const res = this.storage.db
      .prepare(
        `INSERT INTO run_events (run_id, seq, level, message, step, loss, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(runId, seq, level, message, metric?.step ?? null, metric?.loss ?? null, now);

    // Periodically prune old log events for long-running jobs so SQLite stays compact
    if (seq > MAX_EVENTS_PER_RUN && seq % 250 === 0) {
      this.storage.db
        .prepare('DELETE FROM run_events WHERE run_id = ? AND seq <= ?')
        .run(runId, seq - MAX_EVENTS_PER_RUN);
    }

    const entry: RunEventRecord = {
      id: Number(res.lastInsertRowid),
      runId,
      seq,
      level,
      message,
      step: metric?.step ?? null,
      loss: metric?.loss ?? null,
      createdAt: now,
    };
    this.events.emit({ type: 'run.log', runId, entry });
    return entry;
  }

  listLogs(runId: string, opts?: { sinceSeq?: number; limit?: number; tail?: boolean }): RunEventRecord[] {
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

  acquireGlobalGrabLock(ownerId: string): Disposable | null {
    if (this.globalGrabOwner && this.globalGrabOwner !== ownerId) {
      return null;
    }
    this.globalGrabOwner = ownerId;
    return {
      dispose: () => {
        if (this.globalGrabOwner === ownerId) {
          this.globalGrabOwner = null;
        }
      },
    };
  }

  registerReattachHandler(pluginId: string, handler: (run: RunRecord) => Promise<void>): Disposable {
    this.reattachHandlers.set(pluginId, handler);
    return {
      dispose: () => {
        if (this.reattachHandlers.get(pluginId) === handler) {
          this.reattachHandlers.delete(pluginId);
        }
      },
    };
  }

  listActiveRunsForPlugin(pluginId: string): RunRecord[] {
    const rows = this.storage.db
      .prepare(
        `SELECT * FROM runs
         WHERE status IN ('grabbing','mounting','awaiting_auth','uploading','installing','running','finishing','cancelling')
           AND (plugin_id = ? OR provider_id = ? OR engine_id = ?)
         ORDER BY started_at DESC`,
      )
      .all(pluginId, pluginId, pluginId) as unknown as RunRow[];
    return rows.map((r) => this.mapRunRow(r));
  }

  async reconcileActiveRuns(opts?: {
    pluginId?: string;
    isPluginDisabled?: (id: string) => boolean;
  }): Promise<{ reattached: number; orphaned: number; deferred: number }> {
    const rows = opts?.pluginId
      ? (this.storage.db
          .prepare(
            `SELECT * FROM runs
             WHERE status IN ('grabbing','mounting','awaiting_auth','uploading','installing','running','finishing','cancelling')
               AND (plugin_id = ? OR provider_id = ? OR engine_id = ?)`,
          )
          .all(opts.pluginId, opts.pluginId, opts.pluginId) as unknown as RunRow[])
      : (this.storage.db
          .prepare(
            `SELECT * FROM runs WHERE status IN ('grabbing','mounting','awaiting_auth','uploading','installing','running','finishing','cancelling')`,
          )
          .all() as unknown as RunRow[]);

    let reattached = 0;
    let orphaned = 0;
    let deferred = 0;
    for (const row of rows) {
      const run = this.mapRunRow(row);
      const isDepDisabled =
        Boolean(opts?.isPluginDisabled?.(run.pluginId)) ||
        Boolean(run.providerId && opts?.isPluginDisabled?.(run.providerId)) ||
        Boolean(run.engineId && opts?.isPluginDisabled?.(run.engineId));

      if (run.status === 'running' && run.session && isDepDisabled) {
        this.appendLog(
          run.id,
          'warn',
          '[*] 所属插件或依赖算力/引擎当前处于停用状态，已保留运行记录，待重新启用后自动重附着',
        );
        deferred++;
        continue;
      }

      const handler = this.reattachHandlers.get(run.pluginId);
      if (handler && run.session) {
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('重附着探测超时（15s）')), REATTACH_TIMEOUT_MS);
            handler(run).then(
              () => {
                clearTimeout(timer);
                resolve();
              },
              (err) => {
                clearTimeout(timer);
                reject(err);
              },
            );
          });
          reattached++;
          continue;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.appendLog(run.id, 'warn', `重启恢复重附着失败：${msg}`);
        }
      }
      this.updateRun(run.id, {
        status: 'stopped',
        metrics: { message: '服务重启后未检测到可续接的云端会话，已标记为已停止' },
      });
      orphaned++;
    }
    return { reattached, orphaned, deferred };
  }

  private mapRunRow(row: RunRow): RunRecord {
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
      metrics: safeJsonParse<RunRecord['metrics']>(row.metrics_json, {}),
      autoStop: row.auto_stop === 1,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at,
    };
  }
}
