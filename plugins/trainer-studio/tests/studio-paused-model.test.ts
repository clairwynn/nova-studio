import { describe, expect, it, vi } from 'vitest';
import type { PluginContext, PluginRouteDefinition, RunRecord, VerifiedModelInventory } from '@stelaxis/plugin-sdk';
import type { TrainStartController } from '../src/trainRunner.js';
import { registerNative } from '../src/v3/controller.js';
import { displayRun } from '../src/workbench/useRecords.js';
import { resumePayload } from '../src/v3/resume.js';

const manifestSha256 = 'a'.repeat(64), modelDigest = 'b'.repeat(64), packDigest = 'c'.repeat(64);
const proofId = '2b75c298-192f-405a-966a-f390e528f062';
const id = 'fixture-paused';
const request = {proofId,manifestSha256};
const config = {schemaVersion:3,mode:'engine',modelPackId:'anima',steps:1000};
function setup() {
  const routes = new Map<string,PluginRouteDefinition>();
  let row: RunRecord = {
    id, kind:'train', title:'Synthetic pause', status:'paused', providerId:'fixture',
    engineId:'stelaxis.training-engine', pluginId:'stelaxis.trainer-studio', session:null,
    config:{mode:'engine',launchAttempt:1,launchPending:false,modelDigest,packDigest,modelVariant:'base',
      derivative:'original',extraConfig:{stelaxisV3:config,stelaxisProofId:'expired'}},
    metrics:{verifiedHandoff:{step:20, weights:{path:'/tmp/checkpoint.safetensors',sha256:'d'.repeat(64),size:50},
      state:{path:'/tmp/state',manifestSha256}}},
    startedAt:0,updatedAt:20,finishedAt:null,logOffset:0,autoStop:false,
  };
  const model: VerifiedModelInventory = {
    modelPackId:'anima', family:'anima', variant:'base', derivative:'original', artifactSha256:modelDigest,
    packSha256:packDigest, roots:{repo:'repo'}, files:[{
      relative:'repo/main.safetensors',localPath:'/tmp/main.safetensors',bytes:1,sha256:'1'.repeat(64),
    }],
  };
  const verifiedModel = vi.fn(async (_id:string,_pack:string,_signal:AbortSignal)=>model);
  const engine = {verifiedModel};
  const getComputeProvider = vi.fn();
  const updateRun = vi.fn((_id:string, patch: {config:RunRecord['config']})=>{
    row = {...row,config:{...row.config,...patch.config},updatedAt:row.updatedAt+1};
    return row;
  });
  const ctx = {
    pluginId:row.pluginId,registerRoute:(route:PluginRouteDefinition)=>routes.set(route.path,route),
    subscriptions:[],registry:{getTrainingEngine:()=>engine,getComputeProvider},
    runs:{listRuns:()=>[],getRun:()=>row,updateRun},
  } as unknown as PluginContext;
  const {active} = registerNative(ctx,()=>'synthetic-output',{clearCaches:()=>undefined} as TrainStartController);
  const call = (body:unknown=request, signal=new AbortController().signal, route='runs/:id/recheck-model')=>{
    const path = '/v3/'+route;
    return routes.get(path)!.handler({method:'POST',path,query:{},params:{id},body,headers:{},signal});
  };
  return {ctx,model,verifiedModel,getComputeProvider,updateRun,call,active,row:()=>row};
}

describe('paused training model recheck',()=>{
  it('rebinds only a matching verified model and preserves the same paused run and exact checkpoint',async()=>{
    const f=setup();
    const before=structuredClone(f.row());
    expect((await f.call()).body).toEqual({ok:true,proofId,sha256:modelDigest});
    expect(f.verifiedModel).toHaveBeenCalledWith(proofId,'anima',expect.any(AbortSignal));
    expect(f.updateRun).toHaveBeenCalledTimes(1);
    expect(f.row()).toMatchObject({id,status:'paused',metrics:before.metrics,session:null,
      config:{extraConfig:{stelaxisV3:config,stelaxisProofId:proofId},launchAttempt:1,modelDigest,packDigest}});
    expect(resumePayload(f.ctx,id).extraConfig).toMatchObject({stelaxisProofId:proofId,
      stelaxisV3:{...config,resumeStatePath:'/tmp/state'},stelaxisHandoff:{runId:id,step:20,state:{manifestSha256}}});
    expect((await f.call({pausedRunId:id,extraConfig:{stelaxisProofId:'expired'}},undefined,'preflight')).status).toBe(409);
    expect(f.getComputeProvider).not.toHaveBeenCalled();
  });
  it.each([
    ['artifactSha256','f'.repeat(64)],['packSha256','e'.repeat(64)],['modelPackId','other'],
    ['variant','other'],['derivative','merge'],
  ])('rejects changed %s without crossing the compute boundary',async(key,next)=>{
    const f=setup();
    Object.assign(f.model,{[key]:next});
    expect((await f.call()).status).toBe(409);
    expect(f.updateRun).not.toHaveBeenCalled();
    expect(f.getComputeProvider).not.toHaveBeenCalled();
  });
  it('rejects extra parameters, stale state, concurrent resume and abandoned checks',async()=>{
    const f=setup();
    expect((await f.call({...request,config:{steps:1}})).status).toBe(400);
    expect((await f.call({...request,manifestSha256:'e'.repeat(64)})).status).toBe(409);
    f.row().config.launchPending=true;
    expect((await f.call()).status).toBe(409);
    expect(f.verifiedModel).not.toHaveBeenCalled();
    f.row().config.launchPending=false;
    const stop=new AbortController();
    f.verifiedModel.mockImplementationOnce(async()=>{stop.abort();return f.model;});
    expect((await f.call(request,stop.signal)).status).toBe(409);
    f.verifiedModel.mockImplementationOnce(async()=>{f.row().status='preflight';return f.model;});
    expect((await f.call()).status).toBe(409);
    expect(f.updateRun).not.toHaveBeenCalled();
    expect(f.getComputeProvider).not.toHaveBeenCalled();
  });
});

it('displays a partial historical receipt without exposing an invalid checkpoint',()=>{
  const row=setup().row();
  expect(displayRun(row)).toBe(row);
  const source=row.metrics.verifiedHandoff!;
  const bad={...row,metrics:{step:20,verifiedHandoff:{...source,state:{path:'/tmp/state',manifestSha256:''}}}};
  expect(displayRun(bad).metrics).toEqual({step:20});
  expect(bad.metrics.verifiedHandoff.state.path).toBe('/tmp/state');
  const partial:RunRecord=JSON.parse(JSON.stringify(bad));
  Reflect.deleteProperty(partial.metrics.verifiedHandoff!.state!,'manifestSha256');
  expect(displayRun(partial).metrics.verifiedHandoff).toBeUndefined();
  expect(displayRun(partial).status).toBe('paused');
});
