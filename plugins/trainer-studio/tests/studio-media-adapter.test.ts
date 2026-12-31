import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DatasetMedia, DatasetProvider, ModelPackMeta, PluginContext, TrainingPlanV3 } from '@stelaxis/plugin-sdk';
import { albumProblem, dataIssue } from '../src/workbench/DatasetStep.js';
import type { Album, Form } from '../src/workbench/state.js';
import { datasetsFor } from '../src/v3/inputs.js';
import { approved, nativeId, prepare } from '../src/v3/prepare.js';
import { remoteContext, specification, stageInputs, type Stage } from '../src/v3/stageFiles.js';
import { stageMediaAlbum } from '../src/v3/mediaAlbum.js';

const signal=new AbortController().signal;
const temp=fs.realpathSync.native(os.tmpdir());
const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
let root:string;
beforeEach(()=>{root=fs.mkdtempSync(path.join(temp,'stelaxis-album-test-'));});
afterEach(()=>{
  if(path.dirname(root)!==temp||!path.basename(root).startsWith('stelaxis-album-test-'))throw new Error('fixture root');
  fs.rmSync(root,{recursive:true,force:true});
});

function fixture(kind:'video'|'edit'){
  const clip=kind==='video';
  const names=clip?['sample.mov']:['source/sample.png','target/sample.png'];
  const rows:DatasetMedia[]=[{kind:clip?'video':'pair',filename:names[0]!,peer:names[1],revision:'one',
    captionFile:clip?'sample.txt':'captions/sample.txt',caption:'synthetic',captionStatus:'ok',captionEditable:true,
    width:64,height:64,corrupted:false,transparent:false,lowRes:true,size:0,...(clip?{duration:1}:{})}];
  for(const name of names){
    const file=path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const bytes=Buffer.from('synthetic '+name);
    fs.writeFileSync(file,bytes);
    rows[0]!.size+=bytes.length;
  }
  fs.writeFileSync(path.join(root,'unselected.txt'),'never transfer');
  fs.writeFileSync(path.join(root,'.env'),'never transfer');
  const album:Album={id:'album',name:'album',provider:'demo',videos:clip?1:0,images:clip?0:1,
    pairs:clip?0:1,paired:!clip,broken:false,review:false};
  const dp:DatasetProvider={id:'demo',listDatasets:async()=>[],getDataset:async()=>({
    id:album.id,name:album.name,localPath:root,importMode:'folder',fileCount:rows.length,totalBytes:rows[0]!.size,createdAt:0}),
    listMedia:async()=>rows,videoSource:async(_id,key,revision)=>{
      expect(revision).toBe(rows[0]!.revision);return path.join(root,key);
    },
    readMedia:async(_id,key,revision)=>{
      expect(revision).toBe(rows[0]!.revision);return {bytes:fs.readFileSync(path.join(root,key)),mime:'image/png'};
    }};
  const pack={id:'test',family:'custom',name:'custom',modality:kind,execution:'adapter',isBuiltin:false,
    trust:'approved',datasetAdapter:'media-v1'} as unknown as ModelPackMeta;
  const plan={mode:'engine',config:{},modelPackId:pack.id,estimate:{estimatedSeconds:null,estimatedGb:null},
    batchSize:1,risks:[],datasets:[{id:album.id,captionExt:'txt',repeats:1,isReg:false,resolution:[1024]}]} as unknown as TrainingPlanV3;
  const engine={prepareTraining:()=>plan,parseTelemetryLine:vi.fn(),buildControlCommandScript:vi.fn(),listModelPacks:async()=>[pack],
    verifiedModel:vi.fn(async()=>({modelPackId:pack.id,family:pack.family,packSha256:'a'.repeat(64),variant:'v1',
      artifactSha256:'b'.repeat(64),roots:{repo:'repo'},files:[{relative:'repo/tiny.safetensors',bytes:5,sha256:'c'.repeat(64)}]}))};
  const uploaded=new Map<string,Buffer>();
  const scratch:string[]=[];
  let last='';
  const provider={id:'local',supportsAccountBoundAcquire:true,acquire:vi.fn(),packAndUploadDir:vi.fn(),
    getOverview:async()=>({accounts:[{id:'account',active:true,balanceCu:100}],activeAccountId:'account',
      connected:true,canMutate:true,sessionsFresh:true,sessions:[]}),
    uploadFile:vi.fn(async(_session:unknown,file:string,destination:string)=>{
      expect(file.startsWith(root+path.sep)).toBe(false);
      scratch.push(file);
      const bytes=fs.readFileSync(file);uploaded.set(destination,bytes);last=sha(bytes);
    }),
    exec:vi.fn(async(_session:unknown,script:string)=>({ok:true,exitCode:0,stderr:'',
      stdout:script.startsWith('df ')?'disk 100000000000 1 90000000000 1% /content':
        script.includes('STELAXIS_VERIFIED')?'STELAXIS_VERIFIED:'+last:''}))};
  const ctx={registry:{getDatasetProvider:()=>dp,getTrainingEngine:()=>engine,getComputeProvider:()=>provider,
    getStorageProvider:()=>null},runs:{getRun:()=>({}),updateRun:vi.fn()}} as unknown as PluginContext;
  const body={engineId:nativeId,profileId:pack.id,hardware:'L4',datasetProviderId:dp.id,datasetId:album.id,smoke:true,
    extraConfig:{stelaxisV3:{},stelaxisProofId:'fixture'}};
  const form={mode:'engine',catalog:{albums:[album],packs:[pack]},sheet:{config:{...plan},settings:{datasetProviderId:dp.id}}} as unknown as Form;
  const check=()=>datasetsFor(ctx,plan,dp.id,signal,pack);
  return {ctx,form,body,pack,plan,rows,dp,engine,provider,uploaded,scratch,check,album};
}

