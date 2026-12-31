import type {PluginClientHost} from '@stelaxis/plugin-sdk';
import {itemKey,type Details,type MediaRow} from './albumTypes.js';

type AlbumApi=Pick<PluginClientHost,'fetchJson'>;
type Page={items:MediaRow[];total:number;cursor:string};
type Change={before:string;item:MediaRow};
type Saved={ok:true;item:MediaRow;linked:Change[]};

// An earlier page can still be in transit when the editor commits. Only replace
// revisions actually superseded by our writes, never an unrelated external edit.
export class AlbumEdits {
  private changes=new Map<string,{prior:Set<string>;latest:MediaRow}>();
  get changed(){return this.changes.size>0;}
  record(changes:Change[]){
    for(const {before,item} of changes){
      const previous=this.changes.get(item.filename);
      const prior=previous?.latest.revision===before?previous.prior:new Set<string>();
      prior.add(before);
      this.changes.set(item.filename,{prior,latest:item});
    }
    return this;
  }
  merge(rows:MediaRow[]){
    if(!this.changed)return rows;
    return rows.map(row=>{
      const change=this.changes.get(row.filename);
      return change?.prior.has(row.revision)?change.latest:row;
    });
  }
}

export async function saveAlbumCaption(host:AlbumApi,base:string,row:MediaRow,caption:string){
  const result=await host.fetchJson<Saved>(base+'/items/'+itemKey(row.filename)+'/caption',{
    method:'PUT',body:JSON.stringify({caption,revision:row.revision}),
  });
  if(!result.ok||result.item?.filename!==row.filename||!result.item.revision||!Array.isArray(result.linked))
    throw new Error('未收到标注版本，请刷新相册核对');
  return [{before:row.revision,item:result.item},...result.linked];
}

export async function readAlbumPages(host:AlbumApi,base:string,signal:AbortSignal,edits:AlbumEdits,
  first:(details:Details,rows:MediaRow[])=>void,append:(more:MediaRow[])=>void,expectedId?:string){
  const {page,...info}=await host.fetchJson<Details&{page:Page}>(base+'?limit=100',{signal});
  signal.throwIfAborted();
  if(expectedId!==undefined&&info.dataset?.id!==expectedId)
    throw new Error('返回的相册与所选相册不一致，请刷新数据集后重试。');
  const changed='素材发生变化，请刷新相册';
  if(!page||page.total!==info.summary.total||page.items.length>page.total||!page.cursor)throw new Error(changed);
  const keys=new Set(page.items.map(row=>row.filename));
  if(keys.size!==page.items.length||!keys.size&&page.total)throw new Error(changed);
  first(info,edits.merge(page.items));
  while(keys.size<page.total){
    const path=base+'/items?limit=500&offset='+keys.size+'&cursor='+encodeURIComponent(page.cursor);
    const more=await host.fetchJson<Page>(path,{signal});
    signal.throwIfAborted();
    if(!more.items.length||more.total!==page.total||more.cursor!==page.cursor)throw new Error(changed);
    for(const item of more.items){
      if(keys.has(item.filename)||keys.size>=page.total)throw new Error(changed);
      keys.add(item.filename);
    }
    append(edits.merge(more.items));
  }
  return keys;
}
