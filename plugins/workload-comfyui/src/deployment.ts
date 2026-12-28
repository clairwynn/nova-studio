import {computeSessionKey,type AcquireGpuRequest,type PluginContext,type ComputeSession,type ComputeProvider,type ComputeOverview} from '@stelaxis/plugin-sdk';
import {buildInstallScript,mountDriveInteractive} from './comfyScripts.js';
import type {ComfyPreset,ComfyLaunchRequest} from './comfyPresets.js';
import {toDriveOutDir,type ComfyControl} from './comfyLifecycleOps.js';
import type {Channel} from './remote.js';

export interface Lifecycle{
  preset?: ComfyPreset;
  accountId:string;
  config:Record<string,unknown>;
  prepare:(id:string,io:Channel,drive?:string)=>Promise<{reuse:boolean}>;
  sync:(io:Channel,delivery?:PreparedComfyLinks['delivery'])=>Promise<void>;
  ready:(id:string,io:Channel,port:number,url:string)=>void;
  failed:(id:string)=>void;
}

export function balance(overview:ComputeOverview){
  const active=overview.accounts.find(a=>a.id===overview.activeAccountId&&a.active);
  if(!overview.canMutate||!overview.connected||!active)throw new Error('算力账号未就绪');
  if(active.stale===true||active.usageStale===true)throw new Error('余额已过期，请先刷新');
  if(active.balanceCu==null||!Number.isFinite(active.balanceCu)||active.balanceCu<0)throw new Error('余额未知，请先刷新');
  if(active.balanceCu===0)throw new Error('余额为零');
  return active.id;
}
export function claim(ctx:PluginContext,session:ComputeSession,id:string,required=false){
  if(!ctx.runs.acquireSessionLock&&!required)return;
  const key=computeSessionKey(session),owner=ctx.runs.getSessionLockOwner?.(key);
  if(owner?.ownerRunId===id)return;
  if(owner||!ctx.runs.acquireSessionLock?.(key,id,'ComfyUI · '+session.name))
    throw new Error('会话正在使用 · '+(owner?.label??'无法取得独占锁'));
}

export async function prepareEnvironment(ctx:PluginContext,io:Channel,runId:string,ctrl:ComfyControl,
  req:ComfyLaunchRequest,preset:ComfyPreset,comfyRef:string,hooks?:Lifecycle){
  const {provider,session,signal}=io;
  const storage=ctx.registry.getStorageProvider();
  const enabled=storage?.getCacheMode?.();
  const useDrive=!!(provider.mountStorage&&(enabled?enabled==='remote_drive':req.useDrive));
  const subdir=(req.driveSubdir||'stelaxis').replace(/[^a-zA-Z0-9_-]/g,'_');
  if(useDrive&&!session.driveMounted){
    await mountDriveInteractive(ctx,{runId,provider,session,driveSubdir:subdir,signal,setConfirmHook:f=>{ctrl.confirmDriveAuth=f;}});
    signal.throwIfAborted();
  }
  ctx.runs.updateRun(runId,{status:'installing',metrics:{message:'正在核对 ComfyUI 环境 · '+preset.name}});
  const driveOutDir=toDriveOutDir(useDrive,subdir);
  if(hooks){
    const prepared=await hooks.prepare(runId,io,driveOutDir);
    return {driveOutDir,reuse:prepared.reuse};
  }
  const install=buildInstallScript(comfyRef,req.customNodes??preset.customNodes,preset.extraPipPackages??[],driveOutDir);
  const result=await provider.exec(session,install,{signal,timeoutMs:420000});
  if(!result.ok)throw new Error(result.error||result.stderr||'ComfyUI 部署失败');
  return {driveOutDir,reuse:false};
}

import {findBlockingPendingAllocation,findReusableOverviewSession,readProviderPendingAllocations} from './comfyProviderInspect.js';
import {ensureLinksActive,refreshFavoriteSelection,type PreparedComfyLinks} from './comfySelections.js';
type AcquireReqWithIdem=AcquireGpuRequest&{idempotencyKey:string};
export async function acquireForDeploy(ctx:PluginContext,provider:ComputeProvider,runId:string,req:ComfyLaunchRequest,
  ctrl:ComfyControl,links:PreparedComfyLinks,verifyManualAssets:()=>void,ovBefore:ComputeOverview|null,
  effectiveIdempotencyKey:string,isDeployStale:()=>boolean,hooks?:Lifecycle){
  const checkAborted=()=>{if(isDeployStale())throw new Error('已取消');};
  let session:ComputeSession;
  if(hooks&&(!ovBefore||balance(ovBefore)!==hooks.accountId))throw new Error('算力账号已切换，请重新核对');
  const pendingBefore = await readProviderPendingAllocations(provider, ovBefore);
  if (links.favorite) links.favorite = await refreshFavoriteSelection(ctx, links.favorite);
  checkAborted(); verifyManualAssets(); ensureLinksActive(ctx, links);
  const directReuse = findReusableOverviewSession(ovBefore, req.reuseSession, pendingBefore);
  if (directReuse) {
    session = directReuse;
    ctx.runs.appendLog(runId, 'info', `[抢卡] 直接复用现有云端会话 ${session.name}（${session.gpuName || session.hardware}）`);
    ctx.runs.updateRun(runId, { metrics: { message: `已复用云端会话 ${session.name}` } });
  } else {
    const blockingPending = findBlockingPendingAllocation(pendingBefore, { idempotencyKey: effectiveIdempotencyKey, reuseSession: req.reuseSession });
    if (blockingPending) {
      throw new Error(`存在待核清的挂起开卡记录（请求键 ${blockingPending.idempotencyKey ?? effectiveIdempotencyKey}，会话 ${blockingPending.sessionName}）；未核清前禁止另开新卡，请先刷新核对`);
    }
    if (req.reuseSession && req.requireVisibleSession) throw new Error('已选复用会话不可用，请重新选择');
    const acquireReq: AcquireReqWithIdem = {
      ...(hooks?{expectedAccountId:hooks.accountId}:{}),hardware: req.hardware, reuseSession: req.reuseSession || undefined,
      autoRetry: true, retryIntervalSec: 15, maxAttempts: 20, labelPrefix: 'stelaxis-comfy',
      maxRuntimeSec: req.autoStopMin ? req.autoStopMin * 60 : undefined, idempotencyKey: effectiveIdempotencyKey,
    };
    session = await provider.acquire(acquireReq, (ev) => {
      if (isDeployStale()) return;
      ctx.runs.appendLog(runId, 'info', `[抢卡] ${ev.message}`);
      ctx.runs.updateRun(runId, { metrics: { message: ev.message } });
    }, ctrl.abort.signal);
  }
  if(isDeployStale())throw new Error('已中止，云端会话保留');
  if(hooks&&session.accountId&&session.accountId!==hooks.accountId)throw new Error('返回的会话不属于已确认账号');
  return session;
}
