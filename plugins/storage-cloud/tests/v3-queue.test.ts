import {execFileSync} from 'node:child_process';
import type {ComputeProvider} from '@stelaxis/plugin-sdk';
import type {Transfer} from '../src/transferQueue.js';
import {inspectParts,partProgram,partsFor} from '../src/sessionParts.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {serializeDelivery,type PluginContext,type ComputeSession} from '@stelaxis/plugin-sdk';
import {sessionAnchor,transferQueue,type Request,type Worker} from '../src/transferQueue.js';
import {artifactCatalog} from '../src/artifacts.js';
import {hashFile} from '../src/verifiedTransfer.js';
import {createTransfers} from '../src/transfers.js';
import {createModelLibrary} from '../src/modelLibrary.js';

let temp:string,used=false;
const session:ComputeSession={id:'one',name:'demo',accountId:'fake',startedAt:'2026-01-01',providerId:'p',hardware:'mock',status:'running'};
const input:Request={label:'one',role:'base_model',anchor:sessionAnchor(session),
  plan:{kind:'upload',local:'input.pt',target:'/content/test.pt'}};
const gate=()=>{
  let go!:()=>void;
  const hit=new Promise<void>(resolve=>{go=resolve;});
  return {go,hit};
};
function context(){
  return {dataDir:temp,appDataRoot:temp,settings:{get:(_key:string,v:unknown)=>v,getCore:(_key:string,v:unknown)=>v},
    subscriptions:[],events:{emit:vi.fn()},registry:{listResourceRefs:async()=>used?[{refLabel:'pipeline'}]:[]}} as unknown as PluginContext;
}
beforeEach(()=>{temp=fs.mkdtempSync(path.join(os.tmpdir(),'sx-storage-'));used=false;});
afterEach(()=>{
  if(path.dirname(fs.realpathSync.native(temp))!==fs.realpathSync.native(os.tmpdir())||
    !path.basename(temp).startsWith('sx-storage-'))throw new Error('unexpected root');
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
});
it('does not overlap jobs, persists paused tasks on shutdown and resumes only on request',async()=>{
  const ctx=context(),entered=gate(),order:string[]=[];
  let active=0;
  const worker:Worker=async(t,s)=>{
    active++;expect(active).toBe(1);order.push(t.label);entered.go();
    try{await new Promise<void>(resolve=>s.addEventListener('abort',()=>resolve()));}
    finally{active--;}
  };
  const q=transferQueue(ctx,worker);
  const a=q.add(input),b=q.add({...input,label:'two'});
  await entered.hit;
  await q.control(a,'pause');
  await vi.waitFor(()=>expect(order).toEqual(['one','two']));
  await ctx.subscriptions[0]!.dispose();
  const ctx2=context();
  const reloaded=transferQueue(ctx2,async t=>{order.push(t.label);});
  expect(reloaded.list().every(t=>t.stage==='paused')).toBe(true);
  expect(order).toHaveLength(2);
  await reloaded.control(b,'cancel');
  expect(await reloaded.control(a,'resume')).toBe(true);
  await vi.waitFor(()=>expect(reloaded.list().map(t=>t.stage)).toEqual(['completed','cancelled']));
  expect(order).toEqual(['one','two','one']);
  await ctx2.subscriptions[0]!.dispose();
});
it('immediate cancel never starts a pending worker and failure retry is idempotent',async()=>{
  const ctx=context(),worker=vi.fn<Worker>().mockRejectedValueOnce(new Error('interrupted')).mockResolvedValue(undefined);
  const q=transferQueue(ctx,worker),first=q.add(input);
  await q.control(first,'cancel');
  expect(q.list()[0]?.stage).toBe('cancelled');expect(worker).not.toHaveBeenCalled();
  const id=q.add(input);
  await vi.waitFor(()=>expect(q.list()[1]?.stage).toBe('failed'));
  expect(await q.control(id,'retry')).toBe(true);
  expect(await q.control(id,'retry')).toBe(false);
  await vi.waitFor(()=>expect(q.list()[1]?.stage).toBe('completed'));
  expect(worker).toHaveBeenCalledTimes(2);
  await ctx.subscriptions[0]!.dispose();
});
it('refuses a replacement session using the same display name and identifier',async()=>{
  const ctx=context(),started=gate();
  const first=transferQueue(ctx,async(_t,s)=>{started.go();await new Promise<void>(ok=>s.addEventListener('abort',()=>ok()));});
  const id=first.add(input);
  await started.hit;await ctx.subscriptions[0]!.dispose();
  const second=context(),upload=vi.fn();
  Object.assign(second.registry,{getComputeProvider:()=>({getOverview:async()=>({sessions:[{...session,startedAt:'2026-01-02'}]}),uploadFile:upload})});
  const service=createTransfers(second,createModelLibrary({dataDir:temp}));
  await service.controlDownloadTask(id,'resume');
  await vi.waitFor(()=>expect(service.list()[0]?.error).toMatch(/会话已变化/));
  expect(upload).not.toHaveBeenCalled();
  await second.subscriptions[0]!.dispose();
});
it('binds V3 manifests to bytes, removes secrets, persists stars and protects referenced and replaced outputs',async()=>{
  const root=path.join(temp,'output'),model=path.join(root,'example.safetensors');
  fs.mkdirSync(root);
  fs.writeFileSync(model,'small');
  const receipt=await hashFile(model);
  const secret='example-only-unique-value';
  const {json}=serializeDelivery({engineId:'stelaxis.training-engine',profileId:'anima',jobName:'test',runId:'r',
    datasetName:'set',completedSteps:10,config:{mode:'engine',modelPackId:'anima',datasetNames:['set','extra'],
      nested:{is_secret:true,value:secret},echo:secret},artifacts:[{file:path.basename(model),...receipt}]});
  expect(json).not.toContain(secret);
  fs.writeFileSync(path.join(root,'run_manifest.json'),json);
  const catalog=artifactCatalog(context());
  const entry=(await catalog.list())[0]!;
  expect(catalog.read(entry.id)).toMatchObject({schemaVersion:3,modelPackId:'anima',datasetNames:['set','extra']});
  catalog.annotate(entry.id,{starred:true,note:'picked'});
  expect(await artifactCatalog(context()).list({starred:true})).toMatchObject([{note:'picked'}]);
  used=true;
  await expect(catalog.remove(entry.id)).rejects.toThrow('pipeline');
  used=false;
  fs.writeFileSync(model,'other');
  await expect(catalog.remove(entry.id)).rejects.toThrow();
  expect(fs.readFileSync(model,'utf8')).toBe('other');
  expect(await catalog.list()).toEqual([]);
});
it('never follows a folder junction into unrelated media during a rescan or deletion',async()=>{
  const root=path.join(temp,'output'),media=path.join(root,'ComfyUI'),outside=path.join(temp,'other');
  fs.mkdirSync(media,{recursive:true});fs.mkdirSync(outside);
  fs.writeFileSync(path.join(media,'frame.png'),'fixture');
  fs.writeFileSync(path.join(outside,'frame.png'),'original');
  const catalog=artifactCatalog(context()),[item]=await catalog.list({kind:'comfy_output'});
  fs.renameSync(media,path.join(root,'before'));
  fs.symlinkSync(outside,media,process.platform==='win32'?'junction':'dir');
  await expect(catalog.remove(item!.id)).rejects.toThrow();
  expect(await catalog.list()).toEqual([]);
  expect(fs.readFileSync(path.join(outside,'frame.png'),'utf8')).toBe('original');
});

