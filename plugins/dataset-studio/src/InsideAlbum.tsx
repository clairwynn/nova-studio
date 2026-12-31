import React,{ useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState } from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Button,EmptyState,ErrorState,Modal,Select,Skeleton } from '@stelaxis/ui';
import { ChevronLeft,Plus,RefreshCw } from 'lucide-react';
import { AlbumFolderModal,type AddedFolder } from './AlbumFolderModal.js';
import { VirtualTiles } from './VirtualTiles.js';
import { CaptionEditor } from './CaptionEditor.js';
import { CleanPane } from './CleanPane.js';
import { BatchPane,useBatchDraft } from './BatchPane.js';
import { AlbumEdits,readAlbumPages,saveAlbumCaption } from './albumPages.js';
import { summarize } from './albumSummaryStats.js';
import { type AlbumPort,type MediaRow,type Details,type Duplicate,type Tools,errorText } from './albumTypes.js';

type Props={host:PluginClientHost;api:string;id:string;tools:Tools;back:()=>void;train:()=>void;starting:boolean;
  switchBlocked:React.RefObject<()=>boolean>};
const criteria=['全部','缺标注','小图','透明底','重复','未配对','读错只读'];
function filtered(rows:MediaRow[],filter:string,groups:Duplicate[]|null){
  if(filter==='全部')return rows;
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

export function InsideAlbum({id,api,host,back,tools,train,starting,switchBlocked}:Props){
  const base=api+'/datasets/'+encodeURIComponent(id);
  const [rows,setRows]=useState<MediaRow[]>([]),[details,setDetails]=useState<Details>();
  const [error,setError]=useState(''),[tab,setTab]=useState('素材'),[filter,setFilter]=useState('全部');
  const [chosen,setChosen]=useState(new Set<string>()),[current,setCurrent]=useState<MediaRow>();
  const [groups,setGroups]=useState<Duplicate[]|null>(null),[compareError,setCompareError]=useState('');
  const [loadingMore,setLoadingMore]=useState(false),[refreshing,setRefreshing]=useState(true);
  const [prompt,setPrompt]=useState(false),[busy,setBusy]=useState(false);
  const [white,setWhite]=useState(false);
  const taggerSlot=useRef<HTMLDivElement>(null);
  const [summaryDirty,setSummaryDirty]=useState(false);
  const [adding,setAdding]=useState<string>();
  const [added,setAdded]=useState<AddedFolder>();
  const [refreshingImport,setRefreshingImport]=useState(false);
  const request=useRef<{ctrl:AbortController;edits:AlbumEdits}|null>(null);
  const refresh=useCallback(async()=>{
    request.current?.ctrl.abort();
    const ctrl=new AbortController(),edits=new AlbumEdits();
    request.current={ctrl,edits};setRefreshing(true);
    setError('');
    try{
      const keys=await readAlbumPages(host,base,ctrl.signal,edits,(info,first)=>{
        setRows(first);setDetails(info);setSummaryDirty(edits.changed);setGroups(null);setCompareError('');
        setLoadingMore(first.length<info.summary.total);
      },more=>setRows(previous=>previous.concat(more)),id);
      if(ctrl.signal.aborted)return;
      setChosen(prev=>new Set([...prev].filter(file=>keys.has(file))));
    }catch(e){if(!ctrl.signal.aborted)setError(errorText(e));}
    finally{if(!ctrl.signal.aborted){request.current=null;setLoadingMore(false);setRefreshing(false);}}
  },[base,host,id]);
  useEffect(()=>{
    void refresh();
    const remove=host.subscribe(e=>{
      if(e.type==='dataset.tagger.progress'&&e.datasetId===id&&e.stage!=='running'||
         e.type==='dataset.collector.progress'&&e.stage!=='running')void refresh();
    });
    return ()=>{request.current?.ctrl.abort();request.current=null;remove();};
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
    saveCaption:async(row,caption)=>{
      const changes=await saveAlbumCaption(host,base,row,caption);
      request.current?.edits.record(changes);
      const committed=new AlbumEdits().record(changes);
      setRows(previous=>committed.merge(previous));
      setSummaryDirty(true);
    },
    refresh,
  };
  // Word frequencies are only displayed on the statistics tabs. Avoid both a
  // filesystem walk and a full caption parse on the editor's save path.
  const tabInfo=useMemo(()=>{
    if(!details||!summaryDirty||!['清理','标注'].includes(tab))return details;
    if(rows.length<details.summary.total)return undefined;
    return {...details,summary:summarize(rows)};
  },[details,summaryDirty,tab,rows]);
  const visible=useMemo(()=>filtered(rows,filter,groups),[rows,filter,groups]);
  const toggle=(key:string)=>setChosen(prev=>{
    const next=new Set(prev);
    if(!next.delete(key))next.add(key);
    return next;
  });
  const selected=useMemo(()=>[...chosen],[chosen]);
  const batch=useBatchDraft(port,selected,rows,refreshing,back);
  // Read on demand. An embedded editor can become dirty without rendering its parent.
  const taggerBlocked=useCallback(()=>!!taggerSlot.current?.querySelector(
    '[data-stelaxis-unsaved="true"],[data-stelaxis-busy="true"]'
  ),[]);
  const leaveTagger=(action:()=>void)=>{
    if(taggerBlocked()){
      host.toast('warning','已保留打标页','请等待操作完成，或先保存配置、放弃配置修改或还原前缀。');
      return;
    }
    action();
  };
  useLayoutEffect(()=>{
    switchBlocked.current=()=>!!(current||adding||prompt||white||busy||refreshingImport||batch.guard.dirty||batch.writing||taggerBlocked());
    return ()=>{switchBlocked.current=()=>false;};
  },[switchBlocked,current,adding,prompt,white,busy,refreshingImport,batch.guard.dirty,batch.writing,taggerBlocked]);
  const reset=()=>setChosen(new Set());
  const remove=async()=>{
    if(busy)return;
    setBusy(true);
    try{
      await port.save('/trash',{files:selected});
      host.toast('success','已移除 '+selected.length+' 项','可在清理页恢复。');
      setPrompt(false);setAdded(undefined);reset();await refresh();
    }catch(e){host.toast('error','无法移除',errorText(e));}finally{setBusy(false);}
  };
  const locked=Boolean(port.references.length);
  const album=details?.dataset;
  const importBlocked=locked?'训练正在使用此相册，暂时无法导入。':
    album?.importMode==='junction'?'此相册链接到原文件夹。向原文件夹添加素材后刷新即可。':
    !album?.removalKey||album.id!==id||!!error||(adding&&adding!==album.removalKey)?
      '暂时无法确认相册位置，请刷新后重试。':'';
  const importAction=<Button variant={rows.length?'secondary':'primary'} disabled={!!importBlocked||starting||busy||refreshingImport||batch.writing}
    onClick={()=>{setAdded(undefined);setAdding(album?.removalKey);}}><Plus size={15}/>导入素材</Button>;
  const pool=tab==='素材'?visible:rows;
  const index=current?pool.findIndex(i=>i.filename===current.filename):-1;
  return <div className="space-y-4">
    {batch.guard.prompt}
    <div className="flex gap-3 items-center flex-wrap">
      <Button variant="ghost" onClick={()=>leaveTagger(batch.guard.requestClose)} disabled={busy||batch.writing}><ChevronLeft size={15}/>数据集</Button>
      <h1 title={id} className="font-semibold text-lg truncate flex-1 min-w-32">{id}</h1>
      <Button variant="ghost" aria-label="刷新素材" disabled={busy||batch.writing} onClick={()=>leaveTagger(()=>{setAdded(undefined);void refresh();})}><RefreshCw size={14}/></Button>
      {tab==='素材'&&rows.length>0&&importAction}
      {tools.training&&<Button variant="primary" disabled={starting||busy||refreshingImport||batch.writing||!rows.length||!!error} onClick={()=>leaveTagger(train)}>用于训练</Button>}
    </div>
    <nav className="flex gap-1 items-center flex-wrap" aria-label="相册视图">
      {['素材','标注','清理',...(tools.tagger?['打标']:[])].map(label=>
        <Button key={label} variant={label===tab?'ink':'ghost'} aria-pressed={tab===label} disabled={busy||batch.writing}
          onClick={()=>{if(label!==tab)leaveTagger(()=>setTab(label));}}>{label}</Button>)}
      {tab==='素材'&&<><span className="ml-auto text-xs opacity-75">{visible.length} 项</span>
        <Select aria-label="筛选素材" className="max-w-36" value={filter} onChange={e=>setFilter(e.target.value)}>
          {criteria.map(k=><option key={k}>{k}</option>)}</Select></>}
    </nav>
    {compare&&compareError&&<ErrorState description={compareError} onRetry={()=>setCompareError('')}/>}
    {locked&&<p role="status" className="text-xs">训练引用 · {port.references.join('、')}</p>}
    {loadingMore&&<p role="status" className="text-xs">已加载 {rows.length} / {details?.summary.total} 项</p>}
    {error?<ErrorState description={error} onRetry={()=>void refresh()}/>:!tabInfo?<Skeleton lines={6}/>:
      tab==='素材'?<>
        {added&&<p role="status" className="text-sm break-words">已将 {added.count} 项素材添加到「{added.folder}」。</p>}
        {rows.length>0&&importBlocked&&<p role="status" className="text-xs">{importBlocked}</p>}
        {!rows.length&&refreshingImport?<Skeleton label="正在更新素材"/>:
          !rows.length?<EmptyState title="相册里还没有素材"
          description={importBlocked||'从本机文件夹复制图片、视频和配套标注，原件会保留。'}
          action={!importBlocked&&importAction}/>:
          filter==='重复'&&!groups?<Skeleton label="正在查重"/>:
          !visible.length&&!loadingMore?<EmptyState title="没有符合筛选条件的素材"
            action={<Button onClick={()=>setFilter('全部')}>显示全部</Button>}/>:
          <VirtualTiles key={filter} rows={visible} selected={chosen} thumb={port.thumb} toggle={toggle} onEdit={setCurrent}/>}
        {!!selected.length&&<div className="sticky bottom-1 flex gap-2 items-center justify-center flex-wrap p-2 rounded-xl shadow-lg"
          style={{background:'var(--stelaxis-surface-elevated)'}}>
          <Button size="sm" variant="ghost" onClick={reset}>{selected.length} 项 · 取消选择</Button>
          <Button size="sm" disabled={locked} onClick={()=>setPrompt(true)}>移除</Button>
          <Button size="sm" onClick={()=>setTab('标注')}>批量加词</Button>
          {tools.tagger&&<Button size="sm" onClick={()=>setTab('打标')}>打标选中</Button>}
        </div>}
      </>:tab==='标注'?<BatchPane batch={batch} details={tabInfo} onClear={reset}/>:
      tab==='清理'?<CleanPane port={port} details={tabInfo} groups={groups} rows={rows} selected={chosen}
        busy={busy} setBusy={setBusy} white={white} setWhite={setWhite}
        toggle={toggle} remove={()=>setPrompt(true)} edit={setCurrent}/>:
      tools.tagger&&<div ref={taggerSlot}>{host.renderPluginSlot?.({pluginId:tools.tagger,path:JSON.stringify({datasetId:id,files:selected}),
        fallback:<Skeleton/>}) as React.ReactNode}</div>}
    {adding&&<AlbumFolderModal port={port} identity={adding} blocked={importBlocked} close={()=>setAdding(undefined)}
      added={receipt=>{
        setAdding(undefined);setAdded(receipt);setFilter('全部');setRefreshingImport(true);
        void refresh().finally(()=>setRefreshingImport(false));
      }}/>}
    {current&&<CaptionEditor key={current.filename} item={current} port={port} close={()=>setCurrent(undefined)}
      first={index<=0} last={index<0||index>=pool.length-1} move={step=>setCurrent(pool[index+step])}/>}
    <Modal open={prompt} title="移除所选素材？" dangerous closeDisabled={busy} onClose={()=>setPrompt(false)}>
      <p className="text-sm mb-3">将 {selected.length} 项及配套标注移入 _已移除。配对图会一起移动，可在清理页恢复。</p>
      <div className="flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>setPrompt(false)}>取消</Button>
        <Button variant="danger" disabled={busy||locked} onClick={()=>void remove()}>确认移除</Button></div>
    </Modal>
  </div>;
}
