import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {PNG} from 'pngjs';
import AdmZip from 'adm-zip';
import { crc32, gzipSync } from 'node:zlib';
import { extractTar } from '../src/tarExtract.js';
import { extractZip } from '../src/zipExtract.js';
import { stopImageWorker } from '../src/imageWorker.js';
import {BufferTarget, EncodedPacket, EncodedVideoPacketSource, Output, WebMOutputFormat} from 'mediabunny';
import encode from '@jsquash/webp/encode.js';
import decode from '@jsquash/webp/decode.js';
import {createAlbumReader,summarize} from '../src/albumIndex.js';
import {mediaFile} from '../src/albumPaths.js';
import {trash,restore,removed} from '../src/recycle.js';
import {whiten,readyWebp,hasAlpha} from '../src/whiteBackground.js';
import {createAlbumService} from '../src/albumService.js';
import {createCaptionUndoStore} from '../src/captionUndo.js';
import {createDatasetStoreHelpers} from '../src/datasetRoutes.js';
import plugin from '../src/server.js';
import type {DatasetStudioProvider} from '../src/server.js';
import type {PluginContext, PluginRouteDefinition} from '@stelaxis/plugin-sdk';

let root:string,home:string;
const raw=Buffer.from([255,0,0,0, 0,0,255,128, 0,200,0,255, 72,82,92,255]);
function png(){
  const img=new PNG({width:2,height:2});
  img.data=Buffer.from(raw);
  return PNG.sync.write(img);
}
const write=(key:string,b:Buffer|string=png())=>{
  const f=path.join(root,key);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,b);return f;
};
const read=(key:string)=>fs.readFileSync(path.join(root,key));
beforeEach(()=>{
  home=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-album-'));
  root=path.join(home,'datasets','相册');
  fs.mkdirSync(root,{recursive:true});
});
afterEach(async()=>{
  await stopImageWorker();
  if(path.dirname(fs.realpathSync.native(home))!==fs.realpathSync.native(os.tmpdir()) || !path.basename(home).startsWith('stelaxis-album-'))throw new Error('unexpected root');
  fs.rmSync(home,{recursive:true,force:true,maxRetries:5});
});

