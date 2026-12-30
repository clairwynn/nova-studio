import {createHash} from 'node:crypto';
import fs from 'node:fs';

const cache=new Map<string,{stamp:string;sha256:string}>();
const capacity=128;

export async function localModelDigest(file:string,signal?:AbortSignal):Promise<string>{
  signal?.throwIfAborted();
  const fingerprint=async()=>{
    const st=await fs.promises.lstat(file);
    if(!st.isFile()||st.nlink!==1||await fs.promises.realpath(file)!==file)throw new Error('本机模型地址已变化');
    return JSON.stringify([st.size,st.mtimeMs,st.ctimeMs,st.ino]);
  };
  const stamp=await fingerprint(),previous=cache.get(file);
  if(previous?.stamp===stamp){
    cache.delete(file);cache.set(file,previous);
    return previous.sha256;
  }
  const h=createHash('sha256');
  for await(const chunk of fs.createReadStream(file,{signal}))h.update(chunk);
  if(await fingerprint()!==stamp)throw new Error('模型在核验期间已变化');
  const sha256=h.digest('hex');
  cache.set(file,{stamp,sha256});
  if(cache.size>capacity){
    const oldest=cache.keys().next().value;
    if(oldest)cache.delete(oldest);
  }
  return sha256;
}
