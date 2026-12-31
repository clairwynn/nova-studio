import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PNG} from 'pngjs';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {captureImage,commitCaption,commitLegacyCaption} from '../src/captionCommit.js';
import type {PluginContext} from '@stelaxis/plugin-sdk';
import {createAlbumService} from '../src/albumService.js';
import {createDatasetStoreHelpers} from '../src/datasetRoutes.js';
import {createCaptionUndoStore} from '../src/captionUndo.js';
import {runCaptionBatchAsync,undoLastCaptionBatchAsync} from '../src/captionBatchAsync.js';
import {stopImageWorker} from '../src/imageWorker.js';

const pixels=new PNG({width:2,height:2});
pixels.data.fill(255);
const sample=PNG.sync.write(pixels);
const change={action:'prepend_trigger',triggerWord:'add',dryRun:false} as const;
let home:string,root:string;
let refs:()=>string[];
let service:ReturnType<typeof createAlbumService>,undo:ReturnType<typeof createCaptionUndoStore>;
let ctx:PluginContext;
const file=(name:string)=>path.join(root,name);
const write=(name:string,text:Buffer|string=sample)=>{
  fs.mkdirSync(path.dirname(file(name)),{recursive:true});
  fs.writeFileSync(file(name),text);
};
const read=(name:string)=>fs.readFileSync(file(name),'utf8');
const exists=(name:string)=>fs.existsSync(file(name));
const staged=()=>fs.readdirSync(root).some(name=>name.startsWith('.stelaxis-cap-'));

beforeEach(()=>{
  home=fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-caption-checks-'));
  const album=path.join(home,'datasets','demo');
  fs.mkdirSync(album,{recursive:true});
  root=fs.realpathSync.native(album);
  refs=()=>[];
  ctx={appDataRoot:home,subscriptions:[],settings:{get:(_:string,fallback:unknown)=>fallback},
    events:{emit:()=>{}},registry:{listResourceRefs:async()=>refs().map(refLabel=>({refLabel}))}} as unknown as PluginContext;
  undo=createCaptionUndoStore();
  service=createAlbumService(ctx,createDatasetStoreHelpers(ctx),undo);
});

afterEach(async()=>{
  for(const sub of ctx.subscriptions)await sub.dispose();
  await stopImageWorker();
  if(path.dirname(fs.realpathSync.native(home))!==fs.realpathSync.native(os.tmpdir())||
     !path.basename(home).startsWith('stelaxis-caption-checks-'))throw new Error('unexpected fixture directory');
  fs.rmSync(home,{recursive:true,force:true,maxRetries:5});
});

it.each(['edit','lock','cancel','delete','stage','last-check'])('rechecks %s after a staged batch write was flushed',async mode=>{
  write('a.png');write('a.txt','old');
  const items=await service.list('demo');
  const preview=await service.batch('demo',items,{...change,dryRun:true});
  const ctrl=new AbortController();
  let injected=false,checks=0;
  refs=()=>{
    const temp=fs.readdirSync(root).find(name=>name.startsWith('.stelaxis-cap-'));
    if(!temp)return [];
    if(mode==='last-check'&&++checks<2)return [];
    injected=true;
    if(mode==='stage')write(temp,'tampered');
    if(mode==='last-check')write('a.txt','new');
    if(mode==='edit')write('a.txt','\ufeffold');
    if(mode==='delete')fs.unlinkSync(file('a.txt'));
    if(mode==='cancel')ctrl.abort();
    return mode==='lock'?['active']:[];
  };
  await expect(service.batch('demo',items,change,preview.previewId,ctrl.signal)).rejects.toThrow();
  expect(injected).toBe(true);
  expect(undo.hasUndo(root)||staged()).toBe(false);
  if(mode==='delete')expect(exists('a.txt')).toBe(false);
  else expect(read('a.txt')).toBe(mode==='edit'?'\ufeffold':mode==='last-check'?'new':'old');
});

it('retains a retryable snapshot instead of reverting bytes under a newly acquired training lock',async()=>{
  write('a.png');write('a.txt','one');write('b.png');write('b.txt','two');
  const items=await service.list('demo');
  refs=()=>read('a.txt')==='add, one'?['training']:[];
  await expect(service.batch('demo',items,change)).rejects.toThrow('未能回滚');
  expect(read('a.txt')).toBe('add, one');
  expect(read('b.txt')).toBe('two');
  expect(undo.hasUndo(root)).toBe(true);
  refs=()=>[];
  expect((await undoLastCaptionBatchAsync(root,undo))?.restoredCount).toBe(1);
  expect(read('a.txt')).toBe('one');
});

