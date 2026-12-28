import React,{useCallback,useEffect,useRef,useState} from 'react';
import {Badge,Button,Card,EmptyState,ErrorState,Input,InspectorDrawer,Modal,SegmentedControl,Select,Skeleton,Switch,Textarea} from '@stelaxis/ui';
import type {ArtifactEntry,PluginClientHost} from '@stelaxis/plugin-sdk';
import {fmtBytes} from './CacheTab.js';

type ProductList={artifacts:ArtifactEntry[];instances:{id:string;name:string}[]};
interface Report {jobName?:string;completedSteps?:number;finalLoss?:number|null;engineVersion?:string;engineRef?:string;
  modelPackVersion?:string;config?:Record<string,unknown>;}

export function ArtifactsTab({host,pluginId,refreshSeq}:{host:PluginClientHost;pluginId:string;refreshSeq:number}){
  const api='/api/plugins/'+pluginId+'/artifacts';
  const [kind,setKind]=useState('weight'),[query,setQuery]=useState(''),[starred,setStarred]=useState(false);
  const [data,set]=useState<ProductList>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const seq=useRef(0),serial=useRef(0);
  const [item,select]=useState<ArtifactEntry>(),[manifest,show]=useState<Report|null>();
  const [note,setNote]=useState(''),[instance,setInstance]=useState('');
  const [dialog,prompt]=useState<'delete'|'discard'|'rename'>();
  const fail=(e:unknown)=>setError(e instanceof Error?e.message:'无法读取产物');
  const load=useCallback(async()=>{
    const v=++seq.current;
    try{
      const result=await host.fetchJson<ProductList>(api);
      if(v!==seq.current)return;
      set(result);setError('');setInstance(prev=>result.instances.some(i=>i.id===prev)?prev:result.instances[0]?.id??'');
    }catch(e){if(v===seq.current)fail(e);}
  },[host,api]);
  useEffect(()=>{
    void load();
    const release=host.subscribe(e=>{
      if(e.type==='storage.artifact.changed'||e.type==='comfyui.ready'||e.type==='plugin.changed'||e.type==='compute.changed')void load();
    });
    return ()=>{seq.current++;serial.current++;release();};
  },[load,refreshSeq,host]);
  const detail=async(row:ArtifactEntry)=>{
    select(row);setNote(row.note??'');show(undefined);
    const v=++serial.current;
    try{
      const r=await host.fetchJson<{manifest:Report|null}>(api+'/'+row.id+'/manifest');
      if(serial.current===v)show(r.manifest);
    }catch(e){if(serial.current===v){show(null);host.toast('error','清单读取失败',e instanceof Error?e.message:'');}}
  };
  const close=()=>{if(!busy){if(note!==(item?.note??''))prompt('discard');else select(undefined);}};
  async function act(row:ArtifactEntry,action:'note'|'star'|'folder'|'delete'|'push',rename=false){
    if(busy)return;
    setBusy(true);
    const url=api+'/'+row.id;
    try{
      if(action==='delete'){
        await host.fetchJson(url,{method:'DELETE'});select(undefined);prompt(undefined);
      }else if(action==='folder')await host.fetchJson(url+'/open-folder',{method:'POST',body:'{}'});
      else if(action==='push'){
        const r=await host.fetchJson<{ok:boolean;conflict?:boolean;error?:string}>(url+'/push-comfy',
          {method:'POST',body:JSON.stringify({instanceId:instance,onConflict:rename?'rename':'skip'})});
        if(r.conflict&&!rename){prompt('rename');return;}
        if(!r.ok)throw new Error(r.error||'推送失败');
        prompt(undefined);host.toast('success','已推送到 ComfyUI');
      }else{
        const p=await host.fetchJson<{starred:boolean;note:string}>(url+'/meta',{method:'PATCH',
          body:JSON.stringify(action==='star'?{starred:!row.starred}:{note})});
        if(item?.id===row.id)select({...row,...p});
        if(action==='note')setNote(p.note);
      }
      if(action!=='folder')await load();
    }catch(e){prompt(undefined);host.toast('error','操作未完成',e instanceof Error?e.message:'请刷新后重试');}
    finally{setBusy(false);}
  }
  const list=data?.artifacts.filter(a=>a.kind===kind&&(!starred||a.starred)&&
    [a.filename,a.modelPackId,a.note].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const trainer='stelaxis.trainer-studio';
  const copy=async(value:string)=>{
    try{await navigator.clipboard.writeText(value);host.toast('success','已复制');}
    catch{host.toast('warning','请选中文字复制');}
  };
  const preview=(a:ArtifactEntry)=>a.previewUrl?(/\.(webm|mp4)$/i.test(a.filename)?
    <video muted src={host.apiBase+a.previewUrl+'#t=0.1'} className="w-full h-36 object-cover rounded-xl" preload="metadata"/>:
    <img src={host.apiBase+a.previewUrl} alt={a.filename} loading="lazy" className="w-full h-36 object-cover rounded-xl"/>):
    <div className="flex h-24 rounded-xl items-center justify-center text-xl font-medium"
      style={{color:'var(--stelaxis-accent)',background:'var(--stelaxis-accent-soft)'}}>{a.modelPackId??'训练权重'}</div>;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center gap-3">
      <SegmentedControl value={kind} onChange={setKind} options={[{value:'weight',label:'训练权重'},{value:'comfy_output',label:'ComfyUI 作品'}]}/>
      <Input className="max-w-60" value={query} placeholder="筛选文件名、底模或备注" onChange={e=>setQuery(e.target.value)}/>
      <Switch label="只看星标" checked={starred} onChange={setStarred}/>
    </div>
    {error?<ErrorState description={error} onRetry={()=>void load()}/>:!list?<Skeleton/>:!list.length?
      <EmptyState title="暂无符合条件的产物" description="已回传并通过校验的成品会出现在这里。"/>:
      <div className="grid gap-3" style={{gridTemplateColumns:'repeat(auto-fill,minmax(min(100%,230px),1fr))'}}>
        {list.map(row=><Card className="p-3 space-y-2 min-w-0" key={row.id}>
          <button className="w-full text-left space-y-2" onClick={()=>void detail(row)}>
            {preview(row)}
            <p title={row.filename} className="text-sm font-semibold truncate">{row.filename}</p>
            <p className="text-xs opacity-70 tabular-nums">{fmtBytes(row.bytes)} · {new Date(row.createdAt).toLocaleDateString()}</p>
          </button>
          <div className="flex gap-1 items-center">
            <Button size="sm" aria-label={row.starred?'取消星标':'星标'} variant="ghost" disabled={busy}
              onClick={()=>void act(row,'star')}>{row.starred?'★':'☆'}</Button>
            {row.modelPackId&&<Badge>{row.modelPackId}</Badge>}<span className="text-xs truncate">{row.note}</span>
          </div>
        </Card>)}
      </div>}
    {item&&<InspectorDrawer open title="成品详情" onClose={close}>
      <div className="space-y-3 text-xs break-words">
        {preview(item)}
        <h3 className="text-sm font-medium break-all">{item.filename} · {fmtBytes(item.bytes)}</h3>
        <button className="text-left break-all select-text" title="复制完整路径" onClick={()=>void copy(item.localPath)}>{item.localPath}</button>
        <button className="text-left font-mono break-all select-text" title="复制 SHA-256" onClick={()=>void copy(item.sha256)}>SHA-256 {item.sha256}</button>
        {manifest===undefined?<Skeleton/>:manifest?<Card className="p-3 space-y-1">
          <h4>{manifest.jobName} · {manifest.completedSteps} 步</h4>
          <p>最终损失 {manifest.finalLoss??'未记录'}</p>
          <p>{item.modelPackId} · 模型包 {manifest.modelPackVersion??'未记录'} · 引擎 {manifest.engineVersion??manifest.engineRef??'未记录'}</p>
          <details><summary>训练参数</summary><pre className="text-xs max-h-60 whitespace-pre-wrap overflow-auto">{JSON.stringify(manifest.config,null,2)}</pre></details>
        </Card>:<p>没有随文件保存的训练清单</p>}
        <Textarea placeholder="简短备注" rows={2} maxLength={360} value={note} onChange={e=>setNote(e.target.value)}/>
        <div className="flex gap-2">
          <Button size="sm" disabled={busy||note===(item.note??'')} onClick={()=>void act(item,'note')}>保存备注</Button>
          <Button size="sm" disabled={busy} onClick={()=>void act(item,'star')}>{item.starred?'取消星标':'星标'}</Button>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={()=>void act(item,'folder')}>打开文件夹</Button>
          {item.kind==='weight'&&host.isPluginActive?.(trainer)&&<Button disabled={busy} onClick={()=>host.navigate('/p/'+trainer,
            {kind:'checkpoint',payload:{path:item.localPath,sha256:item.sha256,id:item.id,modelPackId:item.modelPackId}})}>用作初始权重</Button>}
          <Button disabled={busy} onClick={()=>prompt('delete')}>删除</Button>
        </div>
        {item.kind==='weight'&&!!data?.instances.length&&<div className="flex items-center gap-2">
          <Select aria-label="目标 ComfyUI 实例" value={instance} onChange={e=>setInstance(e.target.value)}>{data.instances.map(x=>
            <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
          <Button variant="primary" disabled={busy} onClick={()=>void act(item,'push')}>推送至实例</Button>
        </div>}
      </div>
      <Modal open={!!dialog} dangerous closeDisabled={busy} onClose={()=>prompt(undefined)}
        title={dialog==='delete'?'删除此成品文件？':dialog==='rename'?'已有同名文件':'放弃未保存的备注？'}>
        <p className="break-all text-sm mb-3">{item.filename}{dialog==='delete'?' · 删除后无法恢复':''}</p>
        <div className="flex justify-end gap-2">
          <Button data-stelaxis-cancel disabled={busy} onClick={()=>prompt(undefined)}>{dialog==='rename'?'跳过':'取消'}</Button>
          <Button disabled={busy} variant={dialog==='delete'?'danger':'primary'} onClick={()=>{
            if(dialog==='discard'){prompt(undefined);select(undefined);}else void act(item,dialog==='delete'?'delete':'push',true);
          }}>{dialog==='delete'?'确认删除':dialog==='rename'?'重命名导入':'放弃更改'}</Button>
        </div>
      </Modal>
    </InspectorDrawer>}
  </div>;
}
export default ArtifactsTab;
