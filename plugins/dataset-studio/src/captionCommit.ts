import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertSafeCaptionTarget } from './captionFs.js';

function owned(file:string, id:fs.BigIntStats) {
  const stat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  return !!stat && stat.isFile() && stat.nlink===1n && id.dev===stat.dev && id.ino===stat.ino;
}

function checkStage(file:string, id:fs.BigIntStats, bytes:Buffer) {
  const changed=new Error('标注暂存文件已变化');
  if(!owned(file,id))throw changed;
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  try {
    const now=fs.fstatSync(fd,{bigint:true});
    if(now.dev!==id.dev||now.ino!==id.ino||now.size!==BigInt(bytes.length))throw changed;
    const data=Buffer.allocUnsafe(bytes.length);
    let offset=0;
    while(offset<data.length){
      const count=fs.readSync(fd,data,offset,data.length-offset,null);
      if(!count)throw changed;
      offset+=count;
    }
    if(!data.equals(bytes))throw changed;
  } finally { fs.closeSync(fd); }
}

// Keep flush latency off the event loop. No await between the last revision
// check and publication, so two editors cannot commit the same revision.
export async function commitCaption<T>(root:string, file:string, bytes:Buffer,
  guard:()=>Promise<void>, recheck:()=>T, rootVerified = false) {
  assertSafeCaptionTarget(root,file,rootVerified);
  const parent=path.dirname(file);
  const temp=path.join(parent,'.stelaxis-cap-'+randomUUID()+'.tmp');
  const fd=await fs.promises.open(temp,'wx',0o644);
  let committed=false,id:fs.BigIntStats|undefined;
  try {
    try {
      id=await fd.stat({bigint:true});
      await fd.writeFile(bytes);
      await fd.sync();
    } finally { await fd.close(); }
    await guard();
    assertSafeCaptionTarget(root,file,rootVerified);
    checkStage(temp,id,bytes);
    const latest=recheck();
    fs.renameSync(temp,file);
    committed=true;
    return latest;
  } finally {
    if(!committed && id) {
      try {
        if(fs.realpathSync.native(parent)===parent && owned(temp,id))fs.unlinkSync(temp);
      } catch { /* Preserve the original error if the album moved or disappeared. */ }
    }
  }
}