describe('offline albums',()=>{
  it('matches both exact conventions, reports incomplete pairs, ignores reserved trees and protects broken captions',async()=>{
    for(const file of ['source/x.png','target/x.png','a_src.png','a_tgt.png','b_tgt.png','sub/only.png',
      '_原图/one.png','sub/_参考/x.png','_已移除/item.png'])write(file);
    write('source/x.txt','fallback');
    write('a.txt','edit');
    write('sub/only.txt',Buffer.from([255,254,225]));
    const reader=createAlbumReader();
    const items=await reader.list(root);
    expect(items).toHaveLength(4);
    expect(items.find(i=>i.filename==='source/x.png')).toMatchObject({kind:'pair',peer:'target/x.png',caption:'fallback'});
    expect(items.find(i=>i.filename==='a_src.png')).toMatchObject({kind:'pair',peer:'a_tgt.png',caption:'edit'});
    expect(summarize(items)).toMatchObject({unpaired:1,readonly:1,transparent:4,dominantResolution:'2 × 2'});
    write('captions/x.txt','preferred');
    expect((await reader.list(root)).find(i=>i.filename==='source/x.png')?.caption).toBe('preferred');
    for(const file of ['../a.txt','CON.txt','f/NUL.png','_原图/x.png','a:foo','a\\\\x.png'])expect(()=>mediaFile(root,file)).toThrow();
  });
  it('moves a complete pair with its one caption, detects conflict and restores intact',async()=>{
    write('photo_src.png');write('photo_tgt.png');write('photo.txt','exact');
    const reader=createAlbumReader(),files=await reader.list(root);
    const op=await trash(root,files,['photo_src.png']);
    expect(await reader.list(root)).toEqual([]);
    expect(await removed(root)).toHaveLength(1);
    write('photo.txt','new');
    await expect(restore(root,op.id)).rejects.toThrow(/同名/);
    expect(read('photo.txt').toString()).toBe('new');
    fs.unlinkSync(path.join(root,'photo.txt'));
    expect(await restore(root)).toEqual({count:1});
    expect(read('photo.txt').toString()).toBe('exact');
    expect(read('photo_tgt.png')).toEqual(png());
    expect(await removed(root)).toEqual([]);
  });
  it('backs up exact PNG bytes, makes opaque RGB and never rewrites originals',async()=>{
    const f=write('nested/a.png');
    const src=fs.readFileSync(f);
    const guard=async()=>{};
    expect(await whiten(root,['nested/a.png'],guard)).toEqual({converted:1,skipped:0});
    expect(read('_原图/nested/a.png')).toEqual(src);
    expect(hasAlpha(f)).toBe(false);
    const rgba=PNG.sync.read(fs.readFileSync(f));
    expect([...rgba.data.subarray(0,8)]).toEqual([255,255,255,255,127,127,255,255]);
    expect(await whiten(root,['nested/a.png'],guard)).toEqual({converted:0,skipped:1});
    expect(read('_原图/nested/a.png')).toEqual(src);
  });
  it('aborts before a guarded write and rejects a different existing backup',async()=>{
    write('a.png'); write('b.png');
    await expect(whiten(root,['a.png','b.png'],async()=>{throw new Error('occupied');})).rejects.toThrow(/occupied/);
    expect(read('a.png')).toEqual(png());
    expect(read('b.png')).toEqual(png());
    write('_原图/a.png','protected');
    await expect(whiten(root,['a.png'],async()=>{})).rejects.toThrow(/备份/);
    expect(read('_原图/a.png').toString()).toBe('protected');
  });
  it('round trips a lossless WebP without internet or changing the original backup',async()=>{
    await readyWebp();
    const data=Uint8ClampedArray.from(raw);
    const src=Buffer.from(await encode({data,width:2,height:2} as ImageData,{lossless:1}));
    const f=write('a.webp',src);
    expect(hasAlpha(f)).toBe(true);
    await whiten(root,['a.webp'],async()=>{});
    expect(read('_原图/a.webp')).toEqual(src);
    const pixels=await decode(Uint8Array.from(read('a.webp')).buffer);
    expect([...pixels.data.slice(0,4)]).toEqual([255,255,255,255]);
    expect(hasAlpha(f)).toBe(false);
  });
  it('reads video dimensions and duration from the container, reports broken items',async()=>{
    const target=new BufferTarget(),output=new Output({format:new WebMOutputFormat(),target});
    const track=new EncodedVideoPacketSource('vp8');
    output.addVideoTrack(track,{frameRate:1});
    await output.start();
    const packet=Uint8Array.from([16,0,0,157,1,42,64,0,32,0,0]);
    await track.add(new EncodedPacket(packet,'key',0,1),{decoderConfig:{codec:'vp8',codedWidth:64,codedHeight:32}});
    await track.add(new EncodedPacket(packet,'key',1,1));
    await output.finalize();
    write('clip.webm',Buffer.from(target.buffer!));
    write('broken.mp4',Buffer.from('not an mp4'));
    const rows=await createAlbumReader().list(root);
    expect(rows.find(x=>x.filename==='clip.webm')).toMatchObject({kind:'video',duration:2,width:64,height:32,corrupted:false});
    expect(rows.find(x=>x.filename==='broken.mp4')).toMatchObject({corrupted:true});
    write('clip.webm.clip.json','invalid');
    expect((await createAlbumReader().list(root)).find(x=>x.filename==='clip.webm')).toMatchObject({corrupted:false,rangeError:expect.any(String)});
    write('clip.txt','movement');
    write('copy.webm',Buffer.from(target.buffer!));
    write('copy.txt','movement');
    write('source/x.png');write('target/x.png');write('captions/x.txt','layout A');
    write('equal_src.png');write('equal_tgt.png');write('equal.txt','layout B');
    const different=new PNG({width:2,height:2});
    different.data.fill(255);
    write('unique_src.png');write('unique_tgt.png',PNG.sync.write(different));write('unique.txt','layout C');
    write('lonely_src.png');write('lonely_src.txt','incomplete');
    write('broken.txt','metadata test');

    const routes=new Map<string,PluginRouteDefinition>();
    let provider:DatasetStudioProvider|undefined;
    const ctx={appDataRoot:home,settings:{get:(_key:string,fallback:unknown)=>fallback},
      subscriptions:[],registry:{listResourceRefs:async()=>[],registerDatasetProvider:(p:DatasetStudioProvider)=>{provider=p;}},
      registerRoute:(r:PluginRouteDefinition)=>routes.set(r.method+' '+r.path,r),
      registerDiagnostic:()=>{}} as unknown as PluginContext;
    await plugin.activate(ctx);
    try{
      const signal=new AbortController().signal;
      const req={method:'GET',path:'',query:{},params:{id:'相册',name:'相册'},body:{},headers:{},signal};
      const report=await provider!.getDatasetHealth('相册');
      const current=await routes.get('GET /datasets/:id/health')!.handler(req);
      const legacy=await routes.get('GET /:name/health')!.handler(req);
      expect(current.body).toMatchObject(report!);
      expect(legacy.body).toMatchObject(report!);
      expect(report).toMatchObject({total:7,totalImages:7,captionCoverage:1,unpairedFiles:['lonely_src.png'],
        corruptedFiles:['broken.mp4'],readyForTraining:false,duplicateGroups:[['clip.webm','copy.webm'],['equal_src.png','source/x.png']]});
      const dedupe=await routes.get('POST /:name/dedupe')!.handler(req);
      expect(dedupe.body).toMatchObject({totalImages:7,duplicateGroups:report!.duplicateGroups});
      fs.unlinkSync(path.join(root,'broken.mp4'));
      fs.unlinkSync(path.join(root,'lonely_src.png'));
      expect(await provider!.getDatasetHealth('相册')).toMatchObject({total:5,captionCoverage:1,readyForTraining:true});
    }finally{
      for(const sub of ctx.subscriptions)await sub.dispose();
    }
  });
  it('rechecks resource references, a stale caption and stopped providers',async()=>{
    let busy=true;
    const ctx={appDataRoot:home,settings:{get:()=>''},subscriptions:[],events:{emit:()=>{}},
      registry:{listResourceRefs:async()=>busy?[{refLabel:'running job'}]:[]}} as unknown as PluginContext;
    const service=createAlbumService(ctx,createDatasetStoreHelpers(ctx),createCaptionUndoStore());
    write('a.png');
    const [item]=await service.list('相册');
    await expect(service.saveCaption('相册','a.png','AI',item!.revision)).rejects.toThrow('running job');
    busy=false;
    write('a.txt','manual');
    await expect(service.saveCaption('相册','a.png','AI',item!.revision)).rejects.toThrow();
    expect(read('a.txt').toString()).toBe('manual');
    await ctx.subscriptions[0]!.dispose();
    await expect(service.list('相册')).rejects.toThrow();
  });
});

