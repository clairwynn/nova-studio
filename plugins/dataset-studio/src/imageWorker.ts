import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import type { ImageTask, ImageResult } from './imageWorkerTasks.js';

const marker='stelaxis.dataset-studio.image.v1';

export function serveImageWorker(execute:(input:ImageTask)=>Promise<ImageResult>){
  if(isMainThread||workerData?.marker!==marker||!parentPort)return;
  const port=parentPort;
  port.on('message',async (input:ImageTask)=>{
    try{
      const result=await execute(input);
      port.postMessage({result});
    }catch(error){
      port.postMessage({error:error instanceof Error&&typeof (error as NodeJS.ErrnoException).code!=='string'?
        error.message:'无法读取或处理素材'});
    }
  });
}

let worker:Worker|undefined;
let generation=0;
let running:Promise<unknown>=Promise.resolve();
let expiry:ReturnType<typeof setTimeout>|undefined;
function spawn(){
  const location=new URL(import.meta.url);
  const data={marker,source:location.href};
  if(!location.pathname.endsWith('.ts'))return new Worker(location,{workerData:data});
  const tsx=createRequire(import.meta.url).resolve('tsx/esm/api');
  return new Worker('const {workerData}=require("node:worker_threads");import(workerData.tsx).then(m=>m.tsImport(workerData.source,workerData.tsx));',
    {eval:true,workerData:{marker,source:new URL('./imageWorkerEntry.ts',location).href,tsx:pathToFileURL(tsx).href}});
}
export function stopImageWorker(){
  clearTimeout(expiry);
  generation++;
  const active=worker;
  worker=undefined;
  return active?.terminate();
}

function submit(input:ImageTask){
  const active=worker??=spawn();
  clearTimeout(expiry);
  return new Promise<ImageResult>((resolve,reject)=>{
    const deadline=setTimeout(()=>fail(new Error('图像处理超时')),45_000);
    deadline.unref();
    const exit=()=>fail(new Error('图像处理进程已退出'));
    function cleanup(){
      clearTimeout(deadline);
      active.off('message',response);
      active.off('error',fail);
      active.off('exit',exit);
    }
    function fail(error:Error){
      cleanup();
      if(worker===active)void stopImageWorker();
      reject(error);
    }
    function response(message:{result?:ImageResult;error?:string}){
      cleanup();
      active.unref();
      expiry=setTimeout(()=>void stopImageWorker(),30_000);
      expiry.unref();
      if(message.result)resolve(message.result);
      else reject(new Error(message.error??'图像处理失败'));
    }
    active.ref();
    active.once('message',response);
    active.once('error',fail);
    active.once('exit',exit);
    active.postMessage(input);
  });
}

export function runImageTask(input:ImageTask){
  const issued=generation;
  const next=running.then(()=>{
    if(issued!==generation)throw new Error('图像处理已停止');
    return submit(input);
  });
  running=next.catch(()=>{});
  return next;
}
