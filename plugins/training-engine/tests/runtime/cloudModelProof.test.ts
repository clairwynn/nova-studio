import { expect, it } from 'vitest';
import type { ModelAssetSource, StorageFavorite } from '@stelaxis/plugin-sdk';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ModelPackStore } from '../../src/packs/packStore.js';
import { ModelReviews } from '../../src/runtime/modelReview.js';
import type { CloudProofPorts } from '../../src/cloudProof/ports.js';
import { jobFixture } from './jobFixture.js';

const modelPackId = 'moss_image';
const repo = 'OpenMOSS-Team/MOSS-Image-Base';
const signal = new AbortController().signal;
const digest = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex');
const contents = new Map([
  ['model_index.json', Buffer.from('{}')],
  ['transformer/model.safetensors.index.json', Buffer.from('{"weight_map":{"x":"model-01-of-02.safetensors","y":"model-02-of-02.safetensors"}}')],
  ['transformer/model-01-of-02.safetensors', Buffer.alloc(88,1)],
  ['transformer/model-02-of-02.safetensors', Buffer.alloc(89,2)],
  ['scheduler/scheduler_config.json', Buffer.from('{"_class_name":"MOSSImageScheduler","num_train_timesteps":1000}')],
  ['text_encoder/config.json', Buffer.from('{}')],
  ['tokenizer/tokenizer_config.json', Buffer.from('{"tokenizer_class":"Qwen2TokenizerFast","chat_template":"{{ messages }}"}')],
  ['text_encoder/model.safetensors', Buffer.alloc(27,3)],
  ['tokenizer/tokenizer.json', Buffer.from('{"model":{}}')],
  ['vae/config.json', Buffer.from('{}')],
  ['vae/diffusion_pytorch_model.safetensors', Buffer.alloc(72,4)],
]);
const row = (path: string, data: Uint8Array) => ({
  path, bytes:data.byteLength, requiresAuth:false,
  ...(path.endsWith('.safetensors') ? {sha256:digest(data)} : {}),
});
const confirmed = {
  modelPackId, accepted:true, variant:'base', derivative:'original', sources:{repo:{kind:'declared_repo'}},
};

function fixture(excluded?: string) {
  let commit = 'a'.repeat(40);
  let accessible = true;
  let missing = false;
  let shortHead = false;
  let wait: (() => Promise<void>) | undefined;
  const rows = Array.from(contents,([path,data]) => row(path,data)).filter(file => file.path !== excluded);
  const favoriteAsset: ModelAssetSource = {
    role:'text_encoder',sourceType:'huggingface',repoOrUrl:'sample/Encoder',filename:'qwen3.5_9b_bf16.safetensors',
    revision:'main',targetSubdir:'',requiresAuth:false,
  };
  let favorite: StorageFavorite | null = {
    id:'sample-encoder',identity:'d'.repeat(64),name:'mock encoder',category:'text_encoder',asset:favoriteAsset,
  };
  const reads: string[] = [];
  const headers: string[] = [];
  const storage = {
    resolveStorageFavorite: async () => favorite,
    checkSourceAccess: async () => ({
      ok:accessible, detail:'private diagnostic',
      ...(shortHead ? {statusCode:206,metadata:{contentLength:1}} : {}),
    }),
  };
  const ports: CloudProofPorts = {
    getStorage:() => storage,
    catalog:{
      list:async ({source,repo:owned,revision,requiresAuth}) => {
        await wait?.();
        if (source === 'civitai') return {source,repo:owned,revision,requiresAuth,files:[{
          ...row('core.safetensors',Buffer.alloc(50)), fileId:'8', sourceUrl:'https://civitai.com/api/download/models/5?fileId=8',
        }]};
        if (owned !== repo) return {source,repo:owned,revision,commit,requiresAuth,files:[
          row(favoriteAsset.filename!,Buffer.alloc(42)), row('flux2-vae.safetensors',Buffer.alloc(44)),
        ]};
        return {source,repo:owned,revision,commit,requiresAuth,files:rows.filter((file) => !missing ||
          file.path !== 'transformer/model-02-of-02.safetensors')};
      },
      inspect:async ({filename}) => {
        headers.push(filename);
        return {architecture:'weights',precision:'BF16',tensors:42};
      },
      readSmall:async (asset,limit) => {
        const filename = asset.filename!;
        reads.push(filename);
        expect(contents.get(filename)!.length).toBeLessThanOrEqual(limit);
        return contents.get(filename)!;
      },
    },
  };
  const rowsSaved = new Map<string,unknown>();
  const settings = {
    get:<T>(key: string) => rowsSaved.get(key) as T,
    set:(key: string,value: unknown,options?:{secret?:boolean}) => {
      expect(options?.secret).toBe(true);
      rowsSaved.set(key,structuredClone(value));
    },
  };
  const job = jobFixture();
  const builtinDir = path.resolve(__dirname, '../../runtime/stelaxis_train/model_packs/builtin');
  const store = new ModelPackStore({ ...job.options, builtinDir });
  const make = () => new ModelReviews(job.root,store,async () => {throw Error('local inspector must stay unused');},settings,ports);
  return {
    job, make, headers, reads, update:() => {commit = 'b'.repeat(40);},
    omitShard:() => {missing = true;}, limitProbe:() => {shortHead = true;}, deny:() => {accessible = false;},
    remove:() => {favorite = null;}, hold:(fn: () => Promise<void>) => {wait = fn;},
  };
}

