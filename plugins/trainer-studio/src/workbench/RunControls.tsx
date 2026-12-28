import React,{ useRef, useState } from 'react';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { Button, Input, InspectorDrawer, Modal, Textarea } from '@stelaxis/ui';
import { Image, Pause, Play, Save, Square } from 'lucide-react';
import { Area, grid, keyStyle, quiet, red } from './Controls.js';
import { engine, failure, numeric, obj, post, readOnly, studio, value, type Data, type Host } from './state.js';
import { executionText } from './ScriptReview.js';
import type { Validation } from './request.js';

type Panel='sample'|'patch'|'more'|'force'|'authorize'|'stop';
const labels:Record<string,string>={
  applied:'已生效', duplicate:'已收到相同请求', unavailable:'当前不可用', superseded:'已被覆盖',
  too_late:'本轮已结束', rejected:'已拒绝', unconfirmed:'未确认',
};
const names:Record<string,string>={lr:'主学习率',unetLr:'主干学习率',textEncoderLr:'文本编码器学习率',
  saveEverySteps:'保存间隔',steps:'采样步数',guidanceScale:'引导强度',width:'宽度',height:'高度'};
type Props={run:RunRecord;host:Host;move:(config:Data)=>void};
export function RunControls({run,host,move}:Props){
  const [panel,show]=useState<Panel>();
  const [values,edit]=useState<Record<string,string>>({});
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const [pending,track]=useState<{id:string;title:string}>();
  const [permit,review]=useState<Validation>();
  const lock=useRef(false);
  const config=obj(obj(run.config.extraConfig).stelaxisV3);
  const script=config.mode==='script';
  const url=studio+'/v3/runs/'+encodeURIComponent(run.id);
  const active=run.status==='running', paused=run.status==='paused', finished=['completed','failed','stopped'].includes(run.status);
  if(readOnly(run)||finished)return null;
  const ack=run.metrics.controls?.find(c=>c.requestId===pending?.id);
  const wrap=async(fn:()=>Promise<void>)=>{
    if(lock.current)return;
    wait(true);lock.current=true;report('');
    try{await fn();}catch(e){report(failure(e));}
    finally{wait(false);lock.current=false;}
  };
  async function send(kind:string,title:string,data:Data={}){
    const requestId=crypto.randomUUID();
    const next=await host.fetchJson<{accepted:boolean;requestId:string}>(url+'/control',post({kind,requestId,...data}));
    if(!next.accepted||next.requestId!==requestId)throw new Error('训练器未接受此次操作');
    track({id:requestId,title});show(undefined);
  }
  async function resume(approved=false){
    const input=await host.fetchJson<{config:Data}>(url+'/resume-input',post());
    const result=await host.fetchJson<Validation>(engine+'/validate',post({config:input.config}));
    if(!result.ok||!result.config)throw new Error(result.errors[0]?.fact||'恢复配置不可用');
    if(result.executionReview?.required){
      if(!approved||permit?.executionReview?.sha256!==result.executionReview.sha256){
        review(result);show('authorize');return;
      }
      await host.fetchJson(engine+'/execution-confirm',post({config:result.config,sha256:result.executionReview.sha256,accepted:true}));
    }
    const r=await host.fetchJson<{accepted:boolean;selectHardware?:boolean;error?:string}>(url+'/resume',post());
    if(r.selectHardware){show(undefined);move(result.config);return;}
    if(!r.accepted)throw new Error(r.error||'原会话暂不可用');
    track(undefined);show(undefined);host.toast('success','恢复请求已受理');
  }
  const sample=()=>{
    const opts=obj(config.sampling);
    const seed=Array.isArray(opts.prompts)?value(opts.prompts[0]):'';
    edit({prompt:seed,steps:String(opts.steps??20),guidanceScale:String(opts.guidanceScale??4),
      width:String(opts.width??1024),height:String(opts.height??1024)});
    show('sample');
  };
  const dispatch=async()=>{
    const arguments_:Data={};
    for(const [k,v] of Object.entries(values)){
      if(k==='prompt'){arguments_.prompt=v;continue;}
      if(k==='samplePrompts'){arguments_.samplePrompts=v.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);continue;}
      if(!v.trim())continue;
      const x=Number(v);
      if(!Number.isFinite(x)||x<0||(!x&&!['saveEverySteps','guidanceScale'].includes(k)))throw new Error(names[k]+'无效');
      if(['steps','saveEverySteps','width','height'].includes(k)&&!Number.isInteger(x))throw new Error('请输入整数');
      if(['width','height'].includes(k)&&(x<64||x>8192||x%16))throw new Error('尺寸应为 64 至 8192 之间的 16 的倍数');
      if(k==='steps'&&x>1000)throw new Error('采样步数不能超过 1000');
      arguments_[k]=x;
    }
    if(panel==='sample'){
      if(['steps','guidanceScale','width','height'].some(k=>numeric(arguments_[k])===null))throw new Error('请填写采样步数、引导强度和尺寸');
      await send('sample_now','即时采样',arguments_);
    }else{
      if(!Object.keys(arguments_).length)throw new Error('请填写需要修改的参数');
      await send('patch_params','在线调参',arguments_);
    }
  };
  const action=async(path:string,data:Data={})=>{
    const result=await host.fetchJson<{accepted:boolean;error?:string}>(url+path,post(data));
    if(!result.accepted)throw new Error(result.error||'操作未被接受');
    show(undefined);
  };
  const current=panel==='sample'?'立即出图':'在线调参';
  const close=()=>{if(!busy){show(undefined);report('');}};
  const danger=panel==='force'||panel==='stop'||panel==='authorize';
  return <div className="space-y-2">
    {pending&&<p role="status" className="text-xs text-center" style={quiet}>
      {pending.title} · {ack?labels[ack.status]:'等待训练器确认'}
    </p>}
    {error&&!panel&&<p style={red} role="alert">{error}</p>}
    <div className="flex flex-wrap justify-center items-center gap-2">
      {!script&&active&&<Button disabled={busy} onClick={sample}><Image size={15}/>立即出图</Button>}
      {!script&&(active||paused)&&<Button variant="primary" disabled={busy} onClick={()=>void wrap(()=>paused?resume():send('pause','暂停'))}>
        {paused?<Play size={15}/>:<Pause size={15}/>}{paused?'恢复':'暂停'}</Button>}
      {active&&!script&&<Button disabled={busy} onClick={()=>void wrap(()=>send('graceful_stop','保存后停止'))}>
        <Save size={15}/>安全保存停止</Button>}
      {!active&&run.status!=='finishing'&&run.status!=='cancelling'&&<Button disabled={busy}
        onClick={()=>show('stop')}><Square size={14}/>{paused?'结束暂停任务':'取消准备'}</Button>}
      {active&&<Button aria-label="更多操作" disabled={busy} onClick={()=>show('more')}>•••</Button>}
    </div>
    <InspectorDrawer open={panel==='more'} title="更多操作" onClose={close}>
      <div className="flex flex-col gap-3">
        {!script&&<><Button disabled={busy} onClick={()=>void wrap(()=>send('save_now','手动保存'))}>手动保存</Button>
          <Button disabled={busy} onClick={()=>{edit({});show('patch');}}>在线调参</Button></>}
        <Button disabled={busy} variant="danger" onClick={()=>show('force')}>紧急强停</Button>
        {error&&<p style={red}>{error}</p>}
      </div>
    </InspectorDrawer>
    <InspectorDrawer open={panel==='sample'||panel==='patch'} title={current} onClose={close}>
      <div className="space-y-4">
        <div className={grid}>{(panel==='sample'?['steps','guidanceScale','width','height']:
          ['lr','unetLr','textEncoderLr','saveEverySteps']).map(k=><Area key={k} title={names[k]!}>
          <Input aria-label={names[k]} placeholder={panel==='patch'?'保持原值':undefined}
            value={values[k]??''} onChange={e=>edit(s=>({...s,[k]:e.target.value}))} inputMode="decimal"/>
        </Area>)}</div>
        {panel==='sample'?<Area title="本次提示词"><Textarea aria-label="本次提示词" rows={6} value={values.prompt??''}
          onChange={e=>edit(s=>({...s,prompt:e.target.value}))}/></Area>:
          <Area title="采样提示词"><Textarea aria-label="采样提示词" rows={6} placeholder="每行一项，未修改时沿用原值"
            value={values.samplePrompts??''} onChange={e=>edit(s=>({...s,samplePrompts:e.target.value}))}/></Area>}
        {error&&<p style={red} role="alert">{error}</p>}
        <Button disabled={busy||!active} variant="primary" onClick={()=>void wrap(dispatch)}>{panel==='sample'?'确认出图':'应用修改'}</Button>
      </div>
    </InspectorDrawer>
    <Modal dangerous open={danger} title={panel==='force'?'紧急强停训练？':panel==='authorize'?'核对恢复内容':'结束当前任务？'}
      onClose={close} closeDisabled={busy}>
      <div className="space-y-4 text-sm">
        {panel==='authorize'&&permit?.config?<><pre className={keyStyle+' max-h-[38vh] overflow-auto whitespace-pre-wrap break-words'}>
          {executionText(permit.config)}</pre><code data-stelaxis-copy={permit.executionReview?.sha256} role="button" tabIndex={0} aria-label="复制脚本摘要" className="break-all">{permit.executionReview?.sha256}</code></>:
          <p>{panel==='force'?'将终止本次训练进程，未保存的进度会丢失。':'已保存的权重和断点会保留。'}算力会话不会释放，可能继续计费。</p>}
        {error&&<p style={red}>{error}</p>}
        <div className="flex justify-end gap-2">
          <Button disabled={busy} data-stelaxis-cancel onClick={close}>取消</Button>
          <Button disabled={busy} variant={panel==='authorize'?'primary':'danger'} onClick={()=>void wrap(()=>
            panel==='authorize'?resume(true):panel==='force'?action('/emergency-stop',{confirmRunId:run.id}):action('/stop'))}>
            {panel==='authorize'?'确认并恢复':panel==='force'?'确认强停':'确认结束'}</Button>
        </div>
      </div>
    </Modal>
  </div>;
}
