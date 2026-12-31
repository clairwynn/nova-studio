import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatasetMedia, DatasetProvider } from '@stelaxis/plugin-sdk';
import { verifyLocal } from './checkpoints.js';

type Kind = 'video' | 'edit';
type Member = { name:string; key:string; revision:string; bytes:number; sha256:string; role:'video'|'image'|'caption' };
export interface MediaAlbum {
  kind:Kind; id:string; provider:string; root:string; revision:string; digest:string; files:Member[];
}
const sha = (data:Buffer|string) => createHash('sha256').update(data).digest('hex');
const image = /\.(?:jpe?g|png|bmp|webp)$/i;
const video = /\.(?:mp4|mov|webm)$/i;
const privateText = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:hf_|ghp_|sk-)[A-Za-z0-9_-]{12,}|\bBearer\s+[a-zA-Z0-9_./~+=-]{8,}|https?:\/\/[^\s/]*@/i;
const assignment = /(?:^|[\s"'?&;])(?:[a-z0-9_-]*[_-])?(?:api[_-]?key|token|password|secret|cookie|authorization)["']?\s*[:=]\s*["']?[a-z0-9._/+=-]+/i;
const bad = () => new Error('相册包含无效、重复或已变化的素材，请刷新并重新检查');

function pairKey(key:string,source:boolean) {
  const stem=key.replace(image,'');
  const folder=/^(?:(.+)\/)?(source|target)\/([^/]+)$/iu.exec(stem);
  if(folder && (folder[2]!.toLowerCase()==='source')===source)
    return 'tree/'+(folder[1]??'').toLowerCase()+'/'+folder[3]!.toLowerCase();
  const suffix=/^(.+)_(src|tgt)$/iu.exec(stem);
  if(!suffix || (suffix[2]!.toLowerCase()==='src')!==source)throw bad();
  return 'suffix/'+suffix[1]!.toLowerCase();
}

async function checkRoot(raw:string) {
  const root=path.resolve(raw);
  if(!path.isAbsolute(raw)||/^[\\/]{2}/.test(raw)||path.parse(root).root===root||
      (await fs.realpath(root))!==root||!(await fs.lstat(root)).isDirectory()) {
    throw new Error('视频与配对素材请使用已登记的普通本机相册');
  }
  return root;
}

async function memberPath(root:string,key:string) {
  const parts=key.split('/');
  if(parts.length>25||parts.some(p=>!p||p.startsWith('.')||/[. ]$|[\x00-\x1f\x7f\\:*?"<>|]/u.test(p)||
      /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))||
      parts.slice(0,-1).some(p=>p.startsWith('_')))throw bad();
  const file=path.join(root,...parts);
  if(path.relative(root,file).split(path.sep).join('/')!==key||await fs.realpath(file)!==file)throw bad();
  const stat=await fs.lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||!Number.isSafeInteger(stat.size)||!stat.size)throw bad();
  return file;
}

async function assertVideo(dp:DatasetProvider,id:string,key:string,revision:string,file:string) {
  if(!dp.videoSource || await dp.videoSource(id,key,revision)!==file)throw bad();
  const hasClip=await fs.lstat(file+'.clip.json').then(()=>true,(e:NodeJS.ErrnoException)=>{
    if(e.code==='ENOENT')return false;
    throw e;
  });
  if(hasClip)throw new Error('请将选取的片段另存为视频，避免上传片段以外的内容');
}

function caption(row:DatasetMedia) {
  if(!['ok','missing','empty'].includes(row.captionStatus)||typeof row.caption!=='string'||
      row.caption.includes('\0')||Buffer.byteLength(row.caption)>1024**2||privateText.test(row.caption)||assignment.test(row.caption)||
      (row.captionStatus==='ok')!==!!row.caption.trim())throw new Error('标注无法读取、体积过大或含疑似凭据');
  return row.captionStatus==='ok'?Buffer.from(row.caption):undefined;
}

