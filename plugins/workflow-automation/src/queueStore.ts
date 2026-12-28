import {commitQueue,restoreQueue} from './queuePersistence.js';
import {byPriority} from './queueChanges.js';
import path from 'node:path';
import type { AutomationQueueItem } from '@stelaxis/plugin-sdk';
import { buildQueueItem, normalizeFailureReason } from './queueSchema.js';
import {
  CONSECUTIVE_FAILURE_LIMIT, toSdkQueueStatus,
  type CircuitBreakerState, type EnqueueJobInput, type GridComparisonRow, type GridExperimentBatch,
  type GridPreviewResult, type GridSweepRequest, type PersistedWorkflowState,
  type WorkflowQueueCounts, type WorkflowQueueItem,
} from './types.js';

export { normalizeFailureReason };

export class WorkflowQueueStore {
  readonly filePath: string;
  private state: PersistedWorkflowState;
  private committed:string;

  constructor(
    private readonly dataDir: string,
    private readonly now: () => number = () => Date.now(),
    { deferRecovery = false }: { deferRecovery?: boolean } = {},
  ) {
    this.filePath = path.join(dataDir, 'workflow-queue.json');
    this.state=restoreQueue(this.filePath,this.now(),!deferRecovery);
    this.committed=JSON.stringify(this.state);
  }

  reloadForActivation(): void {
    this.state=restoreQueue(this.filePath,this.now(),true);
    this.committed=JSON.stringify(this.state);
  }

  persist(): void {
    try{
      this.state.updatedAt=this.now();
      this.committed=commitQueue(this.filePath,this.state);
    }catch(e){
      this.state=JSON.parse(this.committed);
      throw e;
    }
  }
  change<T>(apply:(draft:PersistedWorkflowState)=>T):T{
    const draft=this.getState();
    const result=apply(draft);
    this.state=draft;this.persist();
    return result;
  }
  trip(reason:string):void{
    this.state.circuitBreaker={...this.state.circuitBreaker,tripped:true,reason,trippedAt:this.now()};
    this.pauseAll(reason);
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
      .filter(item=>!!item.activeRunId||['running','dispatching','cancelling'].includes(item.status))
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
        reportedCu:item.metrics.reportedCu,fact:item.metrics.fact,values:item.gridParams?.values,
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
          gridParams: { learningRate: exp.learningRate, loraRank: exp.loraRank, steps: exp.steps, values:exp.values },
        },
        { paused: this.state.paused, defaultAutoRelay, now: ts },
      );
      created.push(item);
    }
    const batch: GridExperimentBatch = {
      id: preview.batchId, name: preview.batchName, createdAt: ts, itemIds: created.map((i) => i.id),
      totalCombinations: preview.totalCombinations, maxTotalCuBudget: preview.maxTotalCuBudget,
      estimatedTotalCu: preview.estimatedTotalCu,
    };
    this.state.items.push(...created);this.state.batches.push(batch);
    this.persist();
    return { batch: structuredClone(batch), items: created.map((i) => structuredClone(i)) };
  }

  mutateItem(id: string, updater: (item: WorkflowQueueItem) => void): WorkflowQueueItem | null {
    const index=this.state.items.findIndex(item=>item.id===id);
    if(index<0)return null;
    const target=structuredClone(this.state.items[index]!);
    updater(target);this.state.items[index]=target;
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

  resumeAll(resetCircuitBreaker = false): void {
    if(this.state.circuitBreaker.tripped&&!resetCircuitBreaker)throw new Error('请明确重置熔断并恢复');
    const ts = this.now();
    this.state.paused = false;
    this.state.pauseReason = null;
    if (resetCircuitBreaker) {
      this.state.circuitBreaker = { tripped: false, reason: null, trippedAt: null, recentFailures: [] };
    }
    for (const item of this.state.items) {
      if (item.status==='paused'&&!item.pendingDispatchKey&&!item.activeRunId&&!item.manualPause) {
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

  heldCu(batchId?:string):number {
    return Number((this.state.holds??[]).reduce((sum,h)=>!batchId||batchId===h.batchId?sum+h.amount:sum,0).toFixed(4));
  }

  reserveCu(item:WorkflowQueueItem,runId:string,cu:number):boolean {
    const holds=this.state.holds??=[];
    const prev=holds.find(h=>h.runId===runId);
    if(!Number.isFinite(cu)||cu<0||!cu&&!prev||prev?.amount===cu)return false;
    this.state.holds=holds.filter(h=>h.runId!==runId);
    if(cu>0)this.state.holds.push({runId,itemId:item.id,batchId:item.batchId,amount:cu});
    this.persist();
    return true;
  }

  settleRunSpend(queueId: string, runId: string, delta: number): boolean {
    const target = this.state.items.find((i) => i.id === queueId);
    if (!target || target.settledRunIds.includes(runId) || !Number.isFinite(delta) || delta <= 0) return false;
    if(this.state.holds)this.state.holds=this.state.holds.filter(h=>h.runId!==runId);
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

  recordFailureAndCheckBreaker(reason: string, queueId: string, limit=CONSECUTIVE_FAILURE_LIMIT): CircuitBreakerState {
    const ts=this.now(),norm=normalizeFailureReason(reason||'unknown');
    const records=this.state.circuitBreaker.recentFailures;
    const consecutive=records.at(-1)?.normalizedReason===norm?records.slice(-49):[];
    consecutive.push({reason,normalizedReason:norm,at:ts,queueId});
    this.state.circuitBreaker.recentFailures=consecutive;
    if(consecutive.length>=limit){
      this.trip('同类错误已连续发生 '+consecutive.length+' 次 · '+reason);
    }else this.persist();
    return structuredClone(this.state.circuitBreaker);
  }

  pickNextDispatchable(now: number): WorkflowQueueItem | null {
    const eligible = this.state.items.filter((item) => {
      if (item.userCancelled) return false;
      if (item.status === 'queued' || item.status === 'relay_pending') return true;
      return item.status === 'waiting_schedule' && (item.scheduleAt === null || item.scheduleAt <= now);
    });
    if (eligible.length === 0) return null;
    eligible.sort(byPriority);
    return structuredClone(eligible[0]!);
  }
}
