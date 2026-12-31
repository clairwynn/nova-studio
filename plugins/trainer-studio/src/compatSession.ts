import {
  computeSessionKey, pendingForSession, sameComputeSession, VALID_GPU_TIERS,
  type ComputeOverview, type ComputeProvider, type ComputeSession, type Disposable,
  type GpuTier, type PluginContext, type RunRecord,
} from '@stelaxis/plugin-sdk';

const nonempty = (value?:string) => typeof value==='string' && !!value.trim() && value===value.trim();
const invalid = () => new Error('算力会话身份不完整或已变化，已保留会话，未接管同名实例');
const held = () => new Error('会话已占用、待核对或尚未完成归档，拒绝启动训练');

function requireLocks(ctx:PluginContext) {
  if (!ctx.runs.acquireSessionLock || !ctx.runs.getSessionLockOwner)
    throw new Error('当前宿主缺少物理端点锁，无法安全启动兼容训练');
}

function requireIdentity(provider:ComputeProvider, session:ComputeSession, accountId:string) {
  if (!nonempty(accountId) || session.accountId!==accountId) throw new Error('分配会话账号与核准账号不一致或未知，已保留原会话');
  if (session.providerId!==provider.id || session.status!=='running'||session.unmanaged||
      ![session.id,session.name,session.endpoint,session.startedAt].every(nonempty) ||
      !VALID_GPU_TIERS.some(hw=>hw===session.hardware)) throw invalid();
}

export async function overview(provider:ComputeProvider,account?:string) {
  if (!provider.getOverview) throw new Error('算力插件无法核对实时会话');
  const view=await provider.getOverview({bypassCache:true}).catch(()=>null);
  if (!view || view.providerId!==provider.id || !view.connected || !view.canMutate || view.sessionsFresh!==true ||
      !view.activeAccountId || view.error || !Array.isArray(view.sessions) ||
      view.accounts.filter(row=>row.id===view.activeAccountId&&row.active&&!row.authInvalid).length!==1)
    throw new Error('算力账号或会话列表未刷新，请重新核对');
  if (account && account!==view.activeAccountId) throw new Error('当前活跃账号与核准账号不一致');
  return {view,accountId:view.activeAccountId};
}

export function resolveLive(provider:ComputeProvider,view:ComputeOverview,name:string,accountId:string) {
  const matches=view.sessions.filter(s=>s.name===name);
  const live=matches[0];
  if (matches.length!==1||!live)throw new Error('未找到唯一的原算力会话，请重新选择');
  requireIdentity(provider,live,accountId);
  if (view.sessions.filter(s=>s.endpoint===live.endpoint).length!==1 ||
      pendingForSession(view,live) || pendingForSession({...view,pendingAllocations:provider.listPendingAllocations?.()},live))
    throw held();
  return live;
}

function assertAvailable(ctx:PluginContext,s:ComputeSession,reuse:boolean) {
  if(s.lockOwner || ctx.runs.getSessionLockOwner?.(computeSessionKey(s)) ||
      [s.releaseHold,ctx.runs.getSessionReleaseHold?.(s)].some(h=>h&&!(reuse&&h==='reused')))throw held();
}

export async function inspectCompatSession(ctx:PluginContext,provider:ComputeProvider,name:string|undefined,
  requested:GpuTier,expected:string):Promise<{hardware:GpuTier;gpuName?:string;selected?:ComputeSession;accountId:string}> {
  requireLocks(ctx);
  if(provider.supportsAccountBoundAcquire!==true)throw new Error('算力插件缺少开卡账号核验能力，无法安全启动兼容训练');
  const {view,accountId}=await overview(provider,expected);
  if(!name)return {hardware:requested,accountId};
  const live=resolveLive(provider,view,name,accountId);
  assertAvailable(ctx,live,true);
  const hardware=VALID_GPU_TIERS.find(hw=>hw===live.hardware);
  if(!hardware)throw invalid();
  return {accountId,hardware,gpuName:live.gpuName,selected:{...live}};
}

