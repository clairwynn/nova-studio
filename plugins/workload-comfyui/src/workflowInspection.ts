import {localModelDigest} from './localModelDigest.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {PluginContext,StorageFavorite} from '@stelaxis/plugin-sdk';
import {readInstallationsJsonReadOnly} from './localDesktopReader.js';
import {readInstallationsJsonReadOnlyAsync,resolveWorkflowFilesAsync} from './localDesktopAsync.js';
import {validateHttpsRepoUrl,writeJsonAtomicUtf8,validateSafeNodeDirName} from './helpers.js';
import type {ComfyCustomNodeSpec} from './comfyPresets.js';
import facts from './nodeSnapshot.json';

const folders=['checkpoints','diffusion_models','loras','vae','text_encoders','controlnet','clip','unet','embeddings','upscale_models'] as const;
export type ModelDir=typeof folders[number];
export interface LocalModel {id:string;folder:ModelDir;file:string;bytes:number;sha256?:string;}
export interface ModelNeed {file:string;folder:ModelDir;}
export interface Inspection {
  models:(ModelNeed&{state:'cloud'|'source'|'local'|'unknown';local?:LocalModel;sourceId?:string;identity?:string;bytes?:number;candidates?:{id:string;label:string}[]})[];
  nodes:{name:string;state:'preset'|'cloud'|'missing'|'unknown';install?:ComfyCustomNodeSpec}[];
  workflowFiles:string[];workflowHashes:Record<string,string>;bytes:number;
}
const fields:Record<string,ModelDir>={ckpt_name:'checkpoints',unet_name:'diffusion_models',diffusion_model:'diffusion_models',
  vae_name:'vae',lora_name:'loras',clip_name:'text_encoders',clip_name1:'text_encoders',clip_name2:'text_encoders',
  clip_name3:'text_encoders',clip_name4:'text_encoders',text_encoder_name:'text_encoders',control_net_name:'controlnet',embedding_name:'embeddings',upscale_model:'upscale_models'};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function relative(value:string){
  const name=value.replaceAll('\\','/');
  if(name.length>480||name.split('/').some(s=>!s||s.startsWith('.')||/[ .]$|[\0-\x1f:*?"<>|]/.test(s)||
    /^(con|nul|aux|prn|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s)))throw new Error('文件名或相对路径无效');
  return name;
}
const supported=(v:string)=>/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i.test(v);
export function localRoot(ctx:PluginContext,location?:string){
  const explicit=ctx.settings.get<string>('comfyModelsRoot','').trim();
  if(explicit)return path.resolve(explicit);
  const installation=location||ctx.settings.get<string>('comfyInstallationsFile','').trim();
  if(!installation)return '';
  const base=readInstallationsJsonReadOnly(installation).basePath;
  return base&&path.isAbsolute(base)?path.join(base,'models'):'';
}
export async function localRootAsync(ctx:PluginContext,location?:string):Promise<string>{
  const explicit=ctx.settings.get<string>('comfyModelsRoot','').trim();
  if(explicit)return path.resolve(explicit);
  const installation=location||ctx.settings.get<string>('comfyInstallationsFile','').trim();
  if(!installation)return '';
  const base=(await readInstallationsJsonReadOnlyAsync(installation)).basePath;
  return base&&path.isAbsolute(base)?path.join(base,'models'):'';
}
export async function indexModels(root:string,hash=false,signal?:AbortSignal){
  const result=new Map<string,{item:LocalModel;path:string}>();
  if(!root)return result;
  let base:string;
  try{
    const rootStat=await fs.promises.lstat(root);
    base=await fs.promises.realpath(root);
    if(path.resolve(root)!==base||rootStat.isSymbolicLink())throw new Error('请使用实际的模型根目录');
  }catch(e){
    if((e as NodeJS.ErrnoException)?.code==='ENOENT')return result;
    throw e;
  }
  async function visit(folder:ModelDir,dir:string,depth:number){
    if(depth>16)return;
    let stat:fs.Stats;
    try{stat=await fs.promises.lstat(dir);}catch(e){if((e as NodeJS.ErrnoException)?.code==='ENOENT')return;throw e;}
    if(!stat.isDirectory()||stat.isSymbolicLink())return;
    for(const entry of await fs.promises.readdir(dir,{withFileTypes:true})){
      signal?.throwIfAborted();
      if(entry.name.startsWith('.')||entry.isSymbolicLink())continue;
      const file=path.join(dir,entry.name);
      if(entry.isDirectory()){await visit(folder,file,depth+1);continue;}
      if(!entry.isFile()||!supported(file))continue;
      let realFile:string;
      try{realFile=await fs.promises.realpath(file);}catch{continue;}
      if(realFile!==file)continue;
      const {size,nlink}=await fs.promises.lstat(file);
      if(!size||nlink!==1)continue;
      const name=relative(path.relative(path.join(base,folder),file));
      const item:LocalModel={file:name,folder,bytes:size,id:createHash('sha256').update(JSON.stringify([file,size])).digest('hex')};
      if(hash)item.sha256=await localModelDigest(file,signal);
      result.set(item.id,{item,path:file});
    }
  }
  for(const folder of folders)await visit(folder,path.join(base,folder),0);
  return result;
}

const builtins=new Set([...facts.builtin,'Note','Reroute','PrimitiveNode','MarkdownNote']);
export function workflowNeeds(data:unknown){
  const nodes=new Set<string>(),models=new Map<string,ModelNeed>();
  if(!record(data))throw new Error('无法识别工作流 JSON');
  const list=Array.isArray(data.nodes)?data.nodes:Object.values(record(data.prompt)?data.prompt:data);
  function add(folder:ModelDir,file:unknown){
    if(typeof file!=='string'||!supported(file))return;
    const name=relative(file);
    models.set(folder+'/'+name,{file:name,folder});
  }
  for(const item of list){
    if(!record(item))continue;
    const type=typeof item.class_type==='string'?item.class_type:item.type;
    if(typeof type!=='string'||!type||item.mode===2||item.mode===4)continue;
    nodes.add(type);
    const inputs=record(item.inputs)?item.inputs:record(item.widgets_values)?item.widgets_values:{};
    for(const [field,value] of Object.entries(inputs))if(Object.hasOwn(fields,field))add(fields[field]!,value);
    if(Array.isArray(item.widgets_values)){
      const folder:ModelDir|undefined=/ControlNet/i.test(type)?'controlnet':/Lora/i.test(type)?'loras':
        /VAELoader/i.test(type)?'vae':/CLIPLoader|TextEncoder/i.test(type)?'text_encoders':
          /UpscaleModelLoader/i.test(type)?'upscale_models':/UNETLoader|DiffusionModel/i.test(type)?'diffusion_models':/CheckpointLoader/i.test(type)?'checkpoints':undefined;
      if(folder)for(const file of item.widgets_values)add(folder,file);
    }
  }
  if(!nodes.size)throw new Error('工作流没有可识别的节点');
  return {nodes:[...nodes],models:[...models.values()]};
}
export function mapOf(value:unknown){
  if(!record(value))throw new Error('映射格式无效');
  const map=new Map<string,string>();
  for(const [url,info] of Object.entries(value)){
    if(!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(url)||!Array.isArray(info)||!Array.isArray(info[0]))continue;
    for(const node of info[0])if(typeof node==='string'&&node.length<256&&node.length>0){
      map.set(node,map.has(node)&&map.get(node)!==url?'':url);
    }
  }
  return map;
}
const mapFile=(ctx:PluginContext)=>path.join(ctx.dataDir,'extension-node-map.json');
export async function updateNodeMap(ctx:PluginContext,signal:AbortSignal){
  const response=await fetch('https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/extension-node-map.json',{
    signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),redirect:'error',credentials:'omit'});
  if(!response.ok||!response.body)throw new Error('无法读取公开节点映射');
  const chunks:Uint8Array[]=[];let n=0;
  for await(const bytes of response.body as unknown as AsyncIterable<Uint8Array>){
    if((n+=bytes.byteLength)>16*1024**2)throw new Error('映射文件太大');
    chunks.push(bytes);
  }
  const data:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const map=mapOf(data);
  if(!map.size)throw new Error('映射文件为空');
  writeJsonAtomicUtf8(mapFile(ctx),data);
  return {ok:true,count:map.size};
}
const norm=(v:string)=>v.replace(/\.git$/i,'').toLowerCase();
export async function inspectWorkflows(ctx:PluginContext,root:string,workflowDir:string,selection:string[]|boolean,
  presets:ComfyCustomNodeSpec[],cloud:{nodes?:string[];files?:string[]}={},signal?:AbortSignal,choices:Record<string,string>={}){
  const workflows=await resolveWorkflowFilesAsync(workflowDir,selection);
  if(Array.isArray(selection)&&new Set(selection.map(v=>relative(v).toLowerCase())).size!==workflows.length)
    throw new Error('部分工作流不存在、已移走或超过上传上限');
  const custom=new Map<string,string>();
  for(const [repo,keys] of Object.entries(facts.nodes))for(const key of keys)custom.set(key,repo);
  try{
    const file=mapFile(ctx),stat=await fs.promises.lstat(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024**2)throw new Error('自定义节点映射文件无效');
    const local=mapOf(JSON.parse(await fs.promises.readFile(file,'utf8')));
    for(const [key,repo] of local)custom.set(key,repo);
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const workflowHashes:Record<string,string>={};
  const local=workflows.length?[...(await indexModels(root,false,signal)).values()].map(x=>x.item):[];
  const storage=ctx.registry.getStorageProvider();
  const sources=await storage?.listModelSources?.()??[];
  const nodeNames=new Set<string>(),needs=new Map<string,ModelNeed>();
  for(const file of workflows){
    if(file.sizeBytes>16*1024**2)throw new Error('工作流过大');
    signal?.throwIfAborted();
    const raw=await fs.promises.readFile(file.fullPath,{signal});
    if(raw.byteLength>16*1024**2)throw new Error('工作流过大');
    workflowHashes[file.relPath]=createHash('sha256').update(raw).digest('hex');
    const info=workflowNeeds(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)));
    for(const item of info.models)needs.set(item.folder+'/'+item.file,item);
    for(const name of info.nodes)nodeNames.add(name);
  }
  const nodes:Inspection['nodes']=[];
  for(const name of nodeNames){
    const repo=custom.get(name);
    if(cloud.nodes?.includes(name))nodes.push({name,state:'cloud'});
    else if(builtins.has(name)||repo&&presets.some(p=>norm(p.repoUrl)===norm(repo)))nodes.push({name,state:'preset'});
    else if(!repo)nodes.push({name,state:'unknown'});
    else nodes.push({name,state:'missing',install:{repoUrl:validateHttpsRepoUrl(repo),ref:'HEAD',
      name:validateSafeNodeDirName(path.posix.basename(norm(repo))),installRequirements:true}});
  }
  const models:Inspection['models']=[];
  for(const need of needs.values()){
    const key=need.folder+'/'+need.file;
    if(cloud.files?.some(file=>canonicalPath(file)===canonicalPath(key))){models.push({...need,state:'cloud'});continue;}
    const file=local.find(l=>canonicalPath(l.folder+'/'+l.file).toLowerCase()===canonicalPath(key).toLowerCase());
    let matches=sources.filter(source=>sourceLocation(source).toLowerCase()===canonicalPath(key).toLowerCase());
    if(file&&sources.some(source=>source.asset.sha256)){
      file.sha256=await localModelDigest(path.join(root,file.folder,file.file),signal);
      const matching=sources.filter(source=>source.asset.sha256?.toLowerCase()===file.sha256);
      matches=matching.length?matching:matches.filter(source=>!source.asset.sha256);
    }
    const selected=choices[key];
    const source=selected?matches.find(candidate=>candidate.id===selected):matches.length===1?matches[0]:undefined;
    if(selected&&!source)throw new Error('已选模型源已变化 · '+need.file);
    const candidates=matches.length>1&&!source?matches.map(candidate=>({id:candidate.id,label:safeSourceLabel(candidate)})):undefined;
    if(file&&!source&&!candidates&&!file.sha256)file.sha256=await localModelDigest(path.join(root,file.folder,file.file),signal);
    models.push({...need,state:source?'source':candidates?'unknown':file?'local':'unknown',local:file,sourceId:source?.id,
      identity:source?.identity,bytes:source?.asset.approxBytes??file?.bytes,...(candidates?{candidates}:{})});
  }
  return {nodes,models,workflowHashes,workflowFiles:workflows.map(f=>f.relPath),bytes:workflows.reduce((n,f)=>n+f.sizeBytes,0)} satisfies Inspection;
}
const alias:Record<string,string>={clip:'text_encoders',unet:'diffusion_models'};
function canonicalPath(raw:string){
  const [folder,...parts]=raw.replaceAll('\\','/').split('/');
  return [alias[folder?.toLowerCase()??'']??folder,...parts].join('/');
}
function sourceLocation(source:StorageFavorite){
  const asset=source.asset;
  const raw=asset.filename??(asset.sourceType==='direct_url'?asset.repoOrUrl.split('?')[0]?.split('/').pop():undefined);
  if(!raw)return '';
  const folder=source.category==='base_model'&&(asset.role==='unet'||asset.role==='transformer')?'diffusion_models'
    :({base_model:'checkpoints',vae:'vae',lora:'loras',text_encoder:'text_encoders',controlnet:'controlnet'} as Record<string,string>)[source.category];
  const explicit=asset.targetSubdir||folder;
  if(!explicit)return '';
  try{
    const file=relative(raw);
    const ref=canonicalPath(file);
    if(folders.some(dir=>ref.startsWith((alias[dir]??dir)+'/')))return ref;
    return canonicalPath(relative(explicit)+'/'+file);
  }catch{return '';}
}
function safeSourceLabel(source:StorageFavorite){
  return /^[\p{L}\p{N} ._()/-]{1,80}$/u.test(source.name)&&!/\b(?:hf|ghp|sk)_[\w-]{8,}\b/i.test(source.name)
    ?source.name:source.id;
}
