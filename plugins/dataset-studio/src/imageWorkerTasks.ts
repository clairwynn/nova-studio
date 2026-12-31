import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { decodeStill, encodeWebp, flatten, hasAlpha } from './imageCodecs.js';
import { inspectImageFile, type ImageFormat, type ImageHeaderResult } from './imageHeader.js';
import { computeByteHistogram, computePngRgbFingerprint, extractJpegScanHash } from './imageFingerprint.js';

export type ImageTask = { kind:'header'|'flatten';file:string }
  | {kind:'headers';files:string[]}
  | {kind:'thumb';file:string;size:number;ffmpeg?:string}
  | {kind:'features';file:string;format:ImageFormat};
export interface Features { rgb?:Uint8Array;scan?:string;hist?:Float64Array; }
export type ImageResult = {header:ImageHeaderResult;alpha:boolean}
  | {headers:{header:ImageHeaderResult;alpha:boolean}[]}
  | {bytes:Uint8Array}|{features:Features};

async function stillThumb(file:string,size:number){
  const header=inspectImageFile(file);
  if((header.format!=='png'&&header.format!=='webp')||!header.ok||!header.width||!header.height||
     header.width*header.height>40_000_000||fs.statSync(file).size>128*1024**2)throw new Error('原图超出缩略图处理范围');
  const image=await decodeStill(fs.readFileSync(file),header.format);
  const scale=Math.min(1,size/Math.max(image.width,image.height));
  const width=Math.max(1,Math.round(image.width*scale)),height=Math.max(1,Math.round(image.height*scale));
  const data=new Uint8ClampedArray(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const sy=Math.min(image.height-1,Math.floor(y/scale)),sx=Math.min(image.width-1,Math.floor(x/scale));
    const index=(sy*image.width+sx)*4;
    data.set(image.data.subarray(index,index+4),(y*width+x)*4);
  }
  return encodeWebp({data,width,height,colorSpace:'srgb'});
}

function localProgram(file:string){
  if(!path.isAbsolute(file)||/^[\\/]{2}/.test(file))return false;
  if(process.platform==='win32'&&!/^[a-z]:[\\/][^:]+$/i.test(file))return false;
  const supported=process.platform==='win32'?/^ffmpeg(?:-[a-z0-9_.-]+)?\.exe$/i:/^ffmpeg(?:-[a-zA-Z0-9_.-]+)?$/;
  if(!supported.test(path.basename(file)))return false;
  try{
    const resolved=fs.realpathSync.native(file);
    return !/^[\\/]{2}/.test(resolved)&&supported.test(path.basename(resolved))&&fs.statSync(resolved).isFile();
  }catch{return false;}
}

function externalThumb(file:string,size:number,program?:string):Promise<Buffer>{
  const name=process.platform==='win32'?'ffmpeg.exe':'ffmpeg';
  const configured=typeof program==='string'?program.trim():'';
  if(configured&&!localProgram(configured))throw new Error('请选择可信的本机 FFmpeg 程序');
  const binary=configured||(process.env.PATH??'').split(path.delimiter)
    .filter(entry=>path.isAbsolute(entry)&&!/^[\\/]{2}/.test(entry))
    .map(entry=>path.join(entry,name)).find(localProgram);
  if(!binary)throw new Error('该格式的缩略图需要可用的本机 FFmpeg');
  const video=/\.(mp4|mov|webm)$/i.test(file);
  const demuxer=video?(file.toLowerCase().endsWith('.webm')?'matroska':'mov'):'image2';
  const scale='scale=min('+size+'\\,iw):min('+size+'\\,ih):force_original_aspect_ratio=decrease';
  return new Promise((resolve,reject)=>{
    execFile(binary,['-hide_banner','-loglevel','error','-nostdin','-protocol_whitelist','file,pipe',
      '-f',demuxer,...(video?[]:['-pattern_type','none']),'-threads','1','-i',file,'-frames:v','1','-an','-sn','-dn','-vf',scale,
      '-c:v','libwebp','-threads','1','-f','webp','pipe:1'],
      {encoding:'buffer',windowsHide:true,maxBuffer:2*1024**2,timeout:20_000},(error,bytes)=>{
        if(error||!Buffer.isBuffer(bytes)||bytes.toString('ascii',8,12)!=='WEBP')
          reject(new Error('该格式的缩略图需要可用的本机 FFmpeg'));
        else resolve(bytes);
      });
  });
}

export async function execute(input:ImageTask):Promise<ImageResult>{
  if(input.kind==='header'){
    const header=inspectImageFile(input.file);
    return {header,alpha:header.ok&&hasAlpha(input.file)};
  }
  if(input.kind==='headers'){
    return {headers:input.files.map(file=>{
      const header=inspectImageFile(file);
      return {header,alpha:header.ok&&hasAlpha(file)};
    })};
  }
  if(input.kind==='flatten')return {bytes:await flatten(fs.readFileSync(input.file))};
  if(input.kind==='thumb'){
    const bytes=/\.(png|webp)$/i.test(input.file)?await stillThumb(input.file,input.size):
      await externalThumb(input.file,input.size,input.ffmpeg);
    return {bytes};
  }
  if(input.kind!=='features')throw new Error('图像处理请求无效');
  const bytes=fs.readFileSync(input.file);
  if(input.format==='png')return {features:{rgb:computePngRgbFingerprint(bytes)??undefined}};
  const scan=input.format==='jpeg'?extractJpegScanHash(bytes):null;
  return {features:scan?{scan}:{hist:computeByteHistogram(bytes)}};
}