it('holds starts during cleanup and resumes queued transfers on exit',async()=>{
  const ctx=context(),entered=gate(),release=gate(),work=vi.fn(async()=>true);
  const q=transferQueue(ctx,work);
  const pending=q.clean(async()=>{entered.go();await release.hit;});
  await entered.hit;
  const id=q.add(input);
  expect(q.list().find(t=>t.id===id)?.stage).toBe('queued');
  expect(work).not.toHaveBeenCalled();
  await expect(q.clean(async()=>false)).rejects.toThrow('正在进行');
  release.go();await pending;
  await vi.waitFor(()=>expect(work).toHaveBeenCalledTimes(1));
});

it('only removes unchanged, session-bound terminal pieces using real local Python file operations',async()=>{
  const ctx=context(),anchor=sessionAnchor(session);
  const job={...input,anchor,stage:'cancelled',
    plan:{kind:'upload',expected:'1'.repeat(64),target:'/content/models/tiny.pt',local:path.join(temp,'tiny.pt')}} as Transfer;
  const dead=[job],base=partsFor(ctx,session,dead)[0]!;
  expect(partsFor(ctx,session,[...dead,{...job,stage:'paused'}])).toHaveLength(0);
  expect(partsFor(ctx,session,[...dead,{...job,stage:'failed'}])).toHaveLength(0);
  expect(partsFor(ctx,{...session,startedAt:'another'},dead)).toHaveLength(0);
  const dir=path.join(temp,path.basename(base.dir));
  fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'0'),'fixture');
  const provider={async exec(_s:ComputeSession,script:string){
    expect(script).toContain(partProgram);
    const tasks=JSON.parse(Buffer.from(script.split(' ')[4]!,'base64').toString()) as {dir:string}[];
    for(const task of tasks){expect(task.dir).toBe(base.dir);task.dir=dir;}
    const args=Buffer.from(JSON.stringify(tasks)).toString('base64');
    const stdout=execFileSync('python',['-I','-B','-X','utf8','-c',partProgram,args],{encoding:'utf8',windowsHide:true});
    return {ok:true,exitCode:0,stdout,stderr:''};
  }} as ComputeProvider;
  const inspect=(key?:string)=>inspectParts(ctx,provider,session,dead,undefined,key);
  const old=(await inspect())[0]!;
  expect(old.sizeBytes).toBe(7);
  used=true;expect(await inspect(old.key)).toHaveLength(0);used=false;
  fs.appendFileSync(path.join(dir,'0'),'new');
  expect(await inspect(old.key)).toHaveLength(0);
  fs.writeFileSync(path.join(dir,'keep.txt'),'do not remove');
  expect(await inspect()).toHaveLength(0);
  fs.unlinkSync(path.join(dir,'keep.txt'));
  const current=(await inspect())[0]!;
  expect(await inspect(current.key)).toHaveLength(1);
  expect(fs.existsSync(dir)).toBe(false);
},30000);

