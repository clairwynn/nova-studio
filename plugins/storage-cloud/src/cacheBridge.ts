import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import type {ComputeProvider,ComputeSession,EnsureAssetsRequest,EnsureAssetsResult} from '@stelaxis/plugin-sdk';
import {z} from 'zod';
import {verifyCachedBytes} from './cacheFileChecks.js';
import {computeModelCacheKey,touchCacheHit,writeCacheEntryAtomic,CacheFileRecordSchema} from './cacheIndex.js';
import {resolveBatchDownloadTargets,type ResolvedBatchTargetEntry} from './downloadScript.js';
import {resolveModelAssetSource} from './sources.js';
import {pullVerified,pushVerified,remotePath} from './verifiedTransfer.js';
import type {StorageCloudSettings} from './types.js';
import type {Meter} from './transferQueue.js';

export function planAssets(req:EnsureAssetsRequest,settings:StorageCloudSettings){
  if(!req.assets.length)throw new Error('没有模型资产');
  const plans=req.assets.map(asset=>resolveModelAssetSource(asset,{hfEndpoint:settings.hfEndpoint,preferMirror:req.preferMirror}));
  return resolveBatchDownloadTargets(plans,req.remoteTargetDir);
}

const filesScript=String.raw`import os,json,hashlib,base64,sys
from pathlib import Path
root=Path(base64.b64decode(sys.argv[1]).decode())
if not root.is_dir() or root.resolve()!=root: raise ValueError()
rows=[]
for base,dirs,files in os.walk(root):
    dirs[:]=[d for d in dirs if not d.startswith(".")]
    if any((Path(base)/d).is_symlink() for d in dirs): raise ValueError()
    for name in files:
        p=Path(base)/name
        if name.startswith(".") or name.endswith((".lock",".tmp",".part",".metadata")): continue
        if not p.is_file() or p.is_symlink() or not p.stat().st_size: raise ValueError()
        h=hashlib.sha256()
        with p.open("rb") as f:
            for piece in iter(lambda:f.read(1024**2),b''): h.update(piece)
        rows.append(dict(relPath=p.relative_to(root).as_posix(),bytes=p.stat().st_size,sha256=h.hexdigest()))
print("STELAXIS_INDEX:"+json.dumps(rows,separators=(",",":")))
`;

