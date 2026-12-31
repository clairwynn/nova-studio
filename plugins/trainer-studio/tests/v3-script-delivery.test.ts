import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeProvider, ComputeSession, PluginContext, RunRecord, TrainingEngine } from '@stelaxis/plugin-sdk';
import { executeDeliveryTransaction } from '../src/delivery.js';
import { classifyArtifactPath } from '../src/artifactPolicy.js';
import { onEvent, type Watch } from '../src/v3/observe.js';
import { controlsFor } from '../src/v3/commands.js';
import { remoteContext } from '../src/v3/stageFiles.js';
import { scriptWeightsFor } from '../src/v3/scriptArtifacts.js';

const roots:string[]=[];
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const posix=(file:string)=>file.replaceAll('\\','/').replace(/^([A-Z]):/i,(_,drive:string)=>'/'+drive.toLowerCase());
const commandShell=process.platform==='win32'?path.join(process.env.ProgramFiles??'C:/Program Files','Git','bin','bash.exe'):'/bin/bash';
afterEach(()=>{
  const base=fs.realpathSync.native(os.tmpdir());
  for(const directory of roots.splice(0)){
    if(path.dirname(fs.realpathSync.native(directory))===base && path.basename(directory).startsWith('sx-script-archive-')){
      fs.rmSync(directory,{recursive:true,force:true,maxRetries:3});
    }
  }
});

function tensor(){
  const header=Buffer.from(JSON.stringify({weight:{dtype:'F32',shape:[1],data_offsets:[0,4]}}).padEnd(72));
  const len=Buffer.alloc(8);len.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([len,header,Buffer.from([1,0,0,0])]);
}
function gguf(){
  const bytes=Buffer.alloc(72);
  bytes.write('GGUF');bytes.writeUInt32LE(3,4);bytes.writeBigUInt64LE(1n,8);
  bytes.writeBigUInt64LE(1n,24);bytes.write('w',32);bytes.writeUInt32LE(1,33);
  bytes.writeBigUInt64LE(2n,37);bytes.writeFloatLE(1,64);
  return bytes;
}
function localShell(script:string,cwd:string) {
  expect(script).not.toContain('google.colab');
  expect(script).toContain(posix(cwd));
  return new Promise<{ok:boolean;exitCode:number|null;stdout:string;stderr:string}>((resolve,reject)=>{
    const env={PATH:process.env.PATH,TEMP:cwd,TMP:cwd,HOME:cwd,SystemRoot:process.env.SystemRoot,LANG:'C.UTF-8'};
    const worker=spawn(commandShell,['--noprofile','--norc','-s'],{cwd,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='';
    worker.stdout.setEncoding('utf8');worker.stderr.setEncoding('utf8');
    worker.stdout.on('data',(s:string)=>{stdout+=s;});worker.stderr.on('data',(s:string)=>{stderr+=s;});
    const timeout=setTimeout(()=>worker.kill('SIGKILL'),60000);
    worker.once('error',reject);
    worker.once('close',code=>{clearTimeout(timeout);resolve({ok:code===0,exitCode:code,stdout,stderr});});
    worker.stdin.on('error',()=>undefined);worker.stdin.end(script);
  });
}
function setup(extensions:string[]){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'sx-script-archive-'));roots.push(root);
  const directory=path.join(root,'run'), output=path.join(directory,'output');
  fs.mkdirSync(output,{recursive:true});fs.writeFileSync(path.join(directory,'train.log'),'fixture\n');
  const id='script-1', remote={...remoteContext(id,1),remoteRunDir:posix(directory),remoteOutputDir:posix(output)};
  const session:ComputeSession={id:'mock',name:'fixture',providerId:'fixture',hardware:'L4',reused:true,status:'running',
    startedAt:'start',endpoint:'offline',accountId:'fixture'};
  const run:RunRecord={pluginId:'stelaxis.trainer-studio',providerId:'fixture',session,logOffset:0,remoteRunDir:posix(directory),
    autoStop:false,startedAt:1,updatedAt:2,finishedAt:null,id,kind:'train',title:'test',status:'finishing',engineId:'stelaxis.training-engine',
    config:{jobName:'test',mode:'script',launchPending:false,launchAttempt:1,
      extraConfig:{stelaxisV3:{mode:'script',scriptMode:{artifactExtensions:extensions}}}},metrics:{step:1}};
  const emit=vi.fn();
  const ctx={pluginId:run.pluginId,appDataRoot:root,settings:{get:()=>'',getCore:()=>''},registry:{},events:{emit},
    runs:{getRun:()=>run,updateRun:(_id:string,patch:Partial<RunRecord>)=>{
      Object.assign(run.config,patch.config);Object.assign(run.metrics,patch.metrics);return run;
    },appendLog:vi.fn(),getSessionLockOwner:()=>({ownerRunId:id})}} as unknown as PluginContext;
  const provider={
    exec:async(_session:ComputeSession,script:string)=>localShell(script,root),
    downloadFile:async(_session:ComputeSession,file:string,dst:string)=>{
      expect(file.startsWith(posix(directory)+'/')).toBe(true);
      fs.copyFileSync(path.join(directory,file.slice(posix(directory).length+1)),dst);
    },
  } as ComputeProvider;
  const ctrl={runId:id,abort:new AbortController(),cancelled:false,stopSessionRequested:false};
  const watch:Watch={ctx,id,ctrl,provider,session,remote,script:true,engine:{} as TrainingEngine};
  async function put(file:string,bytes:Buffer){
    const target=path.join(output,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,bytes);
    await onEvent(watch,{step:1,checkpointPath:'/output/'+file,checkpointBytes:bytes.length,checkpointSha256:digest(bytes)});
  }
  const deliver=(key:string,backup=false)=>executeDeliveryTransaction({
    ctx,run,provider,session,ctrl,localOutputRoot:root,localOutputDir:path.join(root,key),
    remoteOutputDir:remote.remoteOutputDir,remoteRunDir:remote.remoteRunDir,engineRef:'fixture',useDrive:backup,
    driveOutputDir:backup?posix(path.join(root,'offline-backup')):undefined,requireCompleteDelivery:true,
  });
  return {root,output,run,emit,watch,put,deliver};
}

