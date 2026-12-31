import { jpegThumbnailSource } from './jpegThumbnailSource.js';
import { thumbnails } from './thumbnails.js';
import { thumbnailProbe } from './thumbnailProbe.js';
import { previewRemoval } from './datasetDeletion.js';
import { AlbumIdentityError, ambiguousAlbumId } from './albumIdentity.js';
import { AlbumFolderConflict, appendAlbumFolder } from './appendAlbumFolder.js';
import { analyzeDatasetDuplicates } from './dedupe.js';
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
import {CaptionBatchPayloadSchema, type CaptionUndoStore} from './captionBatch.js';
import {undoLastCaptionBatchAsync} from './captionBatchAsync.js';

// Never trim an existing media key: two names may differ by a leading space.
const name=z.string().min(1).max(512).refine(s=>!!s.trim());
const existingId=z.string().min(1).max(512);
function albumId(value:unknown){
  const id=existingId.parse(value);
  if(ambiguousAlbumId(id))throw new AlbumIdentityError();
  return id;
}
const picks=z.array(name).min(1).max(10000);
const selection=z.object({files:picks}).strict();
const allSelection=z.object({files:z.array(name).min(1)}).strict();
const empty=z.object({}).strict();
const keyFor=(s:string)=>Buffer.from(s).toString('base64url');
const decodeKey=(s:string)=>{
  if(!s.startsWith('~'))return s;
  const decoded=Buffer.from(s.slice(1),'base64url').toString();
  if('~'+keyFor(decoded)!==s)throw new Error('素材标识无效');
  return decoded;
};
const batchSchema=z.object({preview:z.string().length(64).optional(),files:picks.optional(),action:z.string().trim().min(1).max(512),triggerWord:z.string().optional(),
  find:z.string().optional(),replaceWith:z.string().optional(),dryRun:z.boolean().optional()}).strict();

function fail(e:unknown):PluginHttpResponse{
  if(e instanceof AlbumIdentityError)return {status:400,body:{ok:false,code:'INVALID_ALBUM_ID',error:e.message}};
  if(e instanceof AlbumFolderConflict)return {status:409,body:{error:e.message}};
  if(e instanceof z.ZodError)return {status:400,body:{error:'请求参数无效',fields:e.issues.map(x=>x.path.join('.'))}};
  const code=(e as NodeJS.ErrnoException|undefined)?.code;
  if(code==='ENOENT'||e instanceof Error&&/源路径已失效|数据集不可用|所选素材不存在|所选图片不存在/.test(e.message))
    return {status:404,body:{error:'数据集或素材不存在'}};
  if(code==='INVALID_UTF8'||e instanceof Error&&/标注读取失败|片段时间超出|只读/.test(e.message))
    return {status:422,body:{error:e instanceof Error?e.message:'无法处理素材'}};
  if(e instanceof Error&&/路径无效|路径不可用|标识无效|链接或异常|文件夹名|名称无效/.test(e.message))
    return {status:400,body:{error:e.message}};
  const text=e instanceof Error && !('errno'in e)?e.message:'文件访问失败';
  return {status:409,body:{error:text}};
}

