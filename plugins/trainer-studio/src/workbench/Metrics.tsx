import React, { useState } from 'react';
import type { LossHistoryPoint, RunRecord } from '@stelaxis/plugin-sdk';
import { Button, Input, MetricSparkline, Select, StatusDot, Switch } from '@stelaxis/ui';
import { downsample, extent, SeriesPlot, smooth, type PlotSeries } from './TrainingSeries.js';
import { hasTrainingSummary, trainingHistory } from '../trainingCurve.js';
import { saveText } from './Presets.js';
import { border, Group, quiet } from './Controls.js';

const concise=(n:number)=>n===0?'0':n<0.001?n.toExponential(3):String(+n.toPrecision(5));
export function Curve({history,title,y,suffix='',large=false}:{history:LossHistoryPoint[];title:string;
  y:(p:LossHistoryPoint)=>number|undefined;suffix?:string;large?:boolean}){
  const points=history.flatMap(p=>{
    const n=y(p);
    return typeof n==='number'&&Number.isFinite(n)?[{x:p.step,y:n}]:[];
  });
  const last=points.at(-1);
  const [low,high]=extent(points);
  return <div className="min-w-0 space-y-2">
    <div className="flex items-center justify-between gap-3">
      <span className="truncate text-xs font-medium" title={title} style={quiet}>{title}</span>
      <span className="font-semibold">{last?concise(last.y)+suffix:'未知'}</span>
    </div>
    <MetricSparkline height={large?225:92} points={downsample(points)} emptyText="暂无实测数据" valueFormatter={n=>concise(n)+suffix}/>
    {last&&<div className="flex justify-between gap-3 text-xs" style={quiet}>
      <span>第 {points[0]!.x} 步 · {concise(low)} – {concise(high)}{suffix}</span>{points.length>1&&<span>第 {last.x} 步</span>}
    </div>}
  </div>;
}
export function PerformanceChart({run}:{run:RunRecord}){
  const history=trainingHistory(run.metrics);
  const layers=[...new Set(history.flatMap(p=>Object.keys(p.lrMap??{})))];
  const [lr,select]=useState('');
  const key=layers.includes(lr)?lr:'';
  const [ema,setEma]=useState(false),[log,setLog]=useState(false);
  const plot=(label:string,read:(p:LossHistoryPoint)=>number|undefined,color:string):PlotSeries=>{
    const points=history.flatMap(p=>{const y=read(p);return y!==undefined&&Number.isFinite(y)?[{x:p.step,y}]:[];});
    return {label,color,points:ema?smooth(points):points};
  };
  const train=[plot('训练 Loss',p=>p.loss,'var(--stelaxis-accent)'),plot('验证 Loss',p=>p.validationLoss,'var(--stelaxis-green-signal)')];
  const colors=['var(--stelaxis-green-signal)','var(--stelaxis-amber)','var(--stelaxis-red)','var(--stelaxis-text-secondary)'];
  const rates=[plot('主学习率',p=>p.lr,'var(--stelaxis-accent)'),
    ...(key?[key]:layers.slice(0,4)).map((name,i)=>plot(name,p=>p.lrMap?.[name],colors[i]??colors[0]!))];
  const csv=()=>{
    const cell=(value:unknown)=>{
      const content=String(value??'').replace(/^([=+@-])/,(_m,start:string)=>"'"+start);
      return '"'+content.replaceAll('"','""')+'"';
    };
    const root=['step','ts','loss','validationLoss','lr','vramUsedGb','gpuUtilPct','gradNorm','secondsPerStep'] as const;
    return [[...root,...layers].map(cell).join(','),...history.map(p=>
      [...root.map(k=>p[k]),...layers.map(k=>p.lrMap?.[k])].map(cell).join(','))].join('\r\n');
  };
  return <div className="space-y-4">
    <Group title="训练曲线" action={layers.length?<div className="w-44"><Select aria-label="学习率分组" value={key}
      onChange={e=>select(e.target.value)}><option value="">显示多个学习率</option>
      {layers.map(k=><option key={k} value={k}>{k}</option>)}</Select></div>:null}>
      <div className="flex flex-wrap gap-3">
        <Switch label="EMA 平滑" checked={ema} onChange={setEma}/><Switch label="对数坐标" checked={log} onChange={setLog}/>
        <Button size="sm" disabled={!history.length} onClick={()=>saveText(run.id+'-metrics.csv',csv(),'text/csv;charset=utf-8')}>CSV</Button>
        <Button size="sm" disabled={!history.length} onClick={()=>saveText(run.id+'-metrics.json',JSON.stringify(history,null,2))}>JSON</Button>
      </div>
      {hasTrainingSummary(run.metrics)&&<p className="text-xs" style={quiet}>早期区段与导出使用保留极值的采样点。</p>}
      <SeriesPlot title="Loss" series={train} log={log}/>
      <SeriesPlot title="学习率" series={rates} log={log}/>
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
  const [query,search]=useState('');
  const health=run.metrics.telemetry?.layerHealth;
  if (!health)return <Group title="梯度健康度"><p style={quiet}>暂无梯度采样</p></Group>;
  const layers=health.topLayers.filter(row=>row.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const maximum=Math.max(...health.topLayers.map(l=>l.updateRatio),0), gradient=Math.max(...health.topLayers.map(l=>l.gradNorm),0);
  return <Group title="梯度健康度" action={<StatusDot tone={health.status==='normal'?'active':
    health.status==='overfit'?'warning':'error'} label={state[health.status]??health.status}/>}>
    <div className="flex flex-wrap gap-4 text-xs" style={quiet}>
      <span>记录于 {new Date(run.metrics.lossHistory?.at(-1)?.ts??run.updatedAt).toLocaleString('zh-CN')}</span>
      <span>零梯度层 {health.zeroGradLayers}</span><span>梯度爆炸层 {health.explodedLayers}</span>
      <span>更新比 {concise(health.minUpdateRatio)} – {concise(health.maxUpdateRatio)}</span>
    </div>
    <Input aria-label="筛选受训层" placeholder="筛选受训层" value={query} onChange={e=>search(e.target.value)}/>
    <div className="overflow-x-auto"><div className="min-w-[510px]">
      <div className="grid grid-cols-3 gap-4 pb-2 text-xs" style={quiet}><span>层名称</span><span>更新比</span><span>梯度范数</span></div>
      {!layers.length?<p className="py-4 text-xs" style={quiet}>没有匹配的受训层</p>:
        layers.map(row=><div key={row.name} className="grid grid-cols-3 gap-4 items-center py-3 border-t text-xs" style={border}>
          <code className="truncate" title={row.name}>{row.name}</code>
          <Bar n={row.updateRatio} peak={maximum} color="var(--stelaxis-accent)"/>
          <Bar n={row.gradNorm} peak={gradient} color="var(--stelaxis-green-signal)"/>
        </div>)}
    </div></div>
  </Group>;
}
