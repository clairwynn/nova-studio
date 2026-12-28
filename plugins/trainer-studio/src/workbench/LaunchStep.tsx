import React from 'react';
import { Button, Modal, StatusDot, Switch } from '@stelaxis/ui';
import { Play, RefreshCw } from 'lucide-react';
import { border, Group, quiet, red } from './Controls.js';
import { dataIssue } from './DatasetStep.js';
import { hardwareIssue, type DeviceState } from './HardwareStep.js';
import { ScriptReview } from './ScriptReview.js';
import { obj, rows, value, type Form } from './state.js';
import type { Preflight } from './usePreflight.js';

function Stat({title,text}:{title:string;text:string}){
  return <div className="rounded-2xl min-w-0 px-5 py-4 border" style={{...border,background:'var(--stelaxis-surface-elevated)'}}>
    <div className="text-xs" style={quiet}>{title}</div>
    <div className="mt-2 font-semibold text-lg tabular-nums break-words">{text}</div>
  </div>;
}
function time(secs?:number|null){
  if(secs==null||!Number.isFinite(secs))return '未知';
  if(secs<60)return Math.ceil(secs)+' 秒';
  if(secs<3600)return Math.ceil(secs/60)+' 分钟';
  return Math.floor(secs/3600)+' 小时 '+Math.floor(secs/60)%60+' 分';
}
const names:Record<string,string>={token:'源站权限',dataset:'数据集',vram:'显存预算',disk:'临时盘空间',assets:'资产可达性'};

export function LaunchStep({form,gate,device,paused}:{form:Form;gate:Preflight;device:DeviceState;paused?:string}){
  const state=gate.result;
  const {settings:s,config}=form.sheet;
  const facts=state?.report;
  const estimate=facts?.estimate??state?.validation?.estimate;
  const gb=estimate?.estimatedGb;
  const capacity=facts?.availableVramGb;
  const vram=form.mode==='script'?'不预估':gb==null?'未知':gb.toFixed(1)+(capacity?' / '+capacity.toFixed(1):'')+' GB';
  const cost=facts?.estimatedCu;
  const base=state?.validation?.config??config;
  const sources=rows(base.datasets);
  const errors=state?.validation?.errors;
  const clues:Record<string,string>={
    dataset:dataIssue(form), vram:hardwareIssue(form,device),
    token:form.mode==='engine'&&!s.evidence?'请先检查模型并确认来源':'',
    assets:base.initWeightsPath&&!s.initSha256&&!s.handoff?'初始权重尚未核对':'',
  };
  return <div className="space-y-4">
    <div className="grid gap-3 grid-cols-1 sm:grid-cols-3">
      <Stat title="预计显存" text={vram}/>
      <Stat title="预计耗时" text={time(estimate?.estimatedSeconds)}/>
      <Stat title="预计花费" text={cost==null||device.info?.balance==null?'未知':cost.toFixed(2)+' CU'}/>
    </div>
    <Group title={value(base.jobName)||'训练任务'} action={<Button size="sm" variant="ghost" disabled={gate.busy||device.busy}
      onClick={gate.refresh}><RefreshCw size={14}/>重新检查</Button>}
      sub={[form.mode==='script'?'自定义脚本':form.catalog.packs.find(p=>p.id===base.modelPackId)?.name||value(base.modelPackId),
        s.hardware,sources.length+' 份数据',base.horizonMode==='epochs'?String(base.epochs)+' 轮':String(base.steps)+' 步'].join('  /  ')}>
      {Object.entries(names).map(([id,label])=>{
        const check=state?.checks?.find(c=>c.id===id);
        const hint=clues[id];
        const severity=check?.severity??(hint?'error':'idle');
        const tone=severity==='ok'?'active':severity;
        return <div key={id} className="flex items-start gap-4 text-[13px]">
          <div className="flex shrink-0 gap-2 items-center w-28"><StatusDot tone={tone}/>{label}</div>
          <p style={severity==='error'?red:quiet} className="min-w-0 break-words">
            {check?.detail||hint||(state?'待核对':'正在核对…')}
          </p>
        </div>;
      })}
      {form.mode==='engine'&&!paused&&<div className="flex justify-between items-center gap-3 border-t pt-4" style={border}>
        <div><div>1 步试跑探测</div><p className="text-xs mt-1" style={quiet}>分配显卡后执行一次独立更新，计入会话用量。</p></div>
        <Switch ariaLabel="1 步试跑探测" checked={s.smoke} disabled={gate.busy} onChange={v=>form.options({smoke:v})}/>
      </div>}
      {paused&&<div style={quiet} className="break-all text-xs">已绑定暂停任务 · {value(base.resumeStatePath)}</div>}
      {form.mode==='engine'&&!paused&&form.catalog.workflow&&<div className="flex justify-between items-center gap-3">
        <span>掉卡自动接力</span><Switch ariaLabel="掉卡自动接力" checked={s.autoRelayOnDisconnect}
          disabled={gate.busy||obj(base.saving).saveState===false&&!s.autoRelayOnDisconnect} onChange={v=>form.options({autoRelayOnDisconnect:v})}/>
      </div>}
    </Group>
    {state?.review&&<ScriptReview gate={gate}/>}
    {!!errors?.length&&<Group title="需要检查的字段">
      {errors.map((x,i)=><div key={i} className="flex flex-wrap gap-3 text-sm"><code style={quiet}>{x.field}</code>{x.fact}</div>)}
    </Group>}
    {!!facts?.risks.length&&<Group title="启动前确认">
      {facts.risks.map((x,i)=><div key={i} className="text-sm">{x.fact}</div>)}
    </Group>}
    {gate.error&&<p style={red} role="alert">{gate.error}</p>}
    <Modal dangerous open={!!gate.confirm} onClose={gate.cancel} title="确认继续启动" closeDisabled={gate.busy}>
      <div className="space-y-4 text-sm">
        {facts?.risks.map((x,i)=><p key={i}>{x.fact}</p>)}
        <div className="flex justify-end gap-2">
          <Button data-stelaxis-cancel disabled={gate.busy} onClick={gate.cancel}>取消</Button>
          <Button variant="primary" disabled={gate.busy||!!gate.block} onClick={()=>{if(gate.confirm)void gate.submit(gate.confirm,true);}}>
            {gate.confirm==='start'?'确认继续启动':'确认并继续'}</Button>
        </div>
      </div>
    </Modal>
  </div>;
}
export function LaunchActions({gate,form,paused}:{gate:Preflight;form:Form;paused?:string}){
  const disabled=gate.busy||!!gate.block;
  const queue=form.catalog.workflow&&!paused;
  const direct=!gate.result?.request?.datasetId;
  const advanced=form.mode==='engine';
  const help=direct?'队列需要已登记的相册':'';
  return <>
    {gate.block&&<p role="status" className="min-w-0 flex-1 text-right text-xs break-words" style={quiet}>{gate.block}</p>}
    {queue&&<div className="flex flex-wrap gap-1 justify-end" title={help}>
      <Button disabled={disabled||direct} size="sm" onClick={()=>void gate.submit('queue')}>加入队列</Button>
      {advanced&&<>
        <Button disabled={disabled||direct} size="sm" onClick={()=>void gate.submit('pipeline')}>加入流水线</Button>
        <Button disabled={disabled||direct} size="sm" onClick={()=>void gate.submit('grid')}>对比实验</Button>
      </>}
    </div>}
    <Button data-testid="v3-start" variant="primary" disabled={disabled} onClick={()=>void gate.submit('start')}>
      <Play size={15}/>{gate.busy?'提交中…':paused?'恢复训练':'启动训练'}
    </Button>
  </>;
}
