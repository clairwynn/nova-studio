import {freezeSelection,frozenSelection} from '../src/rebuild.js';
import {syncLaunch} from '../src/syncLaunch.js';
import {launchPlan} from '../src/launchPlan.js';
import {ComfyPresetStore} from '../src/comfyPresets.js';
import type {RunRecord,StorageCloudProvider} from '@stelaxis/plugin-sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {afterEach,it,expect,vi} from 'vitest';
import type {PluginContext,ComputeProvider,ComputeSession,StorageFavorite} from '@stelaxis/plugin-sdk';
import {inspectWorkflows,localRoot,workflowNeeds,mapOf} from '../src/workflowInspection.js';
import {backups,scanBackup} from '../src/backup.js';
import {hotInstall,publishHot,HotRequest} from '../src/hotInstall.js';
import {diskAdvice} from '../src/ui/FleetPanel.js';

const roots:string[]=[];
function scratch(){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'sx-asset-'));
  roots.push(root);return root;
}
afterEach(()=>{
  for(const root of roots.splice(0)){
    if(fs.realpathSync.native(root)!==root||path.dirname(root)!==fs.realpathSync.native(os.tmpdir())||
       !path.basename(root).startsWith('sx-asset-'))throw new Error('unexpected temp directory');
    fs.rmSync(root,{force:true,recursive:true,maxRetries:3});
  }
});
const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const response=(value:unknown)=>({ok:true,exitCode:0,stdout:'STELAXIS_COMFY:'+JSON.stringify(value),stderr:''});
const fixture=(dir:string,sources:StorageFavorite[]=[])=>({
  dataDir:dir,settings:{get:(_:string,d:unknown)=>d},events:{emit:vi.fn()},
  registry:{getStorageProvider:()=>({listModelSources:async()=>sources})},
}) as unknown as PluginContext;
const signal=()=>new AbortController().signal;

it('resolves API and UI graphs against local, source, preset, cloud and unknown data without editing desktop config',async()=>{
  const root=scratch(),config=path.join(root,'installations.json'),wf=path.join(root,'workflows');
  fs.writeFileSync(config,JSON.stringify([{basePath:root}]));
  const original=()=>[hash(fs.readFileSync(config)),fs.statSync(config,{bigint:true}).mtimeNs];
  const before=original();
  const sources=[{id:'same',name:'match',identity:hash('origin'),category:'base_model',asset:{
    sha256:hash('same bytes'),sourceType:'huggingface',repoOrUrl:'unit/model',role:'transformer',filename:'renamed.safetensors'}}] as StorageFavorite[];
  const ctx=fixture(root,sources),base=localRoot(ctx,config);
  expect(base).toBe(path.join(root,'models'));
  fs.mkdirSync(wf);
  for(const [d,file,text] of [['diffusion_models','k2.safetensors','same bytes'],['loras','test.pt','local']] as const){
    fs.mkdirSync(path.join(base,d),{recursive:true});
    fs.writeFileSync(path.join(base,d,file),text);
  }
  fs.writeFileSync(path.join(wf,'a.json'),JSON.stringify({prompt:{
    '1':{class_type:'UnetLoaderGGUF',inputs:{unet_name:'k2.safetensors'}},
    '2':{class_type:'LoraLoader',inputs:{lora_name:'test.pt'}},
    '3':{class_type:'UnknownNode',inputs:{control_net_name:'unknown.safetensors'}},
  }}));
  fs.writeFileSync(path.join(wf,'b.json'),JSON.stringify({nodes:[
    {type:'KSampler'},{type:'VAELoader',widgets_values:['v.pt']},{type:'Bypassed',mode:4}]}));
  const read=()=>inspectWorkflows(ctx,base,wf,['a.json','b.json'],[],{nodes:['LoraLoader'],files:['vae/v.pt']});
  const r=await read();
  expect(Object.fromEntries(r.models.map(m=>[m.file,m.state]))).toEqual({
    'k2.safetensors':'source','test.pt':'local','unknown.safetensors':'unknown','v.pt':'cloud'});
  expect(r.nodes.find(n=>n.name==='UnetLoaderGGUF')?.install?.repoUrl).toContain('city96/ComfyUI-GGUF');
  expect(r.nodes.map(n=>n.state)).toEqual(expect.arrayContaining(['cloud','missing','preset','unknown']));
  expect(r.nodes.some(n=>n.name==='Bypassed')).toBe(false);
  expect(r.models.find(m=>m.sourceId==='same')?.local?.sha256).toBe(hash('same bytes'));
  sources[0]!.asset.filename='k2.safetensors';
  sources[0]!.asset.sha256=hash('different bytes');
  expect((await read()).models.find(m=>m.file==='k2.safetensors')?.state).toBe('local');
  expect(original()).toEqual(before);
  await expect(inspectWorkflows(ctx,base,wf,['lost.json'],[])).rejects.toThrow('工作流');
  expect(()=>workflowNeeds({n:{class_type:'LoraLoader',inputs:{lora_name:'../bad.pt'}}})).toThrow('路径');
  expect(mapOf({'https://github.com/a/b':[['Node']],'https://github.com/a/c':[['Node']]}).get('Node')).toBe('');
  expect(diskAdvice(null)).toBeUndefined();expect(diskAdvice(1)).toContain('red');
});

