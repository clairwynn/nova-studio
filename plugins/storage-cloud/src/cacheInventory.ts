import fs from 'node:fs/promises';
import path from 'node:path';
import { CACHE_COMPLETE_FILENAME,CACHE_INDEX_FILENAME,CACHE_MODELS_DIRNAME,CacheCompleteMarkerSchema,CacheIndexRecordSchema,
  buildCachedModelDetail,buildInvalidCachedModelDetail,isValidCacheKey,validateCacheMarkerData,
  type CacheIndexRecord,type CacheVolumeSummary,type CachedModelDetail } from './cacheTypes.js';

const maxMetadata=16*1024**2;
async function status(file:string){
  try{return await fs.lstat(file);}catch{return null;}
}
function record(value:unknown):Record<string,unknown>{
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
}
async function read(file:string):Promise<unknown>{
  const stat=await status(file);
  if(!stat?.isFile()||stat.isSymbolicLink()||!stat.size||stat.size>maxMetadata)return undefined;
  const handle=await fs.open(file,'r');
  try{
    const now=await handle.stat();
    if(!now.isFile()||now.size!==stat.size||now.ino!==stat.ino||now.dev!==stat.dev)return undefined;
    const input=Buffer.alloc(stat.size),result=await handle.read(input,0,input.length,0);
    return result.bytesRead===input.length?JSON.parse(input.toString('utf8')) as unknown:undefined;
  }catch{return undefined;}finally{await handle.close();}
}
async function safeSize(root:string,relative:string){
  const segments=relative.split('/');
  let current=root;
  for(const [i,segment] of segments.entries()){
    current=path.join(current,segment);
    const stat=await status(current);
    if(!stat||stat.isSymbolicLink())return undefined;
    if(i===segments.length-1)return stat.isFile()?stat.size:undefined;
    if(!stat.isDirectory())return undefined;
  }
  return undefined;
}

export async function inspectMetadata(cacheRoot:string):Promise<CacheVolumeSummary>{
  const root=path.resolve(cacheRoot);
  const models=path.join(root,CACHE_MODELS_DIRNAME);
  const empty:CacheVolumeSummary={cacheRoot:root,mounted:false,entries:[],entryCount:0,invalidCount:0,totalBytes:0};
  const [base,modelDir]=await Promise.all([status(root),status(models)]);
  if(!base?.isDirectory()||base.isSymbolicLink()||modelDir&&(!modelDir.isDirectory()||modelDir.isSymbolicLink()))return empty;
  const [rawIndex,listed]=await Promise.all([
    read(path.join(root,CACHE_INDEX_FILENAME)).catch(()=>undefined),
    modelDir?fs.readdir(models).catch(()=>[]):[],
  ]);
  const index=new Map<string,CacheIndexRecord>();
  for(const [key,val] of Object.entries(record(record(rawIndex).entries))){
    if(!isValidCacheKey(key))continue;
    const entry=CacheIndexRecordSchema.safeParse(val);
    if(entry.success&&entry.data.key===key)index.set(key,entry.data);
  }
  const keys=[...new Set([...listed.filter(isValidCacheKey),...index.keys()])];
  let cursor=0;
  const entries:CachedModelDetail[]=[];
  async function worker(){
    for(;;){
      const key=keys[cursor++];
      if(!key)return;
      const entryDir=path.join(models,key),metadata=index.get(key);
      let reason='缓存条目目录不存在或为非法软链接';
      try{
        const entryStat=await status(entryDir);
        if(entryStat?.isDirectory()&&!entryStat.isSymbolicLink()){
          const parsed=CacheCompleteMarkerSchema.safeParse(await read(path.join(entryDir,CACHE_COMPLETE_FILENAME)));
          reason='缺少有效缓存完成标记';
          if(parsed.success){
            const marker=parsed.data;
            reason=validateCacheMarkerData(marker,key)??'';
            if(!reason)for(const file of marker.files){
              if(await safeSize(entryDir,file.relPath)!==file.bytes){
                reason='缓存文件大小或路径不一致：'+file.relPath;
                break;
              }
            }
            if(!reason){
              entries.push(buildCachedModelDetail(marker,entryDir,marker.bytes,marker.files.length,metadata));
              continue;
            }
          }
        }
      }catch{reason='无法读取缓存元数据';}
      entries.push(buildInvalidCachedModelDetail(key,entryDir,reason,metadata));
    }
  }
  await Promise.all(Array.from({length:Math.min(keys.length,4)},worker));
  entries.sort((a,b)=>(b.lastHitAt??b.updatedAt)-(a.lastHitAt??a.updatedAt)||a.key.localeCompare(b.key));
  const valid=entries.filter(item=>item.valid);
  return {cacheRoot:root,mounted:true,entries,entryCount:valid.length,invalidCount:entries.length-valid.length,
    totalBytes:valid.reduce((bytes,item)=>bytes+item.sizeBytes,0),
    lastHitAt:valid.reduce((hit,item)=>Math.max(hit,item.lastHitAt??0),0)||undefined};
}

export function localInventory(){
  let latest:{root:string;until:number;result:CacheVolumeSummary}|undefined;
  let pending:{root:string;work:Promise<CacheVolumeSummary>}|undefined;
  return {
    invalidate(){latest=undefined;pending=undefined;},
    async read(root:string){
      if(latest?.root===root&&latest.until>Date.now())return latest.result;
      if(pending?.root===root)return pending.work;
      const work=inspectMetadata(root);
      pending={root,work};
      try{
        const result=await work;
        if(pending?.work===work)latest={root,until:Date.now()+3000,result};
        return result;
      }finally{if(pending?.work===work)pending=undefined;}
    },
  };
}

// Share the ordinary inventory promise with the first reader. Never prefetch a
// session, network share or weight body. Changes during a read coalesce into
// at most one follow-up for the latest configured directory.
export function prepareLocalInventory(currentRoot:()=>string,read:(root:string)=>Promise<unknown>){
  let closed=false,queued=false,working=false;
  async function drain(){
    try{
      while(queued&&!closed){
        queued=false;
        try{
          const root=currentRoot();
          if(root&&path.isAbsolute(root)&&!/^[/\\]{2}/.test(root))await read(root);
        }catch{ /* A failed prefetch must not replace the normal request's error handling. */ }
      }
    }finally{working=false;}
  }
  function schedule(){
    if(closed)return;
    queued=true;
    if(working)return;
    working=true;
    queueMicrotask(()=>{void drain();});
  }
  return {schedule,dispose(){closed=true;queued=false;}};
}
