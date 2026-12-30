import React, { useEffect, useRef, useState } from 'react';
import type { DictionaryEntry, PluginClientHost } from '@stelaxis/plugin-sdk';
import { Button, Input, Select, ProgressBar, ErrorState } from '@stelaxis/ui';
import type { Collection } from './job.js';

const stages={running:'正在采集',completed:'采集结束',failed:'采集未完成',cancelled:'已取消'};
function Page({host,pluginId,subPath}:{host:PluginClientHost;pluginId:string;subPath?:string}){
  const api='/api/plugins/'+pluginId;
  const [albums,setAlbums]=useState<{id:string;name:string}[]>([]);
  const [target,setTarget]=useState(subPath??'');
  const [tags,setTags]=useState(''),[suggest,setSuggest]=useState<DictionaryEntry[]>([]);
  const [sort,setSort]=useState('score'),[preset,setPreset]=useState('character');
  const [min,setMin]=useState(768),[max,setMax]=useState(20),[rating,setRating]=useState(['g']);
  const [job,setJob]=useState<Collection|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [importing,setImporting]=useState(false);
  const active=job?.stage==='running',current=useRef('');
  const failure=(e:unknown)=>setError(e instanceof Error?e.message:'操作未完成');
  const refresh=async()=>{
    const requested=current.current;
    const result=await host.fetchJson<{job:Collection|null}>(api+'/jobs');
    if(current.current!==requested)return;
    current.current=result.job?.jobId??'';
    setJob(result.job);
  };
  async function load(){
    setError('');
    try{
      const {albums}=await host.fetchJson<{albums:{id:string;name:string}[]}>(api+'/albums');
      setAlbums(albums);
      setTarget(prev=>albums.some(a=>a.id===prev)?prev:albums[0]?.id??'');
      await refresh();
    }catch(e){failure(e);}
  }
  useEffect(()=>{
    void load();
    return host.subscribe(e=>{
      if(e.type!=='dataset.collector.progress'||current.current!==e.jobId)return;
      if(e.stage==='running')setJob(prev=>prev?.jobId===e.jobId?{...prev,done:e.done,total:e.total}:prev);
      else void refresh().catch(failure);
    });
  },[host,api]);
  useEffect(()=>{
    const q=tags.split(/[,，]/).at(-1)?.trim();
    setSuggest([]);
    if(!q)return;
    const ac=new AbortController();
    const t=setTimeout(()=>void host.fetchJson<{entries:DictionaryEntry[]}>(api+'/dictionary?limit=6&q='+encodeURIComponent(q),
      {signal:ac.signal}).then(r=>{if(!ac.signal.aborted)setSuggest(r.entries);}).catch(()=>{}),130);
    return ()=>{clearTimeout(t);ac.abort();};
  },[tags,host,api]);
  const words=tags.split(/[,，]/).map(s=>s.trim()).filter(Boolean);
  const submit=async(cancel:boolean)=>{
    setBusy(true);setError('');
    try{
      const route=cancel?'/jobs/'+job?.jobId+'/cancel':'/jobs';
      const value={tags:words,preset,sort,rating,minResolution:min,maxCount:max,targetDatasetDir:target};
      if(cancel){
        await host.fetchJson(api+route,{method:'POST',body:'{}'});
        await refresh();
      }else{
        const {jobId}=await host.fetchJson<{jobId:string}>(api+route,{method:'POST',body:JSON.stringify(value)});
        current.current=jobId;
        setJob(previous=>previous?.jobId===jobId?previous:
          {jobId,album:target,done:0,total:max,duplicates:0,errors:[],stage:'running'});
        const result=await host.fetchJson<Collection>(api+'/jobs/'+encodeURIComponent(jobId));
        if(current.current===jobId)setJob(previous=>previous?.jobId===jobId&&
          (previous.stage!=='running'||previous.done>result.done)?previous:result);
      }
    }catch(e){failure(e);}finally{setBusy(false);}
  };
  const importDictionary=async(file:File)=>{
    setImporting(true);setError('');
    try{
      if(file.size>4*1024**2)throw new Error('词库文件最大 4 MiB');
      const text=await file.text();
      const data=file.name.toLowerCase().endsWith('.csv')?{format:'csv',text}:{format:'json',entries:JSON.parse(text)};
      const result=await host.fetchJson<{imported:number}>(api+'/dictionary/import',{method:'POST',body:JSON.stringify(data)});
      setSuggest([]);
      host.toast('success','已导入 '+result.imported+' 个标签');
    }catch(e){failure(e);}finally{setImporting(false);}
  };
  return <div className="space-y-4 text-sm">
    <label className="block space-y-1">存到相册<Select value={target} disabled={active} onChange={e=>setTarget(e.target.value)}>
      {albums.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</Select></label>
    {!albums.length&&<p>先在数据集首页新建或导入一个相册。</p>}
    <label className="block space-y-1">Danbooru 标签<Input value={tags} onChange={e=>setTags(e.target.value)}
      placeholder="用逗号分隔，例如 星空，湖泊" /></label>
    {!!suggest.length&&<div className="flex flex-wrap gap-1">
      {suggest.map(t=><Button key={t.tag} size="sm" onClick={()=>setTags([...words.slice(0,-1),t.tag,''].join(', '))}>
        {t.zh} · {t.tag}</Button>)}</div>}
    <p className="text-xs" role="status">匿名查询 {words.length} / 2 个标签。
      {words.length>2?' 超出匿名 2 个标签上限。':sort!=='new'&&(words.length===2?' 双标签使用逐页本地排序。':' 站点排序占用 1 个标签名额。')}</p>
    <details className="text-xs"><summary>导入本地词库</summary>
      <label className="block mt-2">CSV 或 JSON<Input type="file" accept=".csv,.json" disabled={importing||active}
        onChange={e=>{const file=e.currentTarget.files?.[0];e.currentTarget.value='';if(file)void importDictionary(file);}}/></label>
      <p>CSV 列顺序为 tag、zh、aliases。JSON 使用相同字段，aliases 为数组。</p>
    </details>
    <div className="grid grid-cols-2 gap-3">
      <label>筛选<Select value={preset} onChange={e=>setPreset(e.target.value)}>
        <option value="character">人物 · 单人</option><option value="style">画风</option>
        <option value="denoise">通用去噪</option><option value="none">无预设</option></Select></label>
      <label>排序<Select value={sort} onChange={e=>setSort(e.target.value)}>
        <option value="score">分数</option><option value="favcount">收藏数</option><option value="new">最新</option></Select></label>
      <label>最短边（像素）<Input type="number" min="0" max="32768" value={min} onChange={e=>setMin(prev=>Number.isFinite(e.target.valueAsNumber)?e.target.valueAsNumber:prev)}/></label>
      <label>最多采集（张）<Input type="number" min="1" max="500" value={max} onChange={e=>setMax(prev=>Number.isFinite(e.target.valueAsNumber)?e.target.valueAsNumber:prev)}/></label>
    </div>
    <fieldset className="flex flex-wrap gap-3 text-xs"><legend className="mb-2">内容分级</legend>
      {Object.entries({g:'普通',s:'敏感',q:'存疑',e:'成人'}).map(([k,title])=>
        <label key={k}><input type="checkbox" checked={rating.includes(k)}
          onChange={e=>setRating(e.target.checked?[...rating,k]:rating.filter(r=>r!==k))}/> {title}</label>)}
    </fieldset>
    {!rating.length&&<p role="status" className="text-xs">采集前至少选择一个内容分级。</p>}
    {job&&<div className="space-y-2 text-xs" aria-live="polite">
      <p>{stages[job.stage]} · {job.album} · 已存 {job.done} / {job.total} · 跳过重复 {job.duplicates}</p>
      <ProgressBar value={job.done} max={job.total}/>
      {job.errors.map((s,i)=><p key={i}>{s}</p>)}
    </div>}
    {error&&<ErrorState description={error} onRetry={()=>void load()}/>}
    <p className="text-xs leading-relaxed" style={{color:'var(--stelaxis-text-secondary)'}}>
      将向 Danbooru 发送查询，按站点限速保存原图及同名标注。请遵守站点条款，仅使用已获授权的作品，版权责任由使用者承担。
    </p>
    {active?<Button disabled={busy} onClick={()=>void submit(true)}>停止采集</Button>:
      <Button variant="primary" disabled={busy||!target||!words.length||words.length>2||!rating.length||max<1||max>500||min<0}
        onClick={()=>void submit(false)}>开始采集</Button>}
  </div>;
}
export default {Page};
