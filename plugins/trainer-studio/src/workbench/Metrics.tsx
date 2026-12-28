import React, { useState } from 'react';
import type { LossHistoryPoint, RunRecord } from '@stelaxis/plugin-sdk';
import { MetricSparkline, Select, StatusDot } from '@stelaxis/ui';
import { border, Group, quiet } from './Controls.js';

const concise=(n:number)=>n===0?'0':n<0.001?n.toExponential(3):String(+n.toPrecision(5));
export function Curve({history,title,y,suffix='',large=false}:{history:LossHistoryPoint[];title:string;
  y:(p:LossHistoryPoint)=>number|undefined;suffix?:string;large?:boolean}){
  const points=history.flatMap(p=>{
    const n=y(p);
    return typeof n==='number'&&Number.isFinite(n)?[{x:p.step,y:n}]:[];
  });
  const last=points.at(-1);
  return <div className="min-w-0 space-y-2">
    <div className="flex items-center justify-between gap-3">
      <span className="truncate text-xs font-medium" title={title} style={quiet}>{title}</span>
      <span className="font-semibold">{last?concise(last.y)+suffix:'未知'}</span>
    </div>
    <MetricSparkline height={large?225:92} points={points} emptyText="暂无实测数据" valueFormatter={n=>concise(n)+suffix}/>
    {last&&<div className="flex justify-between gap-3 text-xs" style={quiet}>
      <span>第 {points[0]!.x} 步</span>{points.length>1&&<span>第 {last.x} 步</span>}
    </div>}
  </div>;
}
export function PerformanceChart({run}:{run:RunRecord}){
  const history=run.metrics.lossHistory??[];
  const layers=[...new Set(history.flatMap(p=>Object.keys(p.lrMap??{})))];
  const [lr,select]=useState('');
  const key=layers.includes(lr)?lr:'';
  return <div className="space-y-4">
    <Group title="训练曲线" action={layers.length?<div className="w-44"><Select aria-label="学习率分组" value={key}
      onChange={e=>select(e.target.value)}><option value="">主学习率</option>
      {layers.map(k=><option key={k} value={k}>{k}</option>)}</Select></div>:null}>
      <div className="grid gap-6 grid-cols-1 sm:grid-cols-2">
        <Curve history={history} title="训练 Loss" y={p=>p.loss}/>
        <Curve history={history} title={key||'学习率'} y={p=>key?p.lrMap?.[key]:p.lr}/>
        {history.some(p=>p.validationLoss!==undefined)&&<Curve history={history} title="验证 Loss" y={p=>p.validationLoss}/>}
      </div>
    </Group>
    <Group title="设备与步速">
      <div className="grid gap-6 grid-cols-1 sm:grid-cols-2">
        <Curve history={history} title="已用显存" y={p=>p.vramUsedGb} suffix=" GB"/>
        <Curve history={history} title="GPU 利用率" y={p=>p.gpuUtilPct} suffix="%"/>
        <Curve history={history} title="每步用时" y={p=>p.secondsPerStep} suffix=" s"/>
        <Curve history={history} title="梯度范数" y={p=>p.gradNorm}/>
      </div>
    </Group>
  </div>;
}
const state={normal:'正常',zero_grad:'零梯度',grad_explode:'梯度爆炸',overfit:'过拟合信号'};
function Bar({n,peak,color}:{n:number;peak:number;color:string}){
  return <div className="flex items-center gap-2">
    <span className="flex-1 rounded-full overflow-hidden h-2" style={{background:'var(--stelaxis-surface-active)'}}>
      <span className="block h-full rounded-full" style={{background:color,width:(peak?n/peak*100:0)+'%'}}/>
    </span><code className="w-20 text-right text-xs">{concise(n)}</code>
  </div>;
}
export function GradientChart({run}:{run:RunRecord}){
  const health=run.metrics.telemetry?.layerHealth;
  if (!health)return <Group title="梯度健康度"><p style={quiet}>暂无梯度采样</p></Group>;
  const layers=health.topLayers.slice(0,12);
  const maximum=Math.max(...layers.map(l=>l.updateRatio),0), gradient=Math.max(...layers.map(l=>l.gradNorm),0);
  return <Group title="梯度健康度" action={<StatusDot tone={health.status==='normal'?'active':
    health.status==='overfit'?'warning':'error'} label={state[health.status]}/>}>
    <div className="flex flex-wrap gap-4 text-xs" style={quiet}>
      <span>零梯度层 {health.zeroGradLayers}</span><span>梯度爆炸层 {health.explodedLayers}</span>
      <span>更新比 {concise(health.minUpdateRatio)} – {concise(health.maxUpdateRatio)}</span>
    </div>
    <div className="overflow-x-auto"><div className="min-w-[510px]">
      <div className="grid grid-cols-3 gap-4 pb-2 text-xs" style={quiet}><span>层名称</span><span>更新比</span><span>梯度范数</span></div>
      {layers.map((row,i)=><div key={i} className="grid grid-cols-3 gap-4 items-center py-3 border-t text-xs" style={border}>
        <code className="truncate" title={row.name}>{row.name}</code>
        <Bar n={row.updateRatio} peak={maximum} color="var(--stelaxis-accent)"/>
        <Bar n={row.gradNorm} peak={gradient} color="var(--stelaxis-green-signal)"/>
      </div>)}
    </div></div>
  </Group>;
}
