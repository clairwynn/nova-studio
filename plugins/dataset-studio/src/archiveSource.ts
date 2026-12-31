import fs from 'node:fs';
import {Readable} from 'node:stream';
import {z} from 'zod';
import type {PluginUpload} from '@stelaxis/plugin-sdk';

const maxUpload=512*1024**2;
const maxRead=128*1024;
const chunkSize=64*1024;
export type ArchiveSource=Buffer|Pick<PluginUpload,'size'|'read'>;

// Direct SDK calls and older hosts may still pass a Buffer. The streaming host
// supplies a callable reader, never a user-controlled path or JSON descriptor.
export const archiveSourceSchema=z.union([
  z.instanceof(Buffer).refine(bytes=>bytes.length>0&&bytes.length<=maxUpload),
  z.object({
    size:z.number().int().positive().max(maxUpload),
    sha256:z.string().regex(/^[a-f0-9]{64}$/),
    read:z.function().args(z.number().int().nonnegative(),z.number().int().nonnegative().max(maxRead))
      .returns(z.promise(z.instanceof(Uint8Array))),
  }).strict(),
]);

export const archiveSize=(source:ArchiveSource)=>Buffer.isBuffer(source)?source.length:source.size;

export async function readArchive(source:ArchiveSource,offset:number,length:number,signal?:AbortSignal):Promise<Buffer>{
  signal?.throwIfAborted();
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<0||length>maxRead||
     offset>archiveSize(source)-length)throw new Error('压缩包读取范围无效');
  if(Buffer.isBuffer(source))return source.subarray(offset,offset+length);
  const block=await source.read(offset,length);
  signal?.throwIfAborted();
  if(block.byteLength!==length)throw new Error('压缩包数据不完整');
  return Buffer.from(block.buffer,block.byteOffset,block.byteLength);
}

export function archiveStream(source:ArchiveSource,offset:number,length:number,signal?:AbortSignal){
  return Readable.from((async function*(){
    for(let done=0;done<length;done+=chunkSize){
      yield await readArchive(source,offset+done,Math.min(length-done,chunkSize),signal);
    }
  })(),{objectMode:false});
}

export async function withChildArchive<T>(filename:string,signal:AbortSignal|undefined,consume:(child:ArchiveSource)=>Promise<T>){
  signal?.throwIfAborted();
  const original=await fs.promises.lstat(filename,{bigint:true});
  if(!original.isFile()||original.nlink!==1n)throw new Error('子 ZIP 必须为普通文件');
  if(original.size>BigInt(maxUpload))throw new Error('单个子 ZIP 超过 512 MiB');
  const file=await fs.promises.open(filename,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  try{
    const actual=await file.stat({bigint:true});
    if(actual.dev!==original.dev||actual.ino!==original.ino||actual.size!==original.size)
      throw new Error('子 ZIP 在读取前发生变化');
    return await consume({
      size:Number(actual.size),
      async read(offset,length){
        const bytes=Buffer.allocUnsafe(length);
        for(let pos=0;pos<length;){
          signal?.throwIfAborted();
          const {bytesRead}=await file.read(bytes,pos,length-pos,offset+pos);
          if(!bytesRead)throw new Error('子 ZIP 数据不完整');
          pos+=bytesRead;
        }
        return bytes;
      },
    });
  }finally{await file.close();}
}
