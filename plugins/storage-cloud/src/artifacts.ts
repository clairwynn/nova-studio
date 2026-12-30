import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {redactManifestConfig,redactManifestText,assertManifestNoSecrets,type PluginContext,type ArtifactEntry,
  type ArtifactFilter,type ResourceReference} from '@stelaxis/plugin-sdk';
import {assertUnused} from './cacheOperations.js';
import {hashFile} from './verifiedTransfer.js';
import {installKind} from './artifactKind.js';
import {stateManifestName,verifiedArtifactState} from './artifactStateProof.js';
import {saveAtomic} from './transferQueue.js';

const metadata=z.record(z.string().regex(/^[a-f0-9]{64}$/),z.object({starred:z.boolean(),note:z.string().max(360)}).strict());
const member=z.object({file:z.string(),bytes:z.number().int().positive(),sha256:z.string().regex(/^[a-f0-9]{64}$/i)});
const manifest=z.object({schemaVersion:z.union([z.literal(2),z.literal(3)]),runId:z.string().min(1).max(180),
  jobName:z.string(),modelPackId:z.string().optional(),profileId:z.string().optional(),config:z.record(z.unknown()),
  artifacts:z.array(member),
}).passthrough();
const weights=/\.(safetensors|ckpt|pt)$/i,media=/\.(png|webp|jpe?g|mp4|webm)$/i;
const idOf=(v:string)=>createHash('sha256').update(v).digest('hex');
const lower=(p:string)=>process.platform==='win32'?p.toLowerCase():p;
const identity=(file:string)=>{
  const st=fs.lstatSync(file,{bigint:true});
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size<=0n)throw new Error('文件不可用或含链接');
  return [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join('/');
};
type Receipt={path:string;raw:z.output<typeof manifest>;preview?:string};
const relativeArtifact=(receipt:string,file:string)=>path.relative(path.dirname(receipt),file).split(path.sep).join('/');
interface RecordInfo extends ArtifactEntry { root:string;fingerprint:string;receipt?:string;preview?:string; }
function ensureOwned(root:string,file:string){
  const base=path.resolve(root),full=path.resolve(file);
  if(path.parse(base).root===base||!lower(full).startsWith(lower(base)+path.sep)
    ||lower(fs.realpathSync.native(full))!==lower(full)||lower(fs.realpathSync.native(base))!==lower(base))
    throw new Error('文件超出受管输出目录');
  return identity(full);
}
export function artifactCatalog(ctx:PluginContext){
  const metaFile=path.join(ctx.dataDir,'artifact-notes.json');
  const notes=fs.existsSync(metaFile)?metadata.parse(JSON.parse(fs.readFileSync(metaFile,'utf8'))):{};
  const known=new Map<string,RecordInfo>(),inUse=new Map<string,string>();
  let scannedAt=0,scanEpoch=0;
  const changed=ctx.events.on?.('storage.artifact.changed',()=>{scannedAt=0;scanEpoch++;});
  if(changed)ctx.subscriptions.push(changed);
  const hashes=new Map<string,{fingerprint:string;sha256:string}>();
  const roots=()=>{
    const configured=String(ctx.settings.getCore('outputDir','')).trim();
    const base=path.resolve(configured||path.join(ctx.appDataRoot,'output'));
    if(path.parse(base).root===base)throw new Error('请为产物指定独立输出目录');
    return [base];
  };
  const manifestSecrets=()=>[ctx.settings.getCore<string>('hfToken',''),
    ctx.settings.get<string>('civitaiToken',''),ctx.settings.get<string>('modelscopeToken','')];
  function readManifest(file:string,root:string){
    const stamp=ensureOwned(root,file);
    if(fs.statSync(file).size>16*1024**2)throw new Error('产物清单过大');
    const raw=manifest.parse(JSON.parse(fs.readFileSync(file,'utf8')));
    const secrets=manifestSecrets(),filtered=redactManifestConfig(raw,secrets);
    assertManifestNoSecrets(JSON.stringify(filtered),secrets);
    if(ensureOwned(root,file)!==stamp)throw new Error('产物清单已变化');
    return {raw,filtered,stamp};
  }
  async function inspect(root:string,folder:string,depth:number,items:Map<string,RecordInfo>,signal?:AbortSignal,inherited?:Receipt){
    signal?.throwIfAborted();
    if(depth>24||!fs.existsSync(folder)||fs.lstatSync(folder).isSymbolicLink()
      ||lower(fs.realpathSync.native(folder))!==lower(folder))return;
    const entries=fs.readdirSync(folder,{withFileTypes:true});
    const receipt=path.join(folder,'run_manifest.json');
    let owner=inherited;
    try{
      if(fs.existsSync(receipt)){
        if(owner)return;
        owner={path:receipt,raw:readManifest(receipt,root).raw};
        const sample=owner.raw.artifacts.find(a=>/^samples?\/[^/]+\.(png|webp|jpe?g)$/i.test(a.file));
        if(sample){
          try{
            const file=path.join(folder,sample.file);
            ensureOwned(root,file);
            const result=await hashFile(file,signal);
            if(result.bytes===sample.bytes&&result.sha256===sample.sha256.toLowerCase())owner.preview=file;
          }catch{signal?.throwIfAborted();}
        }
      }
    }catch{signal?.throwIfAborted();return;}
    const proof=owner?.raw;
    const context=path.relative(root,folder).split(path.sep).map(k=>k.toLowerCase());
    const comfy=['comfyui','comfy-output'].includes(context[0]??'');
    const preview=entries.find(e=>e.isFile()&&/^(preview|sample).*\.(png|jpe?g|webp)$/i.test(e.name))?.name;
    for(const e of entries){
      if(e.name.startsWith('.')||e.isSymbolicLink())continue;
      const full=path.join(folder,e.name);
      if(e.isDirectory()){
        if(!/^(cache|state|resume|optimizer|logs|checkpoints?|temp|tmp)$/i.test(e.name))
          await inspect(root,full,depth+1,items,signal,owner);
        continue;
      }
      const kind=weights.test(e.name)&&!comfy?'weight':comfy&&media.test(e.name)?'comfy_output':null;
      if(!kind||!e.isFile()||/^(optimizer|scheduler|rng|state)[_.-]/i.test(e.name))continue;
      try{
        const fingerprint=ensureOwned(root,full);
        const st=fs.statSync(full),cached=hashes.get(full);
        const sha256=cached?.fingerprint===fingerprint?cached.sha256:(await hashFile(full,signal)).sha256;
        hashes.set(full,{fingerprint,sha256});
        if(owner&&!owner.raw.artifacts.some(a=>a.file===relativeArtifact(owner!.path,full)&&a.bytes===st.size&&a.sha256.toLowerCase()===sha256))continue;
        const id=idOf(lower(full)+'\0'+sha256),meta=notes[id];
        const photo=kind==='comfy_output'?full:owner?owner.preview:preview?path.join(folder,preview):undefined;
        items.set(id,{id,root,fingerprint,receipt:owner?.path,kind,filename:e.name,localPath:full,
          bytes:st.size,sha256,createdAt:st.mtimeMs,runId:proof?.runId,modelPackId:proof?.modelPackId??proof?.profileId,
          starred:meta?.starred??false,note:meta?.note,preview:photo,
          previewUrl:photo?'/api/plugins/'+ctx.pluginId+'/artifacts/'+id+'/preview':undefined});
      }catch{signal?.throwIfAborted();}
    }
  }
  function get(id:string){
    const item=known.get(id);
    if(!item||!roots().includes(item.root)||ensureOwned(item.root,item.localPath)!==item.fingerprint)
      throw new Error('成品已变化或离开受管目录，请刷新');
    return item;
  }
  let ongoing:Promise<void>|undefined,scannedRoot='';
  function scan(cached:boolean):Promise<void>{
    const configured=roots();
    const marker=JSON.stringify(configured);
    if(cached&&marker===scannedRoot&&Date.now()-scannedAt<4_000)return Promise.resolve();
    if(ongoing)return ongoing.then(()=>marker!==scannedRoot||!scannedAt?scan(cached):undefined);
    const epoch=scanEpoch;
    ongoing=(async()=>{
      const items=new Map<string,RecordInfo>();
      for(const root of configured)await inspect(root,root,0,items);
      if(epoch!==scanEpoch||JSON.stringify(roots())!==marker)return;
      known.clear();for(const [id,item]of items)known.set(id,item);
      for(const file of hashes.keys())if(!fs.existsSync(file))hashes.delete(file);
      scannedRoot=marker;scannedAt=Date.now();
    })().finally(()=>{ongoing=undefined;});
    return ongoing;
  }
  async function list(filter:ArtifactFilter={},signal?:AbortSignal,cached=false){
    signal?.throwIfAborted();
    await scan(cached);
    signal?.throwIfAborted();
    return [...known.values()].filter(e=>(!filter.kind||filter.kind===e.kind)&&
      (filter.starred===undefined||filter.starred===e.starred)&&
      (!filter.query||[e.filename,e.modelPackId,e.note].join(' ').toLowerCase().includes(filter.query.toLowerCase())))
      .sort((a,b)=>b.createdAt-a.createdAt).map(({root,fingerprint,receipt,preview,...e})=>e);
  }
  function readReceipt(id:string){
    const item=get(id);
    if(!item.receipt)return null;
    const {raw,filtered:report,stamp}=readManifest(item.receipt,item.root);
    const {resumeStatePath:_,...filtered}=report;
    const rel=relativeArtifact(item.receipt,item.localPath);
    if(raw.runId!==item.runId||!raw.artifacts.some(a=>a.file===rel&&a.bytes===item.bytes&&a.sha256.toLowerCase()===item.sha256))
      throw new Error('清单与所选产物不一致');
    return {raw,filtered,item,stamp};
  }
  function read(id:string){return readReceipt(id)?.filtered??null;}
  async function readVerified(id:string,signal?:AbortSignal):Promise<Record<string,unknown>|null>{
    signal?.throwIfAborted();
    if(!/^[a-f0-9]{64}$/.test(id))throw new Error('产物 ID 无效');
    if(!known.has(id))await scan(true);
    signal?.throwIfAborted();
    const attestation=readReceipt(id);
    if(!attestation)return null;
    const {raw,filtered,item,stamp}=attestation;
    const receipt=item.receipt;
    function unchanged(){
      if(get(id)!==item||!receipt||ensureOwned(item.root,receipt)!==stamp)throw new Error('成品清单已变化');
    }
    if(receipt&&raw.schemaVersion===3){
      const output=path.dirname(receipt);
      const {groups,state}=await verifiedArtifactState(output,raw.artifacts,item,file=>ensureOwned(item.root,file),signal);
      const normalized=z.array(member).parse(filtered.artifacts).map(entry=>({...entry,sha256:entry.sha256.toLowerCase()}));
      unchanged();
      if(groups.size){
        const artifacts=normalized.filter(entry=>{
          const portable=entry.file.replaceAll('\\','/'),name=path.posix.basename(portable).toLowerCase();
          const isState=name===stateManifestName||['state.json','training.safetensors'].includes(name)&&
            groups.has(path.posix.dirname(portable).toLowerCase());
          return !isState||state?.files.has(entry.file);
        });
        const result={...filtered,artifacts,...(state?{resumeStatePath:state.folder}:{})};
        try{assertManifestNoSecrets(JSON.stringify(result),manifestSecrets());return result;}
        catch{return {...filtered,artifacts:artifacts.filter(entry=>!state?.files.has(entry.file))};}
      }
      const result=await readLegacyState(raw,{...filtered,artifacts:normalized},item,signal);
      unchanged();
      return result;
    }
    const result=await readLegacyState(raw,filtered,item,signal);
    unchanged();
    return result;
  }
  async function readLegacyState(raw:Receipt['raw'],filtered:Record<string,unknown>,item:RecordInfo,signal?:AbortSignal){
    const candidate=typeof raw.resumeStatePath==='string'?raw.resumeStatePath:undefined;
    if(!candidate||!item.receipt)return filtered;
    const base=path.dirname(item.receipt);
    const state=path.resolve(base,candidate),inside=path.relative(base,state);
    if(!inside||inside.startsWith('..'+path.sep)||inside==='..'||path.isAbsolute(inside))return filtered;
    const members=raw.artifacts.filter(a=>a.file.startsWith(inside.split(path.sep).join('/')+'/'));
    const names=new Set(members.map(a=>path.posix.basename(a.file)));
    if(!['optimizer.pt','scheduler.pt'].every(name=>names.has(name))||members.length>64)return filtered;
    try{
      if(fs.realpathSync.native(state)!==state)return filtered;
      for(const member of members){
        const file=path.resolve(base,member.file);
        if(!file.startsWith(state+path.sep))return filtered;
        ensureOwned(item.root,file);
        const actual=await hashFile(file,signal);
        if(actual.bytes!==member.bytes||actual.sha256!==member.sha256.toLowerCase())return filtered;
      }
      return {...filtered,resumeStatePath:state};
    }catch{signal?.throwIfAborted();return filtered; }
  }
  function annotate(id:string,patch:{starred?:boolean;note?:string}){
    const item=get(id);
    const next={starred:patch.starred??item.starred,note:redactManifestText(patch.note??item.note??'').slice(0,360)};
    saveAtomic(metaFile,{...notes,[id]:next});notes[id]=next;
    Object.assign(item,next);
    ctx.events.emit({type:'storage.artifact.changed'});
    return next;
  }
  async function remove(id:string){
    const item=get(id);
    const check=()=>Promise.all((['artifact','checkpoint'] as const)
      .map(k=>assertUnused(ctx,k,id,item.localPath,item.sha256)));
    await check();
    const h=await hashFile(item.localPath);
    if(h.sha256!==item.sha256||h.bytes!==item.bytes)throw new Error('文件校验未通过');
    await check();
    if(inUse.has(id)||get(id)!==item)throw new Error('成品正在使用或发生了变化');
    fs.unlinkSync(item.localPath);
    known.delete(id);hashes.delete(item.localPath);
    delete notes[id];saveAtomic(metaFile,notes);
    ctx.events.emit({type:'storage.artifact.changed'});
    return true;
  }
  function preview(id:string){
    const t=get(id);
    if(!t.preview||!media.test(t.preview))throw new Error('暂无预览');
    ensureOwned(t.root,t.preview);
    return t.preview;
  }
  async function push(id:string,instanceId:string,onConflict:'skip'|'rename'){
    const item=get(id),comfy=ctx.registry.getComfyWorkload?.();
    if(!comfy||item.kind!=='weight'||inUse.has(id)||!(await comfy.listActiveInstances()).some(i=>i.instanceId===instanceId))
      throw new Error('请选择可用的 ComfyUI 实例和成品权重');
    get(id);if(inUse.has(id))throw new Error('成品正在传输');
    inUse.set(id,item.localPath);
    try{
      const config=item.receipt?readManifest(item.receipt,item.root).raw.config:undefined;
      const kind=await installKind(item.localPath,path.relative(item.root,item.localPath),config);
      return await comfy.hotInstallAsset(instanceId,{kind,localPath:item.localPath,expectedSha256:item.sha256,onConflict});
    }
    finally{inUse.delete(id);}
  }
  ctx.registry.registerResourceRefProvider?.(():ResourceReference[]=>[...inUse].flatMap(([id,f])=>
    [id,f].map(resourceId=>({resourceType:'artifact',resourceId,refLabel:'推送至 ComfyUI'}))));
  return {list,read,readVerified,annotate,remove,get,preview,push};
}
export type Catalog=ReturnType<typeof artifactCatalog>;
