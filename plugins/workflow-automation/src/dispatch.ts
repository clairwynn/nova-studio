import {isActiveRunStatus,type RunRecord} from '@stelaxis/plugin-sdk';
import {evaluateComputeGate,findRunByDispatchKey} from './computeGate.js';
import {isTerminalOrCancelledRunStatus} from './runLookup.js';
import {checkQueuedRelay,explicitResumePath,markDispatchSubmitted} from './queueDispatch.js';
import {enforceBudgetPause,handleDispatchError,pauseUnconfirmedDispatch,processRunUpdated,type RunLifecycleDeps} from './runLifecycle.js';
import type {WorkflowQueueItem} from './types.js';
import type {WorkflowSchedulerOptions} from './scheduler.js';
import {nextDispatchKey} from './pipelineRunner.js';
import type {ComputeRetry} from './computeRetry.js';
import {checkIncoming} from './handoff.js';

export async function dispatchNext(opts:WorkflowSchedulerOptions,deps:RunLifecycleDeps,signal:AbortSignal,api:{
  retry:ComputeRetry;
  block:(item:WorkflowQueueItem,reason:string)=>void;
  warn:(sig:string,title:string,body:string)=>Promise<void>;
  resetWarning:()=>void;
  canDispatch:(id:string)=>boolean;
  adopt:(itemId:string,run:RunRecord,deps:RunLifecycleDeps)=>Promise<void>;
}){
  const next = opts.store.pickNextDispatchable(deps.now());
  if (!next || !api.canDispatch(next.id)) return;
  const interrupted=()=>signal.aborted||!api.canDispatch(next.id);
  const settings = opts.getSettings();
  const budgetPaused = await enforceBudgetPause(deps, next.batchId, settings, next.estimatedCu);
  if (interrupted() || budgetPaused) return;

  const conflicts=opts.ctx.runs.listRuns?.({kind:'train'})??[];
  const settled=new Set(opts.store.listItems().flatMap(i=>i.handledTerminalRunIds));
  if(conflicts.some(r=>r.kind==='train'&&!r.legacyReadOnly&&!settled.has(r.id)&&(isActiveRunStatus(r.status)||r.status==='paused'))){
    api.block(next,'有训练正在运行或暂停，等待释放占用');return;
  }
  const ready = await opts.executor.checkTrainingReady(next);
  if (interrupted()) return;
  if (!ready.available) { api.block(next, ready.reason || '等待训练插件启用'); return; }
  const relay = checkQueuedRelay(opts.executor, next);
  if (relay.state === 'pending') { api.block(next, relay.reason); return; }
  if (relay.state === 'invalid') { await handleDispatchError(deps, next, new Error(relay.reason)); return; }
  if (interrupted()) return;
  try{await checkIncoming(opts.ctx,next,signal);}
  catch{if(!signal.aborted)await handleDispatchError(deps,next,new Error('阶段交接文件已变化，无法继续'));return;}
  if(interrupted())return;
  const provider=opts.ctx.registry.getComputeProvider(typeof next.payload.providerId==='string'?next.payload.providerId.trim()||undefined:undefined);
  const gate=await api.retry.inspect(provider??undefined,deps.now,()=>evaluateComputeGate(opts.ctx,opts.notifier,next,settings,signal));
  if(!gate||interrupted())return;
  if (!gate.ok) {
    const reason = gate.blockReason || '算力余额或状态不明，禁止盲目发车';
    api.block(next, reason);
    if(gate.lowBalance){opts.store.trip(reason);deps.emitQueueUpdated();}
    await api.warn(`${next.id}:${reason}`, '自动化发车已安全拦截', reason);
    return;
  }

  // The settings API can lower the cap while readiness or the provider probe is in flight.
  if (await enforceBudgetPause(deps, next.batchId, opts.getSettings(), next.estimatedCu) || interrupted()) return;
  const dispatchKey=next.pendingDispatchKey||nextDispatchKey(next);
  const dispatchingItem = markDispatchSubmitted(opts.store, next.id, dispatchKey);
  if (!dispatchingItem) return;
  deps.emitQueueUpdated();
  if (interrupted()) return;

  try {
    const dispatched = await opts.executor.dispatchJob({
      item: dispatchingItem, attempt: dispatchingItem.relayCount + 1,
      idempotencyKey: dispatchKey, resumeCheckpointPath: explicitResumePath(dispatchingItem), accountId: gate.accountId,
      signal: signal,
    });
    // The next scheduler adopts the durable dispatch intent if this generation ended during handoff.
    if (interrupted()) return;
    if (dispatched && dispatched.accepted === false) {
      const lookup = await findRunByDispatchKey(opts.ctx, opts.executor, dispatchKey);
      if (interrupted()) return;
      if (lookup.state === 'found') { await api.adopt(next.id, lookup.run, deps); return; }
      await handleDispatchError(deps, next, new Error(dispatched.error || '训练服务未受理该任务'));
      return;
    }
    if (!dispatched || typeof dispatched.runId !== 'string' || !dispatched.runId.trim()) throw new Error('训练服务未返回有效受理回执');
    api.resetWarning();
    opts.store.mutateItem(next.id, (t) => {
      t.status = 'running'; t.activeRunId = dispatched.runId; t.activeDispatchKey = dispatchKey; t.pendingDispatchKey = null;
      t.blockedReason = null; t.lastError = null; t.relayCheckpoint = null;
      t.latestCheckpointPath = null;t.lastCheckpointStep=0;t.verifiedCheckpoint=undefined;
      if (!t.runHistoryIds.includes(dispatched.runId)) t.runHistoryIds.push(dispatched.runId);
      if (dispatched.estimatedCu !== undefined && Number.isFinite(dispatched.estimatedCu) && dispatched.estimatedCu >= 0) t.estimatedCu = dispatched.estimatedCu;
      t.startedAt = t.startedAt ?? deps.now();
    });
    deps.emitQueueUpdated();
    const immediate = opts.ctx.runs.getRun(dispatched.runId);
    if (immediate && isTerminalOrCancelledRunStatus(immediate.status)) await processRunUpdated(deps, immediate, true);
  } catch (err) {
    if (interrupted()) return;
    const lookup = await findRunByDispatchKey(opts.ctx, opts.executor, dispatchKey);
    if (interrupted()) return;
    if (lookup.state === 'found') { await api.adopt(next.id, lookup.run, deps); return; }
    pauseUnconfirmedDispatch(deps, next.id, err);
  }
}
