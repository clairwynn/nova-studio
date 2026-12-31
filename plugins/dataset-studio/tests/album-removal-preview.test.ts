import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PNG} from 'pngjs';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import type {PluginContext,PluginRouteDefinition} from '@stelaxis/plugin-sdk';
import plugin from '../src/server.js';
import * as worker from '../src/imageWorker.js';
import type {DatasetRemovalReview} from '../src/datasetDeletion.js';
import type {DatasetRecordWithImages} from '../src/datasetRoutes.js';

let home:string,root:string,ctx:PluginContext;
let refs:()=>string[];
const routes=new Map<string,PluginRouteDefinition>();
const pixels=new PNG({width:2,height:2});
pixels.data.fill(255);
const png=PNG.sync.write(pixels);
const file=(name:string)=>path.join(root,name);
function write(name:string,data:Buffer|string=png){
  fs.mkdirSync(path.dirname(file(name)),{recursive:true});
  fs.writeFileSync(file(name),data);
}
function call(route:string,query:Record<string,string>={},headers:Record<string,string>={}){
  return routes.get(route)!.handler({method:route.split(' ')[0]!,path:'',params:{id:'demo',name:'demo'},
    query,headers,body:{},signal:new AbortController().signal});
}
const listing=async(legacy=false)=>{
  const response=await call(legacy?'GET /list':'GET /datasets');
  return (response.body as {datasets:DatasetRecordWithImages[]}).datasets[0]!;
};
const preview=async(removalKey:string)=>{
  const response=await call('GET /datasets/:id/references',{removalKey});
  expect(response.status??200).toBe(200);
  return (response.body as {removal:DatasetRemovalReview}).removal;
};
const remove=(tag:string)=>call('DELETE /datasets/:id',{},{
  'if-match':'"'+tag+'"','x-stelaxis-plugin-activation':'1',
});

beforeEach(async()=>{
  home=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-removal-preview-'));
  fs.mkdirSync(path.join(home,'datasets'));
  root=path.join(fs.realpathSync.native(home),'datasets','demo');
  refs=()=>[];
  ctx={pluginId:'stelaxis.dataset-studio',appDataRoot:home,dataDir:path.join(home,'data'),
    settings:{get:(_:string,fallback:unknown)=>fallback},subscriptions:[],events:{emit:()=>{}},
    registry:{listResourceRefs:async()=>refs().map(refLabel=>({refLabel})),registerDatasetProvider:()=>{}},
    registerRoute:(route:PluginRouteDefinition)=>routes.set(route.method+' '+route.path,route),
    registerDiagnostic:()=>{}} as unknown as PluginContext;
  await plugin.activate(ctx);
});
afterEach(async()=>{
  vi.restoreAllMocks();
  for(const sub of ctx.subscriptions)await sub.dispose();
  routes.clear();
  if(path.dirname(fs.realpathSync.native(home))!==fs.realpathSync.native(os.tmpdir())||
     !path.basename(home).startsWith('stelaxis-removal-preview-'))throw new Error('unexpected test root');
  fs.rmSync(home,{recursive:true,force:true,maxRetries:5});
});

it('checks only the cold cover and never inspects hidden files, siblings or all image headers',async()=>{
  write('a.png');write('b.png');write('c.png');write('a.txt','label');write('_原图/other.png');
  const tasks=vi.spyOn(worker,'runImageTask');
  const row=await listing();
  expect(row.cover).toBe('a.png');
  expect(tasks).not.toHaveBeenCalled();
  const reader=vi.spyOn(fs.promises,'readdir');
  const url='GET /datasets/:id/thumb';
  const requests=await Promise.all([call(url,{key:row.cover!}),call(url,{key:row.cover!})]);
  expect(requests.map(r=>r.status??200)).toEqual([200,200]);
  const tag=requests[0]!.headers!.ETag!;
  expect((await call(url,{key:'a.png'},{'if-none-match':tag})).status).toBe(304);
  for(const key of ['../other.png','_原图/other.png','.hidden.png','a.txt'])
    expect((await call(url,{key})).status).toBe(404);
  expect((await call('GET /datasets/:id/thumb-source',{key:'a.png'})).status).toBe(415);
  expect(reader.mock.calls.some(([dir])=>String(dir)===root)).toBe(false);
  expect(tasks.mock.calls.map(([task])=>task.kind)).toEqual(['header','thumb']);
  expect(tasks.mock.calls.every(([task])=>'file'in task&&task.file===file('a.png'))).toBe(true);
  write('a.png','damaged');
  expect((await call(url,{key:'a.png'},{'if-none-match':tag})).status).toBe(404);
},45000);