it('returns completed files once and keeps original and partial outputs intact across retries',async()=>{
  const root=scratch(),ctx=fixture(root);
  const out=path.join(root,'ComfyUI','r');
  fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,'test.png'),'original');
  let data='first',broken=false,revision='a',workflow='{}';
  const file=(name:string,s:string)=>({name,tag:revision,bytes:Buffer.byteLength(s),sha256:hash(s)});
  const provider={
    exec:vi.fn(async()=>response({workflows:[file('main.json',workflow)],outputs:[file('test.png',data)],
      nodes:[{name:'Node',repo:'',commit:'',revision:hash(revision)}]})),
    downloadFile:vi.fn(async(_:unknown,remote:string,target:string)=>{
      fs.writeFileSync(target,remote.endsWith('.json')?workflow:broken?'bad':data);
    }),
  };
  const channel={provider:provider as unknown as ComputeProvider,session:{} as ComputeSession,signal:signal()};
  const backup=backups(ctx,'r',channel,'/content/ComfyUI/output',root);
  await Promise.all([backup.refresh(),backup.refresh()]);
  expect(provider.downloadFile).toHaveBeenCalledTimes(1);
  // Doc 07 §2: initial refresh records baseline snapshot with zero false dirty alerts
  expect(backup.status()).toMatchObject({dirtyNodes:0,dirtyWorkflows:0,outputCount:1});
  workflow='{"v":2}';revision='a2';
  await backup.refresh();
  expect(backup.status()).toMatchObject({dirtyNodes:1,dirtyWorkflows:1,outputCount:1});
  const dir=(await backup.backup()).folder;
  expect(fs.readFileSync(path.join(dir,'workflows','main.json'),'utf8')).toBe('{"v":2}');
  expect(JSON.parse(fs.readFileSync(path.join(dir,'nodes.json'),'utf8'))).toHaveLength(1);
  expect(backup.status()).toMatchObject({dirtyNodes:0,dirtyWorkflows:0});
  expect(fs.readFileSync(path.join(out,'test.png'),'utf8')).toBe('original');
  expect(fs.readFileSync(backup.preview(hash('first')),'utf8')).toBe('first');
  const again=backups(ctx,'r',channel,'/content/ComfyUI/output',root);
  await again.refresh();expect(provider.downloadFile).toHaveBeenCalledTimes(2);
  data='second';revision='b';broken=true;
  await expect(again.refresh()).rejects.toThrow('校验');
  expect(again.status()).toMatchObject({outputCount:1,dirtyNodes:1});
  expect(fs.readdirSync(out).some(f=>f.endsWith('.part'))).toBe(false);
  broken=false;await again.refresh([],true);
  expect(again.status().outputCount).toBe(2);
  expect(fs.readFileSync(again.preview(hash('second')),'utf8')).toBe('second');
  expect(fs.readFileSync(again.preview(hash('first')),'utf8')).toBe('first');
  expect(()=>again.preview(hash('bad'))).toThrow();
});

it('checks name conflicts before transfer and refuses ambiguous origins',async()=>{
  const root=scratch(),pathLocal=path.join(root,'test.pt');fs.writeFileSync(pathLocal,'local');
  const uploadFile=vi.fn(),exec=vi.fn(async()=>response({ok:false,conflict:true}));
  const io={session:{} as ComputeSession,provider:{exec,uploadFile} as unknown as ComputeProvider,signal:signal()};
  const req={kind:'lora',onConflict:'skip',localPath:pathLocal} as const;
  expect(await hotInstall(fixture(root),io,req)).toEqual({ok:false,conflict:true});
  expect(uploadFile).not.toHaveBeenCalled();
  expect(HotRequest.safeParse({...req,sourceId:'another'}).success).toBe(false);
  await expect(hotInstall(fixture(root),io,{kind:'node',repoUrl:'http://example.invalid/x',onConflict:'skip'})).rejects.toThrow();
  expect(exec).toHaveBeenCalledTimes(1);
});

