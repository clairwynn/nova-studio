import path from 'node:path';
import {mediaFile,token} from './albumPaths.js';
import {IMAGE_EXTS,MAX_SCAN_DEPTH} from './utils.js';
import {runImageTask} from './imageWorker.js';
import {videoMetadata} from './albumVideo.js';

// A cover request must not build an album index or inspect siblings.
export function thumbnailProbe(){
  const known=new Map<string,string>();
  const pending=new Map<string,Promise<boolean>>();
  return async (root:string,key:string,signal?:AbortSignal):Promise<string|undefined>=>{
    const ext=path.extname(key).toLowerCase();
    const video=['.mp4','.mov','.webm'].includes(ext);
    if((!video&&!IMAGE_EXTS.has(ext))||key.split('/').length>MAX_SCAN_DEPTH+1)return;
    signal?.throwIfAborted();
    try{
      const file=mediaFile(root,key),version=token(file);
      if(known.get(file)===version)return version;
      const identity=JSON.stringify([file,version]);
      let work=pending.get(identity);
      if(!work){
        work=(async()=>{
          if(video){await videoMetadata(file);return true;}
          const result=await runImageTask({kind:'header',file});
          return 'header'in result&&result.header.ok;
        })().finally(()=>pending.delete(identity));
        pending.set(identity,work);
      }
      if(!await work||signal?.aborted||token(mediaFile(root,key))!==version)return;
      known.delete(file);
      known.set(file,version);
      if(known.size>512)known.delete(known.keys().next().value!);
      return version;
    }catch{return;}
  };
}
