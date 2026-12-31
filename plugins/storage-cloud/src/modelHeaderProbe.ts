import path from 'node:path';
import type { CatalogFile,CatalogFiles,HeaderReport } from './catalogTypes.js';
import { catalogTransport,CatalogError } from './catalogTransport.js';
import { cleanFile,object } from './catalogFormat.js';
import { resolveModelAssetSource } from './sources.js';
import { strongETag } from './sourceProbe.js';

type Transport=ReturnType<typeof catalogTransport>;
const maxHeader=64*1024**2;
const architecture=(names:string[]):HeaderReport['architecture']=>
  names.some(key=>/(?:^|[._])(?:lora|lokr|loha|adapter)[._]/i.test(key))?'adapter':'weights';

function pair(data:unknown):data is [number,number]{
  return Array.isArray(data)&&data.length===2&&data.every(v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0);
}

const widths:Readonly<Record<string,number>>=Object.freeze({
  BOOL:8,U8:8,I8:8,F8_E4M3:8,F8_E5M2:8,F8_E8M0:8,
  I16:16,U16:16,F16:16,BF16:16,I32:32,U32:32,F32:32,I64:64,U64:64,F64:64,
});
export interface TensorLayout {name:string; dtype:string; shape:number[];}

function checkTensorSize(dtype:string,shape:number[],bytes:number){
  const bits=Object.hasOwn(widths,dtype)?widths[dtype]:undefined;
  if(!bits||shape.length>64)throw new CatalogError(422,'safetensors 张量精度或维度暂不受支持');
  const expected=BigInt(bytes)*8n;
  let actual=BigInt(bits);
  if(shape.includes(0))actual=0n;
  else for(const dimension of shape){
    actual*=BigInt(dimension);
    if(actual>expected)break;
  }
  if(actual!==expected)throw new CatalogError(422,'safetensors 张量维度与数据字节数不符');
}

export function parseHeader(data:Buffer,bodySize:number,verifyLayout=false):{report:HeaderReport;tensors:TensorLayout[]}{
  if(verifyLayout&&data[0]!==0x7b)throw new CatalogError(422,'safetensors 文件头起始无效');
  let payload:unknown;
  try{payload=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(data));}
  catch{throw new CatalogError(422,'safetensors 文件头不是有效 JSON');}
  const names:string[]=[],windows:[number,number][]=[],tensors:TensorLayout[]=[];
  const stats=new Map<string,{dtype:string;tensors:number;bytes:number}>();
  let layers=0;
  for(const [name,row] of Object.entries(object(payload))){
    if(name==='__metadata__'){
      if(!row||typeof row!=='object'||Array.isArray(row)||Object.values(row).some(value=>typeof value!=='string'))
        throw new CatalogError(422,'safetensors 元数据无效');
      continue;
    }
    const descriptor=object(row),dtype=descriptor.dtype,shape=descriptor.shape,window=descriptor.data_offsets;
    if(typeof dtype!=='string'||!/^[A-Z0-9_]{1,24}$/.test(dtype)||
      !Array.isArray(shape)||shape.some(v=>typeof v!=='number'||!Number.isSafeInteger(v)||v<0)||
      !pair(window)||window[1]<window[0]||window[1]>bodySize)throw new CatalogError(422,'safetensors 张量表无效');
    if(verifyLayout){
      if(!name||name.length>512||/[\x00-\x1f\x7f]/.test(name)||tensors.length>=100_000)
        throw new CatalogError(422,'safetensors 张量名称或数量超出限制');
      const dimensions:number[]=shape;
      checkTensorSize(dtype,dimensions,window[1]-window[0]);
      tensors.push({name,dtype,shape:dimensions});
    }
    names.push(name);windows.push(window);
    const bucket=stats.get(dtype)??{dtype,tensors:0,bytes:0};
    bucket.tensors++;bucket.bytes+=window[1]-window[0];stats.set(dtype,bucket);
    const layer=/(?:^|\.)(?:layers|blocks|single_blocks|double_blocks)\.(\d+)\./.exec(name);
    if(layer&&Number(layer[1])<100_000)layers=Math.max(layers,Number(layer[1])+1);
  }
  let offset=0;
  for(const [start,end] of windows.sort((a,b)=>a[0]-b[0]||a[1]-b[1])){
    if(start!==offset)throw new CatalogError(422,'safetensors 数据范围不连续或有重叠');
    offset=end;
  }
  if(!names.length||offset!==bodySize)throw new CatalogError(422,'safetensors 数据截断或为空');
  const precisionBreakdown=[...stats.values()].sort((a,b)=>b.bytes-a.bytes||b.tensors-a.tensors);
  return {report:{architecture:architecture(names),tensors:names.length,layers:layers||undefined,
    precision:precisionBreakdown[0]?.dtype,precisionBreakdown},tensors};
}