it('pins a declared repo with the same file order and digest as the remote Source inventory',async () => {
  const f = fixture();
  f.limitProbe();
  const service = f.make();
  try {
    const issued = await service.confirmCloud(confirmed,signal);
    const {proofId} = issued.evidence;
    expect(f.headers).toEqual([
      'text_encoder/model.safetensors','transformer/model-01-of-02.safetensors',
      'transformer/model-02-of-02.safetensors','vae/diffusion_pytorch_model.safetensors',
    ]);
    expect(f.reads).not.toContain('transformer/model-01-of-02.safetensors');
    service.dispose();
    const restored = f.make();
    try {
      expect(await restored.restoreProof({proofId,modelPackId},signal)).toEqual(issued);
      const result = await restored.inventory(proofId,modelPackId,signal);
      const names = [
        'model_index.json','scheduler/scheduler_config.json','text_encoder/config.json','text_encoder/model.safetensors',
        'tokenizer/tokenizer.json','tokenizer/tokenizer_config.json','transformer/model-01-of-02.safetensors','transformer/model-02-of-02.safetensors',
        'transformer/model.safetensors.index.json','vae/config.json','vae/diffusion_pytorch_model.safetensors',
      ];
      const expected = names.map((name) => [name,contents.get(name)!.byteLength,digest(contents.get(name)!)]);
      expect(result.artifactSha256).toBe(digest(JSON.stringify([modelPackId,expected])));
      expect(result).toMatchObject({modelPackId,roots:{repo:'repo'},files:[],
        cloudFiles:names.map((name) => ({relative:'repo/'+name,asset:{revision:'a'.repeat(40),filename:name}})),
      });
      expect(restored.proof(proofId,modelPackId,result.packSha256)).toMatchObject({
        family:modelPackId,schemaVersion:1,artifactSha256:result.artifactSha256,accepted:true,
      });
      f.update();
      expect(await restored.restoreProof({proofId,modelPackId},signal)).toMatchObject({
        evidence:null,sources:confirmed.sources,issue:{code:'MODEL_CLOUD_CHANGED'},
      });
      await expect(restored.inventory(proofId,modelPackId,signal)).rejects.toMatchObject({code:'MODEL_CLOUD_CHANGED'});
    } finally { restored.dispose(); }
  } finally { service.dispose(); f.job.dispose(); }
});

