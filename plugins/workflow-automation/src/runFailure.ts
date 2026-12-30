import type {RunRecord} from '@stelaxis/plugin-sdk';
import {retryCapacity} from './computeRetry.js';
import {extractAutoRelayCheckpoint} from './queueSchema.js';
import {pauseForBudget,type RunLifecycleDeps} from './runLifecycle.js';
import {checkedOutput,linkConfig} from './handoff.js';
import {resumableV3} from './pipelineRunner.js';
import {configFor} from './queuePolicy.js';
import {MAX_AUTO_RELAYS,type WorkflowQueueItem,type WorkflowSettings} from './types.js';

export async function handleFailedRun(
  deps: RunLifecycleDeps,
  fresh: WorkflowQueueItem,
  run: RunRecord,
  settings: WorkflowSettings,
  ts: number,
  allowNextTick: boolean,
): Promise<void> {
  if (deps.signal?.aborted) return;
  const failReason = deps.notifier.redactSensitiveText(run.metrics.message?.trim() || '训练任务异常中断');
  const diagCode = run.metrics.diagnostics?.code || run.metrics.trainingDiagnostic?.code;
  if(retryCapacity(deps,fresh,failReason,run,diagCode))return;
  const reason=diagCode||failReason;
  const breaker=deps.store.recordFailureAndCheckBreaker(deps.notifier.redactSensitiveText(reason),fresh.id,settings.failureThreshold);
  if (breaker.tripped) {
    deps.store.mutateItem(fresh.id, (t) => { t.status = 'failed'; t.lastError = failReason; t.finishedAt = ts; });
    deps.store.pauseAll(breaker.reason ?? '连续同原因失败触发熔断暂停');
    deps.emitQueueUpdated();
    await deps.notifier.notify({ level: 'error', title: '自动化队列已熔断暂停', body: breaker.reason ?? failReason, eventType: 'circuit_breaker', timestamp: ts });
    return;
  }
  const budgetNotice = pauseForBudget(deps, fresh.batchId, settings);
  if (budgetNotice) {
    deps.store.mutateItem(fresh.id, (t) => { t.status = 'failed'; t.lastError = failReason; t.finishedAt = ts; });
    deps.emitQueueUpdated();
    await budgetNotice;
    return;
  }
  const relayCap = Math.min(fresh.maxAutoRelays, MAX_AUTO_RELAYS);
  const native=!!configFor(fresh.payload).mode;
  const checkpoint=native?null:extractAutoRelayCheckpoint(run);
  let proof:Awaited<ReturnType<typeof checkedOutput>>|undefined;
  if(resumableV3(fresh,run)&&fresh.autoRelayOnDisconnect&&fresh.relayCount<relayCap){
    try{proof=await checkedOutput(run,'resumeStatePath',deps.signal);}
    catch{
      if(deps.signal?.aborted)return;
      deps.store.mutateItem(fresh.id,t=>{t.status='failed';t.lastError='本次断点校验失败，自动接力已停止';});
      deps.emitQueueUpdated();if(allowNextTick)await deps.tickNext();return;
    }
  }
  if ((checkpoint||proof) && fresh.autoRelayOnDisconnect && !fresh.userCancelled && fresh.relayCount < relayCap) {
    const nextRelay = fresh.relayCount + 1;
    const isPaused = deps.store.getState().paused;
    deps.store.mutateItem(fresh.id, (t) => {
      t.relayCount = nextRelay; t.pendingDispatchKey = null; t.cancelRequested = false; t.lastError = failReason;
      t.relayCheckpoint = checkpoint;
      t.finishedAt=null;
      if(proof){
        t.handoff=proof;t.payload=linkConfig(t.payload,proof);
        t.latestCheckpointPath=proof.state!.path;
        delete t.payload.reuseSession;delete t.payload.sessionName;
      }
      t.status = isPaused ? 'paused' : 'relay_pending';
    });
    deps.emitQueueUpdated();
    await deps.notifier.notify({
      level: 'warning', title: `自动接力续训：${fresh.title}`,
      body: `检测到异常掉卡，已使用最新检查点排队第 ${nextRelay}/${relayCap} 次续训`, eventType: 'job_relayed', timestamp: ts,
    });
    if (allowNextTick && !isPaused) await deps.tickNext();
    return;
  }
  const finalErr = (checkpoint||resumableV3(fresh,run)) && fresh.autoRelayOnDisconnect && fresh.relayCount >= relayCap ? `${failReason}（已达自动接力上限 ${relayCap} 次）` : failReason;
  deps.store.mutateItem(fresh.id, (t) => { t.status = 'failed'; t.lastError = finalErr; t.finishedAt = ts; });
  deps.emitQueueUpdated();
  if (fresh.notifyOnFinish) {
    await deps.notifier.notify({ level: 'error', title: `任务失败：${fresh.title}`, body: finalErr, eventType: 'job_failed', timestamp: ts });
  }
  if (allowNextTick) await deps.tickNext();
}
