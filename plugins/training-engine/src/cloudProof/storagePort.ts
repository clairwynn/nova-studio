import {createHash} from 'node:crypto';
import {posix} from 'node:path';
import {z} from 'zod';
import {ModelAssetSourceSchema,type ModelAssetSource,type PluginContext,type SourceAccessCheckOptions,type StorageCloudProvider} from '@stelaxis/plugin-sdk';
import {catalogFile,catalogTree,headerReport,type CloudProofPorts,type Selection} from './ports.js';
import {baseName,bytes,filePath,rejected,sha,type CatalogQuery,type Host} from './schema.js';

type RawStorage=NonNullable<ReturnType<CloudProofPorts['getStorage']>>;
type ReadKind={kind:'access'|'header'}|{kind:'small';limit:number};
type NativeCatalog={
  listCatalogFiles(query:CatalogQuery,options:{signal:AbortSignal}):Promise<unknown>;
  readCatalogFile(request:ReadKind & {selection:Selection;expectedSnapshotSha256:string},options:{signal:AbortSignal}):Promise<unknown>;
  resolveCivitaiModelForVersion(version:string,requiresAuth:boolean,options:{signal:AbortSignal}):Promise<unknown>;
};
type Provider=StorageCloudProvider & NativeCatalog;

const storable='stelaxis.storage-cloud';
const maxConfig=32*1024**2,maxIndex=16*1024**2;
const id=z.string().regex(/^[1-9][0-9]{0,11}$/);
const snapshot=catalogTree.extend({snapshotSha256:sha});
const listedFile=catalogFile.extend({path:z.string().min(1).max(512),bytes:z.number().nonnegative().int().safe().optional(),fileId:id.optional()});
const receipt=z.object({
  commit:catalogTree.shape.commit,
  file:z.object({filename:z.string(),bytes,sha256:sha,asset:ModelAssetSourceSchema,
    safetensors:z.object({headerBytes:bytes,headerSha256:sha,dataBytes:bytes,report:headerReport,
      tensors:z.array(z.object({name:z.string().min(1).max(512)})).min(1).max(100_000)}).optional()}),
  raw:z.instanceof(Uint8Array).optional(),
});
const indexShape=z.object({weight_map:z.record(z.string().min(1).max(512),
  baseName.refine(name=>name.endsWith('.safetensors')))});
const cvLink=(rev:string,fileId:string)=>'https://civitai.com/api/download/models/'+rev+'?fileId='+fileId;
const fileKey=(path:string,fileId?:string)=>JSON.stringify([path,fileId]);
const siteKey=(source:Host,repo:string,revision:string)=>JSON.stringify([source,repo.toLowerCase(),revision]);
function providerError():never{
  return rejected('MODEL_CLOUD_STORAGE_UNAVAILABLE','存储云插件当前缺少云端核验能力',503);
}
function changed():never{
  return rejected('MODEL_CLOUD_CHANGED','源站文件与已确认的目录快照不一致',409);
}

type Site=z.infer<typeof snapshot> & {
  pinned:string;
  byPath:Map<string,z.infer<typeof listedFile>[]>;
  shards:Map<string,Set<string>>;
  observed:Map<string,{bytes:number;sha256:string}>;
};
type Review={provider:Provider;sites:Map<string,Site>;civitai:Map<string,Site>};
type AssetLocation=Pick<ModelAssetSource,'sourceType'|'repoOrUrl'|'revision'|'filename'>;
type Located={site:Site;row:z.infer<typeof listedFile>;selection:Selection};

function isCatalogProvider(provider:StorageCloudProvider|null):provider is Provider{
  if(!provider||provider.id!==storable)return false;
  const candidate=provider as StorageCloudProvider & Partial<NativeCatalog>;
  return typeof candidate.listCatalogFiles==='function'&&typeof candidate.readCatalogFile==='function'&&
    typeof candidate.resolveCivitaiModelForVersion==='function';
}

function buildSite(query:CatalogQuery,value:unknown):Site{
  const received=snapshot.parse(value);
  const commit=received.commit?.toLowerCase();
  if(received.source!==query.source||received.repo.toLowerCase()!==query.repo.toLowerCase()||
    received.revision!==query.revision||received.requiresAuth&&!query.requiresAuth||
    (query.source==='hf'&&(!commit||!/^[a-f0-9]{40}$/.test(commit)||
      /^[a-f0-9]{40}$/i.test(query.revision)&&query.revision.toLowerCase()!==commit)))changed();
  const byPath:Site['byPath']=new Map();
  const files=received.files.flatMap(raw=>{
    const row=listedFile.parse(raw);
    if(row.path.endsWith('.index.json')&&!row.path.endsWith('.safetensors.index.json'))return [];
    if(received.source==='civitai'?(row.fileId?row.sourceUrl!==cvLink(received.revision,row.fileId):row.sourceUrl!==undefined):
      row.fileId!==undefined||row.sourceUrl!==undefined)changed();
    if(row.requiresAuth&&!query.requiresAuth)changed();
    const alternatives=byPath.get(row.path)??[];
    if(alternatives.some(other=>other.fileId===row.fileId))changed();
    alternatives.push(row);
    byPath.set(row.path,alternatives);
    return [row];
  });
  return {...received,commit,files,pinned:received.source==='hf'?commit!:received.revision,byPath,shards:new Map(),observed:new Map()};
}

