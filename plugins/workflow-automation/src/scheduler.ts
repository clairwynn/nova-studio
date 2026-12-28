import type { PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { evaluateComputeGate, findRunByDispatchKey, readWorkflowCapabilities } from './computeGate.js';
import type { WorkflowQueueStore } from './queueStore.js';
import {
  adoptDispatchedRun, enforceBudgetPause, handleDispatchError, pauseUnconfirmedDispatch,
  processRunUpdated, reconcileInFlightItems, UNCONFIRMED_DISPATCH_MSG, type RunLifecycleDeps,
} from './runLifecycle.js';
import {
  isTerminalOrCancelledRunStatus, lookupActiveRun, readLocalRun, reconcileActiveInFlightItems, UNKNOWN_ACTIVE_RUN_MSG,
} from './runLookup.js';
import { checkQueuedRelay, explicitResumePath, markDispatchSubmitted } from './queueDispatch.js';
import { forwardQueueCancel } from './queueCancellation.js';
import type {
  EnqueueJobInput, GridExperimentBatch, GridPreviewResult, GridSweepRequest, WorkflowCapabilitiesStatus,
  WorkflowJobExecutor, WorkflowNotifierPort, WorkflowQueueItem, WorkflowSettings, WorkflowStateSnapshot,
} from './types.js';

export interface WorkflowSchedulerOptions {
  ctx: PluginContext; store: WorkflowQueueStore; notifier: WorkflowNotifierPort; executor: WorkflowJobExecutor;
  getSettings: () => WorkflowSettings; isTrainingWorkloadActive?: () => boolean | null; now?: () => number;
}

export class WorkflowScheduler {
  private readonly now: () => number;
  private disposed = false;
  private readonly activity = new AbortController();
  private gateChain: Promise<void> = Promise.resolve();
  private readonly pendingCancels = new Map<string, Promise<WorkflowQueueItem | null>>();
  private lastWarnSignature: string | null = null;

  constructor(private readonly opts: WorkflowSchedulerOptions) { this.now = opts.now ?? (() => Date.now()); }
  dispose(): void {
    this.disposed = true;
    this.activity.abort();
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.gateChain.then(fn, fn);
    this.gateChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private emitQueueUpdated(): void {
    if (this.disposed) return;
    const c = this.opts.store.getCounts();
    this.opts.ctx.events.emit({ type: 'workflow.queue.updated', activeCount: c.running, queuedCount: c.queued });
  }

  private lifecycleDeps(): RunLifecycleDeps {
    return {
      store: this.opts.store, notifier: this.opts.notifier, getSettings: this.opts.getSettings,
      now: this.now, signal: this.activity.signal, emitQueueUpdated: () => this.emitQueueUpdated(), tickNext: () => this.tickUnsafe(),
      cancelAdoptedRun: (itemId, runId, reason) => this.forwardCancelToRun(itemId, runId, reason),
    };
  }

  private async forwardCancelToRun(itemId: string, runId: string, reason: string): Promise<void> {
    if (this.disposed) return;
    await forwardQueueCancel(this.opts, { itemId, runId, reason, signal: this.activity.signal });
  }

  private async markBlockedIfNotReady(id: string): Promise<void> {
    if (this.disposed) return;
    const cur = this.opts.store.getItem(id);
    if (!cur || (cur.status !== 'queued' && cur.status !== 'relay_pending') || cur.blockedReason) return;
    const ready = await this.opts.executor.checkTrainingReady(cur);
    if (!this.disposed && !ready.available) this.markBlocked(cur, ready.reason || '等待训练插件启用');
  }

  private async notifyOnce(sig: string, title: string, body: string): Promise<void> {
    if (this.disposed || this.lastWarnSignature === sig) return;
    this.lastWarnSignature = sig;
    await this.opts.notifier.notify({ level: 'warning', title, body, eventType: 'queue_paused', timestamp: this.now() });
  }

  async reconcileOnStartup(): Promise<void> {
    await this.runSerialized(async () => {
      if (this.disposed) return;
      await reconcileInFlightItems(this.opts.ctx, this.opts.executor, this.lifecycleDeps());
      if (this.disposed) return;
      this.emitQueueUpdated();
      await this.tickUnsafe({ skipActiveReconcile: true });
    });
  }

  enqueue(input: EnqueueJobInput): Promise<WorkflowQueueItem> {
    return this.runSerialized(async () => {
      this.activity.signal.throwIfAborted();
      const item = this.opts.store.enqueueItem(input, this.opts.getSettings().defaultAutoRelay);
      this.emitQueueUpdated(); await this.tickUnsafe(); await this.markBlockedIfNotReady(item.id);
      return this.opts.store.getItem(item.id) ?? item;
    });
  }

  enqueueGrid(req: GridSweepRequest, preview: GridPreviewResult): Promise<{ batch: GridExperimentBatch; items: WorkflowQueueItem[] }> {
    return this.runSerialized(async () => {
      this.activity.signal.throwIfAborted();
      const res = this.opts.store.enqueueGridBatch(preview, req, this.opts.getSettings().defaultAutoRelay);
      this.emitQueueUpdated(); await this.tickUnsafe();
      for (const it of res.items) await this.markBlockedIfNotReady(it.id);
      return { batch: res.batch, items: res.items.map((it) => this.opts.store.getItem(it.id) ?? it) };
    });
  }

  pause(reason = '已手动暂停队列'): Promise<WorkflowStateSnapshot> {
    return this.runSerialized(async () => {
      this.activity.signal.throwIfAborted();
      this.opts.store.pauseAll(reason);
      this.emitQueueUpdated();
      return this.getSnapshot();
    });
  }

  resume(resetCircuitBreaker = true): Promise<WorkflowStateSnapshot> {
    return this.runSerialized(async () => {
      this.activity.signal.throwIfAborted();
      this.lastWarnSignature = null; this.opts.store.resumeAll(resetCircuitBreaker);
      this.emitQueueUpdated(); await this.tickUnsafe(); return this.getSnapshot();
    });
  }

  cancelItem(id: string, reason?: string, opts?: { stopSession?: boolean; confirmNotAccepted?: boolean }): Promise<WorkflowQueueItem | null> {
    const pending = this.pendingCancels.get(id);
    if (pending) return pending;
    const operation = this.runSerialized(async () => {
      if (this.disposed) return null;
      const existing = this.opts.store.getItem(id);
      if (!existing) return null;
      if (['completed', 'failed', 'cancelled'].includes(existing.status) || (existing.status === 'cancelling' && existing.cancelRequestStatus !== 'failed')) return existing;
      const cancelReason = reason?.trim() || '已人工取消';
      let runId = existing.activeRunId;
      let adoptedRun: RunRecord | null = null;
      if (!runId && existing.pendingDispatchKey && (existing.status === 'dispatching' || existing.status === 'paused')) {
        const lookup = await findRunByDispatchKey(this.opts.ctx, this.opts.executor, existing.pendingDispatchKey);
        if (this.disposed) return null;
        if (lookup.state === 'found') {
          adoptDispatchedRun(this.opts.store, this.now, id, lookup.run);
          runId = lookup.run.id; adoptedRun = lookup.run;
        } else if (!(opts?.confirmNotAccepted === true && lookup.state === 'absent')) {
          const updated = this.opts.store.mutateItem(id, (item) => {
            item.userCancelled = true; item.cancelRequested = true; item.status = 'paused';
            item.blockedReason = UNCONFIRMED_DISPATCH_MSG;
            item.lastError = `${cancelReason}（上次派发受理状态仍未确认，保留派发键并继续阻断队列，等待核对终态或确认未受理）`;
          });
          this.emitQueueUpdated();
          return updated;
        }
      }
      if (!runId) {
        const updated = this.opts.store.mutateItem(id, (item) => {
          item.userCancelled = true; item.cancelRequested = true; item.pendingDispatchKey = null;
          item.status = 'cancelled'; item.blockedReason = null; item.lastError = cancelReason; item.finishedAt = this.now();
        });
        this.emitQueueUpdated(); await this.tickUnsafe(); return updated;
      }
      const updated = this.opts.store.mutateItem(id, (item) => {
        item.userCancelled = true; item.cancelRequested = true;
        item.status = 'cancelling'; item.blockedReason = null; item.lastError = cancelReason;
        delete item.cancelRequestStatus;
      });
      const currentItem = updated ?? existing;
      let beforeRun = readLocalRun(this.opts.ctx, runId) ?? adoptedRun;
      if (!beforeRun) {
        const res = await lookupActiveRun(this.opts.ctx, this.opts.executor, currentItem, this.activity.signal);
        if (this.disposed) return null;
        if (res.state === 'found') beforeRun = res.run;
      }
      if (beforeRun && isTerminalOrCancelledRunStatus(beforeRun.status)) {
        await processRunUpdated(this.lifecycleDeps(), beforeRun, true);
        return this.opts.store.getItem(id) ?? updated;
      }
      await forwardQueueCancel(this.opts, {
        itemId: id, runId, reason: cancelReason, stopSession: opts?.stopSession,
        observedRun: beforeRun, signal: this.activity.signal,
      });
      if (this.disposed) return null;
      let afterRun = readLocalRun(this.opts.ctx, runId);
      if (!afterRun) {
        const res = await lookupActiveRun(this.opts.ctx, this.opts.executor, this.opts.store.getItem(id) ?? currentItem, this.activity.signal);
        if (this.disposed) return null;
        if (res.state === 'found') afterRun = res.run;
        else this.opts.store.mutateItem(id, (item) => { if (item.status === 'cancelling' && item.activeRunId === runId) item.blockedReason = UNKNOWN_ACTIVE_RUN_MSG; });
      }
      if (afterRun && isTerminalOrCancelledRunStatus(afterRun.status)) {
        await processRunUpdated(this.lifecycleDeps(), afterRun, true);
        return this.opts.store.getItem(id) ?? updated;
      }
      this.emitQueueUpdated();
      return this.opts.store.getItem(id) ?? updated;
    });
    this.pendingCancels.set(id, operation);
    return operation.finally(() => { this.pendingCancels.delete(id); });
  }

  prioritizeItem(id: string): Promise<{ ok: boolean; item?: WorkflowQueueItem; error?: string; status?: number }> {
    return this.runSerialized(async () => {
      this.activity.signal.throwIfAborted();
      const existing = this.opts.store.getItem(id);
      if (!existing) return { ok: false, status: 404, error: `找不到队列任务：${id}` };
      if (existing.pendingDispatchKey !== null) return { ok: false, status: 400, error: '上次派发状态未确认，不可置顶' };
      if (['dispatching', 'running', 'cancelling', 'completed', 'failed', 'cancelled'].includes(existing.status)) return { ok: false, status: 400, error: `任务当前状态（${existing.status}）不可置顶` };
      const item = this.opts.store.prioritizeItem(id);
      this.emitQueueUpdated();
      return item ? { ok: true, item } : { ok: false, status: 404, error: `找不到队列任务：${id}` };
    });
  }

  handleCheckpointSaved(ev: { runId: string; step: number; remotePath: string; syncedLocalPath?: string }): void {
    if (this.disposed) return;
    const item = this.opts.store.findItemByRunId(ev.runId);
    const ckpt = ev.syncedLocalPath?.trim();
    if (!item || item.activeRunId !== ev.runId || !ckpt) return;
    this.opts.store.mutateItem(item.id, (t) => { t.latestCheckpointPath = ckpt; t.metrics.finalStep = ev.step; });
  }

  handleSampleReady(ev: { runId: string; step: number; previewUrl: string }): void {
    if (this.disposed) return;
    const item = this.opts.store.findItemByRunId(ev.runId);
    if (!item || item.activeRunId !== ev.runId) return;
    this.opts.store.mutateItem(item.id, (t) => { t.metrics.samplePreviewUrl = ev.previewUrl; t.metrics.finalStep = ev.step; });
  }

  handleRunUpdated(run: RunRecord): Promise<void> { return this.runSerialized(async () => { if (!this.disposed) await processRunUpdated(this.lifecycleDeps(), run, true); }); }
  tick(): Promise<void> { return this.runSerialized(async () => { if (!this.disposed) await this.tickUnsafe(); }); }

  private markBlocked(item: WorkflowQueueItem, reason: string): void {
    if (this.disposed || item.blockedReason === reason) return;
    this.opts.store.mutateItem(item.id, (t) => { t.blockedReason = reason; }); this.emitQueueUpdated();
  }

  private async adoptAndConverge(itemId: string, run: RunRecord, deps: RunLifecycleDeps): Promise<void> {
    if (this.disposed) return;
    adoptDispatchedRun(this.opts.store, this.now, itemId, run); this.emitQueueUpdated();
    if (isTerminalOrCancelledRunStatus(run.status)) await processRunUpdated(deps, run, true);
  }

  private async tickUnsafe(opts?: { skipActiveReconcile?: boolean }): Promise<void> {
    if (this.disposed) return;
    const deps = this.lifecycleDeps();
    const reconciledIds = new Set<string>();
    for (const u of this.opts.store.listUnconfirmedItems()) {
      if (u.status !== 'paused' || !u.pendingDispatchKey) continue;
      const lookup = await findRunByDispatchKey(this.opts.ctx, this.opts.executor, u.pendingDispatchKey);
      if (this.disposed) return;
      if (lookup.state !== 'found') continue;
      reconciledIds.add(u.id);
      adoptDispatchedRun(this.opts.store, this.now, u.id, lookup.run); this.emitQueueUpdated();
      if (isTerminalOrCancelledRunStatus(lookup.run.status)) await processRunUpdated(deps, lookup.run, false);
      else if (u.cancelRequested || u.userCancelled) await this.forwardCancelToRun(u.id, lookup.run.id, u.lastError || '已人工取消');
      if (this.disposed) return;
    }
    if (!opts?.skipActiveReconcile) {
      const changed = await reconcileActiveInFlightItems(
        this.opts.ctx, this.opts.executor, this.opts.store,
        (run) => processRunUpdated(deps, run, false), reconciledIds, this.activity.signal,
      );
      if (this.disposed) return;
      if (changed) this.emitQueueUpdated();
    }
    if (this.disposed) return;
    const state = this.opts.store.getState();
    if (state.paused || state.circuitBreaker.tripped || this.opts.store.listInFlightItems().length >= 1 || this.opts.store.hasUnconfirmedDispatch()) return;
    const next = this.opts.store.pickNextDispatchable(this.now());
    if (!next) return;
    const settings = this.opts.getSettings();
    const budgetPaused = await enforceBudgetPause(deps, next.batchId, settings);
    if (this.disposed || budgetPaused) return;

    const ready = await this.opts.executor.checkTrainingReady(next);
    if (this.disposed) return;
    if (!ready.available) { this.markBlocked(next, ready.reason || '等待训练插件启用'); return; }
    const relay = checkQueuedRelay(this.opts.executor, next);
    if (relay.state === 'pending') { this.markBlocked(next, relay.reason); return; }
    if (relay.state === 'invalid') { await handleDispatchError(deps, next, new Error(relay.reason)); return; }
    if (this.disposed) return;
    const gate = await evaluateComputeGate(this.opts.ctx, this.opts.notifier, next, settings, this.activity.signal);
    if (this.disposed) return;
    if (!gate.ok) {
      const reason = gate.blockReason || '算力余额或状态不明，禁止盲目发车';
      this.markBlocked(next, reason);
      await this.notifyOnce(`${next.id}:${reason}`, '自动化发车已安全拦截', reason);
      return;
    }

    const dispatchKey = next.pendingDispatchKey || `${next.id}:r${next.relayCount}`;
    const dispatchingItem = markDispatchSubmitted(this.opts.store, next.id, dispatchKey);
    if (!dispatchingItem) return;
    this.emitQueueUpdated();
    if (this.disposed) return;

    try {
      const dispatched = await this.opts.executor.dispatchJob({
        item: dispatchingItem, attempt: dispatchingItem.relayCount + 1,
        idempotencyKey: dispatchKey, resumeCheckpointPath: explicitResumePath(dispatchingItem), accountId: gate.accountId,
        signal: this.activity.signal,
      });
      // The next scheduler adopts the durable dispatch intent if this generation ended during handoff.
      if (this.disposed) return;
      if (dispatched && dispatched.accepted === false) {
        const lookup = await findRunByDispatchKey(this.opts.ctx, this.opts.executor, dispatchKey);
        if (this.disposed) return;
        if (lookup.state === 'found') { await this.adoptAndConverge(next.id, lookup.run, deps); return; }
        await handleDispatchError(deps, next, new Error(dispatched.error || '训练服务未受理该任务'));
        return;
      }
      if (!dispatched || typeof dispatched.runId !== 'string' || !dispatched.runId.trim()) throw new Error('训练服务未返回有效受理回执');
      this.lastWarnSignature = null;
      this.opts.store.mutateItem(next.id, (t) => {
        t.status = 'running'; t.activeRunId = dispatched.runId; t.activeDispatchKey = dispatchKey; t.pendingDispatchKey = null;
        t.blockedReason = null; t.lastError = null; t.relayCheckpoint = null;
        t.latestCheckpointPath = null;
        if (!t.runHistoryIds.includes(dispatched.runId)) t.runHistoryIds.push(dispatched.runId);
        if (dispatched.estimatedCu !== undefined && Number.isFinite(dispatched.estimatedCu)) t.estimatedCu = dispatched.estimatedCu;
        t.startedAt = t.startedAt ?? this.now();
      });
      this.emitQueueUpdated();
      const immediate = this.opts.ctx.runs.getRun(dispatched.runId);
      if (immediate && isTerminalOrCancelledRunStatus(immediate.status)) await processRunUpdated(deps, immediate, true);
    } catch (err) {
      if (this.disposed) return;
      const lookup = await findRunByDispatchKey(this.opts.ctx, this.opts.executor, dispatchKey);
      if (this.disposed) return;
      if (lookup.state === 'found') { await this.adoptAndConverge(next.id, lookup.run, deps); return; }
      pauseUnconfirmedDispatch(deps, next.id, err);
    }
  }

  getCapabilities(): WorkflowCapabilitiesStatus { return readWorkflowCapabilities(this.opts.ctx, this.opts.isTrainingWorkloadActive); }

  getSnapshot(): WorkflowStateSnapshot {
    const state = this.opts.store.getState();
    const settings = this.opts.getSettings();
    return {
      paused: state.paused, pauseReason: state.pauseReason, totalSpentCu: state.totalSpentCu,
      maxTotalCuBudget: settings.maxTotalCuBudget, minBalanceCu: settings.minBalanceCu, defaultAutoRelay: settings.defaultAutoRelay,
      webhookConfigured: settings.webhookUrl.trim().length > 0, webhookFormat: settings.webhookFormat, circuitBreaker: state.circuitBreaker,
      counts: this.opts.store.getCounts(), capabilities: this.getCapabilities(),
      items: state.items, batches: state.batches, comparisons: this.opts.store.buildComparisons(), updatedAt: state.updatedAt,
    };
  }
}
