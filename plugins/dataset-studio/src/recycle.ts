import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatasetMedia } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { mediaFile, publishNew } from './albumPaths.js';

const recycle='_已移除';
const idSchema=z.string().uuid();
const entry=z.object({
  id:idSchema,created:z.number().int().positive(),titles:z.array(z.string()).min(1),
  files:z.array(z.object({name:z.string().min(1).regex(/\.(?:png|jpe?g|webp|bmp|gif|webm|mp4|mov|txt|clip\.json)$/i),
    sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).min(1),
}).strict();
type Entry=z.infer<typeof entry>;

function digest(file:string){
  const fd=fs.openSync(file,'r'), hash=crypto.createHash('sha256'), chunk=Buffer.allocUnsafe(1024*1024);
  try {
    let len;
    while((len=fs.readSync(fd,chunk,0,chunk.length,null))>0)hash.update(chunk.subarray(0,len));
    return hash.digest('hex');
  }finally{fs.closeSync(fd);}
}

function read(root:string,id:string){
  const manifest=mediaFile(root,recycle+'/'+idSchema.parse(id)+'/receipt.json',true);
  if(fs.statSync(manifest).size>8*1024**2)throw new Error('移除记录过大');
  const value=entry.parse(JSON.parse(fs.readFileSync(manifest,'utf8')));
  if(value.id!==id)throw new Error('移除记录不匹配');
  return value;
}

export function removed(root:string){
  const folder=path.join(root,recycle);
  const st=fs.lstatSync(folder,{throwIfNoEntry:false});
  if(!st)return [];
  if(!st.isDirectory() || st.isSymbolicLink())throw new Error('移除目录无效');
  return fs.readdirSync(folder).filter(k=>idSchema.safeParse(k).success)
    .filter(k=>fs.existsSync(path.join(folder,k,'receipt.json'))).map(k=>{
      const {id,created,titles}=read(root,k);
      return {id,created,titles};
    }).sort((a,b)=>b.created-a.created);
}

function move(root:string, rows:Entry[], restore:boolean){
  const destinations=new Set<string>();
  const sources=new Set<string>();
  const plan=rows.flatMap(row=>row.files.map(({name,sha256})=>{
    const user=mediaFile(root,name);
    const saved=mediaFile(root,recycle+'/'+row.id+'/files/'+name,true);
    const [from,to]=restore?[saved,user]:[user,saved];
    if(destinations.has(to.toLowerCase()) || sources.has(from.toLowerCase()) || fs.existsSync(to))
      throw new Error('存在同名文件，已保留两份内容');
    if(!fs.existsSync(from)||digest(from)!==sha256)throw new Error('源文件已变化，操作已停止');
    sources.add(from.toLowerCase());
    destinations.add(to.toLowerCase());
    return {from,to};
  }));
  const done:typeof plan=[];
  try {
    for(const op of plan){
      fs.mkdirSync(path.dirname(op.to),{recursive:true});
      if(fs.existsSync(op.to))throw new Error('目标路径已被占用');
      fs.renameSync(op.from,op.to);
      done.push(op);
    }
    if(restore)for(const row of rows){
      const from=mediaFile(root,recycle+'/'+row.id+'/receipt.json',true);
      const to=mediaFile(root,recycle+'/'+row.id+'/restored.json',true);
      if(fs.existsSync(to))throw new Error('恢复记录已存在');
      fs.renameSync(from,to); done.push({from,to});
    }
  }catch(error){
    for(const op of done.reverse())if(!fs.existsSync(op.from))fs.renameSync(op.to,op.from);
    throw error;
  }
}

export function trash(root:string, all:DatasetMedia[], selection:string[]){
  const requested=new Set(selection);
  const chosen=all.filter(x=>requested.has(x.filename));
  if(!chosen.length || chosen.length!==requested.size)throw new Error('选择已变化，请刷新相册');
  const untouched=new Set(all.filter(i=>!requested.has(i.filename)).map(i=>i.captionFile.toLowerCase()));
  const files=new Set<string>();
  for(const i of chosen){
    files.add(i.filename);
    if(i.peer)files.add(i.peer);
    if(!untouched.has(i.captionFile.toLowerCase()) && fs.existsSync(mediaFile(root,i.captionFile)))files.add(i.captionFile);
    if(i.kind==='video' && fs.existsSync(mediaFile(root,i.filename+'.clip.json')))files.add(i.filename+'.clip.json');
  }
  const row=entry.parse({id:crypto.randomUUID(),created:Date.now(),titles:[...requested],
    files:[...files].map(name=>({name,sha256:digest(mediaFile(root,name))}))});
  const file=mediaFile(root,recycle+'/'+row.id+'/receipt.json',true);
  const bytes=Buffer.from(JSON.stringify(row));
  if(bytes.length>8*1024**2)throw new Error('一次移除数量过多');
  publishNew(file,bytes);
  try{move(root,[row],false);}
  catch(error){
    if(row.files.every(f=>fs.existsSync(mediaFile(root,f.name))))fs.unlinkSync(file);
    throw error;
  }
  return {id:row.id,count:chosen.length};
}

export function restore(root:string,id?:string){
  const rows=id?[read(root,id)]:removed(root).map(r=>read(root,r.id));
  move(root,rows,true);
  return {count:rows.reduce((n,r)=>n+r.titles.length,0)};
}
