import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PluginContext, PluginRouteDefinition, RunRecord } from '@stelaxis/plugin-sdk';
import { registerNative } from '../src/v3/controller.js';
import { hardwareStatus, workbenchCatalog } from '../src/v3/catalog.js';
import { registerCloudRoutes } from '../src/v3/cloudRoutes.js';
import { allocate, inspectTarget, parseFallbacks } from '../src/v3/compute.js';
import { onEvent, type Watch } from '../src/v3/observe.js';
import { resumePayload } from '../src/v3/resume.js';
import { packVersions } from '../src/v3/modelVersions.js';
import { verifyLastSyncedCheckpointOnDisk } from '../src/resumeSpec.js';
import { StartTrainPayloadSchema } from '../src/requestSchemas.js';
import { albumProblem } from '../src/workbench/DatasetStep.js';
import { requestFor, targetFor } from '../src/workbench/request.js';
import { restoreSheet } from '../src/workbench/restore.js';
import { downsample } from '../src/workbench/TrainingSeries.js';
import { snapshotLogs } from '../src/workbench/RunLogs.js';
import type { Album, Catalog, Form, Host } from '../src/workbench/state.js';
import type { TrainStartController } from '../src/trainRunner.js';

const id='paused-test';
function fixture(hardware='G4'){
  const registered=new Map<string,PluginRouteDefinition>();
  const exec=vi.fn();
  const release=vi.fn();
  const getProvider=vi.fn(()=>({exec,releaseConfirmedSession:release}));
  const row:RunRecord={
    id,kind:'train',title:'Fixture training',status:'paused',providerId:'fixture-provider',
    pluginId:'stelaxis.trainer-studio',engineId:'stelaxis.training-engine',
    session:{status:'running',reused:false,hardware,id:'synthetic-gpu',name:'Synthetic GPU',providerId:'fixture-provider',
      accountId:'fixture-account',endpoint:'fixture',startedAt:'synthetic'},
    config:{mode:'engine',hardware},metrics:{},logOffset:0,autoStop:false,startedAt:1,updatedAt:2,finishedAt:null,
  };
  const ctx={
    pluginId:row.pluginId, registry:{getComputeProvider:getProvider},
    registerRoute:(route:PluginRouteDefinition)=>registered.set(route.path,route),
    runs:{getRun:()=>row,listRuns:()=>[],updateRun:vi.fn()},
    logger:{warn:vi.fn()},subscriptions:[],settings:{get:(_key:string,fallback:unknown)=>fallback,set:vi.fn()},
  } as unknown as PluginContext;
  const previous={clearCaches:()=>undefined} as TrainStartController;
  registerNative(ctx,()=>'synthetic-output',previous);
  const request=(path:string,body:unknown)=>registered.get('/v3/'+path)!.handler({
    method:'POST',path,query:{},params:{id},body,headers:{},signal:new AbortController().signal,
  });
  return {request,getProvider,exec,release,registered};
}