function fixtureRoutes(){
  const routes=new Map<string,PluginRouteDefinition>();
  let locked=false;
  const emitted:string[]=[];
  const ctx={pluginId:'stelaxis.dataset-studio',appDataRoot:home,dataDir:path.join(home,'data'),
    settings:{get:(_id:string,fallback:unknown)=>fallback},subscriptions:[],
    events:{emit:(event:{type:string})=>{emitted.push(event.type);}},
    registry:{listResourceRefs:async()=>locked?[{refLabel:'验证中的训练'}]:[],registerDatasetProvider:()=>{}},
    registerRoute:(route:PluginRouteDefinition)=>routes.set(route.method+' '+route.path,route),
    registerDiagnostic:()=>{}} as unknown as PluginContext;
  const request=(route:string,body:unknown={},query:Record<string,string>={},headers:Record<string,string>={})=>
    routes.get(route)!.handler({method:'GET',path:'',params:{id:'相册',name:'相册'},body,query,headers,
      signal:new AbortController().signal});
  return {ctx,request,emitted,lock:()=>{locked=true;}};
}

it('creates a versioned WebP, revalidates ETag, and keeps reserved data unservable',async()=>{
  const {ctx,request}=fixtureRoutes();
  write('thumb.png');
  write('_原图/thumb.png');
  await plugin.activate(ctx);
  try{
    const q={key:'thumb.png',size:'256'};
    const first=await request('GET /datasets/:id/thumb',{},q);
    expect(first.status??200).toBe(200);
    expect(first.headers).toMatchObject({'Content-Type':'image/webp','Cache-Control':'private, max-age=31536000, immutable'});
    expect(Buffer.from(first.body as Uint8Array).toString('ascii',8,12)).toBe('WEBP');
    const tag=first.headers!.ETag!;
    const cached=await request('GET /datasets/:id/thumb',{},q,{'if-none-match':tag});
    expect(cached.status).toBe(304);
    const image=new PNG({width:3,height:3});
    image.data.fill(255);
    write('thumb.png',PNG.sync.write(image));
    const changed=await request('GET /datasets/:id/thumb',{},q,{'if-none-match':tag});
    expect(changed.headers?.ETag).not.toBe(tag);
    expect((await request('GET /:name/image',{}, {file:'_原图/thumb.png'})).status).toBe(404);
  }finally{
    for(const sub of ctx.subscriptions)await sub.dispose();
  }
},30_000);