function locate(site:Site,filename:string,fileId?:string):Located{
  filePath.parse(filename);
  const matches=(site.byPath.get(filename)??[]).filter(row=>fileId===undefined||row.fileId===fileId);
  if(matches.length!==1||site.source==='civitai'&&(!matches[0]?.fileId||!matches[0]?.sourceUrl))changed();
  const row=matches[0]!;
  return {site,row,selection:{source:site.source,repo:site.repo,revision:site.pinned,filename,
    fileId:row.fileId,requiresAuth:site.requiresAuth||row.requiresAuth}};
}

function locateAsset(review:Review,asset:AssetLocation){
  const {sourceType,revision,repoOrUrl,filename}=asset;
  if(!filename)changed();
  if(sourceType==='huggingface'||sourceType==='modelscope'){
    const site=review.sites.get(siteKey(sourceType==='huggingface'?'hf':'modelscope',repoOrUrl,revision));
    if(!site)changed();
    return locate(site,filename);
  }
  if(sourceType==='civitai'){
    const exact=/^https:\/\/civitai\.com\/api\/download\/models\/([1-9]\d{0,11})\?fileId=([1-9]\d{0,11})$/.exec(repoOrUrl);
    const site=review.civitai.get(revision);
    if(!exact||exact[1]!==revision||!site)changed();
    return locate(site,filename,exact[2]);
  }
  return changed();
}

function observeShards(scope:Located,data:Uint8Array){
  const {site,selection}=scope;
  const text=new TextDecoder('utf-8',{fatal:true}).decode(data);
  const entries=Object.entries(indexShape.parse(JSON.parse(text)).weight_map);
  if(!entries.length||entries.length>200_000)changed();
  const folder=posix.dirname(selection.filename);
  const names=new Map<string,Set<string>>();
  for(const [tensor,path] of entries){
    const full=folder==='.'?path:folder+'/'+path;
    const {row}=locate(site,full);
    if(!row.sha256)changed();
    const key=fileKey(full,row.fileId);
    const keys=names.get(key)??new Set<string>();
    keys.add(tensor);
    names.set(key,keys);
    if(names.size>2_000)changed();
  }
  for(const [key,keys] of names){
    const previous=site.shards.get(key);
    if(previous&&(previous.size!==keys.size||[...keys].some(name=>!previous.has(name))))changed();
    site.shards.set(key,keys);
  }
}

function requireReceipt(scope:Located,kind:ReadKind,value:unknown){
  const {site,row,selection}=scope;
  const result=receipt.parse(value);
  const file=result.file,asset=file.asset,header=file.safetensors;
  const nativeSource=site.source==='hf'?'huggingface':site.source;
  const location=site.source==='civitai'?row.sourceUrl:site.repo;
  const key=fileKey(row.path,row.fileId),previous=site.observed.get(key);
  if(result.commit?.toLowerCase()!==site.commit||file.filename!==row.path||asset.filename!==row.path||
    asset.sourceType!==nativeSource||asset.repoOrUrl!==location||asset.revision!==site.pinned||
    asset.requiresAuth!==selection.requiresAuth||asset.sha256!==file.sha256||asset.approxBytes!==file.bytes||
    row.sha256&&row.sha256!==file.sha256||row.bytes!==undefined&&row.bytes!==file.bytes||
    previous&&(previous.bytes!==file.bytes||previous.sha256!==file.sha256))changed();
  if(kind.kind==='header'){
    if(!header||header.headerBytes+header.dataBytes+8!==file.bytes||header.report.tensors!==header.tensors.length)changed();
    const actual=new Set(header.tensors.map(tensor=>tensor.name)),expected=site.shards.get(key);
    if(actual.size!==header.tensors.length||expected&&(expected.size!==actual.size||[...actual].some(name=>!expected.has(name))))changed();
  }else if(header)changed();
  if(kind.kind==='small'){
    const raw=result.raw;
    if(!raw||raw.byteLength!==file.bytes||raw.byteLength>kind.limit||
       createHash('sha256').update(raw).digest('hex')!==file.sha256)changed();
    if(row.path.endsWith('.index.json'))observeShards(scope,raw);
  }else if(result.raw)changed();
  site.observed.set(key,{bytes:file.bytes,sha256:file.sha256});
  return result;
}

