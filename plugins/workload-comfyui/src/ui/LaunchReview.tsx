import React,{useEffect,useRef,useState} from 'react';
import {Button,Modal,Select,Switch} from '@stelaxis/ui';
import type {CacheMode} from '@stelaxis/plugin-sdk';
import type {LaunchPlan} from '../launchPlan.js';
import type {ComfyLaunchPayload} from './comfyTypes.js';
import {errorText,modeNames,size,type FleetApi} from './useInstances.js';

type Review=Pick<LaunchPlan,'disk'|'report'|'unknown'|'missing'|'lockId'>&{mode:CacheMode;preflightId:string};
const sourceNames={cloud:'云端已有',source:'模型源下载',local:'本机直传',unknown:'未找到',missing:'需安装',preset:'预设包含'};
const amber={color:'var(--stelaxis-amber)'};
function useReport(api:FleetApi,payload:ComfyLaunchPayload,modelSourceChoices?:Record<string,string>){
  const [data,setData]=useState<Review>();
  const [error,setError]=useState('');
  const [version,change]=useState(0);
  const key=JSON.stringify({...payload,fillDependencies:true,modelSourceChoices,idempotencyKey:undefined});
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    setData(undefined);setError('');
    const timer=setTimeout(()=>{
      void api.post<Review>('/workflow-inspect',JSON.parse(key),signal)
        .then(value=>{if(!signal.aborted)setData(value);})
        .catch(err=>{if(!signal.aborted)setError(errorText(err));});
    },180);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[api,key,version]);
  return {data,error,reload:()=>change(n=>n+1)};
}
function Needs({data}:{data:Review}){
  const {report}=data;
  return <div className="text-xs space-y-2">
    <div className="flex flex-wrap items-center gap-3 tabular-nums">
      <b>{report.workflowFiles.length} 个工作流</b>
      <span>{report.nodes.length} 个节点 · {report.models.length} 个模型</span>
      <span style={data.unknown.length?amber:undefined}>{data.unknown.length?'未找到 '+data.unknown.length+' 项':
        data.missing?'可补齐依赖':'依赖齐全'}</span>
    </div>
    <div className="max-h-52 overflow-auto divide-y divide-[var(--stelaxis-border)]" data-testid="comfy-needs">
      {[...report.models.map(m=>({label:m.folder+'/'+m.file,state:m.state,detail:m.state==='cloud'?'':size(m.bytes)})),
        ...report.nodes.map(n=>({label:n.name,state:n.state,detail:n.install?.repoUrl??''}))].map((r,i)=>
        <div key={i} className="flex justify-between items-start gap-3 py-1.5">
          <div className="break-all">{r.label}
            {r.detail&&<div className="text-[11px] text-[var(--stelaxis-text-secondary)]">{r.detail}</div>}</div>
          <span className="shrink-0" style={r.state==='unknown'?amber:undefined}>{sourceNames[r.state]}</span>
        </div>)}
    </div>
  </div>;
}
export function WorkflowPreview({api,payload}:{api:FleetApi;payload:ComfyLaunchPayload}){
  const {data,error,reload}=useReport(api,payload);
  const [busy,setBusy]=useState(false);
  async function update(){
    setBusy(true);
    try{
      const result=await api.post<{count:number}>('/node-map/update');
      api.host.toast('success','已更新节点映射',result.count+' 项');reload();
    }catch(e){api.host.toast('error','更新未完成',errorText(e));}finally{setBusy(false);}
  }
  return <div className="text-xs space-y-2">
    <div className="flex justify-between items-center gap-2"><b>工作流体检</b>
      <div className="flex items-center gap-1"><span>来源 GitHub</span>
        <Button variant="ghost" size="sm" disabled={busy} onClick={()=>void update()}>{busy?'正在下载…':'更新节点映射'}</Button></div>
    </div>
    {error?<p role="alert" style={amber}>{error}</p>:data?<Needs data={data}/>:<p>正在核对依赖…</p>}
  </div>;
}
export function LaunchReview({api,payload,onClose,onStarted}:{
  api:FleetApi;payload:ComfyLaunchPayload;onClose:()=>void;
  onStarted:(r:{run:{id:string};localPort?:number},preferred?:number)=>void;
}){
  const [modelSourceChoices,setChoices]=useState<Record<string,string>>({});
  const {data,error,reload}=useReport(api,payload,modelSourceChoices);
  const ambiguous=data?.report.models.filter(model=>!!model.candidates?.length)??[];
  const [snapshot,save]=useState(false),[accepted,accept]=useState(false),[busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const pending=useRef(false);
  const disk=data?.disk;
  const disabled=!data||busy||ambiguous.length>0||!!disk?.shortage||!!data.unknown.length&&!accepted;
  async function launch(){
    if(!data||pending.current||disabled)return;
    pending.current=true;setBusy(true);setNotice('');
    try{
      const r=await api.post<{run:{id:string};localPort?:number}>('/launch',
        {...payload,fillDependencies:true,preflightId:data.preflightId,allowIncomplete:accepted,snapshot,modelSourceChoices});
      onStarted(r,payload.localPort);onClose();
    }catch(e){setNotice(errorText(e));accept(false);}
    finally{pending.current=false;setBusy(false);}
  }
  return <Modal open dangerous title="确认启动 ComfyUI" onClose={onClose} closeDisabled={busy} maxWidthClass="max-w-xl">
    <div className="space-y-4 text-[13px]">
      <div className="flex gap-3 items-center flex-wrap">
        <strong>{payload.reuseSession?'复用 '+payload.reuseSession:'新建 '+payload.hardware+' 实例'}</strong>
        {!payload.reuseSession&&!!payload.fallbackTiers?.length&&<span>备选：{payload.fallbackTiers.join(' → ')}</span>}
        <span>127.0.0.1:{payload.localPort} · 占用时自动换端口</span>
      </div>
      {error?<p role="alert" style={amber}>{error}</p>:data&&disk?<>
        {data.report.workflowFiles.length>0&&<Needs data={data}/>}
        {ambiguous.map(model=>{
          const key=model.folder+'/'+model.file;
          return <label key={key} className="block text-xs">{model.file} 的来源
            <Select value={modelSourceChoices[key]??''} onChange={event=>setChoices(previous=>({...previous,[key]:event.target.value}))}>
              <option value="">选择模型源</option>
              {model.candidates?.map(candidate=><option key={candidate.id} value={candidate.id}>{candidate.label}</option>)}
            </Select>
          </label>;
        })}
        <div className="rounded-xl bg-[var(--stelaxis-surface-hover)] p-3 text-xs space-y-2 tabular-nums">
          <div className="grid grid-cols-2 gap-2">
            <span>运行环境　{size(disk.environment)}</span><span>节点或快照　{size(disk.nodes)}</span>
            <span>模型与文件　{size(disk.models)}</span><span>输出预留　{size(disk.reserve)}</span>
          </div>
          <p>按已知项加 20% 余量，另加输出预留，预计需 <strong>{size(disk.minimum)}</strong>。</p>
          <p>{disk.available===null?'新会话分配后将复核容量，空间不足会阻止部署。':'云端剩余 '+size(disk.available)}</p>
          {!!disk.shortage&&<p role="alert" style={{color:'var(--stelaxis-red)'}}>空间不足，还差 {size(disk.shortage)}</p>}
          {!!disk.unknown.length&&<p style={amber} className="break-all">以下体积未知，无法保证空间充足 · {disk.unknown.join('、')}</p>}
        </div>
        <div className="space-y-2">
          <p>{modeNames[data.mode]} · {data.lockId?'环境锁 '+data.lockId.slice(0,12):'部署成功后记录环境版本'}</p>
          {data.mode!=='ephemeral'&&<Switch label="部署后另存压缩快照" checked={snapshot} onChange={save}/>}
          {data.missing&&<p style={amber}>启动会按上方清单上传文件、下载模型或安装第三方节点及其依赖。请核实来源。</p>}
          {data.unknown.length>0&&<Switch checked={accepted} onChange={accept} label="允许跳过未找到的依赖，相关工作流可能无法出图"/>}
        </div>
      </>:<p>正在核对工作流、会话与空间…</p>}
      {notice&&<p role="alert" style={amber}>{notice}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button data-stelaxis-cancel disabled={busy} variant="ghost" onClick={onClose}>取消</Button>
        {(error||notice)&&<Button variant="secondary" onClick={()=>{reload();setNotice('');}}>重新体检</Button>}
        <Button disabled={disabled} onClick={()=>void launch()} variant="primary">{busy?'启动中…':data?.missing?'补齐并启动':'确认启动'}</Button>
      </div>
    </div>
  </Modal>;
}
