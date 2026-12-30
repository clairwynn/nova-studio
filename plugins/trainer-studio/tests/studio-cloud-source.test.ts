import { describe,expect,it,vi } from 'vitest';
import type { PluginContext,ModelPackMeta,StorageCloudProvider,VerifiedCloudModelFile,VerifiedModelInventory } from '@stelaxis/plugin-sdk';
import { verifyPublishedCloudLayout } from '../src/v3/cloudLayout.js';
import { cloudInventory,deployCloudModels,recheckCloudFiles } from '../src/v3/cloudModels.js';
import { componentRows } from '../src/workbench/modelSources.js';
import { datasetImageSize,datasetPairPart } from '../src/datasetImageSize.js';
import { evaluateDatasetHealthCheck } from '../src/preflightDataset.js';
import { summarizeDatasetHealth } from '../src/datasetHealth.js';
import { buildLaunchAttempt } from '../src/v3/launch.js';
import { specification, type Stage } from '../src/v3/stageFiles.js';

const sha='d'.repeat(64);
const revision='a'.repeat(40);
const files:VerifiedCloudModelFile[]=[
  ['transformer','synthetic-moss.safetensors'],['text_encoder','synthetic-qwen.safetensors'],['vae','synthetic-vae.safetensors'],
].map(([role,name])=>({relative:role+'/'+name,bytes:16,sha256:sha,asset:{role:'auxiliary',sourceType:'huggingface',repoOrUrl:'fixture/moss',
  revision,filename:name!,targetSubdir:'',requiresAuth:role==='text_encoder'}}));
const inventory:VerifiedModelInventory={
  modelPackId:'moss_image',family:'moss_image',variant:'base',derivative:'original',artifactSha256:sha,packSha256:sha,
  roots:{transformer:'transformer',text_encoder:'text_encoder',vae:'vae'},files:[],cloudFiles:files,
};
function fixture(){
  const check=vi.fn(async (_input:unknown)=>({ok:true,detail:'synthetic',metadata:{linkedSize:16,repoCommit:revision}}));
  const ensure=vi.fn(async(input:{remoteTargetDir:string})=>({ok:true,resolvedPaths:{auxiliary:input.remoteTargetDir+'/fixture'},
    elapsedMs:1,cacheHits:0,downloadedBytes:16}));
  const storage={id:'storage-fixture',checkSourceAccess:check,ensureAssetsOnSession:ensure} as unknown as StorageCloudProvider;
  const exec=vi.fn(async(_session:unknown,_script:string)=>({ok:true,exitCode:0,stdout:'STELAXIS_SOURCE_VERIFIED:'+sha,stderr:''}));
  const local=vi.fn();
  const ctx={registry:{getStorageProvider:()=>storage},events:{emit:vi.fn()}} as unknown as PluginContext;
  const signal=new AbortController();
  const stage={
    ctx,id:'synthetic-run',job:{storageId:storage.id,mirror:true,cache:true,target:{provider:{exec,uploadFile:local}}},
    session:{id:'made-up'},ctrl:{abort:signal},remote:{remoteRunDir:'/content/runs/synthetic-1'},
  } as unknown as Stage;
  return {ctx,stage,signal,storage,check,ensure,exec,local};
}

