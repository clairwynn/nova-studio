import React,{useState} from 'react';
import {Badge,Button,Card,CardContent,EmptyState,Modal} from '@stelaxis/ui';
import type {GridComparisonRow,QueueItemStatus,WorkflowQueueItem as Item,WorkflowStateSnapshot} from './types.js';
import {WorkflowCancelDialog} from './WorkflowDraftSummary.js';

export type Act=(url:string,data:unknown,label:string)=>Promise<boolean>;
const labels:Record<QueueItemStatus,string>={queued:'排队中',waiting_schedule:'定时等待',dispatching:'派发中',running:'运行中',
  cancelling:'取消中',relay_pending:'待接力',paused:'已暂停',completed:'已完成',failed:'失败',cancelled:'已取消'};
const terminal=(i:Item)=>['completed','failed','cancelled'].includes(i.status);
const canCancel=(i:Item)=>!terminal(i)&&(i.status!=='cancelling'||i.cancelRequestStatus==='failed');
const amount=(v?:number|null)=>v==null?'未知':String(Number(v.toFixed(4)));
const edgeLabels={initWeightsPath:'沿用权重',resumeStatePath:'完整续训',none:'独立开始'};
function Stages({item}:{item:Item}){
  const p=item.pipeline!;
  return <div className="space-y-2">
    <ol className="flex gap-2 overflow-x-auto pb-1">
      {p.stages.map((stage,n)=><li key={n} className="shrink-0 rounded-xl px-3 py-2 text-xs min-w-32"
        style={{background:n===p.index?'var(--stelaxis-accent-soft)':'var(--stelaxis-surface-hover)'}}>
        <b className="block max-w-48 truncate">{n+1}　{stage.title}</b>
        <p className="mt-1 opacity-75">{p.completed[n]?'已完成 · '+p.completed[n]!.step+' 步':edgeLabels[stage.handoffMode]}</p>
      </li>)}
    </ol>
    {p.pushFinalToComfy&&<p className="text-xs">末段推送 · {p.push==='done'?'已送达':p.push==='submitting'?
      '等待确认，不重复提交':p.pushError||'等待完训'}</p>}
  </div>;
}
export function QueueCards({state,act,busy,pipelines=false}:{state:WorkflowStateSnapshot;act:Act;busy:boolean;pipelines?:boolean}){
  const [cancel,setCancel]=useState<string>(),[remove,setRemove]=useState<string>();
  const ordered=state.items.slice().sort((a,b)=>Number(terminal(a))-Number(terminal(b))||
    Number(!!b.activeRunId)-Number(!!a.activeRunId)||b.priority-a.priority||
    Number(b.status==='relay_pending')-Number(a.status==='relay_pending')||a.createdAt-b.createdAt||a.id.localeCompare(b.id));
  const waiting=ordered.filter(i=>!terminal(i)&&!i.activeRunId&&!i.pendingDispatchKey);
  const rows=pipelines?ordered.filter(i=>i.pipeline):ordered;
  const target=ordered.find(i=>i.id===remove&&!i.activeRunId&&!i.pendingDispatchKey);
  const change=(item:Item,op:string,msg:string)=>act('/queue/'+encodeURIComponent(item.id)+'/change',{op},msg);
  if(!rows.length)return <Card><EmptyState title={pipelines?'还没有流水线':'队列为空'}
    description={pipelines?'可按顺序组合已核验的训练配置。':'从训练页选择一份配置，或点击新建安排任务。'}/></Card>;
  return <div className="space-y-3">
    {rows.map(i=>{
      const done=terminal(i),at=waiting.indexOf(i),cost=i.metrics.reportedCu;
      const op=(action:string,title:string,disabled=false)=><Button size="sm" variant="secondary" disabled={busy||disabled}
        onClick={()=>void change(i,action,'已提交'+title+'请求')}>{title}</Button>;
      return <Card key={i.id} data-testid={'queue-row-'+i.id}><CardContent className="space-y-3">
        <div className="flex flex-wrap justify-between gap-3 items-center">
          <div className="space-y-1.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <b className="text-sm break-all">{i.title}</b>
              <Badge tone={i.status==='failed'?'danger':i.status==='completed'?'success':i.status==='paused'?'warning':'accent'}>{labels[i.status]}</Badge>
              {!!i.relayCount&&<Badge tone="warning">接力 {i.relayCount}/{i.maxAutoRelays}</Badge>}
            </div>
            <div className="flex gap-3 flex-wrap text-xs tabular-nums text-[var(--stelaxis-text-secondary)]">
              {i.blockedReason?.includes('余额')&&<Badge tone="warning">{/未知|过期|不明/.test(i.blockedReason)?'余额待核对':'余额不足'}</Badge>}
              <span>预计 {amount(i.estimatedCu||null)} CU{i.payload.cuRateSource==='reference'&&i.payload.cuBasis!=='manual'?'（参考价）':''}</span>
              <span>实际 {amount(cost)} CU</span>
              {i.scheduleAt&&<span>{new Date(i.scheduleAt).toLocaleString()}</span>}
              {i.latestCheckpointPath&&<button type="button" data-stelaxis-copy={i.latestCheckpointPath} aria-label="复制断点路径" title={i.latestCheckpointPath}>已回传断点 {i.lastCheckpointStep||''}</button>}
            </div>
          </div>
          <div className="flex gap-1.5 flex-wrap items-center">
            {at>=0&&<>{op('up','上移',at===0)}{op('down','下移',at===waiting.length-1)}</>}
            {i.status==='paused'&&!i.pendingDispatchKey?op('resume','恢复',state.paused):
              (at>=0||i.status==='running')&&op('pause','暂停')}
            {(['cancelled','failed'].includes(i.status)
              ||Boolean(i.blockedReason)&&['waiting_schedule','queued','relay_pending'].includes(i.status)&&!i.pendingDispatchKey&&!i.activeRunId)
              &&op('retry','重试')}
            {canCancel(i)&&!i.pendingDispatchKey&&<Button size="sm" variant="ghost" data-testid={'workflow-cancel-'+i.id} disabled={busy}
              onClick={()=>setCancel(i.id)}>{i.status==='cancelling'?'重试取消':'取消'}</Button>}
            {!i.activeRunId&&!i.pendingDispatchKey&&<Button size="sm" variant="ghost" disabled={busy}
              onClick={()=>setRemove(i.id)}>删除</Button>}
          </div>
        </div>
        {(i.blockedReason||i.lastError)&&<p className="text-xs break-words" style={{color:'var(--stelaxis-amber)'}}>{i.blockedReason||i.lastError}</p>}
        {!!i.pendingDispatchKey&&i.status==='paused'&&<div className="flex gap-2 items-center text-xs">
          <span>上次派发尚未确认，请核对训练历史。</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={()=>setCancel(i.id)}>确认未受理并取消</Button></div>}
        {i.pipeline&&<Stages item={i}/>}
      </CardContent></Card>;
    })}
    <WorkflowCancelDialog item={ordered.find(i=>i.id===cancel&&canCancel(i))??null} busy={busy} onClose={()=>setCancel(undefined)}
      onConfirm={async i=>{
        if(await act('/queue/'+encodeURIComponent(i.id)+'/cancel',{reason:'用户取消',stopSession:false,
          confirmNotAccepted:!!i.pendingDispatchKey&&i.status==='paused'},'已请求取消'))setCancel(undefined);
      }}/>
    {target&&<Modal open dangerous title="删除队列记录" onClose={()=>setRemove(undefined)} closeDisabled={busy}>
      <p className="text-sm break-all">从队列移除「{target.title}」。本机的权重、断点和训练历史会保留。</p>
      <div className="mt-4 flex justify-end gap-2">
        <Button data-stelaxis-cancel variant="ghost" disabled={busy} onClick={()=>setRemove(undefined)}>取消</Button>
        <Button variant="danger" disabled={busy} onClick={async()=>{if(await change(target,'delete','已删除记录'))setRemove(undefined);}}>确认删除</Button>
      </div>
    </Modal>}
  </div>;
}
export function ExperimentResults({state,base}:{state:WorkflowStateSnapshot;base:string}){
  return <div className="space-y-3">{state.batches.slice().reverse().map(batch=>{
    const rows=state.comparisons.filter(i=>i.batchId===batch.id);
    return <Card key={batch.id}><CardContent className="space-y-3">
      <h3 className="text-sm font-semibold">{batch.name} · {rows.length} 组</h3>
      <div className="overflow-x-auto"><table className="text-xs tabular-nums w-full text-left">
        <thead><tr>{['组别与参数','状态','最终 Loss','用时','实际 CU','诊断','采样'].map(t=>
          <th key={t} className="whitespace-nowrap p-2">{t}</th>)}</tr></thead>
        <tbody>{rows.map((row:GridComparisonRow)=><tr key={row.queueId} className="border-t border-[var(--stelaxis-border)]">
          <td className="max-w-56 p-2 break-words">{row.title}<p className="opacity-70">{Object.entries(row.values??{}).map(([k,v])=>k+' '+v).join(' · ')}</p></td>
          <td className="p-2">{labels[row.status]}</td><td className="p-2">{row.finalLoss??'—'}</td>
          <td className="p-2">{row.durationSec==null?'—':row.durationSec+' 秒'}</td><td className="p-2">{amount(row.reportedCu)}</td>
          <td className="p-2 break-all max-w-44">{row.diagnosticCode??'—'} {row.fact??''}</td>
          <td className="p-2">{row.samplePreviewUrl?.startsWith('/api/')&&!row.samplePreviewUrl.includes('..')?
            <img className="w-16 h-16 rounded-lg object-cover" src={base+row.samplePreviewUrl} loading="lazy" alt="采样"/>:'—'}</td>
        </tr>)}</tbody>
      </table></div>
    </CardContent></Card>;
  })}</div>;
}
