import path from 'node:path';
import { describe,expect,it } from 'vitest';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { bindArtifactHandoff } from '../src/v3/artifactResume.js';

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
