import React,{useCallback,useEffect,useRef,useState} from 'react';
import {Button,Card,EmptyState,ErrorState,Input,Modal,ProgressBar,Select,Skeleton,Badge} from '@stelaxis/ui';
import type {PluginClientHost,DownloadTaskAction} from '@stelaxis/plugin-sdk';
import type {ActiveSessionBrief} from './types.js';
import type {Transfer} from './transferQueue.js';
import {fmtBytes} from './CacheTab.js';

type Row=Omit<Transfer,'plan'|'anchor'>&{kind:string;sessionId:string;source?:string};
const labels={queued:'排队中',checking_cache:'检查缓存',transferring:'传输中',verifying:'校验中',completed:'已完成',
  cancelled:'已取消',paused:'已暂停',failed:'失败'};
const actions={pause:'暂停',resume:'继续',cancel:'取消',retry:'重试'};
const terminal=(stage:string)=>['completed','cancelled'].includes(stage);
export function TransferTab({host,pluginId,refreshSeq,sessions}:{host:PluginClientHost;pluginId:string;
  refreshSeq:number;sessions:ActiveSessionBrief[]}){
  const api='/api/plugins/'+pluginId;
  const [rows,set]=useState<Row[]>(),[rate,setRate]=useState(0),[error,setError]=useState('');
  const [busy,setBusy]=useState(false),[session,setSession]=useState(''),[file,setFile]=useState('');
  const [destination,setDestination]=useState(''),[first,setFirst]=useState(0);
  const [cancel,setCancel]=useState<Row>(),version=useRef(0),dirty=useRef(false);
  const fail=(e:unknown)=>setError(e instanceof Error?e.message:'任务操作失败');
  const refresh=useCallback(async()=>{
    const seq=++version.current;
    try{
      const result=await host.fetchJson<{tasks:Row[];maxMBps:number}>(api+'/queue');
      if(seq!==version.current)return;
      set(result.tasks.reverse());
      if(!dirty.current)setRate(result.maxMBps);
    }catch(e){if(seq===version.current)fail(e);}
  },[host,api]);
  useEffect(()=>{
    void refresh();
    const off=host.subscribe(e=>{
      if(e.type==='storage.queue.updated')void refresh();
      if(e.type==='storage.download.progress'){
        const p=e.progress;
        set(prev=>prev?.map(t=>t.id!==p.taskId||terminal(t.stage)?t:{...t,done:p.downloadedBytes,
          total:p.totalBytes,speed:p.speedBytesPerSec,cacheHit:p.cacheHit,
          transferMode:p.sourceLabel.endsWith(' · 单线程流式')?'stream':t.transferMode,
          stage:p.stage==='verifying'?'verifying':'transferring'}));
      }
    });
    return ()=>{version.current++;off();};
  },[refresh,refreshSeq,host]);
  const mutate=async(route:string,body:unknown,method='POST')=>{
    if(busy)return;
    setError('');setBusy(true);
    try{
      await host.fetchJson(api+route,{method,body:JSON.stringify(body)});
      if(method==='PATCH'){dirty.current=false;host.toast('success','速率将用于后续传输');}
      if(route==='/upload-to-session')setFile('');
      setCancel(undefined);await refresh();
    }catch(e){fail(e);setCancel(undefined);}finally{setBusy(false);}
  };
  const control=(t:Row,action:DownloadTaskAction)=>void mutate('/queue/'+t.id+'/'+action,{});
  const active=sessions.find(s=>s.id===session);
  const rowHeight=146,windowSize=18;
  const start=Math.max(0,Math.min(first,(rows?.length??0)-1)-3);
  const end=Math.min(rows?.length??0,start+windowSize);
  const pick=async()=>{
    const selected=await host.pickFile({title:'选择本机模型或训练断点',extensions:['safetensors','ckpt','pt','pth','bin','gguf']});
    if(selected)setFile(selected);
  };
  return <div className="space-y-3">
    <Card className="p-4 flex flex-wrap items-center gap-2 text-xs">
      <Select aria-label="目标会话" className="max-w-48" value={session} onChange={e=>setSession(e.target.value)}>
        <option value="">选择活跃会话</option>{sessions.map(s=><option key={s.id} value={s.id}>{s.name} · {s.hardware}</option>)}
      </Select>
      <Button disabled={busy} onClick={()=>void pick()}>选择文件</Button>
      <span className="min-w-0 max-w-64 truncate" title={file}>{file.split(/[\\/]/).at(-1)}</span>
      <Input aria-label="远端目标路径" placeholder="默认 /content/models/文件名" className="max-w-72"
        value={destination} onChange={event=>setDestination(event.target.value)}/>
      <Button disabled={!file||!active||busy} onClick={()=>void mutate('/upload-to-session',{sessionId:active?.id,
        sessionName:active?.name,providerId:active?.providerId,localPath:file,remoteTargetPath:destination.trim()||undefined})}>上传到会话</Button>
      <div className="ml-auto flex items-center gap-2">
        <label className="flex items-center gap-1">MB/s<Input className="w-20" type="number" min="0" value={rate}
          onChange={e=>{dirty.current=true;setRate(+e.target.value);}}/></label>
        <Button disabled={busy||rate<0} onClick={()=>void mutate('/cache/mode',{maxMBps:rate},'PATCH')}>设置限速</Button>
        <span className="opacity-70">0 不限速</span>
      </div>
    </Card>
    {error&&<ErrorState description={error} onRetry={()=>{setError('');void refresh();}}/>}
    {!rows?<Skeleton/>:!rows.length?<EmptyState title="暂无传输" description="下载模型、上传本机文件和回传作品的进度会显示在这里。"/>:
      <div className="max-h-[70vh] overflow-auto" aria-label="传输任务列表" onScroll={e=>setFirst(Math.floor(e.currentTarget.scrollTop/rowHeight))}>
        <div style={{height:rows.length*rowHeight,position:'relative'}}>
        {rows.slice(start,end).map((t,index)=>{
        const controls:DownloadTaskAction[]=terminal(t.stage)?[]:[t.stage==='failed'?'retry':t.stage==='paused'?'resume':'pause','cancel'];
        return <div key={t.id} style={{position:'absolute',top:(start+index)*rowHeight,left:0,right:0}}>
        <Card className="space-y-2 p-4 text-xs h-[138px] overflow-auto">
          <div className="flex gap-2 items-center">
            <Badge>{t.role}</Badge><strong className="truncate" title={t.label}>{t.label}</strong>
            {t.transferMode==='stream'?<Badge>单线程流式</Badge>:null}
            {t.cacheHit?<Badge tone="success">缓存命中</Badge>:t.source&&<Badge>{t.source}</Badge>}
            <span className="ml-auto whitespace-nowrap">{labels[t.stage]}</span>
            {controls.map(a=><Button size="sm" key={a} disabled={busy}
              onClick={()=>a==='cancel'?setCancel(t):control(t,a)}>{actions[a]}</Button>)}
          </div>
          <ProgressBar value={t.done} max={Math.max(t.total,t.done,1)}/>
          <p className="tabular-nums">{fmtBytes(t.done)} / {t.total?fmtBytes(t.total):'总量未知'} · {fmtBytes(t.speed)}/s</p>
          {t.error&&<p role="status" className="break-words">{t.error}</p>}
        </Card></div>;
      })}</div></div>}
    <Modal open={!!cancel} title="取消这次传输？" dangerous onClose={()=>setCancel(undefined)} closeDisabled={busy}>
      <p className="text-sm break-all mb-3">{cancel?.label}</p>
      <div className="flex gap-2 justify-end"><Button data-stelaxis-cancel onClick={()=>setCancel(undefined)}>返回</Button>
        <Button variant="danger" disabled={busy} onClick={()=>cancel&&control(cancel,'cancel')}>取消传输</Button></div>
    </Modal>
  </div>;
}
