import { describe, expect, it, vi } from 'vitest';
import { computeSessionKey, type ComputeSession, type PluginContext, type RunRecord } from '@stelaxis/plugin-sdk';
import { createComfyRunner } from '../src/comfyRunner.js';

function fixture(status:RunRecord['status']='failed',heldBy?:string){
  const session:ComputeSession={id:'test',name:'service',accountId:'test-account',providerId:'fake',
    hardware:'L4',status:'running',endpoint:'endpoint',startedAt:'test-start'};
  const run:RunRecord={id:'legacy',pluginId:'comfy',kind:'comfyui',title:'test',providerId:'fake',session,
    status,metrics:{localPort:8188},config:{},autoStop:false,logOffset:0,startedAt:1,updatedAt:2,finishedAt:3};
  const owner=(id:string)=>({ownerRunId:id,label:'test'});
  let current=heldBy?owner(heldBy):undefined;
  const dispose=vi.fn();
  const acquire=vi.fn((key:string,id:string)=>{
    if(current||key!==computeSessionKey(session))return null;
    const token=current=owner(id);
    return {dispose(){dispose();if(current===token)current=undefined;}};
  });
  const provider={
    exec:vi.fn(async()=>({ok:false,stderr:'offline'})),release:vi.fn(),closePortForward:vi.fn(async()=>undefined),
    openPortForward:vi.fn(async()=>({url:'http://127.0.0.1:8188'})),
  };
  const ctx={pluginId:run.pluginId,registry:{getComputeProvider:()=>provider},events:{emit:vi.fn()},
    runs:{getRun:()=>structuredClone(run),listRuns:()=>[structuredClone(run)],appendLog:vi.fn(),
      getSessionLockOwner:()=>current,acquireSessionLock:acquire,
      // Deliberately no terminal-to-terminal cleanup, as in the host.
      updateRun:(_id:string,patch:Partial<RunRecord>)=>Object.assign(run,patch)}} as unknown as PluginContext;
  const runner=createComfyRunner(ctx,{} as Parameters<typeof createComfyRunner>[1],
    {noBackground:true,probeAttempts:1,probeLocal:async()=>true});
  return {run,runner,provider,dispose,acquire,owner:()=>current?.ownerRunId};
}

describe('compatibility ComfyUI restart ownership',()=>{
  for(const status of ['failed','stopped'] as const)it('returns a temporary lock when restarting a '+status+' record fails',async()=>{
    const h=fixture(status);
    expect((await h.runner.restartService(h.run.id)).status).toBe(502);
    expect(h.owner()).toBeUndefined();
    expect(h.dispose).toHaveBeenCalledOnce();
    expect(h.provider.release).not.toHaveBeenCalled();
    expect(h.run.session?.endpoint).toBe('endpoint');
    h.runner.dispose();
  });
  it('disposes only the lock acquired by a superseded restart',async()=>{
    const h=fixture();
    let settle!:()=>void;
    const wait=new Promise<void>(resolve=>{settle=resolve;});
    h.provider.exec.mockImplementation(async()=>{await wait;return {ok:true,stderr:''};});
    const result=h.runner.restartService(h.run.id);
    await vi.waitFor(()=>expect(h.provider.exec).toHaveBeenCalledOnce());
    expect(h.owner()).toBe(h.run.id);
    h.runner.dispose();
    settle();
    expect((await result).status).toBe(409);
    expect(h.dispose).toHaveBeenCalledOnce();
    expect(h.owner()).toBeUndefined();
    expect(h.provider.release).not.toHaveBeenCalled();
  });
  it('retains a newly acquired binding when the terminal record becomes live again',async()=>{
    const h=fixture('stopped');
    h.provider.exec.mockResolvedValue({ok:true,stderr:''});
    expect((await h.runner.restartService(h.run.id)).status).toBe(200);
    expect(h.run.status).toBe('running');
    expect(h.owner()).toBe(h.run.id);
    expect(h.dispose).not.toHaveBeenCalled();
    h.runner.dispose();
  });
  it('does not dispose a previous active binding or steal a different owner',async()=>{
    const h=fixture('running','legacy');
    expect((await h.runner.restartService(h.run.id)).status).toBe(502);
    expect(h.acquire).not.toHaveBeenCalled();
    expect(h.dispose).not.toHaveBeenCalled();
    h.runner.dispose();
    const conflict=fixture('failed','elsewhere');
    expect((await conflict.runner.restartService(conflict.run.id)).status).toBe(409);
    expect(conflict.provider.exec).not.toHaveBeenCalled();
    expect(conflict.owner()).toBe('elsewhere');
    conflict.runner.dispose();
  });
});
