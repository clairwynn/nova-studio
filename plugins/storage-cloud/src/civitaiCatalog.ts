import type { CatalogFiles,CatalogModel,CatalogQuery,CatalogSearch } from './catalogTypes.js';
import { catalogTransport,CatalogError,origins } from './catalogTransport.js';
import { array,buildTree,cleanFile,decorateFile,guessKind,object,sha,size,text } from './catalogFormat.js';
import { validateHttpUrl } from './urlGuard.js';

type Transport=ReturnType<typeof catalogTransport>;
const id=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0?String(value):
  typeof value==='string'&&/^\d{1,12}$/.test(value)?value:'';
const api=origins.civitai+'/api/v1';

export async function searchCivitai(net:Transport,query:CatalogSearch,token?:string,signal?:AbortSignal){
  const url=new URL(api+'/models');
  url.searchParams.set('query',query.q);
  url.searchParams.set('limit',String(query.limit));
  url.searchParams.set('nsfw','false');
  const filters={base:'Checkpoint',lora:'LORA',vae:'VAE'};
  if(query.kind&&query.kind!=='te')url.searchParams.append('types',filters[query.kind]);
  const {data}=await net.json(url,token,signal);
  const items=object(data).items;
  if(!Array.isArray(items))throw new CatalogError(422,'Civitai 模型清单格式无效');
  return items.flatMap((raw):CatalogModel[]=>{
    const item=object(raw),repo=id(item.id);
    if(!repo||item.nsfw===true)return [];
    return [{source:'civitai',repo,name:(text(item.name)||repo).slice(0,160),
      requiresAuth:!!item.earlyAccess||item.requiresAuth===true,
      revision:id(object(array(item.modelVersions)[0]).id)||undefined,
      kind:guessKind(text(item.type))}];
  }).slice(0,query.limit);
}

function exactFile(version:string,file:Record<string,unknown>,count:number){
  const fileId=id(file.id);
  if(fileId)return origins.civitai+'/api/download/models/'+version+'?fileId='+fileId;
  try{
    const url=validateHttpUrl(text(file.downloadUrl),'Civitai 文件地址');
    const selectors=[...url.searchParams];
    if(url.origin===origins.civitai&&!url.hash&&url.pathname==='/api/download/models/'+version&&
      (count===1||selectors.length>0)&&new Set(selectors.map(([key])=>key)).size===selectors.length&&
      selectors.every(([key,value])=>key==='fileId'?/^[1-9][0-9]{0,11}$/.test(value):
        ['type','format','size','fp'].includes(key)&&/^[\w -]{1,40}$/.test(value)))return url.href;
  }catch{/* A display row may lack an exact file link. */}
}

export async function listCivitai(net:Transport,query:CatalogQuery,token?:string,signal?:AbortSignal):Promise<CatalogFiles>{
  const repo=id(query.repo);
  if(!repo)throw new CatalogError(400,'请输入 Civitai 模型编号');
  const {data}=await net.json(new URL(api+'/models/'+repo),token,signal);
  const model=object(data);
  const versions=array(model.modelVersions).map(object).filter(v=>id(v.id));
  const selected=query.revision?versions.find(v=>id(v.id)===query.revision):versions[0];
  if(!selected)throw new CatalogError(404,'未找到该模型版本');
  const revision=id(selected.id);
  const {data:full}=await net.json(new URL(api+'/model-versions/'+revision),token,signal);
  const detail=object(full);
  if(id(detail.id)!==revision||(query.strict||id(detail.modelId))&&id(detail.modelId)!==repo)
    throw new CatalogError(422,'模型版本与所选仓库不匹配');
  const requiresAuth=Boolean(detail.earlyAccess||selected.earlyAccess||detail.requiresAuth||model.requiresAuth||
    (typeof detail.availability==='string'&&detail.availability.toLowerCase()!=='public'));
  const entries=array(detail.files).map(object);
  const seen=new Set<string>();
  const files=entries.flatMap(entry=>{
    const path=cleanFile(entry.name);
    const sourceUrl=exactFile(revision,entry,entries.length);
    if(!path||!sourceUrl)return [];
    if(seen.has(sourceUrl)){
      if(query.strict)throw new CatalogError(409,'Civitai 版本含重复的文件标识');
      return [];
    }
    seen.add(sourceUrl);
    const kb=typeof entry.sizeKB==='number'&&Number.isFinite(entry.sizeKB)&&entry.sizeKB>=0?
      Math.round(entry.sizeKB*1024):undefined;
    const precision=text(object(entry.metadata).fp).toUpperCase();
    return [decorateFile({path,sourceUrl,fileId:id(entry.id)||undefined,bytes:size(entry.sizeBytes)??(query.strict?undefined:size(kb)),
      sha256:sha(object(entry.hashes).SHA256),
      precision:/^FP(?:16|32|8)$|^BF16$/.test(precision)?precision:undefined,requiresAuth})];
  });
  return {source:'civitai',repo,revision,requiresAuth,branches:versions.slice(0,300).map(v=>({name:id(v.id)})),files,tree:buildTree(files)};
}
