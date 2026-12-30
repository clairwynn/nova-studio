import {createHash} from 'node:crypto';
import path from 'node:path';
import {assertManifestNoSecrets} from '@stelaxis/plugin-sdk';
import {catalogTransport,CatalogError} from './catalogTransport.js';
import {object} from './catalogFormat.js';
import {resolveModelAssetSource} from './sources.js';
import {strongETag} from './sourceProbe.js';
import {parseHeader} from './modelHeaderProbe.js';
import {digestPattern,exactPath,openCatalogProof} from './catalogProofSource.js';
import type {CatalogFile} from './catalogTypes.js';
import type {CatalogFileProof} from './catalogProofTypes.js';

type Transport=ReturnType<typeof catalogTransport>;
type Opened=Awaited<ReturnType<typeof openCatalogProof>>;
const smallLimit=16*1024**2;
export const maxCatalogConfigBytes=32*1024**2;
const configNames=new Set([
  'config.json','tokenizer_config.json','tokenizer.json','special_tokens_map.json',
  'scheduler_config.json','generation_config.json','added_tokens.json','chat_template.jinja',
  'merges.txt','spiece.model','tokenizer.model','vocab.json','vocab.txt','model_index.json',
  'modular_model_index.json','preprocessor_config.json','processor_config.json','adapter_config.json',
]);
export const isIndex=(value:string)=>/\.safetensors\.index\.json$/i.test(value);
export const isWeights=(value:string)=>/\.safetensors$/i.test(value);
export const isDeployable=(value:string)=>isIndex(value)||isWeights(value)||configNames.has(path.posix.basename(value));
const sha256=(value:Buffer)=>createHash('sha256').update(value).digest('hex');

function objectJson(bytes:Buffer){
  try{
    const value:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    if(value&&typeof value==='object'&&!Array.isArray(value))return object(value);
  }catch{/* Reject invalid or non-object documents. */}
  throw new CatalogError(422,'源站配置或索引不是有效的 JSON 对象');
}

export function checkPublicPayload(value:unknown,secrets:readonly string[]){
  try{assertManifestNoSecrets(JSON.stringify(value)??'',[...secrets]);}
  catch{throw new CatalogError(422,'证据中含凭据或无法公开的字段');}
}

function checkFileIdentity(headers:Headers[],scope:Opened,file:CatalogFile){
  const expectedCommit=scope.tree.commit;
  for(const header of headers){
    const observed=header.get('x-repo-commit');
    const linked=header.get('x-linked-etag')?.replace(/^"|"$/g,'');
    if(observed&&expectedCommit&&observed.toLowerCase()!==expectedCommit)
      throw new CatalogError(409,'仓库文件响应来自其他提交');
    if(linked&&digestPattern.test(linked)&&file.sha256&&linked.toLowerCase()!==file.sha256)
      throw new CatalogError(409,'仓库文件响应与源站摘要不一致');
  }
}

function exactSize(file:CatalogFile,actual:number){
  if(actual<=0||file.bytes!==undefined&&file.bytes!==actual)
    throw new CatalogError(409,'实际文件长度与源站目录不一致');
}

function hashFromCatalog(file:CatalogFile){
  if(!file.sha256||!digestPattern.test(file.sha256))throw new CatalogError(422,'源站缺少可信的文件 SHA-256');
  return file.sha256;
}

function finished(scope:Opened,file:CatalogFile,bytes:number,digest:string):CatalogFileProof{
  if(scope.filename===file.path&&scope.asset?.sha256&&scope.asset.sha256.toLowerCase()!==digest)
    throw new CatalogError(409,'源站文件与选择时的 SHA-256 不一致');
  return {filename:file.path,bytes,sha256:digest,asset:{...scope.toAsset(file),approxBytes:bytes,sha256:digest}};
}

function download(scope:Opened,file:CatalogFile){
  const plan=resolveModelAssetSource(scope.toAsset(file),{preferMirror:false});
  if(!plan.downloadUrl)throw new CatalogError(422,'无法定位所选源站文件');
  return new URL(plan.downloadUrl);
}

