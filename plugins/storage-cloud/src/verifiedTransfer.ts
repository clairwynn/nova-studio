import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import type {FileHandle} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import type {ComputeProvider,ComputeSession,TransferOptions} from '@stelaxis/plugin-sdk';
import {z} from 'zod';
export const stride=12*1024**2;
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const receipt=z.object({bytes:z.number().int().positive().safe(),sha256:sha});
const inventory=z.object({parts:z.record(z.string(),sha),ready:z.boolean(),conflict:z.boolean().optional()});
const marker='STELAXIS_TRANSFER:';
export function remotePath(value:string){
  if(!/^\/(?:content|root\/\.stelaxis)\/.+/u.test(value)||value.length>2000||/[\0-\x1f\\]/.test(value)||
     value.split('/').slice(1).some(p=>!p||p==='.'||p==='..'||p.length>240))throw new Error('传输路径无效');
  return value;
}
function sameTransferFile(expected:fs.BigIntStats,actual:fs.BigIntStats){
  return actual.isFile()&&!actual.isSymbolicLink()&&actual.nlink===1n&&expected.ino===actual.ino&&
    expected.dev===actual.dev&&expected.size===actual.size&&expected.mtimeNs===actual.mtimeNs&&expected.ctimeNs===actual.ctimeNs;
}
export async function hashFile(file:string,signal?:AbortSignal){
  signal?.throwIfAborted();
  const expected=fs.lstatSync(file,{bigint:true});
  if(!expected.isFile()||expected.isSymbolicLink()||expected.nlink!==1n||expected.size<=0n||
    expected.size>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('仅支持独立且非空的普通文件');
  const handle=await fs.promises.open(file,'r');
  try{
    if(!sameTransferFile(expected,await handle.stat({bigint:true})))throw new Error('传输源已变化');
    const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024),size=Number(expected.size);
    let offset=0;
    while(offset<size){
      signal?.throwIfAborted();
      const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,size-offset),offset);
      if(!bytesRead)throw new Error('传输源在读取时截断');
      offset+=bytesRead;
      hash.update(buffer.subarray(0,bytesRead));
    }
    signal?.throwIfAborted();
    if(!sameTransferFile(expected,await handle.stat({bigint:true}))||
      !sameTransferFile(expected,fs.lstatSync(file,{bigint:true})))throw new Error('传输源已变化');
    return {bytes:size,sha256:hash.digest('hex')};
  }finally{await handle.close();}
}
export const remoteSource=String.raw`import base64,os,hashlib,json,sys
from pathlib import Path
a=json.loads(base64.b64decode(sys.argv[1]))
dest=Path(a['path'])
def ensure(p):
    for x in (p,*p.parents):
        if x.is_symlink(): raise RuntimeError("unsafe link")
def stat(p):
    ensure(p)
    if not p.is_file() or p.stat().st_nlink!=1: raise RuntimeError("invalid file")
    h=hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda:f.read(2**20),b''): h.update(chunk)
    return dict(bytes=p.stat().st_size,sha256=h.hexdigest())
def emit(d):
    print("STELAXIS_TRANSFER:"+json.dumps(d,separators=(",",":")))
ensure(dest)
if a['op']=='stat':
    emit(stat(dest))
    raise SystemExit()
root=Path(a['root'])
ensure(root)
target=dict(bytes=a['bytes'],sha256=a['sha256'])
dest.parent.mkdir(parents=True,exist_ok=True)
if a['op']=='inspect':
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    parts={}
    for p in root.iterdir():
        if p.name.isdecimal() and int(p.name)<a['count']:
            parts[p.name]=stat(p)['sha256']
    match=dest.exists() and stat(dest)==target
    emit(dict(ready=match,conflict=dest.exists() and not match,parts=parts))
elif a['op']=='commit':
    stage=dest.with_name('.stelaxis-'+a['sha256']+'.part')
    ensure(stage)
    if stage.exists() and (not stage.is_file() or stage.stat().st_nlink!=1):
        raise RuntimeError("staging conflict")
    if stage.exists(): stage.unlink()
    with stage.open('xb') as out:
        for i in range(a['count']):
            p=root/str(i)
            ensure(p)
            if not p.is_file() or p.stat().st_nlink!=1: raise RuntimeError("bad part")
            with p.open('rb') as f:
                for chunk in iter(lambda:f.read(2**20),b''): out.write(chunk)
        out.flush()
        os.fsync(out.fileno())
    if stat(stage)!=target: raise RuntimeError("SHA-256 mismatch")
    if dest.exists():
        if stat(dest)!=target: raise RuntimeError("target exists")
        stage.unlink()
    else:
        os.link(stage,dest)
        stage.unlink()
    verified=stat(dest)
    if verified!=target: raise RuntimeError("post-write verification failed")
    for i in range(a['count']): (root/str(i)).unlink(missing_ok=True)
    try: root.rmdir()
    except OSError: pass
    emit(verified)
`;

type SessionIO={provider:ComputeProvider;session:ComputeSession;signal?:AbortSignal;
  onProgress?:TransferOptions['onProgress'];limitMBps?:number};