it('previews before writes under a training reference and preserves legacy pair captions',async()=>{
  const {ctx,request,emitted,lock}=fixtureRoutes();
  write('source/x.png');write('target/x.png');write('source/x.txt','old');
  const service=createAlbumService(ctx,createDatasetStoreHelpers(ctx),createCaptionUndoStore());
  const [item]=await service.list('相册');
  await service.saveCaption('相册',item!.filename,'new',item!.revision);
  expect(read('source/x.txt').toString()).toBe('old');
  expect(read('captions/x.txt').toString()).toBe('new');
  expect((await service.list('相册'))[0]?.caption).toBe('new');
  await plugin.activate(ctx);
  lock();
  const before=emitted.length;
  const input={action:'prepend_trigger',triggerWord:'sample'};
  const preview=await request('POST /datasets/:id/batch-caption',{...input,dryRun:true});
  expect(preview.body).toMatchObject({affectedCount:1});
  const legacy=await request('POST /:name/captions/batch',{...input,dryRun:true});
  expect(legacy.body).toMatchObject({affectedCount:1,totalScanned:1});
  expect((await request('POST /datasets/:id/batch-caption',{...input,dryRun:false})).status).toBe(409);
  expect((await request('GET /datasets/:id')).body).toMatchObject({references:['验证中的训练']});
  expect(emitted).toHaveLength(before);
  expect(read('captions/x.txt').toString()).toBe('new');
});

it('publishes one of two edits of the same revision and rejects the stale editor',async()=>{
  write('a.png');write('a.txt','old');
  const {ctx,emitted}=fixtureRoutes();
  const service=createAlbumService(ctx,createDatasetStoreHelpers(ctx),createCaptionUndoStore());
  const [item]=await service.list('相册');
  const edits=['manual','automatic'];
  const outcomes=await Promise.allSettled(edits.map(text=>service.saveCaption('相册','a.png',text,item!.revision)));
  const winner=outcomes.findIndex(result=>result.status==='fulfilled');
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(outcomes[1-winner]).toMatchObject({status:'rejected',reason:expect.objectContaining({message:expect.stringContaining('已更改')})});
  expect(read('a.txt').toString()).toBe(edits[winner]);
  expect(emitted).toEqual(['dataset.changed']);
  expect(fs.readdirSync(root).sort()).toEqual(['a.png','a.txt']);
});

