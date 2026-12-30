import type { PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import {exceedsCuBudget, findRunByDispatchKey, readWorkflowCapabilities } from './computeGate.js';
import type { WorkflowQueueStore } from './queueStore.js';
import {
  adoptDispatchedRun,processRunUpdated,reconcileInFlightItems,type RunLifecycleDeps,
} from './runLifecycle.js';
import {
  isTerminalOrCancelledRunStatus, readLocalRun, reconcileActiveInFlightItems,
} from './runLookup.js';
import {ComputeRetry} from './computeRetry.js';
import {dispatchNext} from './dispatch.js';
import {cancelItem} from './cancelItem.js';
import {extractVerifiedCheckpoint} from './queueSchema.js';
import {applyItemAction,appendStage,enqueuePipeline,type ItemAction} from './queueChanges.js';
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
  private readonly retry = new ComputeRetry();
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
      ctx:this.opts.ctx,store: this.opts.store, notifier: this.opts.notifier, getSettings: this.opts.getSettings,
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
      const limit=this.opts.getSettings().maxTotalCuBudget;
      const proposed=this.opts.store.getState().totalSpentCu+this.opts.store.heldCu()+preview.estimatedTotalCu;
      if(preview.exceedsCuBudget||exceedsCuBudget(proposed,limit))
        throw new Error('对比实验预计消耗已超出可用预算');
      if(this.opts.store.getBatch(preview.batchId))throw new Error('本批已入队，请刷新');
      const res = this.opts.store.enqueueGridBatch(preview, req, this.opts.getSettings().defaultAutoRelay);
      this.emitQueueUpdated(); await this.tickUnsafe();
      for (const it of res.items) await this.markBlockedIfNotReady(it.id);
      return { batch: res.batch, items: res.items.map((it) => this.opts.store.getItem(it.id) ?? it) };
    });
  }

  edit(id:string,op:ItemAction){
    return this.runSerialized(async()=>{
      this.activity.signal.throwIfAborted();
      const {store,executor}=this.opts;
      const item=store.getItem(id);
      if(item?.activeRunId&&(op==='pause'||op==='resume')){
        if(item.cancelRequested||op==='resume'&&store.getState().paused)throw new Error('请先核对队列状态');
        const run=readLocalRun(this.opts.ctx,item.activeRunId);
        if(!run||run.legacyReadOnly||(op==='pause'?run.status!=='running':run.status!=='paused'))
          throw new Error('当前训练状态不支持这项操作');
        const res=await executor.controlJob?.(run.id,op);
        this.activity.signal.throwIfAborted();
        if(!res?.accepted)throw new Error(res?.error||'无法控制当前运行');
      }else {
        applyItemAction(store,id,op,this.now());
        if(op==='resume'||op==='retry')this.retry.wake();
      }
      this.emitQueueUpdated();await this.tickUnsafe();
    });
  }
  pipeline(input:unknown,id?:string){
    return this.runSerialized(async()=>{
      this.activity.signal.throwIfAborted();
      const pipelineId=id?appendStage(this.opts.store,id,input):
        enqueuePipeline(this.opts.store,input,this.opts.getSettings().defaultAutoRelay,this.now());
      this.emitQueueUpdated();await this.tickUnsafe();return {pipelineId};
    });
  }

  private pendingPauses = 0;

  pause(reason = '已手动暂停队列'): Promise<WorkflowStateSnapshot> {
    this.pendingPauses++;
    return this.runSerialized(async () => {
      this.activity.signal.throwIfAborted();
      this.opts.store.pauseAll(reason);
      this.emitQueueUpdated();
      return this.getSnapshot();
    }).finally(() => { this.pendingPauses--; });
  }

  resume(resetCircuitBreaker = false): Promise<WorkflowStateSnapshot> {
    return this.runSerialized(async () => {
      this.activity.signal.throwIfAborted();
      this.retry.wake(); this.lastWarnSignature = null; this.opts.store.resumeAll(resetCircuitBreaker);
      this.emitQueueUpdated(); await this.tickUnsafe(); return this.getSnapshot();
    });
  }

  cancelItem(id: string, reason?: string, opts?: { stopSession?: boolean; confirmNotAccepted?: boolean }): Promise<WorkflowQueueItem | null> {
    const pending = this.pendingCancels.get(id);
    if (pending) return pending;
    const operation = this.runSerialized(async () => {
      if (this.disposed) return null;
      return cancelItem(this.opts,this.lifecycleDeps(),id,this.activity.signal,reason,opts);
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
    const run=readLocalRun(this.opts.ctx,ev.runId);
    const verified=run&&extractVerifiedCheckpoint(run);
    if(!verified||verified.localPath!==ckpt||ev.step<(item.lastCheckpointStep??0))return;
    const last=(run.metrics as Record<string,unknown>).lastSyncedCheckpoint;
    if(!last||typeof last!=='object'||!('step' in last)||last.step!==ev.step)return;
    this.opts.store.mutateItem(item.id,t=>{
      t.latestCheckpointPath=ckpt;t.metrics.finalStep=ev.step;t.lastCheckpointStep=ev.step;t.verifiedCheckpoint=verified;
    });
    this.emitQueueUpdated();
  }

  handleSampleReady(ev: { runId: string; step: number; previewUrl: string }): void {
    if (this.disposed) return;
    const item = this.opts.store.findItemByRunId(ev.runId);
    if (!item || item.activeRunId !== ev.runId) return;
    if(!ev.previewUrl.startsWith('/api/')||ev.previewUrl.includes('..'))return;
    this.opts.store.mutateItem(item.id, (t) => { t.metrics.samplePreviewUrl = ev.previewUrl; t.metrics.finalStep = ev.step; });
  }

  handleRunUpdated(run: RunRecord): Promise<void> { return this.runSerialized(async () => { if (!this.disposed) await processRunUpdated(this.lifecycleDeps(), run, true); }); }
  async computeChanged(manual=false) {
    if(this.disposed||(!manual&&this.retry.probing))return;
    this.retry.wake();
    await this.tick();
  }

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
    await dispatchNext(this.opts,deps,this.activity.signal,{
      retry:this.retry,block:(i,r)=>this.markBlocked(i,r),warn:(s,t,b)=>this.notifyOnce(s,t,b),
      canDispatch:id=>!this.pendingPauses&&!this.pendingCancels.has(id),
      adopt:(i,r,d)=>this.adoptAndConverge(i,r,d),resetWarning:()=>{this.lastWarnSignature=null;},
    });
  }

  getCapabilities(): WorkflowCapabilitiesStatus { return readWorkflowCapabilities(this.opts.ctx, this.opts.isTrainingWorkloadActive); }

  getSnapshot(): WorkflowStateSnapshot {
    const state = this.opts.store.getState();
    const settings = this.opts.getSettings();
    return {
      paused: state.paused, pauseReason: state.pauseReason, totalSpentCu: state.totalSpentCu, heldCu:this.opts.store.heldCu(),
      maxTotalCuBudget: settings.maxTotalCuBudget, minBalanceCu: settings.minBalanceCu, defaultAutoRelay: settings.defaultAutoRelay,
      desktopNotify:settings.desktopNotify??true,webhookEnabled:settings.webhookEnabled??false,failureThreshold:settings.failureThreshold??3,
      webhookConfigured: settings.webhookUrl.trim().length > 0, webhookFormat: settings.webhookFormat, circuitBreaker: state.circuitBreaker,
      counts: this.opts.store.getCounts(), capabilities: this.getCapabilities(),
      items: state.items, batches: state.batches, comparisons: this.opts.store.buildComparisons(), updatedAt: state.updatedAt,
    };
  }
}