it('requires the complete removal review and detects edits inside excluded subdirectories',async()=>{
  write('a.png');write('.hidden','a');write('_原图/a.png','b');
  write('_已移除/id/files/a.txt','c');write('nested/.notes/z','d');
  const row=await listing();
  expect(row.deleteTag).toBeUndefined();
  expect(row.removalKey).toMatch(/^[a-f0-9]{64}$/);
  expect((await remove(row.removalKey!)).status).toBe(412);
  const review=await preview(row.removalKey!);
  expect(review).toMatchObject({action:'deleted',files:5,internalFiles:4,folders:6,links:0,bytes:png.length+4});
  const legacy=await listing(true);
  expect(legacy.deleteTag).toBe(review.deleteTag);
  write('_已移除/id/files/later.txt','external');
  expect((await remove(review.deleteTag)).status).toBe(412);
  expect(fs.readFileSync(file('_已移除/id/files/later.txt'),'utf8')).toBe('external');
  const updated=await preview(row.removalKey!);
  expect(updated.files).toBe(6);
  expect((await remove(updated.deleteTag)).body).toEqual({ok:true,action:'deleted'});
  expect(fs.existsSync(root)).toBe(false);
});

it('refuses a partial inventory and never turns an access error into an approved empty folder',async()=>{
  write('x.png');write('_原图/keep.png');
  const key=(await listing()).removalKey!;
  const earlier=await preview(key);
  const original=fs.promises.readdir;
  let denied=file('_原图');
  vi.spyOn(fs.promises,'readdir').mockImplementation((async(...args:Parameters<typeof original>)=>{
    if(String(args[0])===denied)throw Object.assign(new Error('fixture'),{code:'EACCES'});
    return Reflect.apply(original,fs.promises,args);
  }) as typeof original);
  expect((await call('GET /datasets/:id/references',{removalKey:key})).status).toBe(409);
  expect((await remove(earlier.deleteTag)).status).toBe(412);
  expect((await listing(true)).deleteTag).toBeUndefined();
  denied=root;
  const record=await listing(true);
  expect(record.unreadable).toBe(true);
  expect(record.deleteTag??record.removalKey).toBeUndefined();
  expect(fs.existsSync(file('_原图/keep.png'))).toBe(true);
});

it('restores the original path when training starts before final deletion',async()=>{
  write('keep.png');
  const review=await preview((await listing()).removalKey!);
  refs=()=>fs.existsSync(root)?[]:['training'];
  expect((await remove(review.deleteTag)).status).toBe(412);
  expect(fs.readFileSync(file('keep.png'))).toEqual(png);
  expect(fs.readdirSync(path.dirname(root))).toEqual(['demo']);
});

it('only unlinks a junction and never inventories its target during removal',async()=>{
  const linked=path.join(home,'linked');
  fs.mkdirSync(linked);
  fs.writeFileSync(path.join(linked,'original.txt'),'intact');
  fs.symlinkSync(linked,root,process.platform==='win32'?'junction':'dir');
  const row=await listing();
  const reads=vi.spyOn(fs.promises,'readdir');
  const review=await preview(row.removalKey!);
  expect(review).toMatchObject({action:'unlinked',files:0,links:1});
  expect((await remove(review.deleteTag)).body).toEqual({ok:true,action:'unlinked'});
  expect(reads).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(linked,'original.txt'),'utf8')).toBe('intact');
});
