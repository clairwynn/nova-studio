import fs from 'node:fs';
import path from 'node:path';
import type { DatasetMedia } from '@stelaxis/plugin-sdk';
import type { ImageHeaderResult } from './imageHeader.js';
import { inspectCaptionReadResult, readCaptionFileAtPath, walkDatasetFiles, type WalkedImageFile, type CaptionInspection } from './utils.js';
import { checksum, mediaFile, token } from './albumPaths.js';
import { runImageTask } from './imageWorker.js';

export const stem = (f:string) => f.slice(0,-path.extname(f).length);
export interface PairPart { key:string; side:'left'|'right'; caption:string; alternate?:string; }
export function pairInfo(file:string): PairPart | null {
  const id=stem(file);
  const tree=/^(?:(.+)\/)?(source|target)\/([^/]+)$/i.exec(id);
  if(tree){
    const prefix=tree[1]?tree[1]+'/':'';
    return {key:'folder/'+(prefix+tree[3]).toLowerCase(),side:tree[2]!.toLowerCase()==='source'?'left':'right',
      caption:prefix+'captions/'+tree[3]+'.txt',alternate:prefix+tree[2]+'/'+tree[3]+'.txt'};
  }
  const suffix=/^(.+)_(src|tgt)$/i.exec(id);
  return suffix ? {key:'suffix/'+suffix[1]!.toLowerCase(),side:suffix[2]!.toLowerCase()==='src'?'left':'right',
    caption:suffix[1]+'.txt'} : null;
}

export interface AlbumMedia extends DatasetMedia, CaptionInspection {
  format: ImageHeaderResult['format'];
  corruptedReason?: string;
  components: ImageHeaderResult[];
  mediaRevision?:string;
  captionReadFile:string;
  legacyCaptionFile?:string;
  rangeError?:string;
}

export function readEntryCaption(root:string,item:Pick<AlbumMedia,'captionFile'|'legacyCaptionFile'>){
  const canonical=path.join(root,item.captionFile);
  function read(key:string){
    const file=path.join(root,key);
    const result=readCaptionFileAtPath(root,file);
    if(result.readError||result.unsafeSymlink)return result;
    try{mediaFile(root,key);return result;}
    catch{return {...result,exists:false,content:'',rawBytes:null,unsafeSymlink:true};}
  }
  let prior=read(item.captionFile);
  let captionReadFile=item.captionFile;
  if(item.legacyCaptionFile&&!prior.exists&&!prior.readError&&!prior.unsafeSymlink){
    const existing=fs.lstatSync(canonical,{throwIfNoEntry:false});
    if(!existing){
      const alternative=read(item.legacyCaptionFile);
      if(alternative.exists||alternative.readError||alternative.unsafeSymlink){
        prior=alternative;
        captionReadFile=item.legacyCaptionFile;
      }
    }
  }
  return {prior,captionReadFile};
}

function optionalToken(file:string){
  try{return token(file);}catch{return null;}
}

function captionRevision(root:string,item:AlbumMedia,mediaRevision:string,captionFile:string,bytes:Buffer|null){
  return checksum(Buffer.from(JSON.stringify([
    mediaRevision,
    item.kind==='video'&&optionalToken(path.join(root,item.filename+'.clip.json')),
    captionFile,bytes&&checksum(bytes),
  ])));
}

export function committedCaption(root:string,item:AlbumMedia&{mediaRevision:string},bytes:Buffer):AlbumMedia{
  const text=new TextDecoder('utf-8').decode(bytes);
  const info=inspectCaptionReadResult({exists:true,content:text,rawBytes:bytes,capPath:item.captionFile,unsafeSymlink:false});
  return {...item,...info,captionReadFile:item.captionFile,
    revision:captionRevision(root,item,item.mediaRevision,item.captionFile,bytes)};
}

export function refreshCaption(root:string,item:AlbumMedia){
  const {prior,captionReadFile}=readEntryCaption(root,item);
  const mediaRevision=checksum(Buffer.from(JSON.stringify([
    token(mediaFile(root,item.filename)),item.peer&&token(mediaFile(root,item.peer)),
  ])));
  const revision=captionRevision(root,item,mediaRevision,captionReadFile,prior.rawBytes);
  const {captionError:oldError,captionErrorCode:oldCode,...base}=item;
  return {...base,...inspectCaptionReadResult(prior),captionReadFile,mediaRevision,revision};
}

async function inspect(file:string){
  const result=await runImageTask({kind:'header',file});
  if(!('header'in result))throw new Error('读取图像信息失败');
  return result;
}

function blocked(root:string,row:AlbumMedia):AlbumMedia{
  try{return refreshCaption(root,row);}
  catch{return {...row,corrupted:true,captionEditable:false,captionStatus:'read_error',
    captionError:'素材或标注路径不能安全读取',captionErrorCode:'UNSAFE_MEDIA_PATH'};}
}