async function execute<T>(io:SessionIO,args:Record<string,unknown>,schema:z.ZodType<T>){
  io.signal?.throwIfAborted();
  const encoded=Buffer.from(JSON.stringify(args)).toString('base64');
  const script="python3 -I -B - "+encoded+" <<'STELAXIS_TRANSFER_PY'\n"+remoteSource+"\nSTELAXIS_TRANSFER_PY\n";
  const r=await io.provider.exec(io.session,script,{signal:io.signal,timeoutMs:30*60_000});
  io.signal?.throwIfAborted();
  if(!r.ok||r.exitCode!==0)throw new Error('远端读写或 SHA-256 校验不通过，已保留可重试的分片');
  const row=r.stdout.split(/\r?\n/).findLast(l=>l.startsWith(marker));
  if(!row)throw new Error('缺少远端校验回执');
  return schema.parse(JSON.parse(row.slice(marker.length)));
}

export async function pushVerified(io:SessionIO,local:string,target:string,expected?:string){
  io.signal?.throwIfAborted();
  const dest=remotePath(target),sourceStat=fs.lstatSync(local,{bigint:true}),source=await hashFile(local,io.signal);
  const unchanged=async(handle?:FileHandle)=>{
    if(!sameTransferFile(sourceStat,fs.lstatSync(local,{bigint:true}))||
      handle&&!sameTransferFile(sourceStat,await handle.stat({bigint:true})))throw new Error('传输源已变化');
    io.signal?.throwIfAborted();
  };
  await unchanged();
  if(expected&&source.sha256!==sha.parse(expected.toLowerCase()))throw new Error('本机 SHA-256 校验不通过');
  const count=Math.ceil(source.bytes/stride);
  const root='/content/.stelaxis/transfers/'+createHash('sha256').update(dest+'@'+source.sha256).digest('hex');
  const data={path:dest,...source,count,root};
  const state=await execute(io,{...data,op:'inspect'},inventory);
  await unchanged();
  if(state.conflict)throw new Error('目标已存在，请跳过或重命名');
  if(state.ready){io.onProgress?.({transferredBytes:source.bytes,totalBytes:source.bytes});return source;}
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'sx-transfer-')),part=path.join(temp,'chunk');
  let fd:FileHandle|undefined;
  try{
    fd=await fs.promises.open(local,'r');
    await unchanged(fd);
    const buffer=Buffer.allocUnsafe(Math.min(stride,source.bytes));
    for(let i=0;i<count;i++){
      io.signal?.throwIfAborted();
      const size=Math.min(stride,source.bytes-i*stride);
      let done=0;
      while(done<size){
        const n=await fd.read(buffer,done,size-done,i*stride+done);
        if(!n.bytesRead)throw new Error('本机文件提前结束');
        done+=n.bytesRead;
      }
      await unchanged(fd);
      const chunk=buffer.subarray(0,size);
      if(state.parts[String(i)]!==createHash('sha256').update(chunk).digest('hex')){
        const start=Date.now();
        await fs.promises.writeFile(part,chunk,{signal:io.signal,mode:0o600});
        await io.provider.uploadFile(io.session,part,root+'/'+i,{signal:io.signal});
        if(io.limitMBps){
          const delay=size*1000/(io.limitMBps*1024**2)-(Date.now()-start);
          if(delay>0)await pause(delay,undefined,{signal:io.signal});
        }
      }
      io.onProgress?.({transferredBytes:i*stride+size,totalBytes:source.bytes,chunkIndex:i+1,totalChunks:count});
    }
    await unchanged(fd);
    const verified=await execute(io,{...data,op:'commit'},receipt);
    if(verified.bytes!==source.bytes||verified.sha256!==source.sha256)throw new Error('两端文件校验不一致');
    return verified;
  }finally{
    try{await fd?.close();}
    finally{fs.rmSync(part,{force:true});fs.rmdirSync(temp);}
  }
}

export function inspectRemote(io:SessionIO,source:string){
  return execute(io,{path:remotePath(source),op:'stat'},receipt);
}
export async function pullVerified(io:SessionIO,source:string,target:string,expected?:{bytes:number;sha256:string}){
  const remote=await inspectRemote(io,source);
  if(expected&&(expected.bytes!==remote.bytes||expected.sha256!==remote.sha256))throw new Error('远端文件已更改');
  const dir=path.dirname(target);
  fs.mkdirSync(dir,{recursive:true});
  if(path.normalize(fs.realpathSync.native(dir))!==path.resolve(dir))throw new Error('禁止通过目录链接写入');
  const tmp=path.join(dir,'.'+randomUUID()+'.part');
  try{
    await io.provider.downloadFile(io.session,source,tmp,{signal:io.signal,onProgress:io.onProgress,maxMBps:io.limitMBps});
    const local=await hashFile(tmp,io.signal);
    if(local.bytes!==remote.bytes||local.sha256!==remote.sha256)throw new Error('回传文件校验不通过');
    io.signal?.throwIfAborted();
    for(let n=0;n<=9999;n++){
      const ext=path.extname(target);
      const file=n?path.join(dir,path.basename(target,ext)+' ('+n+')'+ext):target;
      try{fs.linkSync(tmp,file);return {path:file,...local};}
      catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
    }
    throw new Error('同名文件过多');
  }finally{fs.rmSync(tmp,{force:true});}
}
