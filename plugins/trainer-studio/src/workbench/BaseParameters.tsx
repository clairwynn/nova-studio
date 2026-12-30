import React, { useState } from 'react';
import { Button, Input, StatusDot } from '@stelaxis/ui';
import { FileCode } from 'lucide-react';
import { Area, FieldGrid, Group, quiet, red, type Field } from './Controls.js';
import { failure, locked, numeric, obj, post, studio, value, type Form } from './state.js';
import { KeyValueEditor } from './KeyValueEditor.js';
import { ModelBinding } from './ModelBinding.js';

export function WeightInput({form}:{form:Form}){
  const {host,sheet:{config,settings},disabled}=form;
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const current=value(config.initWeightsPath);
  const state=value(config.resumeStatePath);
  const path=state||current;
  const reset=()=>form.change(s=>({...s,settings:{...s.settings,initSha256:undefined,handoff:undefined,favorite:undefined},
    config:{...s.config,initWeightsPath:'',resumeStatePath:''}}));
  const check=async()=>{
    if(disabled||busy)return;
    wait(true);report('');
    try{
      const file=await host.fetchJson<{path:string;sha256:string}>(studio+'/v3/check-weight',post({path:current}));
      form.change(s=>locked(s.config)||s.config.initWeightsPath!==current?s:{...s,settings:{...s.settings,initSha256:file.sha256}});
    }catch(e){report(failure(e));}finally{wait(false);}
  };
  return <Area title={state?'完整续训状态':'初始权重'} tip={state?'包含优化器、随机数和调度器状态':'只加载权重，训练步数重新开始'}>
    <div className="flex flex-wrap gap-2 items-center">
      <div className="min-w-[185px] flex-1"><Input value={path} placeholder="从底模开始训练" disabled={disabled||busy||!!state||!!settings.handoff}
        aria-label="训练起点" onChange={e=>{report(''); form.set('initWeightsPath',e.target.value);}}/></div>
      {!state&&!settings.handoff&&<>
        <Button disabled={disabled||busy} onClick={()=>void host.pickFile({title:'选择初始权重',extensions:['safetensors']}).then(
          f=>{if(f)form.set('initWeightsPath',f);},e=>report(failure(e)))}><FileCode size={15}/>浏览</Button>
        {!!current&&<Button disabled={disabled||busy} onClick={()=>void check()}>{busy?'核对中…':'核对权重'}</Button>}
      </>}
      {path&&<Button disabled={disabled||busy} variant="ghost" onClick={reset}>清除</Button>}
    </div>
    {settings.handoff?<StatusDot tone="active" label={'已绑定来源任务 · 第 '+settings.handoff.step+' 步'}/>:
      settings.initSha256&&<StatusDot tone="active" label={'SHA-256 '+settings.initSha256.slice(0,12)}/>}
    {error&&<div className="text-xs" style={red}>{error}</div>}
  </Area>;
}

export function JobFields({form}:{form:Form}){
  const cfg=form.sheet.config;
  return <Group title="项目与输出">
    <FieldGrid form={form} fields={[
      ['jobName','任务名称','text'],['triggerWord','触发词','text'],
      ...(form.mode==='engine'?[['outputFormat','输出格式',{safetensors:'Safetensors',diffusers:'Diffusers',kohya:'Kohya / ComfyUI'}] as
        [string,string,Record<string,string>]]:[]),
    ]}/>
    {form.mode==='engine'&&<WeightInput form={form}/>}
    {form.mode==='script'&&<FieldGrid form={form} fields={[
      ['horizonMode','训练长度',{steps:'按步数',epochs:'按轮数'}],cfg.horizonMode==='epochs'?['epochs','总轮数']:['steps','总步数'],
      ['network.linearDim','Rank'],['optimizer.lr','学习率'],
    ]}/>}
    {form.mode==='engine'&&<FieldGrid form={form} fields={[
      ['horizonMode','训练长度',{steps:'按步数',epochs:'按轮数'}],cfg.horizonMode==='epochs'?['epochs','总轮数']:['steps','总步数'],
      ['batchSize','每批图片数'],['gradAccum','梯度累积','num','每次参数更新前的微批次数'],['seed','随机种子','nullable'],
      ['deterministic','确定性计算','bool'],
    ]}/>}
  </Group>;
}
function schemaFields(schema?:Record<string,unknown>):{fields:Field[];extra:boolean}{
  const props=obj(schema?.properties), fields:Field[]=[];
  for(const [key,raw] of Object.entries(props)){
    const spec=obj(raw), title=value(spec.title)||key, tip=value(spec.description)||undefined;
    if(Array.isArray(spec.enum)&&spec.enum.every(v=>typeof v==='string')){
      fields.push([key,title,spec.enum as string[],tip]);
    }else if(spec.type==='boolean'){
      fields.push([key,title,'bool',tip]);
    }else if(spec.type==='integer'||spec.type==='number'){
      fields.push([key,title,'num',tip,{integer:spec.type==='integer',min:numeric(spec.minimum)??undefined,max:numeric(spec.maximum)??undefined,
        optional:true,placeholder:spec.default!==undefined?String(spec.default):undefined}]);
    }else if(spec.type==='string'){
      fields.push([key,title,'optional',tip,{placeholder:spec.default!==undefined?String(spec.default):undefined}]);
    }
  }
  return {fields,extra:!fields.length||schema?.additionalProperties!==false};
}
export function BaseParameters({form}:{form:Form}){
  const pack=form.catalog.packs.find(p=>p.id===form.sheet.config.modelPackId);
  const {fields,extra}=schemaFields(pack?.optionsSchema);
  return <>
    <JobFields form={form}/><ModelBinding form={form}/>
    <Group title="模型包选项" sub={pack&&<span style={quiet}>{pack.name} · {pack.dominantResolution} px</span>}>
      {fields.length>0&&<FieldGrid form={form} base="packOptions" fields={fields}/>}
      {extra&&<KeyValueEditor form={form} path="packOptions" title="模型包选项"/>}
    </Group>
  </>;
}
