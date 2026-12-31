import React,{ useEffect, useRef, useState } from 'react';
import { TrainControlCommandSchema, type RunRecord } from '@stelaxis/plugin-sdk';
import { Button, Input, InspectorDrawer, Modal, Select, Textarea } from '@stelaxis/ui';
import { Image, Pause, Play, Save, Square } from 'lucide-react';
import { Area, grid, keyStyle, quiet, red } from './Controls.js';
import { engine, failure, isProtected, numeric, obj, post, readOnly, studio, value, type Data, type Host } from './state.js';
import { executionText } from './ScriptReview.js';
import type { Validation } from './request.js';

type Panel='sample'|'patch'|'more'|'force'|'authorize'|'stop'|'release'|'risk';
type LiveReview={confirmation:string;step:number;hardware:string;facts:string[]};
const labels:Record<string,string>={
  applied:'已生效', duplicate:'已收到相同请求', unavailable:'当前不可用', superseded:'已被覆盖',
  too_late:'本轮已结束', rejected:'已拒绝', unconfirmed:'未确认',
};
const defaultReasons:Record<string,string>={
  rejected:'参数或当前状态不符合训练器要求', unavailable:'当前阶段或配置不支持此指令',
  too_late:'训练已进入收尾阶段', superseded:'已被更新的同类型指令替代', unconfirmed:'未收到执行确认',
};
const names:Record<string,string>={lr:'主学习率',unetLr:'主干学习率',textEncoderLr:'文本编码器学习率',
  textEncoder2Lr:'文本编码器 2 学习率',loraPlusLrRatio:'LoRA+ 学习率倍率',weightDecay:'权重衰减',maxGradNorm:'梯度裁剪上限',
  saveEverySteps:'保存间隔',steps:'采样步数',guidanceScale:'引导强度',width:'宽度',height:'高度',seed:'采样种子'};
const headings:Record<string,string>={pause:'暂停',graceful_stop:'安全保存停止',sample_now:'即时采样',patch_params:'在线调参',save_now:'手动保存'};
const patchFields=['lr','unetLr','textEncoderLr','textEncoder2Lr','loraPlusLrRatio','weightDecay','maxGradNorm','saveEverySteps'].filter(key=>
  TrainControlCommandSchema.safeParse({kind:'patch_params',requestId:'probe', [key]:1}).success);
