import fs from 'node:fs';
import path from 'node:path';
import type { DatasetMedia } from '@stelaxis/plugin-sdk';
import { inspectImageFile, type ImageHeaderResult } from './imageHeader.js';
import { inspectCaptionReadResult, readCaptionFileAtPath, walkDatasetFiles, type WalkedImageFile, type CaptionInspection } from './utils.js';
import { checksum, mediaFile, token } from './albumPaths.js';
import { hasAlpha } from './whiteBackground.js';

const stem = (f:string) => f.slice(0,-path.extname(f).length);
interface PairPart { key:string; side:'left'|'right'; caption:string; alternate?:string; }
function pairInfo(file:string): PairPart | null {
  const id=stem(file);
  const tree=/^(source|target)\/([^/]+)$/i.exec(id);
  if(tree) return {key:'folder/'+tree[2]!.toLowerCase(), side:tree[1]!.toLowerCase()==='source'?'left':'right',
    caption:'captions/'+tree[2]+'.txt',alternate:'source/'+tree[2]+'.txt'};
  const suffix=/^(.+)_(src|tgt)$/i.exec(id);
  return suffix ? {key:'suffix/'+suffix[1]!.toLowerCase(),side:suffix[2]!.toLowerCase()==='src'?'left':'right',
    caption:suffix[1]+'.txt'} : null;
}

export interface AlbumMedia extends DatasetMedia, CaptionInspection {
  format: ImageHeaderResult['format'];
  corruptedReason?: string;
  components: ImageHeaderResult[];
}

function describe(root:string, f:WalkedImageFile, cap:string, peer?:WalkedImageFile):AlbumMedia {
  const caption=readCaptionFileAtPath(root,path.join(root,cap));
  const info=inspectCaptionReadResult(caption);
  const meta=inspectImageFile(f.fullPath);
  const other=peer ? inspectImageFile(peer.fullPath) : null;
  const corrupted=!meta.ok || (!!other && !other.ok);
  const revision=checksum(Buffer.from(JSON.stringify([
    token(f.fullPath), peer && token(peer.fullPath), cap, caption.rawBytes && checksum(caption.rawBytes),
  ])));
  return {filename:f.filename,captionFile:cap,...info,revision,kind:peer?'pair':'image',size:f.size+(peer?.size??0),
    width:meta.width,height:meta.height,lowRes:[meta,other].some(h=>Boolean(h?.ok && h.width && h.height && Math.min(h.width,h.height)<512)),
    format:meta.format,components:other?[meta,other]:[meta],
    corruptedReason:!meta.ok?meta.reason:other&&!other.ok?other.reason:undefined,
    transparent:(!corrupted && (hasAlpha(f.fullPath) || !!peer && hasAlpha(peer.fullPath))),corrupted,
    ...(peer ? {peer:peer.filename} : {})};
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
  const caption=readCaptionFileAtPath(root,path.join(root,cap)), info=inspectCaptionReadResult(caption);
  const revision=checksum(Buffer.from(JSON.stringify([token(f.fullPath),caption.rawBytes && checksum(caption.rawBytes)])));
  const item:AlbumMedia={filename:f.filename,captionFile:cap,...info,revision,kind:'video',size:f.size,width:null,height:null,
    lowRes:false,corrupted:false,transparent:false,format:'unknown',components:[]};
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
    const rangeFile=mediaFile(root,f.filename+'.clip.json');
    if(fs.existsSync(rangeFile) && fs.statSync(rangeFile).size<2048){
      const {start,end}=JSON.parse(fs.readFileSync(rangeFile,'utf8')) as {start:number;end:number};
      if(Number.isFinite(start)&&Number.isFinite(end)&&start>=0&&start<end&&end<=duration)item.range={start,end};
    }
  }catch{item.corrupted=true;}finally{input.dispose();}
  return item;
}

export function createAlbumReader(){
  const albums=new Map<string,{signature:string;items:AlbumMedia[];byFile:Map<string,AlbumMedia>;truncatedByDepth:boolean}>();
  const normalized=(dir:string)=>{try{return fs.realpathSync.native(dir);}catch{return path.resolve(dir);}};
  const invalidate=(dir?:string)=>{if(dir)albums.delete(normalized(dir));else albums.clear();};
  async function snapshot(dir:string){
    dir=normalized(dir);
    const contents=walkDatasetFiles(dir);
    const old=albums.get(dir);
    if(old?.signature===contents.signature && !old.items.some(i=>i.captionStatus==='read_error'))return old;
    const grouped=new Map<string,{left:WalkedImageFile[];right:WalkedImageFile[]}>();
    for(const f of contents.images){
      const info=pairInfo(f.filename);
      if(!info)continue;
      const group=grouped.get(info.key)??{left:[],right:[]};
      group[info.side].push(f);
      grouped.set(info.key,group);
    }
    const items:AlbumMedia[]=[];
    for(const f of contents.images){
      const info=pairInfo(f.filename);
      const group=info && grouped.get(info.key);
      if(info && group?.left.length===1 && group.right.length===1){
        if(info.side==='right')continue;
        const fallback=info.alternate && !fs.existsSync(path.join(dir,info.caption));
        items.push(describe(dir,f,fallback?info.alternate!:info.caption,group.right[0]));
      }else{
        const item=describe(dir,f,stem(f.filename)+'.txt');
        if(info)item.unpaired=true;
        items.push(item);
      }
    }
    for(const f of contents.videos) items.push(await video(dir,f));
    items.sort((a,b)=>a.filename.localeCompare(b.filename,'zh-CN',{numeric:true}));
    if(albums.size>=6)albums.delete(albums.keys().next().value!);
    const byFile=new Map<string,AlbumMedia>();
    for(const item of items){
      byFile.set(item.filename,item);
      if(item.peer)byFile.set(item.peer,item);
    }
    const next={signature:contents.signature,items,byFile,truncatedByDepth:contents.truncatedByDepth};
    albums.set(dir,next);
    return next;
  }
  async function list(dir:string){
    const current=await snapshot(dir);
    if(current.truncatedByDepth)throw new Error('子目录过深，无法完整检查');
    return current.items;
  }
  // Preview streaming rechecks the concrete file path, never rescan a whole album per visible tile.
  async function preview(dir:string,key:string){
    dir=normalized(dir);
    if(!albums.has(dir))await list(dir);
    return albums.get(dir)?.byFile.get(key);
  }
  return {list,invalidate,preview,snapshot};
}

export const albumReader = createAlbumReader();

export function summarize(items:DatasetMedia[]){
  const sizes=new Map<string,number>(), tags=new Map<string,number>();
  for(const item of items){
    if(item.width && item.height){
      const key=item.width+' × '+item.height;
      sizes.set(key,(sizes.get(key)??0)+1);
    }
    for(const word of new Set(item.caption.split(/[,，\n]/).map(s=>s.trim()).filter(s=>s&&s.length<=100)))
      tags.set(word,(tags.get(word)??0)+1);
  }
  const count=(f:(item:DatasetMedia)=>boolean)=>items.filter(f).length;
  return {total:items.length,dominantResolution:[...sizes].sort((a,b)=>b[1]-a[1])[0]?.[0]??null,
    unpaired:count(i=>!!i.unpaired),corrupted:count(i=>i.corrupted),transparent:count(i=>i.transparent),
    missing:count(i=>i.captionStatus==='missing'),empty:count(i=>i.captionStatus==='empty'),
    readonly:count(i=>!i.captionEditable),small:count(i=>i.lowRes),
    frequencies:[...tags].sort((a,b)=>b[1]-a[1]).slice(0,300)};
}
