import {freezeSelection,frozenSelection} from './rebuild.js';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {computeSessionKey,pendingForSession,sameComputeSession,type PluginContext,type RunRecord,type ComfyInstallRequest,type ComfyWorkloadPort,
  type ComputeSession,type ResourceReference} from '@stelaxis/plugin-sdk';
import {backups,type Backups} from './backup.js';
import {createComfyRunner,type ComfyRunnerDeps} from './comfyRunner.js';
import {type ComfyPresetStore} from './comfyPresets.js';
import {type Lifecycle} from './deployment.js';
import {syncLaunch} from './syncLaunch.js';
import {hotInstall,type HotInstallSelection} from './hotInstall.js';
import {launchPlan,type LaunchPlan,installMissing,sourcesAsync} from './launchPlan.js';
import {monitor,sameSession,protectedSession,type Monitor} from './monitor.js';
import {suggestAvailablePort} from './portProbe.js';
import {readRemote,diskPlan,checkDisk,validatedOutputRoot,type Channel} from './remote.js';
import {environment} from './environment.js';

type Runner=ReturnType<typeof createComfyRunner>;
interface Slot{
  runId:string;runner:Runner;port:number;io?:Channel;monitor?:Monitor;backup?:Backups;
  stopping:boolean;busy:boolean;abort:AbortController;
}
export type FleetDeps=ComfyRunnerDeps&{installationsJsonPath?:string};
export const v3=(r:RunRecord)=>typeof r.config?.__comfyInstance==='string';
export function scoped(ctx:PluginContext,tag?:string){
  const include=(run:RunRecord)=>run.kind!=='comfyui'||(tag?run.config.__comfyInstance===tag:!v3(run));
  const runs:PluginContext['runs']={...ctx.runs,
    listRuns:f=>ctx.runs.listRuns({...f,limit:500}).filter(include).slice(0,f?.limit??500),
    getRun:id=>{const run=ctx.runs.getRun(id);return run&&include(run)?run:null;},
  };
  return {...ctx,runs};
}
export function reviewId(p:LaunchPlan){
  return createHash('sha256').update(JSON.stringify([p.plan,p.report,p.lockId,p.flags.fillDependencies,p.cacheMode,
    {...p.req,idempotencyKey:undefined},p.local,p.selectedModels,p.existing&&sessionIdentity(p.existing)])).digest('hex');
}
const sessionIdentity=(s:ComputeSession)=>[s.accountId,s.startedAt,computeSessionKey(s)];
export function createFleet(ctx:PluginContext,store:ComfyPresetStore,deps:FleetDeps){
  const pool=new Map<string,Slot>(),pending=new Set<string>(),reserved=new Set<number>();
  const env=environment(ctx);
  const get=(id:string)=>{
    const slot=pool.get(id);if(!slot)throw new Error('找不到此实例，请刷新');return slot;
  };
  const all=()=>ctx.runs.listRuns({kind:'comfyui',pluginId:ctx.pluginId,limit:500}).filter(v3);
  const dispose=(id:string)=>{
    const slot=pool.get(id);
    if(!slot)return;
    pool.delete(id);slot.monitor?.dispose();slot.abort.abort();slot.runner.dispose();
  };
  function attach(slot:Slot,io:Channel,out?:string){
    const runId=slot.runId;
    slot.io={...io,signal:AbortSignal.any([slot.abort.signal,io.signal])};
    const root=slot.runner.getOutputRoot();
    slot.backup=backups(ctx,runId,slot.io,out||'/content/ComfyUI/output',root);
    if(!deps.noBackground)void slot.backup.refresh().catch(()=>{
      ctx.runs.appendLog(runId,'warn','输出回传与备份基线将在下次检查时重试');
    });
    slot.monitor=monitor(ctx,runId,slot.io,slot.port,slot.backup,{...deps,onLost:()=>dispose(runId)});
    ctx.events.emit({type:'comfyui.instance.changed',runId});
  }
  function make(tag:string,port:number,plan?:LaunchPlan,frozen?:Awaited<ReturnType<typeof freezeSelection>>){
    const slot:Slot={runId:'',port,abort:new AbortController(),busy:false,stopping:false,runner:undefined!};
    let output:string|undefined;
    const hooks:Lifecycle={
      preset:plan?.preset,syncLocalModels:Boolean(plan?.selectedModels.length),transferAssets:plan?.transferAssets,
      favoriteAsset:plan?.favoriteAsset,accountId:plan?.accountId??'',
      config:{__comfyInstance:tag,__frozen:frozen,__comfyOptions:plan?.flags,__envPlan:plan?.plan,__envLock:plan?.lockId,
        __sources:plan?.report.models.map(m=>m.sourceId).filter(Boolean)??[]},
      async prepare(id,io,drive,preserve){
        if(!plan)throw new Error('启动计划缺失');
        output=drive;
        if(plan.existing&&!sameSession(plan.existing,io.session))throw new Error('会话在确认后变化');
        const info=await readRemote(io,true);
        if(info.alive)preserve();
        const disk=diskPlan(plan.assets,plan.plan.nodes.length,info.available,plan.snapshotBytes,info.alive);
        checkDisk(disk);
        const run=ctx.runs.getRun(id);
        if(!run)throw new Error('实例已失效');
        let lock=plan.lockId;
        if(!info.alive){
          const snap=await env.realize(io,plan.plan,info.available,plan.lockId,plan.flags.snapshot);
          lock=snap.lock;
        }else{
          output=validatedOutputRoot(info.outputRoot);lock=undefined;
          ctx.runs.appendLog(id,'info','复用运行中的 ComfyUI，保留服务与现有队列');
        }
        ctx.runs.updateRun(id,{config:{...run.config,__envLock:lock,__outputRoot:output||'/content/ComfyUI/output'}});
        if(plan.flags.fillDependencies)await installMissing(ctx,io,plan.report,plan.folders.root,plan.selectedModels);
        return {reuse:info.alive};
      },
      sync(io,delivery){
        if(!plan)throw new Error('缺少同步计划');
        return syncLaunch(ctx,io,plan,delivery);
      },
      ready(id,io){slot.runId=id;pool.set(id,slot);attach(slot,io,output);},
      failed:id=>{dispose(id);ctx.events.emit({type:'comfyui.instance.changed',runId:id});},
    };
    slot.runner=createComfyRunner(scoped(ctx,tag),store,{...deps,lifecycle:hooks});
    return slot;
  }
  async function launch(input:unknown,signal:AbortSignal,original?:RunRecord){
    const old=original?await frozenSelection(ctx,original,signal):undefined;
    const p=await launchPlan(ctx,store,input,signal,deps.installationsJsonPath,true,old);
    if(p.flags.preflightId&&p.flags.preflightId!==reviewId(p))throw new Error('启动计划在体检后已变化，请重新确认');
    const key=original?createHash('sha256').update('restore-'+original.id).digest('hex').slice(0,40):p.req.idempotencyKey??randomUUID();
    const existing=all().find(r=>r.config.idempotencyKey===key);
    if(existing)return {ok:true,run:existing,idempotencyKey:key};
    if(pending.has(key))throw new Error('相同请求正在处理中');
    if(p.disk.shortage!==null)checkDisk(p.disk);
    pending.add(key);
    let port:number|null=null;
    try{
      const taken=new Set([...reserved,...[...pool.values()].map(s=>s.monitor?.state.port??s.port)]);
      port=await suggestAvailablePort(p.req.localPort,deps.isPortOccupied,{excludePorts:taken});
      if(!port||reserved.has(port))throw new Error('没有空闲本机端口');
      reserved.add(port);
      signal.throwIfAborted();
      const tag=randomUUID(),slot=make(tag,port,p,await freezeSelection(ctx,p,signal,old));
      const result=await slot.runner.start({...p.req,cloudModelAssets:p.checkedAssets,localPort:port,idempotencyKey:key},signal);
      if(!('run' in result.body)||!result.body.run){
        slot.runner.dispose();
        throw new Error('error'in result.body?String(result.body.error):'无法启动');
      }
      const run=result.body.run;
      slot.runId=run.id;pool.set(run.id,slot);
      if(port!==p.req.localPort)ctx.runs.appendLog(run.id,'info','原端口已占用，改用 127.0.0.1:'+port);
      return {ok:true,run,idempotencyKey:key,localPort:port};
    }finally{pending.delete(key);if(port)reserved.delete(port);}
  }
  async function reattach(run:RunRecord){
    if(!run.session||!v3(run)||pool.has(run.id))return;
    const slot=make(String(run.config.__comfyInstance),run.metrics.localPort??8188);
    slot.runId=run.id;
    const provider=ctx.registry.getComputeProvider(run.providerId);
    if(!provider)throw new Error('算力插件已停用');
    try{
      await slot.runner.reattach(run);
      pool.set(run.id,slot);
      const io={provider,session:run.session,signal:slot.abort.signal};
      const out=typeof run.config.__outputRoot==='string'&&run.config.__outputRoot
        ?validatedOutputRoot(run.config.__outputRoot):validatedOutputRoot((await readRemote(io)).outputRoot);
      attach(slot,io,out);
    }catch(e){slot.runner.dispose();pool.delete(run.id);throw e;}
  }
  async function confirmLive(slot:Slot,release=false,ownsBusy=false){
    const io=slot.io;
    if(!io||slot.stopping||slot.busy&&!ownsBusy||ctx.runs.getRun(slot.runId)?.status!=='running')throw new Error('实例不可用或正忙');
    const result=await io.provider.getOverview({bypassCache:true});
    const matches=result.sessions.filter(s=>s.endpoint===io.session.endpoint);
    const active=matches.length===1?matches[0]:undefined;
    if(release&&(!active||protectedSession(active)||protectedSession(io.session)||active.releaseHold==='reused'))
      throw new Error('G4 或复用会话保持连接，无法核实身份时也不会释放');
    if(!result.connected||!result.canMutate||result.sessionsFresh!==true||result.activeAccountId!==io.session.accountId||
       !active||active.status!=='running'||!sameComputeSession(io.session,active)||active.unmanaged||
       pendingForSession(result,active)||pendingForSession({...result,pendingAllocations:io.provider.listPendingAllocations?.()},active)||
       (active.lockOwner&&active.lockOwner.ownerRunId!==slot.runId)||
       (active.releaseHold&&active.releaseHold!=='busy'&&(release||active.releaseHold!=='reused'))||
       slot.io!==io||slot.stopping||slot.busy&&!ownsBusy||io.signal.aborted||
      ctx.runs.getSessionLockOwner?.(computeSessionKey(active))?.ownerRunId!==slot.runId)throw new Error('会话或占用状态已变化');
    return io;
  }
  async function withBusy<T>(slot:Slot, action:(io:Channel)=>Promise<T>,release=false) {
    if(slot.busy||slot.stopping)throw new Error('此实例正在处理其他操作');
    slot.busy=true;
    try{return await action(await confirmLive(slot,release,true));}
    finally{slot.busy=false;}
  }
  function install(id:string,req:HotInstallSelection){
    const slot=get(id);
    return withBusy(slot,async io=>{
      if(req.kind==='node')await slot.backup?.refresh();
      const result=await hotInstall(ctx,io,req,undefined,[],(await sourcesAsync(ctx,deps.installationsJsonPath)).root);
      if(result.ok&&req.kind==='node')await slot.backup?.refresh();
      return result;
    });
  }
  async function stop(id:string,action:'disconnect'|'backup'|'discard'|'cancel'){
    if(action==='cancel')return {ok:true,cancelled:true};
    const slot=get(id),release=action!=='disconnect';
    const stopLocal=async()=>{
      slot.stopping=true;
      try{
        const result=await slot.runner.stop({runId:id,stopSession:release});
        if(result.status!==200)throw new Error('error'in result.body?String(result.body.error):'停止未完成');
        dispose(id);
        return result.body;
      }finally{slot.stopping=false;}
    };
    if(!release){
      if(slot.stopping||slot.busy)throw new Error('此实例正在处理其他操作');
      return stopLocal();
    }
    return withBusy(slot,async()=>{
      if(action==='backup'){
        if(!slot.backup)throw new Error('无法核实备份状态');
        await slot.backup.backup();
        await slot.backup.refresh([],true);
        const state=slot.backup.status();
        if(state.dirtyWorkflows||state.dirtyNodes)throw new Error('云端又有变化，请再次备份');
        await confirmLive(slot,true,true);
      }
      return stopLocal();
    },true);
  }
  function list(){
    return all().filter(r=>pool.has(r.id)||r.status==='failed').slice(0,40).map(r=>{
      const s=pool.get(r.id),m=s?.monitor?.state,port=m?.port??r.metrics.localPort;
      return {id:r.id,name:r.session?.name??r.title,status:r.status,hardware:r.session?.hardware??r.config.hardware,
        active:!!s&&r.status==='running',protected:!r.session||protectedSession(r.session),message:r.metrics.message,
        localUrl:port?'http://127.0.0.1:'+port:undefined,lock:r.config.__envLock,started:r.startedAt,authUrl:r.metrics.authUrl,
        connection:m,backup:s?.backup?.status()};
    });
  }
  const port:ComfyWorkloadPort={id:ctx.pluginId,hotInstallAsset:install,listActiveInstances:async()=>list()
    .filter(r=>r.active&&r.connection?.connected&&r.localUrl).map(r=>({instanceId:r.id,runId:r.id,
      sessionName:r.name,localUrl:r.localUrl!,hardware:String(r.hardware)}))};
  ctx.registry.registerComfyWorkload?.(port);
  ctx.registry.registerResourceRefProvider?.(():ResourceReference[]=>all().filter(r=>pool.has(r.id)).flatMap(r=>{
    const ids=Array.isArray(r.config.__sources)?r.config.__sources:[];
    return [r.config.storageFavorite,...ids].filter((i):i is string=>typeof i==='string'&&!!i)
      .map(resourceId=>({resourceType:'model_source',resourceId,refLabel:r.title}));
  }));
  ctx.subscriptions.push({dispose(){for(const id of [...pool.keys()])dispose(id);}});
  return {launch,list,get,env,install,stop,reattach,confirmLive,withBusy};
}
export type Fleet=ReturnType<typeof createFleet>;
