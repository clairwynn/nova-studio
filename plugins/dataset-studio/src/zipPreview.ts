import fs from 'node:fs';
import path from 'node:path';
import { MAX_ARCHIVE_BYTES,MAX_ARCHIVE_FILES } from './archiveImport.js';
import { extractZip } from './zipExtract.js';
import { readZipEntries } from './zipReader.js';
import { decodeZipEntryName,sanitizeDatasetName } from './pathSafety.js';
import { describeDocuments,isChildZip,isMedia,moveDocuments,prepareAlbum,walkArchive } from './archiveLayout.js';
import type { ArchiveGroupPreview,ZipImportPreview } from './archiveImportTypes.js';

// Bounded by the shared decompressed budget and processed one child at a time.
const maxChild=512*1024**2;
const maxGroups=12;
export interface PreparedZip {
  root:string;
  stage:string;
  preview:ZipImportPreview;
  groups:{dir:string;preview:ArchiveGroupPreview}[];
  sharedDir:string;
}

export async function includesNestedZip(buffer:Buffer,signal?:AbortSignal){
  const entries=await readZipEntries(buffer,MAX_ARCHIVE_FILES,signal);
  return entries.some(entry=>!entry.isDirectory&&isChildZip({
    key:decodeZipEntryName(entry.rawEntryName,(entry.header.flags&0x800)!==0).replaceAll('\\','/'),
    location:'',
  }));
}

export async function prepareZip(root:string,id:string,buffer:Buffer,filename:string,name:string,signal?:AbortSignal):Promise<PreparedZip>{
  const stage=await fs.promises.mkdtemp(path.join(root,'.incoming-archive-'));
  try{
    const outer=path.join(stage,'outer'),assembled=path.join(stage,'albums'),sharedDir=path.join(stage,'shared');
    await fs.promises.mkdir(outer);
    await fs.promises.mkdir(assembled);
    const budget={bytes:0,entries:0};
    await extractZip(buffer,outer,MAX_ARCHIVE_BYTES,MAX_ARCHIVE_FILES,{budget,signal});
    const outerFiles=await walkArchive(outer,signal);
    const nested=outerFiles.filter(isChildZip);
    if(nested.length>maxGroups)throw new Error('一个压缩包最多包含 12 个子 ZIP');
    const innerSet=new Set(nested);
    const outside=outerFiles.filter(file=>!innerSet.has(file));
    const groups:PreparedZip['groups']=[];
    const names=new Set<string>();
    function uniqueName(title:string){
      const base=sanitizeDatasetName(title.normalize('NFC'))||'相册';
      let next=base,i=1;
      while(names.has(next.toLowerCase())){const suffix='-'+(++i);next=base.slice(0,80-suffix.length)+suffix;}
      names.add(next.toLowerCase());
      return next;
    }
    async function group(files:typeof outerFiles,title:string,displayName=title){
      if(!files.some(isMedia))throw new Error('未在「'+title+'」找到支持的素材');
      const dir=path.join(assembled,String(groups.length));
      const preview=await prepareAlbum(files,dir,title,uniqueName(displayName),signal);
      groups.push({dir,preview});
    }
    const shared=nested.length&&!outside.some(isMedia)?outside:[];
    if(!nested.length||outside.some(isMedia))await group(outside,nested.length?'外层素材':filename,name);
    for(const child of nested){
      signal?.throwIfAborted();
      const stat=await fs.promises.stat(child.location);
      if(stat.size>maxChild)throw new Error('单个子 ZIP 超过 512 MiB：'+child.key);
      const raw=path.join(stage,'child-'+groups.length);
      await fs.promises.mkdir(raw);
      await extractZip(await fs.promises.readFile(child.location),raw,MAX_ARCHIVE_BYTES,MAX_ARCHIVE_FILES,{budget,signal});
      const files=await walkArchive(raw,signal);
      if(files.some(isChildZip))throw new Error('子 ZIP 内还有 ZIP，目前只支持展开一层：'+child.key);
      const title=child.key;
      await group(files,title,path.posix.basename(title).slice(0,-4));
    }
    if(shared.length)await moveDocuments(shared,sharedDir,signal);
    return {root,stage,groups,sharedDir,preview:{id,filename,name,groups:groups.map(g=>g.preview),shared:describeDocuments(shared)}};
  }catch(error){
    await fs.promises.rm(stage,{recursive:true,force:true});
    throw error;
  }
}
