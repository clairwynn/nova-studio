import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AutomationQueueItem } from '@stelaxis/plugin-sdk';
import { buildQueueItem, createInitialState, normalizeFailureReason, PersistedStateSchema } from './queueSchema.js';
import {
  CONSECUTIVE_FAILURE_LIMIT, CONSECUTIVE_FAILURE_WINDOW_MS, toSdkQueueStatus,
  type CircuitBreakerState, type EnqueueJobInput, type GridComparisonRow, type GridExperimentBatch,
  type GridPreviewResult, type GridSweepRequest, type PersistedWorkflowState,
  type WorkflowQueueCounts, type WorkflowQueueItem,
} from './types.js';

export { normalizeFailureReason };

export class WorkflowQueueStore {
  readonly filePath: string;
  private state: PersistedWorkflowState;

  constructor(
    private readonly dataDir: string,
    private readonly now: () => number = () => Date.now(),
    { deferRecovery = false }: { deferRecovery?: boolean } = {},
  ) {
    this.filePath = path.join(dataDir, 'workflow-queue.json');
    this.state = this.load(!deferRecovery);
  }

  reloadForActivation(): void {
    this.state = this.load(true);
  }

  private load(recover: boolean): PersistedWorkflowState {
    if (recover) fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.filePath)) return createInitialState(this.now());
    try {
      const parsed = PersistedStateSchema.safeParse(JSON.parse(fs.readFileSync(this.filePath, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through to backup + clean state
    }
    if (recover) {
      try { fs.renameSync(this.filePath, `${this.filePath}.corrupt.${this.now()}`); } catch { /* ignore */ }
    }
    return createInitialState(this.now());
  }

  persist(): void {
    this.state.updatedAt = this.now();
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      try { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  }

  getState(): PersistedWorkflowState { return structuredClone(this.state); }

  getItem(id: string): WorkflowQueueItem | null {
    const found = this.state.items.find((item) => item.id === id);
    return found ? structuredClone(found) : null;
  }

  findItemByRunId(runId: string): WorkflowQueueItem | null {
    const found = this.state.items.find((i) => i.activeRunId === runId) ?? this.state.items.find((i) => i.runHistoryIds.includes(runId));
    return found ? structuredClone(found) : null;
  }

  findItemByDispatchKey(key: string): WorkflowQueueItem | null {
    const found = this.state.items.find((item) => item.pendingDispatchKey === key);
    return found ? structuredClone(found) : null;
  }

  listItems(): WorkflowQueueItem[] { return this.state.items.map((item) => structuredClone(item)); }

  listRunningItems(): WorkflowQueueItem[] {
    return this.state.items.filter((item) => item.status === 'running').map((item) => structuredClone(item));
  }

  listInFlightItems(): WorkflowQueueItem[] {
    return this.state.items
      .filter((item) => item.status === 'running' || item.status === 'dispatching' || item.status === 'cancelling')
      .map((item) => structuredClone(item));
  }

  hasUnconfirmedDispatch(): boolean {
    return this.state.items.some((i) => i.pendingDispatchKey !== null && !['completed', 'failed', 'cancelled'].includes(i.status));
  }

  listUnconfirmedItems(): WorkflowQueueItem[] {
    return this.state.items
      .filter((i) => i.pendingDispatchKey !== null && (i.status === 'dispatching' || i.status === 'paused'))
      .map((i) => structuredClone(i));
  }

  listSdkQueue(): AutomationQueueItem[] {
    return this.state.items.map((item) => ({
      id: item.id, title: item.title, status: toSdkQueueStatus(item.status), createdAt: item.createdAt,
    }));
  }

  getBatch(batchId: string): GridExperimentBatch | null {
    const found = this.state.batches.find((b) => b.id === batchId);
    return found ? structuredClone(found) : null;
  }

  getBatchSpentCu(batchId: string): number {
    return this.state.items.filter((i) => i.batchId === batchId).reduce((sum, i) => sum + i.spentCu, 0);
  }

  getCounts(): WorkflowQueueCounts {
    const counts: WorkflowQueueCounts = { running: 0, queued: 0, paused: 0, completed: 0, failed: 0, cancelled: 0, total: this.state.items.length };
    for (const item of this.state.items) {
      if (item.status === 'running' || item.status === 'dispatching' || item.status === 'cancelling') counts.running += 1;
      else if (item.status === 'paused') counts.paused += 1;
      else if (item.status === 'completed') counts.completed += 1;
      else if (item.status === 'failed') counts.failed += 1;
      else if (item.status === 'cancelled') counts.cancelled += 1;
      else counts.queued += 1;
    }
    return counts;
  }

  buildComparisons(): GridComparisonRow[] {
    return this.state.items
      .filter((item) => item.batchId !== null || item.gridParams !== null)
      .map((item) => ({
        queueId: item.id, batchId: item.batchId ?? 'single', title: item.title, status: item.status,
        learningRate: item.gridParams?.learningRate ?? null, loraRank: item.gridParams?.loraRank ?? null,
        steps: item.gridParams?.steps ?? null, finalLoss: item.metrics.finalLoss ?? null,
        durationSec: item.metrics.durationSec ?? null, samplePreviewUrl: item.metrics.samplePreviewUrl ?? null,
        runId: item.activeRunId ?? item.runHistoryIds[item.runHistoryIds.length - 1] ?? null, spentCu: item.spentCu,
        ...(item.metrics.diagnosticCode ? { diagnosticCode: item.metrics.diagnosticCode } : {}),
      }));
  }

  enqueueItem(input: EnqueueJobInput, defaultAutoRelay: boolean): WorkflowQueueItem {
    const item = buildQueueItem(input, { paused: this.state.paused, defaultAutoRelay, now: this.now() });
    this.state.items.push(item);
    this.persist();
    return structuredClone(item);
  }

  enqueueGridBatch(
    preview: GridPreviewResult,
    req: GridSweepRequest,
    defaultAutoRelay: boolean,
  ): { batch: GridExperimentBatch; items: WorkflowQueueItem[] } {
    const ts = this.now();
    const created: WorkflowQueueItem[] = [];
    for (const exp of preview.items) {
      const item = buildQueueItem(
        {
          kind: 'train_grid_sweep', title: exp.title, payload: exp.payload,
          scheduleAt: req.scheduleAt ?? null, autoRelayOnDisconnect: req.autoRelayOnDisconnect,
          autoSwitchAccountOnLowCu: req.autoSwitchAccountOnLowCu, notifyOnFinish: req.notifyOnFinish,
          estimatedCu: exp.estimatedCu, batchId: preview.batchId,
          gridParams: { learningRate: exp.learningRate, loraRank: exp.loraRank, steps: exp.steps },
        },
        { paused: this.state.paused, defaultAutoRelay, now: ts },
      );
      this.state.items.push(item);
      created.push(item);
    }
    const batch: GridExperimentBatch = {
      id: preview.batchId, name: preview.batchName, createdAt: ts, itemIds: created.map((i) => i.id),
      totalCombinations: preview.totalCombinations, maxTotalCuBudget: preview.maxTotalCuBudget,
      estimatedTotalCu: preview.estimatedTotalCu,
    };
    this.state.batches.push(batch);
    this.persist();
    return { batch: structuredClone(batch), items: created.map((i) => structuredClone(i)) };
  }

  mutateItem(id: string, updater: (item: WorkflowQueueItem) => void): WorkflowQueueItem | null {
    const target = this.state.items.find((item) => item.id === id);
    if (!target) return null;
    updater(target);
    target.updatedAt = this.now();
    this.persist();
    return structuredClone(target);
  }

  pauseAll(reason: string): void {
    const ts = this.now();
    this.state.paused = true;
    this.state.pauseReason = reason;
    for (const item of this.state.items) {
      if (item.status === 'queued' || item.status === 'waiting_schedule' || item.status === 'relay_pending') {
        item.status = 'paused';
        item.updatedAt = ts;
      }
    }
    this.persist();
  }

  resumeAll(resetCircuitBreaker = true): void {
    const ts = this.now();
    this.state.paused = false;
    this.state.pauseReason = null;
    if (resetCircuitBreaker) {
      this.state.circuitBreaker = { tripped: false, reason: null, trippedAt: null, recentFailures: [] };
    }
    for (const item of this.state.items) {
      if (item.status === 'paused' && item.pendingDispatchKey === null) {
        item.status = item.scheduleAt !== null && item.scheduleAt > ts ? 'waiting_schedule' : 'queued';
        item.blockedReason = null;
        item.updatedAt = ts;
      }
    }
    this.persist();
  }

  prioritizeItem(id: string): WorkflowQueueItem | null {
    const target = this.state.items.find((item) => item.id === id);
    if (!target) return null;
    target.priority = this.state.items.reduce((max, item) => Math.max(max, item.priority), 0) + 1;
    target.updatedAt = this.now();
    this.persist();
    return structuredClone(target);
  }

  settleRunSpend(queueId: string, runId: string, delta: number): boolean {
    const target = this.state.items.find((i) => i.id === queueId);
    if (!target || target.settledRunIds.includes(runId) || !Number.isFinite(delta) || delta <= 0) return false;
    target.settledRunIds.push(runId);
    this.state.totalSpentCu = Number((this.state.totalSpentCu + delta).toFixed(4));
    target.spentCu = Number((target.spentCu + delta).toFixed(4));
    target.metrics.spentCu = target.spentCu;
    target.updatedAt = this.now();
    this.persist();
    return true;
  }

  addSpentCu(delta: number, queueId?: string): number {
    if (!Number.isFinite(delta) || delta <= 0) return this.state.totalSpentCu;
    this.state.totalSpentCu = Number((this.state.totalSpentCu + delta).toFixed(4));
    if (queueId) {
      const target = this.state.items.find((i) => i.id === queueId);
      if (target) {
        target.spentCu = Number((target.spentCu + delta).toFixed(4));
        target.metrics.spentCu = target.spentCu;
        target.updatedAt = this.now();
      }
    }
    this.persist();
    return this.state.totalSpentCu;
  }

  resetRecentFailures(): void {
    if (this.state.circuitBreaker.recentFailures.length === 0) return;
    this.state.circuitBreaker.recentFailures = [];
    this.persist();
  }

  recordFailureAndCheckBreaker(reason: string, queueId: string): CircuitBreakerState {
    const ts = this.now();
    const norm = normalizeFailureReason(reason || 'unknown error');
    const list = this.state.circuitBreaker.recentFailures;
    const prev = list[list.length - 1];
    const nextRecord = { reason, normalizedReason: norm, at: ts, queueId };
    if (prev && prev.normalizedReason === norm && ts - prev.at <= CONSECUTIVE_FAILURE_WINDOW_MS) {
      const kept = [
        ...list.filter((r) => r.normalizedReason === norm && ts - r.at <= CONSECUTIVE_FAILURE_WINDOW_MS),
        nextRecord,
      ];
      this.state.circuitBreaker.recentFailures = kept;
      if (kept.length >= CONSECUTIVE_FAILURE_LIMIT) {
        this.state.circuitBreaker.tripped = true;
        this.state.circuitBreaker.trippedAt = ts;
        this.state.circuitBreaker.reason = `5 分钟内连续 ${kept.length} 次同原因失败（${reason}），已自动熔断暂停队列`;
      }
    } else {
      this.state.circuitBreaker.recentFailures = [nextRecord];
    }
    this.persist();
    return structuredClone(this.state.circuitBreaker);
  }

  pickNextDispatchable(now: number): WorkflowQueueItem | null {
    const eligible = this.state.items.filter((item) => {
      if (item.userCancelled) return false;
      if (item.status === 'queued' || item.status === 'relay_pending') return true;
      return item.status === 'waiting_schedule' && (item.scheduleAt === null || item.scheduleAt <= now);
    });
    if (eligible.length === 0) return null;
    eligible.sort((a, b) =>
      b.priority - a.priority ||
      (b.status === 'relay_pending' ? 1 : 0) - (a.status === 'relay_pending' ? 1 : 0) ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
    );
    return structuredClone(eligible[0]!);
  }
}
