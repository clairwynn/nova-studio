import fs from 'node:fs';
import type { PluginHttpResponse } from '@stelaxis/plugin-sdk';
import { mediaFile, token } from './albumPaths.js';
import { inspectImageBuffer } from './imageHeader.js';

const maxBytes=12*1024**2;
const maxPixels=24_000_000;

export async function jpegThumbnailSource(root:string,key:string,signal:AbortSignal,approved?:string):Promise<PluginHttpResponse>{
  if(!/\.jpe?g$/i.test(key))return {status:415,body:{error:'本机缩放仅支持 JPEG'}};
  const file=mediaFile(root,key),version=token(file),expected=await fs.promises.lstat(file);
  if(approved!==undefined&&approved!==version)return {status:409,body:{error:'素材已变化，请刷新相册'}};
  const handle=await fs.promises.open(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  try{
    const stat=await handle.stat();
    if(stat.dev!==expected.dev||stat.ino!==expected.ino||stat.nlink>1)
      return {status:409,body:{error:'素材已变化，请刷新相册'}};
    if(!stat.isFile()||stat.size>maxBytes)return {status:422,body:{error:'JPEG 未能生成预览，原文件超过 12 MiB'}};
    const bytes=Buffer.alloc(stat.size);
    let offset=0;
    while(offset<bytes.length){
      signal.throwIfAborted();
      const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
      if(!bytesRead)break;
      offset+=bytesRead;
    }
    if(offset!==bytes.length||version!==token(mediaFile(root,key)))return {status:409,body:{error:'素材已变化，请刷新相册'}};
    const header=inspectImageBuffer(bytes);
    if(!header.ok||header.format!=='jpeg'||!header.width||!header.height||header.width*header.height>maxPixels)
      return {status:422,body:{error:'JPEG 无法读取或超过 2400 万像素'}};
    return {headers:{'Content-Type':'image/jpeg','Cache-Control':'no-store','Content-Length':String(bytes.length),
      'X-Content-Type-Options':'nosniff'},body:bytes};
  }finally{await handle.close();}
}
