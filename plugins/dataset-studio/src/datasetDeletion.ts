import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePathForCmp, resolveSingleSegmentChild } from './pathSafety.js';

type DatasetEntryKind = 'junction' | 'folder';

export class DatasetDeleteConflict extends Error {
  constructor(message = '数据集已变更，请重新核对后再移除') {
    super(message);
  }
}

function objectKey(stat: fs.BigIntStats): string | undefined {
  if (stat.ino === 0n || stat.birthtimeNs <= 0n) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function readRoot(root: string) {
  const real = fs.realpathSync.native(root);
  const stat = fs.statSync(real, { bigint: true });
  const id = objectKey(stat);
  if (!stat.isDirectory() || !id) return undefined;
  return { real, key: JSON.stringify([normalizePathForCmp(path.resolve(root)), normalizePathForCmp(real), id]) };
}

function readEntry(entry: string) {
  const stat = fs.lstatSync(entry, { bigint: true });
  const id = objectKey(stat);
  const kind: DatasetEntryKind | undefined = stat.isSymbolicLink() ? 'junction' : stat.isDirectory() ? 'folder' : undefined;
  if (!kind || !id) return undefined;
  const link = kind === 'junction' ? fs.readlinkSync(entry) : '';
  return { kind, key: JSON.stringify([id, kind, link]) };
}

function inspect(root: string, name: string) {
  // Windows accepts some spellings as aliases for a different directory entry.
  if (/[. ]$/.test(name)) return undefined;
  try {
    const scope = readRoot(root);
    const entryPath = scope && resolveSingleSegmentChild(scope.real, name);
    const entry = entryPath && readEntry(entryPath);
    if (!scope || !entryPath || !entry) return undefined;
    const tag = createHash('sha256').update(JSON.stringify([scope.key, normalizePathForCmp(entryPath), entry.key])).digest('hex');
    return { scope, entryPath, entry, tag };
  } catch {
    return undefined;
  }
}

export const datasetDeleteTag = (root: string, name: string, mode: DatasetEntryKind): string | undefined => {
  const current = inspect(root, name);
  return current?.entry.kind === mode ? current.tag : undefined;
};

export interface DatasetRemovalReview {
  identity:string;
  deleteTag:string;
  action:'unlinked'|'deleted';
  files:number;
  folders:number;
  links:number;
  internalFiles:number;
  bytes:number;
}

async function inventory(dir:string,identity:string,signal?:AbortSignal):Promise<DatasetRemovalReview>{
  const digest=createHash('sha256').update(identity);
  const result:DatasetRemovalReview={identity,deleteTag:'',action:'deleted',files:0,folders:0,links:0,internalFiles:0,bytes:0};
  const realRoot=await fs.promises.realpath(dir);
  const stamp=(stat:fs.BigIntStats)=>[stat.dev,stat.ino,stat.birthtimeNs,stat.mtimeNs,stat.ctimeNs,stat.size,stat.mode].join('/');
  async function walk(folder:string,prefix:string,internal:boolean){
    signal?.throwIfAborted();
    const start=await fs.promises.lstat(folder,{bigint:true});
    if(!start.isDirectory()||start.isSymbolicLink()||
       normalizePathForCmp(await fs.promises.realpath(folder))!==normalizePathForCmp(path.join(realRoot,prefix)))
      throw new DatasetDeleteConflict();
    const names=(await fs.promises.readdir(folder)).sort();
    for(const name of names){
      signal?.throwIfAborted();
      const full=path.join(folder,name),relative=path.join(prefix,name);
      const hidden=internal||/^[._]/.test(name);
      const stat=await fs.promises.lstat(full,{bigint:true});
      digest.update(JSON.stringify([relative,stamp(stat)]));
      if(stat.isSymbolicLink()){result.links++;continue;}
      if(stat.isDirectory()){
        result.folders++;
        await walk(full,relative,hidden);
      }else if(stat.isFile()){
        result.files++;
        if(hidden)result.internalFiles++;
        result.bytes+=Number(stat.size);
      }else throw new DatasetDeleteConflict('目录中含无法核对的特殊文件，已中止删除');
    }
    if(stamp(start)!==stamp(await fs.promises.lstat(folder,{bigint:true})))throw new DatasetDeleteConflict();
  }
  await walk(dir,'',false);
  result.deleteTag=digest.digest('hex');
  return result;
}

export async function previewRemoval(root:string,name:string,identity:string,signal?:AbortSignal):Promise<DatasetRemovalReview>{
  signal?.throwIfAborted();
  const entry=inspect(root,name);
  if(!entry||entry.tag!==identity||/^[._]/.test(name))throw new DatasetDeleteConflict();
  if(entry.entry.kind==='junction')return {
    identity,deleteTag:identity,action:'unlinked',files:0,folders:0,links:1,internalFiles:0,bytes:0,
  };
  try{
    const result=await inventory(entry.entryPath,identity,signal);
    if(inspect(root,name)?.tag!==identity)throw new DatasetDeleteConflict();
    return result;
  }catch(error){
    signal?.throwIfAborted();
    if(error instanceof DatasetDeleteConflict)throw error;
    throw new DatasetDeleteConflict('无法完整核对文件夹内容，已阻止删除');
  }
}

export async function removeConfirmedDataset(root:string,name:string,expectedTag:string|undefined,
  guard:()=>Promise<void>,signal?:AbortSignal):Promise<{action:'unlinked'|'deleted'}>{
  const confirmed=inspect(root,name);
  if(!confirmed||/^[._]/.test(name))throw new DatasetDeleteConflict();
  if(confirmed.entry.kind==='folder'&&!expectedTag)throw new DatasetDeleteConflict('请先核对整个数据集文件夹');
  const review=await previewRemoval(root,name,confirmed.tag,signal);
  if(expectedTag!==undefined&&review.deleteTag!==expectedTag)throw new DatasetDeleteConflict();
  await guard();
  signal?.throwIfAborted();
  const holding = fs.mkdtempSync(path.join(confirmed.scope.real, '.stelaxis-remove-'));
  const detached = path.join(holding, 'dataset');
  let preserve = false, deleting=false;
  try {
    if (inspect(root, name)?.tag !== confirmed.tag) throw new DatasetDeleteConflict();
    fs.renameSync(confirmed.entryPath, detached);
    preserve = true;
    // Verify the detached object before unlinking or recursively removing anything.
    if (readRoot(root)?.key !== confirmed.scope.key || readEntry(detached)?.key !== confirmed.entry.key) {
      throw new DatasetDeleteConflict(`数据集在移除时发生变化，原件已保留在 ${detached}`);
    }
    if (confirmed.entry.kind === 'junction') fs.unlinkSync(detached);
    else {
      // Check the detached tree so a path swap, late file or unreadable branch
      // cannot expand an earlier confirmation to include unreviewed data.
      const last=await inventory(detached,confirmed.tag,signal);
      if(last.deleteTag!==expectedTag)throw new DatasetDeleteConflict();
      await guard();
      signal?.throwIfAborted();
      if(readRoot(root)?.key!==confirmed.scope.key||readEntry(detached)?.key!==confirmed.entry.key)
        throw new DatasetDeleteConflict();
      deleting=true;
      fs.rmSync(detached,{recursive:true});
    }
    preserve = false;
    return { action: confirmed.entry.kind === 'junction' ? 'unlinked' : 'deleted' };
  } catch (error) {
    if(preserve&&!deleting){
      try{
        if(readRoot(root)?.key===confirmed.scope.key&&readEntry(detached)?.key===confirmed.entry.key&&
           !fs.lstatSync(confirmed.entryPath,{throwIfNoEntry:false})){
          fs.renameSync(detached,confirmed.entryPath);
          preserve=false;
        }
      }catch{/* Keep the detached original if the old location cannot be verified. */}
    }
    if(preserve)throw new DatasetDeleteConflict(`移除未完成，请检查保留位置 ${detached}`);
    if(error instanceof DatasetDeleteConflict)throw error;
    throw new DatasetDeleteConflict('移除核对未完成，已保留原目录');
  } finally {
    if (!preserve) {
      try { fs.rmdirSync(holding); } catch { /* A holding directory is only cleaned up if empty. */ }
    }
  }
}
