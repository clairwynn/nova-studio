import {describe,it,expect,vi,afterEach} from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import type { ComputeSession,PluginContext,RunRecord,PortForwardInfo,ComputeProvider,SessionLockOwner } from '@stelaxis/plugin-sdk';
import {computeSessionKey} from '@stelaxis/plugin-sdk';
import {createFleet} from '../src/fleet.js';
import {ComfyPresetStore} from '../src/comfyPresets.js';
import {level,gb} from '../src/remote.js';
import {balance} from '../src/deployment.js';
import {delays} from '../src/monitor.js';
const clean:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const task of clean.splice(0))await task();});
function rig(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sx-fleet-'));
  const sessions:ComputeSession[]=['first','second'].map((name,i)=>({id:name,name,providerId:'gpu',
    accountId:'owner',status:'running',hardware:i?'L4':'G4',endpoint:'unit-'+i,startedAt:'t'+i}));
  const account={id:'owner',active:true,balanceCu:14,stale:false,label:'demo'};
  const forwards:PortForwardInfo[]=[];
  const records=new Map<string,RunRecord>(),log:string[]=[],locks=new Map<string,SessionLockOwner>();
  const state={available:30*gb,connected:true,healthy:true,sessionsFresh:true,opened:0,closed:[] as number[],released:0,acquired:0};
  const info=()=>({connected:state.connected,sessionsFresh:state.sessionsFresh,accounts:[account],providerId:'gpu',
    activeAccountId:'owner',canMutate:true,sessions,forwards:[...forwards]});
  const provider={
    id:'gpu',getOverview:async()=>info(),
    exec:async(_s:ComputeSession,script:string)=>{
      const call=script.split('\n')[0]!;
      log.push(call);
      let result:unknown;
      if(call==='# stelaxis-comfy inspect')result={available:state.available,vram:1,vramTotal:2,alive:true,outputRoot:'/content/fixture/output',nodes:[],files:[]};
      else if(call==='# stelaxis-comfy backup-scan')result={workflows:[],nodes:[],outputs:[]};
      else throw new Error('unexpected deploy or network');
      return {ok:true,stdout:'STELAXIS_COMFY:'+JSON.stringify(result),stderr:'',exitCode:0};
    },
    acquire:async(req:{reuseSession?:string;expectedAccountId?:string})=>{
      expect(req.expectedAccountId).toBe('owner');
      const selected=sessions.find(s=>s.name===req.reuseSession);
      if(!selected)throw new Error('unexpected new allocation');
      state.acquired++;return {...selected,reused:true};
    },release:async()=>{state.released++;},extend:async()=>({ok:true}),
    openPortForward:async(s:ComputeSession,r:number,p:number)=>{
      const f={sessionName:s.name,localPort:p,remotePort:r,url:'http://127.0.0.1:'+p};
      forwards.push(f);state.opened++;return f;
    },
    closePortForward:async(p:number)=>{
      const i=forwards.findIndex(f=>f.localPort===p);if(i>=0)forwards.splice(i,1);state.closed.push(p);
    },
  } as unknown as ComputeProvider;
  const ctx={
    dataDir:root,appDataRoot:root,pluginId:'stelaxis.workload-comfyui',subscriptions:[],
    settings:{get:(_k:string,d:unknown)=>d,getCore:(_k:string,d:unknown)=>d},events:{emit:vi.fn()},
    registry:{getComputeProvider:()=>provider,getStorageProvider:()=>null},
    runs:{
      acquireSessionLock:(key:string,ownerRunId:string,label:string)=>{
        if(locks.has(key))return null;
        locks.set(key,{ownerRunId,label});return {dispose:()=>locks.delete(key)};
      },
      getSessionLockOwner:(key:string)=>locks.get(key)??null,acquireGlobalGrabLock:()=>({dispose(){}}),
      listRuns:()=>[...records.values()].reverse(),getRun:(id:string)=>records.get(id)??null,
      createRun:(r:RunRecord)=>{records.set(r.id,r);return r;},
      updateRun:(id:string,patch:Partial<RunRecord>)=>{
        const old=records.get(id)!;
        const next={...old,...patch,metrics:{...old.metrics,...patch.metrics}};
        records.set(id,next);
        if(['stopped','failed'].includes(next.status)){
          for(const [key,lock]of locks)if(lock.ownerRunId===id)locks.delete(key);
        }
        return next;
      },
      appendLog:(_id:string,_level:string,msg:string)=>{log.push(msg);},
    },
  } as unknown as PluginContext;
  const fleet=createFleet(ctx,new ComfyPresetStore(root),{noBackground:true,isPortOccupied:async p=>p===8188,
    probeAttempts:1,probeLocal:async()=>state.healthy});
  clean.push(async()=>{
    for(const sub of ctx.subscriptions)await sub.dispose();
    if(path.dirname(fs.realpathSync.native(root))!==fs.realpathSync.native(os.tmpdir())||!path.basename(root).startsWith('sx-fleet-'))
      throw new Error('invalid test directory');
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
  });
  const launch=(name:string)=>fleet.launch({reuseSession:name,localPort:8188,hardware:name==='first'?'G4':'L4'},new AbortController().signal);
  return {state,log,records,sessions,forwards,fleet,locks,account,launch,info};
}
describe('V3 instance ownership with a fake compute port',()=>{
  it('does not access a paused, pending, or unarchived VM, including during a live operation',async()=>{
    const h=rig();
    for(const hold of ['paused','pending','unarchived','busy'] as const){
      h.sessions[1]!.releaseHold=hold;
      await expect(h.launch('second')).rejects.toThrow(/复用会话/);
    }
    expect(h.state.acquired).toBe(0);
    expect(h.log).toHaveLength(0);
    delete h.sessions[1]!.releaseHold;
    const {run}=await h.launch('second');
    await vi.waitFor(()=>expect(h.fleet.get(run.id).monitor).toBeDefined());
    const slot=h.fleet.get(run.id),work=vi.fn(async()=>true);
    h.sessions[1]!.releaseHold='pending';
    await expect(h.fleet.withBusy(slot,work)).rejects.toThrow(/已变化/);
    delete h.sessions[1]!.releaseHold;
    h.state.sessionsFresh=false;
    await expect(h.fleet.withBusy(slot,work)).rejects.toThrow(/已变化/);
    expect(work).not.toHaveBeenCalled();
    expect(h.state.released).toBe(0);
    expect(slot.busy).toBe(false);
  });

  it('isolates two live services, reopens exactly one broken tunnel and never releases reused sessions',async()=>{
    const h=rig();
    const a=await h.launch('first');
    await vi.waitFor(()=>expect(h.records.get(a.run.id)?.status,h.log.join(';')).toBe('running'));
    const b=await h.launch('second');
    await vi.waitFor(()=>expect(h.records.get(b.run.id)?.status,h.log.join(';')).toBe('running'));
    expect(h.forwards.map(f=>f.localPort)).toEqual([8189,8190]);
    expect(h.locks.size).toBe(2);expect(h.fleet.list().filter(r=>r.active)).toHaveLength(2);
    await expect(h.launch('first')).rejects.toThrow('会话正在使用');
    for(const id of [a.run.id,b.run.id])await expect(h.fleet.stop(id,'discard')).rejects.toThrow(/保持连接/);
    h.forwards.shift();
    await h.fleet.get(a.run.id).monitor!.probeNow();
    expect(h.state.opened).toBe(3);
    expect(h.state.closed).toEqual([]);
    expect(h.forwards.find(f=>f.sessionName==='second')?.localPort).toBe(8190);
    expect(h.state.acquired).toBe(2);
    expect(h.state.released).toBe(0);
    expect(h.log.some(line=>line.includes('install')||line.includes('kill'))).toBe(false);
    await h.fleet.stop(b.run.id,'disconnect');
    expect(h.state.closed).toEqual([8190]);expect(h.locks.size).toBe(1);
    expect(h.fleet.list().filter(i=>i.active)).toHaveLength(1);
  });
  it('does not infer loss from stale data or attach to another session with the same name',async()=>{
    const h=rig(),a=await h.launch('first');
    await vi.waitFor(()=>expect(h.fleet.get(a.run.id).monitor).toBeDefined());
    const m=h.fleet.get(a.run.id).monitor!;
    h.sessions[0]!.endpoint='replacement';
    h.state.sessionsFresh=false;
    await m.probeNow();
    expect(m.state.lost).toBe(false);expect(m.state.connected).toBe(false);
    h.state.sessionsFresh=true;
    await m.probeNow();
    expect(m.state.lost).toBe(true);
    expect(h.records.get(a.run.id)?.status).toBe('failed');
    expect(h.state.opened).toBe(1);
    expect(h.state.released).toBe(0);
    expect(delays).toEqual([1000,2000,5000,10000]);
  });
  it('blocks account drift, zero or missing balances, training-owned sessions and disk shortages before allocation',async()=>{
    const h=rig();
    expect(()=>balance({...h.info(),accounts:[{...h.account,balanceCu:null}]})).toThrow('未知');
    h.account.stale=true;
    await expect(h.launch('first')).rejects.toThrow('过期');
    h.account.stale=false;h.account.balanceCu=0;
    await expect(h.launch('first')).rejects.toThrow('为零');
    h.account.balanceCu=1;
    h.locks.set(computeSessionKey(h.sessions[0]!),{ownerRunId:'busy',label:'training'});
    await expect(h.launch('first')).rejects.toThrow('training');
    h.state.available=2*gb;
    await expect(h.launch('second')).rejects.toThrow('空间不足');
    expect(h.state.acquired+h.state.released+h.state.opened).toBe(0);
    expect(level(h.state.available)).toBe('critical');
  });
});
