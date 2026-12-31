import {computeSessionKey,sameComputeSession,rollbackStartup,type AcquireGpuRequest,type PluginContext,type ComputeSession,type ComputeProvider,type ComputeOverview} from '@stelaxis/plugin-sdk';
import {buildInstallScript,mountDriveInteractive} from './comfyScripts.js';
import type {ComfyPreset,ComfyLaunchRequest} from './comfyPresets.js';
import {toDriveOutDir,type ComfyControl} from './comfyLifecycleOps.js';
import type {Channel} from './remote.js';

export interface Lifecycle{
  preset?: ComfyPreset;
  syncLocalModels?: boolean;
  transferAssets?: import('@stelaxis/plugin-sdk').ModelAssetSource[];
  favoriteAsset?: import('@stelaxis/plugin-sdk').ModelAssetSource;
  accountId:string;
  config:Record<string,unknown>;
  prepare:(id:string,io:Channel,drive:string|undefined,preserve:()=>void)=>Promise<{reuse:boolean}>;
  sync:(io:Channel,delivery?:PreparedComfyLinks['delivery'])=>Promise<void>;
  ready:(id:string,io:Channel,port:number,url:string)=>void;
  failed:(id:string)=>void;
}

export function balance(overview:ComputeOverview,floor=0){
  const active=overview.accounts.find(a=>a.id===overview.activeAccountId&&a.active);
  if(!overview.canMutate||!overview.connected||!active)throw new Error('算力账号未就绪');
  if(active.stale===true||active.usageStale===true)throw new Error('余额已过期，请先刷新');
  if(active.balanceCu==null||!Number.isFinite(active.balanceCu)||active.balanceCu<0)throw new Error('余额未知，请先刷新');
  if(active.balanceCu===0)throw new Error('余额为零');
  if(active.balanceCu<=floor)throw new Error('余额已触及安全下限');
  if(active.authInvalid||(active.cooldownUntilMs??0)>Date.now())throw new Error('算力账号处于冷却期或需要重新授权');
  return active.id;
}
export function claim(ctx:PluginContext,session:ComputeSession,id:string,required=false){
  if(!ctx.runs.acquireSessionLock&&!required)return;
  const key=computeSessionKey(session),owner=ctx.runs.getSessionLockOwner?.(key);
  if(owner?.ownerRunId===id)return;
  const lock=owner?null:ctx.runs.acquireSessionLock?.(key,id,'ComfyUI · '+session.name);
  if(!lock)throw new Error('会话正在使用 · '+(owner?.label??'无法取得独占锁'));
  return lock;
}

type RestartLease={runId:string;lock?:ReturnType<typeof claim>};

export async function finishRestartLease(ctx:PluginContext,current:RestartLease,successor:RestartLease|null) {
  if(!current.lock||ctx.runs.getRun(current.runId)?.status==='running')return;
  // A newer restart of the same record can already be borrowing this lease.
  if(successor?.runId===current.runId&&!successor.lock)successor.lock=current.lock;
  else await current.lock.dispose();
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
    const prepared=await hooks.prepare(runId,io,driveOutDir,()=>{ctrl.serviceObserved=true;});
    return {driveOutDir,reuse:prepared.reuse};
  }
  const install=buildInstallScript(comfyRef,req.customNodes??preset.customNodes,preset.extraPipPackages??[],driveOutDir);
  const result=await provider.exec(session,install,{signal,timeoutMs:420000});
  if(!result.ok)throw new Error(result.error||result.stderr||'ComfyUI 部署失败');
  return {driveOutDir,reuse:false};
}

