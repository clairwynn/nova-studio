import os from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeSessionKey, type ComputeProvider, type ComputeSession, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import { confirmedCompatProvider } from '../src/compatRelease.js';
import { inspectCompatSession } from '../src/compatSession.js';
import { pendingCompatLaunch } from '../src/compatLaunch.js';
import { executeTrainPipeline, type TrainPipelineArgs } from '../src/trainLaunch.js';
import { createReattachHandler } from '../src/trainReattach.js';
import { createTrainStartController } from '../src/trainRunner.js';
import { createCancelTrainingInternal, registerInterventionRoutes } from '../src/runIntervention.js';
import type { PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import { monitorRemoteAndFinish, type ActiveRunControl } from '../src/monitor.js';

vi.mock('../src/assetPrep.js',()=>({ensureTrainingAssets:async()=>({ok:true,resolvedPaths:{}})}));
vi.mock('../src/preflight.js',()=>({
  runPostAcquirePreflight:async()=>({ok:true,checks:[],availableVramGb:24,assetBytesTotal:0}),
  markProfileSmokeSeen:vi.fn(),
}));
vi.mock('../src/smokeTest.js',()=>({
  executeCloudSmokeTest:async()=>({executed:false,ok:true}),smokeResultToCheckItem:()=>undefined,
}));
vi.mock('../src/trainingDiagnosis.js',()=>({
  diagnoseTerminalTrainingError:async()=>null,diagnosticSecrets:()=>[],redactDiagnosticText:(msg:string)=>msg,
}));
vi.mock('../src/monitor.js',()=>({monitorRemoteAndFinish:vi.fn(async()=>{})}));
beforeEach(()=>vi.clearAllMocks());

type Outcome='success'|'blank'|'error'|'reject'|'lost'|'foreign';
function fixture(outcome:Outcome='success',reuse=false) {
  const selected:ComputeSession={id:'session',name:'same-label',accountId:'account',endpoint:'physical',
    providerId:'provider',startedAt:'2026-12-30',hardware:'L4',status:'running',reused:reuse};
  const allocated={...selected},live={...selected};
  const root='/content/runs/train-case';
  const row:RunRecord={id:'train-case',pluginId:'trainer',kind:'train',title:'demo',providerId:'provider',
    engineId:'external',session:null,remoteRunDir:root,status:'preflight',config:{launchPending:false,_idempotencyKey:'one'},
    metrics:{},autoStop:true,startedAt:1,updatedAt:1,finishedAt:null,logOffset:0};
  const trace:string[]=[];
  const state={owner:'',fresh:true,visible:true,duplicate:false,persist:true,hold:'',found:true,wrongKey:false};
  const ctrl:ActiveRunControl={runId:row.id,abort:new AbortController(),cancelled:false,stopSessionRequested:false};
  const exec=vi.fn(async(_s:ComputeSession,command:string)=>{
    const reply=(stdout='')=>({ok:true,exitCode:0,stderr:'',stdout});
    if(command.includes('setsid bash')){
      trace.push('dispatch');
      expect(row.status).toBe('installing');
      expect(row.config.launchPending).toBe(true);
      expect(command).toContain('mkdir -- .launch-claimed');
      expect(command).toContain('test ! -e train.pid');
      expect(state.owner).toBe(row.id);
      if(outcome==='lost')throw new Error('offline after send');
      if(outcome==='error')return {ok:false,exitCode:1,stdout:'',stderr:'missing response'};
      if(outcome==='reject')return {ok:false,exitCode:73,stdout:'STELAXIS_COMPAT_REJECTED:'+row.config.compatLaunchId,stderr:''};
      if(outcome==='blank')return reply();
      return reply('STELAXIS_COMPAT_STARTED:'+(outcome==='foreign'?'other':row.config.compatLaunchId));
    }
    if(command.includes('STELAXIS_COMPAT_FOUND:')){
      trace.push('probe');
      expect(command).toContain(root);
      expect(command).toContain('.launch-claimed/id');
      expect(command).not.toContain('setsid');
      expect(command).not.toContain('rm -f');
      return reply(state.found?'STELAXIS_COMPAT_FOUND:'+(state.wrongKey?'another':row.config.compatLaunchId):'');
    }
    return reply();
  });
  const engine={id:row.engineId,buildJobFiles:()=>[],buildLaunchScript:()=>':',buildInstallScript:()=>':'};
  const provider={
    id:selected.providerId,supportsAccountBoundAcquire:true,
    getOverview:vi.fn(async()=>({connected:true,canMutate:true,providerId:selected.providerId,
      activeAccountId:selected.accountId,accounts:[{id:selected.accountId,active:true}],sessionsFresh:state.fresh,
      sessions:state.duplicate?[live,{...live,name:'alias'}]:state.visible?[live]:[]})),
    acquire:vi.fn(async()=>allocated),releaseConfirmedSession:vi.fn(async()=>{}),exec,uploadFile:vi.fn(async()=>{}),
    packAndUploadDir:vi.fn(async()=>({fileCount:1,archiveBytes:10})),release:vi.fn(),downloadAndExtractDir:vi.fn(),
  };
  const runs={
    getRun:()=>structuredClone(row),listRuns:()=>[structuredClone(row)],appendLog:vi.fn(),
    updateRun:(_id:string,patch:Partial<RunRecord>)=>{
      if(patch.config?.launchPending&& !state.persist)return null;
      if(patch.config?.launchPending===true)trace.push('persist');
      if(patch.status==='running')trace.push('running');
      Object.assign(row,{...patch,config:{...row.config,...patch.config},metrics:{...row.metrics,...patch.metrics}});
      return structuredClone(row);
    },
    getSessionLockOwner:()=>state.owner?{ownerRunId:state.owner,label:'other'}:null,
    acquireSessionLock:vi.fn((key:string,id:string)=>{
      if(state.owner||key!==computeSessionKey(selected))return null;
      trace.push('lock');state.owner=id;
      return {dispose(){if(state.owner===id)state.owner='';}};
    }),
    getSessionReleaseHold:()=>state.hold||undefined,
  };
  const ctx={pluginId:row.pluginId,runs,events:{emit:vi.fn()},registry:{getComputeProvider:()=>provider,getTrainingEngine:()=>engine},
    settings:{getCore:()=>''}} as unknown as PluginContext;
  const args={
    ctx,ctrl,run:structuredClone(row),provider,engine,profile:{id:'profile'},profileId:'profile',dataset:{localPath:'synthetic'},
    body:{hardware:'L4',reuseSession:reuse?selected.name:undefined},selectedSession:reuse?selected:undefined,
    grabLock:{dispose(){trace.push('drop-grab');}},cleanupControl:vi.fn(),resolvedConfig:{},extraConfig:{},
    remoteRunDir:root,remoteDatasetDir:root+'/dataset',remoteOutputDir:root+'/output',remoteSecretsPath:root+'/secrets.env',
    resumePath:'',safeJobName:'demo',expectedAccountId:'account',effectiveUseDrive:false,protectedG4:false,enableSmokeTest:false,
  } as unknown as TrainPipelineArgs;
  const attach=createReattachHandler(ctx,new Map(),vi.fn(),os.tmpdir);
  const inspect=()=>inspectCompatSession(ctx,provider as unknown as ComputeProvider,selected.name,'L4','account');
  return {row,state,trace,ctrl,ctx,provider,selected,live,allocated,inspect,run:()=>executeTrainPipeline(args),
    reconnect:()=>attach(structuredClone(row))};
}

describe('legacy engine launch handoff',()=>{
  it('requires an explicit boolean and matching run IDs before granting a stop request',async()=>{
    const h=fixture();
    const routes=new Map<string,PluginRouteDefinition>();
    const controls=new Map([[h.row.id,h.ctrl]]);
    registerInterventionRoutes({...h.ctx,registerRoute(route){routes.set(route.path,route);return {dispose(){}};}},controls);
    const submit=(stopSession:unknown,runId=h.row.id)=>routes.get('/runs/:id/cancel')!.handler({
      method:'POST',path:'/cancel',body:{runId,stopSession},headers:{},params:{id:h.row.id},query:{},signal:new AbortController().signal,
    });
    for(const invalid of ['false','true',1,0,{},null])expect((await submit(invalid)).status).toBe(400);
    expect((await submit(true,'different')).status).toBe(400);
    expect(h.ctrl.cancelled).toBe(false);
    expect((await submit(false)).body).toMatchObject({ok:true,stopSessionRequested:false});
    expect(h.ctrl.stopSessionRequested).toBe(false);
    expect(h.provider.release).not.toHaveBeenCalled();
    expect(h.provider.releaseConfirmedSession).not.toHaveBeenCalled();
  });
  it('requires a fresh visible instance and an exclusive host lock, including on recheck before acquire',async()=>{
    const h=fixture('success',true);
    expect((await h.inspect()).selected?.endpoint).toBe('physical');
    for(const flag of ['visible','fresh','duplicate'] as const){
      h.state[flag]=!h.state[flag];await expect(h.inspect()).rejects.toThrow();h.state[flag]=!h.state[flag];
    }
    h.provider.getOverview.mockRejectedValueOnce(new Error('offline'));
    await expect(h.inspect()).rejects.toThrow();
    h.state.hold='unarchived';
    await expect(h.inspect()).rejects.toThrow();
    h.state.hold='';
    h.live.startedAt='replacement';
    await h.run();
    expect(h.provider.acquire).not.toHaveBeenCalled();
    expect(h.provider.exec).not.toHaveBeenCalled();
    const noLock=fixture();
    delete noLock.ctx.runs.acquireSessionLock;
    await expect(noLock.inspect()).rejects.toThrow(/端点锁/);
  });

  it('checks the returned physical session before any connection, upload or release',async()=>{
    for(const change of [{id:'other'},{startedAt:'later'},{accountId:'other'},{endpoint:'other'},{reused:false},
      {unmanaged:true},{status:'stopping'},{hardware:'T4'},{autoStopAt:3},{watchdogArmed:true}]){
      const h=fixture('success',true);
      Object.assign(h.allocated,change);
      await h.run();
      expect(h.row.status).toBe('failed');
      expect(h.provider.exec).not.toHaveBeenCalled();
      expect(h.provider.uploadFile).not.toHaveBeenCalled();
      expect(h.provider.release).not.toHaveBeenCalled();
    }
    const locked=fixture();
    locked.state.owner='other';
    await locked.run();
    expect(locked.state.owner).toBe('other');
    expect(locked.provider.exec).not.toHaveBeenCalled();
    expect(locked.provider.release).not.toHaveBeenCalled();
  });

  it('takes the endpoint before dropping the global lock and commits running only after the bound response',async()=>{
    const h=fixture('success',true);
    await h.run();
    expect(h.trace.slice(0,5)).toEqual(['lock','drop-grab','persist','dispatch','running']);
    expect(h.row.config.launchPending).toBe(false);
    expect(monitorRemoteAndFinish).toHaveBeenCalledWith(expect.objectContaining({run:expect.objectContaining({autoStop:false})}));
  });

  it('does not dispatch without a durable intent and treats a bound negative acknowledgement as a rejection',async()=>{
    const h=fixture();
    h.state.persist=false;
    await h.run();
    expect(h.trace).not.toContain('dispatch');
    expect(h.row.status).toBe('failed');
    const denied=fixture('reject');
    await denied.run();
    expect(denied.row.status).toBe('failed');
    expect(denied.row.config.launchPending).toBe(false);
    expect(denied.state.owner).toBe('');
    expect(denied.provider.release).not.toHaveBeenCalled();
  });

  for(const outcome of ['lost','blank','error','foreign'] as const)it('keeps '+outcome+' pending without releasing, cancelling or dispatching twice',async()=>{
    const h=fixture(outcome);
    await h.run();
    expect(h.row).toMatchObject({status:'installing',config:{launchPending:true},metrics:{autoStopped:false}});
    expect(h.state.owner).toBe(h.row.id);
    expect(pendingCompatLaunch(h.ctx)).toBe(true);
    expect(monitorRemoteAndFinish).not.toHaveBeenCalled();
    const cancel=createCancelTrainingInternal(h.ctx,new Map([[h.row.id,h.ctrl]]));
    expect(cancel(h.row.id,{stopSession:true})).toMatchObject({ok:false,status:409});
    expect(h.ctrl.cancelled).toBe(false);
    const api=createTrainStartController(h.ctx,new Map(),vi.fn(),os.tmpdir);
    expect(await api.startTraining({_idempotencyKey:'one'})).toMatchObject({ok:true,deduplicated:true});
    expect(h.provider.acquire).toHaveBeenCalledOnce();
    expect(h.provider.release).not.toHaveBeenCalled();
    expect(h.provider.releaseConfirmedSession).not.toHaveBeenCalled();
    expect(h.trace.filter(s=>s==='dispatch')).toHaveLength(1);
  });

  it('recovers only an exact claim and the original live session, without starting a second process',async()=>{
    const h=fixture('lost');
    await h.run();
    h.state.owner='';
    h.live.startedAt='different';
    await expect(h.reconnect()).rejects.toThrow();
    expect(h.trace).not.toContain('probe');
    h.live.startedAt=h.selected.startedAt;
    h.state.found=false;
    await expect(h.reconnect()).rejects.toThrow();
    h.state.found=true;h.state.wrongKey=true;
    await expect(h.reconnect()).rejects.toThrow();
    expect(h.row.config.launchPending).toBe(true);
    expect(h.provider.release).not.toHaveBeenCalled();
    h.state.wrongKey=false;
    await h.reconnect();
    expect(h.row).toMatchObject({status:'running',config:{launchPending:false}});
    expect(monitorRemoteAndFinish).toHaveBeenCalledOnce();
    expect(h.trace.filter(x=>x==='dispatch')).toHaveLength(1);
    expect(h.provider.acquire).toHaveBeenCalledOnce();
  });
});

describe('conditional release for compatibility workloads',()=>{
  it('uses rollback only for an explicitly confirmed prelaunch cancellation, never normal transfer failure',async()=>{
    const cancelled=fixture();
    cancelled.provider.acquire.mockImplementation(async()=>{
      cancelled.ctrl.cancelled=true;
      cancelled.ctrl.stopSessionRequested=true;
      cancelled.ctrl.abort.abort();
      cancelled.row.status='cancelling';
      return cancelled.allocated;
    });
    await cancelled.run();
    expect(cancelled.row.status).toBe('stopped');
    expect(cancelled.provider.releaseConfirmedSession).toHaveBeenCalledOnce();
    expect(cancelled.provider.release).not.toHaveBeenCalled();
    expect(cancelled.provider.exec).not.toHaveBeenCalled();
    const failed=fixture();
    failed.provider.packAndUploadDir.mockRejectedValueOnce(new Error('upload failed'));
    await failed.run();
    expect(failed.row.status).toBe('failed');
    expect(failed.provider.releaseConfirmedSession).not.toHaveBeenCalled();
    expect(failed.provider.release).not.toHaveBeenCalled();
  });

  async function finished() {
    const h=fixture();
    await h.run();
    const stored=structuredClone(h.row);
    h.row.status='finishing';
    const delivery={requiredTargets:['local','remote_drive'],completedTargets:['local','remote_drive'],failedTargets:[],
      archivedAllRequiredTargets:true,deliveryVerified:true,retryable:false,manifestSha256:'a'.repeat(64)};
    Object.assign(h.row.metrics,{deliveryState:delivery});
    const provider=confirmedCompatProvider(h.ctx,stored,h.ctrl,h.provider as unknown as ComputeProvider,h.allocated);
    return {...h,delivery,release:()=>provider.release(h.allocated)};
  }

  it('rechecks a complete frozen receipt and the exact original session before stopping',async()=>{
    const h=await finished();
    await h.release();
    expect(h.provider.releaseConfirmedSession).toHaveBeenCalledWith(expect.objectContaining({
      expectedActiveAccountId:'account',session:expect.objectContaining({endpoint:'physical',startedAt:'2026-12-30'})}));
    expect(h.provider.release).not.toHaveBeenCalled();
  });

  it('never falls back to releasing by name on stale, pending, unsupported or incomplete evidence',async()=>{
    type H=Awaited<ReturnType<typeof finished>>;
    const changes:Array<(h:H)=>void>=[
      h=>{h.live.startedAt='another';},h=>{h.live.gpuName='NVIDIA RTX PRO 6000';},
      h=>{h.state.owner='other';},h=>{h.state.hold='pending';},h=>{h.row.config.launchPending=true;},
      h=>{h.delivery.completedTargets.pop();},h=>{h.delivery.deliveryVerified=false;},
      h=>{h.delivery.manifestSha256='';},h=>{h.state.duplicate=true;},h=>{h.state.fresh=false;},
      h=>{delete (h.provider as unknown as ComputeProvider).releaseConfirmedSession;},
    ];
    for(const change of changes) {
      const h=await finished();
      change(h);
      await expect(h.release()).rejects.toThrow();
      expect(h.provider.release).not.toHaveBeenCalled();
      if(h.provider.releaseConfirmedSession)expect(h.provider.releaseConfirmedSession).not.toHaveBeenCalled();
    }
  });
});