export async function readSmallFile(net:Transport,scope:Opened,file:CatalogFile,signal?:AbortSignal,limit=maxCatalogConfigBytes){
  const max=Math.min(limit,isIndex(file.path)?smallLimit:maxCatalogConfigBytes);
  if(file.bytes!==undefined&&file.bytes>max)throw new CatalogError(422,'配置或索引文件超出读取上限');
  if(!scope.tree.commit&&!file.sha256)throw new CatalogError(422,'可变版本缺少源站配置摘要');
  const {buffer,sourceHeaders}=await net.bytes(download(scope,file),max,scope.token,signal);
  checkFileIdentity(sourceHeaders,scope,file);
  exactSize(file,buffer.length);
  const digest=sha256(buffer);
  if(file.sha256&&file.sha256!==digest)throw new CatalogError(409,'配置内容与源站目录摘要不一致');
  const start=buffer.subarray(0,512).toString('utf8').trimStart();
  if(/^<(?:!doctype\s+html|html|head|body|script)\b/i.test(start))
    throw new CatalogError(422,'源站返回网页而非配置文件');
  const json=/\.json$/i.test(file.path)?objectJson(buffer):undefined;
  return {proof:finished(scope,file,buffer.length,digest),json,buffer};
}

export function shardMember(scope:Opened,name:string){
  const file=scope.locate(exactPath(name));
  const digest=hashFromCatalog(file);
  if(!file.bytes)throw new CatalogError(422,'源站缺少分片的精确长度');
  return {file,proof:finished(scope,file,file.bytes,digest)};
}

function shardMap(index:CatalogFile,json:Record<string,unknown>){
  const indexDir=path.posix.dirname(index.path);
  const root=indexDir==='.'?'':indexDir+'/';
  const shards=new Map<string,Set<string>>();
  const spelling=new Map<string,string>();
  let entries=0;
  for(const [tensor,relative] of Object.entries(object(json.weight_map))){
    if(!tensor||tensor.length>512||++entries>200_000||typeof relative!=='string'||!isWeights(relative))
      throw new CatalogError(422,'分片索引的张量名称或文件名无效');
    const name=exactPath(root+exactPath(relative)),key=name.toLowerCase();
    if(spelling.has(key)&&spelling.get(key)!==name)throw new CatalogError(409,'分片路径存在大小写冲突');
    spelling.set(key,name);
    const names=shards.get(name)??new Set<string>();
    names.add(tensor);
    shards.set(name,names);
    if(shards.size>2_000)throw new CatalogError(422,'索引分片数量超出限制');
  }
  if(!shards.size)throw new CatalogError(422,'分片索引缺少 weight_map');
  return shards;
}

export async function readShardIndex(net:Transport,scope:Opened,file:CatalogFile,signal?:AbortSignal){
  const {proof,json}=await readSmallFile(net,scope,file,signal);
  if(!isIndex(file.path)||!json)throw new CatalogError(422,'请选择 safetensors 分片索引');
  const shards=shardMap(file,json);
  return {proof,json,shards,members:[...shards.keys()].sort().map(name=>shardMember(scope,name))};
}

export async function probeCatalogWeight(net:Transport,scope:Opened,file:CatalogFile,signal?:AbortSignal){
  const digest=hashFromCatalog(file);
  const measured=await net.range(download(scope,file),0,0,scope.token,signal);
  checkFileIdentity(measured.sourceHeaders,scope,file);
  exactSize(file,measured.total);
  const type=measured.headers.get('content-type')??'';
  if(/^(?:text\/plain|application\/json)(?:;|$)/i.test(type))
    throw new CatalogError(422,'源站返回错误文本而不是权重');
  return finished(scope,file,measured.total,digest);
}

export async function proveSafetensors(net:Transport,scope:Opened,file:CatalogFile,signal?:AbortSignal){
  const digest=hashFromCatalog(file);
  const url=download(scope,file);
  const prefix=await net.range(url,0,7,scope.token,signal);
  exactSize(file,prefix.total);
  if(prefix.buffer.length!==8)throw new CatalogError(422,'safetensors 文件头长度字段不完整');
  const length=prefix.buffer.readBigUInt64LE(0);
  if(length<2n||length>BigInt(smallLimit)||length>BigInt(prefix.total-8))
    throw new CatalogError(422,'safetensors 文件头截断或超过 16 MiB');
  const headerBytes=Number(length);
  const head=await net.range(url,0,7+headerBytes,scope.token,signal);
  checkFileIdentity([...prefix.sourceHeaders,...head.sourceHeaders],scope,file);
  const first=strongETag(prefix.headers.get('etag')),second=strongETag(head.headers.get('etag'));
  if(head.total!==prefix.total||!head.buffer.subarray(0,8).equals(prefix.buffer)||first&&second&&first!==second)
    throw new CatalogError(409,'文件在头部探测期间已变化');
  const raw=head.buffer.subarray(8),dataBytes=head.total-8-headerBytes;
  const {report,tensors}=parseHeader(raw,dataBytes,true);
  return {...finished(scope,file,head.total,digest),
    safetensors:{headerBytes,headerSha256:sha256(raw),dataBytes,report,tensors}};
}
