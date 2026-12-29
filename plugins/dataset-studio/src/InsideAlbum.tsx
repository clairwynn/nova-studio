import React,{ useCallback,useEffect,useMemo,useRef,useState } from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Button,ErrorState,Modal,Select,Skeleton } from '@stelaxis/ui';
import { ChevronLeft,RefreshCw } from 'lucide-react';
import { VirtualTiles } from './VirtualTiles.js';
import { CaptionEditor } from './CaptionEditor.js';
import { CleanPane } from './CleanPane.js';
import { BatchPane } from './BatchPane.js';
import { type AlbumPort,type MediaRow,type Details,type Duplicate,type Tools,errorText } from './albumTypes.js';

type Props={host:PluginClientHost;api:string;id:string;tools:Tools;back:()=>void;train:()=>void;starting:boolean};
const criteria=['全部','缺标注','小图','透明底','重复','未配对','读错只读'];
function filtered(rows:MediaRow[],filter:string,groups:Duplicate[]|null){
  const duplicates=new Set(groups?.flatMap(g=>g.files));
  return rows.filter(i=>{
    switch(filter){
      case '缺标注':return ['missing','empty'].includes(i.captionStatus);
      case '小图':return i.lowRes;
      case '透明底':return i.transparent;
      case '重复':return duplicates.has(i.filename)||!!i.peer&&duplicates.has(i.peer);
      case '未配对':return i.unpaired;
      case '读错只读':return !i.captionEditable;
      default:return true;
    }
  });
}

