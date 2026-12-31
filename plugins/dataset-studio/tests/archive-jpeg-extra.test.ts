import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { PNG } from 'pngjs';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import type { PluginContext,PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import plugin from '../src/server.js';
import { loadJpegThumbnail,thumbnailDimensions } from '../src/jpegThumbnail.js';
import { extractZip } from '../src/zipExtract.js';
import { execute } from '../src/imageWorkerTasks.js';

const jpeg=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAARACkDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAWAQEBAQAAAAAAAAAAAAAAAAAABAX/2gAMAwEAAhADEAAAAYjVjAAAAA//xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAEFAhf/xAAUEQEAAAAAAAAAAAAAAAAAAAAg/9oACAEDAQE/AV//xAAUEQEAAAAAAAAAAAAAAAAAAAAg/9oACAECAQE/AV//xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAY/Ahf/xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAE/IRf/2gAMAwEAAgADAAAAEPPPPPPP/8QAFBEBAAAAAAAAAAAAAAAAAAAAIP/aAAgBAwEBPxBf/8QAFBEBAAAAAAAAAAAAAAAAAAAAIP/aAAgBAgEBPxBf/8QAFBABAAAAAAAAAAAAAAAAAAAAQP/aAAgBAQABPxAX/9k=','base64');
const pixels=new PNG({width:2,height:2});
pixels.data.fill(255);
const png=PNG.sync.write(pixels);

function zip(entries:Record<string,Buffer|string>){
  const pack=new AdmZip();
  for(const [key,bytes] of Object.entries(entries))pack.addFile(key,Buffer.from(bytes));
  return pack.toBuffer();
}
const twoGroups=()=>zip({
  'exports/人物.zip':zip({'frames/frame.png':png,'frames/frame.txt':'portrait','训练参数.txt':'steps=300'}),
  '环境.zip':zip({'set/source/frame.png':png,'set/target/frame.png':png,
    'set/captions/frame.txt':'change light','配置.toml':'steps=500'}),
  '独立参数.txt':'learning_rate=0.1',
});

let home:string;
let dispose:(()=>Promise<void>)|undefined;
beforeEach(()=>{home=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-extra-'));});
afterEach(async()=>{
  vi.unstubAllGlobals();
  await dispose?.();
  dispose=undefined;
  const allowed=fs.realpathSync.native(os.tmpdir());
  if(path.dirname(fs.realpathSync.native(home))!==allowed||!path.basename(home).startsWith('stelaxis-extra-'))
    throw new Error('invalid fixture root');
  fs.rmSync(home,{recursive:true,force:true,maxRetries:4});
});

async function host(){
  const routes=new Map<string,PluginRouteDefinition>();
  const events:string[]=[];
  let locked='';
  const ctx={appDataRoot:home,dataDir:path.join(home,'appdata'),pluginId:'stelaxis.dataset-studio',
    settings:{get:(key:string,fallback:unknown)=>key==='thumbnailFfmpeg'?path.join(home,'not-installed.exe'):fallback},
    subscriptions:[],events:{emit:(e:{type:string})=>{events.push(e.type);}},
    registry:{listResourceRefs:async(_type:string,id:string)=>id===locked?[{refLabel:'测试训练'}]:[],
      registerDatasetProvider:()=>{}},
    registerRoute:(r:PluginRouteDefinition)=>routes.set(r.method+' '+r.path,r),registerDiagnostic:()=>{}} as unknown as PluginContext;
  await plugin.activate(ctx);
  dispose=async()=>{for(const sub of ctx.subscriptions)await sub.dispose();};
  function request(route:string,{body={},query={},params={},signal=new AbortController().signal}:{
    body?:unknown;query?:Record<string,string>;params?:Record<string,string>;signal?:AbortSignal;
  }={}){
    return routes.get(route)!.handler({method:route.split(' ')[0]!,path:'',headers:{},body,query,params,signal});
  }
  const root=path.join(home,'datasets');
  function preview(body=twoGroups(),filename='训练包.zip'){
    return request('POST /datasets/import-preview',{body,query:{filename}});
  }
  function commit(previewId:string,body:unknown){
    return request('POST /datasets/import-preview/:previewId/commit',{body,params:{previewId}});
  }
  return {request,preview,commit,root,events,lock:(id:string)=>{locked=id;}};
}

it('previews two child ZIPs and moves their notes outside the dataset index before split import',async()=>{
  const app=await host();
  const result=await app.preview();
  expect(result.status??200,JSON.stringify(result.body)).toBe(200);
  const plan=result.body as {id:string;groups:{title:string;name:string}[]};
  expect(plan).toMatchObject({groups:expect.arrayContaining([
    expect.objectContaining({title:'exports/人物.zip',name:'人物',media:1,captions:1,documents:{count:1,examples:['训练参数.txt']}}),
    expect.objectContaining({title:'环境.zip',name:'环境',media:1,captions:1,documents:{count:1,examples:['配置.toml']}}),
  ]),shared:{count:1,examples:['独立参数.txt']}});
  expect(app.events).toEqual([]);
  expect((await app.request('GET /datasets')).body).toEqual({datasets:[]});
  const names=plan.groups.map(g=>g.name);
  const applied=await app.commit(plan.id,{mode:'separate',names});
  expect(applied.body).toMatchObject({ok:true,names,extractedFiles:8});
  const read=(...parts:string[])=>fs.readFileSync(path.join(app.root,...parts),'utf8');
  expect(read('人物','frames','frame.txt')).toBe('portrait');
  expect(read('人物','_导入说明','相册','训练参数.txt')).toBe('steps=300');
  expect(read(names[0]!,'_导入说明','外层','独立参数.txt')).toBe('learning_rate=0.1');
  expect(fs.existsSync(path.join(app.root,'人物','训练参数.txt'))).toBe(false);
  const album=await app.request('GET /datasets/:id/items',{params:{id:'环境'}});
  expect(album.body).toMatchObject({total:1,items:[{kind:'pair',caption:'change light'}]});
  expect(app.events).toEqual(['dataset.changed']);
  expect(fs.readdirSync(app.root).some(key=>key.startsWith('.incoming'))).toBe(false);
});

it('merges groups without basename collisions and retains the legacy single-album API',async()=>{
  const app=await host();
  const result=await app.preview();
  const {id}=result.body as {id:string};
  expect((await app.commit(id,{mode:'single',name:'统一'})).body).toMatchObject({ok:true,names:['统一']});
  const rows=await app.request('GET /datasets/:id/items',{params:{id:'统一'}});
  expect(rows.body).toMatchObject({total:2,items:expect.arrayContaining([
    expect.objectContaining({filename:'人物/frames/frame.png',caption:'portrait'}),
    expect.objectContaining({filename:'环境/set/source/frame.png',kind:'pair',caption:'change light'}),
  ])});
  const legacy=await app.request('POST /import-zip',{body:twoGroups(),query:{filename:'旧客户端.zip'}});
  expect(legacy.body).toEqual({ok:true,name:'旧客户端',extractedFiles:8});
  const flat=await app.request('POST /datasets/import-zip',{
    body:zip({'flat.png':png,'flat.txt':'flat'}),query:{filename:'单相册.zip'},
  });
  expect(flat.body).toEqual({ok:true,name:'单相册',extractedFiles:2});
});

it('keeps the preview available after conflicts and discards staged files on cancel',async()=>{
  const app=await host();
  const result=await app.preview();
  const {id}=result.body as {id:string};
  app.lock('被引用');
  const locked=await app.commit(id,{mode:'separate',names:['待导入','被引用']});
  expect(locked.status).toBe(409);
  expect(fs.existsSync(path.join(app.root,'待导入'))).toBe(false);
  fs.mkdirSync(path.join(app.root,'已存在'));
  const named=await app.commit(id,{mode:'separate',names:['待导入','已存在']});
  expect(named.status).toBe(409);
  expect(app.events).toEqual([]);
  await app.request('POST /datasets/import-preview/:previewId/discard',{params:{previewId:id}});
  expect((await app.commit(id,{mode:'single',name:'已经取消'})).status).toBe(404);
  expect(fs.readdirSync(app.root)).toEqual(['已存在']);
});

it('rejects traversal, duplicate case-folded directories, and a second nested layer',async()=>{
  const app=await host();
  const child=zip({'aa/evil.txt':'blocked','frame.png':png});
  const before=Buffer.from('aa/evil.txt'),after=Buffer.from('../evil.txt');
  for(let offset=0;(offset=child.indexOf(before,offset))>=0;offset+=after.length)after.copy(child,offset);
  const invalid=await app.preview(zip({'broken.zip':child}));
  expect(invalid.status).toBe(400);
  expect(invalid.body).toMatchObject({error:expect.stringMatching(/路径|目录/)});
  const caseConflict=await app.preview(zip({'A/frame.png':png,'a/frame.txt':'unrelated'}));
  expect(caseConflict.status).toBe(400);
  const deep=await app.preview(zip({'one.zip':zip({'two.zip':zip({'frame.png':png}),'frame.png':png})}));
  expect(deep.status).toBe(400);
  expect(deep.body).toMatchObject({error:expect.stringContaining('只支持展开一层')});
  expect(fs.readdirSync(app.root)).toEqual([]);
});

it('accounts nested ZIP entries and bytes in the same expansion budget',async()=>{
  const root=path.join(home,'siblings');
  fs.mkdirSync(root);
  const budget={bytes:0,entries:0};
  await extractZip(zip({'a.txt':'sized'}),root,8,3,{budget});
  await expect(extractZip(zip({'b.txt':'again'}),root,8,3,{budget})).rejects.toThrow('体积');
  expect(fs.readdirSync(root)).toEqual(['a.txt']);
});

it('rejects relative, remote and unrelated thumbnail programs before spawning',async()=>{
  for(const ffmpeg of ['ffmpeg','//fixture.invalid/share/ffmpeg.exe',process.execPath]){
    await expect(execute({kind:'thumb',file:'preview.mp4',size:256,ffmpeg})).rejects.toThrow('本机 FFmpeg');
  }
});

it('supplies a bounded progressive JPEG to the thumbnail client when no decoder is available',async()=>{
  const app=await host();
  const album=path.join(app.root,'图片');
  fs.mkdirSync(album,{recursive:true});
  fs.writeFileSync(path.join(album,'sample.jpg'),jpeg);
  fs.writeFileSync(path.join(album,'sample.png'),png);
  fs.writeFileSync(path.join(album,'large.jpg'),Buffer.concat([jpeg,Buffer.alloc(12*1024**2)]));
  const params={id:'图片'},query={key:'sample.jpg',size:'256'};
  const native=await app.request('GET /datasets/:id/thumb',{params,query});
  expect(native.status).toBeGreaterThanOrEqual(400);
  const fallback=await app.request('GET /datasets/:id/thumb-source',{params,query});
  expect(fallback.status??200).toBe(200);
  expect(fallback.headers).toMatchObject({'Content-Type':'image/jpeg','Cache-Control':'no-store'});
  expect(fallback.body).toEqual(jpeg);
  expect((await app.request('GET /datasets/:id/thumb-source',{params,query:{key:'large.jpg'}})).status).toBe(422);
  expect((await app.request('GET /datasets/:id/thumb-source',{params,query:{key:'sample.png'}})).status).toBe(415);
  expect((await app.request('GET /datasets/:id/thumb-source',{params,query:{key:'../sample.jpg'}})).status).toBe(404);
});

it('scales JPEGs, shares pending work, retains the resized blob, and releases the original',async()=>{
  const fetch=vi.fn(async()=>new Response(Uint8Array.from(jpeg),{headers:{
    'content-type':'image/jpeg','content-length':String(jpeg.length),
  }}));
  const draw=vi.fn();
  const canvas={width:0,height:0,getContext:()=>({drawImage:draw}),
    toBlob:(done:(blob:Blob)=>void)=>done(new Blob(['small'],{type:'image/webp'}))};
  class DecodedImage {
    src='';
    naturalWidth=900;
    naturalHeight=401;
    async decode(){}
  }
  vi.stubGlobal('fetch',fetch);
  vi.stubGlobal('Image',DecodedImage);
  vi.stubGlobal('document',{createElement:()=>canvas});
  const release=vi.spyOn(URL,'revokeObjectURL');
  try{
    const first=new AbortController(),second=new AbortController(),url='/synthetic/preview.jpg';
    const one=loadJpegThumbnail(url,first.signal);
    const unwanted=expect(one).rejects.toThrow();
    const two=loadJpegThumbnail(url,second.signal);
    first.abort();
    await unwanted;
    const thumbnail=await two;
    expect(thumbnail.type).toBe('image/webp');
    expect(canvas).toMatchObject({width:256,height:114});
    expect(draw).toHaveBeenCalledOnce();
    expect(await loadJpegThumbnail(url,second.signal)).toBe(thumbnail);
    expect(fetch).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(thumbnailDimensions(20,15)).toEqual({width:20,height:15});
    expect(()=>thumbnailDimensions(6500,5000)).toThrow();
  }finally{release.mockRestore();}
});

it('clears partial extraction when the preview request is cancelled',async()=>{
  const app=await host();
  const controller=new AbortController();
  const create=fs.createWriteStream;
  const write=vi.spyOn(fs,'createWriteStream').mockImplementation((...args)=>{
    const target=create(...args);
    controller.abort();
    return target;
  });
  try{
    const result=await app.request('POST /datasets/import-preview',{body:twoGroups(),query:{filename:'取消.zip'},signal:controller.signal});
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(fs.readdirSync(app.root)).toEqual([]);
    expect(app.events).toEqual([]);
  }finally{write.mockRestore();}
});
