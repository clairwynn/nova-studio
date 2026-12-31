import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateTrainConfig } from '../../src/config/validation.js';
import { parsePackManifest } from '../../src/packs/manifest.js';
import { buildJobFiles } from '../../src/runtime/jobFiles.js';
import { localInspection, ModelReviews } from '../../src/runtime/modelReview.js';
import { contents, manifest, writeFixture } from '../packs/fixtures.js';
import { jobFixture } from './jobFixture.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const custom={...manifest('external_video','test_video'),execution:'adapter' as const,modality:'video' as const,
  datasetAdapter:'media-v1' as const,variants:[{id:'plain'}]};
const entry=[
  'raise AssertionError("must not run during inspection")',
  'class Pack(BaseModelPack):',
  '    pack_id = "test_video"',
  '    modality = "video"',
  '    def build_batches(self, cfg, samples, *, components): return object()',
  '    def batch_loss(self, model, batch, cfg, *, components): return object()',
  '    def load_components(self, assets, cfg, *, decision, device): return object()',
  '    def encode_text(self, text, model): raise NotImplementedError',
  '    def predict(self, x, t, cond, model): raise NotImplementedError',
  '    def eligible(self, name): return True',
].join('\n');
const signal=new AbortController().signal;
const cfg={modelPackId:custom.id,mode:'engine',datasets:[{id:'album'}]};
let job:ReturnType<typeof jobFixture>;
beforeEach(()=>{job=jobFixture();});
afterEach(()=>job.dispose());

function weights() {
  const file=path.join(job.root,'tiny.safetensors');
  const header=JSON.stringify({projection:{dtype:'F32',shape:[1],data_offsets:[0,4]}});
  const body=Buffer.from(header.padEnd(Math.ceil(header.length/8)*8));
  const length=Buffer.alloc(8);
  length.writeUInt32LE(body.length);
  fs.writeFileSync(file,Buffer.concat([length,body,Buffer.from([0,0,128,63])]));
  return file;
}

describe('approved media-v1 runtime',()=>{
  it('rejects aliased built-ins, catalog execution, pending approval and direct folder input',()=>{
    for(const patch of [{family:'krea2'},{id:'anima'},{adapterFamily:'moss_image'},
      {execution:'catalog'},{modality:'image'},{datasetAdapter:'unknown'}]) {
      expect(()=>parsePackManifest({...custom,...patch})).toThrow();
    }
    const modelPack={...custom,isBuiltin:false,trust:'approved' as const};
    expect(validateTrainConfig(cfg,{modelPack}).ok).toBe(true);
    expect(validateTrainConfig(cfg,{modelPack:{...modelPack,trust:'pending'}}).ok).toBe(false);
    const {datasetAdapter:_unused,...legacy}=modelPack;
    expect(validateTrainConfig(cfg,{modelPack:legacy}).errors.map(e=>e.code)).toContain('MEDIA_ADAPTER');
    for(const changes of [{datasets:[{localPath:job.root}]},{sampling:{enabled:true,prompts:['x']}},
      {datasets:[{id:'sample',captionExt:'custom'}]},{caching:{cacheDirOverride:'/content/shared'}}]){
      expect(validateTrainConfig({...cfg,...changes},{modelPack}).ok).toBe(false);
    }
  });

  it('checks the approved source as syntax only, binds the album and requires a probe and a live model proof',async()=>{
    const folder=path.join(job.root,'adapter-source');
    writeFixture(folder,contents(custom).set('adapter.py',Buffer.from(entry)));
    await job.store.importModelPack({kind:'local_dir',pathOrUrl:folder});
    const info=await job.store.reviewModelPack(custom.id);
    const accepted={packId:custom.id,sha256:info.sha256,installationId:info.installationId,accepted:true as const};
    const reviews=new ModelReviews(root,job.store);
    const assets={transformer:weights()};
    try{
      const checked=await reviews.inspect({modelPackId:custom.id,assets},signal);
      const input={inspectionId:checked.inspectionId,artifactSha256:checked.report.artifactSha256,accepted:true,
        source:'offline fixture',variant:'plain',derivative:'original'};
      await expect(reviews.confirm(input,signal)).rejects.toMatchObject({code:'PACK_CONFIRMATION_REQUIRED'});
      await job.store.confirmModelPack(accepted);
      const receipt=await reviews.confirm(input,signal);
      expect(receipt.report.mediaVerified).toBe(true);
      const inventory=await reviews.inventory(receipt.proofId,custom.id,signal);
      expect(inventory.files).toHaveLength(1);
      const request=job.make(cfg);
      request.extraConfig.stelaxisProofId=receipt.proofId;
      const build=()=>buildJobFiles(request,{...job.context,remoteDatasetDir:job.context.remoteRunDir+'/datasets'},
        {...job.services,reviews});
      expect(build).toThrow();
      request.extraConfig.__stelaxisMediaDigests=['f'.repeat(64)];
      expect(build).toThrow(/单步/);
      request.extraConfig.__stelaxisSmokeRequested=true;
      const files=build();
      const host=files.find(f=>f.remotePath.endsWith('/_host_config.json'))!;
      expect(JSON.parse(host.content)).toMatchObject({mediaDigests:['f'.repeat(64)],packDigest:info.sha256});
      expect(files.some(f=>f.content.includes(assets.transformer))).toBe(false);
      await job.store.revoke(custom.id,accepted);
      await expect(reviews.inventory(receipt.proofId,custom.id,signal)).rejects.toThrow();
      expect(build).toThrow();
    }finally{reviews.dispose();}
  },60000);

  it('rejects an incomplete entry and a dummy weight before remote transfer',async()=>{
    const file=weights();
    const inspect=(source:string)=>localInspection(root,{family:custom.family,modality:'video',execution:'adapter',
      assets:{transformer:file},mediaEntry:Buffer.from(source).toString('base64')},signal);
    await expect(inspect(entry.replace('build_batches','wrong_method'))).rejects.toMatchObject({code:'MEDIA_ENTRY'});
    fs.writeFileSync(file,'only an extension');
    await expect(inspect(entry)).rejects.toMatchObject({code:'MEDIA_ENTRY'});
  },60000);
});