it.each(['lock','cancel','edit','replace'])('refuses %s between flush and publication',async(mode)=>{
  write('a.png');write('a.txt','original');
  const {ctx,emitted,lock}=fixtureRoutes();
  const controller=new AbortController();
  const service=createAlbumService(ctx,createDatasetStoreHelpers(ctx),createCaptionUndoStore());
  const [item]=await service.list('相册');
  const refs=ctx.registry.listResourceRefs!;
  let checks=0,replaced='';
  const registry=ctx.registry as typeof ctx.registry & {listResourceRefs:typeof refs};
  vi.spyOn(registry,'listResourceRefs').mockImplementation(async(type,id)=>{
    if(++checks===2){
      if(mode==='lock')lock();
      if(mode==='cancel')controller.abort();
      if(mode==='edit')write('a.txt','external');
      if(mode==='replace'){
        replaced=fs.readdirSync(root).find(name=>name.startsWith('.stelaxis-cap-'))!;
        fs.renameSync(path.join(root,replaced),path.join(root,'moved.tmp'));
        write(replaced,'unrelated');
      }
    }
    return refs(type,id);
  });
  await expect(service.saveCaption('相册','a.png','new',item!.revision,controller.signal)).rejects.toThrow();
  expect(checks).toBe(2);
  expect(read('a.txt').toString()).toBe(mode==='edit'?'external':'original');
  if(replaced)expect(read(replaced).toString()).toBe('unrelated');
  else expect(fs.readdirSync(root).sort()).toEqual(['a.png','a.txt']);
  expect(emitted).toEqual([]);
});

it('updates a 1000-item album without a directory scan per save',async()=>{
  const {ctx,emitted}=fixtureRoutes();
  const service=createAlbumService(ctx,createDatasetStoreHelpers(ctx),createCaptionUndoStore());
  const sample=png();
  for(let i=0;i<1000;i++)write('item'+i+'.png',sample);
  const rows=await service.list('相册');
  expect(rows).toHaveLength(1000);
  const reader=vi.spyOn(fs,'readdirSync');
  const asyncReader=vi.spyOn(fs.promises,'readdir');
  try{
    const controller=new AbortController(),end=service.extension.beginDatasetWrites(controller.signal);
    const durations:number[]=[];
    for(const item of rows.slice(0,5)){
      const start=performance.now();
      await service.saveCaption('相册',item.filename,'tag',item.revision,controller.signal);
      durations.push(performance.now()-start);
    }
    expect(reader).not.toHaveBeenCalled();
    expect(asyncReader).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
    end();
    expect(emitted).toEqual(['dataset.changed']);
    console.info('1000-item caption ms (5 samples)',durations.map(ms=>ms.toFixed(2)).join(', '));
  }finally{reader.mockRestore();asyncReader.mockRestore();}
},90_000);

it('checks ZIP bytes written against the cap and rejects fake declared lengths',async()=>{
  const zip=new AdmZip();
  zip.addFile('_hidden/payload.txt',Buffer.alloc(8192,97));
  const honest=zip.toBuffer();
  await expect(extractZip(honest,root,32,10)).rejects.toThrow('体积');
  const forged=Buffer.from(honest);
  const header=forged.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));
  expect(header).toBeGreaterThan(0);
  forged.writeUInt32LE(1,header+24);
  await expect(extractZip(forged,root,32,10)).rejects.toThrow('实际解压体积');
});

it('does not load an oversized caption into the editor',async()=>{
  write('large.png');
  write('large.txt',Buffer.alloc(2*1024**2+1,65));
  const reader=createAlbumReader();
  expect((await reader.list(root))[0]).toMatchObject({captionEditable:false,captionStatus:'read_error',
    captionErrorCode:'CAPTION_TOO_LARGE'});
});

function tarFixture(name:string,data:Buffer,type='0'){
  const header=Buffer.alloc(512);
  header.write(name,0);
  header.write('0000600',100);
  header.write(data.length.toString(8).padStart(11,'0'),124);
  header.write('00000000000',136);
  header.fill(32,148,156);
  header.write(type,156);
  header.write('ustar',257);
  const sum=header.reduce((total,value)=>total+value,0);
  header.write(sum.toString(8).padStart(6,'0')+'\0 ',148);
  return gzipSync(Buffer.concat([header,data,Buffer.alloc((512-data.length%512)%512),Buffer.alloc(1024)]));
}

