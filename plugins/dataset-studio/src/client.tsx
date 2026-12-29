import { Thumbnail } from './Thumbnail.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FolderPlus, Images, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { useDraftGuard,Badge,Button,Card,EmptyState,ErrorState,Input,Modal,Skeleton } from '@stelaxis/ui';
import { DatasetDeleteModal, DatasetImportModal } from './DatasetImportModal.js';
import { useDatasetDeletion } from './useDatasetDeletion.js';
import { labels, errorText, humanSize, type Tools, type Album } from './albumTypes.js';
import { InsideAlbum } from './InsideAlbum.js';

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
      }catch{if(seq===run)set({training:false});}
    };
    void reload();
    const release=host.subscribe(e=>{if(e.type==='plugin.changed')void reload();});
    return ()=>{seq++;release();};
  },[host]);
  return tools;
}

function Page({host,pluginId}:{host:PluginClientHost;pluginId:string}){
  const api='/api/plugins/'+pluginId;
  const tools=useTools(host);
  const [rows,setRows]=useState<Album[]|null>(null),[current,setCurrent]=useState<string|null>(null);
  const [busy,setBusy]=useState(false),[dialog,setDialog]=useState<'import'|'collect'|'create'|null>(null);
  const [error,setError]=useState(''),[title,setTitle]=useState('');
  const nameGuard=useDraftGuard(dialog==='create',[title],()=>{setTitle('');setDialog(null);},busy);
  const loading=useRef(false),seq=useRef(0);
  const deletion=useDatasetDeletion(host,pluginId,loading);
  const refresh=useCallback(async()=>{
    const key=++seq.current;
    loading.current=true;setError('');
    try{
      const result=await host.fetchJson<{datasets:Album[]}>(api+'/datasets');
      if(seq.current===key){setRows(result.datasets);deletion.reconcile(result.datasets);}
    }catch(e){if(seq.current===key)setError(errorText(e));}
    finally{if(seq.current===key)loading.current=false;}
  },[api,host,deletion.reconcile]);
  useEffect(()=>{
    if(current)return;
    void refresh();
    let timer:ReturnType<typeof setTimeout>|undefined;
    const release=host.subscribe(e=>{
      if(e.type!=='dataset.changed')return;
      clearTimeout(timer);
      timer=setTimeout(()=>void refresh(),260);
    });
    return ()=>{seq.current++;clearTimeout(timer);release();loading.current=false;};
  },[refresh,host,current]);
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
    if(busy||!title.trim())return;
    setBusy(true);
    try{
      const result=await host.fetchJson<{id:string}>(api+'/datasets',{method:'POST',body:JSON.stringify({title})});
      setDialog(null);setTitle('');await refresh();
      host.toast('success','已新建相册',result.id);
    }catch(e){host.toast('error','创建失败',errorText(e));}finally{setBusy(false);}
  };
  if(current)return <div className="max-w-6xl mx-auto px-6 py-6"><InsideAlbum key={current} id={current} api={api} host={host} tools={tools}
    back={()=>setCurrent(null)} train={()=>void train(current)} starting={busy}/></div>;
  const openImport=()=>setDialog('import');
  return <div className="max-w-6xl mx-auto px-6 py-6 space-y-5">
    <header className="flex items-center justify-between gap-3 flex-wrap">
      <h1 className="text-xl font-semibold tracking-tight">数据集</h1>
      <div className="flex gap-2 flex-wrap">
        <Button variant="ghost" aria-label="刷新相册" title="刷新" disabled={busy} onClick={()=>void refresh()}><RefreshCw size={15}/></Button>
        <Button variant="ghost" onClick={()=>setDialog('create')}><FolderPlus size={15}/>新建</Button>
        {tools.collector&&<Button onClick={()=>setDialog('collect')}><Download size={15}/>采集</Button>}
        <Button variant="primary" onClick={openImport}><Plus size={16}/>导入</Button>
      </div>
    </header>
    {error?<ErrorState description={error} onRetry={()=>void refresh()}/>:!rows?<Skeleton lines={5}/>:
      !rows.length?<EmptyState title="还没有相册" description="导入已有文件夹或压缩包，也可以先建一个空相册。"
        action={<Button onClick={openImport}>导入素材</Button>}/>:
      <div className="grid gap-4" style={{gridTemplateColumns:'repeat(auto-fill,minmax(min(100%,232px),1fr))'}}>
        {rows.map(a=>{
          const unavailable=a.broken||a.unreadable;
          const caption=a.broken?'源路径已失效':a.unreadable?'文件夹无法读取':a.needsReview?'有待检查的素材':'未发现异常';
          return <Card key={a.id} className="min-w-0 overflow-hidden">
            <button className="block w-full text-left" disabled={!!unavailable} onClick={()=>setCurrent(a.id)}>
              <div className="relative flex items-center justify-center" style={{aspectRatio:'16/10',background:'var(--stelaxis-surface-active)'}}>
                {a.cover?<Thumbnail name={a.cover} className="object-cover absolute inset-0 w-full h-full"
                  src={host.apiBase+api+'/datasets/'+encodeURIComponent(a.id)+'/thumb?size=256&key='+encodeURIComponent(a.cover)+(a.coverRevision?'&v='+a.coverRevision:'')}/>:
                  <Images size={32} style={{color:'var(--stelaxis-text-muted)'}}/>}
                <div className="absolute left-3 top-3 flex gap-1">{a.kinds?.map(k=><Badge key={k}>{labels[k]}</Badge>)}</div>
                <span title={caption} aria-label={caption} className="absolute right-3 top-3 h-3 w-3 rounded-full border-2 border-white"
                  style={{background:unavailable?'var(--stelaxis-red-signal)':a.needsReview?'var(--stelaxis-amber-signal)':'var(--stelaxis-green-signal)'}}/>
              </div>
              <div className="px-4 pt-3 truncate text-sm font-semibold" title={a.name}>{a.name}</div>
              <div className="px-4 pt-1 text-xs" style={{color:'var(--stelaxis-text-secondary)'}}>
                {unavailable?caption:(a.count??a.imageCount)+' 项 · '+humanSize(a.totalBytes)+(a.importMode==='junction'?' · 联接':'')}
              </div>
            </button>
            <div className="flex justify-between p-3 gap-2">
              <Button size="sm" variant="ghost" title={'移除 '+a.name} disabled={!a.deleteTag||busy} onClick={()=>deletion.open(a)}>
                <Trash2 size={14}/>移除</Button>
              {tools.training&&<Button size="sm" disabled={busy||!!unavailable||!a.count}
                onClick={()=>void train(a.id)}>用于训练</Button>}
            </div>
          </Card>;
        })}
      </div>}
    <DatasetImportModal open={dialog==='import'} host={host} pluginId={pluginId} busy={busy} setBusy={setBusy}
      onClose={()=>setDialog(null)} onImported={async name=>{if(name)setCurrent(name);else await refresh();}}/>
    <DatasetDeleteModal target={deletion.target} referenceState={deletion.referenceState} onClose={deletion.close} busy={busy}
      onConfirm={()=>deletion.confirm(setBusy,()=>{},refresh)}/>
    <Modal open={dialog==='create'} title="新建相册" onClose={nameGuard.requestClose} closeDisabled={busy}>
      {nameGuard.prompt}
      <label className="block mb-3 text-sm">相册名称<Input value={title} maxLength={80} onChange={e=>setTitle(e.target.value)}/></label>
      <Button variant="primary" disabled={busy||!title.trim()} onClick={()=>void create()}>创建</Button>
    </Modal>
    {tools.collector&&dialog==='collect'&&<Modal open title="采集" onClose={()=>setDialog(null)}>
      {host.renderPluginSlot?.({pluginId:tools.collector,fallback:<Skeleton/>}) as React.ReactNode}
    </Modal>}
  </div>;
}
export default {Page};