it.each([true,false])('only compensates bytes still owned by the failed batch (external edit %s)',async external=>{
  write('a.png');write('a.txt','one');write('b.png');write('b.txt','two');
  const items=await service.list('demo'),ctrl=new AbortController();
  refs=()=>{
    if(read('a.txt')==='add, one'){
      if(external)write('a.txt','another editor');
      ctrl.abort();
    }
    return [];
  };
  await expect(service.batch('demo',items,change,undefined,ctrl.signal)).rejects.toThrow();
  expect(read('a.txt')).toBe(external?'another editor':'one');
  expect(read('b.txt')).toBe('two');
  expect(undo.hasUndo(root)||staged()).toBe(false);
});

it('binds preview to the fallback caption, writes canonical pair once, and restores missing versus empty',async()=>{
  write('source/x.png');write('target/x.png');write('source/x.txt','legacy');
  write('a.png');write('a.txt','');write('b.png');
  const items=await service.list('demo');
  const before=await service.batch('demo',items,{...change,dryRun:true});
  write('source/x.txt','\ufefflegacy');
  const next=await service.list('demo');
  await expect(service.batch('demo',next,change,before.previewId)).rejects.toThrow('预览');
  expect(exists('captions/x.txt')).toBe(false);
  const repeated=[...next,...next];
  const result=await service.batch('demo',repeated,change);
  expect(result.affectedCount).toBe(3);
  expect(read('captions/x.txt')).toBe('add, legacy');
  expect(read('source/x.txt')).toBe('\ufefflegacy');
  expect((await undoLastCaptionBatchAsync(root,undo))?.restoredCount).toBe(3);
  expect(read('a.txt')).toBe('');
  expect(exists('b.txt')||exists('captions/x.txt')).toBe(false);
  expect(read('source/x.txt')).toBe('\ufefflegacy');
});

it('checks the entire snapshot again after asynchronous verification and retains a retryable undo',async()=>{
  write('a.png');write('a.txt','one');write('b.png');write('b.txt','two');
  await runCaptionBatchAsync(root,change,undo);
  const snapshot=undo.peek(root);
  await expect(undoLastCaptionBatchAsync(root,undo,{guard:async()=>write('a.txt','outside')})).rejects.toThrow('撤销');
  expect(read('a.txt')).toBe('outside');
  expect(read('b.txt')).toBe('add, two');
  expect(undo.peek(root)).toBe(snapshot);
  write('a.txt','add, one');
  await expect(undoLastCaptionBatchAsync(root,undo,{guard:async()=>{
    if(staged())write('b.txt','later');
  }})).rejects.toThrow('撤销');
  expect(read('b.txt')).toBe('later');
  expect(undo.peek(root)).toBe(snapshot);
  expect(staged()).toBe(false);
  write('b.txt','add, two');
  expect((await undoLastCaptionBatchAsync(root,undo))?.restoredCount).toBe(2);
  expect(read('b.txt')).toBe('two');
});

it('serializes undo requests for the same album while awaiting a reference check',async()=>{
  write('a.png');write('a.txt','one');
  await runCaptionBatchAsync(root,change,undo);
  let checked=false;
  const result=await undoLastCaptionBatchAsync(root,undo,{guard:async()=>{
    if(checked)return;
    checked=true;
    await expect(undoLastCaptionBatchAsync(root,undo)).rejects.toThrow('正在更新');
    expect(read('a.txt')).toBe('add, one');
  }});
  expect(checked).toBe(true);
  expect(result?.restoredCount).toBe(1);
  expect(undo.hasUndo(root)||staged()).toBe(false);
  expect(read('a.txt')).toBe('one');
});

it('deduplicates shared paths, undoes a new zero-byte caption, and never deletes a concurrent edit',async()=>{
  write('a.png');write('a.jpg');
  const result=await runCaptionBatchAsync(root,{action:'create_missing',dryRun:false},undo);
  expect(result.affectedCount).toBe(1);
  expect(read('a.txt')).toBe('');
  let guards=0;
  await expect(undoLastCaptionBatchAsync(root,undo,{guard:async()=>{
    if(++guards===2)write('a.txt','external');
  }})).rejects.toThrow('撤销');
  expect(read('a.txt')).toBe('external');
  write('a.txt','');
  const ctrl=new AbortController();
  await expect(undoLastCaptionBatchAsync(root,undo,{signal:ctrl.signal,guard:async()=>ctrl.abort()})).rejects.toThrow();
  expect(read('a.txt')).toBe('');
  expect((await undoLastCaptionBatchAsync(root,undo))?.restoredCount).toBe(1);
  expect(exists('a.txt')).toBe(false);
});

