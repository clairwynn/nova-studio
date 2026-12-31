import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import type { ComputeProvider, ComputeSession } from '@stelaxis/plugin-sdk';
import { cacheKeyForUpload, cacheProgram, cachedPush } from '../src/localPushCache.js';
import { hashFile,pushVerified,pullVerified,remoteSource,stride } from '../src/verifiedTransfer.js';

let root:string;
beforeEach(()=>{root=fs.mkdtempSync(path.join(os.tmpdir(),'sx-t-'));});
afterEach(()=>{
  if(path.dirname(fs.realpathSync.native(root))!==fs.realpathSync.native(os.tmpdir())||
    !path.basename(root).startsWith('sx-t-'))throw new Error('sandbox');
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
});

function host(){
  const sent:number[]=[];
  const session={id:'s'} as ComputeSession;
  const remote=(p:string)=>{
    if(!p.startsWith('/content/')||p.includes('..'))throw new Error('invalid path');
    return path.join(root,'remote',p.slice('/content/'.length));
  };
  let failAt=1,tamper=false;
  const provider={
    async exec(_s:ComputeSession,script:string){
      const source=script.includes(cacheProgram)?cacheProgram:remoteSource;
      expect(script).toContain(source);
      const b64=script.split(' ')[4]!;
      const data=JSON.parse(Buffer.from(b64,'base64').toString('utf8')) as {path?:string;dest?:string;root?:string};
      if(data.dest)data.dest=remote(data.dest);
      if(data.path)data.path=remote(data.path);
      if(data.root)data.root=remote(data.root);
      const arg=Buffer.from(JSON.stringify(data)).toString('base64');
      const stdout=execFileSync('python',['-I','-B','-X','utf8','-c',source,arg],{encoding:'utf8',windowsHide:true});
      return {ok:true,exitCode:0,stdout};
    },
    async uploadFile(_s:ComputeSession,local:string,where:string){
      const i=Number(path.posix.basename(where));
      if(i===failAt){failAt=-1;throw new Error('disconnected');}
      sent.push(i);
      expect(fs.statSync(local).size).toBeLessThanOrEqual(stride);
      fs.copyFileSync(local,remote(where));
    },
    async downloadFile(_s:ComputeSession,from:string,to:string){
      fs.copyFileSync(remote(from),to);if(tamper)fs.appendFileSync(to,'changed');
    }
  } as unknown as ComputeProvider;
  return {io:{session,provider},remote,sent,tamper:()=>{tamper=true;}};
}
it('resumes verified pieces, confirms the complete remote digest and publishes without clobbering',async()=>{
  const {io,remote,sent,tamper}=host();
  const file=path.join(root,'tiny.pt'),dest='/content/models/tiny.pt';
  fs.writeFileSync(file,Buffer.alloc(stride+31,65));
  const expected=await hashFile(file);
  await expect(pushVerified(io,file,dest,expected.sha256)).rejects.toThrow('disconnected');
  expect(sent).toEqual([0]);
  expect(fs.existsSync(remote(dest))).toBe(false);
  expect(await pushVerified(io,file,dest)).toEqual(expected);
  expect(await pushVerified(io,file,dest)).toEqual(expected);
  expect(sent).toEqual([0,1]);
  const result=await pullVerified(io,dest,file,expected);
  expect(path.basename(result.path)).toBe('tiny (1).pt');
  expect(await hashFile(file)).toEqual(expected);
  tamper();
  await expect(pullVerified(io,dest,file)).rejects.toThrow('校验');
  expect(fs.readdirSync(root).some(f=>f.endsWith('.part'))).toBe(false);
  fs.writeFileSync(file,'new');
  await expect(pushVerified(io,file,dest)).rejects.toThrow('已存在');
  expect(await hashFile(remote(dest))).toEqual(expected);
},90000);
it('rejects unapproved paths and hashes before any upload',async()=>{
  const {io,sent}=host(),file=path.join(root,'x');
  fs.writeFileSync(file,'x');
  await expect(pushVerified(io,file,'/content/../x')).rejects.toThrow('路径');
  await expect(pushVerified(io,file,'/content/x','0'.repeat(64))).rejects.toThrow('校验');
  expect(sent).toEqual([]);
});

it('rejects a same-size source replacement while inventory is pending, before sending pieces',async()=>{
  const {io,sent}=host(),file=path.join(root,'selected.pt');
  fs.writeFileSync(file,'approved');
  const original=io.provider.exec.bind(io.provider);
  io.provider.exec=async(...args)=>{
    const result=await original(...args);
    fs.renameSync(file,file+'.old');
    fs.writeFileSync(file,'replaced');
    return result;
  };
  await expect(pushVerified(io,file,'/content/models/selected.pt')).rejects.toThrow('传输源已变化');
  expect(sent).toEqual([]);
});

it('reuses a verified model across runs, copies independently and falls back on tampering',async()=>{
  const {io,remote,sent}=host(),file=path.join(root,'tiny.safetensors');
  fs.writeFileSync(file,'tiny model');
  const expected=await hashFile(file),base='/content/local-cache';
  let hits=0;
  const stage=async(n:number)=>{
    const dest='/content/runs/'+n+'/model.safetensors';
    const result=await cachedPush(io,file,dest,expected.sha256,base,p=>{if(p.cacheHit)hits++;});
    expect(result).toEqual(expected);expect(await hashFile(remote(dest))).toEqual(expected);
    return remote(dest);
  };
  const a=await stage(1);
  const source=remote(base+'/models/'+cacheKeyForUpload(expected.sha256)+'/weight');
  expect(await hashFile(source)).toEqual(expected);
  fs.writeFileSync(a,'changed');
  const b=await stage(2);expect(hits).toBe(1);expect(sent).toEqual([0]);
  fs.writeFileSync(source,'bad cached');
  expect(await hashFile(b)).toEqual(expected);
  await stage(3);expect(hits).toBe(1);expect(sent).toEqual([0,0]);
  fs.writeFileSync(file,'not approved');
  await expect(stage(4)).rejects.toThrow('变化');
  expect(sent).toEqual([0,0]);
},60000);
