import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {PluginContext,StorageFavorite} from '@stelaxis/plugin-sdk';
import {readInstallationsJsonReadOnly,resolveWorkflowFiles} from './localDesktopReader.js';
import {readJsonStrictUtf8,validateHttpsRepoUrl,writeJsonAtomicUtf8,validateSafeNodeDirName} from './helpers.js';
import type {ComfyCustomNodeSpec} from './comfyPresets.js';
import facts from './nodeSnapshot.json';

const folders=['checkpoints','diffusion_models','loras','vae','text_encoders','controlnet'] as const;
export type ModelDir=typeof folders[number];
export interface LocalModel {id:string;folder:ModelDir;file:string;bytes:number;sha256?:string;}
export interface ModelNeed {file:string;folder:ModelDir;}
export interface Inspection {
  models:(ModelNeed&{state:'cloud'|'source'|'local'|'unknown';local?:LocalModel;sourceId?:string;identity?:string;bytes?:number})[];
  nodes:{name:string;state:'preset'|'cloud'|'missing'|'unknown';install?:ComfyCustomNodeSpec}[];
  workflowFiles:string[];workflowHashes:Record<string,string>;bytes:number;
}
const fields:Record<string,ModelDir>={ckpt_name:'checkpoints',unet_name:'diffusion_models',diffusion_model:'diffusion_models',
  vae_name:'vae',lora_name:'loras',clip_name:'text_encoders',clip_name1:'text_encoders',clip_name2:'text_encoders',
  clip_name3:'text_encoders',clip_name4:'text_encoders',text_encoder_name:'text_encoders',control_net_name:'controlnet'};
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
export async function indexModels(root:string,hash=false,signal?:AbortSignal){
  const result=new Map<string,{item:LocalModel;path:string}>();
  if(!root||!fs.existsSync(root))return result;
  const base=fs.realpathSync.native(root);
  if(path.resolve(root)!==base||fs.lstatSync(root).isSymbolicLink())throw new Error('请使用实际的模型根目录');
  async function visit(folder:ModelDir,dir:string,depth:number){
    if(!fs.existsSync(dir)||depth>16)return;
    const stat=fs.lstatSync(dir);
    if(!stat.isDirectory()||stat.isSymbolicLink())return;
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      signal?.throwIfAborted();
      if(entry.name.startsWith('.')||entry.isSymbolicLink())continue;
      const file=path.join(dir,entry.name);
      if(entry.isDirectory()){await visit(folder,file,depth+1);continue;}
      if(!entry.isFile()||!supported(file)||fs.realpathSync.native(file)!==file)continue;
      const {size,mtimeMs,nlink}=fs.lstatSync(file);
      if(!size||nlink!==1)continue;
      const name=relative(path.relative(path.join(base,folder),file));
      const item:LocalModel={file:name,folder,bytes:size,id:createHash('sha256').update(JSON.stringify([file,size,mtimeMs])).digest('hex')};
      if(hash){
        const digest=createHash('sha256');
        for await(const bytes of fs.createReadStream(file,{signal}))digest.update(bytes);
        item.sha256=digest.digest('hex');
      }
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
          /UNETLoader|DiffusionModel/i.test(type)?'diffusion_models':/CheckpointLoader/i.test(type)?'checkpoints':undefined;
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
  presets:ComfyCustomNodeSpec[],cloud:{nodes?:string[];files?:string[]}={},signal?:AbortSignal){
  const workflows=resolveWorkflowFiles(workflowDir,selection);
  if(Array.isArray(selection)&&new Set(selection.map(v=>relative(v).toLowerCase())).size!==workflows.length)
    throw new Error('部分工作流不存在、已移走或超过上传上限');
  const custom=fs.existsSync(mapFile(ctx))?mapOf(readJsonStrictUtf8(mapFile(ctx))):new Map<string,string>();
  for(const [repo,keys] of Object.entries(facts.nodes))for(const key of keys)custom.set(key,repo);
  const workflowHashes:Record<string,string>={};
  const local=workflows.length?[...(await indexModels(root,false,signal)).values()].map(x=>x.item):[];
  const storage=ctx.registry.getStorageProvider();
  const sources=await storage?.listModelSources?.()??[];
  const nodeNames=new Set<string>(),needs=new Map<string,ModelNeed>();
  for(const file of workflows){
    if(file.sizeBytes>16*1024**2)throw new Error('工作流过大');
    const raw=fs.readFileSync(file.fullPath);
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
    if(cloud.files?.includes(key)){models.push({...need,state:'cloud'});continue;}
    const file=local.find(l=>l.folder===need.folder&&l.file.toLowerCase()===need.file.toLowerCase());
    const matches=sources.filter(s=>sourceLeaf(s)===path.posix.basename(need.file).toLowerCase());
    let source=matches.length===1?matches[0]:undefined;
    if(file&&sources.some(s=>s.asset.sha256)){
      const item=path.join(root,file.folder,file.file),digest=createHash('sha256');
      if(fs.realpathSync.native(item)!==item)throw new Error('本机模型位置已变化');
      for await(const b of fs.createReadStream(item,{signal}))digest.update(b);
      file.sha256=digest.digest('hex');
      source=sources.find(s=>s.asset.sha256?.toLowerCase()===file.sha256)??(source?.asset.sha256?undefined:source);
    }
    models.push({...need,state:source?'source':file?'local':'unknown',local:file,sourceId:source?.id,
      identity:source?.identity,bytes:source?.asset.approxBytes??file?.bytes});
  }
  return {nodes,models,workflowHashes,workflowFiles:workflows.map(f=>f.relPath),bytes:workflows.reduce((n,f)=>n+f.sizeBytes,0)} satisfies Inspection;
}
function sourceLeaf(s:StorageFavorite){
  const file=s.asset.filename||s.asset.repoOrUrl.split('?')[0]!;
  return path.posix.basename(file.replaceAll('\\','/')).toLowerCase();
}