it('blocks missing shards, mismatched versions and access failures before issuance',async () => {
  const f = fixture();
  const service = f.make();
  try {
    await expect(service.confirmCloud({...confirmed,variant:'preview'},signal))
      .rejects.toMatchObject({code:'MODEL_CLOUD_VARIANT'});
    await expect(service.confirmCloud({...confirmed,sources:{...confirmed.sources,model:{kind:'declared_repo'}}},signal))
      .rejects.toThrow();
    f.deny();
    await expect(service.confirmCloud(confirmed,signal)).rejects.toMatchObject({code:'MODEL_CLOUD_ACCESS'});
    expect(f.headers).toHaveLength(0);
  } finally { service.dispose(); f.job.dispose(); }
  const partial = fixture();
  const another = partial.make();
  try {
    partial.omitShard();
    await expect(another.confirmCloud(confirmed,signal)).rejects.toMatchObject({code:'MODEL_CLOUD_SHARDS'});
  } finally { another.dispose(); partial.job.dispose(); }
});

it('combines catalog and favorite components with approved loading configs and rejects a deleted favorite',async () => {
  const f = fixture();
  const service = f.make();
  try {
    const issued = await service.confirmCloud({...confirmed,sources:{
      transformer:{kind:'catalog_file',source:'civitai',repo:'3',revision:'5',filename:'core.safetensors',fileId:'8'},
      text_encoder:{kind:'storage_favorite',id:'sample-encoder',identity:'d'.repeat(64)},
      vae:{kind:'catalog_file',source:'hf',repo:'sample/Vae',revision:'main',filename:'flux2-vae.safetensors'},
    }},signal);
    const {proofId} = issued.evidence;
    const report = await service.inventory(proofId,modelPackId,signal);
    expect(report.roots).toMatchObject({transformer:'transformer',text_encoder:'text_encoder',vae:'vae',tokenizer:'tokenizer'});
    expect(report.cloudFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({relative:'transformer/diffusion_pytorch_model.safetensors',asset:expect.objectContaining({
        repoOrUrl:'https://civitai.com/api/download/models/5?fileId=8',
      })}),
      expect.objectContaining({relative:'text_encoder/config.json',asset:expect.objectContaining({repoOrUrl:repo})}),
      expect.objectContaining({relative:'text_encoder/model.safetensors',asset:expect.objectContaining({filename:'qwen3.5_9b_bf16.safetensors'}),
        favorite:{id:'sample-encoder',identity:'d'.repeat(64)}}),
      expect.objectContaining({relative:'vae/diffusion_pytorch_model.safetensors',
        asset:expect.objectContaining({filename:'flux2-vae.safetensors'})}),
    ]));
    f.remove();
    await expect(service.inventory(proofId,modelPackId,signal)).rejects.toMatchObject({code:'MODEL_CLOUD_FAVORITE_CHANGED'});
  } finally { service.dispose(); f.job.dispose(); }
});

it('withdraws a persisted proof even if an inventory request is already in flight',async () => {
  const f = fixture();
  const service = f.make();
  const other = f.make();
  try {
    const issued = await service.confirmCloud(confirmed,signal);
    const {proofId} = issued.evidence;
    let ready!: () => void;
    let proceed!: () => void;
    const started = new Promise<void>((resolve) => {ready = resolve;});
    const resume = new Promise<void>((resolve) => {proceed = resolve;});
    f.hold(() => {ready();return resume;});
    const checking = service.inventory(proofId,modelPackId,signal);
    await started;
    expect(other.revokeCloudProof({proofId,modelPackId})).toEqual({revoked:true});
    proceed();
    await expect(checking).rejects.toMatchObject({code:'MODEL_CLOUD_REVOKED'});
    expect(other.revokeCloudProof({proofId,modelPackId})).toEqual({revoked:false});
    expect(await service.restoreProof({proofId,modelPackId},signal)).toEqual({evidence:null});
  } finally { service.dispose(); other.dispose(); f.job.dispose(); }
});

it.each(['scheduler/scheduler_config.json','tokenizer/tokenizer_config.json','text_encoder/config.json'])(
  'rejects a missing companion %s before issuing a cloud proof', async excluded => {
    const f = fixture(excluded);
    const service = f.make();
    try {
      await expect(service.confirmCloud(confirmed,signal)).rejects.toMatchObject({code:'MODEL_CLOUD_COMPONENT'});
    } finally { service.dispose(); f.job.dispose(); }
  },
);
