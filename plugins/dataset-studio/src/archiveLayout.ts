import fs from 'node:fs';
import path from 'node:path';
import { pairInfo,stem } from './albumIndex.js';
import { IMAGE_EXTS } from './pathSafety.js';
import type { ArchiveDocuments,ArchiveGroupPreview } from './archiveImportTypes.js';

export interface ArchiveFile { key:string; location:string; }
const videos=new Set(['.mp4','.mov','.webm']);
const normalized=(key:string)=>key.normalize('NFC').toLowerCase();
const notes='_导入说明';

function visible(key:string){
  const parts=key.split('/');
  return parts.every((part,i)=>!part.startsWith('.')&&(!part.startsWith('_')||i===parts.length-1));
}
export const isMedia=(file:ArchiveFile)=>visible(file.key)&&
  (IMAGE_EXTS.has(path.extname(file.key).toLowerCase())||videos.has(path.extname(file.key).toLowerCase()));
export const isChildZip=(file:ArchiveFile)=>visible(file.key)&&/\.zip$/i.test(file.key);

export async function walkArchive(root:string,signal?:AbortSignal){
  const files:ArchiveFile[]=[];
  async function walk(dir:string,prefix:string,depth:number){
    signal?.throwIfAborted();
    if(depth>29)throw new Error('压缩包目录层级过深');
    const entries=await fs.promises.readdir(dir,{withFileTypes:true});
    entries.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
    for(const entry of entries){
      signal?.throwIfAborted();
      const location=path.join(dir,entry.name),key=prefix+entry.name;
      if(entry.isDirectory())await walk(location,key+'/',depth+1);
      else if(entry.isFile())files.push({key,location});
      else throw new Error('压缩包含非普通文件');
    }
  }
  await walk(root,'',0);
  return files;
}

export function describeDocuments(files:ArchiveFile[]):ArchiveDocuments{
  return {count:files.length,examples:files.slice(0,8).map(file=>file.key)};
}

async function relocate(file:ArchiveFile,folder:string,key:string,signal?:AbortSignal){
  signal?.throwIfAborted();
  const dest=path.join(folder,...key.split('/'));
  await fs.promises.mkdir(path.dirname(dest),{recursive:true});
  await fs.promises.rename(file.location,dest);
}

export async function moveDocuments(files:ArchiveFile[],folder:string,signal?:AbortSignal){
  for(const file of files)await relocate(file,folder,file.key,signal);
}

export function albumSidecars(files:ArchiveFile[],media:ArchiveFile[]){
  const available=new Map(files.map(file=>[normalized(file.key),file]));
  const wanted=new Map<ArchiveFile,string>();
  const pairs=new Map<string,{left:number;right:number}>();
  const pairFor=(key:string)=>IMAGE_EXTS.has(path.extname(key).toLowerCase())?pairInfo(key):null;
  for(const {key} of media){
    const pair=pairFor(key);
    if(!pair)continue;
    const group=pairs.get(pair.key)??{left:0,right:0};
    group[pair.side]++;
    pairs.set(pair.key,group);
  }
  let count=0;
  function add(name:string,alternate?:string){
    const actual=available.get(normalized(name));
    if(actual){if(!wanted.has(actual))wanted.set(actual,name);return;}
    if(!alternate)return;
    const legacy=available.get(normalized(alternate));
    if(legacy&&!wanted.has(legacy))wanted.set(legacy,alternate);
  }
  for(const {key} of media){
    const pair=pairFor(key),group=pair&&pairs.get(pair.key);
    if(pair&&group?.left===1&&group.right===1){
      if(pair.side==='right')continue;
      count++;
      add(pair.caption,pair.alternate);
    }else{
      count++;
      add(stem(key)+'.txt');
      if(videos.has(path.extname(key).toLowerCase()))add(key+'.clip.json');
    }
  }
  return {wanted,count};
}

export async function prepareAlbum(files:ArchiveFile[],dest:string,title:string,name:string,signal?:AbortSignal){
  const seen=new Set<string>();
  for(const {key} of files){
    const comparable=normalized(key);
    if(seen.has(comparable))throw new Error('压缩包包含同名路径：'+key);
    seen.add(comparable);
  }
  const media=files.filter(isMedia),mediaSet=new Set(media);
  const {wanted,count}=albumSidecars(files,media);
  const documents=files.filter(file=>!mediaSet.has(file)&&!wanted.has(file));
  for(const file of media)await relocate(file,dest,file.key,signal);
  for(const [file,expected] of wanted)await relocate(file,dest,expected,signal);
  await moveDocuments(documents,path.join(dest,notes,'相册'),signal);
  const preview:ArchiveGroupPreview={title,name,media:count,files:files.length,captions:[...wanted.values()].filter(k=>/\.txt$/i.test(k)).length,
    samples:media.slice(0,4).map(file=>file.key),documents:describeDocuments(documents)};
  return preview;
}