async function describe(root:string,f:WalkedImageFile,cap:string,peer?:WalkedImageFile,alternate?:string):Promise<AlbumMedia>{
  const inspectSafe=async(file:WalkedImageFile)=>{
    let target:string;
    try{target=mediaFile(root,file.filename);}
    catch{
      const header:ImageHeaderResult={ok:false,width:null,height:null,format:'unknown',reason:'素材路径不能安全读取'};
      return {header,alpha:false};
    }
    return inspect(target);
  };
  const left=await inspectSafe(f),right=peer?await inspectSafe(peer):undefined;
  const meta=left.header,other=right?.header;
  return blocked(root,{filename:f.filename,captionFile:cap,legacyCaptionFile:alternate,
    captionReadFile:cap,caption:'',captionStatus:'missing',hasCaption:false,hasCaptionFile:false,captionEditable:false,
    revision:'',kind:peer?'pair':'image',size:f.size+(peer?.size??0),width:meta.width,height:meta.height,
    lowRes:[meta,other].some(h=>Boolean(h?.ok&&h.width&&h.height&&Math.min(h.width,h.height)<512)),
    format:meta.format,components:other?[meta,other]:[meta],corruptedReason:!meta.ok?meta.reason:other?.reason,
    transparent:meta.ok&&(!other||other.ok)&&(left.alpha||Boolean(right?.alpha)),corrupted:!meta.ok||Boolean(other&&!other.ok),
    ...(peer?{peer:peer.filename}:{}),
  });
}

export async function indexCollected(root:string,key:string){
  const fullPath=mediaFile(root,key);
  const {size,mtimeMs}=fs.statSync(fullPath);
  return describe(root,{filename:key,fullPath,size,mtimeMs,dirPath:root,ext:path.extname(key)},stem(key)+'.txt');
}

// Hot reload changes the entry URL. Keep the decoder module once per runtime, never a source or an open file.
const decoderKey = Symbol.for('stelaxis.dataset-studio.mediabunny@1.66.8');
type Decoder = Pick<typeof import('mediabunny'),'FilePathSource'|'Input'|'MP4'|'WEBM'|'QTFF'>;
function videoDecoder() {
  const environment = globalThis as typeof globalThis & { [decoderKey]?: Promise<Decoder> };
  return environment[decoderKey] ??= import('mediabunny').then(({ FilePathSource,Input,MP4,WEBM,QTFF }) =>
    ({ FilePathSource,Input,MP4,WEBM,QTFF })).catch((error:unknown) => {
      delete environment[decoderKey];
      throw error;
    });
}

async function video(root:string,f:WalkedImageFile): Promise<AlbumMedia>{
  const cap=stem(f.filename)+'.txt';
  const item=blocked(root,{filename:f.filename,captionFile:cap,captionReadFile:cap,caption:'',
    captionStatus:'missing',hasCaption:false,hasCaptionFile:false,captionEditable:false,revision:'',
    kind:'video',size:f.size,width:null,height:null,lowRes:false,corrupted:false,transparent:false,
    format:'unknown',components:[]});
  if(item.corrupted)return item;
  const { FilePathSource, Input, MP4, WEBM, QTFF } = await videoDecoder();
  const input = new Input({formats:[MP4,WEBM,QTFF],source:new FilePathSource(f.fullPath,{maxCacheSize:2**20})});
  try {
    const track=await input.getPrimaryVideoTrack();
    if(!track)throw new Error('无视频轨道');
    const duration=await input.getDurationFromMetadata(undefined,{skipLiveWait:true}) ??
      await input.computeDuration(undefined,{skipLiveWait:true});
    const [width,height]=await Promise.all([track.getDisplayWidth(),track.getDisplayHeight()]);
    if(!Number.isFinite(duration) || duration<=0 || !(width>0 && height>0))throw new Error('视频信息无效');
    Object.assign(item,{width,height,duration,lowRes:Math.min(width,height)<512});
  }catch{item.corrupted=true;}finally{input.dispose();}
  if(!item.corrupted&&item.duration){
    try{
      const file=mediaFile(root,f.filename+'.clip.json');
      const stat=fs.lstatSync(file,{throwIfNoEntry:false});
      if(stat){
        if(stat.size>2048)throw new Error('体积');
        const data:unknown=JSON.parse(fs.readFileSync(file,'utf8'));
        if(!data||typeof data!=='object'||!('start'in data)||!('end'in data)||
          typeof data.start!=='number'||typeof data.end!=='number'||!Number.isFinite(data.start)||
          !Number.isFinite(data.end)||data.start<0||data.start>=data.end||data.end>item.duration)throw new Error('区间');
        item.range={start:data.start,end:data.end};
      }
    }catch{item.rangeError='片段记录无效，可重新选取片段';}
  }
  return item;
}

type IndexedAlbum={signature:string;items?:AlbumMedia[];byFile:Map<string,AlbumMedia>;
  descriptors:Map<string,string>;truncatedByDepth:boolean;hasReadErrors:boolean};
const limit=64;

