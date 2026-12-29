import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, crc32 } from 'node:zlib';
import AdmZip from 'adm-zip';
import { decodeZipEntryName, validateArchiveEntryPath } from './pathSafety.js';

interface ZipOptions { budget?:{bytes:number;entries:number};signal?:AbortSignal; }
export async function extractZip(buffer:Buffer,dst:string,maxBytes:number,maxFiles:number,options:ZipOptions={}){
  const budget=options.budget??{bytes:0,entries:0};
  options.signal?.throwIfAborted();
  const zip=new AdmZip(buffer);
  if(zip.getEntryCount()>maxFiles-budget.entries)throw new Error('压缩包条目数超出上限');
  const entries=zip.getEntries();
  if(entries.length>maxFiles-budget.entries)throw new Error('压缩包条目数超出上限');
  budget.entries+=entries.length;
  let files=0;
  const paths=new Map<string,{name:string;directory:boolean}>();
  for(const entry of entries){
    options.signal?.throwIfAborted();
    const mode=(entry.header.attr>>>16)&0o170000;
    if(mode!==0&&mode!==0o100000&&mode!==0o040000)throw new Error('ZIP 包含链接或特殊文件');
    const name=decodeZipEntryName(entry.rawEntryName,(entry.header.flags&0x800)!==0);
    const target=validateArchiveEntryPath(dst,name);
    if(target){
      const relative=path.relative(dst,target).split(path.sep);
      let prefix='';
      for(const [index,part] of relative.entries()){
        prefix=prefix?prefix+'/'+part:part;
        const key=prefix.normalize('NFC').toLowerCase();
        const directory=index<relative.length-1||entry.isDirectory;
        const old=paths.get(key);
        if(old&&(old.name!==prefix||!old.directory||!directory))throw new Error('ZIP 包含同名条目：'+name);
        paths.set(key,{name:prefix,directory});
      }
    }
    if(entry.isDirectory){
      if(entry.header.size)throw new Error('ZIP 目录数据无效');
      if(target)await fs.promises.mkdir(target,{recursive:true});
      continue;
    }
    if(!target)throw new Error('ZIP 文件路径为空');
    const {size,compressedSize,method,flags,crc}=entry.header;
    if(!Number.isSafeInteger(size)||size<0||size>maxBytes-budget.bytes)throw new Error('压缩包解压体积超出上限');
    if((flags&1)!==0||(method!==0&&method!==8))throw new Error('ZIP 加密或压缩方法不支持');
    const compressed=entry.getCompressedData();
    if(compressed.length!==compressedSize)throw new Error('ZIP 压缩数据不完整');
    let actual=0,checksum=0;
    const verify=new Transform({transform(bytes:Buffer,_encoding,callback){
      actual+=bytes.length;
      budget.bytes+=bytes.length;
      if(budget.bytes>maxBytes||actual>size)return callback(new Error('压缩包实际解压体积超出上限或声明值'));
      checksum=crc32(bytes,checksum);
      callback(null,bytes);
    }});
    await fs.promises.mkdir(path.dirname(target),{recursive:true});
    const source=Readable.from((function*(){
      for(let i=0;i<compressed.length;i+=64*1024)yield compressed.subarray(i,i+64*1024);
    })());
    const dest=fs.createWriteStream(target,{flags:'wx',mode:0o600});
    if(method===8)await pipeline(source,createInflateRaw(),verify,dest,{signal:options.signal});
    else await pipeline(source,verify,dest,{signal:options.signal});
    if(actual!==size||checksum!==(crc>>>0))throw new Error('ZIP 条目大小或 CRC 校验失败');
    files++;
  }
  return files;
}
