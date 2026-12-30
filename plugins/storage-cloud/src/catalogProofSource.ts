import {createHash} from 'node:crypto';
import type {ModelAssetSource} from '@stelaxis/plugin-sdk';
import {listCivitai} from './civitaiCatalog.js';
import {listHub} from './hubCatalog.js';
import {catalogTransport,CatalogError,origins} from './catalogTransport.js';
import {resolveModelAssetSource} from './sources.js';
import {sanitizeSecretText,validateHttpUrl,validateRepoId,validateRevision,validateSafeRelPath} from './urlGuard.js';
import type {CatalogFile,CatalogFiles,CatalogQuery,CatalogSource} from './catalogTypes.js';
import type {CatalogListQuery,CatalogProofRequest,CatalogSelection} from './catalogProofTypes.js';

type Transport=ReturnType<typeof catalogTransport>;
export const digestPattern=/^[a-f0-9]{64}$/i;
export const commitPattern=/^[a-f0-9]{40}$/i;
const numberId=/^[1-9][0-9]{0,11}$/;
const reserved=/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function exactPath(value:string){
  if(value.length>512||!value||value!==validateSafeRelPath(value,'仓库文件')||
    value.split('/').some(segment=>segment.startsWith('.')||segment.endsWith('.')||reserved.test(segment)))
    throw new CatalogError(422,'仓库文件名无法安全落盘');
  return value;
}

export function exactCivitaiUrl(revision:string,fileId:string){
  return origins.civitai+'/api/download/models/'+revision+'?fileId='+fileId;
}

async function civitaiSelection(net:Transport,asset:ModelAssetSource,signal?:AbortSignal,token?:string):Promise<CatalogSelection>{
  const url=validateHttpUrl(asset.repoOrUrl,'Civitai 文件地址');
  const revision=/^\/api\/download\/models\/([1-9]\d{0,11})$/.exec(url.pathname)?.[1];
  const fileId=url.searchParams.get('fileId')??'';
  if(url.origin!==origins.civitai||url.hash||url.searchParams.size!==1||!revision||
    !numberId.test(fileId)||asset.revision!==revision)
    throw new CatalogError(422,'Civitai 需要指定版本和文件 ID 的官方下载链接');
  const repo=await civitaiModelId(net,revision,signal,token);
  return {source:'civitai',repo,revision,filename:asset.filename,fileId,requiresAuth:asset.requiresAuth};
}

export async function civitaiModelId(net:Transport,revision:string,signal?:AbortSignal,token?:string){
  if(!numberId.test(revision))throw new CatalogError(422,'Civitai 版本 ID 无效');
  const meta=new URL(origins.civitai+'/api/v1/model-versions/'+revision);
  const {data}=await net.json(meta,token,signal);
  if(!data||typeof data!=='object'||!('id' in data)||String(data.id)!==revision||
    !('modelId' in data)||!numberId.test(String(data.modelId)))throw new CatalogError(422,'无法确认 Civitai 模型归属');
  return String(data.modelId);
}

export async function withCatalogAuthorization<T>(source:CatalogSource,enabled:boolean,credential:(source:CatalogSource)=>string,
  load:(token?:string)=>Promise<T>){
  try{return {value:await load(),usedAuth:false};}
  catch(error){
    if(!enabled||!(error instanceof CatalogError)||![401,403,404].includes(error.status))throw error;
    return {value:await load(credential(source)),usedAuth:true};
  }
}

function catalogSnapshot(tree:CatalogFiles,revision:string,usedAuth:boolean){
  const members=tree.files.map(file=>JSON.stringify([file.path,file.fileId,file.bytes,file.sha256,file.requiresAuth])).sort();
  return createHash('sha256').update(JSON.stringify([tree.source,tree.repo,revision,tree.commit,
    tree.requiresAuth||usedAuth,members])).digest('hex');
}

