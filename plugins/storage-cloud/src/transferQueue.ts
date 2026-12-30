import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {ModelAssetSourceSchema,type ComputeSession,type DownloadTaskAction,type PluginContext} from '@stelaxis/plugin-sdk';
import {sanitizeSecretText} from './urlGuard.js';

export function saveAtomic(file:string,value:unknown){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const part=path.join(path.dirname(file),'.'+randomUUID()+'.part');
  try{
    fs.writeFileSync(part,JSON.stringify(value),{flag:'wx',mode:0o600,flush:true,encoding:'utf8'});
    fs.renameSync(part,file);
  }finally{fs.rmSync(part,{force:true});}
}
const text=z.string().min(1).max(3072),sha=z.string().regex(/^[a-f0-9]{64}$/);
const anchor=z.object({sessionId:text,providerId:text,identity:sha}).strict();
const receive=z.object({kind:z.literal('return'),source:text,local:text,
  expected:z.object({bytes:z.number().safe().positive().int(),sha256:sha})}).strict();
const upload=z.object({kind:z.literal('upload'),local:text,target:text,expected:sha.optional(),cache:z.boolean().optional()}).strict();
const download=z.object({kind:z.literal('download'),assets:z.array(ModelAssetSourceSchema).min(1).max(64),
  sourceIds:z.array(text).optional(),target:text,preferMirror:z.boolean().optional(),cache:z.boolean().optional(),forceRefresh:z.boolean().optional()}).strict();
export const Input=z.object({anchor,plan:z.discriminatedUnion('kind',[upload,download,receive]),label:text,role:text}).strict();
const stage=z.enum(['queued','checking_cache','transferring','verifying','paused','failed','completed','cancelled']);
const row=Input.extend({id:z.string().uuid(),stage,done:z.number().nonnegative(),total:z.number().nonnegative(),
  speed:z.number().nonnegative(),cacheHit:z.boolean(),transferMode:z.enum(['stream','segments']).optional(),error:z.string().max(480).optional(),created:z.number(),updated:z.number()});
export type Transfer=z.output<typeof row>;
export type Request=z.input<typeof Input>;
export type Meter=Pick<Transfer,'done'|'total'>&Partial<Pick<Transfer,'stage'|'speed'|'cacheHit'|'transferMode'>>;
export type Worker=(task:Transfer,signal:AbortSignal,progress:(patch:Meter)=>void)=>Promise<unknown>;
export function sessionAnchor(session:ComputeSession){
  return {sessionId:session.id,providerId:session.providerId,
    identity:createHash('sha256').update(JSON.stringify([session.id,session.accountId,session.name,
      session.endpoint,session.startedAt,session.providerId])).digest('hex')};
}
export const inProgress=(item:Transfer)=>['checking_cache','transferring','verifying'].includes(item.stage);
export const held=(item:Transfer)=>!['completed','cancelled'].includes(item.stage);
type Binding={worker:Worker;external?:AbortSignal;release:()=>void;resolve:(value:unknown)=>void;reject:(e:Error)=>void};

