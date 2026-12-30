import React,{useEffect,useState} from 'react';
import {useDraftGuard,Button,Input,Modal,Select,Switch} from '@stelaxis/ui';
import {configFor,object} from './queuePolicy.js';
import {ConfigChoice,type ComposerProps} from './ConfigChoice.js';

type Step={name:string;id:string;mode:string;lr:string;resolution:string;datasetId:string;length:string;budget:string};
const modes=[['initWeightsPath','使用上阶段权重'],['resumeStatePath','恢复完整状态'],['none','不传递']];
export function PipelineEditor({host,state,busy,act,choices,close,datasets}:ComposerProps&{
  datasets:{id:string;name:string;providerId?:string}[];
}){
  const make=(n:number,id=choices[0]?.id??''):Step=>({name:'阶段 '+n,id,mode:'initWeightsPath',lr:'',resolution:'',datasetId:'',length:'',budget:''});
  const [name,setName]=useState(''),[steps,setSteps]=useState([make(1)]);
  const [notify,toggle]=useState(true),[push,publish]=useState(false),[relay,auto]=useState(state.defaultAutoRelay);
  const [target,append]=useState('');
  const [error,report]=useState('');
  const [comfyTarget,setComfyTarget]=useState('');
  const [comfyTargets,setComfyTargets]=useState<{id:string;label:string}[]>([]);
  const [listing,setListing]=useState(false),[targetError,setTargetError]=useState('');
  useEffect(()=>{
    if(!push||target)return;
    const controller=new AbortController();
    const refresh=()=>{
      setListing(true);setTargetError('');
      void host.fetchJson<{items:{id:string;label:string}[]}>('/api/plugins/stelaxis.workflow-automation/comfy-targets',{signal:controller.signal})
        .then(result=>{
          if(controller.signal.aborted)return;
          setComfyTargets(result.items);
          setComfyTarget(prev=>result.items.some(x=>x.id===prev)?prev:result.items.length===1?result.items[0]!.id:'');
        }).catch(()=>{if(!controller.signal.aborted)setTargetError('无法读取可用 ComfyUI 实例');})
        .finally(()=>{if(!controller.signal.aborted)setListing(false);});
    };
    refresh();
    const release=host.subscribe(event=>{if(event.type==='comfyui.instance.changed')refresh();});
    return ()=>{controller.abort();release();};
  },[push,target,host]);
  const guard=useDraftGuard(true,[name,steps,notify,push,relay,target,comfyTarget],close,busy);
  const existing=state.items.filter(i=>!!i.pipeline&&!['failed','completed','cancelled','cancelling'].includes(i.status));
  const patch=(n:number,entry:Partial<Step>)=>setSteps(all=>all.map((s,i)=>n===i?{...s,...entry}:s));
  const setup=(step:Step,i:number)=>{
    const src=choices.find(c=>c.id===step.id);
    if(!src)throw new Error('请选择每个阶段的基础配置');
    const payload=structuredClone(src.payload);
    const v=configFor(payload);
    const dataset=datasets.find(d=>JSON.stringify([d.providerId,d.id])===step.datasetId);
    if(!step.name.trim())throw new Error('请填写阶段名称');
    if(object(v.rawOverride).locked&&(step.lr||step.length||step.resolution||dataset))
      throw new Error('配置已锁定，请在训练页核对原文');
    if(step.length){
      const n=Number(step.length);
      if(!Number.isSafeInteger(n)||n<=0)throw new Error('训练目标须为正整数');
      const key=v.horizonMode==='epochs'?'epochs':'steps';
      v[key]=n;payload[key]=n;
    }
    if(step.lr){
      if(!Number.isFinite(+step.lr)||+step.lr<=0)throw new Error('学习率必须大于零');
      v.optimizer={...object(v.optimizer),lr:+step.lr};payload.learningRate=+step.lr;
    }
    if(dataset||step.resolution){
      const first=object(Array.isArray(v.datasets)?v.datasets.find(d=>!object(d).isReg):null);
      if(!first.id)throw new Error('此配置不含托管数据集');
      if(dataset){
        first.id=dataset.id;delete first.localPath;payload.datasetId=dataset.id;payload.datasetProviderId=dataset.providerId;
      }
      if(step.resolution){
        const n=Number(step.resolution);
        if(!Number.isInteger(n)||n<64||n>8192||n%8)throw new Error('分辨率须为 64 至 8192 之间的 8 的倍数');
        first.resolution=[n];payload.resolution=n;
      }
    }
    if(step.budget){
      const cu=Number(step.budget);
      if(!Number.isFinite(cu)||cu<=0)throw new Error('单段预算须大于零');
      payload.estimatedCu=cu;payload.cuBasis='manual';
    }else if(!step.resolution&&!dataset&&!step.length&&src.quote>0)payload.estimatedCu=src.quote;
    else delete payload.estimatedCu;
    const mode=i===0&&!target?'none':step.mode;
    return {title:step.name.trim(),config:payload,handoffMode:mode};
  };
  const submit=async()=>{
    try{
      report('');
      if(push&&!target){
        if(targetError)throw new Error(targetError);
        if(listing)throw new Error('正在读取可用 ComfyUI 实例，请稍候');
        if(comfyTargets.length>1&&!comfyTarget)throw new Error('请选择要接收权重的实例');
      }
      const stages=steps.map(setup);
      const saved=target?await act('/pipelines/'+encodeURIComponent(target)+'/stages',stages[0],'已追加阶段'):
        await act('/pipelines',{title:name.trim(),stages,notifyOnFinish:notify,pushFinalToComfy:push,
          autoRelayOnDisconnect:relay,...(push&&comfyTarget?{comfyInstanceId:comfyTarget}:{})},'已创建流水线');
      if(saved)close();
    }catch(e){report(e instanceof Error?e.message:'请检查参数');}
  };
  return <Modal title={target?'追加阶段':'新建流水线'} open maxWidthClass="max-w-xl" onClose={guard.requestClose} closeDisabled={busy}>
    <div className="space-y-4 text-sm">
      {existing.length>0&&<Select aria-label="选择流水线" value={target} onChange={e=>{
        append(e.target.value);if(e.target.value)setSteps([steps[0]!]);
      }}>
        <option value="">创建新流水线</option>
        {existing.map(i=><option key={i.id} value={i.id}>追加到 · {i.title}</option>)}
      </Select>}
      {!target&&<Input aria-label="流水线名称" placeholder="流水线名称" value={name} maxLength={120} onChange={e=>setName(e.target.value)}/>}
      {steps.map((s,n)=><div key={n} className="p-3 rounded-xl space-y-2 bg-[var(--stelaxis-surface-hover)]">
        <div className="flex gap-2 items-center">
          <Input aria-label={'阶段名称 '+(n+1)} value={s.name} maxLength={120} onChange={e=>patch(n,{name:e.target.value})}/>
          {steps.length>1&&<Button variant="ghost" size="sm" onClick={()=>setSteps(steps.filter((_,index)=>index!==n))}>移除</Button>}
        </div>
        {(n>0||target)&&<Select aria-label="传递方式" value={s.mode} onChange={e=>patch(n,{mode:e.target.value,...(e.target.value==='resumeStatePath'?{datasetId:'',resolution:'',lr:''}:{})})}>
          {modes.map(([id,label])=><option key={id} value={id}>{label}</option>)}
        </Select>}
        <ConfigChoice choices={choices} host={host} id={s.id} select={id=>patch(n,{id,length:'',budget:''})}/>
        {choices.length>0&&<>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs">{configFor(choices.find(c=>c.id===s.id)?.payload??{}).horizonMode==='epochs'?'目标总轮数':'目标总步数'}
              <Input type="number" min="1" value={s.length} placeholder="沿用配置" onChange={e=>patch(n,{length:e.target.value})}/>
            </label>
            <label className="text-xs">本阶段预计 CU
              <Input type="number" min="0.0001" step="any" value={s.budget} placeholder="可手填" onChange={e=>patch(n,{budget:e.target.value})}/>
            </label>
          </div>
          <Select disabled={!!(n||target)&&s.mode==='resumeStatePath'} aria-label="阶段数据集" value={s.datasetId} onChange={e=>patch(n,{datasetId:e.target.value})}>
            <option value="">沿用配置中的数据集</option>
            {datasets.map(d=><option key={JSON.stringify([d.providerId,d.id])} value={JSON.stringify([d.providerId,d.id])}>{d.name}</option>)}
          </Select>
          <div className="grid grid-cols-2 gap-2">
            <Input disabled={!!(n||target)&&s.mode==='resumeStatePath'} aria-label="阶段学习率" placeholder="学习率 · 沿用" value={s.lr} onChange={e=>patch(n,{lr:e.target.value})}/>
            <Input disabled={!!(n||target)&&s.mode==='resumeStatePath'} aria-label="阶段分辨率" placeholder="分辨率 · 沿用" value={s.resolution} onChange={e=>patch(n,{resolution:e.target.value})}/>
          </div>
          {(n>0||target)&&s.mode==='resumeStatePath'&&<p className="text-xs">目标总步数或总轮数须超过上一阶段。完整续训会保留参数、优化器和数据进度。</p>}
        </>}
      </div>)}
      {!target&&choices.length>0&&<>
        <Button size="sm" onClick={()=>setSteps([...steps,make(steps.length+1)])} disabled={steps.length>=64}>添加阶段</Button>
        <div><Switch label="流水线结束后通知" checked={notify} onChange={toggle}/></div>
        <div><Switch label="将最终权重推送到 ComfyUI" checked={push} onChange={publish}/></div>
        {push&&listing&&<p className="text-xs">正在读取实例…</p>}
        {push&&targetError&&<p className="text-xs" role="alert">{targetError}</p>}
        {push&&comfyTargets.length>1&&<Select value={comfyTarget} aria-label="权重接收实例" onChange={e=>setComfyTarget(e.target.value)}>
          <option value="">选择接收实例</option>
          {comfyTargets.map(instance=><option key={instance.id} value={instance.id}>{instance.label}</option>)}
        </Select>}
        <Switch label="完整断点回传后允许掉卡接力" checked={relay} onChange={auto}/>
      </>}
      {error&&<p role="alert" className="text-xs text-[var(--stelaxis-amber)]">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={guard.requestClose}>取消</Button>
        <Button variant="primary" disabled={busy||!choices.length||!target&&!name.trim()} onClick={()=>void submit()}>
          {target?'追加到末尾':'创建并排队'}</Button>
      </div>
    </div>
    {guard.prompt}
  </Modal>;
}