it('streams TAR.GZ hidden entries with the same byte limit and rejects special links',async()=>{
  const content=Buffer.from('hello');
  const sample=tarFixture('_hidden/data.txt',content);
  await expect(extractTar(sample,root,4,10)).rejects.toThrow('体积');
  await expect(extractTar(sample,root,5,10)).resolves.toBe(1);
  expect(read('_hidden/data.txt')).toEqual(content);
  await expect(extractTar(tarFixture('unsafe',Buffer.alloc(0),'2'),root,5,10)).rejects.toThrow('链接');
});

it('reports restore conflicts without blocking independent receipts',async()=>{
  write('first.png');write('second.png');
  const reader=createAlbumReader();
  const a=await trash(root,await reader.list(root),['first.png']);
  await trash(root,await reader.list(root),['second.png']);
  write('first.png','substitution');
  expect(await restore(root)).toMatchObject({count:1,conflicts:[{id:a.id,reason:expect.stringMatching(/同名/)}]});
  expect(read('first.png').toString()).toBe('substitution');
  expect(read('second.png')).toEqual(png());
});

it('rejects linked children before publishing a copied dataset',async()=>{
  const {ctx,request}=fixtureRoutes();
  const incoming=path.join(home,'incoming'),external=path.join(home,'outside');
  fs.mkdirSync(incoming);fs.mkdirSync(external);
  fs.writeFileSync(path.join(external,'sentinel.txt'),'outside');
  fs.symlinkSync(external,path.join(incoming,'link'),process.platform==='win32'?'junction':'dir');
  await plugin.activate(ctx);
  const result=await request('POST /datasets/import',{sourcePath:incoming,datasetName:'copied',mode:'copy'});
  expect(result.status).toBe(400);
  expect(fs.existsSync(path.join(home,'datasets','copied'))).toBe(false);
  expect(fs.readdirSync(path.join(home,'datasets'))).toEqual(['相册']);
  expect(fs.readFileSync(path.join(external,'sentinel.txt'),'utf8')).toBe('outside');
  const clean=path.join(home,'incoming-clean');
  fs.mkdirSync(clean);
  fs.writeFileSync(path.join(clean,'note.txt'),'inside');
  const success=await request('POST /datasets/import',{sourcePath:clean,datasetName:'copied',mode:'copy'});
  expect(success.body,JSON.stringify(success.body))
    .toMatchObject({ok:true,mode:'copy'});
  expect(fs.readFileSync(path.join(home,'datasets','copied','note.txt'),'utf8')).toBe('inside');
});

function pngChunk(name:string,payload:Buffer){
  const body=Buffer.concat([Buffer.from(name,'ascii'),payload]);
  const len=Buffer.alloc(4),check=Buffer.alloc(4);
  len.writeUInt32BE(payload.length);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([len,body,check]);
}

it('reads transparency and APNG flags after long metadata without matching metadata text',async()=>{
  const image=new PNG({width:2,height:2});
  image.data.fill(255);
  const rgb=PNG.sync.write(image,{colorType:2,inputColorType:6,inputHasAlpha:true});
  const metadata=pngChunk('tEXt',Buffer.from('Comment\0 acTL '+'x'.repeat(8192)));
  const transparent=Buffer.concat([rgb.subarray(0,33),metadata,
    pngChunk('tRNS',Buffer.from([0,255,0,255,0,255])),rgb.subarray(33)]);
  expect(hasAlpha(write('late-trns.png',transparent))).toBe(true);
  const alpha=png();
  write('plain.png',Buffer.concat([alpha.subarray(0,33),metadata,alpha.subarray(33)]));
  expect(await whiten(root,['plain.png','plain.png'],async()=>{})).toEqual({converted:1,skipped:0});
  const animated=Buffer.concat([alpha.subarray(0,33),metadata,
    pngChunk('acTL',Buffer.from([0,0,0,1,0,0,0,0])),alpha.subarray(33)]);
  write('animated.png',animated);
  await expect(whiten(root,['animated.png'],async()=>{})).rejects.toThrow('动画');
  expect(read('animated.png')).toEqual(animated);
});
