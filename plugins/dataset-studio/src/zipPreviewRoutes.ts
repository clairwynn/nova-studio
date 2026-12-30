import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PluginContext,PluginHttpRequest } from '@stelaxis/plugin-sdk';
import { writable } from './albumPaths.js';
import { invalidateDatasetHealthCache } from './analyzer.js';
import { resolveSingleSegmentChild,sanitizeDatasetName } from './pathSafety.js';
import { prepareZip,type PreparedZip } from './zipPreview.js';

const title=z.string().trim().min(1).max(80);
const schema=z.discriminatedUnion('mode',[
  z.object({mode:z.literal('single'),name:title}).strict(),
  z.object({mode:z.literal('separate'),names:z.array(title).min(2).max(13)}).strict(),
]);
type Choice=z.infer<typeof schema>;
const archiveId=z.string().uuid();
const maxUpload=512*1024**2;
const zipUploadSchema=z.instanceof(Buffer).refine(buf=>buf.length>0&&buf.length<=maxUpload);
const expiry=10*60_000;
class ArchiveConflict extends Error {}

export async function commitZip(ctx:PluginContext,session:PreparedZip,choice:Choice,root:string,signal?:AbortSignal){
  if(fs.realpathSync.native(root)!==session.root)throw new ArchiveConflict('数据集位置已变化，请重新预览');
  const names=(choice.mode==='single'?[choice.name]:choice.names).map(raw=>{
    const valid=sanitizeDatasetName(raw);
    if(!valid)throw new Error('相册名称无效');
    return valid;
  });
  const unique=new Set(names.map(name=>name.normalize('NFC').toLowerCase()));
  if(names.length!==unique.size||choice.mode==='separate'&&names.length!==session.groups.length)
    throw new Error('请给每个素材分组设置不同的相册名称');
  const targets=names.map(name=>{
    const target=resolveSingleSegmentChild(session.root,name);
    if(!target)throw new Error('相册名称无效');
    return target;
  });
  for(const name of names)await writable(ctx,name).catch(error=>{throw new ArchiveConflict(
    error instanceof Error?error.message:'相册正在使用');});
  signal?.throwIfAborted();
  const taken=targets.findIndex(target=>fs.lstatSync(target,{throwIfNoEntry:false})!==undefined);
  if(taken!==-1)throw new ArchiveConflict('相册「'+names[taken]+'」已存在');
  const moves:{from:string;to:string}[]=[];
  function move(from:string,to:string){
    if(fs.lstatSync(to,{throwIfNoEntry:false}))throw new ArchiveConflict('导入目标在确认后发生变化');
    fs.renameSync(from,to);
    moves.push({from,to});
  }
  const first=session.groups[0]!.dir;
  let publish=session.groups.map(group=>group.dir);
  try{
    if(choice.mode==='single'&&session.groups.length>1){
      const combined=path.join(session.stage,'combined');
      fs.mkdirSync(combined,{recursive:true});
      for(const group of session.groups)move(group.dir,path.join(combined,group.preview.name));
      publish=[combined];
    }
    if(session.preview.shared.count){
      const base=choice.mode==='single'?publish[0]!:first;
      const notes=path.join(base,'_导入说明');
      fs.mkdirSync(notes,{recursive:true});
      move(session.sharedDir,path.join(notes,'外层'));
    }
    for(const [index,dir] of publish.entries())move(dir,targets[index]!);
  }catch(error){
    for(const {from,to} of moves.reverse())fs.renameSync(to,from);
    throw error;
  }
  for(const target of targets)invalidateDatasetHealthCache(target);
  ctx.events.emit({type:'dataset.changed'});
  const extractedFiles=session.preview.groups.reduce((count,group)=>count+group.files,session.preview.shared.count);
  return {ok:true,names,extractedFiles};
}

export function registerZipPreviewRoutes(ctx:PluginContext,resolveRoot:()=>string){
  const sessions=new Map<string,{data:PreparedZip;timer:ReturnType<typeof setTimeout>;committing:boolean}>();
  let loading=false,closed=false;
  const lifetime=new AbortController();
  async function release(id:string){
    const entry=sessions.get(id);
    if(!entry||entry.committing)return;
    clearTimeout(entry.timer);
    sessions.delete(id);
    await fs.promises.rm(entry.data.stage,{recursive:true,force:true});
  }
  function fail(error:unknown){
    const status=error instanceof ArchiveConflict?409:400;
    const text=error instanceof z.ZodError?'导入参数无效':error instanceof Error&&!(error as NodeJS.ErrnoException).code?
      error.message:'压缩包或数据集目录无法读取';
    return {status,body:{ok:false,error:text}};
  }
  function find(req:PluginHttpRequest){
    const id=archiveId.parse(req.params.previewId);
    return {id,entry:sessions.get(id)};
  }
  function startExpiry(id:string){
    const timer=setTimeout(()=>void release(id).catch(()=>{}),expiry);
    timer.unref();
    return timer;
  }
  ctx.subscriptions.push({async dispose(){
    closed=true;
    lifetime.abort();
    await Promise.all([...sessions.keys()].map(release));
  }});
  ctx.registerRoute({method:'POST',path:'/datasets/import-preview',async handler(req){
    if(loading||closed||sessions.size>=2)return {status:409,body:{error:'请先完成或取消正在预览的导入'}};
    loading=true;
    try{
      const input=z.object({filename:z.string().min(1).max(255).regex(/\.zip$/i),datasetName:z.string().max(160).optional()})
        .parse(req.query);
      const parsedBody=zipUploadSchema.safeParse(req.body);
      if(!parsedBody.success)throw new Error('请选择 512 MiB 以内的 ZIP 文件');
      const name=sanitizeDatasetName(input.datasetName?.trim()||input.filename.slice(0,-4));
      if(!name)throw new Error('相册名称无效');
      const id=randomUUID(),root=fs.realpathSync.native(resolveRoot());
      const signal=AbortSignal.any([lifetime.signal,req.signal]);
      const data=await prepareZip(root,id,parsedBody.data,input.filename,name,signal);
      if(signal.aborted){
        await fs.promises.rm(data.stage,{recursive:true,force:true});
        signal.throwIfAborted();
      }
      sessions.set(id,{data,timer:startExpiry(id),committing:false});
      return {body:data.preview};
    }catch(error){return fail(error);}
    finally{loading=false;}
  }});
  ctx.registerRoute({method:'POST',path:'/datasets/import-preview/:previewId/commit',async handler(req){
    try{
      const choice=schema.parse(req.body);
      const {id,entry}=find(req);
      if(!entry)return {status:404,body:{error:'导入预览已过期，请重新预览'}};
      if(entry.committing)return {status:409,body:{error:'正在导入该压缩包'}};
      entry.committing=true;
      clearTimeout(entry.timer);
      let result:Awaited<ReturnType<typeof commitZip>>|undefined;
      try{
        const signal=AbortSignal.any([lifetime.signal,req.signal]);
        result=await commitZip(ctx,entry.data,choice,resolveRoot(),signal);
        return {body:result};
      }finally{
        entry.committing=false;
        if(result||closed)await release(id).catch(()=>{});
        else entry.timer=startExpiry(id);
      }
    }catch(error){return fail(error);}
  }});
  ctx.registerRoute({method:'POST',path:'/datasets/import-preview/:previewId/discard',async handler(req){
    try{
      const {id,entry}=find(req);
      if(entry?.committing)return {status:409,body:{error:'正在导入该压缩包'}};
      await release(id);
      return {body:{ok:true}};
    }
    catch(error){return fail(error);}
  }});
}