export async function openCatalogListing(net:Transport,selection:CatalogListQuery,credential:(source:CatalogSource)=>string,
  signal?:AbortSignal){
  const {source,revision,requiresAuth}=selection;
  if(!Object.hasOwn(origins,source)||!revision)throw new CatalogError(400,'源站或版本无效');
  if(validateRevision(revision)!==revision)throw new CatalogError(400,'源站版本不规范');
  const repo=source==='civitai'?selection.repo:validateRepoId(selection.repo,'模型仓库');
  if(source==='civitai'&&(!numberId.test(repo)||!numberId.test(revision)))throw new CatalogError(422,'Civitai 模型或版本 ID 无效');
  const query:CatalogQuery={source,repo,revision,strict:true};
  const load=()=>withCatalogAuthorization(source,requiresAuth===true,credential,
    token=>(source==='civitai'?listCivitai:listHub)(net,query,token,signal));
  const {value:tree,usedAuth}=await load();
  const authorized=tree.requiresAuth||usedAuth;
  if(authorized&&!requiresAuth)throw new CatalogError(401,'所选仓库需要明确授权');
  const actual=source==='hf'?tree.commit:tree.revision;
  if(!actual)throw new CatalogError(409,'源站未确认所选版本');
  const pinned=actual;
  const snapshotSha256=catalogSnapshot(tree,pinned,usedAuth);
  async function confirm(){
    if(source==='hf')return;
    const {value:current,usedAuth:currentAuth}=await load();
    if(current.revision!==tree.revision||catalogSnapshot(current,pinned,currentAuth)!==snapshotSha256)
      throw new CatalogError(409,'源站目录在校验期间已变化');
  }
  return {tree,authorized,repo,pinned,snapshotSha256,confirm};
}

export async function openCatalogProof(net:Transport,request:CatalogProofRequest,credential:(source:CatalogSource)=>string,signal?:AbortSignal){
  const asset='sourceType' in request.location?request.location:undefined;
  let selected:CatalogSelection;
  if(!('sourceType' in request.location))selected=request.location;
  else if(asset?.sourceType==='civitai')selected=(await withCatalogAuthorization('civitai',asset.requiresAuth,credential,
    token=>civitaiSelection(net,asset,signal,token))).value;
  else if(asset&&(asset.sourceType==='huggingface'||asset.sourceType==='modelscope')){
    const location=resolveModelAssetSource(asset).asset;
    if(location.revision!==asset.revision)throw new CatalogError(409,'链接中的源版本与选择不一致');
    selected={source:asset.sourceType==='huggingface'?'hf':'modelscope',repo:location.repoOrUrl,
      revision:location.revision,filename:location.filename,requiresAuth:asset.requiresAuth};
  }else throw new CatalogError(422,'仅支持三个已接入的官方模型源');

  const {source,requiresAuth,filename,fileId}=selected;
  if(source==='civitai'&&(!fileId||!numberId.test(fileId)))throw new CatalogError(422,'Civitai 目录选择需要精确的文件 ID');
  if(source!=='civitai'&&fileId)throw new CatalogError(400,'该源站不使用文件 ID');
  if(filename)exactPath(filename);
  if(source==='civitai'&&request.kind==='directory')throw new CatalogError(422,'Civitai 版本只支持逐文件验证');
  const {tree,authorized,repo,pinned,snapshotSha256,confirm}=await openCatalogListing(net,selected,credential,signal);
  if(request.expectedRevision&&request.expectedRevision!==pinned||
    request.expectedCommit&&request.expectedCommit.toLowerCase()!==tree.commit)
    throw new CatalogError(409,'源站版本已发生变化');
  if(request.expectedSnapshotSha256&&request.expectedSnapshotSha256.toLowerCase()!==snapshotSha256)
    throw new CatalogError(409,'源站目录与先前验证的快照不一致');
  const token=authorized?credential(source):undefined;
  const byPath=new Map(tree.files.map(file=>[file.path,file]));
  function locate(name:string){
    const matches=source==='civitai'?tree.files.filter(item=>item.path===name&&item.fileId===fileId):[byPath.get(name)];
    if(matches.length>1)throw new CatalogError(409,'所选文件在源站上不唯一');
    const file=matches[0];
    if(!file)throw new CatalogError(404,'该版本缺少所选文件或分片');
    if(file.requiresAuth&&!requiresAuth)throw new CatalogError(401,'文件需要明确授权');
    return file;
  }
  function toAsset(file:CatalogFile):ModelAssetSource{
    if(sanitizeSecretText(file.path,[token])!==file.path||sanitizeSecretText(repo,[token])!==repo||
      sanitizeSecretText(pinned,[token])!==pinned)throw new CatalogError(422,'源站身份含无法公开的字段');
    return {sourceType:source==='hf'?'huggingface':source,role:request.role??asset?.role??'auxiliary',
      repoOrUrl:source==='civitai'?exactCivitaiUrl(pinned,fileId!):repo,revision:pinned,filename:file.path,
      targetSubdir:asset?.targetSubdir??'',requiresAuth:file.requiresAuth||authorized};
  }
  return {tree,repo,revision:pinned,snapshotSha256,token,asset,filename,locate,toAsset,confirm};
}
