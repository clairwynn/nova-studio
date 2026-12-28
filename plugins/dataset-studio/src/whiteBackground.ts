import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import decode, { init as initDecode } from '@jsquash/webp/decode.js';
import encode, { init as initEncode } from '@jsquash/webp/encode.js';
import { simd } from 'wasm-feature-detect';
import { inspectImageBuffer } from './imageHeader.js';
import { checksum, mediaFile, publishNew } from './albumPaths.js';

function codec(file:string){
  const shipped=fileURLToPath(new URL('../codecs/'+path.basename(file),import.meta.url));
  const src=fs.existsSync(shipped) ? shipped : createRequire(import.meta.url).resolve('@jsquash/webp/codec/'+file);
  return new WebAssembly.Module(Uint8Array.from(fs.readFileSync(src)));
}
let codecs:Promise<void>|undefined;
export async function readyWebp(){
  return codecs??=(async()=>{
    const enc=await simd()?'enc/webp_enc_simd.wasm':'enc/webp_enc.wasm';
    await initDecode(codec('dec/webp_dec.wasm') as Parameters<typeof initDecode>[0]);
    await initEncode(codec(enc) as Parameters<typeof initEncode>[0]);
  })();
}

export function hasAlpha(file:string):boolean{
  if(!/\.(png|webp|bmp)$/i.test(file))return false;
  const head=Buffer.alloc(4096);
  const fd=fs.openSync(file,'r');
  try{fs.readSync(fd,head);}finally{fs.closeSync(fd);}
  if(head.toString('ascii',1,4)==='PNG'){
    if(head[25]===4||head[25]===6)return true;
    for(let at=8;at+12<=head.length;at+=12+head.readUInt32BE(at)){
      const kind=head.toString('ascii',at+4,at+8);
      if(kind==='tRNS')return true;
      if(kind==='IDAT')break;
    }
  }else if(head.toString('ascii',8,12)==='WEBP'){
    const type=head.toString('ascii',12,16);
    return (type==='VP8X' && !!(head[20]!&16)) || (type==='VP8L' && !!(head[24]!&16));
  }else if(head.toString('ascii',0,2)==='BM'){
    return head.readUInt16LE(28)===32 && head.readUInt32LE(14)>=56 && head.readUInt32LE(66)===0xff000000;
  }
  return false;
}

const onWhite=(value:number,alpha:number)=>Math.round((value*alpha+255*(255-alpha))/255);
async function flatten(raw:Buffer){
  const {ok,width,height,format}=inspectImageBuffer(raw);
  if(!ok||!width||!height||width*height>40_000_000)throw new Error('图片损坏或像素数超出转换限制');
  if(format==='bmp'){
    const offset=raw.readUInt32LE(10);
    if(offset+4*width*height>raw.length||raw.readUInt16LE(28)!==32 || raw.readUInt32LE(66)!==0xff000000)
      throw new Error('不支持该 BMP 通道布局');
    const bytes=Buffer.from(raw);
    for(let i=offset;i<offset+width*height*4;i+=4){
      for(let n=0;n<3;n++)bytes[i+n]=onWhite(bytes[i+n]!,bytes[i+3]!);
      bytes[i+3]=255;
    }
    bytes.writeUInt32LE(0,66);
    return bytes;
  }
  if(!['png','webp'].includes(format))throw new Error('不支持该图像格式');
  if(format==='webp'){
    if(raw.toString('ascii',12,16)==='VP8X'&&(raw[20]!&2))throw new Error('无法将动画作为静态图覆盖');
    await readyWebp();
  }else if(raw.subarray(0,4096).includes(Buffer.from('acTL')))throw new Error('无法覆盖动画图片');
  const rgba=format==='png'?PNG.sync.read(raw):await decode(Uint8Array.from(raw).buffer);
  if(rgba.width!==width||rgba.height!==height || rgba.data.length!==width*height*4)throw new Error('像素布局不符');
  for(let i=0;i<rgba.data.length;i+=4){
    for(let n=0;n<3;n++)rgba.data[i+n]=onWhite(rgba.data[i+n]!,rgba.data[i+3]!);
    rgba.data[i+3]=255;
  }
  return format==='png' ? PNG.sync.write(rgba as PNG,{colorType:2,inputColorType:6,inputHasAlpha:true}) :
    Buffer.from(await encode(rgba as ImageData,{lossless:1, quality:100}));
}

/** Verify exclusive backups before replacing anything. A later failure unwinds the entire selection. */
export async function whiten(root:string,names:string[],guard:()=>Promise<void>){
  const staged:{key:string; backup:string; original:string; converted:string; temp:string}[]=[];
  const changes:typeof staged=[];
  try{
    for(const key of new Set(names)){
      const file=mediaFile(root,key);
      if(!hasAlpha(file))continue;
      if(fs.statSync(file).size>128*1024**2)throw new Error('素材超过 128 MiB');
      const raw=fs.readFileSync(file),original=checksum(raw);
      const backup=mediaFile(root,'_原图/'+key,true);
      if(!fs.existsSync(backup))publishNew(backup,raw);
      if(checksum(fs.readFileSync(backup))!==original)throw new Error('原图备份已存在且内容不同，未覆盖');
      const image=await flatten(raw);
      const converted=checksum(image);
      const tmpKey=key+'.'+randomUUID()+'.part',temp=mediaFile(root,tmpKey);
      publishNew(temp,image);
      staged.push({key,backup,original,converted,temp});
      const result=inspectImageBuffer(fs.readFileSync(temp));
      if(!result.ok || checksum(fs.readFileSync(temp))!==converted)throw new Error('白底文件写入校验失败');
    }
    await guard();
    for(const op of staged){
      const file=mediaFile(root,op.key);
      if(checksum(fs.readFileSync(file))!==op.original || checksum(fs.readFileSync(op.backup))!==op.original)
        throw new Error('素材已变化，未覆盖');
      fs.renameSync(op.temp,file);
      changes.push(op);
      if(checksum(fs.readFileSync(file))!==op.converted || hasAlpha(file))throw new Error('转换后仍有透明通道');
    }
    return {converted:changes.length,skipped:names.length-changes.length};
  }catch(error){
    for(const op of changes.reverse()){
      const file=mediaFile(root,op.key);
      if(checksum(fs.readFileSync(file))===op.converted && checksum(fs.readFileSync(op.backup))===op.original){
        fs.copyFileSync(op.backup,op.temp,fs.constants.COPYFILE_EXCL);
        fs.renameSync(op.temp,file);
      }
    }
    throw error;
  }finally{
    for(const op of staged)fs.rmSync(op.temp,{force:true});
  }
}
