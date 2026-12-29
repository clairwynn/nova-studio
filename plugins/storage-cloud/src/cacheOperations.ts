import { localInventory } from './cacheInventory.js';
import {createHash} from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import type { ComputeProvider, ComputeSession, PluginContext, ResourceReference } from '@stelaxis/plugin-sdk';
import {z} from 'zod';
import {computeModelCacheKey,evictCacheEntry,inspectCacheVolume,validateRemoteCacheDir} from './cacheIndex.js';
import {buildCacheStatusResponse,readStorageSettings,resolveManageableCacheRoot} from './runtimeContext.js';
import {sanitizeSecretText} from './urlGuard.js';
import {inspectParts} from './sessionParts.js';
import type {Transfers} from './transfers.js';
import {sessionAnchor} from './transferQueue.js';
import type {CacheEntryItem,CacheStatusResponse,ModelLibrary} from './types.js';

export async function assertUnused(ctx:PluginContext,kind:ResourceReference['resourceType'],...ids:string[]){
  if(!ctx.registry.listResourceRefs)throw new Error('无法确认资源引用');
  const refs=(await Promise.all([...new Set(ids)].map(id=>ctx.registry.listResourceRefs!(kind,id)))).flat();
  if(refs.length)throw new Error('资源正在使用 · '+[...new Set(refs.map(x=>x.refLabel))].join('、'));
}
export const fastCache='/content/.stelaxis/model-cache';
const script=String.raw`import os,sys,json,base64,hashlib,re,shutil
from pathlib import Path
args=json.loads(base64.b64decode(sys.argv[1]))
root=Path(args['root'])/'models'
remove=args.get('key')
output=[]
def digest(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda:f.read(2**20),b''):h.update(chunk)
    return h.hexdigest()
if root.is_dir() and root.resolve()==root:
    for p in sorted(root.iterdir()):
        if not re.fullmatch('[0-9a-f]{64}',p.name) or (remove and p.name!=remove): continue
        if not p.is_dir() or p.is_symlink() or p.resolve().parent!=root: continue
        marker=p/'.complete.json'
        if not marker.is_file() or marker.is_symlink() or marker.stat().st_size>4*1024**2: continue
        try: d=json.loads(marker.read_text('utf-8'))
        except (ValueError,OSError): d={}
        meta=dict(key=p.name,name=str(d.get('name') or d.get('filename') or p.name)[:320],size=0,valid=False,
                  signature=digest(marker),updated=int(marker.stat().st_mtime*1000),count=0,source=str(d.get('repoOrUrl',''))[:1024])
        meta.update(sourceType=d.get('sourceType'),revision=d.get('revision'),filename=d.get('filename'),sha256=d.get('sha256'),mode=d.get('mode'))
        ok=d.get('version')==1 and d.get('cacheKey')==p.name
        files=d.get('files',[])
        if not isinstance(files,list): files=[]
        known={marker}
        for row in files:
            try:
                item=p/row['relPath']
                if item.resolve()!=item or not item.is_relative_to(p) or not item.is_file() or item in known:
                    raise ValueError()
                known.add(item)
                meta['count']+=1
                meta['size']+=item.stat().st_size
                if item.stat().st_size!=row['bytes'] or not re.fullmatch("[a-f0-9]{64}",row["sha256"]):ok=False
                elif remove and digest(item)!=row['sha256']:ok=False
            except (OSError,ValueError,KeyError,TypeError):ok=False
        meta['valid']=ok and bool(files) and meta['size']==d.get('bytes')
        if remove:
            if args.get('signature') and (not meta['valid'] or args['signature']!=meta['signature'] or digest(marker)!=meta['signature']):continue
            if d.get('cacheKey')!=remove or not files: raise ValueError('unrecognized cache')
            for sub in p.rglob('*'):
                if sub.is_symlink() or (not sub.is_dir() and sub not in known):raise ValueError('unexpected file')
            if args.get('onlyBad') and meta['valid']:raise ValueError('cache recovered')
            shutil.rmtree(p)
        output.append(meta)
print("STELAXIS_CACHE:"+json.dumps(output,separators=(",",":")))
`;
const schema=z.array(z.object({key:z.string().regex(/^[a-f0-9]{64}$/),name:z.string(),source:z.string(),signature:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  sourceType:z.enum(['huggingface','modelscope','civitai','direct_url']).catch('direct_url'),
  revision:z.string().max(128).catch(''),filename:z.string().max(512).catch(''),
  sha256:z.string().regex(/^[a-f0-9]{64}$/).nullish().catch(undefined),mode:z.enum(['file','repo']).catch('file'),
  size:z.number().nonnegative(),updated:z.number(),count:z.number().int().nonnegative(),valid:z.boolean()})).max(4096);
