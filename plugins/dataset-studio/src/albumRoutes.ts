import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {PluginContext, PluginHttpRequest, PluginHttpResponse, PluginRouteDefinition} from '@stelaxis/plugin-sdk';
import {getDatasetHealthCached} from './analyzer.js';
import {summarize} from './albumIndex.js';
import {mediaFile, writable} from './albumPaths.js';
import {createAlbumService,videoMimes} from './albumService.js';
import type {DatasetStoreHelpers} from './datasetRoutes.js';
import {getImageMime,resolveSingleSegmentChild} from './utils.js';
import {trash, removed, restore} from './recycle.js';
import {whiten} from './whiteBackground.js';
import {CaptionBatchPayloadSchema, undoLastCaptionBatch, type CaptionUndoStore} from './captionBatch.js';

const name=z.string().trim().min(1).max(512);
const picks=z.array(name).min(1).max(10000);
const selection=z.object({files:picks}).strict();
const empty=z.object({}).strict();
const keyFor=(s:string)=>Buffer.from(s).toString('base64url');
const decodeKey=(s:string)=>{
  if(!s.startsWith('~'))return s;
  const decoded=Buffer.from(s.slice(1),'base64url').toString();
  if('~'+keyFor(decoded)!==s)throw new Error('素材标识无效');
  return decoded;
};
const batchSchema=z.object({preview:z.string().length(64).optional(),files:picks.optional(),action:name,triggerWord:z.string().optional(),
  find:z.string().optional(),replaceWith:z.string().optional(),dryRun:z.boolean().optional()}).strict();

function fail(e:unknown):PluginHttpResponse{
  if(e instanceof z.ZodError)return {status:400,body:{error:'请求参数无效',fields:e.issues.map(x=>x.path.join('.'))}};
  const text=e instanceof Error && !('errno'in e)?e.message:'文件访问失败';
  return {status:409,body:{error:text}};
}

export function guardDatasetRoutes(ctx:PluginContext){
  const register=(route:PluginRouteDefinition)=>{
    const protectedWrite=route.method==='DELETE'||route.path==='/:name/caption'||route.path.startsWith('/:name/captions/');
    const wrapped:PluginRouteDefinition={...route,async handler(req){
      try{
        if(protectedWrite)await writable(ctx,name.parse(req.params.name));
        if(route.path==='/import-folder')z.object({sourcePath:name,datasetName:z.string().optional(),
          mode:z.enum(['link','copy']).optional()}).strict().parse(req.body);
        if(route.path==='/:name/caption'){
          const file=z.object({filename:name,caption:z.string().max(500000)}).strict().parse(req.body);
          if(file.filename.replaceAll('\\','/').split('/').slice(0,-1).some(s=>s.startsWith('_')))
            return {status:400,body:{error:'保留目录禁止编辑'}};
        }
        if(req.signal?.aborted)throw new Error('请求已取消');
        return await route.handler(req);
      }catch(e){return fail(e);}
    }};
    const alias=route.path==='/import-folder'?'/datasets/import':route.path==='/:name'&&route.method==='DELETE'?'/datasets/:id':null;
    if(alias)ctx.registerRoute({...wrapped,path:alias,handler:r=>wrapped.handler({...r,params:{...r.params,name:r.params.id??''}})});
    return ctx.registerRoute(wrapped);
  };
  return {...ctx,registerRoute:register};
}

