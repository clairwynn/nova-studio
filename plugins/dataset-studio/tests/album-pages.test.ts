import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PNG} from 'pngjs';
import {expect,it,vi} from 'vitest';
import type {PluginContext,PluginRouteDefinition} from '@stelaxis/plugin-sdk';
import {AlbumEdits,readAlbumPages,saveAlbumCaption} from '../src/albumPages.js';
import {itemKey,type MediaRow} from '../src/albumTypes.js';
import plugin from '../src/server.js';

async function fixture(){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-pages-'));
  const root=path.join(home,'datasets','album');
  fs.mkdirSync(root,{recursive:true});
  const routes=new Map<string,PluginRouteDefinition>();
  const events:string[]=[];
  const ctx={
    pluginId:'stelaxis.dataset-studio',appDataRoot:home,dataDir:path.join(home,'data'),subscriptions:[],
    settings:{get:(_key:string,fallback:unknown)=>fallback},
    registry:{listResourceRefs:async()=>[],registerDatasetProvider:()=>{}},
    events:{emit:(event:{type:string})=>events.push(event.type)},
    registerRoute:(route:PluginRouteDefinition)=>routes.set(route.method+' '+route.path,route),registerDiagnostic:()=>{},
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const request=(route:string,query:Record<string,string>={},body:unknown={},file='')=>
    routes.get(route)!.handler({method:route.split(' ')[0]!,path:'',params:{id:'album',file},query,body,headers:{},
      signal:new AbortController().signal});
  const close=async()=>{
    vi.restoreAllMocks();
    for(const sub of ctx.subscriptions)await sub.dispose();
    fs.rmSync(home,{recursive:true,force:true,maxRetries:5});
  };
  const write=(key:string,data:Buffer|string)=>{
    const full=path.join(root,key);
    fs.mkdirSync(path.dirname(full),{recursive:true});
    fs.writeFileSync(full,data);
  };
  return {request,events,write,close,root};
}
function png(){
  const p=new PNG({width:2,height:2});
  p.data.fill(255);
  return PNG.sync.write(p);
}
type Page={cursor:string;items:MediaRow[];total:number};
const details='GET /datasets/:id',items=details+'/items',save='PUT /datasets/:id/items/:file/caption';

it('opens one snapshot, returns the committed version, and pages without walking the album again',async()=>{
  const app=await fixture();
  try{
    const sample=png();
    app.write('a.png',sample);app.write('b.png',sample);app.write('a.txt','\ufeffold');
    const root=fs.realpathSync.native(app.root);
    const reader=vi.spyOn(fs.promises,'readdir');
    const syncReader=vi.spyOn(fs,'readdirSync');
    const walks=()=>[...reader.mock.calls,...syncReader.mock.calls].filter(([p])=>String(p)===root).length;
    const opened=await app.request(details,{limit:'1'});
    expect(opened.body).toMatchObject({summary:{total:2,missing:1},page:{total:2,items:[{filename:'a.png'}]}});
    const {page}=opened.body as {page:Page};
    expect(walks()).toBe(1);
    const first=page.items[0]!;
    const applied=await app.request(save,{},{caption:'新',revision:first.revision},itemKey(first.filename));
    const {item}=applied.body as {item:MediaRow};
    expect(item).toMatchObject({filename:'a.png',caption:'新',captionStatus:'ok'});
    expect(item.revision).not.toBe(first.revision);
    const query={cursor:page.cursor,limit:'1'};
    expect((await app.request(items,query)).body).toMatchObject({items:[{revision:item.revision,caption:'新'}]});
    const second=(await app.request(items,{...query,offset:'1'})).body as Page;
    expect(second.items[0]!.filename).toBe('b.png');
    expect((await app.request(save,{},{caption:'B',revision:second.items[0]!.revision},itemKey('b.png'))).body)
      .toMatchObject({item:{caption:'B'}});
    expect((await app.request(save,{},{caption:'新',revision:item.revision},itemKey('a.png'))).body)
      .toMatchObject({item:{revision:item.revision}});
    expect((await app.request(save,{},{caption:'stale',revision:first.revision},itemKey('a.png'))).status).toBe(409);
    expect(app.events).toEqual(['dataset.changed','dataset.changed']);
    expect((await app.request('GET /datasets')).body).toMatchObject({datasets:[{
      count:2,fileCount:4,totalBytes:2*sample.length+Buffer.byteLength('新B'),needsReview:false,
    }]});
    expect(walks()).toBe(1);
    app.write('c.png',sample);
    expect((await app.request(details,{limit:'1'})).body).toMatchObject({summary:{total:3}});
    expect((await app.request(items,query)).status).toBe(409);
  }finally{await app.close();}
},30000);

it('updates other formats sharing a caption and never treats an empty pair caption as absent',async()=>{
  const app=await fixture();
  try{
    const sample=png();
    app.write('shared.png',sample);app.write('shared.jpg',sample);
    app.write('source/x.png',sample);app.write('target/x.png',sample);
    app.write('source/x.txt','older');app.write('captions/x.txt','');
    app.write('shared.txt','before');
    expect((await app.request('GET /datasets')).body).toMatchObject({datasets:[{count:3,needsReview:true}]});
    const {page}= (await app.request(details,{limit:'5'})).body as {page:Page};
    const first=page.items.find(item=>item.filename==='shared.png')!;
    const linked=page.items.find(item=>item.filename==='shared.jpg')!;
    const result=await app.request(save,{},{caption:'edited',revision:first.revision},itemKey(first.filename));
    expect(result.body).toMatchObject({linked:[{before:linked.revision,item:{filename:linked.filename,caption:'edited'}}]});
    expect((await app.request(items,{cursor:page.cursor})).body).toMatchObject({
      items:expect.arrayContaining([expect.objectContaining({filename:linked.filename,caption:'edited'}),
        expect.objectContaining({filename:'source/x.png',captionStatus:'empty'})]),
    });
  }finally{await app.close();}
},30000);

function row(filename:string,revision:string):MediaRow{
  return {filename,caption:revision,revision,captionFile:'x.txt',kind:'image',size:1,width:1,height:1,
    captionEditable:true,captionStatus:'ok',corrupted:false,transparent:false,lowRes:true};
}

it('keeps successive edits over a delayed page but never replaces an unrelated revision',async()=>{
  const edits=new AlbumEdits(),first=row('a.png','a'),old=row('b.png','old'),saved=row('b.png','new');
  const calls:string[]=[];
  let resume!:()=>void;
  const wait=new Promise<void>(resolve=>{resume=resolve;});
  const host={async fetchJson<T>(url:string,init?:RequestInit):Promise<T>{
    calls.push(url);
    if(init?.method==='PUT'){
      expect(JSON.parse(String(init.body))).toEqual({revision:'old',caption:'new'});
      return {ok:true,item:saved,linked:[]} as T;
    }
    if(url.endsWith('?limit=100'))return {summary:{total:2},page:{items:[first],total:2,cursor:'snap'}} as T;
    await wait;
    return {items:[old],total:2,cursor:'snap'} as T;
  }};
  const received:MediaRow[]=[];
  const pending=readAlbumPages(host,'/album',new AbortController().signal,edits,
    (_,rows)=>received.push(...rows),rows=>received.push(...rows));
  await Promise.resolve();
  expect(received).toEqual([first]);
  edits.record(await saveAlbumCaption(host,'/album',old,'new'));
  const newest=row('b.png','newest');
  edits.record([{before:'new',item:newest}]);
  resume();
  await pending;
  expect(received).toEqual([first,newest]);
  expect(calls).toEqual(['/album?limit=100','/album/items?limit=500&offset=1&cursor=snap',
    '/album/items/'+itemKey(old.filename)+'/caption']);
  const other=row('b.png','external');
  expect(edits.merge([old,saved,other])).toEqual([newest,newest,other]);
});

it('discards an obsolete load even when the transport resolves after cancellation',async()=>{
  const ctrl=new AbortController(),publish=vi.fn();
  const host={async fetchJson<T>():Promise<T>{return {summary:{total:0},page:{items:[],total:0,cursor:'old'}} as T;}};
  const pending=readAlbumPages(host,'/album',ctrl.signal,new AlbumEdits(),publish,publish);
  ctrl.abort();
  await expect(pending).rejects.toMatchObject({name:'AbortError'});
  expect(publish).not.toHaveBeenCalled();
});
