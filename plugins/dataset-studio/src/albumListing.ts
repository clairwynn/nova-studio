import type {AlbumMedia} from './albumIndex.js';
import {checksum,token} from './albumPaths.js';
import type {WalkDatasetResult} from './utils.js';

type LinkedCaption={before:string;item:AlbumMedia};
const captionKey=(key:string)=>process.platform==='win32'?key.toLowerCase():key;
const needsReview=(item:AlbumMedia)=>Number(!!item.unpaired||item.corrupted||item.captionStatus!=='ok');

// The cursor binds a page to the album's ordered media, not the text being edited.
// A caption update can then reuse the order and read the latest rows by filename.
export class AlbumListing {
  private readonly order:string[];
  private readonly cursor:string;
  private readonly owners=new Map<string,string[]>();
  private readonly summary;
  private issues:number;
  private expires=0;
  private version='';

  constructor(root:string,files:WalkDatasetResult,items:AlbumMedia[]){
    this.order=items.map(item=>item.filename);
    this.cursor=checksum(Buffer.from(JSON.stringify([root,items.map(i=>[i.filename,i.peer,i.mediaRevision])])));
    this.issues=Number(files.truncatedByDepth);
    for(const item of items){
      this.issues+=needsReview(item);
      const key=captionKey(item.captionFile);
      const existing=this.owners.get(key);
      if(existing)existing.push(item.filename);
      else this.owners.set(key,[item.filename]);
    }
    const cover=files.images[0]??files.videos[0];
    this.summary={fileCount:files.totalFiles,totalBytes:files.totalBytes,imageCount:files.images.length,
      count:items.length,kinds:[...new Set(items.map(item=>item.kind))],cover:cover?.filename,
      coverRevision:cover?checksum(Buffer.from(files.signature)).slice(0,24):undefined};
    this.touch(root);
  }

  touch(root:string){
    try{this.version=token(root);this.expires=Date.now()+2000;}
    catch{this.expires=0;}
  }

  overview(version:string){
    if(version===this.version&&Date.now()<this.expires)return {...this.summary,needsReview:this.issues>0};
  }

  page(byFile:Map<string,AlbumMedia>,offset:number,limit:number,cursor?:string){
    if(cursor!==undefined&&cursor!==this.cursor)throw new Error('素材发生变化，请刷新相册');
    const items=this.order.slice(offset,offset+limit).map(name=>byFile.get(name)!);
    return {items,total:this.order.length,cursor:this.cursor};
  }

  save(root:string,byFile:Map<string,AlbumMedia>,previous:AlbumMedia,item:AlbumMedia,
    withCaption:(row:AlbumMedia&{mediaRevision:string})=>AlbumMedia){
    const existed=previous.hasCaptionFile&&previous.captionReadFile===previous.captionFile;
    if(!existed)this.summary.fileCount++;
    this.summary.totalBytes+=(item.captionBytes??0)-(existed?previous.captionBytes??0:0);
    const linked:LinkedCaption[]=[];
    for(const name of this.owners.get(captionKey(item.captionFile))??[]){
      const row=byFile.get(name);
      if(!row)continue;
      const updated=name===item.filename?item:
        row.captionEditable&&row.mediaRevision?withCaption({...row,mediaRevision:row.mediaRevision}):undefined;
      if(!updated)continue;
      this.issues+=needsReview(updated)-needsReview(row);
      byFile.set(name,updated);
      if(updated.peer)byFile.set(updated.peer,updated);
      if(name!==item.filename)linked.push({before:row.revision,item:updated});
    }
    this.touch(root);
    return linked;
  }
}
