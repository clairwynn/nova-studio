import fs from 'node:fs';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {z} from 'zod';
import {redactManifestText,type PluginContext,type PluginHttpRequest,type PluginRouteDefinition} from '@stelaxis/plugin-sdk';
import {createFleet,reviewId,v3,type Fleet,type FleetDeps} from './fleet.js';
import {launchPlan,sources} from './launchPlan.js';
import {indexModels,updateNodeMap} from './workflowInspection.js';
import {commonPython,invoke,sha} from './remote.js';
import {HotRequest} from './hotInstall.js';
import type {ComfyPresetStore} from './comfyPresets.js';

const empty=z.object({}).strict();
const id=(req:PluginHttpRequest)=>z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/).parse(req.params.id);
const mime:Record<string,string>={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp',
  '.mp4':'video/mp4','.webm':'video/webm'};
export function registerFleet(ctx:PluginContext,store:ComfyPresetStore,deps:FleetDeps):Fleet{
  const fleet=createFleet(ctx,store,deps);
  const route=(method:PluginRouteDefinition['method'],path:string,handler:(r:PluginHttpRequest)=>unknown)=>{
    ctx.registerRoute({method,path,async handler(r){
      try{
        r.signal?.throwIfAborted();
        return {status:200,body:await handler(r)};
      }catch(e){
        const message=e instanceof z.ZodError?'请求字段无效':e instanceof Error?redactManifestText(e.message).slice(0,540):'请求失败';
        return {status:e instanceof z.ZodError?400:409,body:{ok:false,error:message}};
      }
    }});
  };
  function record(r:PluginHttpRequest){
    const item=ctx.runs.getRun(id(r));
    if(!item||item.pluginId!==ctx.pluginId||!v3(item)||item.legacyReadOnly)throw new Error('此记录无法用于实例操作');
    return item;
  }
  route('GET','/model-sources',async()=>{
    const rows=await ctx.registry.getStorageProvider()?.listModelSources?.()??[];
    return {sources:rows.map(({id,identity,name,category})=>({id,identity,name,category}))};
  });
  route('POST','/instances/:id/open-folder',async r=>{
    const {hash}=z.object({hash:sha}).strict().parse(r.body);
    const target=fleet.get(id(r)).backup?.preview(hash);
    if(!target||!mime[path.extname(target).toLowerCase()])throw new Error('找不到已回传的作品');
    if(process.env.STELAXIS_DISABLE_OS_OPEN==='1')throw new Error('当前环境禁用打开目录');
    const bin=process.platform==='win32'?path.join(process.env.SystemRoot||'C:/Windows','explorer.exe'):
      process.platform==='darwin'?'open':'xdg-open';
    await new Promise<void>((resolve,reject)=>{
      const p=spawn(bin,[path.dirname(target)],{shell:false,windowsHide:true,stdio:'ignore'});
      p.once('error',()=>reject(new Error('无法打开目录')));
      p.once('spawn',()=>{p.unref();resolve();});
    });
    return {ok:true};
  });
  route('GET','/local-models',async r=>{
    const {root}=sources(ctx,deps.installationsJsonPath);
    const models=await indexModels(root,r.query.hash==='1',r.signal);
    return {root,models:[...models.values()].map(x=>x.item)};
  });
  route('POST','/node-map/update',r=>{empty.parse(r.body);return updateNodeMap(ctx,r.signal);});
  route('POST','/workflow-inspect',async r=>{
    const p=await launchPlan(ctx,store,r.body,r.signal,deps.installationsJsonPath);
    return {report:p.report,unknown:p.unknown,missing:p.missing,preflightId:reviewId(p),disk:p.disk,
      mode:p.cacheMode,lockId:p.lockId,nodes:p.plan.nodes};
  });
  route('GET','/snapshots',()=>({snapshots:fleet.env.list().map(s=>({
    lock:s.lock,created:s.created,mode:s.mode,commit:s.environment.commit,bytes:s.archive?.bytes,packages:s.environment.packages.length,
  })),mode:fleet.env.mode()}));
  route('POST','/launch',r=>fleet.launch(r.body,r.signal));
  route('GET','/instances',()=>({instances:fleet.list(),cacheMode:fleet.env.mode()}));
  route('GET','/instances/:id/logs',r=>({lines:ctx.runs.listLogs(record(r).id,{tail:true,limit:400}).map(l=>({
    seq:l.seq,level:l.level,message:redactManifestText(l.message).slice(0,2400),
  }))}));
  route('POST','/instances/:id/hot-install',r=>fleet.install(id(r),HotRequest.parse(r.body)));
  route('POST','/instances/:id/preset',r=>{
    const current=record(r);
    const v=z.object({id:z.string().min(2).max(48),name:z.string().trim().min(1).max(80)}).strict().parse(r.body);
    const base=store.get(String(current.config.presetId));
    if(!base||current.status!=='running')throw new Error('请先完成部署校验');
    return fleet.env.saveAs(store,base,v.id,v.name,sha.parse(current.config.__envLock));
  });
  route('POST','/instances/:id/confirm-drive',r=>{
    empty.parse(r.body??{});
    const slot=fleet.get(id(r));
    const result=slot.runner.confirmDrive(slot.runId);
    if(result.status!==200)throw new Error('此实例不在等待授权');
    return result.body;
  });
  route('POST','/instances/:id/backup',async r=>{
    const slot=fleet.get(id(r)),{inspect}=z.object({inspect:z.boolean().optional()}).strict().parse(r.body??{});
    await fleet.confirmLive(slot);
    if(!slot.backup)throw new Error('备份服务正在准备');
    if(inspect){await slot.backup.refresh();return slot.backup.status();}
    return slot.backup.backup();
  });
  route('POST','/instances/:id/cleanup-disk',async r=>{
    const slot=fleet.get(id(r)),io=await fleet.confirmLive(slot);
    const {keys}=z.object({keys:z.array(sha).min(1).max(80).optional()}).strict().parse(r.body);
    const storage=ctx.registry.getStorageProvider();
    if(!storage?.listSessionCache||!storage.evictSessionCache)throw new Error('请启用模型与存储');
    const idle=async()=>{
      const program=commonPython+"\nq=local('queue')\nfinish(dict(idle=q.get('queue_running')==[] and q.get('queue_pending')==[]))";
      const state=await invoke(io,'cleanup-idle',program,{},z.object({idle:z.boolean()}),15000);
      if(!state.idle)throw new Error('出图队列仍有任务，请等队列空闲后再清理');
    };
    await idle();
    const entries=await storage.listSessionCache(io.session,r.signal);
    if(!keys)return {entries};
    const removed:string[]=[];
    for(const key of new Set(keys)){
      if(!entries.some(e=>e.key===key))continue;
      await fleet.confirmLive(slot);
      slot.busy=true;
      try{
        await idle();
        if(await storage.evictSessionCache(io.session,key,AbortSignal.any([r.signal,io.signal])))removed.push(key);
      }finally{slot.busy=false;}
    }
    return {removed};
  });
  route('POST','/instances/:id/stop',r=>{
    const {action}=z.object({action:z.enum(['cancel','backup','discard','disconnect'])}).strict().parse(r.body);
    return fleet.stop(id(r),action);
  });
  route('POST','/instances/:id/relaunch',r=>{
    const old=record(r);
    empty.parse(r.body??{});
    if(old.status!=='failed')throw new Error('仅能重建已失败的实例');
    const options=old.config.__comfyOptions;
    return fleet.launch({...old.config,...(options&&typeof options==='object'?options:{}),preflightId:undefined,
      reuseSession:undefined,requireVisibleSession:false,idempotencyKey:undefined,lockId:old.config.__envLock},r.signal,old);
  });
  ctx.registerRoute({method:'GET',path:'/instances/:id/preview/:hash',handler:r=>{
    try{
      const file=fleet.get(id(r)).backup?.preview(sha.parse(r.params.hash));
      if(!file||!mime[path.extname(file).toLowerCase()])throw new Error();
      return {headers:{'Content-Type':mime[path.extname(file).toLowerCase()]!,'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff'},body:fs.createReadStream(file)};
    }catch{return {status:404,body:{ok:false,error:'回传文件不可用'}};}
  }});
  return fleet;
}