async function listing(dp:DatasetProvider,id:string,kind:Kind) {
  if(!dp.listMedia||!(kind==='video'?dp.videoSource:dp.readMedia))throw new Error('数据插件缺少可复核版本的素材清单');
  const rows=[...await dp.listMedia(id)].sort((a,b)=>a.filename<b.filename?-1:a.filename>b.filename?1:0);
  if(!rows.length||rows.length>100000)throw bad();
  const seen=new Set<string>();
  const revision=sha(JSON.stringify(rows.map(row=>{
    if(row.corrupted||row.unpaired||!row.revision||!Number.isSafeInteger(row.width)||!Number.isSafeInteger(row.height)||
        (row.width??0)<1||(row.height??0)<1||!Number.isSafeInteger(row.size)||row.size<=0)throw bad();
    if(kind==='video'){
      if(row.kind!=='video'||row.peer||!video.test(row.filename)||!Number.isFinite(row.duration)||!(row.duration!>0))
        throw new Error('需要仅含有效 MP4、MOV 或 WebM 的相册');
      if(row.range||'rangeError' in row&&row.rangeError)throw new Error('请将片段另存为独立视频');
    }else if(row.kind!=='pair'||!row.peer||!image.test(row.filename)||!image.test(row.peer)||
        pairKey(row.filename,true)!==pairKey(row.peer,false))throw new Error('请选择同名且完整配对的源图和目标图相册');
    for(const name of [row.filename,...(row.peer?[row.peer]:[])]){
      const key=name.normalize('NFKC').toLowerCase();
      if(seen.has(key))throw bad();
      seen.add(key);
    }
    return [row.filename,row.peer,row.revision,row.size,sha(caption(row)??'')];
  })));
  return {rows,revision};
}

// Only indexed media and its in-memory caption are eligible. No directory traversal or sidecar upload.
export async function inspectMediaAlbum(dp:DatasetProvider,id:string,raw:string,kind:Kind,signal:AbortSignal) {
  signal.throwIfAborted();
  const root=await checkRoot(raw);
  const {rows,revision}=await listing(dp,id,kind);
  const files:Member[]=[];
  let missing=0,bytes=0;
  for(const [i,row] of rows.entries()){
    const base=String(i).padStart(6,'0');
    let size=0;
    const read=async(key:string,side:string)=>{
      signal.throwIfAborted();
      const file=await memberPath(root,key);
      if(kind==='video')await assertVideo(dp,id,key,row.revision,file);
      const checked=await verifyLocal(file,signal);
      if(kind==='edit'&&checked.size>32*1024**2)throw new Error('配对中的每张图片需在 32 MiB 内');
      size+=checked.size;
      files.push({key,revision:row.revision,role:kind==='video'?'video':'image',bytes:checked.size,sha256:checked.sha256,
        name:base+side+path.extname(key).toLowerCase()});
    };
    await read(row.filename,row.peer?'_src':'');
    if(row.peer)await read(row.peer,'_tgt');
    if(size!==row.size)throw bad();
    const text=caption(row);
    if(text)files.push({key:row.filename,revision:row.revision,role:'caption',bytes:text.length,sha256:sha(text),name:base+'.txt'});
    else missing++;
    bytes+=size+(text?.length??0);
    if(!Number.isSafeInteger(bytes))throw bad();
  }
  files.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const digest=sha(JSON.stringify(files.map(f=>[f.name,f.bytes,f.sha256])));
  const media:MediaAlbum={kind,id,provider:dp.id,root,revision,digest,files};
  return {path:root,count:rows.length,missing,bytes,media};
}

// A checked snapshot prevents a path swap from sending unreviewed bytes through uploadFile.
export async function stageMediaAlbum(dp:DatasetProvider,media:MediaAlbum,signal:AbortSignal,
  push:(source:{localPath:string;name:string;bytes:number;sha256:string})=>Promise<void>) {
  signal.throwIfAborted();
  const {id,root,kind}=media;
  const current=await dp.getDataset(id);
  if(dp.id!==media.provider||current?.id!==id||await checkRoot(current.localPath)!==root)throw bad();
  const {rows,revision}=await listing(dp,id,kind);
  if(revision!==media.revision)throw bad();
  const captions=new Map(rows.map(row=>[row.filename,row]));
  const temp=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'stelaxis-media-'));
  try{
    for(const {key,revision:stamp,name,role,bytes,sha256} of media.files){
      signal.throwIfAborted();
      if(!/^\d{6}(?:_(?:src|tgt))?\.(?:mp4|mov|webm|jpe?g|png|bmp|webp|txt)$/.test(name))throw bad();
      const localPath=path.join(temp,name);
      try{
        if(role==='caption'){
          const row=captions.get(key);
          const text=row&&caption(row);
          if(!text)throw bad();
          await fs.writeFile(localPath,text,{flag:'wx',mode:0o600,signal});
        }else{
          const file=await memberPath(root,key);
          if(role==='video'){
            await assertVideo(dp,id,key,stamp,file);
            await fs.copyFile(file,localPath,constants.COPYFILE_EXCL);
            await assertVideo(dp,id,key,stamp,file);
          }else{
            const content=await dp.readMedia!(id,key,stamp);
            await fs.writeFile(localPath,content.bytes,{flag:'wx',mode:0o600,signal});
          }
        }
        await verifyLocal(localPath,signal,sha256,bytes);
        signal.throwIfAborted();
        await push({localPath,name,bytes,sha256});
      }finally{
        await fs.rm(localPath,{force:true});
      }
    }
  }finally{
    await fs.rmdir(temp);
  }
}
