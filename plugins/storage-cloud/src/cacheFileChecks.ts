import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {CacheCompleteMarkerSchema,validateCacheMarkerData} from './cacheTypes.js';
import {verifyCacheEntry} from './cacheIndex.js';

export async function hashCachedFile(file:string,signal?:AbortSignal){
  const first=await fs.promises.lstat(file,{bigint:true});
  if(!first.isFile()||first.isSymbolicLink()||first.nlink!==1n)throw new Error('缓存文件类型无效');
  const h=createHash('sha256');
  for await(const chunk of fs.createReadStream(file,{signal}))h.update(chunk);
  const next=await fs.promises.lstat(file,{bigint:true});
  if(!next.isFile()||next.ino!==first.ino||next.dev!==first.dev||next.nlink!==1n||
    next.size!==first.size||next.mtimeNs!==first.mtimeNs||next.ctimeNs!==first.ctimeNs)
    throw new Error('缓存文件在校验时已变化');
  return h.digest('hex');
}

export async function verifyCachedBytes(root:string,key:string,expectedSha256?:string,signal?:AbortSignal){
  const result=verifyCacheEntry(root,key,{expectedSha256,verifySha256:false});
  if(!result.valid||!result.marker)return result;
  try{
    for(const f of result.marker.files){
      signal?.throwIfAborted();
      if(await hashCachedFile(path.join(result.entryDir,f.relPath),signal)!==f.sha256)
        throw new Error('缓存文件摘要不匹配');
    }
    return result;
  }catch{
    signal?.throwIfAborted();
    return {...result,valid:false,reason:'缓存字节校验失败'};
  }
}

export function knownTree(dir:string,key:string):boolean{
  try{
    if(fs.realpathSync.native(dir)!==path.resolve(dir))return false;
    const marker=path.join(dir,'.complete.json');
    const stat=fs.lstatSync(marker);
    if(!stat.isFile()||stat.nlink!==1||stat.size>4*1024**2)return false;
    const parsed=CacheCompleteMarkerSchema.parse(JSON.parse(fs.readFileSync(marker,'utf8')));
    if(validateCacheMarkerData(parsed,key))return false;
    const expected=new Set(parsed.files.map(v=>v.relPath));
    const visit=(base:string,prefix:string):boolean=>fs.readdirSync(base,{withFileTypes:true}).every(entry=>{
      const relative=prefix+entry.name;
      if(entry.isDirectory()&&[...expected].some(name=>name.startsWith(relative+'/')))
        return visit(path.join(base,entry.name),relative+'/');
      return entry.isFile()&&(relative==='.complete.json'||expected.has(relative))&&
        fs.lstatSync(path.join(base,entry.name)).nlink===1;
    });
    return visit(dir,'');
  }catch{return false;}
}