describe('approved media adapter albums',()=>{
  for(const kind of ['video','edit'] as const)it('preflights and sends only individually verified '+kind+' samples and captions',async()=>{
    const f=fixture(kind);
    expect(dataIssue(f.form)).toBe('');
    await expect(prepare(f.ctx,{...f.body,smoke:false},root,signal)).rejects.toThrow(/试跑/);
    await expect(prepare(f.ctx,{...f.body,storageFavorite:'external'},root,signal)).rejects.toThrow(/收藏/);
    const job=await prepare(f.ctx,f.body,root,signal);
    expect(job.report.risks.map(r=>r.code)).toContain('MEDIA_ADAPTER');
    expect(()=>approved(job,f.body)).toThrow();
    expect(()=>approved(job,{...f.body,acceptedRiskId:job.report.riskId})).not.toThrow();
    const remote=remoteContext('fixture',1);
    const stage={ctx:f.ctx,id:'fixture',ctrl:{abort:new AbortController()},session:{hardware:'L4'},remote,
      job:{...job,model:undefined}} as unknown as Stage;
    const spec=specification(stage,'fixture-probe');
    expect(JSON.stringify(spec.extraConfig)).not.toContain(root);
    await stageInputs(stage);
    const entries=[...f.uploaded].map(([key,b])=>[path.posix.basename(key),b.length,sha(b)]);
    expect(entries.map(row=>row[0])).toEqual(kind==='video'?['000000.mov','000000.txt']:
      ['000000.txt','000000_src.png','000000_tgt.png']);
    expect(spec.extraConfig.__stelaxisMediaDigests).toEqual([sha(JSON.stringify(entries))]);
    expect(f.uploaded.get(remote.remoteDatasetDir+'/000000.txt')?.toString()).toBe('synthetic');
    expect(f.scratch.every(file=>!fs.existsSync(file))).toBe(true);
    expect(f.provider.packAndUploadDir).not.toHaveBeenCalled();
    expect(f.provider.acquire).not.toHaveBeenCalled();
    f.rows[0]!.caption='changed';
    const changed=await prepare(f.ctx,f.body,root,signal);
    expect(changed.report.riskId).not.toBe(job.report.riskId);
    expect(()=>approved(changed,{acceptedRiskId:job.report.riskId})).toThrow();
  });

  it('refuses undeclared, pending, catalog, built-in, image and local-folder routes',async()=>{
    const f=fixture('video');
    for(const change of [{trust:'pending'},{datasetAdapter:undefined},{isBuiltin:true},{family:'anima'},
      {execution:'catalog'},{execution:'declarative'},{modality:'image'}]){
      const saved={...f.pack};
      Object.assign(f.pack,change);
      expect(dataIssue(f.form)).toBeTruthy();
      await expect(f.check()).rejects.toThrow();
      Object.assign(f.pack,saved);
    }
    f.plan.datasets[0]!.localPath=root;
    await expect(f.check()).rejects.toThrow(/登记/);
    expect(f.provider.acquire).not.toHaveBeenCalled();
  });

  it('rejects clipped, changed and unpaired records, unsafe paths, secrets and missing transfer receipts',async()=>{
    const f=fixture('video');
    const sample=f.rows[0]!;
    for(const patch of [{filename:'../escape.mov'},{filename:'.hidden.mov'},{range:{start:0,end:0.5}},
      {caption:'Bearer '+'Z'.repeat(22)},{caption:'api_key='+'X'.repeat(10)},{duration:0},{corrupted:true},{kind:'image'}]){
      f.rows[0]={...sample,...patch} as DatasetMedia;
      await expect(f.check()).rejects.toThrow();
    }
    f.rows[0]=sample;
    const [src]=await f.check();
    const send=vi.fn(async()=>undefined);
    sample.revision='two';
    await expect(stageMediaAlbum(f.dp,src!.media!,signal,send)).rejects.toThrow();
    sample.revision='one';
    fs.writeFileSync(path.join(root,sample.filename),'different bytes');
    await expect(stageMediaAlbum(f.dp,src!.media!,signal,send)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    const pair=fixture('edit');
    pair.rows[0]!.peer='target/wrong.png';
    await expect(pair.check()).rejects.toThrow();
    expect(albumProblem({...pair.album,unpaired:1},{mode:'engine',modality:'edit'})).toBeTruthy();
    pair.rows[0]!.peer='target/sample.png';
    const job=await prepare(pair.ctx,pair.body,root,signal);
    pair.provider.exec.mockImplementation(async()=>({ok:true,exitCode:0,stderr:'',stdout:'disk 100000000000 1 90000000000 1% /content'}));
    const stage={ctx:pair.ctx,id:'fixture',ctrl:{abort:new AbortController()},session:{},remote:remoteContext('fixture',1),
      job:{...job,model:undefined}} as unknown as Stage;
    await expect(stageInputs(stage)).rejects.toThrow(/校验回执/);
    expect(pair.scratch.every(file=>!fs.existsSync(file))).toBe(true);
  });
});
