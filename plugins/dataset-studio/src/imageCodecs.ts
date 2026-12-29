import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import decode, { init as initDecode } from '@jsquash/webp/decode.js';
import encode, { init as initEncode } from '@jsquash/webp/encode.js';
import { simd } from 'wasm-feature-detect';
import { inspectImageBuffer } from './imageHeader.js';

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

const pngSignature=Buffer.from([137,80,78,71,13,10,26,10]);

function pngFlags(read:(head:Buffer,pos:number)=>number,size:number){
  const head=Buffer.alloc(32);
  if(read(head,0)<26||!head.subarray(0,8).equals(pngSignature))return {alpha:false,animated:false};
  let alpha=head[25]===4||head[25]===6, animated=false;
  for(let pos=8;pos+12<=size;){
    if(read(head,pos)<8)break;
    const length=head.readUInt32BE(0), name=head.toString('ascii',4,8);
    if(length>size-pos-12)break;
    if(name==='tRNS')alpha=true;
    if(name==='acTL'&&length===8)animated=true;
    if(name==='IDAT'||name==='IEND')break;
    pos+=length+12;
  }
  return {alpha,animated};
}

export function hasAlpha(file:string):boolean{
  if(!/\.(png|webp|bmp)$/i.test(file))return false;
  const head=Buffer.alloc(70);
  const fd=fs.openSync(file,'r');
  try{
    const read=(bytes:Buffer,pos:number)=>fs.readSync(fd,bytes,0,bytes.length,pos);
    const count=read(head,0);
    if(count>=26&&head.subarray(0,8).equals(pngSignature))return pngFlags(read,fs.fstatSync(fd).size).alpha;
    if(count>=25&&head.toString('ascii',8,12)==='WEBP'){
      const type=head.toString('ascii',12,16);
      return (type==='VP8X' && !!(head[20]!&16)) || (type==='VP8L' && !!(head[24]!&16));
    }
    return count>=70&&head.toString('ascii',0,2)==='BM'&&
      head.readUInt16LE(28)===32&&head.readUInt32LE(14)>=56&&head.readUInt32LE(66)===0xff000000;
  }finally{fs.closeSync(fd);}
}

const onWhite=(value:number,alpha:number)=>Math.round((value*alpha+255*(255-alpha))/255);
export async function flatten(raw:Buffer){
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
  if(format!=='png'&&format!=='webp')throw new Error('不支持该图像格式');
  if(format==='webp'){
    if(raw.toString('ascii',12,16)==='VP8X'&&(raw[20]!&2))throw new Error('无法将动画作为静态图覆盖');
    await readyWebp();
  }else if(pngFlags((head,pos)=>raw.copy(head,0,pos,pos+head.length),raw.length).animated)throw new Error('无法覆盖动画图片');
  const rgba=await decodeStill(raw,format);
  if(rgba.width!==width||rgba.height!==height || rgba.data.length!==width*height*4)throw new Error('像素布局不符');
  for(let i=0;i<rgba.data.length;i+=4){
    for(let n=0;n<3;n++)rgba.data[i+n]=onWhite(rgba.data[i+n]!,rgba.data[i+3]!);
    rgba.data[i+3]=255;
  }
  return format==='png' ? PNG.sync.write(rgba as PNG,{colorType:2,inputColorType:6,inputHasAlpha:true}) :
    Buffer.from(await encode(rgba as ImageData,{lossless:1, quality:100}));
}

export async function decodeStill(raw:Buffer,format:'png'|'webp'){
  if(format==='png')return PNG.sync.read(raw);
  await readyWebp();
  return decode(Uint8Array.from(raw).buffer);
}

export async function encodeWebp(image:ImageData){
  await readyWebp();
  return Buffer.from(await encode(image,{quality:78,method:3}));
}
