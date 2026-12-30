import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import { record } from './compute.js';

function samePath(a:string,b:string){
  return process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
}
const maxHeader=16*1024*1024;
async function precision(file:string,size:number,signal:AbortSignal){
  const io=await fs.open(file,'r');
  try{
    const prefix=Buffer.alloc(8);
    if((await io.read(prefix,0,8,0)).bytesRead!==8)return [];
    const header=Number(prefix.readBigUInt64LE());
    if(!Number.isSafeInteger(header)||header<2||header>maxHeader||8+header>=size)return [];
    const buffer=Buffer.alloc(header);
    let offset=0;
    while(offset<header){
      signal.throwIfAborted();
      const part=await io.read(buffer,offset,header-offset,8+offset);
      if(!part.bytesRead)return [];
      offset+=part.bytesRead;
    }
    const data=record(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer)));
    return [...new Set(Object.entries(data).flatMap(([key,item])=>{
      const dtype=record(item).dtype;
      return key!=='__metadata__'&&typeof dtype==='string'&&/^(BF16|F16|F32|F8_[A-Z0-9_]+)$/u.test(dtype)?[dtype]:[];
    }))].sort();
  }catch{signal.throwIfAborted();return [];}
  finally{await io.close();}
}

export async function scanModelFolder(input:string,signal:AbortSignal){
  const resolved=path.resolve(input);
  if(!path.isAbsolute(input)||path.parse(resolved).root===resolved||/^[\\/]{2}/u.test(input)){
    throw new Error('请选择本机模型子目录');
  }
  const actual=await fs.realpath(resolved);
  if(!samePath(actual,resolved)||!(await fs.lstat(actual)).isDirectory())throw new Error('请选择普通本机目录');
  const pending=[{folder:actual,depth:0}];
  const result:{name:string;relative:string;path:string;bytes:number;precision?:string}[]=[];
  let visited=0,truncated=false;
  while(pending.length){
    signal.throwIfAborted();
    const {folder,depth}=pending.pop()!;
    const dir=await fs.opendir(folder);
    for await(const file of dir){
      signal.throwIfAborted();
      if(++visited>2000||result.length>=64){truncated=true;break;}
      if(file.name.startsWith('.')||file.isSymbolicLink())continue;
      const target=path.join(folder,file.name);
      if(!samePath(await fs.realpath(target).catch(()=>''),target))continue;
      if(file.isDirectory()){if(depth<2)pending.push({folder:target,depth:depth+1});else truncated=true;continue;}
      if(!file.isFile()||!/\.safetensors(?:\.index\.json)?$/iu.test(file.name))continue;
      const st=await fs.lstat(target);
      if(!st.isFile()||!st.size)continue;
      const dtypes=file.name.toLowerCase().endsWith('.safetensors')?await precision(target,st.size,signal):[];
      const labels=dtypes.map(t=>t==='F16'?'FP16':t==='F32'?'FP32':t.startsWith('F8_')?'FP8':t);
      result.push({name:file.name,relative:path.relative(actual,target),path:target,bytes:st.size,precision:labels.join(' / ')||undefined});
    }
    if(visited>2000||result.length>=64)break;
  }
  return {files:result.sort((a,b)=>a.relative.localeCompare(b.relative)),truncated};
}

export function registerLocalModelScan(ctx:PluginContext){
  const schema=z.object({path:z.string().trim().min(1).max(4096).regex(/^[^\p{Cc}]+$/u)}).strict();
  ctx.registerRoute({method:'POST',path:'/v3/scan-model-folder',async handler(req){
    const input=schema.safeParse(req.body);
    if(!input.success)return {status:400,body:{error:'模型目录字段无效'}};
    try{return {body:await scanModelFolder(input.data.path,req.signal)};}
    catch{return {status:409,body:{error:'无法扫描所选普通本机目录'}};}
  }});
}
