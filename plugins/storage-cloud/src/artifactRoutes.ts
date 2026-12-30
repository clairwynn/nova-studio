import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {PluginContext} from '@stelaxis/plugin-sdk';
import {z} from 'zod';
import type {Catalog} from './artifacts.js';
import {safeRoutes} from './storageRoutesV3.js';

const id=z.string().regex(/^[a-f0-9]{64}$/);
const empty=z.object({}).strict();
const mime:Record<string,string>={'.jpeg':'image/jpeg','.jpg':'image/jpeg','.png':'image/png','.webp':'image/webp',
  '.webm':'video/webm','.mp4':'video/mp4'};
function openDir(folder:string){
  if(process.env.STELAXIS_DISABLE_OS_OPEN==='1')throw new Error('当前环境已禁用打开目录');
  const binary=process.platform==='win32'?path.join(process.env.SystemRoot??'C:\\Windows','explorer.exe'):
    process.platform==='darwin'?'open':'xdg-open';
  return new Promise<void>((resolve,reject)=>{
    const p=spawn(binary,[folder],{shell:false,windowsHide:true,stdio:'ignore'});
    p.once('error',()=>reject(new Error('无法打开本机目录')));
    p.once('spawn',()=>{p.unref();resolve();});
  });
}
export function registerArtifacts(ctx:PluginContext,items:Catalog){
  const api=safeRoutes(ctx);
  api('GET','/artifacts',async r=>{
    const {kind,q,starred,offset,limit}=z.object({kind:z.enum(['weight','comfy_output']).optional(),
      q:z.string().max(240).optional(),starred:z.enum(['true','false']).optional(),
      offset:z.coerce.number().int().nonnegative().max(100000).default(0),limit:z.coerce.number().int().min(1).max(100).optional()}).parse(r.query);
    const rows=await items.list({kind,query:q,starred:starred===undefined?undefined:starred==='true'},r.signal,limit!==undefined);
    const port=ctx.registry.getComfyWorkload?.();
    const instances=port?await port.listActiveInstances():[];
    return {ok:true,artifacts:limit===undefined?rows:rows.slice(offset,offset+limit),total:rows.length,instances:instances.map(i=>({id:i.instanceId,name:i.sessionName}))};
  });
  api('GET','/artifacts/:id/manifest',async r=>({ok:true,manifest:await items.readVerified(id.parse(r.params.id),r.signal)}));
  api('PATCH','/artifacts/:id/meta',r=>{
    const patch=z.object({starred:z.boolean().optional(),note:z.string().trim().max(360).optional()}).strict().parse(r.body);
    return {ok:true,...items.annotate(id.parse(r.params.id),patch)};
  });
  api('POST','/artifacts/:id/open-folder',async r=>{
    empty.parse(r.body??{});
    await openDir(path.dirname(items.get(id.parse(r.params.id)).localPath));
    return {ok:true};
  });
  api('POST','/artifacts/:id/push-comfy',r=>{
    const body=z.object({instanceId:z.string().min(1),onConflict:z.enum(['skip','rename'])}).strict().parse(r.body);
    return items.push(id.parse(r.params.id),body.instanceId,body.onConflict);
  });
  api('DELETE','/artifacts/:id',async r=>{
    empty.parse(r.body??{});
    return {ok:await items.remove(id.parse(r.params.id))};
  });
  ctx.registerRoute({method:'GET',path:'/artifacts/:id/preview',handler:r=>{
    try{
      const file=items.preview(id.parse(r.params.id));
      return {headers:{'Content-Type':mime[path.extname(file).toLowerCase()]!,'Cache-Control':'private, no-store',
        'X-Content-Type-Options':'nosniff'},body:fs.createReadStream(file)};
    }catch{return {status:404,body:{ok:false,code:'NOT_FOUND',message:'无可用预览'}};}
  }});
  ctx.subscriptions.push(ctx.events.on('train.artifact.delivered',()=>ctx.events.emit({type:'storage.artifact.changed'})));
}