export function createCloudReviewPorts(ctx:PluginContext):CloudProofPorts{
  const scopes=new WeakMap<AbortSignal,Review>();
  const storage=new WeakMap<Provider,RawStorage>();
  const provider=()=>{
    const current=ctx.registry.getStorageProvider(storable);
    return isCatalogProvider(current)?current:undefined;
  };
  function assertCurrent(bound:Provider,signal?:AbortSignal){
    signal?.throwIfAborted();
    if(provider()!==bound)providerError();
  }
  function review(signal:AbortSignal){
    const bound=provider()??providerError();
    signal.throwIfAborted();
    const previous=scopes.get(signal);
    if(previous){
      if(previous.provider!==bound)providerError();
      return previous;
    }
    const result:Review={provider:bound,sites:new Map(),civitai:new Map()};
    scopes.set(signal,result);
    return result;
  }
  async function read(state:Review,scope:Located,kind:ReadKind,signal:AbortSignal){
    assertCurrent(state.provider,signal);
    const result=await state.provider.readCatalogFile({...kind,selection:scope.selection,
      expectedSnapshotSha256:scope.site.snapshotSha256},{signal});
    assertCurrent(state.provider,signal);
    return requireReceipt(scope,kind,result);
  }
  function getStorage(){
    const bound=provider();
    if(!bound)return undefined;
    const existing=storage.get(bound);
    if(existing)return existing;
    const view:RawStorage={
      resolveStorageFavorite:bound.resolveStorageFavorite?async id=>{
        assertCurrent(bound);
        const favorite=await bound.resolveStorageFavorite!(id);
        assertCurrent(bound);
        return favorite;
      }:undefined,
      checkSourceAccess:async (options:SourceAccessCheckOptions)=>{
        const {sourceType,repoOrUrl,revision,filename,signal}=options;
        try{
          if(!signal||!revision)changed();
          assertCurrent(bound,signal);
          const state=review(signal);
          const location=locateAsset(state,{sourceType,repoOrUrl,revision,filename});
          const proof=await read(state,location,{kind:'access'},signal);
          const answer={ok:true,detail:'已核验源站文件字节数',
            metadata:{linkedSize:proof.file.bytes,repoCommit:proof.commit}};
          return answer;
        }catch(error){
          signal?.throwIfAborted();
          const status=error&&typeof error==='object'&&'status' in error?error.status:undefined;
          return {ok:false,statusCode:status===401||status===403?status:409,detail:'无法复核所选源站文件'};
        }
      },
    };
    storage.set(bound,view);
    return view;
  }

  return {getStorage,catalog:{
    async list(query,signal){
      const state=review(signal);
      const value=await state.provider.listCatalogFiles(query,{signal});
      assertCurrent(state.provider,signal);
      const site=buildSite(query,value);
      for(const version of new Set([site.revision,site.pinned])){
        const key=siteKey(site.source,site.repo,version),prior=state.sites.get(key);
        if(prior&&prior.snapshotSha256!==site.snapshotSha256)changed();
        state.sites.set(key,prior??site);
      }
      if(site.source==='civitai'){
        const prior=state.civitai.get(site.pinned);
        if(prior&&(prior.repo!==site.repo||prior.snapshotSha256!==site.snapshotSha256))changed();
        state.civitai.set(site.pinned,prior??site);
      }
      return {source:site.source,repo:site.repo,revision:site.revision,commit:site.commit,
        requiresAuth:site.requiresAuth,files:site.files};
    },
    async inspect(selection,signal){
      const state=review(signal);
      const site=state.sites.get(siteKey(selection.source,selection.repo,selection.revision));
      if(!site)changed();
      const result=await read(state,locate(site,selection.filename,selection.fileId),{kind:'header'},signal);
      return result.file.safetensors!.report;
    },
    async readSmall(asset,limit,signal){
      const state=review(signal),scope=locateAsset(state,asset);
      const cap=scope.row.path.endsWith('.index.json')?maxIndex:maxConfig;
      const maximum=z.number().int().min(1).max(cap).parse(limit);
      const result=await read(state,scope,{kind:'small',limit:maximum},signal);
      return result.raw!;
    },
    async civitaiModelForVersion(version,requiresAuth,signal){
      const state=review(signal);
      const value=await state.provider.resolveCivitaiModelForVersion(id.parse(version),requiresAuth,{signal});
      assertCurrent(state.provider,signal);
      return id.parse(value);
    },
  }};
}
