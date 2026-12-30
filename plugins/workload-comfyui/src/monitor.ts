import {type PluginContext} from '@stelaxis/plugin-sdk';
import {readRemote,level,type Channel} from './remote.js';
import type {Backups} from './backup.js';
import {defaultProbeComfyLocal} from './comfyScripts.js';
import {isLocalPortOccupied,suggestAvailablePort,type PortOccupiedChecker} from './portProbe.js';

import {sameSession,checkedForward} from './sessionIdentity.js';
export {sameSession,protectedSession,checkedForward} from './sessionIdentity.js';

export const delays=[1000,2000,5000,10000];
const wsDelays=[1000,2000,5000,15000,30000];
type State={connected:boolean;attempts:number;vram:number|null;vramTotal:number|null;available:number|null;
  spend:number|null;lastError?:string;lost:boolean;port:number};
type Options={probeLocal?:(port:number)=>Promise<boolean>;isPortOccupied?:PortOccupiedChecker;
  noBackground?:boolean;onLost:()=>void;};
export function monitor(ctx:PluginContext,runId:string,io:Channel,port:number,backup:Backups,opts:Options){
  const state:State={connected:true,port,attempts:0,vram:null,vramTotal:null,available:null,spend:null,lost:false};
  const {provider,session,signal}=io;
  const probe=opts.probeLocal??defaultProbeComfyLocal,occupied=opts.isPortOccupied??isLocalPortOccupied;
  let timer:ReturnType<typeof setTimeout>|undefined,socket:WebSocket|undefined;
  let wsRetry:ReturnType<typeof setTimeout>|undefined,wsTimeout:ReturnType<typeof setTimeout>|undefined;
  let wsAttempts=0;
  let disposed=false,current:Promise<void>|undefined,activeScan:Promise<void>|undefined;
  const live=()=>!disposed&&!signal.aborted&&!state.lost;
  const notify=()=>{if(!disposed)ctx.events.emit({type:'comfyui.instance.changed',runId});};
  function scan(){
    if(!activeScan&&live()){
      activeScan=backup.refresh().then(()=>{if(live())state.lastError=undefined;})
        .catch(()=>{if(live()){state.lastError='回传中断，下次检查将继续';notify();}})
        .finally(()=>{activeScan=undefined;});
    }
  }
  // The local event stream can be unavailable while HTTP is healthy. Reconnect it alone.
  function retryEvents(){
    if(!live()||wsRetry||opts.noBackground||!state.connected)return;
    const delay=wsDelays[Math.min(wsAttempts++,wsDelays.length-1)]!;
    wsRetry=setTimeout(()=>{wsRetry=undefined;openEvents();},Math.round(delay*(1+Math.random()*.2)));
    wsRetry.unref();
  }
  function openEvents(){
    if(opts.noBackground||socket||wsRetry||!live()||!state.connected)return;
    let channel:WebSocket;
    try{channel=new WebSocket('ws://127.0.0.1:'+state.port+'/ws');}
    catch{retryEvents();return;}
    socket=channel;
    let opened:number|undefined;
    const dropped=()=>{
      if(socket!==channel)return;
      if(opened!==undefined&&Date.now()-opened>=30000)wsAttempts=0;
      closeEvents();
      retryEvents();
    };
    wsTimeout=setTimeout(dropped,15000);
    wsTimeout.unref();
    channel.onopen=()=>{if(channel===socket){opened=Date.now();clearTimeout(wsTimeout);}};
    channel.onmessage=event=>{
      if(!live()||typeof event.data!=='string')return;
      try{
        const msg:unknown=JSON.parse(event.data);
        if(msg&&typeof msg==='object'&&'type'in msg&&
          (msg.type==='execution_success'||msg.type==='executed'||msg.type==='executing'&&'data'in msg&&
            msg.data&&typeof msg.data==='object'&&'node'in msg.data&&msg.data.node===null)){
          if('data'in msg&&msg.data&&typeof msg.data==='object'&&'output'in msg.data){
            const rows=Object.values(msg.data.output as Record<string,unknown>);
            const names=rows.flatMap(r=>Array.isArray(r)?r:[]).filter((f:unknown):f is {filename:string;subfolder?:string}=>
              !!f&&typeof f==='object'&&'filename'in f&&typeof f.filename==='string'&&'type'in f&&f.type==='output')
              .map(f=>(f.subfolder?f.subfolder+'/':'')+f.filename);
            void backup.refresh(names).catch(()=>{state.lastError='成品回传待重试';notify();});
          }else scan();
        }
      }catch{ /* Non-product messages cannot trigger file writes. */ }
    };
    channel.onerror=dropped;
    channel.onclose=dropped;
  }
  function closeEvents(){
    clearTimeout(wsRetry);wsRetry=undefined;
    clearTimeout(wsTimeout);wsTimeout=undefined;
    const s=socket;socket=undefined;
    if(s){s.onopen=null;s.onclose=null;s.onmessage=null;s.onerror=null;if(s.readyState<2)s.close();}
  }
  async function check(){
    if(!live())return;
    try{
      const overview=await provider.getOverview({bypassCache:true});
      if(!live())return;
      const found=overview.sessions.find(s=>s.status==='running'&&sameSession(session,s));
      if(!found){
        if(!overview.sessionsFresh||!overview.connected)throw new Error('会话状态待核实');
        state.lost=true;state.connected=false;
        ctx.runs.updateRun(runId,{status:'failed',metrics:{message:'原会话已结束，可同配重新启动'},finishedAt:Date.now()});
        closeEvents();notify();opts.onLost();return;
      }
      state.spend=typeof found.estimatedSpendCu==='number'&&Number.isFinite(found.estimatedSpendCu)?found.estimatedSpendCu:null;
      const forward=overview.forwards.find(f=>f.localPort===state.port&&f.remotePort===8188&&f.sessionName===session.name&&
        (!f.accountId||session.accountId===f.accountId));
      if(!forward||!await probe(state.port)){
        if(!live())return;
        state.connected=false;closeEvents();notify();
        if(forward)await provider.closePortForward(state.port);
        if(!live())return;
        const next=await suggestAvailablePort(state.port,occupied,{excludePorts:new Set(overview.forwards
          .filter(f=>f!==forward).map(f=>f.localPort))});
        if(!next||!live())throw new Error('没有可用端口');
        const reopened=await provider.openPortForward(found,8188,next,'/system_stats');
        let adopted=false;
        try{
          const url=checkedForward(reopened,found,next);
          if(!live())return;
          if(!await probe(next))throw new Error('等待隧道响应');
          if(!live())return;
          ctx.runs.updateRun(runId,{metrics:{localPort:next,forwardUrl:url,message:'本机隧道已恢复'}});
          state.port=next;
          adopted=true;
        }finally{
          if(!adopted)await provider.closePortForward(next).catch(()=>{});
        }
      }else checkedForward(forward,found,state.port);
      if(!live())return;
      state.connected=true;state.attempts=0;state.lastError=undefined;openEvents();
      try{
        const info=await readRemote(io);
        if(!live())return;
        state.available=info.available;state.vram=info.vram;state.vramTotal=info.vramTotal??null;
        ctx.events.emit({type:'comfyui.disk',runId,available:info.available,level:level(info.available)});
      }catch{state.available=null;state.vram=null;state.vramTotal=null;state.lastError='云端磁盘状态待核实';}
      if(!opts.noBackground)scan();
    }catch{
      if(!live())return;
      state.connected=false;state.attempts++;state.lastError='正在恢复连接，云端进程保持不变';
    }finally{
      if(live()){
        notify();
        arm(state.connected?30000:delays[Math.min(Math.max(0,state.attempts-1),delays.length-1)]!);
      }
    }
  }
  function probeNow(){
    if(!current)current=check().finally(()=>{current=undefined;});
    return current;
  }
  function arm(ms:number){
    if(opts.noBackground||!live())return;
    clearTimeout(timer);
    timer=setTimeout(()=>void probeNow(),ms);timer.unref();
  }
  function dispose(){disposed=true;clearTimeout(timer);closeEvents();signal.removeEventListener('abort',dispose);}
  signal.addEventListener('abort',dispose,{once:true});
  if(!opts.noBackground){openEvents();arm(1000);}
  return {state,probeNow,dispose};
}
export type Monitor=ReturnType<typeof monitor>;