export function guardDatasetRoutes(ctx:PluginContext){
  const register=(route:PluginRouteDefinition)=>{
    const protectedWrite=route.method==='DELETE'||route.path==='/:name/caption'||route.path.startsWith('/:name/captions/');
    const wrapped:PluginRouteDefinition={...route,async handler(req){
      try{
        let readOnlyPreview=false;
        if(route.path==='/:name/captions/batch'){
          const batch=CaptionBatchPayloadSchema.safeParse(req.body);
          if(batch.success)readOnlyPreview=batch.data.dryRun===true;
        }
        if(route.path.startsWith('/:name')){
          const id=albumId(req.params.name);
          if(protectedWrite&&!readOnlyPreview)await writable(ctx,id);
        }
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
    const alias=route.path==='/import-folder'?'/datasets/import':route.path==='/import-zip'?'/datasets/import-zip':route.path==='/:name'&&route.method==='DELETE'?'/datasets/:id':null;
    if(alias)ctx.registerRoute({...wrapped,path:alias,handler:r=>wrapped.handler({...r,params:{...r.params,name:r.params.id??''}})});
    return ctx.registerRoute(wrapped);
  };
  return {...ctx,registerRoute:register};
}

export function registerAlbum(ctx:PluginContext,store:DatasetStoreHelpers,undo:CaptionUndoStore){
  const service=createAlbumService(ctx,store,undo);
  const probe=thumbnailProbe();
  const thumb=thumbnails(path.join(ctx.dataDir??ctx.appDataRoot,'thumbs-v1'),
    ()=>ctx.settings.get<string>('thumbnailFfmpeg','')||undefined);
  const route=(method:PluginRouteDefinition['method'],url:string,
    fn:(req:PluginHttpRequest,id:string,root:string)=>Promise<PluginHttpResponse>)=>{
    ctx.registerRoute({method,path:url,async handler(req){
      try{
        const id=url==='/datasets'?'':albumId(req.params.id);
        const root=id?service.dir(id):'';
        req.signal?.throwIfAborted();
        return await fn(req,id,root);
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
      const exists=await fs.promises.lstat(dir).then(()=>true,(err:NodeJS.ErrnoException)=>{if(err.code==='ENOENT')return false;throw err;});
      if(exists)throw new Error('同名相册已存在');
      await fs.promises.mkdir(dir);
      service.changed(dir);
      return {status:201,body:{id:title}};
    }catch(e){return fail(e);}
  }});
  route('GET','/datasets',async()=>{
    const records=await store.listAll(store.getRoot(),true,true);
    return {body:{datasets:records}};
  });
  ctx.registerRoute({method:'GET',path:'/datasets/:id/references',async handler(req){
    try{
      const id=albumId(req.params.id);
      if(!ctx.registry.listResourceRefs)throw new Error('无法确认资源引用');
      const removalKey=z.string().regex(/^[a-f0-9]{64}$/).optional().parse(req.query?.removalKey);
      const removal=removalKey?await previewRemoval(store.getRoot(),id,removalKey,req.signal):undefined;
      const refs=await ctx.registry.listResourceRefs('dataset',id);
      return {body:{references:[...new Set(refs.map(ref=>ref.refLabel))],...(removal?{removal}:{})}};
    }catch(error){return fail(error);}
  }});
  const pageLimit=z.coerce.number().int().min(1).max(500);
  route('GET','/datasets/:id',async(req,id,root)=>{
    const {limit}=z.object({limit:pageLimit.optional()}).parse(req.query??{});
    const rows=await service.list(id);
    const page=limit?service.cache.page(root,0,limit):undefined;
    return {body:{
      dataset:await store.readDatasetRecord(store.getRoot(),id,true,true),summary:summarize(rows),page,
      references:ctx.registry.listResourceRefs?[...new Set((await ctx.registry.listResourceRefs('dataset',id)).map(r=>r.refLabel))]:[],
      undoAvailable:undo.hasUndo(root),removed:await removed(root),
    }};
  });
  route('GET','/datasets/:id/items',async(req,id,root)=>{
    const {offset,limit,cursor}=z.object({offset:z.coerce.number().int().nonnegative().default(0),
      limit:pageLimit.default(100),cursor:z.string().regex(/^[a-f0-9]{64}$/).optional()}).parse(req.query);
    if(cursor)return {body:service.cache.page(root,offset,limit,cursor)};
    const rows=await service.list(id);
    return {body:{total:rows.length,items:rows.slice(offset,offset+limit)}};
  });
  route('GET','/datasets/:id/health',async(_,id,root)=>({body:{
    ...(await getDatasetHealthCached(root)).report,removed:await removed(root),undoAvailable:undo.hasUndo(root),
  }}));
  route('PUT','/datasets/:id/items/:file/caption',async(req,id)=>{
    const b=z.object({caption:z.string(),revision:z.string().length(64)}).strict().parse(req.body);
    const saved=await service.updateCaption(id,decodeKey(name.parse(req.params.file)),b.caption,b.revision,req.signal);
    return {body:{ok:true,...saved}};
  });
  route('POST','/datasets/:id/add-folder',async(req,id,root)=>{
    const input=z.object({
      sourcePath:z.string().trim().min(1).max(32767),folder:z.string().trim().max(80).optional(),
      identity:z.string().regex(/^[a-f0-9]{64}$/),
    }).strict().parse(req.body);
    const result=await appendAlbumFolder({...input,root,id,getRoot:store.getRoot,
      guard:()=>service.guard(id,root),signal:req.signal});
    service.changed(root);
    return {status:201,body:result};
  });
  route('POST','/datasets/:id/batch-caption',async(req,id)=>{
    const {files,preview,...raw}=batchSchema.parse(req.body);
    const parsed=CaptionBatchPayloadSchema.safeParse(raw);
    if(!parsed.success)return {status:400,body:{error:parsed.error.message}};
    const wanted=new Set(files),rows=(await service.list(id)).filter(i=>!files||wanted.has(i.filename));
    if(files&&rows.length!==wanted.size)throw new Error('所选素材不存在');
    return {body:await service.batch(id,rows,parsed.data,preview,req.signal)};
  });
  route('POST','/datasets/:id/batch-caption/undo',async(req,id,root)=>{
    empty.parse(req.body??{});
    await service.guard(id,root);
    const result=await undoLastCaptionBatchAsync(root,undo,{signal:req.signal,guard:()=>service.guard(id,root)});
    if(result)service.changed(root);
    return result?{body:result}:{status:404,body:{error:'没有可撤销的修改'}};
  });
  route('POST','/datasets/:id/trash',async(req,id,root)=>{
    const {files}=selection.parse(req.body),items=await service.list(id);
    await service.guard(id,root);
    const result=await trash(root,items,files,()=>service.guard(id,root));
    if(result.count)service.changed(root);
    return {body:result};
  });
  route('POST','/datasets/:id/restore',async(req,id,root)=>{
    const data=z.union([z.object({id:z.string().uuid()}).strict(),z.object({all:z.literal(true)}).strict()]).parse(req.body);
    await service.guard(id,root);
    const result=await restore(root,'id'in data?data.id:undefined,()=>service.guard(id,root));
    if(result.count)service.changed(root);
    return {body:result};
  });
  route('POST','/datasets/:id/alpha-to-white',async(req,id,root)=>{
    const {files}=allSelection.parse(req.body);
    const keys=new Set(files), names=(await service.list(id)).filter(r=>keys.has(r.filename)&&r.kind!=='video');
    if(keys.size!==names.length)throw new Error('所选图片不存在');
    await service.guard(id,root);
    req.signal?.throwIfAborted();
    const result=await whiten(root,names.flatMap(i=>i.peer?[i.filename,i.peer]:[i.filename]),async()=>{
      await service.guard(id,root);req.signal?.throwIfAborted();
    });
    if(result.converted)service.changed(root);
    return {body:result};
  });
  route('PUT','/datasets/:id/clip',async(req,id,root)=>{
    const {filename,start,end}=z.object({filename:name,start:z.number().finite().nonnegative(),
      end:z.number().finite().positive()}).strict().parse(req.body);
    const item=(await service.list(id)).find(r=>r.filename===filename&&r.kind==='video');
    if(!item?.duration||end>item.duration||start>=end)throw new Error('片段时间超出视频范围');
    await service.guard(id,root);
    const target=mediaFile(root,filename+'.clip.json'),stage=target+'.'+randomUUID()+'.part';
    try{await fs.promises.writeFile(stage,JSON.stringify({start,end}),{flag:'wx'});await fs.promises.rename(stage,target);}
    finally{await fs.promises.rm(stage,{force:true});}
    service.changed(root);
    return {body:{ok:true,start,end}};
  });
  route('GET','/datasets/:id/thumb',async(req,_,root)=>{
    const {key,size}=z.object({key:name,size:z.coerce.number().int().min(64).max(512).default(256)}).parse(req.query);
    const version=await probe(root,key,req.signal);
    if(!version)return {status:404,body:{error:'素材不可读'}};
    return thumb(root,key,size,req.headers?.['if-none-match'],version);
  });
  route('GET','/datasets/:id/thumb-source',async(req,_,root)=>{
    const key=name.parse(req.query.key);
    const version=await probe(root,key,req.signal);
    if(!version)return {status:404,body:{error:'素材不可读'}};
    return jpegThumbnailSource(root,key,req.signal,version);
  });
  route('POST','/datasets/:id/dedupe',async(req,id,root)=>{
    const {includeNear}=z.object({includeNear:z.boolean().optional()}).strict().parse(req.body??{});
    return {body:await analyzeDatasetDuplicates(root,{includeNear,entries:await service.list(id)})};
  });
  route('GET','/datasets/:id/media',async(req,id,root):Promise<PluginHttpResponse>=>{
    const key=name.parse(req.query.file);
    const item=await service.cache.preview(root,key);
    if(!item||item.corrupted)return {status:404,body:{error:'素材不可读'}};
    const file=mediaFile(root,key),size=(await fs.promises.stat(file)).size,ext=path.extname(file).toLowerCase();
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
  return service;
}
