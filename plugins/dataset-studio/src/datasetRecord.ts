import fs from 'node:fs';
import type {DatasetRecord} from '@stelaxis/plugin-sdk';
import {resolveSingleSegmentChild} from './pathSafety.js';
import {albumOverviewAsync} from './albumOverview.js';
import {walkDatasetFilesAsync} from './captionIoAsync.js';
import {datasetDeleteTag,previewRemoval,type DatasetRemovalReview} from './datasetDeletion.js';

type Summary=Awaited<ReturnType<typeof albumOverviewAsync>>;
export type DatasetRecordWithImages=DatasetRecord&{
  imageCount:number;
  broken?:boolean;
  unreadable?:boolean;
  removalKey?:string;
  deleteTag?:string;
  removal?:DatasetRemovalReview;
}&Partial<Summary>;

export async function readDatasetRecord(root:string,name:string,includeDeleteTag=false,quick=false):Promise<DatasetRecordWithImages|null>{
  const full=resolveSingleSegmentChild(root,name);
  if(!full)return null;
  const lst=await fs.promises.lstat(full).catch(()=>null);
  if(!lst)return null;
  const isLink=lst.isSymbolicLink();
  if(!isLink&&!lst.isDirectory())return null;
  const importMode=isLink?'junction':'folder';
  const sourcePath=isLink?await fs.promises.realpath(full).catch(()=>null):null;
  const broken=isLink&&!sourcePath;
  const identity=includeDeleteTag?datasetDeleteTag(root,name,importMode):undefined;
  let unreadable=false,stats:Partial<Summary>={};
  if(!broken){
    try{
      if(quick)stats=await albumOverviewAsync(full);
      else{
        const files=await walkDatasetFilesAsync(full,undefined,undefined,includeDeleteTag);
        stats={fileCount:files.totalFiles,imageCount:files.images.length,totalBytes:files.totalBytes};
      }
    }catch{unreadable=true;}
  }
  // A listing identity only opens the review. Folder deletion requires a
  // separate tag bound to every directory entry, including hidden backups.
  const removalKey=identity&&(isLink||!unreadable)&&datasetDeleteTag(root,name,importMode)===identity?identity:undefined;
  let removal:DatasetRemovalReview|undefined;
  if(removalKey&&!quick){
    try{removal=await previewRemoval(root,name,removalKey);}
    catch{unreadable=true;}
  }
  return {id:name,name,localPath:full,importMode,sourcePath,
    fileCount:0,imageCount:0,totalBytes:0,...stats,createdAt:Math.floor(lst.birthtimeMs||lst.mtimeMs),
    ...(broken?{broken:true}:{}),...(unreadable?{unreadable:true}:{}),
    ...(removalKey&&(isLink||!unreadable)?{removalKey}:{}),
    ...(removal?{deleteTag:removal.deleteTag,removal}:{}),
  };
}
