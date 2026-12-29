import fs from 'node:fs';
import path from 'node:path';
import type { DatasetMedia } from '@stelaxis/plugin-sdk';
import { pairInfo, stem } from './albumIndex.js';
import { checksum, token } from './albumPaths.js';
import { walkDatasetFiles } from './utils.js';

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
  function caption(bytes:string){
    try{const info=fs.lstatSync(path.join(dir,bytes));return info.isFile()&&info.size>0;}
    catch{return false;}
  }
  for(const file of files.images){
    const pair=pairInfo(file.filename), group=pair&&groups.get(pair.key);
    const complete=pair&&group?.left===1&&group.right===1;
    if(complete&&pair.side==='right')continue;
    count++;
    kinds.add(complete?'pair':'image');
    const label=complete?pair.caption:stem(file.filename)+'.txt';
    if(pair&&!complete||!caption(label)&&!(complete&&pair.alternate&&caption(pair.alternate)))needsReview=true;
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

export function invalidateOverview(dir?:string){
  if(!dir)summaries.clear();
  else{
    try{summaries.delete(fs.realpathSync.native(dir));}catch{summaries.delete(path.resolve(dir));}
  }
}
