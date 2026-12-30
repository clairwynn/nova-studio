import path from 'node:path';
import {z} from 'zod';
import type {PluginContext,PluginHttpRequest,PluginRouteDefinition,StorageCloudProvider} from '@stelaxis/plugin-sdk';
import type {ModelLibrary} from './types.js';
import {SourceIdSchema} from './types.js';
import {toModelAssetSource} from './modelLibrary.js';
import {readStorageSettings,resolveTargetSession} from './runtimeContext.js';
import {sanitizeSecretText} from './urlGuard.js';
import type {Transfers} from './transfers.js';
import type {CacheOps} from './cacheOperations.js';
import {remotePath} from './verifiedTransfer.js';
import {held} from './transferQueue.js';

export function safeRoutes(ctx:PluginContext){
  return (method:PluginRouteDefinition['method'],path:string,handle:(r:PluginHttpRequest)=>Promise<unknown>|unknown)=>{
    ctx.registerRoute({method,path,async handler(req){
      try{
        req.signal?.throwIfAborted();
        const body=await handle(req);
        return {status:200,body};
      }catch(e){
        const invalid=e instanceof z.ZodError;
        const message=invalid?'请求参数无效':sanitizeSecretText(e instanceof Error?e.message:'操作失败').slice(0,440);
        return {status:invalid?400:409,body:{ok:false,code:invalid?'INVALID_INPUT':'STORAGE_CONFLICT',message,error:message}};
      }
    }});
  };
}
const short=z.string().trim().min(1).max(256);
const session=z.object({sessionId:short,providerId:short,sessionName:short.optional()});
const empty=z.object({}).strict();
const prefs=z.object({mode:z.enum(['local','ephemeral','remote_drive']).optional(),maxMBps:z.number().min(0).max(100000).optional(),
  directory:z.string().trim().min(1).max(1600).optional()}).strict();
export function registerTransfers(ctx:PluginContext,library:ModelLibrary,service:Transfers,provider:StorageCloudProvider,cache:CacheOps){
  const api=safeRoutes(ctx);
  const target=async(input:z.infer<typeof session>)=>{
    const entry=await resolveTargetSession(ctx,input);
    if('error'in entry)throw new Error(entry.error);
    return entry.session;
  };
  const source=(r:PluginHttpRequest)=>{
    const item=library.get(SourceIdSchema.parse(r.params.id));
    if(!item)throw new Error('模型源不存在或已删除');
    return item;
  };
  api('POST','/sources/:id/probe',r=>{
    const q=z.object({preferMirror:z.boolean().optional()}).strict().parse(r.body??{});
    return provider.checkSourceAccess({...toModelAssetSource(source(r)),...q,signal:r.signal});
  });
  api('POST','/sources/:id/enqueue',async r=>{
    const body=session.extend({preferMirror:z.boolean().optional(),forceRefresh:z.boolean().optional()}).strict().parse(r.body);
    const active=await target(body);
    const entry=source(r);
    return service.enqueueDownloads({session:active,assets:[toModelAssetSource(entry)],remoteTargetDir:'/content/models',
      preferMirror:body.preferMirror},[entry.id],body.forceRefresh);
  });
  api('GET','/queue',()=>{
    const tasks=service.list().map(({anchor,plan,...t})=>({...t,kind:plan.kind,sessionId:anchor.sessionId,
      source:plan.kind==='download'?plan.assets[0]?.sourceType:undefined}));
    return {ok:true,tasks,maxMBps:readStorageSettings(ctx).maxMBps};
  });
  for(const action of ['pause','resume','cancel','retry'] as const){
    api('POST','/queue/:id/'+action,async r=>{
      empty.parse(r.body??{});
      if(!await service.controlDownloadTask(z.string().uuid().parse(r.params.id),action))throw new Error('任务状态已变化，请刷新');
      return {ok:true};
    });
  }
  api('POST','/upload-to-session',async r=>{
    const data=session.extend({localPath:z.string().min(1).max(2000),expectedSha256:z.string().regex(/^[a-f0-9]{64}$/i).optional(),
      remoteTargetPath:z.string().min(1).max(2048).optional()}).strict().parse(r.body);
    const s=await target(data),dest=data.remoteTargetPath??'/content/models/'+path.basename(data.localPath);
    remotePath(dest);
    if(/^\/content\/(?:drive|gdrive|\.stelaxis\/(?:parts|transfers|model-cache))(?:\/|$)/i.test(dest))throw new Error('本机直传请选择会话工作目录');
    return service.enqueueUpload({session:s,localPath:data.localPath,remoteTargetPath:dest,
      expectedSha256:data.expectedSha256,signal:r.signal});
  });
  api('PATCH','/cache/mode',r=>{
    const pref=prefs.parse(r.body);
    if(!Object.keys(pref).length)throw new Error('请选择缓存位置或设置速率');
    if((pref.mode||pref.directory)&&service.list().some(t=>held(t)&&!['failed','paused'].includes(t.stage)))
      throw new Error('传输期间不能更换缓存目录');
    if(pref.directory&&(!path.isAbsolute(pref.directory)||path.parse(pref.directory).root===path.resolve(pref.directory)))
      throw new Error('请使用本机独立缓存目录');
    if(pref.directory)ctx.settings.set('localCacheVolumeDir',path.resolve(pref.directory));
    if(pref.maxMBps!==undefined)ctx.settings.set('maxMBps',pref.maxMBps);
    if(pref.mode)ctx.settings.set('cacheMode',pref.mode);
    ctx.events.emit({type:'storage.cache.changed'});
    return {ok:true,mode:readStorageSettings(ctx).cacheMode,maxMBps:readStorageSettings(ctx).maxMBps};
  });
  api('POST','/cache/purge-corrupt',async r=>{
    const {keys}=z.object({keys:z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(500)}).strict().parse(r.body);
    const known=await cache.status(r.signal);
    const removed:string[]=[],retained:string[]=[];
    for(const key of new Set(keys)){
      if(!known.entries.some(e=>e.key===key&&!e.valid)){retained.push(key);continue;}
      try{(await cache.evict(key,true,r.signal)?removed:retained).push(key);}
      catch{r.signal.throwIfAborted();retained.push(key);}
    }
    return {ok:true,removed,retained};
  });
}
