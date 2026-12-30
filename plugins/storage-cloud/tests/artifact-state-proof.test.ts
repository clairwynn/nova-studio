import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expect,it} from 'vitest';
import {serializeDelivery,type PluginContext} from '@stelaxis/plugin-sdk';
import {artifactCatalog} from '../src/artifacts.js';

const hex=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const json=(data:unknown)=>Buffer.from(JSON.stringify(data));
const weight='fixture_step1_run.safetensors';
const stateDir='state/state_step_1_run';
const manifestRel=stateDir+'/state_manifest.json';

function fixture(){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-artifact-proof-'));
  const output=path.join(home,'output'),base=path.join(output,'published');
  const state=path.join(base,stateDir);
  fs.mkdirSync(state,{recursive:true});
  const weightBuffer=Buffer.from('synthetic selected checkpoint');
  const stateJson=json({step:1}),stateTensor=Buffer.from('synthetic state tensors');
  const identity=(bytes:Buffer)=>({size:bytes.length,sha256:hex(bytes)});
  const stateManifest=json({schemaVersion:3,step:1,binding:'b'.repeat(64),reason:'pause',
    checkpoint:{name:weight,sha256:hex(weightBuffer)},files:{'state.json':identity(stateJson),
      'training.safetensors':identity(stateTensor)}});
  fs.writeFileSync(path.join(state,'state.json'),stateJson);
  fs.writeFileSync(path.join(state,'training.safetensors'),stateTensor);
  fs.writeFileSync(path.join(base,weight),weightBuffer);
  fs.writeFileSync(path.join(base,manifestRel),stateManifest);
  // A published receipt may attest just the state manifest. That manifest binds both files.
  const receipt=serializeDelivery({engineId:'stelaxis.training-engine',profileId:'krea2',jobName:'fixture',
    runId:'run-1',datasetName:'set',completedSteps:1,config:{mode:'engine',modelPackId:'krea2'},
    artifacts:[{file:weight,bytes:weightBuffer.length,sha256:hex(weightBuffer)},
      {file:manifestRel,bytes:stateManifest.length,sha256:hex(stateManifest)}]});
  fs.writeFileSync(path.join(base,'run_manifest.json'),receipt.json);
  const ctx={dataDir:home,appDataRoot:home,subscriptions:[],events:{},registry:{},
    settings:{get:(_:string,fallback:unknown)=>fallback,
      getCore:(key:string,fallback:unknown)=>key==='outputDir'?output:fallback}} as unknown as PluginContext;
  return {state,home,base,ctx,stateManifest,stateTensor};
}

it('returns a bound complete V3 checkpoint through a fresh artifact catalog',async()=>{
  const sample=fixture();
  try{
    const [item]=await artifactCatalog(sample.ctx).list();
    expect(item).toMatchObject({filename:weight,runId:'run-1'});
    const result=await artifactCatalog(sample.ctx).readVerified(item!.id);
    expect(result).toMatchObject({schemaVersion:3,modelPackId:'krea2',resumeStatePath:sample.state,
      artifacts:[{file:weight},{file:manifestRel,sha256:hex(sample.stateManifest)}]});
  }finally{fs.rmSync(sample.home,{recursive:true,force:true});}
});

it('omits state claims for corrupt payloads and hard links while preserving the winning artifact',async()=>{
  const sample=fixture();
  try{
    const catalog=artifactCatalog(sample.ctx),[item]=await catalog.list();
    const target=path.join(sample.state,'training.safetensors'),other=path.join(sample.home,'state-copy');
    fs.appendFileSync(target,'extra');
    const corrupt=await catalog.readVerified(item!.id);
    expect(corrupt).not.toHaveProperty('resumeStatePath');
    expect(corrupt?.artifacts).toMatchObject([{file:weight}]);
    fs.writeFileSync(target,sample.stateTensor);
    fs.linkSync(target,other);
    const linked=await catalog.readVerified(item!.id);
    expect(linked).not.toHaveProperty('resumeStatePath');
    expect(linked?.artifacts).toMatchObject([{file:weight}]);
    expect(fs.readFileSync(other)).toEqual(sample.stateTensor);
  }finally{fs.rmSync(sample.home,{recursive:true,force:true});}
});