import {findBlockingPendingAllocation,findReusableOverviewSession,readProviderPendingAllocations} from './comfyProviderInspect.js';
import {ensureLinksActive,refreshFavoriteSelection,type PreparedComfyLinks} from './comfySelections.js';
import {normalizeComfyFallbacks} from './fallbackTiers.js';
export async function acquireForDeploy(ctx:PluginContext,provider:ComputeProvider,runId:string,req:ComfyLaunchRequest,
  ctrl:ComfyControl,links:PreparedComfyLinks,verifyManualAssets:()=>void,ovBefore:ComputeOverview|null,
  effectiveIdempotencyKey:string,isDeployStale:()=>boolean,hooks?:Lifecycle){
  const checkAborted=()=>{if(isDeployStale())throw new Error('已取消');};
  if (links.favorite) links.favorite = await refreshFavoriteSelection(ctx, links.favorite);
  checkAborted(); verifyManualAssets(); ensureLinksActive(ctx, links);
  // The preview may be minutes old. Resolve identity again while holding the global grab lock.
  const overview = await provider.getOverview({bypassCache:true});
  const bound = !!(hooks || provider.supportsAccountBoundAcquire || overview.activeAccountId);
  const account = bound ? balance(overview,req.minBalanceCu) : undefined;
  if (!overview.connected || !overview.canMutate || (bound && (!overview.sessionsFresh ||
      account !== (hooks?.accountId ?? ovBefore?.activeAccountId)))) throw new Error('算力账号或会话状态已变化，请重新核对');
  const pending = await readProviderPendingAllocations(provider, overview);
  const blocked = findBlockingPendingAllocation(pending, { idempotencyKey: effectiveIdempotencyKey, reuseSession: req.reuseSession });
  if (blocked) throw new Error('存在待核清的挂起开卡记录 · ' + blocked.sessionName + '，请先在算力页核对');
  const selected = findReusableOverviewSession(overview, req.reuseSession, pending);
  if (req.reuseSession && (bound || req.requireVisibleSession)) {
    const shown = findReusableOverviewSession(ovBefore, req.reuseSession, pending);
    if (!shown || !selected || !sameComputeSession(shown, selected) || selected.hardware !== req.hardware ||
        ctx.runs.getSessionLockOwner?.(computeSessionKey(selected))) throw new Error('已选复用会话不可用，请重新选择');
  }
  const allowedFallbackTiers = !req.reuseSession
    ? normalizeComfyFallbacks(req.hardware, req.fallbackTiers, req.minVramMib ?? 0)
    : [];
  const request: AcquireGpuRequest = {
    expectedAccountId: account, hardware: req.hardware, reuseSession: selected?.name || req.reuseSession || undefined,
    ...(allowedFallbackTiers.length ? { fallbackTiers: allowedFallbackTiers } : {}),
    autoRetry: true, labelPrefix: 'stelaxis-comfy', idempotencyKey: effectiveIdempotencyKey,
    maxRuntimeSec: req.autoStopMin ? req.autoStopMin * 60 : undefined,
    minVramMib:req.minVramMib,minBalanceCu:req.minBalanceCu,idleTimeoutSec:req.idleTimeoutSec,maxSpendCu:req.maxSpendCu,
  };
  checkAborted();
  const session = await provider.acquire(request, ev => {
    if (isDeployStale()) return;
    ctx.runs.appendLog(runId, 'info', '[抢卡] ' + ev.message);
    ctx.runs.updateRun(runId, {metrics:{message: ev.message}});
  }, ctrl.abort.signal);
  const hardwareAllowed = session.hardware === req.hardware ||
    (!req.reuseSession && allowedFallbackTiers.some((tier) => tier === session.hardware));
  if (isDeployStale() || session.status !== 'running' || session.unmanaged || !hardwareAllowed ||
      (req.minVramMib&&(!session.vramMib||session.vramMib<req.minVramMib)) ||
      session.providerId !== provider.id || (account && session.accountId !== account) ||
      (session.releaseHold && session.releaseHold !== 'reused') ||
      (!req.reuseSession && (session.reused === true || session.releaseHold === 'reused')) ||
      (selected && (!sameComputeSession(selected, session) || session.watchdogArmed || session.autoStopAt)) ||
      (req.reuseSession && session.reused !== true)) {
    await rollbackStartup(ctx, { provider, session, runId, accountId: account ?? '',
      hardware: hardwareAllowed ? session.hardware : req.hardware, requestedReuse: !!req.reuseSession });
    throw new Error(isDeployStale() ? '已取消' : '无法确认算力会话身份或复用保护，未启动部署');
  }
  return session;
}