it('runs the embedded Python publisher and checks a final scan even inside the write grace period',()=>{
  const root=scratch();
  const program=[
    'import json,os,sys,base64,time','from pathlib import Path',
    "def offline(e,_):\n    if e in ('socket.connect','socket.getaddrinfo','subprocess.Popen'):raise RuntimeError(e)",
    'sys.addaudithook(offline)','work=Path(sys.argv[1]).resolve()','results=[]','def finish(v):results.append(v)',
    "folder=work/'ComfyUI/models/loras'","folder.mkdir(parents=True)","dest=folder/'test.pt'","dest.write_bytes(b'old')",
    "stage=work/'.stelaxis/incoming/file'","stage.parent.mkdir(parents=True)","stage.write_bytes(b'new')",
    "args=dict(op='publish',onConflict='rename',name='test.pt',folder='loras',staging=str(stage))",
    publishHot.replace("Path('/content/ComfyUI')","work/'ComfyUI'").replace("is_relative_to('/content/.stelaxis/incoming')",
      "is_relative_to(work/'.stelaxis/incoming')").replace("catalog=local('models/'+args['folder'])","catalog=['test-1.pt']"),
    "assert results[-1]['refresh'] and dest.read_bytes()==b'old' and (folder/'test-1.pt').read_bytes()==b'new'",
    "output=home/'output'","output.mkdir()","image=output/'just.png'","image.write_bytes(b'png')",
    "args=dict(out=str(output),seen={},completed=[])",
    "os.utime(image,(time.time()+120,time.time()+120))",
    "program="+JSON.stringify(scanBackup.replace("Path('/content/ComfyUI')","work/'ComfyUI'")
      .replace("q=local('queue')","q={'queue_running':running,'queue_pending':[]}")),
    "running=[]","exec(program)","assert results[-1]['outputs']==[]",
    "args['closing']=True","exec(program)","assert results[-1]['outputs'][0]['name']=='just.png'",
    "running=[1]","try:exec(program)\nexcept SystemExit:pass\nelse:raise AssertionError('queue')",
    "assert 'conflict' in results[-1]","print('ok')",
  ].join('\n');
  const r=spawnSync('python',['-I','-B','-X','utf8','-',root],{input:program,encoding:'utf8',windowsHide:true});
  expect(r.status,r.stderr).toBe(0);
  expect(r.stdout.trim()).toBe('ok');
},30000);

it('pins workflow JSON separately from the weights and restores its exact revision on a new instance',async()=>{
  const root=scratch(),ctx=fixture(root),workflows=path.join(root,'workflows');
  fs.mkdirSync(workflows);
  const source=path.join(workflows,'one.json'),json=JSON.stringify({prompt:{'1':{class_type:'KSampler',inputs:{steps:13}}}});
  fs.writeFileSync(source,json);
  const store=new ComfyPresetStore(root),upload=vi.fn(),storage=ctx.registry.getStorageProvider()!;
  ctx.registry.getStorageProvider=()=>({...storage,uploadLocalToSession:upload} as StorageCloudProvider);
  ctx.registry.getComputeProvider=()=>null;
  ctx.settings.get=<T,>(key:string,d?:T)=>(key==='comfyWorkflowsDir'?workflows:d) as T;
  const plan=await launchPlan(ctx,store,{syncWorkflows:['one.json']},signal());
  const snap=await freezeSelection(ctx,plan,signal());
  expect(JSON.stringify(snap)).not.toContain('KSampler');
  fs.writeFileSync(source,'{"changed":true}');
  const old:RunRecord={id:'old',kind:'comfyui',title:'test',status:'failed',pluginId:ctx.pluginId,
    providerId:'fixture',session:null,logOffset:0,autoStop:false,startedAt:1,updatedAt:2,finishedAt:2,
    metrics:{},config:{presetId:plan.req.presetId,__frozen:snap}};
  const frozen=await frozenSelection(ctx,old,signal());
  const restored=await launchPlan(ctx,store,plan.req,signal(),undefined,false,frozen);
  expect(restored.report.workflowHashes['one.json']).toBe(hash(json));
  await freezeSelection(ctx,restored,signal(),frozen);
  const map=(p:string)=>path.join(root,p.slice('/content/'.length));
  const provider={
    async exec(_s:ComputeSession,script:string){
      const line=script.split('\n')[1]!, body=script.split('\n').slice(2,-2).join('\n');
      const args=JSON.parse(Buffer.from(line.split(' ')[4]!,'base64').toString('utf8')) as {staging:string};
      expect(args.staging.startsWith('/content/.stelaxis/incoming/')).toBe(true);
      args.staging=map(args.staging);
      const input=body.replaceAll('/content/',root.replaceAll('\\','/')+'/');
      const r=spawnSync('python',['-I','-B','-X','utf8','-',Buffer.from(JSON.stringify(args)).toString('base64')],
        {input,encoding:'utf8',windowsHide:true});
      expect(r.status,r.stderr).toBe(0);
      return {ok:true,exitCode:0,stdout:r.stdout,stderr:r.stderr};
    },
    async uploadFile(_s:ComputeSession,local:string,target:string){fs.copyFileSync(local,map(target));},
  } as unknown as ComputeProvider;
  const io={provider,session:{} as ComputeSession,signal:signal()};
  await syncLaunch(ctx,io,restored);
  const dest=path.join(root,'ComfyUI/user/default/workflows/one.json');
  expect(fs.readFileSync(dest,'utf8')).toBe(json);
  expect(upload).not.toHaveBeenCalled();
  await syncLaunch(ctx,io,restored);
  fs.writeFileSync(dest,'{"remote":true}');
  await expect(syncLaunch(ctx,io,restored)).rejects.toThrow('同名');
  expect(fs.readFileSync(dest,'utf8')).toBe('{"remote":true}');
  fs.writeFileSync(path.join(frozen.root,'one.json'),'{}');
  await expect(frozenSelection(ctx,old,signal())).rejects.toThrow('快照');
},30000);
