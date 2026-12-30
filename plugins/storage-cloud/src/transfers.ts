import {cachedPush} from './localPushCache.js';
import {validateRemoteCacheDir} from './cacheIndex.js';
import {fastCache} from './cacheOperations.js';
import path from 'node:path';
import type {ResourceReference,ComputeSession,EnsureAssetsRequest,EnsureAssetsResult,PluginContext,ReturnFileRequest,ReturnedFile,
  UploadLocalToSessionRequest,UploadLocalToSessionResult} from '@stelaxis/plugin-sdk';
import {executeRemoteDownload} from './remoteDownloader.js';
import {readCoreHfToken,readStorageSettings,resolveTargetSession} from './runtimeContext.js';
import {hashFile,pullVerified,pushVerified,remotePath} from './verifiedTransfer.js';
import {planAssets,withLocalCache} from './cacheBridge.js';
import {held,sessionAnchor,transferQueue,type Request,type Transfer,type Worker} from './transferQueue.js';
import {sanitizeSecretText} from './urlGuard.js';
import {computeModelCacheKey} from './cacheIndex.js';
import type {ModelLibrary} from './types.js';

const fail=(e:unknown)=>sanitizeSecretText(e instanceof Error?e.message:'传输未完成');
const mayUpload=/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i;

export function createTransfers(ctx:PluginContext,library:ModelLibrary){
  type Call={session?:ComputeSession;download?:EnsureAssetsRequest};
  function makeWorker(call:Call={},concurrency?:number):Worker{
    return async(task,signal,report)=>{
      const {anchor,plan}=task,settings=readStorageSettings(ctx);
      const target=call.session?{session:call.session}:await resolveTargetSession(ctx,anchor);
      if('error' in target)throw new Error(target.error);
      const session=target.session;
      if(sessionAnchor(session).identity!==anchor.identity||session.status!=='running')throw new Error('算力会话已变化，任务未发送');
      const provider=ctx.registry.getComputeProvider(anchor.providerId);
      if(!provider)throw new Error('算力插件未启用');
      const io={provider,session,signal,limitMBps:settings.maxMBps,onProgress:(p:{transferredBytes:number;totalBytes:number})=>
        report({done:p.transferredBytes,total:p.totalBytes,stage:p.transferredBytes===p.totalBytes?'verifying':'transferring'})};
      if(plan.kind==='upload'){
        const root=plan.cache&&settings.cacheMode!=='local'?
          (settings.cacheMode==='ephemeral'?fastCache:session.driveMounted?validateRemoteCacheDir(settings.remoteCacheDir):undefined):undefined;
        const r=root&&plan.expected?await cachedPush(io,plan.local,plan.target,plan.expected,root,report)
          :await pushVerified(io,plan.local,plan.target,plan.expected);
        return {ok:true,remotePath:plan.target,...r};
      }
      if(plan.kind==='return')return pullVerified(io,plan.source,plan.local,plan.expected);
      const cfg=call.download;
      const req:EnsureAssetsRequest={session,signal,assets:plan.assets,remoteTargetDir:plan.target,
        preferMirror:plan.preferMirror,useRemoteCache:plan.cache,
        hfToken:plan.assets.some(a=>a.sourceType==='huggingface'&&a.requiresAuth)?cfg?.hfToken??(readCoreHfToken(ctx)||undefined):undefined,
        civitaiToken:plan.assets.some(a=>a.sourceType==='civitai'&&a.requiresAuth)?cfg?.civitaiToken??(settings.civitaiToken||undefined):undefined,
        onProgress:p=>{
          if(signal.aborted)return;
          report({done:p.downloadedBytes,total:p.totalBytes,speed:p.speedBytesPerSec,cacheHit:p.cacheHit,
            ...(p.sourceLabel.endsWith(' · 单线程流式')?{transferMode:'stream' as const}:p.stage==='downloading'?{transferMode:'segments' as const}:{}),
            stage:p.stage==='checking_cache'?'checking_cache':p.stage==='verifying'||p.stage==='done'?'verifying':'transferring'});
          cfg?.onProgress?.({...p,taskId:task.id});
        }};
      const fetch=(request:EnsureAssetsRequest)=>executeRemoteDownload({
        computeProvider:provider,request,taskId:task.id,hfEndpoint:settings.hfEndpoint,modelscopeToken:request.assets.some(a=>a.sourceType==='modelscope'&&a.requiresAuth)?settings.modelscopeToken||undefined:undefined,
        concurrency:concurrency??settings.downloadConcurrency,maxMBps:settings.maxMBps,forceRefresh:plan.forceRefresh,
        remoteCacheEnabled:settings.cacheMode!=='local',remoteCacheDir:settings.cacheMode==='ephemeral'?fastCache:settings.remoteCacheDir,
        remoteCacheWriteBack:settings.cacheMode==='ephemeral'||settings.cacheMode==='remote_drive'&&settings.remoteCacheWriteBack,logger:ctx.logger,
      });
      const result=await withLocalCache(io,req,settings,fetch,report);
      if(!result.ok)throw new Error(result.error||'云端模型下载失败');
      if(!signal.aborted)ctx.events.emit({type:'storage.cache.changed'});
      return result;
    };
  }
  const queue=transferQueue(ctx,makeWorker());
  const sources=(req:EnsureAssetsRequest,ids?:string[],forceRefresh?:boolean):Request=>{
    const batch=planAssets(req,readStorageSettings(ctx));
    const first=batch.entries[0]!.plan;
    const sourceIds=ids??library.list().filter(row=>req.assets.some(a=>computeModelCacheKey(a)===computeModelCacheKey(row))).map(s=>s.id);
    return {anchor:sessionAnchor(req.session),role:first.asset.role,
      label:batch.entries.length===1?path.posix.basename(first.targetRelPath):batch.entries.length+' 个模型文件',
      plan:{kind:'download',sourceIds,assets:req.assets,target:batch.targetDir,preferMirror:req.preferMirror,cache:req.useRemoteCache,forceRefresh}};
  };
  async function input(req:UploadLocalToSessionRequest):Promise<Request>{
    const label=path.basename(req.localPath);
    if(!path.isAbsolute(req.localPath)||!mayUpload.test(label))throw new Error('请选择本机模型或断点文件');
    const target=remotePath(req.remoteTargetPath);
    if(!mayUpload.test(target))throw new Error('云端文件扩展名无效');
    const source=await hashFile(req.localPath,req.signal);
    if(req.expectedSha256&&source.sha256!==req.expectedSha256.toLowerCase())throw new Error('本机 SHA-256 校验不通过');
    return {anchor:sessionAnchor(req.session),role:'本机直传',label,
      plan:{kind:'upload',local:req.localPath,target,expected:source.sha256,cache:req.useVerifiedCache}};
  }
  const ensureAssetsOnSession=async(req:EnsureAssetsRequest,concurrency?:number,forceRefresh?:boolean):Promise<EnsureAssetsResult>=>{
    const at=Date.now();
    try{
      return await queue.track(sources(forceRefresh?{...req,useRemoteCache:false}:req,undefined,forceRefresh),makeWorker({session:req.session,download:req},concurrency),req.signal);
    }catch(e){
      return {ok:false,resolvedPaths:{},cacheHits:0,downloadedBytes:0,elapsedMs:Date.now()-at,error:fail(e)};
    }
  };
  const uploadLocalToSession=async(req:UploadLocalToSessionRequest):Promise<UploadLocalToSessionResult>=>{
    try{return await queue.track(await input(req),makeWorker({session:req.session}),req.signal);}
    catch(e){return {ok:false,bytes:0,sha256:'',remotePath:'',error:fail(e)};}
  };
  function returnFile(req:ReturnFileRequest){
    const request:Request={anchor:sessionAnchor(req.session),role:'产物回传',label:path.basename(req.localPath),
      plan:{kind:'return',source:remotePath(req.remotePath),local:req.localPath,expected:req.expected}};
    return queue.track<ReturnedFile>(request,makeWorker({session:req.session}),req.signal);
  }
  const enqueueDownloads=async(req:EnsureAssetsRequest,ids?:string[],forceRefresh?:boolean)=>
    ({taskIds:[queue.add(sources(forceRefresh?{...req,useRemoteCache:false}:req,ids,forceRefresh))]});
  const enqueueUpload=async(req:UploadLocalToSessionRequest)=>({taskIds:[queue.add(await input(req))]});
  function refs(t:Transfer):ResourceReference[]{
    const {plan}=t;
    if(plan.kind==='download')return [...(plan.sourceIds??[]),...plan.assets.map(a=>computeModelCacheKey(a))]
      .map(resourceId=>({resourceType:'model_source' as const,resourceId,refLabel:t.label}));
    return (['checkpoint','artifact'] as const).map(resourceType=>({resourceType,resourceId:plan.local,refLabel:t.label}));
  }
  ctx.registry.registerResourceRefProvider?.(()=>queue.list().filter(held).flatMap(refs));
  return {ensureAssetsOnSession,uploadLocalToSession,returnFile,enqueueUpload,enqueueDownloads,
    controlDownloadTask:queue.control,list:queue.list,clean:queue.clean};
}
export type Transfers=ReturnType<typeof createTransfers>;
