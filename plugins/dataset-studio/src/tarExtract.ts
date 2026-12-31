import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { validateArchiveEntryPath } from './pathSafety.js';
import { archiveSize,archiveStream,readArchive,type ArchiveSource } from './archiveSource.js';

const BLOCK = 512;
const ZERO = Buffer.alloc(BLOCK);
const MAX_METADATA = 64 * 1024;

class TarReader {
  private pending: Buffer = Buffer.alloc(0);
  readonly iterator: AsyncIterator<Buffer>;

  constructor(source: Readable) { this.iterator = source[Symbol.asyncIterator](); }

  async *take(size: number) {
    while (size) {
      if (!this.pending.length) {
        const next = await this.iterator.next();
        if (next.done) throw new Error('TAR 条目不完整');
        this.pending = next.value;
      }
      const length = Math.min(size, this.pending.length);
      const bytes = this.pending.subarray(0,length);
      this.pending = this.pending.subarray(length);
      size -= length;
      yield bytes;
    }
  }

  async buffer(size: number) {
    const parts: Buffer[] = [];
    for await (const bytes of this.take(size)) parts.push(bytes);
    return Buffer.concat(parts,size);
  }

  async end() {
    if (this.pending.some(value => value !== 0)) throw new Error('TAR 结束标记后存在额外数据');
    let extra = this.pending.length;
    for (;;) {
      const next = await this.iterator.next();
      if (next.done) return;
      extra += next.value.length;
      if (extra > 128 * 1024 || next.value.some(value => value !== 0)) throw new Error('TAR 尾部填充无效');
    }
  }
}

function text(bytes: Buffer) {
  const separator = bytes.indexOf(0);
  return new TextDecoder('utf-8',{fatal:true}).decode(separator < 0 ? bytes : bytes.subarray(0,separator));
}

function octal(bytes: Buffer) {
  const raw = text(bytes).trim();
  if (!/^[0-7]+$/.test(raw)) throw new Error('TAR 数值字段无效');
  return Number.parseInt(raw,8);
}

function pax(data: Buffer) {
  const fields = new Map<string,string>();
  for (let index=0;index<data.length;) {
    const end=data.indexOf(32,index);
    const length=Number(data.subarray(index,end).toString('ascii'));
    if(end<index||!Number.isSafeInteger(length)||length<=end-index+2||index+length>data.length||
        data[index+length-1]!==10)throw new Error('TAR 扩展头无效');
    const field = text(data.subarray(end+1,index+length-1));
    const sep = field.indexOf('=');
    if (sep < 1) throw new Error('TAR 扩展头字段无效');
    const key=field.slice(0,sep);
    if(/sparse|linkpath/i.test(key))throw new Error('TAR 包含链接或稀疏文件');
    fields.set(key,field.slice(sep+1));
    index+=length;
  }
  return fields;
}

export async function extractTar(archive: ArchiveSource, dst: string, maxBytes: number, maxFiles: number,signal?:AbortSignal) {
  const size=archiveSize(archive);
  const magic=await readArchive(archive,0,Math.min(size,2),signal);
  const source=archiveStream(archive,0,size,signal);
  const compressed=magic[0]===31&&magic[1]===139;
  const input=compressed?source.pipe(createGunzip()):source;
  if(compressed)source.once('error',error=>input.destroy(error));
  const reader=new TarReader(input);
  let entries=0,files=0,total=0,extended=new Map<string,string>(),longName:string|undefined;
  try {
    for(;;){
      signal?.throwIfAborted();
      const header=await reader.buffer(BLOCK);
      if(header.equals(ZERO)){
        if(!(await reader.buffer(BLOCK)).equals(ZERO)||extended.size||longName)throw new Error('TAR 结束标记无效');
        await reader.end();
        return files;
      }
      if(++entries>maxFiles)throw new Error('压缩包条目数超出上限');
      let sum=0;
      for(let i=0;i<BLOCK;i++)sum+=i>=148&&i<156?32:header[i]!;
      if(sum!==octal(header.subarray(148,156)))throw new Error('TAR 文件头校验失败');
      const type=header[156];
      let size=octal(header.subarray(124,136));
      if(type===120||type===103||type===76){
        if(size>MAX_METADATA)throw new Error('TAR 扩展头过大');
        const data=await reader.buffer(size);
        if(type===76)longName=text(data);
        else if(type===120)extended=pax(data);
        else if([...pax(data).keys()].some(key=>key==='path'||key==='size'))throw new Error('TAR 全局路径或体积覆盖无效');
      }else{
        if(type!==0&&type!==48&&type!==53)throw new Error('TAR 包含链接或特殊文件');
        const prefix=text(header.subarray(257,263))==='ustar'?text(header.subarray(345,500)):'';
        const name=extended.get('path')??longName??[prefix,text(header.subarray(0,100))].filter(Boolean).join('/');
        size=Number(extended.get('size')??size);
        if(!Number.isSafeInteger(size)||size<0||size>maxBytes-total)throw new Error('压缩包解压体积超出上限');
        const target=validateArchiveEntryPath(dst,name);
        extended.clear();
        longName=undefined;
        if(type===53){
          if(size)throw new Error('TAR 目录数据无效');
          if(target)await fs.promises.mkdir(target,{recursive:true});
        }else{
          if(!target)throw new Error('TAR 文件路径为空');
          await fs.promises.mkdir(path.dirname(target),{recursive:true});
          await pipeline(Readable.from(reader.take(size)),fs.createWriteStream(target,{flags:'wx',mode:0o600}),{signal});
          total+=size;
          files++;
        }
      }
      await reader.buffer((BLOCK-size%BLOCK)%BLOCK);
    }
  }finally{
    input.on('error',()=>{});
    input.destroy();
    source.destroy();
  }
}
