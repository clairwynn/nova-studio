import React,{useState} from 'react';
import type {PluginClientHost} from '@stelaxis/plugin-sdk';
import {Button,Modal,SegmentedControl,Switch} from '@stelaxis/ui';
import type {CacheStatusResponse} from './types.js';

export function CacheControls({host,pluginId,cache,refresh,forceRefresh,onForceRefresh}:{host:PluginClientHost;pluginId:string;cache:CacheStatusResponse;
  refresh:()=>Promise<void>;forceRefresh?:boolean;onForceRefresh?:(value:boolean)=>void}){
  const [busy,setBusy]=useState(false),[dialog,setDialog]=useState(false);
  const keys=cache.entries.filter(e=>!e.valid).map(e=>e.key);
  const change=async(route:string,body:unknown,method='PATCH')=>{
    if(busy)return;
    setBusy(true);
    try{
      const r=await host.fetchJson<{removed?:string[];retained?:string[]}>('/api/plugins/'+pluginId+'/cache/'+route,
        {method,body:JSON.stringify(body)});
      if(r.removed)host.toast('success','已清理 '+r.removed.length+' 项','仍需保留 '+(r.retained?.length??0)+' 项');
      setDialog(false);await refresh();
    }catch(e){host.toast('error','无法更新缓存',e instanceof Error?e.message:'操作失败');}finally{setBusy(false);}
  };
  const pick=async()=>{
    const directory=await host.pickDirectory('选择独立的本机模型缓存目录');
    if(directory)await change('mode',{mode:'local',directory});
  };
  return <div className="flex flex-wrap gap-2 items-center">
    <SegmentedControl value={cache.mode??'ephemeral'} onChange={mode=>void change('mode',{mode})}
      options={[{value:'ephemeral',label:'仅临时盘'},{value:'local',label:'本机目录缓存'},{value:'remote_drive',label:'云盘缓存'}]}/>
    {onForceRefresh?<Switch checked={Boolean(forceRefresh)} onChange={onForceRefresh} label="下载时跳过已有缓存"/>:null}
    {cache.mode==='local' &&<Button disabled={busy} size="sm" onClick={()=>void pick()}>选择目录</Button>}
    {!!keys.length&&<Button disabled={busy} size="sm" onClick={()=>setDialog(true)}>清理损坏条目</Button>}
    <Modal dangerous open={dialog} onClose={()=>setDialog(false)} closeDisabled={busy} title="清理损坏的缓存？">
      <p className="mb-4 text-sm">将复核 {keys.length} 项缓存。正在使用、已修复或归属不明的文件会保留。</p>
      <div className="flex gap-2 justify-end">
        <Button data-stelaxis-cancel disabled={busy} onClick={()=>setDialog(false)}>取消</Button>
        <Button variant="danger" disabled={busy} onClick={()=>void change('purge-corrupt',{keys},'POST')}>确认清理</Button>
      </div>
    </Modal>
  </div>;
}
