import { Thumbnail } from './Thumbnail.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FolderPlus, Images, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { useDraftGuard,Badge,Button,Card,EmptyState,ErrorState,Input,Modal,Skeleton } from '@stelaxis/ui';
import { DatasetDeleteModal, DatasetImportModal } from './DatasetImportModal.js';
import { useDatasetDeletion } from './useDatasetDeletion.js';
import { labels, errorText, humanSize, type Tools, type Album } from './albumTypes.js';
import { InsideAlbum } from './InsideAlbum.js';
import { AlbumSearch,finishEditing } from './albumSearch.js';
import { albumIdentityMessage, ambiguousAlbumId } from './albumIdentity.js';

const trainer='stelaxis.trainer-studio';
interface Capabilities {datasetCollectors:{id:string}[];datasetTaggers:{id:string}[]}
function useTools(host:PluginClientHost){
  const [tools,set]=useState<Tools>({training:false});
  useEffect(()=>{
    let seq=0;
    const reload=async()=>{
      const run=++seq;
      try{
        const c=await host.fetchJson<Capabilities>('/api/core/capabilities');
        if(seq===run)set({training:!!host.isPluginActive?.(trainer),tagger:c.datasetTaggers[0]?.id,collector:c.datasetCollectors[0]?.id});
      }catch{
        // A failed lookup is not a deactivation. Preserve only an editor the
        // host still reports as active, without enabling new operations.
        if(seq===run)set(previous=>({
          training:false,
          tagger:previous.tagger&&host.isPluginActive?.(previous.tagger)?previous.tagger:undefined,
          collector:previous.collector&&host.isPluginActive?.(previous.collector)?previous.collector:undefined,
        }));
      }
    };
    void reload();
    const release=host.subscribe(e=>{if(e.type==='plugin.changed')void reload();});
    return ()=>{seq++;release();};
  },[host]);
  return tools;
}

