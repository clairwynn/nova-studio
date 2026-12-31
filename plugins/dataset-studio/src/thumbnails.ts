import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { checksum, mediaFile, token } from './albumPaths.js';
import { runImageTask } from './imageWorker.js';
import type { PluginHttpResponse } from '@stelaxis/plugin-sdk';

const reserved=/^[a-f0-9]{64}\.webp$/;
const diskBudget=128*1024**2;
export function thumbnails(cacheRoot:string,ffmpeg:()=>string|undefined){
  const pending=new Map<string,Promise<Buffer>>();
  let lastTrim=0;
  async function trim(){
    if(Date.now()-lastTrim<15_000)return;
    lastTrim=Date.now();
    const found=await fs.promises.readdir(cacheRoot,{withFileTypes:true});
    const rows=await Promise.all(found.filter(f=>f.isFile()&&reserved.test(f.name)).map(async f=>{
      const file=path.join(cacheRoot,f.name);
      const stat=await fs.promises.lstat(file).catch(()=>null);
      return {file,bytes:stat?.size??0,time:stat?.mtimeMs??0};
    }));
    rows.sort((a,b)=>b.time-a.time);
    let total=0;
    for(const row of rows){
      total+=row.bytes;
      if(total>diskBudget)await fs.promises.unlink(row.file).catch(()=>{});
    }
  }
  async function materialize(hash:string,file:string,version:string,size:number){
    await fs.promises.mkdir(cacheRoot,{recursive:true});
    const target=mediaFile(cacheRoot,hash+'.webp');
    const found=await fs.promises.lstat(target).catch((error:NodeJS.ErrnoException)=>{
      if(error.code!=='ENOENT')throw error;
    });
    if(found?.isFile()&&found.size<=2*1024**2)return fs.promises.readFile(target);
    const result=await runImageTask({kind:'thumb',file,size,ffmpeg:ffmpeg()});
    if(!('bytes'in result)||token(file)!==version)throw new Error('素材已变化，请刷新相册');
    const bytes=Buffer.from(result.bytes);
    const staged=path.join(cacheRoot,'.'+randomUUID()+'.part');
    try{
      await fs.promises.writeFile(staged,bytes,{flag:'wx',mode:0o600});
      await fs.promises.rename(staged,target);
    }finally{await fs.promises.rm(staged,{force:true});}
    void trim().catch(()=>{});
    return bytes;
  }
  return async function thumb(root:string,key:string,size:number,ifNoneMatch?:string,approved?:string):Promise<PluginHttpResponse>{
    const file=mediaFile(root,key),version=token(file);
    if(approved!==undefined&&approved!==version)throw new Error('素材已变化，请刷新相册');
    const hash=checksum(Buffer.from(JSON.stringify([root,key,version,size])));
    const etag='"'+hash+'"';
    const headers={'Cache-Control':'private, max-age=31536000, immutable','ETag':etag,'Content-Type':'image/webp',
      'X-Content-Type-Options':'nosniff'};
    if(ifNoneMatch?.split(',').some(s=>s.trim()===etag||s.trim()==='W/'+etag||s.trim()==='*')){
      const cached=path.join(cacheRoot,hash+'.webp');
      if((await fs.promises.lstat(cached).catch(()=>null))?.isFile()&&token(mediaFile(root,key))===version)
        return {status:304,headers,body:''};
    }
    let result=pending.get(hash);
    if(!result){
      result=materialize(hash,file,version,size).finally(()=>pending.delete(hash));
      pending.set(hash,result);
    }
    const body=await result;
    if(token(mediaFile(root,key))!==version)throw new Error('素材已变化，请刷新相册');
    return {headers,body};
  };
}
