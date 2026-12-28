import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DatasetMedia, DatasetProvider, PluginContext } from '@stelaxis/plugin-sdk';
import type { DatasetStoreHelpers } from './datasetRoutes.js';
import { createAlbumReader } from './albumIndex.js';
import { invalidateDatasetHealthCache } from './analyzer.js';
import { inspectImageBuffer } from './imageHeader.js';
import { getImageMime, readCaptionFileAtPath, writeCaptionAtomically } from './utils.js';
import { mediaFile, publishNew, writable, checksum } from './albumPaths.js';
import { restoreCaptionUndoEntry, type CaptionUndoEntry, type CaptionUndoStore } from './captionUndo.js';
import { transformCaptionTokens, type CaptionBatchPayload } from './captionBatch.js';

const captionText=z.string().max(500_000).refine(s=>!s.includes('\0'));
export const videoMimes: Record<string,string>={'.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm'};

export function createAlbumService(ctx:PluginContext, store:DatasetStoreHelpers, undo:CaptionUndoStore){
  const cache=createAlbumReader();
  let closed=false;
  ctx.subscriptions.push({dispose(){closed=true;cache.invalidate();}});
  const dir=(id:string)=>{
    if(closed||!id||id.startsWith('_')||id.startsWith('.'))throw new Error('数据集不可用');
    const r=store.resolveExistingDir(id);
    if(!('dir' in r))throw new Error('源路径已失效');
    return fs.realpathSync.native(r.dir);
  };
  function changed(root:string){
    cache.invalidate(root);
    invalidateDatasetHealthCache(root);
    ctx.events.emit({type:'dataset.changed'});
  }
  async function guard(id:string,expected:string){
    await writable(ctx,id);
    if(dir(id)!==expected)throw new Error('源路径已变化');
  }
  const list=async(id:string)=>cache.list(dir(id));
  const readMedia=async(id:string,key:string,revision?:string)=>{
    const root=dir(id), item=(await cache.list(root)).find(i=>i.filename===key||i.peer===key);
    if(!item||item.corrupted||item.kind==='video')throw new Error('只接受已检查的图片');
    if(revision!==undefined&&revision!==item.revision)throw new Error('打标素材已变化');
    const file=mediaFile(root,key);
    if(fs.statSync(file).size>32*1024**2)throw new Error('打标图片超过 32 MiB');
    return {bytes:fs.readFileSync(file),mime:getImageMime(path.extname(file))};
  };
  async function saveCaption(id:string,key:string,text:string,revision:string,signal?:AbortSignal){
    const root=dir(id);
    captionText.parse(text);
    cache.invalidate(root);
    const item=(await cache.list(root)).find(i=>i.filename===key);
    if(!item || item.revision!==revision)throw new Error('素材或标注已更改，请刷新后再保存');
    if(!item.captionEditable)throw new Error('标注读取失败，已锁定只读');
    await guard(id,root);
    signal?.throwIfAborted();
    const file=mediaFile(root,item.captionFile);
    const prior=readCaptionFileAtPath(root,file);
    if(prior.readError||prior.unsafeSymlink||prior.content!==item.caption||
       prior.exists!==(item.captionStatus!=='missing'))throw new Error('标注已变化或不可写');
    fs.mkdirSync(path.dirname(file),{recursive:true});
    writeCaptionAtomically(root,file,text);
    changed(root);
  }
  async function collectMedia(id:string,key:string,image:Uint8Array,caption:string,signal?:AbortSignal,expected?:{width:number;height:number}){
    const root=dir(id);
    if(!/^[a-zA-Z0-9_-]{1,110}\.(png|jpe?g|webp|bmp)$/i.test(key) || !image.length || image.length>32*1024**2)
      throw new Error('文件名或大小无效');
    captionText.parse(caption);
    const bytes=Buffer.from(image),meta=inspectImageBuffer(bytes);
    if(expected&&(expected.width!==meta.width||expected.height!==meta.height))throw new Error('图片尺寸与原始记录不一致');
    if(!meta.ok || meta.format!==path.extname(key).slice(1).toLowerCase().replace(/^jpg$/,'jpeg'))throw new Error('图片类型不匹配');
    await guard(id,root);
    signal?.throwIfAborted();
    const file=mediaFile(root,key),cap=mediaFile(root,key.slice(0,-path.extname(key).length)+'.txt');
    if(fs.existsSync(file)||fs.existsSync(cap))throw new Error('同名素材已存在');
    publishNew(cap,Buffer.from(caption));
    try{publishNew(file,bytes);}
    catch(e){if(checksum(fs.readFileSync(cap))===checksum(Buffer.from(caption)))fs.unlinkSync(cap);throw e;}
    changed(root);
  }
  async function batch(id:string,items:DatasetMedia[],payload:CaptionBatchPayload,preview?:string){
    const root=dir(id),planned:CaptionUndoEntry[]=[],seen=new Set<string>();
    await guard(id,root);
    for(const item of items){
      if(seen.has(item.captionFile.toLowerCase()))continue;
      seen.add(item.captionFile.toLowerCase());
      const capPath=mediaFile(root,item.captionFile),before=readCaptionFileAtPath(root,capPath);
      if(!item.captionEditable||before.readError||before.unsafeSymlink||before.content!==item.caption)
        throw new Error('标注已更改或只读 · '+item.filename);
      const out=transformCaptionTokens(before.exists?before.content:null,payload);
      if(!out.changed)continue;
      const bytes=Buffer.from(captionText.parse(out.text));
      planned.push({filename:item.filename,capPath,existed:before.exists,previousContent:before.content,
        previousBytesBase64:before.rawBytes?.toString('base64')??null,previousSha256:before.rawBytes?checksum(before.rawBytes):null,
        afterContent:out.text,afterBytesBase64:bytes.toString('base64'),afterExisted:true,afterSha256:checksum(bytes)});
    }
    const previewId=checksum(Buffer.from(JSON.stringify(planned.map(p=>[p.filename,p.previousSha256,p.afterSha256]))));
    if(!payload.dryRun&&preview&&previewId!==preview)throw new Error('标注在预览后发生变化，请重新预览');
    if(!payload.dryRun && planned.length){
      const applied:CaptionUndoEntry[]=[];
      try{
        for(const p of planned){
          fs.mkdirSync(path.dirname(p.capPath),{recursive:true});
          writeCaptionAtomically(root,p.capPath,p.afterContent);
          applied.push(p);
        }
        undo.push(root,{action:payload.action,createdAt:Date.now(),entries:applied,snapshotId:randomUUID()});
      }catch(error){
        for(const p of applied.reverse())restoreCaptionUndoEntry(root,p);
        throw error;
      }finally{changed(root);}
    }
    return {previewId,affectedCount:planned.length,previews:planned.slice(0,10).map(p=>({
      filename:p.filename,before:p.previousContent,after:p.afterContent,
    }))};
  }
  async function videoSource(id:string,key:string,revision:string) {
    const root=dir(id),item=(await cache.list(root)).find(i=>i.filename===key);
    if(!item||item.kind!=='video'||item.corrupted||item.revision!==revision)throw new Error('视频缺失、已变化或损坏');
    return mediaFile(root,key);
  }
  const extension:Partial<DatasetProvider>={listMedia:list,readMedia,videoSource,saveCaption,collectMedia};
  return {extension,cache,dir,changed,guard,list,saveCaption,batch};
}
