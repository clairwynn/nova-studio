import type {RunRecord} from '@stelaxis/plugin-sdk';
import {findRunByDispatchKey} from './computeGate.js';
import {isTerminalOrCancelledRunStatus,lookupActiveRun,readLocalRun,UNKNOWN_ACTIVE_RUN_MSG} from './runLookup.js';
import {adoptDispatchedRun,processRunUpdated,UNCONFIRMED_DISPATCH_MSG,type RunLifecycleDeps} from './runLifecycle.js';
import type {WorkflowSchedulerOptions} from './scheduler.js';
import {forwardQueueCancel} from './queueCancellation.js';

export async function cancelItem(options:WorkflowSchedulerOptions,deps:RunLifecycleDeps,id:string,signal:AbortSignal,
  reason?:string,opts?:{stopSession?:boolean;confirmNotAccepted?:boolean}){
  const existing = options.store.getItem(id);
  if (!existing) return null;
  if (['completed', 'failed', 'cancelled'].includes(existing.status) || (existing.status === 'cancelling' && existing.cancelRequestStatus !== 'failed')) return existing;
  const cancelReason = reason?.trim() || '已人工取消';
  let runId = existing.activeRunId;
  let adoptedRun: RunRecord | null = null;
  if (!runId && existing.pendingDispatchKey && (existing.status === 'dispatching' || existing.status === 'paused')) {
    const lookup = await findRunByDispatchKey(options.ctx, options.executor, existing.pendingDispatchKey);
    if (signal.aborted) return null;
    if (lookup.state === 'found') {
      adoptDispatchedRun(options.store, deps.now, id, lookup.run);
      runId = lookup.run.id; adoptedRun = lookup.run;
    } else if (!(opts?.confirmNotAccepted === true && lookup.state === 'absent')) {
      const updated = options.store.mutateItem(id, (item) => {
        item.userCancelled = true; item.cancelRequested = true; item.status = 'paused';
        item.blockedReason = UNCONFIRMED_DISPATCH_MSG;
        item.lastError = `${cancelReason}（上次派发受理状态仍未确认，保留派发键并继续阻断队列，等待核对终态或确认未受理）`;
      });
      deps.emitQueueUpdated();
      return updated;
    }
  }
  if (!runId) {
    const updated = options.store.mutateItem(id, (item) => {
      item.userCancelled = true; item.cancelRequested = true; item.pendingDispatchKey = null;
      item.status = 'cancelled'; item.blockedReason = null; item.lastError = cancelReason; item.finishedAt = deps.now();
    });
    deps.emitQueueUpdated(); await deps.tickNext(); return updated;
  }
  const updated = options.store.mutateItem(id, (item) => {
    item.userCancelled = true; item.cancelRequested = true;
    item.status = 'cancelling'; item.blockedReason = null; item.lastError = cancelReason;
    delete item.cancelRequestStatus;
  });
  const currentItem = updated ?? existing;
  let beforeRun = readLocalRun(options.ctx, runId) ?? adoptedRun;
  if (!beforeRun) {
    const res = await lookupActiveRun(options.ctx, options.executor, currentItem, signal);
    if (signal.aborted) return null;
    if (res.state === 'found') beforeRun = res.run;
  }
  if (beforeRun && isTerminalOrCancelledRunStatus(beforeRun.status)) {
    await processRunUpdated(deps, beforeRun, true);
    return options.store.getItem(id) ?? updated;
  }
  await forwardQueueCancel(options, {
    itemId: id, runId, reason: cancelReason, stopSession: opts?.stopSession,
    observedRun: beforeRun, signal: signal,
  });
  if (signal.aborted) return null;
  let afterRun = readLocalRun(options.ctx, runId);
  if (!afterRun) {
    const res = await lookupActiveRun(options.ctx, options.executor, options.store.getItem(id) ?? currentItem, signal);
    if (signal.aborted) return null;
    if (res.state === 'found') afterRun = res.run;
    else options.store.mutateItem(id, (item) => { if (item.status === 'cancelling' && item.activeRunId === runId) item.blockedReason = UNKNOWN_ACTIVE_RUN_MSG; });
  }
  if (afterRun && isTerminalOrCancelledRunStatus(afterRun.status)) {
    await processRunUpdated(deps, afterRun, true);
    return options.store.getItem(id) ?? updated;
  }
  deps.emitQueueUpdated();
  return options.store.getItem(id) ?? updated;
}
