import {afterEach,expect,it,vi} from 'vitest';
import type {ComputeProvider,ComputeSession,PluginContext} from '@stelaxis/plugin-sdk';
import type {Backups} from '../src/backup.js';
import {monitor} from '../src/monitor.js';

afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();vi.useRealTimers();});
const session:ComputeSession={id:'vm',name:'vm',providerId:'gpu',accountId:'a',
  hardware:'L4',endpoint:'unit',startedAt:'then',status:'running'};

function setup(healthy:boolean){
  const fwd=(port:number)=>({sessionName:'vm',remotePort:8188,localPort:port,url:'http://127.0.0.1:'+port});
  const overview=vi.fn(async()=>({connected:true,sessionsFresh:true,sessions:[session],forwards:[fwd(8188)]}));
  const close=vi.fn(async()=>{}),open=vi.fn(async()=>fwd(8189));
  const provider={getOverview:overview,exec:vi.fn(async()=>({ok:false})),closePortForward:close,
    openPortForward:open} as unknown as ComputeProvider;
  const ctx={events:{emit:vi.fn()},runs:{updateRun:vi.fn()}} as unknown as PluginContext;
  const backup={refresh:vi.fn(async()=>{})} as unknown as Backups;
  const signal=new AbortController().signal;
  const m=monitor(ctx,'r',{provider,session,signal},8188,backup,{noBackground:!healthy,
    probeLocal:async()=>healthy,isPortOccupied:async p=>p===8188,onLost:vi.fn()});
  return {m,overview,close,open};
}

it('does not poll the provider for WS reconnects and resets only after a stable stream',async()=>{
  vi.useFakeTimers();
  vi.spyOn(Math,'random').mockReturnValue(0);
  const sockets:Socket[]=[];
  class Socket {
    onclose:(()=>void)|null=null;
    onopen:(()=>void)|null=null;
    readyState=1;
    close(){this.readyState=3;}
    constructor(){
      sockets.push(this);
      setTimeout(()=>{this.onopen?.();if(sockets.length<=5)this.onclose?.();},0);
    }
  }
  vi.stubGlobal('WebSocket',Socket);
  const {m,overview,close}=setup(true);
  try{
    await vi.advanceTimersByTimeAsync(60_000);
    expect(overview).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(6);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(24_000);
    sockets.at(-1)!.onclose?.();
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(1);
  }finally{m.dispose();}
  expect(vi.getTimerCount()).toBe(0);
});

it('closes a failed replacement tunnel and preserves the original port',async()=>{
  const {m,open,close}=setup(false);
  try{
    await m.probeNow();
    expect(open).toHaveBeenCalledTimes(1);
    expect(close.mock.calls).toEqual([[8188],[8189]]);
    expect(m.state.port).toBe(8188);
    expect(m.state.connected).toBe(false);
  }finally{m.dispose();}
});
