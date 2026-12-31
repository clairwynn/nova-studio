import fs from 'node:fs';
import path from 'node:path';
import type { DatasetMedia } from '@stelaxis/plugin-sdk';
import { albumReader, pairInfo, stem } from './albumIndex.js';
import { checksum, token } from './albumPaths.js';
import { walkDatasetFilesAsync } from './captionIoAsync.js';
import { walkDatasetFiles, type WalkDatasetResult } from './utils.js';

const summaries=new Map<string,{expires:number;rootToken:string;value:ReturnType<typeof collect>}>();
function collect(dir:string){
  const files=walkDatasetFiles(dir);
  const kinds=new Set<DatasetMedia['kind']>();
  let needsReview=files.truncatedByDepth, count=0;
  const groups=new Map<string,{left:number;right:number}>();
  for(const file of files.images){
    const info=pairInfo(file.filename);
    if(!info)continue;
    const group=groups.get(info.key)??{left:0,right:0};
    group[info.side]++;
    groups.set(info.key,group);
  }
  function caption(key:string,alternate?:string):boolean{
    try{const info=fs.lstatSync(path.join(dir,key));return info.isFile()&&info.size>0;}
    catch(error){return !!alternate&&(error as NodeJS.ErrnoException).code==='ENOENT'&&caption(alternate);}
  }
  for(const file of files.images){
    const pair=pairInfo(file.filename), group=pair&&groups.get(pair.key);
    const complete=pair&&group?.left===1&&group.right===1;
    if(complete&&pair.side==='right')continue;
    count++;
    kinds.add(complete?'pair':'image');
    const label=complete?pair.caption:stem(file.filename)+'.txt';
    if(pair&&!complete||!caption(label,complete?pair.alternate:undefined))needsReview=true;
  }
  for(const file of files.videos){
    count++;kinds.add('video');
    if(!caption(stem(file.filename)+'.txt'))needsReview=true;
  }
  const cover=files.images[0]??files.videos[0];
  return {fileCount:files.totalFiles,totalBytes:files.totalBytes,imageCount:files.images.length,
    cover:cover?.filename,coverRevision:cover?checksum(Buffer.from(files.signature)).slice(0,24):undefined,
    count,kinds:[...kinds],needsReview};
}

export function albumOverview(dir:string){
  const key=fs.realpathSync.native(dir);
  const rootToken=token(key);
  const cached=summaries.get(key);
  if(cached&&cached.rootToken===rootToken&&cached.expires>Date.now())return cached.value;
  const value=collect(key);
  summaries.delete(key);
  summaries.set(key,{expires:Date.now()+2000,rootToken,value});
  while(summaries.size>64)summaries.delete(summaries.keys().next().value!);
  return value;
}

async function collectAsync(dir:string){
  // Reuse the directory walk's validated sizes instead of statting each caption again.
  const normalize=(key:string)=>process.platform==='win32'?key.toLowerCase():key;
  const captions=new Map<string,number>();
  const files:WalkDatasetResult=await walkDatasetFilesAsync(dir,undefined,(key,bytes)=>{
    if(/\.txt$/i.test(key))captions.set(normalize(key),bytes);
  },true);
  const kinds=new Set<DatasetMedia['kind']>();
  let needsReview=files.truncatedByDepth, count=0;
  const groups=new Map<string,{left:number;right:number}>();
  for(const file of files.images){
    const info=pairInfo(file.filename);
    if(!info)continue;
    const group=groups.get(info.key)??{left:0,right:0};
    group[info.side]++;
    groups.set(info.key,group);
  }
  const caption=(key:string)=>captions.get(normalize(key));
  for(const file of files.images){
    const pair=pairInfo(file.filename), group=pair&&groups.get(pair.key);
    const complete=pair&&group?.left===1&&group.right===1;
    if(complete&&pair.side==='right')continue;
    count++;
    kinds.add(complete?'pair':'image');
    const label=complete?pair.caption:stem(file.filename)+'.txt';
    const bytes=caption(label);
    if(pair&&!complete||bytes===0)needsReview=true;
    if(bytes===undefined){
      if(!complete||!pair.alternate||!caption(pair.alternate))needsReview=true;
      else{
        // An unreadable or linked canonical caption is not a missing caption.
        try{await fs.promises.lstat(path.join(dir,label));needsReview=true;}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')needsReview=true;}
      }
    }
  }
  for(const file of files.videos){
    count++;kinds.add('video');
    if(!caption(stem(file.filename)+'.txt'))needsReview=true;
  }
  const cover=files.images[0]??files.videos[0];
  return {fileCount:files.totalFiles,totalBytes:files.totalBytes,imageCount:files.images.length,
    cover:cover?.filename,coverRevision:cover?checksum(Buffer.from(files.signature)).slice(0,24):undefined,
    count,kinds:[...kinds],needsReview};
}

export async function albumOverviewAsync(dir:string){
  const key=await fs.promises.realpath(dir);
  const rootToken=token(key);
  const indexed=albumReader.overview(key,rootToken);
  if(indexed)return indexed;
  const cached=summaries.get(key);
  if(cached&&cached.rootToken===rootToken&&cached.expires>Date.now())return cached.value;
  const value=await collectAsync(key);
  summaries.delete(key);
  summaries.set(key,{expires:Date.now()+2000,rootToken,value});
  while(summaries.size>64)summaries.delete(summaries.keys().next().value!);
  return value;
}

export function invalidateOverview(dir?:string, resolved=false){
  if(!dir)summaries.clear();
  else if(resolved)summaries.delete(dir);
  else{
    try{summaries.delete(fs.realpathSync.native(dir));}catch{summaries.delete(path.resolve(dir));}
  }
}