describe('reviewed script weights',()=>{
  it('requires matching runner, inventory, local and backup receipts without exporting extra files as LoRAs',async()=>{
    const f=setup(['.bin','.pth','.gguf','.onnx','.lora']);
    // Minimal ModelProto envelope with IR version and one inline float initializer.
    const onnx=Buffer.from('08083a231201672a0d080110014201774a040000803f620f0a0177120a0a08080112040a0208014202100d','hex');
    const files=[['training/export.bin',tensor()],['other.pth',tensor()],['special.lora',tensor()],
      ['quant.gguf',gguf()],['inline.onnx',onnx]] as const;
    for(const [file,bytes] of files){
      expect(classifyArtifactPath(file).ok).toBe(false);
      await f.put(file,bytes);
    }
    fs.writeFileSync(path.join(f.output,'unclaimed.lora'),tensor());
    const result=await f.deliver('local',true);
    expect(result.ok,result.failureReason).toBe(true);
    expect(result.driveReadbackVerified).toBe(true);
    expect(result.deliveryState.verifiedWeights).toHaveLength(files.length);
    expect(result.loraFiles).toEqual([]);
    for(const destination of ['local','offline-backup']){
      for(const [file,bytes] of files)expect(fs.readFileSync(path.join(f.root,destination,file))).toEqual(bytes);
      expect(fs.existsSync(path.join(f.root,destination,'unclaimed.lora'))).toBe(false);
    }
    fs.writeFileSync(path.join(f.output,'other.pth'),Buffer.alloc(tensor().length));
    const mismatch=await f.deliver('changed');
    expect(mismatch.ok).toBe(false);
    expect(mismatch.deliveryState.archivedAllRequiredTargets).toBe(false);
    expect(fs.existsSync(path.join(f.root,'changed'))).toBe(false);
    expect(f.emit).toHaveBeenCalledTimes(1);
  },120000);
  it('rejects an undeclared, corrupted or engine-mode output even if the name occurs in an exit receipt',async()=>{
    const f=setup([]);
    await f.put('new.lora',tensor());
    expect((await f.deliver('undeclared')).ok).toBe(false);
    f.run.config.mode='engine';
    expect((await f.deliver('engine')).ok).toBe(false);
    const broken=setup(['.lora']);
    await broken.put('false.lora',Buffer.from('not a tensor'));
    expect((await broken.deliver('broken')).ok).toBe(false);
    expect(f.emit).not.toHaveBeenCalled();expect(broken.emit).not.toHaveBeenCalled();
  },90000);
  it('rejects hidden, temporary, smoke, state and foreign paths in the receipt set',async()=>{
    for(const name of ['.tmp/old.bin','one.partial.bin','smoke/model.bin','state/training.bin','optimizer.bin']){
      const f=setup(['.bin']);await f.put(name,tensor());
      expect(scriptWeightsFor(f.run,posix(f.output))).toBeInstanceOf(Error);
    }
    const f=setup(['.bin']);await f.put('valid.bin',tensor());
    expect(scriptWeightsFor(f.run,posix(f.output)+'-other')).toBeInstanceOf(Error);
  });
  it('preserves the hold when a script stop receipt is lost, then accepts a matching duplicate independently of cancellation',async()=>{
    const {run,watch}=setup([]);
    run.status='running';run.remoteRunDir=remoteContext(run.id,1).remoteRunDir;
    run.config.autoStopOnFinish=true;
    const cmd={kind:'graceful_stop',requestId:'stop-fixture-1'};
    const exec=vi.fn().mockResolvedValueOnce({ok:true,exitCode:0,stdout:''}).mockResolvedValueOnce({
      ok:true,exitCode:0,stdout:'__STELAXIS_CONTROL__ '+JSON.stringify({requestId:cmd.requestId,delivery:'duplicate'}),
    });
    const ctrl={...watch.ctrl,session:watch.session,
      provider:{exec,getOverview:async()=>({connected:true,canMutate:true,sessionsFresh:true,
        activeAccountId:'fixture',sessions:[watch.session]})} as unknown as ComputeProvider,
      engine:{buildControlCommandScript:vi.fn(()=>'fixture')} as unknown as TrainingEngine};
    const control=controlsFor(watch.ctx,new Map([[run.id,ctrl]]));
    await expect(control(run.id,cmd)).rejects.toThrow('控制回执');
    expect(run.config.autoStopOnFinish).toBe(false);
    expect(run.config.studioScriptStopRequested).toBeUndefined();
    await expect(control(run.id,cmd)).resolves.toMatchObject({accepted:true,delivery:'duplicate'});
    expect(exec).toHaveBeenCalledWith(watch.session,'fixture',expect.objectContaining({ignoreCancel:true}));
    expect(run.config).toMatchObject({autoStopOnFinish:false,studioScriptStopRequested:true,studioScriptStopId:cmd.requestId});
    expect(run.status).toBe('running');
  });
});
