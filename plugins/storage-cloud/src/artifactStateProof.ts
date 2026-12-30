import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {TrainStateManifestSchema} from '@stelaxis/plugin-sdk';
import {hashFile} from './verifiedTransfer.js';

export const stateManifestName='state_manifest.json';
const names=[stateManifestName,'state.json','training.safetensors'];
const equal=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const maxManifest=64*1024;
type Member={file:string;bytes:number;sha256:string};
type Weight={filename:string;sha256:string};
type VerifyOwned=(file:string)=>string;

function safeRelative(file:string){
  return file.length<2048&&file.split('/').every(segment=>segment.length>0&&segment!=='.'&&segment!=='..'&&
    !/[:*?"<>|\\\x00-\x1f\x7f]/.test(segment)&&!/[. ]$/.test(segment));
}

function exactDirectory(folder:string){
  const info=fs.lstatSync(folder);
  if(!info.isDirectory()||info.isSymbolicLink()||!equal(fs.realpathSync.native(folder),folder))
    throw new Error('状态目录不在受管位置');
  const actual=fs.readdirSync(folder);
  if(actual.length!==names.length||names.some(name=>!actual.includes(name)))throw new Error('状态文件集合不完整');
}

function parseManifest(file:string,member:Member){
  if(member.bytes>maxManifest)throw new Error('状态清单过大');
  const fd=fs.openSync(file,'r');
  let bytes:Buffer;
  try{
    const raw=Buffer.alloc(maxManifest+1);
    let offset=0;
    while(offset<raw.length){
      const read=fs.readSync(fd,raw,offset,raw.length-offset,null);
      if(!read)break;
      offset+=read;
    }
    bytes=raw.subarray(0,offset);
  }finally{fs.closeSync(fd);}
  if(bytes.length!==member.bytes||createHash('sha256').update(bytes).digest('hex')!==member.sha256.toLowerCase())
    throw new Error('状态清单摘要不一致');
  return TrainStateManifestSchema.parse(JSON.parse(bytes.toString('utf8')));
}

export async function verifiedArtifactState(base:string,members:Member[],weight:Weight,owned:VerifyOwned,signal?:AbortSignal){
  const manifests=members.filter(member=>path.posix.basename(member.file.replaceAll('\\','/')).toLowerCase()===stateManifestName);
  const groups=new Set(manifests.map(member=>path.posix.dirname(member.file.replaceAll('\\','/')).toLowerCase()));
  const verified:{folder:string;files:Set<string>}[]=[];
  const byName=new Map<string,Member>();
  const duplicates=new Set<string>();
  for(const member of members){
    const key=member.file.replaceAll('\\','/').toLowerCase();
    if(byName.has(key))duplicates.add(key);
    byName.set(key,member);
  }
  if(manifests.length<=64)for(const member of manifests){
    signal?.throwIfAborted();
    if(!safeRelative(member.file)||path.posix.basename(member.file)!==stateManifestName||duplicates.has(member.file.toLowerCase()))continue;
    const relative=path.posix.dirname(member.file);
    if(relative==='.')continue;
    const folder=path.join(base,relative),file=path.join(folder,stateManifestName);
    try{
      exactDirectory(folder);
      const manifestIdentity=owned(file);
      const proof=parseManifest(file,member);
      if(proof.checkpoint.name!==weight.filename||proof.checkpoint.sha256!==weight.sha256)continue;
      const identities=new Map([[file,manifestIdentity]]),files=new Set([member.file]);
      for(const [name,expected] of Object.entries(proof.files)){
        const target=path.join(folder,name),listed=relative+'/'+name;
        const entry=byName.get(listed.toLowerCase());
        if(duplicates.has(listed.toLowerCase())||entry&&(entry.file!==listed||entry.bytes!==expected.size||
          entry.sha256.toLowerCase()!==expected.sha256))throw new Error('发布清单中的状态摘要不一致');
        identities.set(target,owned(target));
        const actual=await hashFile(target,signal);
        if(actual.bytes!==expected.size||actual.sha256!==expected.sha256)throw new Error('状态文件摘要不一致');
        if(entry)files.add(listed);
      }
      for(const [target,identity] of identities)if(owned(target)!==identity)throw new Error('状态文件已变化');
      exactDirectory(folder);
      verified.push({folder,files});
    }catch{signal?.throwIfAborted();}
    if(verified.length>1)break;
  }
  return {groups,state:verified.length===1?verified[0]:undefined};
}
