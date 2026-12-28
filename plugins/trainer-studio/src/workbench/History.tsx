import React,{useState} from 'react';
import type {RunRecord} from '@stelaxis/plugin-sdk';
import { Badge, Button, InspectorDrawer, Modal } from '@stelaxis/ui';
import { border, quiet } from './Controls.js';
import { duration } from './Overview.js';
import { readOnly } from './state.js';
import { statuses, type Records } from './useRecords.js';

interface Props {
  records:Records;
  close:()=>void;
  view:(id:string,logs?:boolean)=>void;
  choose:(run:RunRecord,mode:'replay'|'initWeightsPath'|'resumeStatePath')=>void;
}
export function History({records,close,choose,view}:Props){
  const [origin,select]=useState<RunRecord>();
  const [limit,more]=useState(25);
  return <InspectorDrawer open title="历史" onClose={close} wide>
    {records.error&&<div role="alert" className="flex justify-between gap-2">
      {records.error}<Button size="sm" onClick={records.reload}>重试</Button>
    </div>}
    {!records.history.length&&<p style={quiet}>{records.loaded?'暂无训练记录':'正在读取历史…'}</p>}
    {records.history.slice(0,limit).map(r=>{
      const legacy=readOnly(r);
      const available=!!r.metrics.verifiedHandoff?.weights;
      const label=legacy?'旧版引擎已退役':!available?'没有已同步的真实断点':undefined;
      const paused=r.status==='paused';
      return <article key={r.id} className="space-y-2 border-b pb-4 text-sm" style={border}>
        <div className="flex gap-2 flex-wrap items-center">
          <h3 className="font-semibold break-words min-w-0">{r.title}</h3>
          <Badge tone={r.status==='failed'?'danger':r.status==='completed'?'success':'neutral'}>{statuses[r.status]??r.status}</Badge>
          {legacy&&<Badge>旧版只读</Badge>}
          <span className="ml-auto text-xs" style={quiet}>{new Date(r.startedAt).toLocaleString('zh-CN',{hour12:false})}</span>
        </div>
        <div style={quiet} className="flex gap-x-4 gap-y-1 flex-wrap text-xs tabular-nums">
          <span>{r.metrics.step??'—'} / {r.metrics.totalSteps??'—'} 步</span>
          <span>{duration((r.finishedAt??r.updatedAt)-r.startedAt)}</span><span>{r.engineId||'引擎未记录'}</span>
        </div>
        <code data-stelaxis-copy={r.id} role="button" tabIndex={0} aria-label="复制任务编号" className="break-all text-xs" style={quiet}>{r.id}</code>
        <div className="flex gap-2 flex-wrap">
          <Button size="sm" onClick={()=>view(r.id)}>查看详情</Button>
          <Button size="sm" onClick={()=>choose(r,'replay')} disabled={legacy} title={legacy?label:undefined}>复用配置</Button>
          <Button size="sm" onClick={()=>paused?view(r.id):select(r)} disabled={legacy||!available} title={label}>从断点续训</Button>
          <Button size="sm" variant="ghost" onClick={()=>view(r.id,true)}>查看日志</Button>
        </div>
        {legacy&&<p className="text-xs break-all" style={quiet}>旧版引擎已退役 {r.metrics.localOutputPath}</p>}
      </article>;
    })}
    {records.history.length>limit&&<Button onClick={()=>more(n=>n+25)}>显示更多</Button>}
    <Modal open={!!origin} title="选择训练起点" onClose={()=>select(undefined)}>
      <div className="space-y-4 text-sm">
        <p>第 {origin?.metrics.verifiedHandoff?.step} 步 · {origin?.title}</p>
        <p className="break-all text-xs" style={quiet}>{origin?.metrics.verifiedHandoff?.weights.path}</p>
        <Button onClick={()=>origin&&choose(origin,'initWeightsPath')}>只加载权重</Button>
        {origin?.metrics.verifiedHandoff?.state&&<div className="space-y-2">
          <p className="text-xs" style={quiet}>恢复训练步数、优化器、调度器和随机状态。</p>
          <Button variant="primary" onClick={()=>choose(origin,'resumeStatePath')}>恢复完整状态</Button>
        </div>}
      </div>
    </Modal>
  </InspectorDrawer>;
}
