import {createHash} from 'node:crypto';
import fs, {type FileHandle} from 'node:fs/promises';
import path from 'node:path';
import {PassThrough, type Readable, Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify';
import type {PluginUpload} from '@stelaxis/plugin-sdk';

export const ordinaryLimit=4*1024**2;
export const archiveLimit=512*1024**2;
const blockLimit=128*1024;
const archiveTypes=['application/zip','application/octet-stream','application/x-zip-compressed'];

export function acceptBinaryUploads(scope:FastifyInstance){
  scope.addContentTypeParser(archiveTypes,(_request,payload,done)=>done(null,payload));
}

export class UploadError extends Error {
  constructor(readonly statusCode:400|413,message:string){super(message);}
}

export function requestLifetime(request:FastifyRequest,reply:FastifyReply,owner?:AbortSignal){
  const controller=new AbortController();
  const cancel=()=>controller.abort();
  const close=()=>{if(!reply.raw.writableEnded)cancel();};
  request.raw.once('aborted',cancel);
  reply.raw.once('close',close);
  if(request.raw.aborted||reply.raw.destroyed)cancel();
  return {
    signal:owner?AbortSignal.any([owner,controller.signal]):controller.signal,
    dispose(){request.raw.off('aborted',cancel);reply.raw.off('close',close);},
  };
}

async function readBytes(handle:FileHandle,offset:number,length:number,signal:AbortSignal){
  signal.throwIfAborted();
  const bytes=Buffer.allocUnsafe(length);
  for(let read=0;read<length;){
    const result=await handle.read(bytes,read,Math.min(length-read,blockLimit),offset+read);
    signal.throwIfAborted();
    if(!result.bytesRead)throw new UploadError(400,'上传文件不完整');
    read+=result.bytesRead;
  }
  return bytes;
}

interface Staged {
  filename:string;
  upload:PluginUpload;
  legacyBody:()=>Promise<Buffer>;
}

interface UploadOptions {
  dataDir:string;
  signal:AbortSignal;
  limit:typeof ordinaryLimit|typeof archiveLimit;
  allowEmpty?:boolean;
}

// The upload path and file descriptor never come from JSON. Both installer
// and plugin requests use the same byte budget, digest check and cleanup.
export async function withBinaryUpload<T>(source:Readable,headers:FastifyRequest['headers'],
  options:UploadOptions,consume:(staged:Staged)=>Promise<T>){
  const {dataDir,limit,signal}=options;
  signal.throwIfAborted();
  const checksum=headers['x-stelaxis-upload-sha256'];
  const declared=headers['content-length'];
  const tooLarge=()=>new UploadError(413,'上传内容超过 '+limit/1024**2+' MiB');
  if(checksum!==undefined&&(typeof checksum!=='string'||!/^[a-f0-9]{64}$/.test(checksum)))
    throw new UploadError(400,'无效的上传校验值');
  if(declared!==undefined){
    if(!/^\d+$/.test(declared))throw new UploadError(400,'上传体积无效');
    if(Number(declared)>limit)throw tooLarge();
  }
  const scratch=await fs.mkdtemp(path.join(dataDir,'.plugin-upload-'));
  const filename=path.join(scratch,'archive.part');
  try{
    const file=await fs.open(filename,'wx+',0o600);
    try{
      signal.throwIfAborted();
      const digest=createHash('sha256');
      let count=0;
      const sink=new Writable({
        write(chunk:Buffer,_encoding,done){
          count+=chunk.length;
          if(count>limit){done(tooLarge());return;}
          digest.update(chunk);
          file.writeFile(chunk).then(()=>done(),done);
        },
      });
      // Don't destroy the HTTP socket when a chunked request crosses its limit.
      // A separate stream preserves backpressure and lets Fastify send 413.
      const incoming=new PassThrough();
      const fail=(error:Error)=>incoming.destroy(error);
      source.on('error',fail);
      try{
        await pipeline(source.pipe(incoming),sink,{signal});
      }finally{
        source.unpipe(incoming);
        source.off('error',fail);
      }
      signal.throwIfAborted();
      if(!count&&!options.allowEmpty)throw new UploadError(400,'上传内容为空');
      if((declared!==undefined&&Number(declared)!==count)||(await file.stat()).size!==count)
        throw new UploadError(400,'上传文件不完整');
      const sha256=digest.digest('hex');
      if(checksum&&sha256!==checksum)throw new UploadError(400,'上传文件 SHA-256 校验不符');
      const upload:PluginUpload=Object.freeze({
        size:count,sha256,
        async read(offset:number,length:number){
          if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<0||
             length>blockLimit||offset>count-length)throw new RangeError('上传数据读取范围无效');
          return readBytes(file,offset,length,signal);
        },
      });
      signal.throwIfAborted();
      return await consume({filename,upload,legacyBody:()=>readBytes(file,0,count,signal)});
    }finally{await file.close();}
  }finally{
    await fs.rm(scratch,{recursive:true,force:true,maxRetries:3,retryDelay:80});
  }
}
