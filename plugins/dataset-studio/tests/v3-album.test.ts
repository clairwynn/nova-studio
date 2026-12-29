import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {PNG} from 'pngjs';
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
afterEach(()=>{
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
    const op=trash(root,files,['photo_src.png']);
    expect(await reader.list(root)).toEqual([]);
    expect(removed(root)).toHaveLength(1);
    write('photo.txt','new');
    expect(()=>restore(root,op.id)).toThrow(/同名/);
    expect(read('photo.txt').toString()).toBe('new');
    fs.unlinkSync(path.join(root,'photo.txt'));
    expect(restore(root)).toEqual({count:1});
    expect(read('photo.txt').toString()).toBe('exact');
    expect(read('photo_tgt.png')).toEqual(png());
    expect(removed(root)).toEqual([]);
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