type Binding={session:ComputeSession;provider:ComputeProvider;root:string;key:string};
export function cacheOperations(ctx:PluginContext,library:ModelLibrary,transfers?:Pick<Transfers,'list'|'clean'>){
  const bindings=new Map<string,Binding>();
  const local=localInventory();
  let latest:{root:string;until:number;entries:CacheEntryItem[]}|undefined;
  const invalidate=()=>{latest=undefined;local.invalidate();};
  ctx.events.on?.('storage.cache.changed',invalidate);
  ctx.events.on?.('compute.changed',invalidate);
  ctx.events.on?.('settings.changed',invalidate);
  async function inventory():Promise<CacheEntryItem[]>{
    const config=readStorageSettings(ctx);
    if(config.localCacheVolumeDir)return (await local.read(config.localCacheVolumeDir)).entries;
    const root=config.cacheMode==='remote_drive'?config.remoteCacheDir:fastCache;
    return latest?.root===root&&latest.until>Date.now()?latest.entries:[];
  }
  async function remote(provider:ComputeProvider,session:ComputeSession,root:string,signal?:AbortSignal,key?:string,onlyBad=false,signature?:string){
    const data=Buffer.from(JSON.stringify({root,key,onlyBad,signature})).toString('base64');
    const result=await provider.exec(session,"python3 -I -B - "+data+" <<'STELAXIS_CACHE_SCAN'\n"+script+"\nSTELAXIS_CACHE_SCAN",
      {signal,timeoutMs:30*60_000});
    const line=result.stdout.split(/\r?\n/).findLast(v=>v.startsWith('STELAXIS_CACHE:'));
    if(!result.ok||result.exitCode!==0||!line)throw new Error('缓存清单读取或校验失败');
    return schema.parse(JSON.parse(line.slice('STELAXIS_CACHE:'.length)));
  }
  async function cachedStatus(includeInvalid=false){
    const config=readStorageSettings(ctx);
    return buildCacheStatusResponse(ctx,config.localCacheVolumeDir?await local.read(config.localCacheVolumeDir):undefined,includeInvalid);
  }
  async function status(signal?:AbortSignal):Promise<CacheStatusResponse>{
    const config=readStorageSettings(ctx);
    if(config.localCacheVolumeDir)return cachedStatus(true);
    const fallback=buildCacheStatusResponse(ctx);
    const root=config.cacheMode==='remote_drive'?validateRemoteCacheDir(config.remoteCacheDir):fastCache;
    const entries:CacheEntryItem[]=[],next=new Map<string,Binding>();
    const errors:string[]=[];
    let available=false;
    for(const provider of ctx.registry.listComputeProviders()){
      try{
        const {sessions}=await provider.getOverview();
        for(const session of sessions){
          if(session.status!=='running'||config.cacheMode==='remote_drive'&&!session.driveMounted)continue;
          const data=await remote(provider,session,root,signal);
          available=true;
          for(const e of data){
            const key=createHash('sha256').update(sessionAnchor(session).identity+':'+root+':'+e.key).digest('hex');
            next.set(key,{provider,session,root,key:e.key});
            entries.push({key,sourceKey:e.key,name:sanitizeSecretText(e.name),repoOrUrl:sanitizeSecretText(e.source),
              location:session.name+' · '+root+'/models/'+e.key,updatedAt:e.updated,sizeBytes:e.size,totalBytes:e.size,
              revision:e.revision,filename:e.filename,mode:e.mode,fileCount:e.count,valid:e.valid,sourceType:e.sourceType,
              sha256:e.sha256??undefined});
          }
        }
      }catch{signal?.throwIfAborted();errors.push(provider.displayName);}
    }
    if(errors.length)throw new Error('部分缓存无法核实 · '+errors.join('、'));
    bindings.clear();for(const [id,b] of next)bindings.set(id,b);
    latest={root,entries,until:Date.now()+60000};
    return {...fallback,cacheDir:root,mounted:available,enabled:true,entries,entryCount:entries.length,
      invalidCount:entries.filter(e=>!e.valid).length,totalBytes:entries.reduce((n,e)=>n+e.sizeBytes,0)};
  }
  async function evict(id:string,onlyBad=false,signal?:AbortSignal){
    const config=readStorageSettings(ctx),b=bindings.get(id),key=b?.key??id;
    const ids=library.list().filter(a=>computeModelCacheKey(a)===key).map(a=>a.id);
    const guard=()=>assertUnused(ctx,'model_source',key,...ids);
    await guard();
    if(b){
      if(config.cacheMode==='local'||b.root!==(config.cacheMode==='remote_drive'?config.remoteCacheDir:fastCache))return false;
      const session=(await b.provider.getOverview()).sessions.find(s=>s.status==='running'&&sessionAnchor(s).identity===sessionAnchor(b.session).identity);
      if(!session)return false;
      await guard();signal?.throwIfAborted();
      if((await remote(b.provider,session,b.root,signal,b.key,onlyBad)).length!==1)return false;
      bindings.delete(id);
    }else{
      const {shouldInspect,cacheDir}=resolveManageableCacheRoot(config);
      if(!shouldInspect||!config.localCacheVolumeDir||!fs.existsSync(cacheDir)||fs.realpathSync.native(cacheDir)!==path.resolve(cacheDir))return false;
      if(onlyBad&&!inspectCacheVolume(cacheDir,{includeInvalid:true}).entries.some(e=>e.key===id&&!e.valid))return false;
      await guard();signal?.throwIfAborted();
      if(!evictCacheEntry(cacheDir,key))return false;
    }
    invalidate();
    ctx.events.emit({type:'storage.cache.changed'});
    return true;
  }
  const pending = new Map<string,{anchor:string;key:string;signature:string}>();
  async function active(session:ComputeSession, signal?:AbortSignal) {
    const provider=ctx.registry.getComputeProvider(session.providerId);
    if(!provider)throw new Error('算力插件不可用');
    const view=await provider.getOverview({bypassCache:true});
    signal?.throwIfAborted();
    const anchor=sessionAnchor(session).identity;
    if (!view.connected || !view.sessionsFresh || view.activeAccountId!==session.accountId ||
        !view.sessions.some(s=>s.status==='running'&&sessionAnchor(s).identity===anchor))throw new Error('会话已变化');
    return {provider,anchor};
  }
  async function free(key:string) {
    const ids=library.list().filter(a=>computeModelCacheKey(a)===key).map(a=>a.id);
    try{await assertUnused(ctx,'model_source',key,...ids);return true;}catch{return false;}
  }
  async function forSession(session:ComputeSession,signal?:AbortSignal){
    const {provider,anchor}=await active(session,signal);
    const out=await inspectParts(ctx,provider,session,transfers?.list()??[],signal);
    const items=await remote(provider,session,fastCache,signal);
    for(const [k,b] of pending)if(b.anchor===anchor)pending.delete(k);
    for(const entry of items){
      if(!entry.signature||!entry.valid||!await free(entry.key))continue;
      const key=createHash('sha256').update([anchor,entry.key,entry.signature].join(':')).digest('hex');
      pending.set(key,{anchor,key:entry.key,signature:entry.signature});
      out.push({key,repoOrUrl:sanitizeSecretText(entry.source),sizeBytes:entry.size,updatedAt:entry.updated,
        location:'模型缓存 · '+sanitizeSecretText(entry.name)});
    }
    return out;
  }
  async function evictForSession(session:ComputeSession,key:string,signal?:AbortSignal){
    if(!transfers)return false;
    return transfers.clean(async()=>{
      const {provider,anchor}=await active(session,signal);
      const b=pending.get(key);
      let gone=false;
      if(b){
        if(b.anchor!==anchor||!await free(b.key))return false;
        signal?.throwIfAborted();
        const deleted=await remote(provider,session,fastCache,signal,b.key,false,b.signature);
        gone=deleted.length===1&&deleted[0]?.signature===b.signature;
        if(gone)pending.delete(key);
      }else gone=(await inspectParts(ctx,provider,session,transfers.list(),signal,key)).length===1;
      if(gone)ctx.events.emit({type:'storage.cache.changed'});
      return gone;
    });
  }
  return {status,evict,forSession,evictForSession,inventory,cachedStatus};
}
export type CacheOps=ReturnType<typeof cacheOperations>;