it('keeps the previous caption and index when flushing the owned handle fails',async()=>{
  write('a.txt','original');
  const open=fs.promises.open;
  let calls=0;
  const spy=vi.spyOn(fs.promises,'open').mockImplementation(async(name,flags,mode)=>{
    const handle=await open(name,flags,mode);
    if(String(name).includes('.stelaxis-cap-')){
      vi.spyOn(handle,'sync').mockImplementationOnce(async()=>{calls++;throw new Error('failed durable write');});
    }
    return handle;
  });
  const publish=vi.fn();
  try{
    await expect(commitCaption(root,file('a.txt'),Buffer.from('next'),async()=>{},()=>1,publish))
      .rejects.toThrow('failed durable write');
  }finally{spy.mockRestore();}
  expect(calls).toBe(1);
  expect(publish).not.toHaveBeenCalled();
  expect(read('a.txt')).toBe('original');
  expect(staged()).toBe(false);
});

it('checks the prior caption, image identity and cancellation before legacy publication',async()=>{
  write('a.png');
  const filePath=file('a.txt');
  const publish=vi.fn();
  const target={guard:async()=>{},checkImage:captureImage(root,file('a.png')),publish};
  await commitLegacyCaption(root,filePath,null,'',target);
  await expect(commitLegacyCaption(root,filePath,null,'wrong',target)).rejects.toThrow('标注已更改');
  await commitLegacyCaption(root,filePath,Buffer.alloc(0),'one',target);
  await expect(commitLegacyCaption(root,filePath,Buffer.from('one'),'two',{
    ...target,guard:async()=>write('a.txt','changed'),
  })).rejects.toThrow('标注已更改');
  const ctrl=new AbortController();
  await expect(commitLegacyCaption(root,filePath,Buffer.from('changed'),'three',{
    ...target,guard:async()=>ctrl.abort(),signal:ctrl.signal,
  })).rejects.toThrow();
  for(const mutate of [()=>write('a.png','replacement'),()=>fs.unlinkSync(file('a.png'))]){
    const checkImage=captureImage(root,file('a.png'));
    await expect(commitLegacyCaption(root,filePath,Buffer.from('changed'),'wrong',{
      ...target,checkImage,guard:async()=>mutate(),
    })).rejects.toThrow();
  }
  expect(publish).toHaveBeenCalledTimes(2);
  expect(read('a.txt')).toBe('changed');
  expect(staged()).toBe(false);
});

it('publishes to a linked album but rejects a changed link before rename',async()=>{
  write('a.png');write('a.txt','old');
  const link=path.join(home,'datasets','linked');
  const other=path.join(home,'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other,'a.txt'),'untouched');
  fs.symlinkSync(root,link,'junction');
  const original=service.dir('linked');
  expect(original).toBe(root);
  const publish=vi.fn();
  const guard=()=>service.guard('linked',original);
  const target={guard,checkImage:captureImage(original,file('a.png')),publish};
  await commitLegacyCaption(original,file('a.txt'),Buffer.from('old'),'new',target);
  expect(read('a.txt')).toBe('new');
  await expect(commitLegacyCaption(original,file('a.txt'),Buffer.from('new'),'wrong',{
    ...target,guard:async()=>{
      fs.unlinkSync(link);
      fs.symlinkSync(other,link,'junction');
      await guard();
    },
  })).rejects.toThrow('源路径已变化');
  expect(publish).toHaveBeenCalledTimes(1);
  expect(read('a.txt')).toBe('new');
  expect(fs.readFileSync(path.join(other,'a.txt'),'utf8')).toBe('untouched');
  expect(staged()).toBe(false);
});

it('rechecks a replacement target and cancellation after asynchronous legacy readback',async()=>{
  write('a.png');write('a.txt','first');
  const checkImage=captureImage(root,file('a.png')),publish=vi.fn();
  for(const mode of ['replace','cancel','lock']){
    let checks=0;
    const ctrl=new AbortController();
    const guard=async()=>{
      if(++checks!==2)return;
      if(mode==='cancel')ctrl.abort();
      if(mode==='lock')throw new Error('dataset locked');
      if(mode==='replace'){
        fs.renameSync(file('a.txt'),file('prior.txt'));
        write('a.txt','other');
      }
    };
    await expect(commitLegacyCaption(root,file('a.txt'),Buffer.from('first'),'wrong',
      {guard,checkImage,publish,signal:ctrl.signal})).rejects.toThrow();
    expect(checks).toBe(2);
    expect(read('a.txt')).toBe(mode==='replace'?'other':'first');
    if(mode==='replace')write('a.txt','first');
    expect(staged()).toBe(false);
  }
  expect(publish).not.toHaveBeenCalled();
});