function sorted(album:IndexedAlbum){
  return album.items??=[...new Set(album.byFile.values())]
    .sort((a,b)=>a.filename.localeCompare(b.filename,'zh-CN',{numeric:true}));
}

function descriptorToken(file:string){
  try{
    const s=fs.lstatSync(file,{bigint:true});
    return [s.ino,s.size,s.mtimeNs,s.ctimeNs,s.mode].join('/');
  }catch(error){return (error as NodeJS.ErrnoException).code??'error';}
}

export function createAlbumReader(){
  const albums=new Map<string,IndexedAlbum>();
  const flights=new Map<string,Promise<IndexedAlbum>>();
  const normalized=(dir:string)=>{try{return fs.realpathSync.native(dir);}catch{return path.resolve(dir);}};
  const invalidate=(dir?:string)=>{
    if(dir){const key=normalized(dir);albums.delete(key);flights.delete(key);}
    else{albums.clear();flights.clear();}
  };
  function put(dir:string,album:IndexedAlbum){
    albums.delete(dir);
    albums.set(dir,album);
    while(albums.size>limit)albums.delete(albums.keys().next().value!);
  }
  async function build(dir:string,old:IndexedAlbum|undefined){
    const contents=walkDatasetFiles(dir);
    if(old?.signature===contents.signature&&!old.hasReadErrors)return old;
    const grouped=new Map<string,{left:WalkedImageFile[];right:WalkedImageFile[]}>();
    for(const f of contents.images){
      const info=pairInfo(f.filename);
      if(!info)continue;
      const group=grouped.get(info.key)??{left:[],right:[]};
      group[info.side].push(f);
      grouped.set(info.key,group);
    }
    const byFile=new Map<string,AlbumMedia>(),descriptors=new Map<string,string>();
    let hasReadErrors=false;
    function remember(item:AlbumMedia,key:string){
      descriptors.set(item.filename,key);
      byFile.set(item.filename,item);
      if(item.peer)byFile.set(item.peer,item);
      hasReadErrors ||= item.captionStatus==='read_error';
    }
    function reuse(file:string,key:string){
      const cached=old?.byFile.get(file);
      if(old?.descriptors.get(file)===key&&cached?.captionStatus!=='read_error')return cached;
    }
    for(const f of contents.images){
      const info=pairInfo(f.filename),group=info&&grouped.get(info.key);
      const paired=info&&group?.left.length===1&&group.right.length===1;
      if(paired&&info.side==='right')continue;
      const peer=paired?group.right[0]:undefined;
      const cap=paired?info.caption:stem(f.filename)+'.txt';
      const tokens=[f.filename,cap,peer?.filename,paired?'pair':info?'unpaired':'image',
        ...[f.filename,cap,peer?.filename,paired?info.alternate:undefined].flatMap(x=>x?[descriptorToken(path.join(dir,x))]:[])];
      const key=JSON.stringify(tokens);
      const item=reuse(f.filename,key)??await describe(dir,f,cap,peer,paired?info.alternate:undefined);
      if(info&&!peer)item.unpaired=true;
      remember(item,key);
    }
    for(const f of contents.videos){
      const key=JSON.stringify([f.filename,stem(f.filename)+'.txt',f.filename+'.clip.json']
        .map(key=>descriptorToken(path.join(dir,key))));
      remember(reuse(f.filename,key)??await video(dir,f),key);
    }
    return {signature:contents.signature,byFile,descriptors,truncatedByDepth:contents.truncatedByDepth,hasReadErrors};
  }
  async function scan(dir:string):Promise<IndexedAlbum>{
    const cached=flights.get(dir);
    if(cached)return cached;
    const pending=build(dir,albums.get(dir));
    flights.set(dir,pending);
    try{
      const result=await pending;
      if(flights.get(dir)===pending)put(dir,result);
      return result;
    }finally{
      if(flights.get(dir)===pending)flights.delete(dir);
    }
  }
  async function snapshot(dir:string){
    const current=await scan(normalized(dir));
    return {items:sorted(current),truncatedByDepth:current.truncatedByDepth};
  }
  async function list(dir:string){
    const current=await snapshot(dir);
    if(current.truncatedByDepth)throw new Error('子目录过深，无法完整检查');
    return current.items;
  }
  async function preview(dir:string,key:string){
    dir=normalized(dir);
    const album=albums.get(dir)??await scan(dir);
    if(album.truncatedByDepth)throw new Error('子目录过深，无法完整检查');
    put(dir,album);
    return album.byFile.get(key);
  }
  function update(dir:string,item:AlbumMedia){
    dir=normalized(dir);
    const album=albums.get(dir);
    flights.delete(dir);
    if(!album)return;
    album.byFile.set(item.filename,item);
    if(item.peer)album.byFile.set(item.peer,item);
    album.items=undefined;
    album.signature='';
  }
  return {list,invalidate,preview,snapshot,update};
}

export const albumReader = createAlbumReader();

export {summarize} from './albumSummaryStats.js';