export function InsideAlbum({id,api,host,back,tools,train,starting}:Props){
  const base=api+'/datasets/'+encodeURIComponent(id);
  const [rows,setRows]=useState<MediaRow[]>([]),[details,setDetails]=useState<Details>();
  const [error,setError]=useState(''),[tab,setTab]=useState('素材'),[filter,setFilter]=useState('全部');
  const [chosen,setChosen]=useState(new Set<string>()),[current,setCurrent]=useState<MediaRow>();
  const [groups,setGroups]=useState<Duplicate[]|null>(null),[compareError,setCompareError]=useState('');
  const [loadingMore,setLoadingMore]=useState(false);
  const [prompt,setPrompt]=useState(false),[busy,setBusy]=useState(false),tick=useRef(0);
  const refresh=useCallback(async()=>{
    const v=++tick.current;
    setError('');
    try{
      const [info,first]=await Promise.all([
        host.fetchJson<Details>(base),
        host.fetchJson<{items:MediaRow[];total:number}>(base+'/items?limit=100'),
      ]);
      if(v!==tick.current)return;
      if(first.total!==info.summary.total)throw new Error('素材发生变化，请刷新相册');
      const all=[...first.items];
      setRows([...all]);setDetails(info);setGroups(null);setCompareError('');
      setLoadingMore(all.length<first.total);
      while(all.length<first.total&&v===tick.current){
        const page=await host.fetchJson<{items:MediaRow[];total:number}>(base+'/items?limit=500&offset='+all.length);
        if(v!==tick.current)return;
        if(!page.items.length||page.total!==first.total)throw new Error('素材发生变化，请刷新相册');
        all.push(...page.items);
        setRows([...all]);
      }
      if(v!==tick.current)return;
      const keys=new Set(all.map(i=>i.filename));
      setDetails(info);setRows(all);setGroups(null);setCompareError('');
      setChosen(prev=>new Set([...prev].filter(file=>keys.has(file))));
    }catch(e){if(v===tick.current)setError(errorText(e));}
    finally{if(v===tick.current)setLoadingMore(false);}
  },[base,host]);
  useEffect(()=>{
    void refresh();
    const remove=host.subscribe(e=>{
      if(e.type==='dataset.tagger.progress'&&e.datasetId===id&&e.stage!=='running'||
         e.type==='dataset.collector.progress'&&e.stage!=='running')void refresh();
    });
    return ()=>{tick.current++;remove();};
  },[refresh,id,host]);
  useEffect(()=>{if(tab==='打标'&&!tools.tagger)setTab('素材');},[tab,tools.tagger]);

  const compare=tab==='清理'||tab==='素材'&&filter==='重复';
  useEffect(()=>{
    if(!details||!compare||groups||compareError)return;
    const ctrl=new AbortController();
    void host.fetchJson<{groups:Duplicate[]}>(base+'/dedupe',{
      method:'POST',body:JSON.stringify({includeNear:true}),signal:ctrl.signal,
    }).then(r=>{if(!ctrl.signal.aborted)setGroups(r.groups);})
      .catch(e=>{if(!ctrl.signal.aborted)setCompareError(errorText(e));});
    return ()=>ctrl.abort();
  },[host,base,details,compare,groups,compareError]);
  const port:AlbumPort={
    host,api:base,datasetId:id,tools,references:details?.references??[],
    thumb:(name,version)=>host.apiBase+base+'/thumb?size=256&key='+encodeURIComponent(name)+(version?'&v='+version:''),
    media:name=>host.apiBase+base+'/media?file='+encodeURIComponent(name),
    save:<T,>(route:string,data:unknown,method='POST')=>host.fetchJson<T>(base+route,{method,body:JSON.stringify(data)}),
    refresh,
  };
  const visible=useMemo(()=>filtered(rows,filter,groups),[rows,filter,groups]);
  const toggle=(key:string)=>setChosen(prev=>{
    const next=new Set(prev);
    if(!next.delete(key))next.add(key);
    return next;
  });
  const selected=[...chosen];
  const reset=()=>setChosen(new Set());
  const remove=async()=>{
    if(busy)return;
    setBusy(true);
    try{
      await port.save('/trash',{files:selected});
      host.toast('success','已移除 '+selected.length+' 项','可在清理页恢复。');
      setPrompt(false);reset();await refresh();
    }catch(e){host.toast('error','无法移除',errorText(e));}finally{setBusy(false);}
  };
  const locked=Boolean(port.references.length);
  const pool=tab==='素材'?visible:rows;
  const index=pool.findIndex(i=>i.filename===current?.filename);
  return <div className="space-y-4">
    <div className="flex gap-3 items-center">
      <Button variant="ghost" onClick={back}><ChevronLeft size={15}/>数据集</Button>
      <h1 title={id} className="font-semibold text-lg truncate flex-1">{id}</h1>
      <Button variant="ghost" aria-label="刷新素材" onClick={()=>void refresh()}><RefreshCw size={14}/></Button>
      {tools.training&&<Button variant="primary" disabled={starting||!rows.length||!!error} onClick={train}>用于训练</Button>}
    </div>
    <nav className="flex gap-1 items-center flex-wrap" aria-label="相册视图">
      {['素材','标注','清理',...(tools.tagger?['打标']:[])].map(label=>
        <Button key={label} variant={label===tab?'ink':'ghost'} aria-pressed={tab===label} onClick={()=>setTab(label)}>{label}</Button>)}
      {tab==='素材'&&<><span className="ml-auto text-xs opacity-75">{visible.length} 项</span>
        <Select aria-label="筛选素材" className="max-w-36" value={filter} onChange={e=>setFilter(e.target.value)}>
          {criteria.map(k=><option key={k}>{k}</option>)}</Select></>}
    </nav>
    {compare&&compareError&&<ErrorState description={compareError} onRetry={()=>setCompareError('')}/>}
    {locked&&<p role="status" className="text-xs">训练引用 · {port.references.join('、')}</p>}
    {loadingMore&&<p role="status" className="text-xs">已加载 {rows.length} / {details?.summary.total} 项</p>}
    {error?<ErrorState description={error} onRetry={()=>void refresh()}/>:!details?<Skeleton lines={6}/>:
      tab==='素材'?<>
        {filter==='重复'&&!groups?<Skeleton label="正在查重"/>:
          <VirtualTiles key={filter} rows={visible} selected={chosen} thumb={port.thumb} toggle={toggle} onEdit={setCurrent}/>}
        {!!selected.length&&<div className="sticky bottom-1 flex gap-2 items-center justify-center flex-wrap p-2 rounded-xl shadow-lg"
          style={{background:'var(--stelaxis-surface-elevated)'}}>
          <Button size="sm" variant="ghost" onClick={reset}>{selected.length} 项 · 取消选择</Button>
          <Button size="sm" disabled={locked} onClick={()=>setPrompt(true)}>移除</Button>
          <Button size="sm" onClick={()=>setTab('标注')}>批量加词</Button>
          {tools.tagger&&<Button size="sm" onClick={()=>setTab('打标')}>打标选中</Button>}
        </div>}
      </>:tab==='标注'?<BatchPane port={port} selected={selected} details={details} onClear={reset}/>:
      tab==='清理'?<CleanPane port={port} details={details} groups={groups} rows={rows} selected={chosen}
        toggle={toggle} remove={()=>setPrompt(true)} edit={setCurrent}/>:
      tools.tagger&&host.renderPluginSlot?.({pluginId:tools.tagger,path:JSON.stringify({datasetId:id,files:selected}),
        fallback:<Skeleton/>}) as React.ReactNode}
    {current&&<CaptionEditor key={current.filename} item={current} port={port} close={()=>setCurrent(undefined)}
      first={index<=0} last={index<0||index>=pool.length-1} move={step=>setCurrent(pool[index+step])}/>}
    <Modal open={prompt} title="移除所选素材？" dangerous closeDisabled={busy} onClose={()=>setPrompt(false)}>
      <p className="text-sm mb-3">将 {selected.length} 项及配套标注移入 _已移除。配对图会一起移动，可在清理页恢复。</p>
      <div className="flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>setPrompt(false)}>取消</Button>
        <Button variant="danger" disabled={busy||locked} onClick={()=>void remove()}>确认移除</Button></div>
    </Modal>
  </div>;
}
