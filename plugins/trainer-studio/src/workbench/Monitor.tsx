import React,{useState} from 'react';
import { ArrowLeft,Clock } from 'lucide-react';
import { Button, Badge, Tabs } from '@stelaxis/ui';
import type {RunRecord} from '@stelaxis/plugin-sdk';
import { GradientChart, PerformanceChart } from './Metrics.js';
import { Overview } from './Overview.js';
import { RunLogs } from './RunLogs.js';
import { Samples } from './Samples.js';
import { RunControls } from './RunControls.js';
import { activeRun, statuses, type Records } from './useRecords.js';
import { border, quiet } from './Controls.js';
import { readOnly, type Host, type Data } from './state.js';

const sections = [
  {value:'overview',label:'总览'},{value:'curves',label:'曲线与显存'},
  {value:'health',label:'梯度健康度'},{value:'samples',label:'预览图'},{value:'logs',label:'日志'},
];
interface Props {
  host:Host; run:RunRecord; records:Records; exit:()=>void; openHistory:()=>void; tab:string; comfy?:string;
  restore:(run:RunRecord,mode:'replay'|'initWeightsPath'|'resumeStatePath',config?:Data)=>void;
}
export function Monitor({host,run,records,exit,openHistory,tab,restore,comfy}:Props){
  const [selected,select]=useState(tab);
  const legacy=readOnly(run);
  const more=activeRun(run)&&!legacy&&run.status!=='finishing'&&run.status!=='cancelling';
  const replay=()=>restore(run,'replay');
  return <div className="flex flex-col min-h-full">
    <div className="sticky top-0 z-20 border-b" style={{...border,background:'var(--stelaxis-surface-elevated)'}}>
    <div className="px-6 py-4 flex items-center gap-3 flex-wrap">
      <Button aria-label="返回训练" variant="ghost" onClick={exit}><ArrowLeft size={16}/>返回训练</Button>
      <h1 className="truncate flex-1 font-semibold text-[22px]" title={run.title}>{run.title}</h1>
      <Badge tone={run.status==='failed'?'danger':run.status==='completed'?'success':'neutral'}>{statuses[run.status]??run.status}</Badge>
      {legacy&&<Badge>旧版只读</Badge>}
      <Button onClick={openHistory}><Clock size={14}/>历史</Button>
    </div>
    <div className="px-6 pb-2 flex flex-wrap gap-3 text-xs" style={quiet}>
      <span>{run.metrics.step??'—'} / {run.metrics.totalSteps??'—'} 步
        {typeof run.metrics.step==='number'&&typeof run.metrics.totalSteps==='number'&&run.metrics.totalSteps>0
          ?' · '+Math.min(100,Math.max(0,100*run.metrics.step/run.metrics.totalSteps)).toFixed(1)+'%':''}</span>
      <span>{run.session?.gpuName||run.session?.hardware||String(run.config.hardware??'显卡未定')}</span>
      {(run.session?.accountEmail||run.session?.accountId)&&<span>{run.session.accountEmail||run.session.accountId}</span>}
      <span>{run.metrics.autoStopped?'已自动停卡':run.autoStop?'完训自动停卡':'保留算力会话'}</span>
    </div>
    <div className="flex justify-center px-5 pb-2">
      <Tabs value={selected} onChange={select} options={sections} className="flex-wrap"/>
    </div>
    </div>
    <div className="mx-auto flex-1 space-y-4 w-full min-w-0 max-w-5xl px-6 py-5">
      {legacy&&<p className="text-xs" style={quiet}>旧版引擎已退役，保留当时记录的日志与文件路径。</p>}
      {records.error&&<p role="status" style={quiet}>{records.error}</p>}
      {selected==='overview'?<Overview host={host} run={run} comfy={comfy} logs={()=>select('logs')} replay={replay} back={replay}
        resume={()=>restore(run,run.metrics.verifiedHandoff?.state?'resumeStatePath':'initWeightsPath')}/>:
        selected==='curves'?<PerformanceChart run={run}/>:selected==='health'?<GradientChart run={run}/>:
        selected==='samples'?<Samples run={run} host={host}/>:<RunLogs run={run} host={host} items={records.logs}/>}
    </div>
    {more&&<div className="sticky bottom-0 py-4 px-5 border-t z-10" style={{...border,background:'var(--stelaxis-surface-elevated)'}}>
      <RunControls host={host} run={run} move={cfg=>restore(run,'resumeStatePath',cfg)}/>
    </div>}
  </div>;
}