describe('training workbench remediation routes',()=>{
  it('rejects invalid write bodies before touching compute',async()=>{
    const fake=fixture('L4');
    expect((await fake.request('hardware',{providerId:'fixture-provider',refresh:'yes'})).status).toBe(400);
    expect((await fake.request('runs/:id/resume',{target:{providerId:'fixture-provider',hardware:'invalid'}})).status).toBe(400);
    expect((await fake.request('runs/:id/release-paused',{confirmRunId:id,extra:true})).status).toBe(400);
    expect(fake.getProvider).not.toHaveBeenCalled();
  });
  it('does not release a protected paused G4 or remove a paused record',async()=>{
    const fake=fixture();
    expect((await fake.request('runs/:id/release-paused',{confirmRunId:id})).status).toBe(409);
    expect((await fake.request('runs/:id/hide',{confirmRunId:id})).status).toBe(409);
    expect(fake.release).not.toHaveBeenCalled();
    expect(fake.exec).not.toHaveBeenCalled();
  });
  it('renders installed pack versions and retains endpoints and spikes in downsampled curves',()=>{
    const installed={id:'fixture',variants:[{id:'base',label:'Fixture Base'},{id:'tuned',name:'Tune'},'alternate']};
    const versions=packVersions(installed as unknown as Parameters<typeof packVersions>[0],'fixture');
    expect(versions).toEqual({base:'Fixture Base',tuned:'Tune',alternate:'alternate'});
    const points=Array.from({length:1500},(_,x)=>({x,y:x===580?500:x===970?-100:1}));
    const sampled=downsample(points,100);
    expect(sampled.length).toBeLessThanOrEqual(100);
    expect(sampled[0]).toEqual(points[0]);
    expect(sampled.at(-1)).toEqual(points.at(-1));
    expect(sampled).toContainEqual(points[580]);
    expect(sampled).toContainEqual(points[970]);
  });
  it('rejects a missing range during an otherwise valid log snapshot',async()=>{
    const row:RunRecord={id:'gap'} as RunRecord;
    const log=(seq:number)=>({seq,runId:row.id,level:'info',message:'fixture',createdAt:seq});
    const host={fetchJson:async(path:string)=>({logs:path.includes('tail=1')?[log(5)]:[log(1),log(2),log(5)]})} as unknown as Host;
    await expect(snapshotLogs(host,row,new AbortController().signal)).rejects.toThrow('日志区间');
  });
  it('returns the registered ComfyUI plugin ID (or null) from workbenchCatalog without hardcoding',async()=>{
    const makeCtx=(comfyIds:string[])=>({
      registry:{
        listDatasetProviders:()=>[],
        getTrainingEngine:()=>null,
        getStorageProvider:()=>null,
        listComputeProviders:()=>[],
        listWorkflowPorts:()=>[],
        listComfyWorkloads:()=>comfyIds.map(id=>({id,listActiveInstances:async()=>[],hotInstallAsset:async()=>({ok:false})})),
      },
    }) as unknown as PluginContext;
    expect((await workbenchCatalog(makeCtx(['custom.comfy-plugin']),new AbortController().signal)).comfy).toBe('custom.comfy-plugin');
    expect((await workbenchCatalog(makeCtx([]),new AbortController().signal)).comfy).toBeNull();
  });
  it('enforces safe names and structural validation on sync verifyLastSyncedCheckpointOnDisk',()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-sync-ckpt-'));
    try{
      const mkRec=(localPath:string,fileName:string,buf:Buffer)=>({
        step:100,remotePath:'/content/runs/r/output/'+fileName,localPath,fileName,
        sha256:crypto.createHash('sha256').update(buf).digest('hex'),bytes:buf.length,syncedAt:Date.now(),verified:true as const,
      });
      const hdr=Buffer.from(JSON.stringify({w:{dtype:'F32',shape:[1],data_offsets:[0,4]}}),'utf8');
      const len=Buffer.alloc(8);len.writeBigUInt64LE(BigInt(hdr.length),0);
      const validBuf=Buffer.concat([len,hdr,Buffer.alloc(4)]);
      const validPath=path.join(dir,'step-100.safetensors');
      fs.writeFileSync(validPath,validBuf);
      expect(verifyLastSyncedCheckpointOnDisk(mkRec(validPath,'step-100.safetensors',validBuf)).ok).toBe(true);
      expect(verifyLastSyncedCheckpointOnDisk(mkRec(validPath,'CON.safetensors',validBuf)).ok).toBe(false);
      const corruptBuf=Buffer.from('not-a-real-safetensors-file');
      const corruptPath=path.join(dir,'corrupt-100.safetensors');
      fs.writeFileSync(corruptPath,corruptBuf);
      expect(verifyLastSyncedCheckpointOnDisk(mkRec(corruptPath,'corrupt-100.safetensors',corruptBuf)).ok).toBe(false);
    }finally{fs.rmSync(dir,{recursive:true,force:true});}
  });
  it('returns accountEmail, accountName, rates, and blockedReason from hardwareStatus',async()=>{
    const ctx={
      runs:{getSessionLockOwner:()=>null},
      registry:{getComputeProvider:()=>({
        id:'p1',
        getOverview:async()=>({
          providerId:'p1',connected:true,canMutate:true,sessionsFresh:true,activeAccountId:'acc-1',
          accounts:[{id:'acc-1',label:'Primary',email:'user@example.invalid',active:true,balanceCu:42.5}],
          sessions:[
            {id:'s1',name:'l4-ok',providerId:'p1',accountId:'acc-1',hardware:'L4',status:'running',endpoint:'ep1',startedAt:'t1',estimatedRateCuPerHour:1.98},
            {id:'s2',name:'t4-unmanaged',providerId:'p1',accountId:'acc-1',hardware:'T4',status:'running',endpoint:'ep2',startedAt:'t2',unmanaged:true},
          ],
          forwards:[],
        }),
      })},
    } as unknown as PluginContext;
    const status=await hardwareStatus(ctx,{providerId:'p1'},new AbortController().signal);
    expect(status.accountEmail).toBe('user@example.invalid');
    expect(status.accountName).toBe('Primary');
    expect(status.rates).toEqual({L4:1.98});
    expect(status.sessions[0]?.blocked).toBe(false);
    expect(status.sessions[1]?.blocked).toBe(true);
    expect(status.sessions[1]?.blockedReason).toContain('未纳管');
  });
  it('returns 4-state cache place in /v3/model-sources and enforces downgrade-only fallbackTiers',async()=>{
    const routes=new Map<string,PluginRouteDefinition>();
    const ctx={
      registerRoute:(r:PluginRouteDefinition)=>routes.set(r.path,r),
      registry:{getStorageProvider:()=>({
        id:'s1',displayName:'Storage',getCacheMode:()=>'remote_drive',getLocalCacheDirectory:()=>undefined,
        listModelSources:async()=>[
          {id:'f1',identity:'a'.repeat(64),name:'Cached',category:'base_model',asset:{role:'transformer',sourceType:'huggingface',repoOrUrl:'org/a',revision:'main',filename:'a.safetensors',targetSubdir:'',requiresAuth:false}},
          {id:'f2',identity:'b'.repeat(64),name:'CloudOnly',category:'vae',asset:{role:'vae',sourceType:'huggingface',repoOrUrl:'org/b',revision:'main',filename:'b.safetensors',targetSubdir:'',requiresAuth:false}},
        ],
        listCachedModels:async()=>[{key:'k1',repoOrUrl:'org/a',revision:'main',filename:'a.safetensors',sizeBytes:10,location:'/content/drive/MyDrive/c',updatedAt:1}],
      })},
    } as unknown as PluginContext;
    registerCloudRoutes(ctx);
    const res=await routes.get('/v3/model-sources')!.handler({method:'GET',path:'/v3/model-sources',query:{},params:{},body:{},headers:{},signal:new AbortController().signal});
    const body=res.body as {items:Array<{id:string;place:string}>};
    expect(body.items.find(i=>i.id==='f1')?.place).toBe('drive');
    expect(body.items.find(i=>i.id==='f2')?.place).toBe('cloud');

    const base={engineId:'e',profileId:'p',datasetId:'d',hardware:'A100'};
    expect(StartTrainPayloadSchema.safeParse({...base,fallbackTiers:['L4','T4']}).success).toBe(true);
    expect(StartTrainPayloadSchema.safeParse({...base,fallbackTiers:['T4','L4']}).success).toBe(false);
    expect(StartTrainPayloadSchema.safeParse({...base,minVramMib:22528,fallbackTiers:['L4','T4']}).success).toBe(false);
    expect(StartTrainPayloadSchema.safeParse({...base,fallbackTiers:['H100']}).success).toBe(false);
    expect(StartTrainPayloadSchema.safeParse({...base,fallbackTiers:['G4']}).success).toBe(false);
    expect(parseFallbacks(['L4','T4'],'A100',0,false)).toEqual(['L4','T4']);
    expect(()=>parseFallbacks(['T4','L4'],'A100',0,false)).toThrow();
    expect(()=>parseFallbacks(['T4'],'A100',22528,false)).toThrow();

    const form={
      mode:'engine',catalog:{providers:[{id:'p1',mount:false,tiers:['T4','L4','A100','G4']}],storage:false,drive:false,workflow:false,albums:[]},
      sheet:{config:{mode:'engine',modelPackId:'anima',steps:10,datasets:[]},settings:{providerId:'p1',hardware:'A100',fallbackTiers:['T4','L4'],minVramMib:0,autoStopOnFinish:false}},
    } as unknown as Form;
    const device={info:{usable:true,balance:10,stale:false,sessions:[],accountId:'a'},busy:false,error:'',refresh:()=>undefined};
    const req=requestFor(form,device,form.sheet.config);
    expect(req.fallbackTiers).toEqual(['L4','T4']);
    expect(targetFor(req).fallbackTiers).toEqual(['L4','T4']);
    form.sheet.settings.reuseSession='s1';
    const reusedReq=requestFor(form,device,form.sheet.config);
    expect(reusedReq.fallbackTiers).toBeUndefined();
    expect('fallbackTiers' in targetFor(reusedReq)).toBe(false);
  });
  it('clears stale fallbackTiers on paused-run resumePayload after fallback and allows new target fallbackTiers',()=>{
    const handoff={
      step:50,
      weights:{path:'/tmp/w.safetensors',size:10,sha256:'a'.repeat(64)},
      state:{path:'/tmp/state',manifestSha256:'b'.repeat(64)},
    };
    const pausedRun:RunRecord={
      id:'p-fb',kind:'train',title:'paused',status:'paused',providerId:'p1',pluginId:'stelaxis.trainer-studio',
      engineId:'stelaxis.training-engine',session:null,remoteRunDir:'/content/runs/p-fb-1',logOffset:0,autoStop:false,
      config:{mode:'engine',providerId:'p1',hardware:'L4',fallbackTiers:['L4'],extraConfig:{stelaxisV3:{mode:'engine',modelPackId:'anima'}}},
      metrics:{verifiedHandoff:handoff},startedAt:1,updatedAt:2,finishedAt:null,
    };
    const ctx={pluginId:'stelaxis.trainer-studio',runs:{getRun:()=>pausedRun}} as unknown as PluginContext;
    const payload=resumePayload(ctx,'p-fb');
    expect(payload.fallbackTiers).toBeUndefined();
    expect(()=>parseFallbacks(payload.fallbackTiers,'L4',0,false)).not.toThrow();
    expect(parseFallbacks(['T4'],'L4',0,false)).toEqual(['T4']);
  });
  it('preserves late-step controlAck, paramPatched, and health alert diagnostics in v3/observe',async()=>{
    const updates:Array<{metrics?:Record<string,unknown>}>=[];
    const emitted:Array<Record<string,unknown>>=[];
    const run:RunRecord={
      id:'obs-1',kind:'train',title:'obs',status:'running',providerId:'p1',pluginId:'stelaxis.trainer-studio',
      engineId:'stelaxis.training-engine',session:null,remoteRunDir:'/content/runs/obs-1-1',logOffset:0,autoStop:false,
      config:{},metrics:{step:50},startedAt:1,updatedAt:2,finishedAt:null,
    };
    const w={
      id:'obs-1',script:false,remote:{remoteOutputDir:'/content/runs/obs-1-1/output'},
      ctrl:{abort:new AbortController(),wakePoll:vi.fn()},
      engine:{trainingDiagnostic:()=>({code:'GRAD_EXPLODE',title:'梯度爆炸',fact:'梯度范数超阈值'})},
      ctx:{
        runs:{getRun:()=>run,updateRun:(_id:string,patch:{metrics?:Record<string,unknown>})=>updates.push(patch)},
        events:{emit:(ev:Record<string,unknown>)=>emitted.push(ev)},
      },
    } as unknown as Watch;
    await onEvent(w,{
      step:48,controlAck:{kind:'patch_params',requestId:'req-1',status:'applied'},
      paramPatched:{weightDecay:0.05},alert:'GRAD_EXPLODE',
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.metrics?.controls).toEqual([{kind:'patch_params',requestId:'req-1',status:'applied'}]);
    expect(updates[0]?.metrics?.patchedParams).toEqual({weightDecay:0.05});
    expect(updates[0]?.metrics?.diagnostics).toEqual({code:'GRAD_EXPLODE',fact:'梯度范数超阈值'});
    expect(emitted.some(e=>e.type==='train.param.patched')).toBe(true);
    expect(emitted.some(e=>e.type==='train.health.alert')).toBe(true);
  });
  it('restores storageFavorite, warns on missing providerId, and guards NaN minVramMib in restoreSheet',async()=>{
    const toast=vi.fn();
    const host={
      toast,
      fetchJson:vi.fn(async(url:string)=>url.includes('/v3/favorite')
        ?{id:'fav1',identity:'c'.repeat(64),name:'Fav',revision:'main'}:{}),
    } as unknown as Host;
    const catalog:Catalog={albums:[],packs:[],providers:[],storage:true,drive:false,workflow:false,comfy:null,engine:true};
    const run:RunRecord={
      id:'r-rest',kind:'train',title:'rest',status:'completed',providerId:'removed-provider',pluginId:'stelaxis.trainer-studio',
      engineId:'stelaxis.training-engine',session:null,remoteRunDir:'/content/runs/r-rest-1',logOffset:0,autoStop:false,
      config:{mode:'engine',hardware:'L4',minVramMib:'not-a-number',storageFavorite:'fav1',storageFavoriteIdentity:'c'.repeat(64),
        extraConfig:{stelaxisV3:{schemaVersion:3,mode:'engine',modelPackId:'anima'}}},
      metrics:{},startedAt:1,updatedAt:2,finishedAt:3,
    };
    const restored=await restoreSheet(host,catalog,run,'replay');
    expect(restored.sheet.settings.minVramMib).toBe(0);
    expect(restored.sheet.settings.favorite?.id).toBe('fav1');
    expect(toast).toHaveBeenCalledWith('warning','原算力插件暂不可用','removed-provider');
  });
  it('supports mode-aware albumProblem and exposes issue counts from workbenchCatalog',async()=>{
    const vidAlbum:Album={id:'v',name:'V',provider:'ds',images:0,videos:3,paired:false,broken:false,review:false};
    const pairAlbum:Album={id:'p',name:'P',provider:'ds',images:4,videos:0,paired:true,broken:false,review:false};
    expect(albumProblem(vidAlbum)).toContain('视频');
    expect(albumProblem(pairAlbum)).toContain('配对');
    expect(albumProblem(vidAlbum,{mode:'script'})).toBe('');
    expect(albumProblem(pairAlbum,{mode:'script'})).toBe('');
    expect(albumProblem(vidAlbum,{mode:'engine',modality:'video'})).toBe('');
    expect(albumProblem(pairAlbum,{mode:'engine',modality:'edit'})).toBe('');

    const catCtx={
      registry:{
        listDatasetProviders:()=>[{
          id:'ds',
          listDatasets:async()=>[{id:'a1',name:'A1',localPath:'/x',importMode:'folder',fileCount:2,totalBytes:10,createdAt:1}],
          listMedia:async()=>[
            {filename:'1.png',captionFile:'1.txt',caption:'',revision:'r',captionStatus:'missing',captionEditable:true,kind:'image',size:1,width:512,height:512,lowRes:true,corrupted:false,transparent:true},
            {filename:'2.png',captionFile:'2.txt',caption:'ok',revision:'r',captionStatus:'ok',captionEditable:true,kind:'image',size:1,width:512,height:512,lowRes:false,corrupted:true,transparent:false},
          ],
        }],
        getTrainingEngine:()=>null,getStorageProvider:()=>null,listComputeProviders:()=>[],listWorkflowPorts:()=>[],listComfyWorkloads:()=>[],
      },
    } as unknown as PluginContext;
    const cat=await workbenchCatalog(catCtx,new AbortController().signal);
    expect(cat.albums[0]).toMatchObject({missing:1,corrupted:1,small:1,transparent:1,unpaired:0,review:true});
  });
  it('forwards downgrade-only fallbackTiers in v3/compute allocate and blocks unauthorized or G4 hardware',async()=>{
    const makeEnv=(returnedHw:'L4'|'H100'|'G4')=>{
      const releaseConfirmedSession=vi.fn(async()=>{});
      const acquire=vi.fn(async()=>({
        id:'s-fb',name:'fb-sess',providerId:'p1',accountId:'acc-1',hardware:returnedHw,
        status:'running' as const,endpoint:'ep-fb',startedAt:'t1',reused:false,
      }));
      const provider={
        id:'p1',supportsAccountBoundAcquire:true,packAndUploadDir:vi.fn(),acquire,releaseConfirmedSession,
        getOverview:async()=>({
          providerId:'p1',connected:true,canMutate:true,sessionsFresh:true,activeAccountId:'acc-1',
          accounts:[{id:'acc-1',label:'A',active:true,balanceCu:50}],sessions:[],forwards:[],
        }),
      };
      const ctx={
        runs:{acquireGlobalGrabLock:()=>({dispose:()=>{}}),acquireSessionLock:()=>true,getRun:()=>({title:'job'}),updateRun:vi.fn(),appendLog:vi.fn()},
        events:{emit:vi.fn()},registry:{getComputeProvider:()=>provider},
      } as unknown as PluginContext;
      return {ctx,acquire,releaseConfirmedSession};
    };
    const okEnv=makeEnv('L4');
    const target=await inspectTarget(okEnv.ctx,{providerId:'p1',hardware:'A100',fallbackTiers:['L4'],expectedAccountId:'acc-1'},new AbortController().signal);
    expect(target.fallbackTiers).toEqual(['L4']);
    const allocated=await allocate(okEnv.ctx,'run-fb',target,new AbortController().signal);
    expect(allocated.hardware).toBe('L4');
    expect(okEnv.acquire).toHaveBeenCalledWith(expect.objectContaining({hardware:'A100',fallbackTiers:['L4'],autoRetry:true,maxAttempts:2}),expect.any(Function),expect.any(AbortSignal));

    const badEnv=makeEnv('G4');
    const badTarget=await inspectTarget(badEnv.ctx,{providerId:'p1',hardware:'A100',fallbackTiers:['L4'],expectedAccountId:'acc-1'},new AbortController().signal);
    await expect(allocate(badEnv.ctx,'run-bad',badTarget,new AbortController().signal)).rejects.toThrow('不一致');
    expect(badEnv.releaseConfirmedSession).not.toHaveBeenCalled();
  });
});
