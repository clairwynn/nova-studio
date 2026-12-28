import {describe,it,expect,vi,afterEach} from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import type {PluginContext,RunRecord,VerifiedHandoff} from '@stelaxis/plugin-sdk';
import {WorkflowQueueStore} from '../src/queueStore.js';
import {WorkflowScheduler} from '../src/scheduler.js';
import {expandGridSweep,validateGridSweepRequest} from '../src/gridExpander.js';
import {configFor,guardQueueData,queueReferences} from '../src/queuePolicy.js';
import type {DispatchJobContext,WorkflowSettings} from '../src/types.js';

const roots:string[]=[];
afterEach(()=>{
  vi.restoreAllMocks();
  for(const dir of roots.splice(0)){
    if(path.dirname(fs.realpathSync.native(dir))!==fs.realpathSync.native(os.tmpdir())||!path.basename(dir).startsWith('sxc-q-'))throw Error('path');
    fs.rmSync(dir,{force:true,recursive:true,maxRetries:3});
  }
});
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const config=(jobName:string)=>({datasetId:'ds',engineId:'stelaxis.training-engine',profileId:'moss_image',
  extraConfig:{stelaxisProofId:'proof',stelaxisAssets:[{sourceId:'source'}],stelaxisV3:{
    schemaVersion:3,jobName,mode:'engine',modelPackId:'moss_image',datasets:[{id:'ds',resolution:[512]}],
    steps:40,batchSize:2,network:{linearDim:8},optimizer:{type:'adamw',lr:0.002},scheduler:{type:'constant'}}}});
const stage=(title:string,handoffMode?:string)=>{
  const payload=config(title);
  if(handoffMode==='resumeStatePath')payload.extraConfig.stelaxisV3.steps=80;
  return {title,config:payload,handoffMode};
};
function rig(){
  const dir=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'sxc-q-'));roots.push(dir);
  let now=Date.now();
  const calls:DispatchJobContext[]=[],runs=new Map<string,RunRecord>(),notifications:string[]=[];
  const target={id:'acct',active:true,balanceCu:75 as number|null,stale:false};
  const getOverview=async()=>({providerId:'unit',connected:true,canMutate:true,sessions:[],forwards:[],accounts:[target],activeAccountId:'acct'});
  const hot=vi.fn(async()=>({ok:true}));
  const ctx={pluginId:'stelaxis.workflow-automation',events:{emit:vi.fn()},registry:{
    listComputeProviders:()=>[{id:'unit'}],listTrainingEngines:()=>[{id:'stelaxis.training-engine'}],
    getComputeProvider:()=>({id:'unit',supportsAccountBoundAcquire:true,getOverview}),
    getComfyWorkload:()=>({listActiveInstances:async()=>[{instanceId:'solo'}],hotInstallAsset:hot}),
  },runs:{getRun:(id:string)=>runs.get(id)??null,listRuns:()=>[...runs.values()]}} as unknown as PluginContext;
  const settings:WorkflowSettings={failureThreshold:3,minBalanceCu:5,maxTotalCuBudget:50,
    defaultAutoRelay:false,webhookUrl:'',webhookFormat:'auto',webhookSecret:''};
  const start=()=>{
    const store=new WorkflowQueueStore(dir,()=>now++);
    const scheduler=new WorkflowScheduler({ctx,store,getSettings:()=>settings,now:()=>now++,executor:{
      checkTrainingReady:()=>({available:true}),
      dispatchJob:async job=>{
        calls.push(job);
        const id='job-'+calls.length;
        const run:RunRecord={id,startedAt:now++,updatedAt:now++,finishedAt:null,session:null,logOffset:0,kind:'train',
          engineId:'stelaxis.training-engine',pluginId:'stelaxis.trainer-studio',status:'running',providerId:'unit',
          title:job.item.title,autoStop:false,config:{_idempotencyKey:job.idempotencyKey},metrics:{}};
        runs.set(id,run);return {runId:id,accepted:true};
      },findRunByIdempotencyKey:k=>[...runs.values()].find(r=>r.config._idempotencyKey===k)??null,
    },notifier:{notify:async event=>{notifications.push(event.title);return {desktopEmitted:true,webhookAttempted:false,webhookOk:false};},
      redactSensitiveText:t=>t,validateWebhookUrl:()=>({ok:false})}});
    return {scheduler,store};
  };
  const finish=(id:string,output?:VerifiedHandoff,status:RunRecord['status']='completed',extra={})=>{
    const r={...runs.get(id)!,finishedAt:now++,status,metrics:{verifiedHandoff:output,step:20,spentCu:2,...extra}};
    runs.set(id,r);return r;
  };
  function proof(name:string):VerifiedHandoff{
    const folder=path.join(dir,name);fs.mkdirSync(folder);
    const weight=folder+'.safetensors';fs.writeFileSync(weight,name);
    const index:Record<string,unknown>={};
    for(const f of ['state.json','training.safetensors']){
      const text='{}';fs.writeFileSync(path.join(folder,f),text);
      index[f]={size:text.length,sha256:hash(text)};
    }
    const manifest=JSON.stringify({schemaVersion:3,binding:hash('binding'),step:20,reason:'completed',files:index,
      checkpoint:{name:path.basename(weight),sha256:hash(name)}});
    fs.writeFileSync(path.join(folder,'state_manifest.json'),manifest);
    return {step:20,weights:{path:weight,size:name.length,sha256:hash(name)},state:{path:folder,manifestSha256:hash(manifest)}};
  }
  return {...start(),start,dir,calls,hot,target,notifications,runs,settings,finish,proof};
}

