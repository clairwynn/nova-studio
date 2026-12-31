import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DatasetProvider, PluginContext } from '@stelaxis/plugin-sdk';
import type { DatasetStoreHelpers } from './datasetRoutes.js';
import { invalidateOverview } from './albumOverview.js';
import { commitCaption } from './captionCommit.js';
import { albumReader, committedCaption, indexCollected, readEntryCaption, refreshCaption } from './albumIndex.js';
import { invalidateDatasetHealthCache } from './analyzer.js';
import { inspectImageBuffer } from './imageHeader.js';
import { getImageMime, readCaptionFileAtPath } from './utils.js';
import { applyCaptionSnapshot } from './captionTransactions.js';
import { normalizePathForCmp } from './pathSafety.js';
import { mediaFile, publishNew, writable, checksum } from './albumPaths.js';
import type { CaptionUndoEntry, CaptionUndoStore } from './captionUndo.js';
import { transformCaptionTokens, type CaptionBatchPayload } from './captionBatch.js';

const captionText=z.string().max(500_000).refine(s=>!s.includes('\0'));
export const videoMimes: Record<string,string>={'.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm'};

export function createAlbumService(ctx:PluginContext, store:DatasetStoreHelpers, undo:CaptionUndoStore){
  const cache=albumReader;
  let closed=false;
  const batches=new Map<AbortSignal,boolean>();
  ctx.subscriptions.push({dispose(){closed=true;batches.clear();cache.invalidate();}});
  const dir=(id:string)=>{
    if(closed||!id||id.startsWith('_')||id.startsWith('.'))throw new Error('数据集不可用');
    const r=store.resolveExistingDir(id);
    if(!('dir' in r))throw new Error('源路径已失效');
    return fs.realpathSync.native(r.dir);
  };
  function changed(root:string){
    invalidateDatasetHealthCache(root);
    publish();
  }
  function publish(signal?:AbortSignal){
    if(signal&&batches.has(signal))batches.set(signal,true);
    else ctx.events.emit({type:'dataset.changed'});
  }
  function beginDatasetWrites(signal:AbortSignal){
    batches.set(signal,false);
    return ()=>{
      const updated=batches.get(signal);
      batches.delete(signal);
      if(updated&&!closed)publish();
    };
  }
  async function guard(id:string,expected:string){
    await writable(ctx,id);
    if(dir(id)!==expected)throw new Error('源路径已变化');
  }
  const list=async(id:string)=>cache.list(dir(id));
  const readMedia=async(id:string,key:string,revision?:string)=>{
    const root=dir(id), item=await cache.preview(root,key);
    if(!item||item.corrupted||item.kind==='video')throw new Error('只接受已检查的图片');
    if(revision!==undefined&&revision!==refreshCaption(root,item).revision)throw new Error('打标素材已变化');
    const file=mediaFile(root,key);
    if((await fs.promises.stat(file)).size>32*1024**2)throw new Error('打标图片超过 32 MiB');
    const bytes=await fs.promises.readFile(file);
    if(revision!==undefined&&revision!==refreshCaption(root,item).revision)throw new Error('打标素材已变化');
    return {bytes,mime:getImageMime(path.extname(file))};
  };
  async function updateCaption(id:string,key:string,text:string,revision:string,signal?:AbortSignal){
    const root=dir(id);
    captionText.parse(text);
    const item=await cache.preview(root,key,true);
    if(!item||item.filename!==key||item.revision!==revision)throw new Error('素材或标注已更改，请刷新后再保存');
    await guard(id,root);
    signal?.throwIfAborted();
    const recheck=()=>{
      signal?.throwIfAborted();
      const fresh=refreshCaption(root,item,true);
      if(!fresh.captionEditable)throw new Error('标注读取失败，已锁定只读');
      if(fresh.revision!==revision)throw new Error('素材或标注已更改，请刷新后再保存');
      return fresh;
    };
    if(item.captionReadFile===item.captionFile&&item.caption===text&&item.hasCaptionFile)return {item:recheck(),linked:[]};
    if(!item.captionEditable)throw new Error('标注读取失败，已锁定只读');
    const file=mediaFile(root,item.captionFile,false,true);
    if(path.dirname(file)!==root)await fs.promises.mkdir(path.dirname(file),{recursive:true});
    const bytes=Buffer.from(text);
    return commitCaption(root,file,bytes,()=>guard(id,root),recheck,fresh=>{
      const saved=committedCaption(root,fresh,bytes);
      const linked=cache.publishCaption(root,fresh,saved,bytes);
      invalidateOverview(root,true);
      publish(signal);
      return {item:saved,linked};
    },true);
  }
  async function saveCaption(id:string,key:string,text:string,revision:string,signal?:AbortSignal){
    await updateCaption(id,key,text,revision,signal);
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
    const exists=(p:string)=>fs.promises.lstat(p).then(()=>true,(err:NodeJS.ErrnoException)=>{if(err.code==='ENOENT')return false;throw err;});
    if((await exists(file))||(await exists(cap)))throw new Error('同名素材已存在');
    await publishNew(cap,Buffer.from(caption));
    try{await publishNew(file,bytes);}
    catch(e){if(checksum(await fs.promises.readFile(cap))===checksum(Buffer.from(caption)))await fs.promises.unlink(cap);throw e;}
    try{cache.update(root,await indexCollected(root,key));}
    catch{cache.invalidate(root);}
    invalidateOverview(root);
    publish(signal);
  }
  async function batch(id:string,items:Awaited<ReturnType<typeof list>>,payload:CaptionBatchPayload,preview?:string,signal?:AbortSignal){
    const root=dir(id),planned:CaptionUndoEntry[]=[];
    const groups=new Map<string,typeof items>();
    if(!payload.dryRun)await guard(id,root);
    signal?.throwIfAborted();
    for(const item of items){
      const key=normalizePathForCmp(item.captionFile);
      const group=groups.get(key)??[];
      if(!item.captionEditable)throw new Error('标注读取失败，已锁定只读 · '+item.filename);
      if(group.length&&group[0]!.caption!==item.caption)throw new Error('同名标注内容不一致，请分开处理');
      group.push(item);
      groups.set(key,group);
    }
    const verify=(entry:CaptionUndoEntry)=>{
      const key=normalizePathForCmp(path.relative(root,entry.capPath).split(path.sep).join('/'));
      const group=groups.get(key);
      if(!group)throw new Error('标注目标已变化');
      for(const item of group){
        const fresh=refreshCaption(root,item);
        if(!fresh.captionEditable||fresh.revision!==item.revision)
          throw new Error('素材或标注已更改，请刷新后再试 · '+item.filename);
      }
    };
    for(const group of groups.values()){
      const item=group[0]!;
      const capPath=mediaFile(root,item.captionFile),before=readCaptionFileAtPath(root,capPath);
      const {prior}=readEntryCaption(root,item);
      if(!item.captionEditable||before.readError||before.unsafeSymlink||prior.readError||prior.unsafeSymlink)
        throw new Error('标注读取失败，已锁定只读 · '+item.filename);
      if(prior.content!==item.caption)
        throw new Error('标注已更改，请刷新后再试 · '+item.filename);
      const out=transformCaptionTokens(prior.exists?prior.content:null,payload);
      if(!out.changed)continue;
      const bytes=Buffer.from(captionText.parse(out.text));
      planned.push({filename:item.filename,capPath,existed:before.exists,previousContent:before.content,
        previousBytesBase64:before.rawBytes?.toString('base64')??null,previousSha256:before.rawBytes?checksum(before.rawBytes):null,
        afterContent:out.text,afterBytesBase64:bytes.toString('base64'),afterExisted:true,afterSha256:checksum(bytes)});
    }
    const previewId=checksum(Buffer.from(JSON.stringify([
      items.map(item=>[item.filename,item.captionFile,item.revision]),
      planned.map(p=>[p.filename,p.previousSha256,p.afterSha256]),
    ])));
    if(!payload.dryRun&&preview&&previewId!==preview)throw new Error('标注在预览后发生变化，请重新预览');
    if(!payload.dryRun && planned.length){
      await applyCaptionSnapshot(root,{action:payload.action,createdAt:Date.now(),entries:planned,snapshotId:randomUUID()},
        undo,{signal,guard:()=>guard(id,root)},verify);
      changed(root);
    }
    return {previewId,affectedCount:planned.length,previews:planned.slice(0,10).map(p=>({
      filename:p.filename,captionFile:path.relative(root,p.capPath).replaceAll('\\','/'),
      before:p.previousContent,after:p.afterContent,hadCaptionFile:p.existed,
    }))};
  }
  async function videoSource(id:string,key:string,revision:string) {
    const root=dir(id),item=await cache.preview(root,key);
    if(!item||item.kind!=='video'||item.corrupted||refreshCaption(root,item).revision!==revision)throw new Error('视频缺失、已变化或损坏');
    return mediaFile(root,key);
  }
  const extension:Partial<DatasetProvider>&{beginDatasetWrites:typeof beginDatasetWrites}={
    listMedia:list,readMedia,videoSource,saveCaption,collectMedia,beginDatasetWrites,
  };
  return {extension,cache,dir,changed,guard,list,saveCaption,updateCaption,batch};
}
