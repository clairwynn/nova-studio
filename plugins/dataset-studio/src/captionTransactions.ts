import fs from 'node:fs';
import path from 'node:path';
import {captionVersion,checkBatchTarget,publishBatchEntry} from './captionBatchCommit.js';
import {normalizePathForCmp} from './pathSafety.js';
import type {CaptionUndoEntry,CaptionUndoSnapshot,CaptionUndoStore} from './captionUndo.js';
import {invalidateDatasetHealthCache} from './analyzer.js';

export interface CaptionChecks {
  signal?:AbortSignal;
  guard?:()=>Promise<void>;
}

const active=new Set<string>();
export async function withCaptionMutation<T>(root:string,action:()=>Promise<T>):Promise<T>{
  const key=normalizePathForCmp(fs.realpathSync.native(root));
  if(active.has(key))throw new Error('相册标注正在更新，请稍后再试');
  active.add(key);
  try{return await action();}
  finally{active.delete(key);}
}

export async function checkCaptionWrite(checks:CaptionChecks){
  checks.signal?.throwIfAborted();
  await checks.guard?.();
  checks.signal?.throwIfAborted();
}

export async function restoreIfOwned(root:string,snapshot:CaptionUndoSnapshot,entry:CaptionUndoEntry,
  checks:CaptionChecks,checkSnapshot:()=>void){
  return publishBatchEntry(root,snapshot,entry,true,()=>checkCaptionWrite(checks),()=>{
    checks.signal?.throwIfAborted();
    checkSnapshot();
  });
}

export async function applyCaptionSnapshot(root:string,snapshot:CaptionUndoSnapshot,store:CaptionUndoStore|undefined,
  checks:CaptionChecks,recheck?:(entry:CaptionUndoEntry)=>void){
  await withCaptionMutation(root,async()=>{
    const applied:CaptionUndoEntry[]=[];
    const origin=fs.statSync(root,{bigint:true});
    const sameRoot=()=>{
      const now=fs.statSync(root,{bigint:true});
      if(!now.isDirectory()||origin.dev!==now.dev||origin.ino!==now.ino)throw new Error('相册目录已被替换');
    };
    try{
      for(const entry of snapshot.entries){
        checks.signal?.throwIfAborted();
        sameRoot();
        captionVersion(root,entry);
        const parent=path.dirname(entry.capPath);
        if(parent!==root)await fs.promises.mkdir(parent,{recursive:true});
        await checkCaptionWrite(checks);
        sameRoot();
        await checkBatchTarget(root,snapshot,entry,false);
        await publishBatchEntry(root,snapshot,entry,false,()=>checkCaptionWrite(checks),()=>{
          checks.signal?.throwIfAborted();
          sameRoot();
          recheck?.(entry);
        });
        applied.push(entry);
      }
      checks.signal?.throwIfAborted();
      if(applied.length)store?.push(root,snapshot);
    }catch(error){
      const remaining:CaptionUndoEntry[]=[];
      // Cancellation stops new work, but must not prevent compensating our own writes.
      for(const entry of applied.reverse()){
        try{
          sameRoot();
          await restoreIfOwned(root,snapshot,entry,{guard:checks.guard},sameRoot);
        }catch{
          try{
            sameRoot();
            await checkBatchTarget(root,snapshot,entry,true);
            remaining.unshift(entry);
          }catch{/* An unrelated edit, deletion or replacement belongs to its author. */}
        }
      }
      if(applied.length)invalidateDatasetHealthCache(root);
      if(remaining.length){
        store?.push(root,{...snapshot,entries:remaining});
        throw new Error('部分标注未能回滚，请在相册中核对并重试撤销',{cause:error});
      }
      throw error;
    }
  });
}
