import { computeSessionKey, type ComputeProvider, type ComputeSession, type PluginContext } from '@stelaxis/plugin-sdk';

// Historical integration rigs implement the pre-lock SDK. Supply the missing host capabilities here.
export function compatHarness(ctx:PluginContext) {
  if(!ctx.runs.acquireSessionLock){
    const owners=new Map<string,{ownerRunId:string;label:string}>();
    ctx.runs.acquireSessionLock=(key,ownerRunId,label)=>{
      if(owners.has(key))return null;
      const token={ownerRunId,label};
      owners.set(key,token);
      return {dispose(){if(owners.get(key)===token)owners.delete(key);}};
    };
    ctx.runs.getSessionLockOwner=key=>owners.get(key)??null;
    ctx.runs.getSessionReleaseHold=s=>owners.has(computeSessionKey(s))?'busy':undefined;
  }
  for(const provider of ctx.registry.listComputeProviders())upgrade(provider);
  return ctx;
}

const wired=new WeakSet<ComputeProvider>();
function upgrade(provider:ComputeProvider) {
  if(wired.has(provider))return;
  wired.add(provider);
  const current=new Map<string,ComputeSession>();
  const overview=provider.getOverview.bind(provider);
  const acquire=provider.acquire.bind(provider);
  const exec=provider.exec.bind(provider);
  const identity=(s:ComputeSession,accountId?:string):ComputeSession=>({
    ...s,accountId:s.accountId??accountId,endpoint:s.endpoint??'test-ep-'+s.id,startedAt:s.startedAt??'test-time-'+s.id,
  });
  Object.assign(provider,{supportsAccountBoundAcquire:true});
  provider.getOverview=async opts=>{
    const view=await overview(opts);
    const activeAccountId=view.activeAccountId??view.accounts.find(a=>a.active)?.id;
    const sessions=view.sessions.map(s=>identity(s,activeAccountId));
    for(const s of current.values())if(!sessions.some(item=>item.id===s.id))sessions.push({...s});
    return {...view,sessionsFresh:view.sessionsFresh??true,activeAccountId,sessions};
  };
  provider.acquire=async(req,onEvent,signal)=>{
    const session=identity(await acquire(req,onEvent,signal),req.expectedAccountId);
    current.set(session.id,session);
    return session;
  };
  provider.releaseConfirmedSession=async request=>{
    const live=current.get(request.session.id);
    if(!live||request.session.endpoint!==live.endpoint||request.session.startedAt!==live.startedAt||
        request.expectedActiveAccountId!==live.accountId)throw new Error('fixture session changed');
    await provider.release(live);
    current.delete(live.id);
  };
  provider.exec=async(s,script,opts)=>{
    const result=await exec(s,script,opts);
    const marker=script.match(/STELAXIS_COMPAT_STARTED:[0-9a-f-]{36}/)?.[0];
    return marker&&result.ok&&result.exitCode===0?{...result,stdout:marker}:result;
  };
}