const sampleSamplers=['euler','flowmatch','flowmatch_euler'] as const;
const sampleExtensions=['negativePrompt','seed','sampler'] as const;
type Props={run:RunRecord;host:Host;move:(config:Data)=>void};
export function RunControls({run,host,move}:Props){
  const [panel,show]=useState<Panel>();
  const [values,edit]=useState<Record<string,string>>({});
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const [pending,track]=useState<{id:string;title:string}>();
  const [permit,review]=useState<Validation>();
  const [liveReview,reviewLive]=useState<LiveReview>();
  const storageKey='stelaxis-control-pending:'+run.id+':'+String(run.config.launchAttempt??0);
  useEffect(()=>{
    track(undefined);
    reviewLive(undefined);
    show(previous=>previous==='risk'?undefined:previous);
    try{
      const saved=obj(JSON.parse(sessionStorage.getItem(storageKey)??'null'));
      if(typeof saved.id==='string'&&typeof saved.title==='string')track({id:saved.id,title:saved.title});
    }catch{}
  },[storageKey]);
  const lock=useRef(false);
  const config=obj(obj(run.config.extraConfig).stelaxisV3);
  const script=config.mode==='script';
  const url=studio+'/v3/runs/'+encodeURIComponent(run.id);
  const active=run.status==='running', paused=run.status==='paused', finished=['completed','failed','stopped'].includes(run.status);
  const ack=run.metrics.controls?.find(c=>c.requestId===pending?.id);
  useEffect(()=>{
    if(!pending||(!ack&&active))return;
    try{sessionStorage.removeItem(storageKey);}catch{}
  },[pending,ack,active,storageKey]);
  if(readOnly(run)||finished)return null;
  const last=ack??(!pending?run.metrics.controls?.at(-1):undefined);
  const awaiting=!!pending&&!ack&&active;
  const releaseAvailable=paused&&!!run.metrics.verifiedHandoff?.state&&run.session?.status==='running'&&run.session.reused===false&&
    !isProtected(run.session.hardware)&&!isProtected(run.session.gpuName??'');
  const optimizer=obj(config.optimizer);
  const patched=obj(obj(run.metrics).patchedParams);
  const lrMap=obj(run.metrics.telemetry?.lrMap);
  const currentValue=(key:string)=>{
    if(patched[key]!==undefined)return patched[key];
    if(key==='lr')return run.metrics.telemetry?.lr??optimizer.lr;
    if(key==='unetLr')return lrMap.unet??lrMap.main??optimizer.unetLr;
    if(key==='textEncoderLr')return lrMap.text_encoder??optimizer.textEncoderLr;
    if(key==='textEncoder2Lr')return lrMap.text_encoder_2??optimizer.textEncoder2Lr;
    if(key==='saveEverySteps')return obj(config.saving).saveEverySteps;
    return optimizer[key];
  };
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
    const receipt={id:requestId,title};track(receipt);show(undefined);
    try{sessionStorage.setItem(storageKey,JSON.stringify(receipt));}catch{}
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
    const r=await host.fetchJson<{accepted:boolean;selectHardware?:boolean;error?:string;liveReview?:LiveReview}>(url+'/resume',post());
    if(!r.accepted&&r.liveReview){
      reviewLive(r.liveReview);show('risk');return;
    }
    if(r.selectHardware){show(undefined);move(result.config);return;}
    if(!r.accepted)throw new Error(r.error||'原会话暂不可用');
    track(undefined);show(undefined);host.toast('success','恢复请求已受理');
  }
  const sample=()=>{
    const opts=obj(config.sampling);
    const seedPrompt=Array.isArray(opts.prompts)?value(opts.prompts[0]):'';
    const rawSampler=value(opts.sampler,'euler');
    const sampler=sampleSamplers.includes(rawSampler as typeof sampleSamplers[number])?rawSampler:'euler';
    edit({prompt:seedPrompt,steps:String(opts.steps??20),guidanceScale:String(opts.guidanceScale??4),
      width:String(opts.width??1024),height:String(opts.height??1024),seed:opts.seed==null?'':String(opts.seed),
      negativePrompt:value(opts.negativePrompt),sampler});
    show('sample');
  };
  const dispatch=async()=>{
    const arguments_:Data={};
    for(const [k,v] of Object.entries(values)){
      if(k==='prompt'||k==='negativePrompt'){
        if(v.includes('\0')||Array.from(v).length>4096)throw new Error((k==='prompt'?'本次提示词':'负向提示词')+'过长或包含非法字符');
        if(k==='prompt'||v.length>0)arguments_[k]=v;
        continue;
      }
      if(k==='sampler'){
        if(!sampleSamplers.includes(v as typeof sampleSamplers[number]))throw new Error('采样器无效');
        arguments_[k]=v;
        continue;
      }
      if(k==='samplePrompts'){
        if(!v.trim())continue;
        const lines=v.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
        if(lines.length)arguments_.samplePrompts=lines;
        continue;
      }
      if(!v.trim())continue;
      const x=Number(v);
      if(!Number.isFinite(x)||x<0||(!x&&!['saveEverySteps','guidanceScale','weightDecay','maxGradNorm','seed'].includes(k)))throw new Error(names[k]+'无效');
      if(['steps','saveEverySteps','width','height','seed'].includes(k)&&!Number.isInteger(x))throw new Error('请输入整数');
      if(['width','height'].includes(k)&&(x<64||x>8192||x%16))throw new Error('尺寸应为 64 至 8192 之间的 16 的倍数');
      if(k==='steps'&&x>1000)throw new Error('采样步数不能超过 1000');
      if(k==='seed'&&x>2_147_483_647)throw new Error('采样种子不能超过 2147483647');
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
  const release=async()=>{
    const result=await host.fetchJson<{released:boolean}>(url+'/release-paused',post({confirmRunId:run.id}));
    if(!result.released)throw new Error('GPU 会话未释放');
    show(undefined);host.toast('success','暂停断点已核对，GPU 已释放');
  };
  const current=panel==='sample'?'立即出图':'在线调参';
  const close=()=>{if(!busy){show(undefined);report('');}};
  const confirmLive=async()=>{
    if(!paused||!liveReview)throw new Error('暂停状态已变化，请重新核对');
    const result=await host.fetchJson<{accepted:boolean;error?:string}>(url+'/resume',post({confirmLiveRisk:liveReview.confirmation}));
    if(!result.accepted)throw new Error(result.error||'原会话暂不可用');
    reviewLive(undefined);track(undefined);show(undefined);host.toast('success','原会话恢复请求已受理');
  };
  const danger=panel==='force'||panel==='stop'||panel==='authorize'||panel==='release';
  const lastReason=typeof obj(last).reason==='string'&&String(obj(last).reason).trim()?String(obj(last).reason).trim():last?defaultReasons[last.status]:undefined;
  const rawPrompts=Array.isArray(patched.samplePrompts)?patched.samplePrompts:obj(config.sampling).prompts;
  const savedPrompts:string[]=Array.isArray(rawPrompts)?rawPrompts.map(item=>value(item)):[];
  return <div className="space-y-2">
    {(pending||last)&&<p role="status" className="text-xs text-center" style={quiet}>
      {pending?.title||(last?.kind?headings[last.kind]:'控制命令')} · {last?labels[last.status]:awaiting?'等待训练器确认':'任务状态已变化'}
      {lastReason?' · '+lastReason:''}
    </p>}
    {error&&!panel&&<p style={red} role="alert">{error}</p>}
    <div className="flex flex-wrap justify-center items-center gap-2">
      {!script&&active&&<Button disabled={busy||awaiting} onClick={sample}><Image size={15}/>立即出图</Button>}
      {!script&&(active||paused)&&<Button variant="primary" disabled={busy||awaiting} onClick={()=>void wrap(()=>paused?resume():send('pause','暂停'))}>
        {paused?<Play size={15}/>:<Pause size={15}/>}{paused?'恢复':'暂停'}</Button>}
      {!script&&paused&&<Button disabled={busy} onClick={()=>void wrap(async()=>{
        const input=await host.fetchJson<{config:Data}>(url+'/resume-input',post());
        move(input.config);
      })}>核对续训配置</Button>}
      {active&&<Button disabled={busy||awaiting||!!(script&&run.config.studioScriptStopRequested===true)}
        onClick={()=>void wrap(()=>script?action('/stop'):send('graceful_stop','保存后停止'))}>
        <Save size={15}/>安全保存停止</Button>}
      {releaseAvailable&&<Button disabled={busy} onClick={()=>show('release')}>暂停并释放 GPU</Button>}
      {!active&&run.status!=='finishing'&&run.status!=='cancelling'&&<Button disabled={busy}
        onClick={()=>show('stop')}><Square size={14}/>{paused?'结束暂停任务':'取消准备'}</Button>}
      {active&&<Button aria-label="更多操作" disabled={busy||awaiting} onClick={()=>show('more')}>•••</Button>}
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
        <div className={grid}>{(panel==='sample'?['steps','guidanceScale','width','height',...sampleExtensions.filter(key=>key==='seed')]:patchFields).map(k=><Area key={k} title={names[k]!}>
          <Input aria-label={names[k]} placeholder={panel==='patch'?(currentValue(k)==null?'保持原值':String(currentValue(k))):undefined}
            value={values[k]??''} onChange={e=>edit(s=>({...s,[k]:e.target.value}))}/>
        </Area>)}</div>
        {panel==='sample'?<>
          {savedPrompts.length>0&&<Select aria-label="选择已保存提示词" value="" onChange={e=>{
            if(e.target.value)edit(s=>({...s,prompt:savedPrompts[Number(e.target.value)-1]??''}));
          }}><option value="">选择已保存提示词</option>
            {savedPrompts.map((item,i)=><option key={i} value={i+1}>{i+1}. {item.slice(0,80)}</option>)}
          </Select>}
          <Area title="本次提示词"><Textarea aria-label="本次提示词" rows={5} value={values.prompt??''}
            onChange={e=>edit(s=>({...s,prompt:e.target.value}))}/></Area>
          {sampleExtensions.includes('negativePrompt')&&<Area title="负向提示词"><Textarea aria-label="负向提示词" rows={3}
            value={values.negativePrompt??''} onChange={e=>edit(s=>({...s,negativePrompt:e.target.value}))}/></Area>}
          {sampleExtensions.includes('sampler')&&<Area title="采样器"><Select aria-label="采样器" value={values.sampler??'euler'}
            onChange={e=>edit(s=>({...s,sampler:e.target.value}))}>{sampleSamplers.map(name=><option key={name}>{name}</option>)}</Select></Area>}
        </>:
          <Area title="采样提示词"><Textarea aria-label="采样提示词" rows={6} placeholder="每行一项，未修改时沿用原值"
            value={values.samplePrompts??''} onChange={e=>edit(s=>({...s,samplePrompts:e.target.value}))}/></Area>}
        {error&&<p style={red} role="alert">{error}</p>}
        <Button disabled={busy||awaiting||!active} variant="primary" onClick={()=>void wrap(dispatch)}>{panel==='sample'?'确认出图':'应用修改'}</Button>
      </div>
    </InspectorDrawer>
    <Modal dangerous open={panel==='risk'&&!!liveReview} title="重新确认续训风险" onClose={close} closeDisabled={busy}>
      <div className="space-y-4 text-sm">
        <p>从第 {liveReview?.step} 步继续，只使用原 {liveReview?.hardware} 会话。本次确认不会申请新的显卡。</p>
        <ul className="list-disc pl-5 space-y-2">{liveReview?.facts.map((fact,i)=><li key={i}>{fact}</li>)}</ul>
        {error&&<p style={red} role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button disabled={busy} data-stelaxis-cancel onClick={close}>取消</Button>
          <Button disabled={busy||!paused} variant="primary" onClick={()=>void wrap(confirmLive)}>确认原会话续训</Button>
        </div>
      </div>
    </Modal>
    <Modal dangerous open={danger} title={panel==='force'?'紧急强停训练？':panel==='authorize'?'核对恢复内容':panel==='release'?'释放暂停任务的 GPU？':'结束当前任务？'}
      onClose={close} closeDisabled={busy}>
      <div className="space-y-4 text-sm">
        {panel==='authorize'&&permit?.config?<><pre className={keyStyle+' max-h-[38vh] overflow-auto whitespace-pre-wrap break-words'}>
          {executionText(permit.config)}</pre><code data-stelaxis-copy={permit.executionReview?.sha256} role="button" tabIndex={0} aria-label="复制脚本摘要" className="break-all">{permit.executionReview?.sha256}</code></>:
          panel==='release'?<p>完整断点将重新核对。释放后，恢复训练时需要重新申请显卡。</p>:
          <p>{panel==='force'?'将终止本次训练进程，未保存的进度会丢失。':'已保存的权重和断点会保留。'}算力会话不会释放，可能继续计费。</p>}
        {error&&<p style={red}>{error}</p>}
        <div className="flex justify-end gap-2">
          <Button disabled={busy} data-stelaxis-cancel onClick={close}>取消</Button>
          <Button disabled={busy} variant={panel==='authorize'?'primary':'danger'} onClick={()=>void wrap(()=>
            panel==='authorize'?resume(true):panel==='force'?action('/emergency-stop',{confirmRunId:run.id}):panel==='release'?release():action('/stop'))}>
            {panel==='authorize'?'确认并恢复':panel==='force'?'确认强停':panel==='release'?'确认释放':'确认结束'}</Button>
        </div>
      </div>
    </Modal>
  </div>;
}