function Page({host,pluginId}:{host:PluginClientHost;pluginId:string}){
  const api='/api/plugins/'+pluginId;
  const [rows,setRows]=useState<Album[]|null>(null);
  // Each album keeps its activation-scoped host. A rejected search must not
  // refresh that album or clear its selection and preview.
  const [current,setCurrent]=useState<{id:string;host:PluginClientHost}|null>(null);
  const tools=useTools(current?.host??host);
  const [search]=useState(()=>new AlbumSearch());
  const switchBlocked=useRef(()=>false),listBlocked=useRef(false);
  const [busy,setBusy]=useState(false),[dialog,setDialog]=useState<'import'|'collect'|'create'|null>(null);
  const [error,setError]=useState(''),[title,setTitle]=useState('');
  const [createError,setCreateError]=useState('');
  const nameField=useRef<HTMLLabelElement>(null),creating=useRef(false);
  const errorId=React.useId();
  const nameGuard=useDraftGuard(dialog==='create',[title],()=>{
    if(creating.current)return;
    setTitle('');setCreateError('');setDialog(null);
  },busy);
  useEffect(()=>{
    if(createError&&!busy)nameField.current?.querySelector('input')?.focus();
  },[createError,busy]);
  const loading=useRef(false),seq=useRef(0);
  const deletion=useDatasetDeletion(host,pluginId,loading);
  const openAlbum=useCallback((id:string)=>{
    search.cancel();setCurrent({id,host});
  },[host,search]);
  React.useLayoutEffect(()=>{
    listBlocked.current=!!(busy||dialog||deletion.target);
    if(listBlocked.current)search.cancel();
  },[busy,dialog,deletion.target,search]);
  const refresh=useCallback(async()=>{
    const key=++seq.current;
    loading.current=true;setError('');
    try{
      const result=await host.fetchJson<{datasets:Album[]}>(api+'/datasets');
      if(seq.current!==key)return;
      setRows(result.datasets);deletion.reconcile(result.datasets);
      const decision=search.resolve(result.datasets,switchBlocked.current()||listBlocked.current);
      if(decision&&'open' in decision)openAlbum(decision.open);
      else if(decision)host.toast('warning','未切换相册',decision.warning);
    }catch(e){
      if(seq.current!==key)return;
      if(search.pending)host.toast('error','无法打开相册',errorText(e));
      search.cancel();setError(errorText(e));
    }
    finally{if(seq.current===key)loading.current=false;}
  },[api,host,deletion.reconcile,search,openAlbum]);
  useEffect(()=>{
    search.receive(host.handoff,pluginId,current?.id??null);
    if(search.pending&&(listBlocked.current||switchBlocked.current())){
      search.cancel();
      host.toast('warning','未切换相册',finishEditing);
    }
    if(current&&!search.pending)return;
    void refresh();
    let timer:ReturnType<typeof setTimeout>|undefined;
    const release=current?undefined:host.subscribe(e=>{
      if(e.type!=='dataset.changed')return;
      clearTimeout(timer);
      timer=setTimeout(()=>void refresh(),260);
    });
    return ()=>{seq.current++;clearTimeout(timer);release?.();loading.current=false;};
  },[refresh,host,current,pluginId,search]);
  useEffect(()=>{if(!tools.collector&&dialog==='collect')setDialog(null);},[dialog,tools.collector]);
  const train=async(id:string)=>{
    if(!tools.training||busy)return;
    setBusy(true);
    try{
      const result=await host.fetchJson<{datasetId:string;ok:boolean}>(api+'/'+encodeURIComponent(id)+'/ready-for-train',
        {method:'POST',body:'{}'});
      if(!result.ok||result.datasetId!==id||!host.isPluginActive?.(trainer))throw new Error('数据集或训练插件不可用');
      host.navigate('/p/'+trainer+'?dataset='+encodeURIComponent(id));
    }catch(e){host.toast('error','无法用于训练',errorText(e));}finally{setBusy(false);}
  };
  const create=async()=>{
    if(dialog!=='create'||creating.current||busy||!title.trim())return;
    const name=title.trim();
    if(/^[._]|[.]$/.test(name)){
      setCreateError('相册名称不能以点或下划线开头，也不能以点结尾。');
      nameField.current?.querySelector('input')?.focus();
      return;
    }
    creating.current=true;
    setBusy(true);setCreateError('');
    try{
      const result=await host.fetchJson<{id:string}>(api+'/datasets',{method:'POST',body:JSON.stringify({title:name})});
      if(result.id!==name)throw new Error('未能确认创建结果，请刷新相册列表。');
      setDialog(null);setTitle('');await refresh();
      host.toast('success','已新建相册',result.id);
    }catch(e){
      const reason=errorText(e);
      setCreateError(reason==='同名相册已存在'?'同名相册已存在，请换一个名称。':
        reason==='请输入有效的文件夹名'?'名称不能包含斜线、冒号等特殊字符，也不能使用系统保留名。':reason);
    }finally{creating.current=false;setBusy(false);}
  };
  if(current)return <div className="max-w-6xl mx-auto px-6 py-6"><InsideAlbum key={current.id} id={current.id} api={api} host={current.host} tools={tools}
    switchBlocked={switchBlocked} back={()=>{search.cancel();setCurrent(null);}} train={()=>void train(current.id)} starting={busy}/></div>;
  const openImport=()=>setDialog('import');
  return <div className="max-w-6xl mx-auto px-6 py-6 space-y-5">
    <header className="flex items-center justify-between gap-3 flex-wrap">
      <h1 className="text-xl font-semibold tracking-tight">数据集</h1>
      <div className="flex gap-2 flex-wrap">
        <Button variant="ghost" aria-label="刷新相册" title="刷新" disabled={busy} onClick={()=>void refresh()}><RefreshCw size={15}/></Button>
        <Button variant="ghost" disabled={busy} onClick={()=>setDialog('create')}><FolderPlus size={15}/>新建</Button>
        {tools.collector&&<Button onClick={()=>setDialog('collect')}><Download size={15}/>采集</Button>}
        <Button variant="primary" onClick={openImport}><Plus size={16}/>导入</Button>
      </div>
    </header>
    {error?<ErrorState description={error} onRetry={()=>void refresh()}/>:!rows?<Skeleton lines={5}/>:
      !rows.length?<EmptyState title="还没有相册" description="导入已有文件夹或压缩包，也可以先建一个空相册。"
        action={<Button onClick={openImport}>导入素材</Button>}/>:
      <div className="grid gap-4" style={{gridTemplateColumns:'repeat(auto-fill,minmax(min(100%,232px),1fr))'}}>
        {rows.map((a,index)=>{
          const irregular=ambiguousAlbumId(a.id);
          const unavailable=a.broken||a.unreadable||irregular;
          const empty=!unavailable&&(a.count??a.imageCount)===0;
          const caption=irregular?'名称需修正':a.broken?'源路径已失效':a.unreadable?'文件夹无法读取':
            empty?'空相册':a.needsReview?'有待检查的素材':'未发现异常';
          const help=irregular?albumIdentityMessage:empty?(a.importMode==='junction'?
            '请在原文件夹添加素材后刷新。':'打开相册后，点“导入素材”。'):'';
          const helpId=help?errorId+'-album-'+index:undefined;
          return <Card key={a.id} className="min-w-0 overflow-hidden">
            <button className="block w-full text-left" disabled={!!unavailable} aria-describedby={helpId} onClick={()=>openAlbum(a.id)}>
              <div className="relative flex items-center justify-center" style={{aspectRatio:'16/10',background:'var(--stelaxis-surface-active)'}}>
                {a.cover&&!unavailable?<Thumbnail name={a.cover} className="object-cover absolute inset-0 w-full h-full"
                  src={host.apiBase+api+'/datasets/'+encodeURIComponent(a.id)+'/thumb?size=256&key='+encodeURIComponent(a.cover)+(a.coverRevision?'&v='+a.coverRevision:'')}/>:
                  <Images size={32} style={{color:'var(--stelaxis-text-muted)'}}/>}
                <div className="absolute left-3 top-3 flex gap-1">{a.kinds?.map(k=><Badge key={k}>{labels[k]}</Badge>)}</div>
                <span title={caption} aria-label={caption} className="absolute right-3 top-3 h-3 w-3 rounded-full border-2 border-white"
                  style={{background:unavailable?'var(--stelaxis-red-signal)':empty?'var(--stelaxis-text-muted)':a.needsReview?'var(--stelaxis-amber-signal)':'var(--stelaxis-green-signal)'}}/>
              </div>
              <div className="px-4 pt-3 truncate text-sm font-semibold" title={a.name}>{a.name}</div>
              <div className="px-4 pt-1 text-xs" style={{color:'var(--stelaxis-text-secondary)'}}>
                {unavailable?caption:empty?'0 项 · 空相册':(a.count??a.imageCount)+' 项 · '+humanSize(a.totalBytes)+(a.importMode==='junction'?' · 联接':'')}
              </div>
            </button>
            {help&&<p id={helpId} className="px-4 pt-1 text-xs" style={{color:'var(--stelaxis-text-secondary)'}}>{help}</p>}
            <div className="flex justify-between p-3 gap-2">
              <Button size="sm" variant="ghost" title={'移除 '+a.name} disabled={irregular||!a.removalKey||busy} onClick={()=>deletion.open(a)}>
                <Trash2 size={14}/>移除</Button>
              {tools.training&&<Button size="sm" disabled={busy||!!unavailable||!a.count}
                onClick={()=>void train(a.id)}>用于训练</Button>}
            </div>
          </Card>;
        })}
      </div>}
    <DatasetImportModal open={dialog==='import'} host={host} pluginId={pluginId} busy={busy} setBusy={setBusy}
      onClose={()=>setDialog(null)} onImported={async name=>{if(name)openAlbum(name);else await refresh();}}/>
    <DatasetDeleteModal target={deletion.target} referenceState={deletion.referenceState} onClose={deletion.close} busy={busy}
      onConfirm={()=>deletion.confirm(setBusy,()=>{},refresh)}/>
    <Modal open={dialog==='create'} title="新建相册" onClose={nameGuard.requestClose} closeDisabled={busy}
      onConfirm={()=>void create()} confirmDisabled={busy||!title.trim()}>
      {nameGuard.prompt}
      <label ref={nameField} className="block space-y-1.5 text-sm">
        <span>相册名称</span>
        <Input autoFocus value={title} maxLength={80} readOnly={busy}
          aria-invalid={!!createError} aria-describedby={createError?errorId:undefined}
          onChange={e=>{setTitle(e.target.value);setCreateError('');}}/>
      </label>
      {createError&&<p role="alert" id={errorId} className="mt-2 text-sm break-words"
        style={{color:'var(--stelaxis-red)'}}>{createError}</p>}
      <div className="flex justify-end gap-2 mt-4">
        <Button disabled={busy} onClick={nameGuard.requestClose}>取消</Button>
        <Button variant="primary" disabled={busy||!title.trim()} onClick={()=>void create()}>{busy?'创建中…':'创建'}</Button>
      </div>
    </Modal>
    {tools.collector&&dialog==='collect'&&<Modal open title="采集" onClose={()=>setDialog(null)}>
      {host.renderPluginSlot?.({pluginId:tools.collector,fallback:<Skeleton/>}) as React.ReactNode}
    </Modal>}
  </div>;
}
export default {Page};
