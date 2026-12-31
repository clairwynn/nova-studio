import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {mediaFile,token} from './albumPaths.js';
import type {FileHandle} from 'node:fs/promises';
import {assertSafeCaptionTarget,UnsafeCaptionPathError} from './captionFs.js';
import {readCaptionFileAtPathAsync} from './captionIoAsync.js';

function owned(file:string, id:fs.BigIntStats) {
  const stat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  return !!stat && stat.isFile() && stat.nlink===1n && id.dev===stat.dev && id.ino===stat.ino;
}

const version=(s:fs.BigIntStats)=>[s.dev,s.ino,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join('/');

async function checkStage(file:string, handle:FileHandle, id:fs.BigIntStats, bytes:Buffer) {
  const fd=handle.fd;
  const changed=new Error('标注暂存文件已变化');
  const now=fs.fstatSync(fd,{bigint:true});
  if(now.dev!==id.dev||now.ino!==id.ino||now.nlink!==1n||now.size!==BigInt(bytes.length))throw changed;
  const data=Buffer.allocUnsafe(bytes.length);
  let offset=0;
  while(offset<data.length){
    const {bytesRead}=await handle.read(data,offset,data.length-offset,offset);
    if(!bytesRead)throw changed;
    offset+=bytesRead;
  }
  if(!data.equals(bytes))throw changed;
  return ()=>{
    if(version(fs.fstatSync(fd,{bigint:true}))!==version(now)||!owned(file,id))throw changed;
  };
}

// Keep flush latency off the event loop. No await between the last revision
// check and publication, so two editors cannot commit the same revision.
export async function commitCaption<T,R>(root:string, file:string, bytes:Buffer,
  guard:()=>Promise<void>, recheck:()=>T, publish:(fresh:T)=>R, rootVerified = false) {
  assertSafeCaptionTarget(root,file,rootVerified);
  const parent=path.dirname(file);
  const temp=path.join(parent,'.stelaxis-cap-'+randomUUID()+'.tmp');
  // Keep our exclusive descriptor through the final read. Reopening by name
  // after the flush adds a path lookup and creates a file substitution window.
  // The desktop permission model permits FileHandle.sync on the file it
  // opened, but rejects the raw-descriptor fsync API even for writable paths.
  const handle=await fs.promises.open(temp,'wx+',0o644);
  const fd=handle.fd;
  let committed=false,id:fs.BigIntStats|undefined;
  try {
    id=fs.fstatSync(fd,{bigint:true});
    await handle.writeFile(bytes);
    await handle.sync();
    const verifyStage=await checkStage(temp,handle,id,bytes);
    await guard();
    assertSafeCaptionTarget(root,file,rootVerified);
    verifyStage();
    const latest=recheck();
    fs.renameSync(temp,file);
    committed=true;
    // Publish the index before an asynchronous close can let another edit overtake us.
    return publish(latest);
  } finally {
    try { await handle.close(); }
    finally {
      if(!committed && id) {
        try {
          if(fs.realpathSync.native(parent)===parent && owned(temp,id))fs.unlinkSync(temp);
        } catch { /* Preserve the original error if the album moved or disappeared. */ }
      }
    }
  }
}

export function captureImage(root:string,file:string){
  const key=path.relative(root,file).split(path.sep).join('/');
  const current=()=>token(mediaFile(root,key));
  const expected=current();
  return ()=>{if(current()!==expected)throw new Error('素材已更改，请刷新后再保存');};
}

interface LegacyTarget {
  guard:()=>Promise<void>;
  checkImage:()=>void;
  publish:()=>void;
  signal?:AbortSignal|undefined;
}

// The compatibility route has no revision field. Compare the complete bytes
// captured on entry, including empty files, before replacing the caption.
export async function commitLegacyCaption(root:string,file:string,prior:Buffer|null,text:string,
  {guard,checkImage,publish,signal}:LegacyTarget) {
  const current=()=>{
    const stat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
    if(stat&&(!stat.isFile()||stat.nlink!==1n))throw new UnsafeCaptionPathError('标注路径已变化',file);
    return stat?version(stat):null;
  };
  // Recheck the binding before reading; recheck the write lock and both
  // versions after that I/O. No file contents are read on the event loop.
  let seen:string|null|undefined;
  const precommit=async()=>{
    await guard();
    signal?.throwIfAborted();
    checkImage();
    seen=current();
    const latest=await readCaptionFileAtPathAsync(root,file);
    if(latest.unsafeSymlink)throw new UnsafeCaptionPathError('标注路径已变化',file);
    if(latest.readError||latest.exists!==(prior!==null)||prior!==null&&!latest.rawBytes?.equals(prior))
      throw new Error('标注已更改，请刷新后再保存');
    await guard();
  };
  return commitCaption(root,file,Buffer.from(text),precommit,()=>{
    signal?.throwIfAborted();
    checkImage();
    if(seen!==current())throw new Error('标注已更改，请刷新后再保存');
  },publish);
}