// Long preflight and model checks can outlive a previously visible session.
export async function refreshCompatReuse(ctx:PluginContext,provider:ComputeProvider,selected:ComputeSession) {
  const {view,accountId}=await overview(provider,selected.accountId);
  const live=resolveLive(provider,view,selected.name,accountId);
  if(!sameComputeSession(selected,live))throw invalid();
  assertAvailable(ctx,live,true);
}

export function claimCompatSession(ctx:PluginContext,provider:ComputeProvider,session:ComputeSession,run:RunRecord,
  accountId:string,hardware:GpuTier,selected?:ComputeSession,fallbacks?:readonly GpuTier[]) {
  const current=ctx.runs.getRun(run.id);
  if(!current||current.kind!=='train'||current.pluginId!==ctx.pluginId||current.providerId!==provider.id||
      current.legacyReadOnly||current.startedAt!==run.startedAt||current.engineId!==run.engineId||
      current.remoteRunDir!==run.remoteRunDir||current.config.launchPending!==false||current.session||
      (current.status!=='grabbing'&&current.status!=='cancelling'))throw invalid();
  requireIdentity(provider,session,accountId);
  if (selected ? (!sameComputeSession(selected,session)||session.reused!==true||session.watchdogArmed||session.autoStopAt) :
      (session.reused!==false||session.hardware!==hardware&&!fallbacks?.some(hw=>hw===session.hardware)))throw invalid();
  const pending=provider.listPendingAllocations?.();
  if (pending?.some(p=>p.endpoint===session.endpoint||p.sessionName===session.name&&p.accountId===session.accountId)) throw held();
  assertAvailable(ctx,session,!!selected);
  return lock(ctx,session,run.id,run.title);
}

function lock(ctx:PluginContext,session:ComputeSession,id:string,title:string):Disposable {
  requireLocks(ctx);
  const key=computeSessionKey(session);
  const handle=ctx.runs.acquireSessionLock!(key,id,'训练 · '+title);
  if(!handle)throw held();
  if(ctx.runs.getSessionLockOwner!(key)?.ownerRunId!==id){void handle.dispose();throw held();}
  return handle;
}

export function ownsCompatSession(ctx:PluginContext,run:RunRecord,session:ComputeSession,live=ctx.runs.getRun(run.id)) {
  return !!live && live.kind==='train' && !live.legacyReadOnly && live.pluginId===ctx.pluginId && live.id===run.id &&
    live.engineId===run.engineId && live.providerId===session.providerId && live.remoteRunDir===run.remoteRunDir &&
    !['failed','completed','stopped'].includes(live.status)&&live.startedAt===run.startedAt && live.session?.status==='running' && !live.session.unmanaged &&
    sameComputeSession(session,live.session) && ctx.runs.getSessionLockOwner?.(computeSessionKey(session))?.ownerRunId===run.id;
}

export async function reconnectCompatSession(ctx:PluginContext,provider:ComputeProvider,run:RunRecord) {
  const saved=run.session;
  requireLocks(ctx);
  if(!saved || saved.providerId!==run.providerId || !saved.accountId || saved.unmanaged || saved.status!=='running')throw invalid();
  const {view,accountId}=await overview(provider,saved.accountId);
  const current=resolveLive(provider,view,saved.name,accountId);
  if(!sameComputeSession(saved,current)||run.config.expectedAccountId && run.config.expectedAccountId!==accountId)throw invalid();
  if([current.releaseHold,ctx.runs.getSessionReleaseHold?.(current)].some(h=>h==='unarchived'||h==='paused'||
      h==='pending'&&run.config.launchPending!==true))throw held();
  const key=computeSessionKey(saved);
  const owner=ctx.runs.getSessionLockOwner?.(key);
  if(owner && owner.ownerRunId!==run.id || current.lockOwner && current.lockOwner.ownerRunId!==run.id)throw held();
  const handle=owner?undefined:lock(ctx,saved,run.id,run.title);
  if(!ownsCompatSession(ctx,run,saved)){
    await handle?.dispose();
    throw invalid();
  }
  return {live:{...current,reused:saved.reused!==false||!!current.reused},handle};
}