type IO={session:ComputeSession;provider:ComputeProvider;signal:AbortSignal;limitMBps?:number};
export async function listRemote(io:IO,root:string){
  const param=Buffer.from(remotePath(root)).toString('base64');
  const r=await io.provider.exec(io.session,"python3 -I -B - "+param+" <<'STELAXIS_INDEX_PY'\n"+filesScript+"\nSTELAXIS_INDEX_PY",
    {timeoutMs:1800000,signal:io.signal});
  const line=r.stdout.split(/\r?\n/).findLast(s=>s.startsWith('STELAXIS_INDEX:'));
  if(!r.ok||r.exitCode!==0||!line)throw new Error('无法读取整仓文件校验清单');
  const entries=z.array(CacheFileRecordSchema).min(1).max(5000).parse(JSON.parse(line.slice(15)));
  const keys=new Set<string>();
  for(const entry of entries){
    const normalized=entry.relPath.toLowerCase();
    if(keys.has(normalized)||normalized.split('/').some(k=>!k||k.startsWith('.')||/[ .]$|[\\:\x00-\x1f<>?"|*]/.test(k)
      ||/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/.test(k)))throw new Error('云端目录包含无效或重名文件');
    keys.add(normalized);
  }
  return entries;
}

async function serve(entry:ResolvedBatchTargetEntry,cacheRoot:string,io:IO,report:(m:Meter)=>void){
  const input=entry.plan.asset,key=computeModelCacheKey(input);
  if(!input.sha256&&(!/^[a-f0-9]{40,64}$/i.test(input.revision??'')||
    (input.sourceType!=='huggingface'&&input.sourceType!=='modelscope')))return false;
  const hit=await verifyCachedBytes(cacheRoot,key,input.sha256,io.signal);
  if(!hit.valid||!hit.marker||hit.marker.mode!==entry.plan.downloadMode)return false;
  let done=0;
  for(const file of hit.marker.files){
    const dest=entry.plan.downloadMode==='repo'?entry.finalPath+'/'+file.relPath:entry.finalPath;
    await pushVerified({...io,onProgress:p=>report({done:done+p.transferredBytes,total:hit.totalBytes,cacheHit:true})},
      path.join(hit.entryDir,file.relPath),dest,file.sha256);
    done+=file.bytes;
  }
  touchCacheHit(cacheRoot,key);
  return true;
}

async function retain(entry:ResolvedBatchTargetEntry,cacheRoot:string,io:IO,report:(m:Meter)=>void){
  const input=entry.plan.asset,mode=entry.plan.downloadMode;
  fs.mkdirSync(cacheRoot,{recursive:true});
  if(fs.realpathSync.native(cacheRoot)!==path.resolve(cacheRoot))throw new Error('本机缓存目录不可为链接');
  const scratch=path.join(cacheRoot,'.capture-'+randomUUID());
  fs.mkdirSync(scratch);
  const name=path.posix.basename(entry.finalPath);
  const sourcePath=mode==='file'?path.join(scratch,name):scratch;
  try{
    if(mode==='file'){
      const r=await pullVerified({...io,onProgress:p=>report({done:p.transferredBytes,total:p.totalBytes})},entry.finalPath,sourcePath);
      if(input.sha256&&r.sha256!==input.sha256.toLowerCase())throw new Error('本机缓存回传校验失败');
    }else{
      const files=await listRemote(io,entry.finalPath);
      const total=files.reduce((n,f)=>n+f.bytes,0);
      let done=0;
      for(const f of files){
        await pullVerified(io,entry.finalPath+'/'+f.relPath,path.join(scratch,f.relPath),f);
        done+=f.bytes;report({done,total});
      }
    }
    io.signal.throwIfAborted();
    const stored=await writeCacheEntryAtomic({cacheRoot,keyInput:input,mode,sourcePath,expectedSha256:input.sha256,replaceExisting:true,
      entryFileRelPath:mode==='file'?name:undefined,metadata:{role:input.role,targetSubdir:input.targetSubdir,requiresAuth:input.requiresAuth}});
    if(!(await verifyCachedBytes(cacheRoot,stored.cacheKey,input.sha256,io.signal)).valid)throw new Error('本机缓存未通过独立校验');
  }finally{
    if(path.dirname(scratch)===path.resolve(cacheRoot)&&fs.realpathSync.native(scratch)===scratch)
      fs.rmSync(scratch,{recursive:true,force:true,maxRetries:3});
  }
}

export async function withLocalCache(io:IO,req:EnsureAssetsRequest,settings:StorageCloudSettings,
  fetch:(req:EnsureAssetsRequest)=>Promise<EnsureAssetsResult>,report:(m:Meter)=>void):Promise<EnsureAssetsResult>{
  const at=Date.now();
  const batch=planAssets(req,settings);
  if(settings.cacheMode!=='local')return fetch(req);
  const cache=path.resolve(settings.localCacheVolumeDir);
  const misses:ResolvedBatchTargetEntry[]=[];
  for(const entry of batch.entries){
    if(req.useRemoteCache===false||!await serve(entry,cache,io,report))misses.push(entry);
  }
  let transferred=0;
  if(misses.length){
    const response=await fetch({...req,assets:misses.map(e=>e.plan.asset),useRemoteCache:false});
    if(!response.ok)return response;
    transferred=response.downloadedBytes;
    for(const entry of misses)await retain(entry,cache,io,report);
  }
  return {ok:true,resolvedPaths:batch.resolvedPaths,cacheHits:batch.entries.length-misses.length,downloadedBytes:transferred,elapsedMs:Date.now()-at};
}