export function readHeader(data:Buffer,bodySize:number):HeaderReport{
  return parseHeader(data,bodySize,true).report;
}

function fileUrl(tree:CatalogFiles,file:CatalogFile){
  const sourceType: 'huggingface'|'modelscope'|'civitai'=tree.source==='hf'?'huggingface':tree.source;
  const asset={sourceType,repoOrUrl:file.sourceUrl??tree.repo,role:'transformer' as const,
    revision:(tree.source==='hf'?tree.commit:undefined)??tree.revision,filename:file.path,requiresAuth:file.requiresAuth,targetSubdir:''};
  const resolved=resolveModelAssetSource(asset);
  if(!resolved.downloadUrl)throw new CatalogError(422,'无法定位仓库文件');
  return new URL(resolved.downloadUrl);
}

export async function inspectFile(net:Transport,tree:CatalogFiles,filename:string,token?:string,signal?:AbortSignal,fileId?:string):Promise<HeaderReport>{
  const matches=tree.files.filter(item=>item.path===filename&&(!fileId||item.fileId===fileId));
  if(matches.length>1)throw new CatalogError(409,'同一路径存在多个文件，请选择具体文件 ID');
  const file=matches[0];
  if(!file)throw new CatalogError(404,'仓库中找不到所选文件');
  if(file.requiresAuth&&!token)throw new CatalogError(401,'该文件需要源站授权');
  const source=fileUrl(tree,file);
  if(filename.toLowerCase().endsWith('.safetensors.index.json')){
    const {data}=await net.json(source,token,signal,undefined,true);
    const map=object(object(data).weight_map),names=Object.values(map);
    if(!names.length)throw new CatalogError(422,'分片索引缺少 weight_map');
    const available=new Map(tree.files.map(f=>[f.path,f]));
    const root=path.posix.dirname(filename);
    const exact=new Set<string>();
    for(const v of names){
      const name=cleanFile(v);
      if(!name||!name.endsWith('.safetensors'))throw new CatalogError(422,'分片索引包含无效文件名');
      const full=root==='.'?name:root+'/'+name;
      const match=available.get(full);
      if(!match||match.bytes===0)throw new CatalogError(422,'仓库缺少分片 '+full);
      exact.add(full);
    }
    return {architecture:'sharded',shards:[...exact].sort(),tensors:names.length};
  }
  if(!/\.(safetensors|gguf)$/i.test(filename))throw new CatalogError(422,'该格式没有受支持的头文件检查');
  const first=await net.range(source,0,7,token,signal);
  if(first.buffer.length!==8)throw new CatalogError(422,'源站文件过短');
  if(tree.source!=='civitai'&&file.bytes!==undefined&&file.bytes!==first.total)
    throw new CatalogError(409,'源站文件长度与所选目录不一致');
  if(filename.toLowerCase().endsWith('.gguf')){
    if(first.buffer.subarray(0,4).toString('ascii')!=='GGUF')throw new CatalogError(422,'GGUF 文件头无效');
    return {architecture:'gguf'};
  }
  const length=first.buffer.readBigUInt64LE(0);
  if(length<2n||length>BigInt(maxHeader)||length>BigInt(first.total-8))
    throw new CatalogError(422,'safetensors 头长度超限或文件截断');
  const end=7+Number(length);
  const next=await net.range(source,8,end,token,signal);
  const a=strongETag(first.headers.get('etag')),b=strongETag(next.headers.get('etag'));
  if(next.total!==first.total||a!==b)throw new CatalogError(409,'两次范围请求之间文件已变化');
  for(const headers of [...first.sourceHeaders,...next.sourceHeaders]){
    const commit=headers.get('x-repo-commit'),digest=headers.get('x-linked-etag')?.replace(/^"|"$/g,'');
    if(commit&&tree.commit&&commit.toLowerCase()!==tree.commit.toLowerCase()||
       file.sha256&&digest&&/^[a-f0-9]{64}$/i.test(digest)&&digest.toLowerCase()!==file.sha256.toLowerCase())
      throw new CatalogError(409,'文件头与所选源站版本不一致');
  }
  return readHeader(next.buffer,next.total-8-Number(length));
}
