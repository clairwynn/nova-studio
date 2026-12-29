import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, crc32 } from 'node:zlib';
import AdmZip from 'adm-zip';
import { decodeZipEntryName, validateArchiveEntryPath } from './pathSafety.js';

export async function extractZip(buffer:Buffer,dst:string,maxBytes:number,maxFiles:number){
  const zip=new AdmZip(buffer);
  if(zip.getEntryCount()>maxFiles)throw new Error('压缩包条目数超出上限');
  const entries=zip.getEntries();
  if(entries.length>maxFiles)throw new Error('压缩包条目数超出上限');
  let total=0,files=0;
  for(const entry of entries){
    const mode=(entry.header.attr>>>16)&0o170000;
    if(mode!==0&&mode!==0o100000&&mode!==0o040000)throw new Error('ZIP 包含链接或特殊文件');
    const name=decodeZipEntryName(entry.rawEntryName,(entry.header.flags&0x800)!==0);
    const target=validateArchiveEntryPath(dst,name);
    if(entry.isDirectory){
      if(entry.header.size)throw new Error('ZIP 目录数据无效');
      if(target)await fs.promises.mkdir(target,{recursive:true});
      continue;
    }
    if(!target)throw new Error('ZIP 文件路径为空');
    const {size,compressedSize,method,flags,crc}=entry.header;
    if(!Number.isSafeInteger(size)||size<0||size>maxBytes-total)throw new Error('压缩包解压体积超出上限');
    if((flags&1)!==0||(method!==0&&method!==8))throw new Error('ZIP 加密或压缩方法不支持');
    const compressed=entry.getCompressedData();
    if(compressed.length!==compressedSize)throw new Error('ZIP 压缩数据不完整');
    let actual=0,checksum=0;
    const verify=new Transform({transform(bytes:Buffer,_encoding,callback){
      actual+=bytes.length;
      total+=bytes.length;
      if(total>maxBytes||actual>size)return callback(new Error('压缩包实际解压体积超出上限或声明值'));
      checksum=crc32(bytes,checksum);
      callback(null,bytes);
    }});
    await fs.promises.mkdir(path.dirname(target),{recursive:true});
    const source=Readable.from((function*(){
      for(let i=0;i<compressed.length;i+=64*1024)yield compressed.subarray(i,i+64*1024);
    })());
    const dest=fs.createWriteStream(target,{flags:'wx',mode:0o600});
    if(method===8)await pipeline(source,createInflateRaw(),verify,dest);
    else await pipeline(source,verify,dest);
    if(actual!==size||checksum!==(crc>>>0))throw new Error('ZIP 条目大小或 CRC 校验失败');
    files++;
  }
  return files;
}
