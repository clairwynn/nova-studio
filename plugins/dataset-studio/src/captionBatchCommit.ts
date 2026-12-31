import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {mediaFile} from './albumPaths.js';
import {readCaptionFileAtPathAsync} from './captionIoAsync.js';
import {assertSafeCaptionTarget,hashCaptionBytes,MAX_CAPTION_BYTES,removeCaptionSafely,UnsafeCaptionPathError} from './captionFs.js';
import {CaptionUndoConflictError,type CaptionUndoEntry,type CaptionUndoSnapshot} from './captionUndo.js';

const stamp=(s:fs.BigIntStats)=>[s.dev,s.ino,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join('/');

export function captionVersion(root:string,entry:CaptionUndoEntry){
  const relative=path.relative(root,entry.capPath).split(path.sep).join('/');
  try{
    if(mediaFile(root,relative)!==entry.capPath)throw new Error();
    const state=fs.lstatSync(entry.capPath,{bigint:true,throwIfNoEntry:false});
    if(!state)return null;
    if(!state.isFile()||state.nlink!==1n)throw new Error();
    return stamp(state);
  }catch{throw new UnsafeCaptionPathError('标注路径已变化',entry.capPath);}
}

function payload(entry:CaptionUndoEntry,after:boolean){
  if(!(after?entry.afterExisted:entry.existed))return null;
  const encoded=after?entry.afterBytesBase64:entry.previousBytesBase64;
  const text=after?entry.afterContent:entry.previousContent;
  const bytes=encoded===null?Buffer.from(text):Buffer.from(encoded,'base64');
  const hash=after?entry.afterSha256:entry.previousSha256;
  if(bytes.length>MAX_CAPTION_BYTES||hash!==null&&hashCaptionBytes(bytes)!==hash)
    throw new Error('标注快照原始字节校验失败 · '+entry.filename);
  return bytes;
}

export function undoChanged(snapshot:CaptionUndoSnapshot,entry:CaptionUndoEntry):never{
  throw new CaptionUndoConflictError('撤销已暂停，标注发生变化 · '+entry.filename,snapshot.snapshotId,[
    {filename:entry.filename,capPath:entry.capPath,reason:'modified',detail:'已保留当前标注和剩余撤销记录'},
  ]);
}

// Read and compare the complete original bytes, including BOM and line endings.
// A second identity check supplements the byte comparison across asynchronous work.
export async function checkBatchTarget(root:string,snapshot:CaptionUndoSnapshot,entry:CaptionUndoEntry,restore:boolean){
  const version=captionVersion(root,entry);
  const observed=await readCaptionFileAtPathAsync(root,entry.capPath);
  const expected=payload(entry,restore);
  const verify=()=>{
    if(observed.readError||observed.unsafeSymlink||observed.exists!==(expected!==null)||
       expected!==null&&!observed.rawBytes?.equals(expected)||captionVersion(root,entry)!==version){
      if(restore)undoChanged(snapshot,entry);
      throw new Error('标注已更改，请刷新后再试 · '+entry.filename);
    }
  };
  verify();
  return verify;
}

function ownsTemp(file:string,identity:fs.BigIntStats){
  const info=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  return info?.isFile()&&info.dev===identity.dev&&info.ino===identity.ino&&info.nlink===1n;
}

export async function publishBatchEntry(root:string,snapshot:CaptionUndoSnapshot,entry:CaptionUndoEntry,
  restore:boolean,guard:()=>Promise<void>,check:()=>void){
  const bytes=payload(entry,!restore);
  const target=entry.capPath;
  assertSafeCaptionTarget(root,target);
  if(bytes===null){
    await guard();
    const verify=await checkBatchTarget(root,snapshot,entry,restore);
    await guard();
    check();
    verify();
    return removeCaptionSafely(root,target);
  }
  const parent=path.dirname(target);
  const temp=path.join(parent,'.stelaxis-cap-'+randomUUID()+'.tmp');
  const handle=await fs.promises.open(temp,'wx+',0o644);
  let owner:fs.BigIntStats|undefined,committed=false;
  try{
    owner=fs.fstatSync(handle.fd,{bigint:true});
    await handle.writeFile(bytes);
    await handle.sync();
    const written=fs.fstatSync(handle.fd,{bigint:true});
    if(written.size!==BigInt(bytes.length)||!ownsTemp(temp,owner))throw new Error('标注暂存文件已变化');
    // Recheck references after the flush and before reading back either file.
    // Recheck once more after the I/O so cancellation or a new lock still wins.
    await guard();
    const actual=Buffer.allocUnsafe(bytes.length);
    for(let offset=0;offset<actual.length;){
      const {bytesRead}=await handle.read(actual,offset,actual.length-offset,offset);
      if(!bytesRead)throw new Error('标注写入不完整');
      offset+=bytesRead;
    }
    const verify=await checkBatchTarget(root,snapshot,entry,restore);
    await guard();
    // No asynchronous gap between the final byte checks and publication.
    check();
    assertSafeCaptionTarget(root,target);
    if(!actual.equals(bytes)||stamp(fs.fstatSync(handle.fd,{bigint:true}))!==stamp(written)||!ownsTemp(temp,owner))
      throw new Error('标注暂存文件已变化');
    verify();
    fs.renameSync(temp,target);
    committed=true;
    return true;
  }finally{
    try{await handle.close();}
    finally{
      if(!committed&&owner){
        try{
          if(fs.realpathSync.native(parent)===parent&&ownsTemp(temp,owner))fs.unlinkSync(temp);
        }catch{/* Never unlink an unrelated replacement when cleanup races another editor. */}
      }
    }
  }
}
