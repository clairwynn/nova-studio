import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import { failure, studioId, type Host } from './state.js';

export const statuses:Record<string,string>={
  preflight:'正在预检',downloading:'下载中',grabbing:'申请算力',mounting:'挂载中',awaiting_auth:'等待授权',
  uploading:'传输中',installing:'准备环境',running:'运行中',paused:'已暂停',finishing:'交付中',
  cancelling:'停止中',completed:'已完成',failed:'失败',stopped:'已停止',
};
export const activeRun=(run:RunRecord)=>!run.legacyReadOnly&&!['completed','failed','stopped'].includes(run.status);
export const runPath=(run:RunRecord)=>'/api/core/'+(run.legacyReadOnly?'legacy/':'')+'runs/'+encodeURIComponent(run.id);
export function useRecords(host:Host){
  const [history,list]=useState<RunRecord[]>([]);
  const [selected,choose]=useState('');
  const [error,report]=useState('');
  const [loaded,ready]=useState(false);
  const [revision,refresh]=useState(0);
  const [recent,add]=useState<RunEventRecord[]>([]);
  const watching=useRef(selected);watching.current=selected;
  const update=useCallback((run:RunRecord)=>list(prev=>{
    const existing=prev.find(r=>r.id===run.id);
    if(existing&&existing.updatedAt>run.updatedAt)return prev;
    return [run,...prev.filter(r=>r.id!==run.id)].sort((a,b)=>b.startedAt-a.startedAt);
  }),[]);
  useEffect(()=>{
    const task=new AbortController();
    const stop=host.subscribe(event=>{
      if(event.type==='run.updated'&&event.run.pluginId===studioId&&event.run.kind==='train')update(event.run);
      if(event.type==='run.log'&&event.runId===watching.current){
        const entry=event.entry;
        add(prev=>prev.some(e=>e.seq===entry.seq&&e.runId===entry.runId)?prev:[...prev.slice(-999),entry]);
      }
    });
    const get=(path:string)=>host.fetchJson<{runs:RunRecord[]}>(path,{signal:task.signal});
    void Promise.allSettled([get('/api/core/runs?kind=train&pluginId='+studioId+'&limit=200'),
      get('/api/core/legacy/runs?kind=train&limit=200')]).then(groups=>{
      if(task.signal.aborted)return;
      const runs=groups.flatMap(r=>r.status==='fulfilled'?r.value.runs:[]);
      const failed=groups.find(r=>r.status==='rejected');
      report(failed?.status==='rejected'?failure(failed.reason):'');
      list(prev=>{
        const byId=new Map(prev.map(r=>[r.id,r]));
        for(const row of runs)if((byId.get(row.id)?.updatedAt??-1)<=row.updatedAt)byId.set(row.id,row);
        return [...byId.values()].sort((a,b)=>b.startedAt-a.startedAt);
      });
      ready(true);
    });
    return ()=>{task.abort();stop();};
  },[host,revision,update]);
  const run=history.find(item=>item.id===selected);
  const live=history.find(activeRun);
  const select=useCallback((id:string)=>{watching.current=id;choose(id);},[]);
  const legacy=run?.legacyReadOnly;
  useEffect(()=>{
    if(!selected)return;
    const handle=new AbortController();
    const path='/api/core/'+(legacy?'legacy/':'')+'runs/'+encodeURIComponent(selected);
    void host.fetchJson<{run:RunRecord;logs:RunEventRecord[]}>(path,{signal:handle.signal}).then(data=>{
      if(handle.signal.aborted)return;
      if(data.run.kind!=='train'||(!data.run.legacyReadOnly&&data.run.pluginId!==studioId))throw new Error('该记录不属于训练任务');
      report('');
      update(data.run);
      add(prev=>[...new Map([...data.logs,...prev.filter(r=>r.runId===selected)].map(line=>[line.seq,line])).values()]
        .sort((a,b)=>a.seq-b.seq).slice(-1000));
    }).catch(e=>{if(!handle.signal.aborted)report(failure(e));});
    return ()=>handle.abort();
  },[host,selected,legacy,update]);
  return {run,selected,select,history,live,logs:recent.filter(line=>line.runId===selected),
    error,loaded,reload:()=>refresh(n=>n+1),update};
}
export type Records=ReturnType<typeof useRecords>;