export function registerAlbum(ctx:PluginContext,store:DatasetStoreHelpers,undo:CaptionUndoStore){
  const service=createAlbumService(ctx,store,undo);
  const route=(method:PluginRouteDefinition['method'],url:string,
    fn:(req:PluginHttpRequest,id:string,root:string)=>Promise<PluginHttpResponse>)=>{
    ctx.registerRoute({method,path:url,async handler(req){
      try{
        const id=url==='/datasets'?'':name.parse(req.params.id);
        const root=id?service.dir(id):'';
        if(method!=='GET')await service.guard(id,root);
        const response=await fn(req,id,root);
        if(method!=='GET')service.changed(root);
        return response;
      }catch(e){return fail(e);}
    }});
  };
  ctx.registerRoute({method:'POST',path:'/datasets',async handler(req){
    try{
      const {title}=z.object({title:z.string().trim().min(1).max(80).regex(/^(?![._]).*[^. ]$|^[^._ ]$/u)}).strict().parse(req.body);
      const dir=resolveSingleSegmentChild(store.getRoot(),title);
      if(!dir)throw new Error('请输入有效的文件夹名');
      await writable(ctx,title);
      if(req.signal.aborted)throw new Error('已取消');
      if(fs.lstatSync(dir,{throwIfNoEntry:false}))throw new Error('同名相册已存在');
      fs.mkdirSync(dir);
      service.changed(dir);
      return {status:201,body:{id:title}};
    }catch(e){return fail(e);}
  }});
  route('GET','/datasets',async()=>{
    const records=await store.listAll(store.getRoot(),true);
    const result=[];
    for(const item of records){
      if(item.broken){result.push(item);continue;}
      try{
        const all=await service.list(item.id);
        const kinds=[...new Set(all.map(r=>r.kind))];
        const first=all.find(x=>!x.corrupted&&x.kind!=='video');
        result.push({...item,kinds,count:all.length,cover:first?.filename,
          needsReview:all.some(i=>i.unpaired||i.corrupted||i.captionStatus!=='ok')});
      }catch{result.push({...item,unreadable:true});}
    }
    return {body:{datasets:result}};
  });
  route('GET','/datasets/:id',async(_,id,root)=>({body:{
    dataset:store.readDatasetRecord(store.getRoot(),id,true),summary:summarize(await service.list(id)),
    undoAvailable:undo.hasUndo(root),removed:removed(root),
  }}));
  route('GET','/datasets/:id/items',async(req,id)=>{
    const {offset,limit}=z.object({offset:z.coerce.number().int().nonnegative().default(0),
      limit:z.coerce.number().int().min(1).max(500).default(100)}).parse(req.query);
    const rows=await service.list(id);
    return {body:{total:rows.length,items:rows.slice(offset,offset+limit)}};
  });
  route('GET','/datasets/:id/health',async(_,id,root)=>({body:{
    ...getDatasetHealthCached(root).report,...summarize(await service.list(id)),removed:removed(root),undoAvailable:undo.hasUndo(root),
  }}));
  route('PUT','/datasets/:id/items/:file/caption',async(req,id)=>{
    const b=z.object({caption:z.string(),revision:z.string().length(64)}).strict().parse(req.body);
    await service.saveCaption(id,decodeKey(name.parse(req.params.file)),b.caption,b.revision);
    return {body:{ok:true}};
  });
  route('POST','/datasets/:id/batch-caption',async(req,id)=>{
    const {files,preview,...raw}=batchSchema.parse(req.body);
    const parsed=CaptionBatchPayloadSchema.safeParse(raw);
    if(!parsed.success)return {status:400,body:{error:parsed.error.message}};
    const wanted=new Set(files),rows=(await service.list(id)).filter(i=>!files||wanted.has(i.filename));
    if(files&&rows.length!==wanted.size)throw new Error('所选素材不存在');
    return {body:await service.batch(id,rows,parsed.data,preview)};
  });
  route('POST','/datasets/:id/batch-caption/undo',async(req,_,root)=>{
    empty.parse(req.body??{});
    const result=undoLastCaptionBatch(root,undo);
    return result?{body:result}:{status:404,body:{error:'没有可撤销的修改'}};
  });
  route('POST','/datasets/:id/trash',async(req,id,root)=>{
    const {files}=selection.parse(req.body),items=await service.list(id);
    await service.guard(id,root);
    return {body:trash(root,items,files)};
  });
  route('POST','/datasets/:id/restore',async(req,_,root)=>{
    const data=z.union([z.object({id:z.string().uuid()}).strict(),z.object({all:z.literal(true)}).strict()]).parse(req.body);
    return {body:restore(root,'id'in data?data.id:undefined)};
  });
  route('POST','/datasets/:id/alpha-to-white',async(req,id,root)=>{
    const {files}=selection.parse(req.body);
    const keys=new Set(files), names=(await service.list(id)).filter(r=>keys.has(r.filename)&&r.kind!=='video');
    if(keys.size!==names.length)throw new Error('所选图片不存在');
    return {body:await whiten(root,names.flatMap(i=>i.peer?[i.filename,i.peer]:[i.filename]),async()=>{
      await service.guard(id,root);req.signal.throwIfAborted();
    })};
  });
  route('PUT','/datasets/:id/clip',async(req,id,root)=>{
    const {filename,start,end}=z.object({filename:name,start:z.number().finite().nonnegative(),
      end:z.number().finite().positive()}).strict().parse(req.body);
    const item=(await service.list(id)).find(r=>r.filename===filename&&r.kind==='video');
    if(!item?.duration||end>item.duration||start>=end)throw new Error('片段时间超出视频范围');
    await service.guard(id,root);
    const target=mediaFile(root,filename+'.clip.json'),stage=target+'.'+randomUUID()+'.part';
    try{fs.writeFileSync(stage,JSON.stringify({start,end}),{flag:'wx'});fs.renameSync(stage,target);}
    finally{fs.rmSync(stage,{force:true});}
    return {body:{ok:true,start,end}};
  });
  route('GET','/datasets/:id/media',async(req,id,root):Promise<PluginHttpResponse>=>{
    const key=name.parse(req.query.file);
    const item=await service.cache.preview(root,key);
    if(!item||item.corrupted)return {status:404,body:{error:'素材不可读'}};
    const file=mediaFile(root,key),size=fs.statSync(file).size,ext=path.extname(file).toLowerCase();
    const headers:Record<string,string>={'Content-Type':videoMimes[ext]??getImageMime(ext),
      'Accept-Ranges':'bytes','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
    const range=req.headers?.range;
    if(!range)return {headers:{...headers,'Content-Length':String(size)},body:fs.createReadStream(file)};
    const parts=/^bytes=(\d+)-(\d*)$/.exec(range);
    const start=Number(parts?.[1]),end=Math.min(size-1,Number(parts?.[2]||size-1));
    if(!parts||!Number.isSafeInteger(start)||start>end)
      return {status:416,headers:{'Content-Range':'bytes */'+size},body:'范围无效'};
    headers['Content-Range']='bytes '+start+'-'+end+'/'+size;
    headers['Content-Length']=String(end-start+1);
    return {status:206,headers,body:fs.createReadStream(file,{start,end})};
  });
  return service.extension;
}
