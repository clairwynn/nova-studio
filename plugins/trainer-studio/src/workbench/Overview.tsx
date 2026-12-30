import React,{useEffect,useState} from 'react';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { Button, Card, StatusDot, Tabs } from '@stelaxis/ui';
import { border, quiet, red } from './Controls.js';
import { trainingHistory } from '../trainingCurve.js';
import { Curve } from './Metrics.js';
import { localImages, Samples } from './Samples.js';
import { Delivered } from './Delivered.js';
import { statuses } from './useRecords.js';
import { failure, obj, post, readOnly, studio, type Host } from './state.js';

export function duration(ms:number) {
  const s=Math.max(0,Math.floor(ms/1000));
  return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(x=>String(x).padStart(2,'0')).join(':');
}
const fmt=(n?:number)=>typeof n==='number'?String(Number(n.toPrecision(5))):'未知';
function Ring({run}:{run:RunRecord}){
  const [now,tick]=useState(Date.now);
  useEffect(()=>{
    if(run.status!=='running')return;
    tick(Date.now());
    const timer=setInterval(()=>tick(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[run.status]);
  const {step,totalSteps,telemetry,loss,spentCu,estimatedRunCu}=run.metrics;
  const known=typeof step==='number'&&typeof totalSteps==='number'&&totalSteps>0;
  const ratio=known?Math.min(1,Math.max(0,step/totalSteps)):0;
  const color=run.status==='failed'?'red-signal':run.status==='completed'?'green-signal':'accent';
  const cost=spentCu??estimatedRunCu;
  const eta=run.status==='running'&&typeof telemetry?.etaSec==='number'?duration(telemetry.etaSec*1000):'—';
  return <div className="flex flex-col items-center gap-3">
    <div role="progressbar" aria-label="训练进度" aria-valuenow={known?Math.round(100*ratio):undefined}
      className="w-52 h-52 relative flex items-center justify-center">
      <svg className="absolute inset-0 -rotate-90" viewBox="0 0 180 180" width="100%" height="100%" aria-hidden>
        <circle cx="90" cy="90" r="78" fill="none" stroke="var(--stelaxis-surface-active)" strokeWidth="9"/>
        <circle cx="90" cy="90" r="78" fill="none" stroke={'var(--stelaxis-'+color+')'} strokeWidth="9"
          strokeLinecap="round" pathLength={100} strokeDasharray="100" strokeDashoffset={100-ratio*100}
          className="motion-safe:transition-[stroke-dashoffset] motion-safe:duration-150"/>
      </svg>
      <div className="text-center">
        <strong className="text-3xl tracking-tight">{known?(100*ratio).toFixed(ratio>=1?0:1)+'%':'—'}</strong>
        <div className="text-xs mt-1" style={quiet}>{step??'—'} / {totalSteps??'—'} 步</div>
        <div className="text-sm mt-2 font-medium" style={{color:'var(--stelaxis-'+color+')'}}>{statuses[run.status]??run.status}</div>
      </div>
    </div>
    <dl className="w-full max-w-60 text-xs space-y-2">
      {[['Loss',fmt(loss)],['剩余时间',eta],['已用时间',duration((run.finishedAt??(run.status==='running'?Math.max(run.updatedAt,now):run.updatedAt))-run.startedAt)],
        [spentCu===undefined?'估算用量':'实际用量',cost===undefined?'未知':fmt(cost)+' CU']].map(([label,v])=>
        <div key={label} className="flex justify-between gap-2"><dt style={quiet}>{label}</dt><dd className="font-medium">{v}</dd></div>)}
    </dl>
  </div>;
}
interface Props {
  host:Host;run:RunRecord;logs:()=>void;replay:()=>void;back:()=>void;resume:()=>void;comfy?:string;
}
export function Overview({host,run,logs,replay,back,resume,comfy}:Props){
  const images=localImages(run,host);
  const history=trainingHistory(run.metrics);
  const [display,select]=useState('auto');
  const completed=run.status==='completed';
  const shown=display==='auto'?images.length&&!completed?'image':'loss':display;
  const diag=run.metrics.diagnostics;
  const verified=run.metrics.verifiedHandoff;
  const legacy=readOnly(run);
  const confirm=async()=>{
    try{await host.fetchJson(studio+'/confirm-drive',post({runId:run.id}));host.toast('success','已提交挂载确认');}
    catch(e){host.toast('error','挂载未确认',failure(e));}
  };
  const rated=images.flatMap(item=>{
    const p=history.find(x=>x.step===item.step);
    return p?[{item,loss:p.validationLoss??p.loss}]:[];
  }).sort((a,b)=>a.loss-b.loss);
  const best=rated[0]?.item;
  const stopped=run.status==='stopped';
  return <div className="space-y-4">
    <Card className="p-5 lg:p-7">
      <div className="grid gap-6 items-center grid-cols-1 md:grid-cols-[232px_minmax(0,1fr)]">
        <Ring run={run}/>
        <div className="min-w-0 space-y-4">
          <div className="flex justify-end"><Tabs value={shown} onChange={select} options={[
            {value:'image',label:'最新预览图'},{value:'loss',label:'Loss 曲线'}]}/></div>
          {shown==='image'?<Samples host={host} run={run} latest/>:
            <Curve history={history} title={completed?'最终 Loss':'训练 Loss'} y={p=>p.loss} large/>}
        </div>
      </div>
      {run.metrics.message&&<p className="text-xs mt-5 border-t pt-4 break-words" style={{...border,...quiet}}>{run.metrics.message}</p>}
      {run.status==='awaiting_auth'&&!legacy&&<div className="flex items-center flex-wrap gap-2 mt-3">
        {run.metrics.authAccountEmail&&<span className="text-xs" style={quiet}>{run.metrics.authAccountEmail}</span>}
        {run.metrics.authUrl&&/^https:\/\/(accounts|drive)\.google\.com\//.test(run.metrics.authUrl)&&
          <Button onClick={()=>void host.openExternal(run.metrics.authUrl!)}>打开授权页</Button>}
        <Button onClick={()=>void confirm()}>已完成授权</Button>
      </div>}
    </Card>
    {run.status==='failed'&&!legacy&&<Card className="p-5 space-y-3">
      <div style={red} className="font-semibold">{diag?.code??(statuses[run.status]??'训练失败')}</div>
      {diag?.fact&&<p>{diag.fact}</p>}
      <StatusDot tone={verified?'active':'idle'} label={verified?'第 '+verified.step+' 步断点已同步':'没有可核实的本机断点'}/>
      <div className="flex flex-wrap gap-2"><Button onClick={logs}>查看日志</Button><Button onClick={back}>回到参数页</Button>
        {verified&&<Button variant="primary" onClick={resume}>从断点续训</Button>}</div>
    </Card>}
    {stopped&&!legacy&&verified&&<Card className="p-5 flex justify-between gap-4 items-center">
      <span>{verified.state?'第 '+verified.step+' 步完整断点已同步':'第 '+verified.step+' 步已验证权重已同步'}</span>
      <Button variant="primary" onClick={resume}>从断点续训</Button>
    </Card>}
    {run.status==='paused'&&<Card className="p-5 space-y-1"><strong>暂停断点</strong>
      <p className="text-xs" style={quiet}>{verified?.state?'第 '+verified.step+' 步完整状态已同步 · 清单 '+verified.state.manifestSha256.slice(0,12):'等待完整状态同步'}</p>
      <p className="text-xs" style={quiet}>{run.session?.status==='running'?'原会话仍运行 · '+(run.session.gpuName||run.session.hardware)+' ('+run.session.name+')':'会话已结束，恢复时需要选择显卡'}</p>
    </Card>}
    {completed&&shown!=='image'&&images.length>0&&<Card className="p-5 space-y-3">
      <h3 className="font-medium">{best?'最低 Loss 对应的采样':'最近采样'}</h3>
      <Samples host={host} run={best?{...run,metrics:{...run.metrics,samples:[best]}}:run} latest/>
    </Card>}
    {(legacy||completed||run.status==='stopped'||run.status==='failed'&&Boolean(run.metrics.localOutputPath||run.config.localOutputDir||obj(run.metrics).deliveryState))&&
      <Delivered host={host} run={run} replay={replay} comfy={comfy}/>}
  </div>;
}
