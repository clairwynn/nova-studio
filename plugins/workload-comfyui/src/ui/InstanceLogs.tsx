import React,{useEffect,useState} from 'react';
import {errorText,type FleetApi} from './useInstances.js';

interface Entry{seq:number;level:string;message:string;}
export function InstanceLogs({id,api}:{id:string;api:FleetApi}){
  const [lines,setLines]=useState<Entry[]>([]);
  const [error,fail]=useState('');
  useEffect(()=>{
    const control=new AbortController();
    const buffer=new Map<number,Entry>();
    const merge=(rows:Entry[])=>{
      for(const row of rows)buffer.set(row.seq,row);
      const list=[...buffer.values()].sort((a,b)=>a.seq-b.seq);
      for(const old of list.slice(0,-400))buffer.delete(old.seq);
      setLines(list.slice(-400));
    };
    const stop=api.host.subscribe(ev=>{
      if(ev.type==='run.log'&&ev.runId===id)merge([ev.entry]);
    });
    void api.get<{lines:Entry[]}>('/instances/'+id+'/logs',control.signal)
      .then(data=>{if(!control.signal.aborted)merge(data.lines);})
      .catch(e=>{if(!control.signal.aborted)fail(errorText(e));});
    return ()=>{stop();control.abort();};
  },[api,id]);
  return <div role="log" className="max-h-72 overflow-y-auto font-mono break-all text-xs space-y-1">
    {error&&<p role="alert">{error}</p>}
    {!lines.length&&!error&&<p>等待日志…</p>}
    {lines.map(e=><p key={e.seq} className="whitespace-pre-wrap" style={e.level==='error'?{color:'var(--stelaxis-red)'}:undefined}>
      <span className="opacity-50 mr-2">{String(e.seq).padStart(3,'0')}</span>{e.message}</p>)}
  </div>;
}
