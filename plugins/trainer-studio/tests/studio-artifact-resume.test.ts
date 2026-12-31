import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { describe,expect,it } from 'vitest';
import type { PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { bindArtifactHandoff, verifyArtifactHandoff } from '../src/v3/artifactResume.js';
import { initialWeightName } from '../src/v3/checkpoints.js';

const root=path.resolve('synthetic-artifact-root'),out=path.join(root,'delivery');
const weights='fixture.safetensors',state='state/step-3';
const sha256='a'.repeat(64),manifestSha256='b'.repeat(64);
const run:RunRecord={
  id:'synthetic-run',engineId:'stelaxis.training-engine',kind:'train',status:'completed',
  pluginId:'stelaxis.trainer-studio',providerId:'fixture',title:'Synthetic',session:null,logOffset:0,
  autoStop:false,startedAt:1,updatedAt:2,finishedAt:2,
  config:{extraConfig:{stelaxisV3:{mode:'engine',modelPackId:'synthetic-pack'}}},
  metrics:{localOutputPath:out,verifiedHandoff:{step:3,weights:{path:path.join(root,weights),sha256,size:10},
    state:{path:path.join(root,'checkpoints'),manifestSha256}}},
};
const payload={id:'c'.repeat(64),path:path.join(out,weights),sha256,resumeStatePath:path.join(out,state)};
const receipt={schemaVersion:3 as const,runId:run.id,modelPackId:'synthetic-pack',artifacts:[
  {file:weights,sha256,bytes:10},{file:state+'/state_manifest.json',sha256:manifestSha256,bytes:24},
]};

describe('full artifact resume binding',()=>{
  it('verifies the export, then stages only the complete three-file training state',async()=>{
    const tmp=fs.realpathSync.native(os.tmpdir());
    const home=fs.mkdtempSync(path.join(tmp,'sx-handoff-'));
    const folder=path.join(home,'state'),weight=path.join(home,weights);
    const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
    const header=Buffer.from(JSON.stringify({w:{dtype:'F32',shape:[1],data_offsets:[0,4]}}).padEnd(72));
    const length=Buffer.alloc(8);length.writeBigUInt64LE(72n);
    const tensor=Buffer.concat([length,header,Buffer.alloc(4)]);
    const doc=Buffer.from('{}');
    const info=(data:Buffer)=>({size:data.length,sha256:hash(data)});
    const stamp=Buffer.from(JSON.stringify({schemaVersion:3,step:3,reason:'completed',binding:'8'.repeat(64),
      checkpoint:{name:weights,sha256:hash(tensor)},files:{'state.json':info(doc),'training.safetensors':info(tensor)}}));
    const source:RunRecord={...run,metrics:{...run.metrics,localOutputPath:home,verifiedHandoff:{
      step:3,weights:{path:weight,...info(tensor)},state:{path:folder,manifestSha256:hash(stamp)}}}};
    const storage={id:'synthetic',readArtifactManifest:async()=>({...receipt,artifacts:[
      {file:weights,sha256:hash(tensor),bytes:tensor.length},
      {file:'state/state_manifest.json',sha256:hash(stamp),bytes:stamp.length}]})};
    const ctx={registry:{getStorageProvider:()=>storage},pluginId:source.pluginId,
      runs:{getRun:()=>source}} as unknown as PluginContext;
    const request={...payload,path:weight,sha256:hash(tensor),resumeStatePath:folder};
    const check=()=>verifyArtifactHandoff(ctx,request,new AbortController().signal);
    try{
      fs.mkdirSync(folder);
      fs.writeFileSync(weight,tensor);
      fs.writeFileSync(path.join(folder,'state_manifest.json'),stamp);
      fs.writeFileSync(path.join(folder,'state.json'),doc);
      fs.writeFileSync(path.join(folder,'training.safetensors'),tensor);
      const result=await check();
      expect(result.files.map(f=>path.relative(folder,f.path)).sort())
        .toEqual(['state.json','state_manifest.json','training.safetensors']);
      const changed=Buffer.from(tensor);
      changed[changed.length-1]=1;
      fs.writeFileSync(weight,changed);
      await expect(check()).rejects.toThrow('摘要');
      fs.writeFileSync(weight,tensor);
      fs.writeFileSync(path.join(folder,'training.safetensors'),changed);
      await expect(check()).rejects.toThrow('摘要');
    }finally{
      if(fs.realpathSync.native(home)===home&&path.dirname(home)===tmp&&path.basename(home).startsWith('sx-handoff-'))
        fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
    }
  });
  it('keeps only the canonical Diffusers name and rejects training state as initial weights',()=>{
    const file='pytorch_lora_weights.safetensors';
    expect(initialWeightName(path.join(root,file))).toBe(file);
    expect(initialWeightName(path.join(root,'custom.safetensors'))).toBe('init.safetensors');
    expect(()=>initialWeightName(path.join(root,'training.safetensors'))).toThrow('训练状态');
  });
  it('preserves the verified source run and accepts only a receipt-bound delivered copy',()=>{
    const h=bindArtifactHandoff(run,receipt,payload);
    expect(h).toMatchObject({runId:run.id,step:3,handoffMode:'resumeStatePath',weights:{path:payload.path},
      state:{path:payload.resumeStatePath,manifestSha256}});
  });
  it('rejects a foreign state directory, misbound digest, or different model pack',()=>{
    expect(()=>bindArtifactHandoff(run,receipt,{...payload,resumeStatePath:path.join(root,'unrelated')})).toThrow('状态目录');
    expect(()=>bindArtifactHandoff(run,receipt,{...payload,sha256:'e'.repeat(64)})).toThrow('不匹配');
    expect(()=>bindArtifactHandoff(run,receipt,{...payload,modelPackId:'foreign'})).toThrow('模型包');
  });
});