describe('queue V3',()=>{
  it('rolls back a failed atomic replacement in memory and on disk and rejects secret-bearing inputs',async()=>{
    const h=rig();await h.scheduler.pause();
    const before=h.store.getState(),raw=fs.readFileSync(h.store.filePath,'utf8');
    vi.spyOn(fs,'renameSync').mockImplementationOnce(()=>{throw new Error('disk-full');});
    await expect(h.scheduler.enqueue({kind:'train_single',title:'test',payload:{}})).rejects.toThrow('disk-full');
    expect(h.store.getState()).toEqual(before);
    expect(fs.readFileSync(h.store.filePath,'utf8')).toBe(raw);
    expect(fs.readdirSync(h.dir).filter(f=>f.endsWith('.tmp'))).toEqual([]);
    for(const bad of [{headers:{Authorization:'test'}},{url:'https://host.invalid/weights?sig=private'},
      {userConfig:{token:'test'}}])expect(()=>guardQueueData(bad)).toThrow();
  });
  it('preserves manual holds when the queue restarts, reorders and retries with a new key',async()=>{
    const h=rig(),s=h.scheduler;
    await s.pause();
    const add=(title:string)=>s.enqueue({title,kind:'train_single',payload:config(title)});
    const a=await add('a'),b=await add('b'),c=await add('c');
    await s.edit(a.id,'pause');await s.edit(c.id,'up');s.dispose();
    const {scheduler:live,store}=h.start();await live.reconcileOnStartup();
    await live.resume(false);
    expect(h.calls[0]!.item.id).toBe(c.id);
    expect(store.getItem(a.id)!.manualPause).toBe(true);
    await live.edit(b.id,'delete');
    await expect(live.edit(c.id,'delete')).rejects.toThrow();
    await live.handleRunUpdated(h.finish('job-1',undefined,'failed'));
    await live.edit(c.id,'retry');
    expect(h.calls[0]!.idempotencyKey).not.toEqual(h.calls[1]!.idempotencyKey);
    expect(store.getItem(b.id)).toBeNull();
  });
  it('rejects unverified and older checkpoint events',async()=>{
    const h=rig(),a=await h.scheduler.enqueue({title:'a',kind:'train_single',payload:{}});
    const event={runId:'job-1',step:4,remotePath:'/r',syncedLocalPath:'/saved'};
    h.scheduler.handleCheckpointSaved(event);expect(h.store.getItem(a.id)?.latestCheckpointPath).toBeNull();
    Object.assign(h.runs.get('job-1')!.metrics,{lastSyncedCheckpoint:{...event,verified:true,
      localPath:'/saved',fileName:'model.safetensors',bytes:10,sha256:hash('sample'),syncedAt:5}});
    h.scheduler.handleCheckpointSaved(event);h.scheduler.handleCheckpointSaved({...event,step:2,syncedLocalPath:'/stale'});
    expect(h.store.getItem(a.id)?.verifiedCheckpoint?.sha256).toBe(hash('sample'));
    expect(h.store.getItem(a.id)?.latestCheckpointPath).toBe('/saved');
  });
  it('separates stale and missing balances from true zero and requires acknowledgement after a low balance',async()=>{
    const h=rig();h.settings.minBalanceCu=0;h.target.balanceCu=null;
    const item=await h.scheduler.enqueue({title:'unknown',kind:'train_single',payload:{}});
    const current=()=>h.store.getItem(item.id)!;
    expect(current().blockedReason).toContain('未知');
    h.target.balanceCu=99;h.target.stale=true;await h.scheduler.tick();
    expect(current().blockedReason).toContain('过期');
    h.target.stale=false;h.target.balanceCu=0;await h.scheduler.tick();
    expect(h.store.getState().circuitBreaker.reason).toContain('为零');
    h.target.balanceCu=88;await h.scheduler.tick();
    await expect(h.scheduler.resume()).rejects.toThrow('重置');
    expect(h.calls).toHaveLength(0);await h.scheduler.resume(true);expect(h.calls).toHaveLength(1);
  });
  it('holds the run meter against budget without booking a planned quote as actual cost',async()=>{
    const h=rig(),s=h.scheduler;
    const row=await s.enqueue({kind:'train_single',title:'meter',payload:config('a'),estimatedCu:4});
    const run=h.finish('job-1',undefined,'completed',{spentCu:undefined,estimatedRunCu:2.5});
    await s.handleRunUpdated(run);await s.handleRunUpdated(run);
    expect(h.store.heldCu()).toBe(2.5);
    expect(h.store.getState().totalSpentCu).toBe(0);
    expect(h.store.getItem(row.id)?.metrics.reportedCu).toBeUndefined();
    s.dispose();
    const reloaded=h.start();
    expect(reloaded.store.heldCu()).toBe(2.5);
    const receipt={...run,metrics:{...run.metrics,spentCu:1.7}};
    await reloaded.scheduler.handleRunUpdated(receipt);await reloaded.scheduler.handleRunUpdated(receipt);
    expect(reloaded.store.heldCu()).toBe(0);
    expect(reloaded.store.getState().totalSpentCu).toBe(1.7);
    expect(reloaded.store.getItem(row.id)?.metrics.reportedCu).toBe(1.7);
    reloaded.scheduler.dispose();
  });
  it('rejects a completed horizon, incompatible datasets and raw locks before dispatch',async()=>{
    const h=rig(),a=stage('a'),b=stage('b','resumeStatePath');
    const send=()=>h.scheduler.pipeline({title:'length',stages:[a,b]});
    b.config.extraConfig.stelaxisV3.steps=40;
    await expect(send()).rejects.toThrow('目标步数');
    b.config.extraConfig.stelaxisV3.steps=80;
    b.config.extraConfig.stelaxisV3.datasets[0]!.id='different';
    await expect(send()).rejects.toThrow('不兼容');
    configFor(b.config).rawOverride={locked:true};
    await expect(send()).rejects.toThrow('锁定');
    expect(h.calls).toHaveLength(0);
  });
  it('sends verified weights, then full state, then no file, and pushes only the final verified weight once',async()=>{
    const h=rig();
    const {pipelineId}=await h.scheduler.pipeline({title:'pipe',stages:[stage('a'),stage('b'),stage('c','resumeStatePath')],pushFinalToComfy:true});
    await h.scheduler.pipeline(stage('d','none'),pipelineId);
    const refs=()=>queueReferences(h.store.listItems()).map(r=>r.resourceId);
    expect(refs()).toEqual(expect.arrayContaining(['moss_image','ds','source']));
    for(let i=1;i<=4;i++){
      const output=h.proof('s'+i);
      const run=h.finish('job-'+i,output);
      await h.scheduler.handleRunUpdated(run);await h.scheduler.handleRunUpdated(run);
      if(i===1)expect(configFor(h.calls[i]!.item.payload).initWeightsPath).toBe(output.weights.path);
      if(i===2)expect(configFor(h.calls[i]!.item.payload).resumeStatePath).toBe(output.state!.path);
      if(i===3)expect(h.calls[i]!.item.handoff).toBeUndefined();
    }
    expect(new Set(h.calls.map(c=>c.idempotencyKey)).size).toBe(4);
    expect(h.store.getState().totalSpentCu).toBe(8);expect(h.hot).toHaveBeenCalledTimes(1);
    expect(h.store.getItem(pipelineId)?.pipeline).toMatchObject({index:3,push:'done'});
    expect(refs()).toHaveLength(0);expect(h.notifications).toHaveLength(1);
    h.scheduler.dispose();await h.start().scheduler.reconcileOnStartup();expect(h.hot).toHaveBeenCalledTimes(1);
  });
  it.each(['weights','state','mismatched-weight','no-state','changed-while-paused'])('stops at an invalid handoff (%s)',async fault=>{
    const h=rig(),s=h.scheduler;
    const {pipelineId}=await s.pipeline({title:'pipe',stages:[stage('a'),stage('b','resumeStatePath')]});
    const data=h.proof('sample');
    if(fault==='weights')fs.writeFileSync(data.weights.path,'broken');
    if(fault==='state')fs.writeFileSync(path.join(data.state!.path,'state.json'),'[]');
    if(fault==='mismatched-weight'){
      const file=path.join(data.state!.path,'state_manifest.json');
      const other=fs.readFileSync(file,'utf8').replace(hash('sample'),hash('unrelated'));
      fs.writeFileSync(file,other);data.state!.manifestSha256=hash(other);
    }
    if(fault==='no-state')delete data.state;
    if(fault==='changed-while-paused')await s.pause();
    await s.handleRunUpdated(h.finish('job-1',data));
    if(fault==='changed-while-paused'){fs.writeFileSync(data.weights.path,'broken');await s.resume();}
    expect(h.store.getItem(pipelineId)?.status).toBe('failed');
    expect(fs.existsSync(data.weights.path)).toBe(true);
    expect(h.calls).toHaveLength(1);
  });
  it('relays a no-drive interruption from a complete verified state only once',async()=>{
    const h=rig(),s=h.scheduler;
    const item=await s.enqueue({title:'relay',kind:'train_single',payload:config('sample'),autoRelayOnDisconnect:true,maxAutoRelays:1});
    const data=h.proof('relay');
    const deal=(id:string)=>h.finish(id,data,'failed',{failureKind:'disconnect',relayEligible:true});
    await s.handleRunUpdated(deal('job-1'));await s.handleRunUpdated(deal('job-1'));
    expect(h.calls[1]!.item.handoff?.state?.path).toBe(data.state!.path);
    await s.handleRunUpdated(deal('job-2'));expect(h.calls).toHaveLength(2);
    expect(h.store.getItem(item.id)?.status).toBe('failed');
  });
  it('mutates nested config values, caps at twelve before expansion, rejects unsafe axes and blocks overbudget enqueue',async()=>{
    const h=rig();
    const locked=config('locked');
    configFor(locked).rawOverride={locked:true,content:'{}',format:'json'};
    expect(()=>expandGridSweep({baseJobSpec:locked,axes:{dimensions:{rank:[8,16]}},estimatedCuPerJob:1})).toThrow('锁定');
    const req={baseJobSpec:config('v3'),axes:{dimensions:{learningRate:[1e-4,5e-5,3e-5],rank:[8,16],optimizer:['adamw','lion']}},
      maxCombinations:12,estimatedCuPerJob:1.5};
    const plan=expandGridSweep(req,{maxTotalCuBudget:17});
    expect(plan.items).toHaveLength(12);expect(plan.exceedsCuBudget).toBe(true);expect(plan.estimatedTotalCu).toBe(18);
    expect(configFor(plan.items[11]!.payload).optimizer).toMatchObject({lr:3e-5,type:'lion'});
    expect(req.baseJobSpec.extraConfig.stelaxisV3.optimizer.lr).toBe(0.002);
    await expect(h.scheduler.enqueueGrid(validateGridSweepRequest(req),plan)).rejects.toThrow('预算');
    expect(h.store.getState().items).toEqual([]);
    for(const change of [{steps:[4,8]},{'hooks.path':['bad']},{'optimizer.lr':[1]}]){
      expect(()=>expandGridSweep({...req,axes:{dimensions:{...req.axes.dimensions,...change}}})).toThrow();
    }
  });
});
