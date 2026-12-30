import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AlbumMedia } from './albumIndex.js';
import { computeFileSha256 } from './dedupe.js';
import { z } from 'zod';
import { mediaFile, publishNew, token } from './albumPaths.js';

const recycle='_已移除';
const idSchema=z.string().uuid();
const entry=z.object({
  id:idSchema,created:z.number().int().positive(),titles:z.array(z.string()).min(1),
  files:z.array(z.object({name:z.string().min(1).regex(/\.(?:png|jpe?g|webp|bmp|gif|webm|mp4|mov|txt|clip\.json)$/i),
    sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).min(1),
}).strict();
type Entry=z.infer<typeof entry>;

const receipts=new Map<string,{revision:string;value:Entry}>();
async function read(root:string,id:string){
  const manifest=mediaFile(root,recycle+'/'+idSchema.parse(id)+'/receipt.json',true);
  const revision=token(manifest),cached=receipts.get(manifest);
  if(cached?.revision===revision)return cached.value;
  if((await fs.promises.stat(manifest)).size>8*1024**2)throw new Error('移除记录过大');
  const value=entry.parse(JSON.parse(await fs.promises.readFile(manifest,'utf8')));
  if(value.id!==id)throw new Error('移除记录不匹配');
  receipts.delete(manifest);
  receipts.set(manifest,{revision,value});
  if(receipts.size>512)receipts.delete(receipts.keys().next().value!);
  return value;
}

export async function removed(root:string){
  const folder=path.join(root,recycle);
  let st:fs.Stats|undefined;
  try{st=await fs.promises.lstat(folder);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
  if(!st.isDirectory() || st.isSymbolicLink())throw new Error('移除目录无效');
  const names=(await fs.promises.readdir(folder)).filter(k=>idSchema.safeParse(k).success);
  const out:{id:string;created:number;titles:string[]}[]=[];
  for(const k of names){
    try{await fs.promises.access(path.join(folder,k,'receipt.json'));}catch{continue;}
    try{
      const {id,created,titles}=await read(root,k);
      out.push({id,created,titles});
    }catch{
      out.push({id:k,created:0,titles:['移除记录不可读']});
    }
  }
  return out.sort((a,b)=>b.created-a.created);
}

async function move(root:string, rows:Entry[], restore:boolean,
  guard:()=>Promise<void>, known?:ReadonlyMap<string,string>){
  const destinations=new Set<string>();
  const sources=new Set<string>();
  const plan:{from:string;to:string;revision:string}[]=[];
  for(const row of rows)for(const {name,sha256} of row.files){
    const user=mediaFile(root,name);
    const saved=mediaFile(root,recycle+'/'+row.id+'/files/'+name,true);
    const [from,to]=restore?[saved,user]:[user,saved];
    if(destinations.has(to.toLowerCase())||sources.has(from.toLowerCase())||fs.existsSync(to))
      throw new Error('存在同名文件，已保留两份内容');
    const revision=token(from);
    if(known?known.get(from)!==revision:await computeFileSha256(from)!==sha256)
      throw new Error('源文件已变化，操作已停止');
    sources.add(from.toLowerCase());
    destinations.add(to.toLowerCase());
    plan.push({from,to,revision});
  }
  await guard();
  if(plan.some(item=>token(item.from)!==item.revision))throw new Error('源文件已变化，操作已停止');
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
      fs.renameSync(from,to); done.push({from,to,revision:''});
      receipts.delete(from);
    }
  }catch(error){
    for(const op of done.reverse())if(!fs.existsSync(op.from))fs.renameSync(op.to,op.from);
    throw error;
  }
}

export async function trash(root:string,all:AlbumMedia[],selection:string[],guard:()=>Promise<void>=async()=>{}){
  const requested=new Set(selection);
  const chosen=all.filter(x=>requested.has(x.filename));
  if(!chosen.length || chosen.length!==requested.size)throw new Error('选择已变化，请刷新相册');
  const untouched=new Set(all.filter(i=>!requested.has(i.filename)).map(i=>i.captionReadFile.toLowerCase()));
  const files=new Set<string>();
  for(const i of chosen){
    files.add(i.filename);
    if(i.peer)files.add(i.peer);
    if(!untouched.has(i.captionReadFile.toLowerCase()) && fs.existsSync(mediaFile(root,i.captionReadFile)))files.add(i.captionReadFile);
    if(i.kind==='video' && fs.existsSync(mediaFile(root,i.filename+'.clip.json')))files.add(i.filename+'.clip.json');
  }
  const versions=new Map<string,string>(),entries:{name:string;sha256:string}[]=[];
  for(const name of files){
    const file=mediaFile(root,name),revision=token(file);
    const sha256=await computeFileSha256(file);
    if(token(file)!==revision)throw new Error('源文件已变化，操作已停止');
    versions.set(file,revision);
    entries.push({name,sha256});
  }
  await guard();
  const row=entry.parse({id:crypto.randomUUID(),created:Date.now(),titles:[...requested],files:entries});
  const file=mediaFile(root,recycle+'/'+row.id+'/receipt.json',true);
  const bytes=Buffer.from(JSON.stringify(row));
  if(bytes.length>8*1024**2)throw new Error('一次移除数量过多');
  await publishNew(file,bytes);
  try{await move(root,[row],false,guard,versions);}
  catch(error){
    if(row.files.every(f=>fs.existsSync(mediaFile(root,f.name))))fs.unlinkSync(file);
    throw error;
  }
  return {id:row.id,count:chosen.length};
}

export async function restore(root:string,id?:string,guard:()=>Promise<void>=async()=>{}){
  if(id){
    const row=await read(root,id);
    await move(root,[row],true,guard);
    return {count:row.titles.length};
  }
  let count=0;
  const conflicts:{id:string;reason:string}[]=[];
  for(const {id} of await removed(root)){
    try {
      const row=await read(root,id);
      await move(root,[row],true,guard);
      count+=row.titles.length;
    }catch(error){
      conflicts.push({id,reason:error instanceof Error&&!('errno'in error)?error.message:'恢复文件失败'});
    }
  }
  return {count,...(conflicts.length?{conflicts}:{})};
}