describe('cloud model proof transport',()=>{
  it('builds one launch bundle and checks its authorization before sending the launch script',async()=>{
    const revalidate=vi.fn();
    const engine={
      buildLaunchBundle:vi.fn(()=>({files:[],install:'fixture install',start:'fixture start',probe:'fixture probe',revalidate})),
      buildJobFiles:vi.fn(()=>[]),buildInstallScript:vi.fn(),buildLaunchScript:vi.fn(),buildSmokeTestScript:vi.fn(),
    };
    const stage={
      id:'fixture',session:{hardware:'L4'},remote:{remoteRunDir:'/content/runs/fixture-1',remoteDatasetDir:'/content/runs/fixture-1/datasets'},
      ctx:{registry:{getTrainingEngine:()=>engine}},
      job:{engine,smoke:true,proofId:'fixture-proof',model:inventory,sources:[{id:'fixture-dataset',name:'fixture'}],
        plan:{config:{},modelPackId:'moss_image',datasets:[{resolution:[1024]}]}},
    } as unknown as Stage;
    const attempt=await buildLaunchAttempt(stage,'fixture-probe');
    expect(attempt.probe).toBe('fixture probe');
    expect(engine.buildLaunchBundle).toHaveBeenCalledTimes(1);
    expect(engine.buildLaunchScript).not.toHaveBeenCalled();
    expect(engine.buildJobFiles).not.toHaveBeenCalled();
    await attempt.revalidate();
    expect(revalidate).toHaveBeenCalledTimes(1);
  });
  it('prechecks and publishes a pure-cloud three-component model with independent remote receipts',async()=>{
    const f=fixture();
    const selected=cloudInventory(inventory);
    await recheckCloudFiles(f.ctx,f.storage,selected,true,f.signal.signal);
    expect(f.check).toHaveBeenCalledTimes(3);
    expect(f.check.mock.calls[0]?.[0]).toMatchObject({filename:'synthetic-moss.safetensors',preferMirror:true});
    expect(f.check.mock.calls[1]?.[0]).toMatchObject({filename:'synthetic-qwen.safetensors',preferMirror:false});
    await deployCloudModels(f.stage,selected);
    expect(f.ensure).toHaveBeenCalledTimes(3);
    expect(f.local).not.toHaveBeenCalled();
    expect(f.exec.mock.calls[1]?.[1]).toContain('/models/text_encoder/synthetic-qwen.safetensors');
  });
  it('blocks wrong source size and rejects paths outside the proof',async()=>{
    const f=fixture();
    f.check.mockResolvedValueOnce({ok:true,detail:'different object',metadata:{linkedSize:17,repoCommit:revision}});
    await expect(recheckCloudFiles(f.ctx,f.storage,files,true,f.signal.signal)).rejects.toThrow('体积');
    expect(f.ensure).not.toHaveBeenCalled();
    expect(()=>cloudInventory({...inventory,cloudFiles:[{...files[0]!,relative:'../escape.safetensors'}]})).toThrow();
    expect(()=>cloudInventory({...inventory,cloudFiles:[files[0]!,files[0]!]})).toThrow('冲突');
    expect(()=>cloudInventory({...inventory,roots:{...inventory.roots,tokenizer:'not-present'}})).toThrow('缺少组件');
  });
  it('requires the MOSS companion roots and a distinct layout receipt before launch',async()=>{
    expect(()=>cloudInventory({...inventory,roots:{transformer:'transformer',vae:'vae'}})).toThrow('text_encoder');
    expect(()=>cloudInventory({...inventory,roots:{...inventory.roots,repo:'transformer'}})).toThrow('主模型入口');
    const f=fixture();
    await expect(verifyPublishedCloudLayout(f.stage,files)).rejects.toThrow('分片索引');
    f.exec.mockResolvedValueOnce({ok:true,exitCode:0,stdout:'STELAXIS_MODEL_LAYOUT_OK',stderr:''});
    await expect(verifyPublishedCloudLayout(f.stage,files)).resolves.toBeUndefined();
    expect(f.exec.mock.calls[1]?.[1]).toContain('missing verified shard');
  });
  it('uses logical manifest roles and canonical roots in selection, proof and formal startup',()=>{
    const pack={family:'moss_image',assets:[
      {role:'unet',sourceType:'huggingface',label:'Fixture backbone'},
      {role:'auxiliary',componentRole:'llm_adapter',sourceType:'huggingface',required:true},
      {role:'auxiliary',componentRole:'t5_tokenizer',sourceType:'huggingface',required:false},
    ]} as unknown as ModelPackMeta;
    expect(componentRows(pack).map(item=>item.role)).toEqual([
      'transformer','text_conditioner','t5_tokenizer','text_encoder','vae',
    ]);
    const conditioner={...files[0]!,relative:'conditioning/adapter.safetensors'};
    const aliases={...inventory,roots:{
      unet:'transformer',text_encoder:'text_encoder',vae:'vae',llm_adapter:'conditioning',
    },cloudFiles:[...files,conditioner]};
    expect(cloudInventory(aliases,pack)).toHaveLength(4);
    expect(()=>cloudInventory(inventory,pack)).toThrow('text_conditioner');
    expect(()=>cloudInventory({...aliases,roots:{...aliases.roots,transformer:'transformer'}},pack)).toThrow('角色重复');
    const remoteRunDir='/content/runs/fixture-1';
    const stage={id:'fixture',session:{hardware:'L4'},remote:{remoteRunDir,remoteDatasetDir:remoteRunDir+'/datasets'},
      job:{proofId:'fixture-proof',model:aliases,sources:[{id:'dataset',name:'fixture'}],
        plan:{config:{},modelPackId:'moss_image',datasets:[{resolution:[1024]}]}}} as unknown as Stage;
    expect(specification(stage,'fixture-probe').extraConfig?.stelaxisAssets).toEqual({
      transformer:remoteRunDir+'/models/transformer',text_encoder:remoteRunDir+'/models/text_encoder',
      vae:remoteRunDir+'/models/vae',text_conditioner:remoteRunDir+'/models/conditioning',
    });
  });
  it('keeps MOSS, Qwen and VAE independently bindable and surfaces dataset media details',()=>{
    const pack={family:'moss_image',assets:[]} as unknown as ModelPackMeta;
    expect(componentRows(pack).map(item=>item.filename)).toEqual([
      'moss_image_base_bf16.safetensors','qwen3.5_9b_bf16.safetensors','flux2-vae.safetensors',
    ]);
    const png=Buffer.alloc(24);
    png.writeUInt32BE(768,16);png.writeUInt32BE(512,20);
    expect(datasetImageSize(png,'.png')).toEqual([768,512]);
    expect(datasetPairPart('source/series/frame.jpg')).toEqual({key:'series/frame',side:1});
    const summary=summarizeDatasetHealth({totalImages:3,unpairedFiles:['orphan'],readyForTraining:false})!;
    expect(evaluateDatasetHealthCheck({datasetName:'fixture',health:summary}).code).toBe('DATASET_UNPAIRED');
  });
});
