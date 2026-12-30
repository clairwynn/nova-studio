import {
  ACTIVE_RUN_STATUSES, isTerminalRunStatus,
  type ComputeSession, type Disposable,
  type RunEventRecord,
  type RunOrchestratorPort,
  type RunRecord,
  type SessionLockOwner,
} from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase, RunRow } from '../db/database.js';
import type { EventBus } from '../events/eventBus.js';
import {
  countActiveRunsInDb,
  listActiveRunsForPluginInDb,
  mapRunRow,
  reconcileActiveRunsInDb,
  type ReconcileActiveRunsOptions,
  type ReconcileActiveRunsSummary,
} from './activeRunQueries.js';
import { mergeRunMetrics, normalizeRunMetrics } from './runMetrics.js';
import { assertLiveRun } from './legacyIdentity.js';
import { inspectSessionReleaseState, sessionReleaseHold } from './sessionRelease.js';
import { SessionLocks } from './sessionLocks.js';
import type { RunCapabilityReference } from '../registry/runCapabilityOwnership.js';

import { RunLogs } from './runLogs.js';

export class RunOrchestrator implements RunOrchestratorPort {
  private readonly sessions: SessionLocks;
  private globalGrabOwner: string | null = null;
  private readonly reattachHandlers = new Map<string, (run: RunRecord) => Promise<void>>();
  private readonly logs: RunLogs;

  constructor(
    private readonly storage: StelaxisDatabase,
    private readonly events: EventBus,
    batchLogs = false,
  ) {
    this.sessions = SessionLocks.forHost(storage);
    this.logs = new RunLogs(storage, events, batchLogs);
  }

  createRun(
    input: Omit<RunRecord, 'startedAt' | 'updatedAt' | 'finishedAt' | 'logOffset'>,
  ): RunRecord {
    assertLiveRun(input.id, input.legacyReadOnly);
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
        JSON.stringify(normalizeRunMetrics(input.metrics)),
        input.autoStop ? 1 : 0,
        now,
        now,
      );
    const created = this.getRun(input.id)!;
    this.events.emit({ type: 'run.updated', run: created });
    return created;
  }

  getRun(id: string): RunRecord | null {
    const row = this.storage.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? mapRunRow(row) : null;
  }

  listRuns(filter?: { kind?: RunRecord['kind']; pluginId?: string; limit?: number; activeOnly?: boolean }): RunRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.activeOnly) {
      where.push('status IN (' + ACTIVE_RUN_STATUSES.map(() => '?').join(',') + ')');
      params.push(...ACTIVE_RUN_STATUSES);
    }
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
    return rows.map((r) => mapRunRow(r));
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
    assertLiveRun(id);
    const existing = this.getRun(id);
    if (!existing) return null;
    const now = Date.now();
    const nextStatus = patch.status ?? existing.status;
    // Only an explicit restart may reopen a terminal run. A stale event cannot reclaim a session.
    if (isTerminalRunStatus(existing.status) && !isTerminalRunStatus(nextStatus) &&
        (nextStatus === 'paused' || patch.finishedAt !== null)) return existing;
    if (isTerminalRunStatus(nextStatus)) this.logs.finish(id);
    const nextSession = patch.session !== undefined ? patch.session : existing.session;
    const nextRemoteDir = patch.remoteRunDir !== undefined ? patch.remoteRunDir : existing.remoteRunDir;
    const nextLogOffset = patch.logOffset !== undefined ? patch.logOffset : existing.logOffset;
    const nextConfig = patch.config ? { ...existing.config, ...patch.config } : existing.config;
    const nextMetrics = patch.metrics ? mergeRunMetrics(existing.metrics, patch.metrics) : existing.metrics;
    const nextFinished = isTerminalRunStatus(nextStatus) ? patch.finishedAt ?? existing.finishedAt ?? now : null;

    const saved = this.storage.db
      .prepare(
        `UPDATE runs SET
           status = ?, session_json = ?, remote_run_dir = ?, log_offset = ?,
           config_json = ?, metrics_json = ?, updated_at = ?, finished_at = ?
         WHERE id = ? RETURNING *`,
      )
      .get(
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

    if (!saved) return null;
    if (isTerminalRunStatus(nextStatus)) {
      if (!isTerminalRunStatus(existing.status)) this.sessions.releaseOwner(id);
    } else if (nextStatus === 'paused' && (!nextSession || nextSession.status === 'stopped') &&
        (existing.status !== 'paused' || (existing.session && existing.session.status !== 'stopped'))) {
      this.sessions.releaseOwner(id);
    }

    const updated = mapRunRow(saved as unknown as RunRow);
    this.events.emit({ type: 'run.updated', run: updated });
    return updated;
  }

  appendLog(
    runId: string, level: RunEventRecord['level'], message: string, metric?: { step?: number; loss?: number },
  ): RunEventRecord {
    return this.logs.append(runId, level, message, metric);
  }

  listLogs(runId: string, opts?: { sinceSeq?: number; limit?: number; tail?: boolean }) {
    return this.logs.listLogs(runId, opts);
  }

  flushLogs(): void { this.logs.flush(); }

  acquireSessionLock(sessionKey: string, ownerRunId: string, label: string): Disposable | null {
    return this.sessions.acquire(sessionKey, ownerRunId, label);
  }

  getSessionLockOwner(sessionKey: string): SessionLockOwner | null { return this.sessions.owner(sessionKey); }

  getSessionReleaseHold(session: ComputeSession, ignoreLockOwnerId?: string) {
    return sessionReleaseHold(this.storage, this.sessions, session, ignoreLockOwnerId);
  }

  inspectSessionReleaseState(session: ComputeSession, ignoreLockOwnerId?: string) {
    return inspectSessionReleaseState(this.storage, this.sessions, session, ignoreLockOwnerId);
  }

  acquireGlobalGrabLock(ownerId: string): Disposable | null {
    assertLiveRun(ownerId);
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

  countActiveRuns(): number { return countActiveRunsInDb(this.storage); }

  listActiveRunsForPlugin(pluginId: string, references?: readonly RunCapabilityReference[]): RunRecord[] {
    return listActiveRunsForPluginInDb(this.storage, pluginId, references);
  }

  reconcileActiveRuns(opts?: ReconcileActiveRunsOptions): Promise<ReconcileActiveRunsSummary> {
    return reconcileActiveRunsInDb(
      this.storage,
      {
        reattachHandlers: this.reattachHandlers,
        appendLog: (runId, level, message) => this.appendLog(runId, level, message),
        updateRun: (id, patch) => this.updateRun(id, patch),
      },
      opts,
    );
  }
}
