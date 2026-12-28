import path from 'node:path';
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {CacheMode,PluginContext} from '@stelaxis/plugin-sdk';
import type {ComfyCustomNodeSpec,ComfyPreset,ComfyPresetStore} from './comfyPresets.js';
import {validateGitRef,validateHttpsRepoUrl,validateSafeNodeDirName,writeJsonAtomicUtf8} from './helpers.js';
import {environmentProgram} from './environmentScript.js';
import {gb,invoke,sha,snapshotFile,type Channel} from './remote.js';

const commit=z.string().regex(/^[0-9a-f]{40}$/);
const lockSchema=z.object({
  lock:sha,environment:z.object({commit,nodes:z.array(z.object({
    name:z.string().transform(validateSafeNodeDirName),repo:z.string().transform(s=>validateHttpsRepoUrl(s)),commit,
  })),packages:z.array(z.string().regex(/^[\w.-]+==[\w.+-]+$/)).max(5000),
    runtime:z.object({python:z.string().max(60),cuda:z.string().max(60),platform:z.string().max(60)})}),
  archive:snapshotFile.nullable(),
});
const stored=lockSchema.extend({mode:z.enum(['ephemeral','local','remote_drive']),plan:sha,created:z.number()});
export type Snapshot=z.infer<typeof stored>;
export type EnvPlan={ref:string;nodes:ComfyCustomNodeSpec[];extra:string[]};
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical=(v:unknown):unknown=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?
  Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,n])=>[k,canonical(n)])):v;
