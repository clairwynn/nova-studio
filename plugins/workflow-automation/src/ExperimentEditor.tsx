import React,{useMemo,useState} from 'react';
import {useDraftGuard,Button,Input,Modal,Select,Switch} from '@stelaxis/ui';
import {ConfigChoice,type ComposerProps} from './ConfigChoice.js';
import {experiment} from './experiment.js';

const axes=[
  ['learningRate','学习率'],['rank','Rank'],['optimizer','优化器'],['scheduler','调度器'],
  ['steps','步数'],['resolution','分辨率'],['batchSize','每批数量'],['gradAccum','梯度累积'],
  ['network.linearAlpha','Alpha'],['diffusion.noiseOffset','噪声偏移'],['optimizer.weightDecay','权重衰减'],['custom','其他参数'],
];
const read=(v:string)=>v==='true'?true:v==='false'?false:Number.isFinite(Number(v))?Number(v):v;
export function ExperimentEditor({host,choices,close,busy,state,act}:ComposerProps){
  const [name,change]=useState('对比实验'),[selected,select]=useState(choices[0]?.id??'');
  const [quote,setQuote]=useState(String(choices[0]?.quote||''));
  const [relay,toggle]=useState(false);
  const [fields,setFields]=useState([{key:'learningRate',path:'',text:'5e-5, 1e-4, 2e-4'},{key:'rank',path:'',text:'16, 32'}]);
  const guard=useDraftGuard(true,[name,selected,quote,relay,fields],close,busy);
  const set=(index:number,row:Partial<typeof fields[number]>)=>setFields(fields.map((f,i)=>i===index?{...f,...row}:f));
  const current=choices.find(c=>c.id===selected);
  const plan=useMemo(()=>{
    const remaining=Math.max(0,state.maxTotalCuBudget-state.totalSpentCu-(state.heldCu??0));
    if(!current)return {error:'请选择一份训练配置'};
    try{
      const dim=fields.map(f=>[f.key==='custom'?f.path.trim():f.key,f.text.split(/[,\s，]+/).filter(Boolean).map(read)] as const);
      if(dim.some(([k,vs])=>!k||!vs.length)||new Set(dim.map(([k])=>k)).size!==dim.length)
        return {error:'每个维度须填写不同的字段和至少一个值'};
      const count=dim.reduce((acc,[,vs])=>acc*vs.length,1);
      if(count>12)return {error:'共 '+count+' 组，超过每批 12 组的上限'};
      const request={batchName:name.trim(),baseJobSpec:current.payload,estimatedCuPerJob:+quote,
        autoRelayOnDisconnect:relay,maxCombinations:12,axes:{dimensions:Object.fromEntries(dim)}};
      const preview=experiment(request,name,'preview',remaining);
      return {preview,request,error:preview.exceedsCuBudget?'预计超出预算 '+(preview.estimatedTotalCu-remaining).toFixed(2)+' CU':''};
    }catch(e){return {error:e instanceof Error?e.message:'请检查对比参数'};}
  },[fields,current,state,quote,name,relay]);
  return <Modal open title="新建对比实验" onClose={guard.requestClose} closeDisabled={busy} maxWidthClass="max-w-xl">
    <div className="space-y-4 text-sm">
      <Input aria-label="实验批次" value={name} maxLength={80} onChange={e=>change(e.target.value)}/>
      <ConfigChoice host={host} choices={choices} id={selected} select={id=>{
        select(id);setQuote(String(choices.find(v=>v.id===id)?.quote||''));
      }}/>
      {current&&<>
        <label className="block text-xs">基准任务预计 CU<Input type="number" min="0.0001" step="any" value={quote} onChange={e=>setQuote(e.target.value)}/></label>
        <p className="text-xs">多项用逗号分隔。优化器可填 adamw、lion，调度器可填 constant、cosine。</p>
        {fields.map((field,i)=><div key={i} className="flex flex-wrap gap-2">
          <Select className="max-w-36" aria-label={'对比维度 '+(i+1)} value={field.key} onChange={e=>set(i,{key:e.target.value,text:''})}>
            {axes.map(([v,l])=><option key={v} value={v}>{l}</option>)}
          </Select>
          {field.key==='custom'&&<Input aria-label="参数字段" className="max-w-44" placeholder="scheduler.warmupSteps" value={field.path} onChange={e=>set(i,{path:e.target.value})}/>}
          <Input className="flex-1 min-w-28" value={field.text} aria-label={'取值 '+(i+1)} onChange={e=>set(i,{text:e.target.value})}/>
          <Button variant="ghost" size="sm" disabled={fields.length<=1} onClick={()=>setFields(fields.filter((_,n)=>i!==n))}>移除</Button>
        </div>)}
        <Button size="sm" onClick={()=>setFields([...fields,{key:'custom',path:'',text:''}])}>增加维度</Button>
        {plan.preview&&<div className="space-y-2 rounded-xl bg-[var(--stelaxis-surface-hover)] p-3">
          <p className="font-semibold tabular-nums">{plan.preview.totalCombinations} 组 · 预计 {plan.preview.estimatedTotalCu} CU</p>
          <p className="text-xs opacity-75">估算按基准费用、训练长度、批量和分辨率折算。模型和优化器的实测速率可能不同。</p>
        </div>}
        {plan.error&&<p role="alert" className="text-xs text-[var(--stelaxis-amber)]">{plan.error}</p>}
        <Switch checked={relay} onChange={toggle} label="允许从已回传的完整状态接力"/>
      </>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={guard.requestClose}>取消</Button>
        <Button variant="primary" disabled={busy||!!plan.error||!plan.preview||!name.trim()}
          onClick={async()=>{if(await act('/grid-enqueue',plan.request,'已加入对比实验'))close();}}>确认入队</Button>
      </div>
    </div>
    {guard.prompt}
  </Modal>;
}
