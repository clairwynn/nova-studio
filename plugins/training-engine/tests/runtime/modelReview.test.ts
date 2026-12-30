import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModelReviews, localInspection } from '../../src/runtime/modelReview.js';
import { contents, manifest, writeFixture } from '../packs/fixtures.js';
import { jobFixture } from './jobFixture.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sample = (approved = false, sha = 'b'.repeat(64)) => ({
  schema_version: 1 as const, family:'moss_image', variant:approved ? 'base' : 'unknown_unverified',
  artifact_kind:'single_backbone_checkpoint', completeness:'complete', compatibility_tier:'shared_adapter',
  train_gate:approved ? 'allow_auto' : 'require_manual_confirmation',
  can_train:approved, confirmed:approved, artifactSha256:sha, proves_training_pass:false as const,
  reason_codes:[], missing_components:[], structural_constraints:[],
  evidence:{ filename_used_for_decision:false as const,layout_variant:'test',layers:42,weight_files:2,indexed_shards:2,tensor_count:42,payload_bytes:168 },
});
let job: ReturnType<typeof jobFixture>;
beforeEach(() => {job=jobFixture();});
afterEach(() => {job.dispose();});
const signal = new AbortController().signal;
describe('reviewed model binding', () => {
  it('reads a real isolated file using only the standard library and rejects fake model names', async () => {
    const file = path.join(job.root,'MOSS-Image-Base.safetensors');
    fs.writeFileSync(file,'not a model');
    const r = await localInspection(root,{ family:'moss_image', assets:{ transformer:file } },signal);
    expect(r.can_train).toBe(false);
    expect(r.train_gate.startsWith('block_')).toBe(true);
    expect(r.evidence.filename_used_for_decision).toBe(false);
  },45000);
  it('never offers a confirmation receipt for a possible all-F32 DMD export',async()=>{
    const gate=new ModelReviews(root,job.store,async()=>({
      ...sample(),reason_codes:['SUSPECTED_DMD_ALL_F32_REQUIRE_CONFIRMATION'],
    }));
    const result=await gate.inspect({modelPackId:'moss_image',assets:{repo:job.root}},signal);
    expect(result.inspectionId).toBeNull();
    gate.dispose();
  });
  it('fails when files change, ignores client claims and drops approvals on unload', async () => {
    const input = {modelPackId:'moss_image', assets:{repo:job.root}};
    let calls = 0;
    const gate = new ModelReviews(root,job.store,async () => ++calls===2 ? sample(true,'c'.repeat(64)) : sample(calls>2));
    await expect(gate.inspect({...input,verified:true},signal)).rejects.toThrow();
    const item = await gate.inspect(input,signal);
    const acceptance = { inspectionId:item.inspectionId,artifactSha256:item.report.artifactSha256,
      accepted:true, source:'offline fixture', variant:'base',derivative:'finetune' };
    await expect(gate.confirm(acceptance,signal)).rejects.toMatchObject({code:'UNCONFIRMED_MODEL'});
    const confirmed = await gate.confirm(acceptance,signal);
    const digest=job.store.resolveForTrainingSync('moss_image').sha256;
    expect(gate.proof(confirmed.proofId,'moss_image',digest)).toMatchObject({family:'moss_image',variant:'base'});
    expect(()=>gate.proof(confirmed.proofId,'krea2',digest)).toThrow();
    expect(()=>gate.proof(confirmed.proofId,'moss_image','0'.repeat(64))).toThrow();
    gate.dispose();
    expect(()=>gate.proof(confirmed.proofId,'moss_image',digest)).toThrow();
  });
  it('loads a sealed model decision after restart and rechecks file digests before a transfer',async()=>{
    const entries=new Map<string,unknown>();
    const storage={
      get:<T>(key:string)=>entries.get(key) as T,
      set:(key:string,value:unknown,opts?:{secret?:boolean})=>{
        expect(opts?.secret).toBe(true);entries.set(key,structuredClone(value));
      },
    };
    let changed=false;
    const prepare=()=>new ModelReviews(root,job.store,async(_,data)=>({
      ...sample('decision' in data,changed?'c'.repeat(64):'b'.repeat(64)),
      ...('includeFiles' in data?{transfer:{roots:{repo:'repo'},files:[
        {localPath:path.join(job.root,'model.safetensors'),relative:'repo/model.safetensors',bytes:24,sha256:'1'.repeat(64)}]}}:{}),
    }),storage);
    const a=prepare(),item=await a.inspect({modelPackId:'moss_image',assets:{repo:job.root}},signal);
    const receipt=await a.confirm({inspectionId:item.inspectionId,artifactSha256:item.report.artifactSha256,
      accepted:true,source:'offline fixture',variant:'base',derivative:'merge'},signal);
    a.dispose();
    const b=prepare();
    expect(await b.inventory(receipt.proofId,'moss_image',signal)).toMatchObject({derivative:'merge',roots:{repo:'repo'}});
    changed=true;
    await expect(b.inventory(receipt.proofId,'moss_image',signal)).rejects.toMatchObject({code:'MODEL_CHANGED'});
    b.dispose();
  });

  it('cancels an outstanding inspection on disposal',async () => {
    let ready!: () => void;
    const started = new Promise<void>(ok=>{ready=ok;});
    const gate=new ModelReviews(root,job.store,async (_,__,s) => new Promise((_,reject) => {
      ready(); s.addEventListener('abort',()=>reject(new Error('retired')), {once:true});
    }));
    const request = gate.inspect({modelPackId:'moss_image', assets:{repo:job.root}},signal);
    await started;
    gate.dispose();
    await expect(request).rejects.toThrow(/retired/);
  });

  it('supports custom external adapter packs with non-image modalities, custom families and custom variants', async () => {
    const customDir = path.join(job.root, 'custom-video-pack');
    const customMeta = {
      ...manifest('wan_video_pack', 'wan_video'),
      modality: 'video' as const,
      execution: 'adapter' as const,
      variants: [{ id: 'i2v_14b', label: 'I2V 14B' }],
    };
    writeFixture(customDir, contents(customMeta));
    await job.store.importModelPack({ kind: 'local_dir', pathOrUrl: customDir });
    const review = await job.store.reviewModelPack('wan_video_pack');
    await job.store.confirmModelPack({
      packId: 'wan_video_pack', sha256: review.sha256, installationId: review.installationId, accepted: true,
    });
    const entries = new Map<string, unknown>();
    const storage = {
      get: <T>(key: string) => entries.get(key) as T,
      set: (key: string, value: unknown) => { entries.set(key, structuredClone(value)); },
    };
    const gate = new ModelReviews(root, job.store, async (_, data) => {
      const req = data as { family: string; modality?: string; execution?: string; decision?: { variant: string } };
      expect(req.family).toBe('wan_video');
      expect(req.modality).toBe('video');
      expect(req.execution).toBe('adapter');
      return {
        ...sample(Boolean(req.decision), 'd'.repeat(64)),
        family: 'wan_video',
        variant: req.decision?.variant ?? 'unknown_unverified',
      };
    }, storage);
    const inspected = await gate.inspect({ modelPackId: 'wan_video_pack', assets: { repo: job.root } }, signal);
    expect(inspected.inspectionId).toBeTruthy();
    const confirmed = await gate.confirm({
      inspectionId: inspected.inspectionId, artifactSha256: 'd'.repeat(64),
      accepted: true, source: 'custom video fixture', variant: 'i2v_14b', derivative: 'original',
    }, signal);
    expect(gate.proof(confirmed.proofId, 'wan_video_pack', review.sha256)).toMatchObject({
      family: 'wan_video', variant: 'i2v_14b',
    });
    gate.dispose();
  });
});