export const planId=(plan:EnvPlan)=>hash(canonical(plan));
export function environment(ctx:PluginContext){
  const root=path.join(ctx.dataDir,'environments');
  function byId(id:string){
    const filename=path.join(root,sha.parse(id)+'.json');
    if(!fs.existsSync(filename)||fs.realpathSync.native(filename)!==filename||fs.statSync(filename).size>3*1024**2)return null;
    const record=stored.parse(JSON.parse(fs.readFileSync(filename,'utf8')));
    if(record.lock!==id||record.archive&&record.archive.name!==id+'.tar.gz')throw new Error('环境索引与快照名称不一致');
    return record;
  }
  function list(){
    if(!fs.existsSync(root))return [];
    return fs.readdirSync(root).filter(n=>/^[a-f0-9]{64}\.json$/.test(n)).flatMap(n=>{
      try{const item=byId(n.slice(0,64));return item?[item]:[];}catch{return [];}
    }).sort((a,b)=>b.created-a.created);
  }
  const mode=():CacheMode=>ctx.registry.getStorageProvider()?.getCacheMode?.()??'ephemeral';
  const local=()=>path.join(ctx.registry.getStorageProvider()?.getLocalCacheDirectory?.()||root,'comfy-environments');
  async function realize(io:Channel,plan:EnvPlan,available:number,previous?:string,snapshot=false){
    const found=previous?byId(previous):null;
    if(previous&&!found)throw new Error('指定的环境锁不存在，请重新选择预设');
    if(found&&found.plan!==planId(plan)&&(
      found.environment.commit!==plan.ref||found.environment.nodes.length!==plan.nodes.length||
      found.environment.nodes.some(n=>!plan.nodes.some(p=>p.name===n.name&&p.ref===n.commit&&p.repoUrl===n.repo))))
      throw new Error('环境预设已变化，无法套用旧快照');
    const storage=mode();
    const cache=storage==='remote_drive'?(ctx.registry.getStorageProvider()?.getRemoteCacheDirectory?.()||
      '/content/drive/MyDrive/StelaxisCache')+'/environments':'/content/.stelaxis/environments';
    if(!/^\/content\/[\w@./+-]+$/.test(cache)||cache.split('/').includes('..'))throw new Error('环境目录不安全');
    const match=found?.archive&&found.mode===storage&&storage!=='ephemeral'?found:null;
    const effective:EnvPlan=found&&!match?{...plan,ref:found.environment.commit,nodes:plan.nodes.map(n=>{
      const pinned=found.environment.nodes.find(e=>e.name===n.name&&e.repo===n.repoUrl);
      if(!pinned)throw new Error('找不到节点对应版本');
      return {...n,ref:pinned.commit};
    })}:plan;
    if(match?.archive&&storage==='local'){
      const file=path.join(local(),match.archive.name);
      if(fs.realpathSync.native(file)!==file||await diskHash(file,io.signal)!==match.archive.sha256)
        throw new Error('缓存快照已变化');
      await io.provider.uploadFile(io.session,file,cache+'/'+match.archive.name,{signal:io.signal});
    }
    const args={...effective,cache,operation:match?'restore':'install',snapshot,
      unpackLimit:Math.floor(Math.max(0,available-6*gb)),archive:match?.archive,lock:match?.lock};
    const value=await invoke(io,'environment',environmentProgram,args,lockSchema,45*60_000);
    if(match&&match.lock!==value.lock)throw new Error('恢复环境与快照不一致');
    if(found&&!match&&found.lock!==value.lock)throw new Error('部署环境与已锁定的版本不一致');
    if(value.archive){
      if(value.archive.name!==value.lock+'.tar.gz')throw new Error('快照位置不一致');
      if(storage==='local'&&!match){
        const dir=path.resolve(local());fs.mkdirSync(dir,{recursive:true});
        if(fs.realpathSync.native(dir)!==dir)throw new Error('缓存目录不可为联接');
        const target=path.join(dir,value.archive.name),tmp=path.join(dir,randomUUID()+'.part');
        try{
          await io.provider.downloadFile(io.session,cache+'/'+value.archive.name,tmp,{signal:io.signal});
          if(await diskHash(tmp,io.signal)!==value.archive.sha256)throw new Error('回传的快照校验未通过');
          if(fs.existsSync(target)){
            if(await diskHash(target,io.signal)!==value.archive.sha256)throw new Error('已有同名不同内容的快照');
          }else fs.linkSync(tmp,target);
        }finally{fs.rmSync(tmp,{force:true});}
      }
    }
    const result:Snapshot={...value,mode:storage,created:Date.now(),plan:planId(plan)};
    if(!result.archive&&fs.existsSync(path.join(root,result.lock+'.json'))){
      const old=byId(result.lock);
      if(old?.archive)return old;
    }
    writeJsonAtomicUtf8(path.join(root,result.lock+'.json'),result);
    return result;
  }
  function saveAs(store:ComfyPresetStore,parent:ComfyPreset,id:string,name:string,lockId:string){
    const item=byId(lockId);
    if(!item)throw new Error('找不到已验证的环境记录');
    if(store.get(id))throw new Error('预设标识已存在');
    const result=store.saveCustom({...parent,id,name,isBuiltin:false,comfyRef:item.environment.commit,
      customNodes:item.environment.nodes.map(n=>({name:n.name,repoUrl:n.repo,ref:n.commit,
        installRequirements:parent.customNodes.find(p=>p.name===n.name)?.installRequirements??true}))});
    if(!result.ok)throw new Error(result.error);
    ctx.settings.set('env-'+id,lockId);
    return result;
  }
  function pinned(preset:ComfyPreset){
    const key=ctx.settings.get<string>('env-'+preset.id,'');
    if(!key)return undefined;
    const row=byId(key);
    if(!row||row.environment.commit!==validateGitRef(preset.comfyRef??'master')||
      row.environment.nodes.length!==preset.customNodes.length||
      row.environment.nodes.some(n=>!preset.customNodes.some(p=>p.name===n.name&&p.repoUrl===n.repo&&p.ref===n.commit)))return undefined;
    return row;
  }
  return {byId,list,realize,saveAs,pinned,mode};
}

async function diskHash(file:string,signal:AbortSignal){
  if(!fs.lstatSync(file).isFile())throw new Error('快照文件不可用');
  const h=createHash('sha256');
  for await(const chunk of fs.createReadStream(file,{signal}))h.update(chunk);
  return h.digest('hex');
}