it('associates nested exports with the same verified run, ignoring injected or intermediate weights',async()=>{
  const root=path.join(temp,'output','test'),rel='exports/step1/transformer/adapter_model.safetensors';
  const file=path.join(root,rel),sample=path.join(root,'samples','image.png');
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'adapter');
  fs.writeFileSync(path.join(path.dirname(file),'unlisted.safetensors'),'unlisted');
  fs.mkdirSync(path.dirname(sample));fs.writeFileSync(sample,'synthetic image');
  const checkpoints=path.join(temp,'output','checkpoints','mock-run');
  fs.mkdirSync(checkpoints,{recursive:true});fs.writeFileSync(path.join(checkpoints,'checkpoint.safetensors'),'intermediate');
  const {json}=serializeDelivery({engineId:'stelaxis.training-engine',profileId:'krea2',jobName:'test',runId:'run-1',
    datasetName:'set',completedSteps:1,config:{mode:'engine',modelPackId:'krea2'},artifacts:[
      {file:rel,...await hashFile(file)},{file:'samples/image.png',...await hashFile(sample)}]});
  fs.writeFileSync(path.join(root,'run_manifest.json'),json);
  const catalog=artifactCatalog(context()),results=await catalog.list();
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({runId:'run-1',modelPackId:'krea2',localPath:file});
  expect(catalog.read(results[0]!.id)).toMatchObject({runId:'run-1'});
  expect(catalog.preview(results[0]!.id)).toBe(sample);
  fs.writeFileSync(file,'changed');
  expect(await catalog.list()).toHaveLength(0);
});
