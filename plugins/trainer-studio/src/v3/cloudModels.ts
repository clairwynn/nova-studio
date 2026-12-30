import path from 'node:path';
import { ModelAssetSourceSchema, StorageFavoriteIdSchema, StorageFavoriteIdentitySchema,
  type ModelPackMeta, type PluginContext, type StorageCloudProvider, type VerifiedCloudModelFile, type VerifiedModelInventory } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { shQuote } from '../policy.js';
import { verifyCopy } from './favorite.js';
import type { Stage } from './stageFiles.js';
import { manifestModelRole, normalizeModelRoles } from './modelRoles.js';

const digest=z.string().regex(/^[a-f0-9]{64}$/u);
const member=z.string().max(512).refine(v=>v.split('/').every(p=>p&&!p.startsWith('.')&&!/[\p{Cc}\\:\x60]/u.test(p)));
const cloudEntry=z.object({
  relative:member,
  bytes:z.number().int().safe().positive(),
  sha256:digest,
  asset:ModelAssetSourceSchema.refine(a=>a.sourceType!=='local_path'&&
    !!a.filename&&member.safeParse(a.filename).success&&
    !/[\p{Cc}]/u.test(a.repoOrUrl)&&!/[?&#](?:token|signature|key|authorization)=/iu.test(a.repoOrUrl)),
  favorite:z.object({id:StorageFavoriteIdSchema,identity:StorageFavoriteIdentitySchema}).strict().optional(),
}).strict();
const cloudList=z.array(cloudEntry).max(512);
const componentRoles=new Set(['repo','transformer','vae','text_encoder','text_encoder_2','tokenizer',
  't5_tokenizer','scheduler','text_conditioner','auxiliary']);
const primaryRoles=new Set(['repo','transformer']);
const immutableRevision=/^[a-f0-9]{40}$/iu;

export function cloudInventory(inventory:VerifiedModelInventory,pack?:ModelPackMeta){
  const parsed=cloudList.parse(inventory.cloudFiles??[]);
  if(!parsed.length)return parsed;
  const paths=[...inventory.files.map(item=>member.parse(item.relative)),...parsed.map(item=>item.relative)];
  const present=new Set(paths.map(p=>p.toLowerCase()));
  if(present.size!==paths.length||paths.some(p=>{
    let parent=path.posix.dirname(p).toLowerCase();
    while(parent!=='.'){
      if(present.has(parent))return true;
      parent=path.posix.dirname(parent);
    }
    return false;
  }))throw new Error('云端证明中的文件路径重复或冲突');
  const modelRoots=normalizeModelRoles(inventory.roots);
  const roles=Object.keys(modelRoots);
  if(roles.some(role=>!componentRoles.has(role))||roles.filter(role=>primaryRoles.has(role)).length!==1){
    throw new Error('云端证明需要且只能指定一个主模型入口');
  }
  const roots=Object.values(modelRoots).map(root=>member.parse(root).toLowerCase());
  if(new Set(roots).size!==roots.length)throw new Error('云端组件指向重复路径');
  if(!modelRoots.repo){
    const required=new Set(pack?.assets.filter(asset=>asset.required!==false).map(manifestModelRole)
      .filter(role=>!primaryRoles.has(role))??[]);
    if((pack?.inspectionFamily??inventory.family)==='moss_image'){required.add('text_encoder');required.add('vae');}
    for(const role of required)if(!Object.hasOwn(modelRoots,role))throw new Error('云端证明缺少组件 · '+role);
  }
  for(const root of Object.values(modelRoots)){
    member.parse(root);
    if(!paths.some(file=>file===root||file.startsWith(root+'/')))throw new Error('云端证明缺少组件文件');
  }
  if(parsed.some(item=>item.asset.sha256&&item.asset.sha256.toLowerCase()!==item.sha256))throw new Error('云端文件摘要与证明冲突');
  return parsed;
}

async function verifyFavorite(storage:StorageCloudProvider,file:VerifiedCloudModelFile){
  if(!file.favorite)return;
  const current=await storage.resolveStorageFavorite?.(file.favorite.id);
  if(!current||current.id!==file.favorite.id||current.identity!==file.favorite.identity){
    throw new Error('模型收藏已变化，请重新核对来源');
  }
}

export async function recheckCloudFiles(ctx:PluginContext,storage:StorageCloudProvider|null|undefined,files:VerifiedCloudModelFile[],
  preferMirror:boolean,signal:AbortSignal){
  if(!files.length)return;
  if(!storage)throw new Error('纯云端模型需要启用存储插件');
  const seen=new Set<string>();
  for(const file of files){
    signal.throwIfAborted();
    const {sourceType,repoOrUrl,revision,filename,requiresAuth,role}=file.asset;
    if(file.favorite&&!seen.has(file.favorite.id+'/'+file.favorite.identity)){
      await verifyFavorite(storage,file);
      seen.add(file.favorite.id+'/'+file.favorite.identity);
    }
    const check=await storage.checkSourceAccess({
      sourceType,repoOrUrl,revision,filename,requiresAuth,role,preferMirror:preferMirror&&!requiresAuth,signal,
    });
    signal.throwIfAborted();
    if(!check.ok)throw new Error('云端模型文件不可访问 · '+filename+(check.statusCode?' · HTTP '+check.statusCode:''));
    if(/^text\/html(?:\s*;|$)/iu.test(check.metadata?.contentType??''))throw new Error('云端文件返回了网页 · '+filename);
    const bytes=check.metadata?.linkedSize??(check.statusCode===206?undefined:check.metadata?.contentLength);
    if(bytes!==undefined&&bytes!==file.bytes)throw new Error('云端文件体积与证明不一致 · '+filename);
    const observed=check.metadata?.repoCommit;
    if(sourceType==='huggingface'&&immutableRevision.test(revision)&&observed&&revision.toLowerCase()!==observed.toLowerCase()){
      throw new Error('云端源站返回的版本与证明不一致 · '+filename);
    }
    if(ctx.registry.getStorageProvider(storage.id)!==storage)throw new Error('存储插件已变化，云端证明需要复检');
  }
}

export async function deployCloudModels(stage:Stage,files:VerifiedCloudModelFile[]){
  if(!files.length)return;
  const {ctx,job,remote,ctrl,session,id}=stage;
  const storage=job.storageId?ctx.registry.getStorageProvider(job.storageId):null;
  if(!storage)throw new Error('存储插件已停用，无法拉取云端模型');
  const signal=ctrl.abort.signal;
  const root=remote.remoteRunDir+'/selected-model';
  for(const [index,file] of files.entries()){
    signal.throwIfAborted();
    await verifyFavorite(storage,file);
    const scope=root+'/'+index;
    const transfer=await storage.ensureAssetsOnSession({
      session,signal,assets:[{...file.asset,targetSubdir:'',sha256:file.sha256,approxBytes:file.bytes}],
      remoteTargetDir:scope,preferMirror:job.mirror&&!file.asset.requiresAuth,useRemoteCache:job.cache,
      onProgress:p=>{if(!signal.aborted)ctx.events.emit({type:'storage.download.progress',runId:id,progress:{...p}});},
    });
    signal.throwIfAborted();
    if(ctx.registry.getStorageProvider(storage.id)!==storage)throw new Error('模型传输期间存储插件已变化');
    await verifyFavorite(storage,file);
    const incoming=transfer.resolvedPaths[file.asset.role];
    if(!transfer.ok||!incoming?.startsWith(scope+'/')||path.posix.normalize(incoming)!==incoming){
      throw new Error('云端模型传输未完成 · '+file.asset.filename);
    }
    const to=remote.remoteRunDir+'/models/'+member.parse(file.relative);
    const args=[verifyCopy,root,incoming,to,String(file.bytes),file.sha256].map(shQuote).join(' ');
    const receipt=await job.target.provider.exec(session,'python3 -I -B -c '+args,{signal,timeoutMs:1800000});
    if(!receipt.ok||receipt.exitCode!==0||receipt.stdout.trim()!=='STELAXIS_SOURCE_VERIFIED:'+file.sha256){
      throw new Error('云端模型校验未通过 · '+file.asset.filename);
    }
  }
}