export function transferQueue(ctx:PluginContext,worker:Worker){
  const file=path.join(ctx.dataDir,'transfers.json');
  const data:Transfer[]=[];
  const attached=new Map<string,Binding>();
  let stopped=false,writing=false,cleaning=false;
  let running:{task:Transfer;ctrl:AbortController;settled:Promise<void>}|undefined;
  if(fs.existsSync(file)){
    const info=fs.lstatSync(file);
    if(!info.isFile()||info.size>32*1024**2)throw new Error('传输记录无效');
    const saved=z.array(row).max(2000).parse(JSON.parse(fs.readFileSync(file,'utf8')));
    for(const entry of saved){
      if(inProgress(entry)||entry.stage==='queued')Object.assign(entry,{stage:'paused',speed:0,error:'应用已重启，继续前将重新核对会话'});
      data.push(entry);
    }
  }
  function emit(){
    if(stopped)return;
    ctx.events.emit({type:'storage.queue.updated',activeCount:data.filter(inProgress).length,
      queuedCount:data.filter(t=>t.stage==='queued').length});
  }
  function persist(){
    if(writing)throw new Error('正在更新传输记录');
    writing=true;
    try{saveAtomic(file,data);}finally{writing=false;}
    emit();
  }
  function finish(task:Transfer,result?:unknown){
    const binding=attached.get(task.id);
    if(!binding)return;
    binding.release();attached.delete(task.id);
    if(task.stage==='completed')binding.resolve(result);
    else binding.reject(new Error(task.error||'传输已取消'));
  }
  async function dispatch(task:Transfer,ctrl:AbortController){
    let result:unknown;
    const start=Date.now();
    let last=0;
    try{
      ctrl.signal.throwIfAborted();
      task.stage='checking_cache';task.error=undefined;task.updated=start;task.cacheHit=false;task.transferMode=undefined;task.done=0;
      persist();
      const binding=attached.get(task.id);
      ctrl.signal.throwIfAborted();
      result=await (binding?.worker??worker)(task,ctrl.signal,patch=>{
        if(ctrl.signal.aborted||stopped||!inProgress(task))return;
        const now=Date.now();
        Object.assign(task,{stage:'transferring',speed:patch.done*1000/Math.max(1,now-start),...patch,updated:now});
        if(now-last>150||patch.done===patch.total){
          last=now;
          ctx.events.emit({type:'storage.download.progress',progress:{taskId:task.id,assetRole:task.role,
            sourceLabel:task.label+(task.transferMode==='stream'?' · 单线程流式':''),downloadedBytes:task.done,totalBytes:task.total,speedBytesPerSec:task.speed,
            cacheHit:task.cacheHit,stage:task.stage==='verifying'?'verifying':'downloading'}});
        }
      });
      if(!ctrl.signal.aborted){
        task.stage='completed';
        task.done=task.total=task.done||task.total;
      }
    }catch(e){
      if(!ctrl.signal.aborted){
        task.stage='failed';
        task.error=sanitizeSecretText(e instanceof Error?e.message:'传输失败').slice(0,440);
      }
    }finally{
      task.updated=Date.now();task.speed=0;
      if(!stopped)ctx.events.emit({type:'storage.download.progress',progress:{
        taskId:task.id,assetRole:task.role,sourceLabel:task.label,downloadedBytes:task.done,totalBytes:task.total,
        speedBytesPerSec:0,cacheHit:task.cacheHit,stage:task.stage==='completed'?'done':'failed',
      }});
      try{persist();}
      catch{task.stage='failed';task.error='无法保存传输结果，请先核对目标文件';}
      if(task.stage!=='paused'||stopped)finish(task,result);
      running=undefined;
      pump();
    }
  }
  function pump(){
    if(stopped||running||cleaning)return;
    const task=data.find(t=>t.stage==='queued');
    if(!task)return;
    const ctrl=new AbortController();
    running={task,ctrl,settled:Promise.resolve().then(()=>dispatch(task,ctrl))};
  }
  function add(input:Request,binding?:Binding){
    if(stopped)throw new Error('传输插件已停用');
    const task=row.parse({...Input.parse(input),id:randomUUID(),created:Date.now(),updated:Date.now(),
      stage:'queued',speed:0,done:0,total:0,cacheHit:false});
    if(data.length>=400){
      const drop=data.findIndex(t=>!held(t));
      if(drop>=0)data.splice(drop,1);
      else throw new Error('传输队列已满，请先清理失败或暂停的任务');
    }
    data.push(task);
    if(binding)attached.set(task.id,binding);
    try{persist();}
    catch(e){data.pop();attached.delete(task.id);throw e;}
    pump();return task.id;
  }
  async function control(id:string,action:DownloadTaskAction){
    if(stopped)return false;
    const t=data.find(v=>v.id===id);
    if(!t)return false;
    if(action==='cancel'||action==='pause'){
      if(!held(t)||action==='pause'&&!inProgress(t)&&t.stage!=='queued')return false;
      t.stage=action==='pause'?'paused':'cancelled';t.updated=Date.now();t.speed=0;
      if(running?.task===t){
        const old=running;
        old.ctrl.abort();
        await old.settled;
      }else if(action==='cancel')finish(t);
    }else{
      if(running?.task===t||t.stage!==(action==='retry'?'failed':'paused'))return false;
      t.stage='queued';t.error=undefined;
    }
    persist();pump();return true;
  }
  function track<T>(input:Request,run:Worker,signal?:AbortSignal):Promise<T>{
    return new Promise((resolve,reject)=>{
      signal?.throwIfAborted();
      const cancel=()=>{void control(id,'cancel').catch(()=>reject(new Error('无法保存中止状态')));};
      const id=add(input,{worker:run,external:signal,release:()=>signal?.removeEventListener('abort',cancel),
        resolve:v=>resolve(v as T),reject});
      signal?.addEventListener('abort',cancel,{once:true});
      if(signal?.aborted)cancel();
    });
  }
  ctx.subscriptions.push({async dispose(){
    stopped=true;
    if(running){const old=running;old.task.stage='paused';old.ctrl.abort();await old.settled;}
    for(const t of data){if(t.stage==='queued')t.stage='paused';finish(t);}
    if(data.length)persist();
  }});
  async function clean<T>(work:()=>Promise<T>){
    if(stopped||running||cleaning)throw new Error('有传输或清理正在进行，请稍后再清理');
    cleaning=true;
    try{return await work();}
    finally{cleaning=false;pump();}
  }
  return {add,track,control,clean,list:()=>structuredClone(data)};
}
