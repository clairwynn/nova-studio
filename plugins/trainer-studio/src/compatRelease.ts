import {
  computeSessionKey, sameComputeSession, type ComputeProvider, type ComputeSession, type PluginContext, type RunRecord,
} from '@stelaxis/plugin-sdk';
import type { ActiveRunControl, TrainerRunMetrics } from './monitor.js';
import { overview, ownsCompatSession, resolveLive } from './compatSession.js';
import { isProtectedGpu, shouldAutoStopAfterFinish, shouldReleaseOnExplicitStop } from './policy.js';

const denied=()=>new Error('未能确认会话归属、停卡授权或完整归档，已保留云卡');

function receipt(run:RunRecord,ctrl:ActiveRunControl,session:ComputeSession) {
  const policy={reused:session.reused!==false,hardware:session.hardware,gpuName:session.gpuName,
    cancelledByUser:ctrl.cancelled,stopSessionOnCancel:ctrl.stopSessionRequested};
  if(run.status==='cancelling'&&shouldReleaseOnExplicitStop(policy))return 'cancelled';
  const state=(run.metrics as TrainerRunMetrics).deliveryState;
  if(run.status!=='finishing'||ctrl.abort.signal.aborted||ctrl.gracefulStopFailed||ctrl.gracefulStopInFlight||
      !state||state.retryable!==false||!Array.isArray(state.failedTargets)||state.failedTargets.length||
      !Array.isArray(state.completedTargets)||!Array.isArray(state.requiredTargets)||!state.requiredTargets.includes('local')||
      !state.requiredTargets.every(key=>state.completedTargets.includes(key))||
      run.config.useDrive===true&&!state.requiredTargets.includes('remote_drive')||
      !state.manifestSha256||!/^[a-f0-9]{64}$/.test(state.manifestSha256)||
      !shouldAutoStopAfterFinish({...policy,autoStop:run.autoStop,deliveryVerified:state.deliveryVerified,
        archivedAllRequiredTargets:state.archivedAllRequiredTargets}))throw denied();
  return JSON.stringify([state.requiredTargets,state.completedTargets,state.manifestSha256]);
}

const releasing=new WeakSet<ActiveRunControl>();

/** The compatibility monitor still invokes release(). Only a conditional provider operation can satisfy it. */
export function confirmedCompatProvider(ctx:PluginContext,run:RunRecord,ctrl:ActiveRunControl,
  provider:ComputeProvider,session:ComputeSession) {
  const verify=(s:ComputeSession)=>{
    const current=ctx.runs.getRun(run.id);
    if(!current||!ownsCompatSession(ctx,run,s,current)||!sameComputeSession(session,s)||
        ctx.registry.getComputeProvider(run.providerId)!==provider||!ctx.runs.getSessionReleaseHold||
        current.config.launchPending!==false||current.config.compatLaunchId!==run.config.compatLaunchId||
        current.config.compatSessionKey!==run.config.compatSessionKey||current.config.reuseSession||
        current.session?.reused!==false||s.reused!==false||s.unmanaged||s.status!=='running'||ctrl.pluginDisposing||
        isProtectedGpu(s.hardware,s.gpuName)||isProtectedGpu(String(current.config.hardware),current.session.gpuName)||
        s.lockOwner&&s.lockOwner.ownerRunId!==run.id)throw denied();
    const owner=ctx.runs.getSessionLockOwner?.(computeSessionKey(s));
    if([s.releaseHold,ctx.runs.getSessionReleaseHold(s)].some(h=>h&&!(h==='busy'&&owner?.ownerRunId===run.id)))
      throw denied();
    return receipt(current,ctrl,s);
  };
  async function release(target:ComputeSession) {
    if(releasing.has(ctrl)||!provider.releaseConfirmedSession||!session.accountId||!session.endpoint||!session.startedAt||
        !sameComputeSession(session,target))throw denied();
    releasing.add(ctrl);
    try{
      const expected=verify(target);
      const {view,accountId}=await overview(provider,session.accountId);
      const live=resolveLive(provider,view,session.name,accountId);
      if(verify(live)!==expected||verify(target)!==expected)throw denied();
      const timeout=AbortSignal.timeout(30000);
      const signal=expected==='cancelled'?timeout:AbortSignal.any([timeout,ctrl.abort.signal]);
      await provider.releaseConfirmedSession({session:{...live,accountId,endpoint:session.endpoint,startedAt:session.startedAt},
        expectedActiveAccountId:accountId,deadlineMs:Date.now()+30000,signal});
    } finally { releasing.delete(ctrl); }
  }
  return new Proxy(provider,{get(target,key,receiver){
    if(key==='release')return release;
    const value:unknown=Reflect.get(target,key,receiver);
    return typeof value==='function'?value.bind(target):value;
  }});
}
