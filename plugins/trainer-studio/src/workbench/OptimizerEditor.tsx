import React, { useEffect, useState } from 'react';
import { Input, Select } from '@stelaxis/ui';
import { fallbackOptimizers, type OptimizerDescriptor } from '../trainFields.js';
import { Area, FieldGrid, quiet, red, type Field } from './Controls.js';
import { engine, get, locked, obj, update, value, type Form, type Host } from './state.js';

const positiveArgKeys=new Set(['minLr','maxLr','eps','clipThreshold','d0','dCoef','preconditionFrequency']);

export function useOptimizers(host:Host,enabled:boolean) {
  const [registry,setRegistry]=useState(fallbackOptimizers);
  useEffect(()=>{
    if(!enabled)return;
    const task=new AbortController();
    void host.fetchJson<{optimizers:OptimizerDescriptor[]}>(engine+'/optimizers',{signal:task.signal}).then(result=>{
      if(!task.signal.aborted&&result.optimizers?.length)setRegistry(result.optimizers);
    }).catch(()=>undefined);
    return ()=>task.abort();
  },[host,enabled]);
  return registry;
}

export function OptimizerEditor({form,registry,full=false}:{form:Form;registry:OptimizerDescriptor[];full?:boolean}){
  const cfg=form.sheet.config;
  const current=value(get(cfg,'optimizer.type'));
  const item=registry.find(row=>row.id===current);
  const args=get(cfg,'optimizer.args');
  const regular=new Set(item?.fields.map(f=>f.key));
  const [custom,chooseCustom]=useState(false);
  const customMode=custom||!!current&&!item;
  const groupNames=[...new Set(registry.map(row=>row.group))];
  const changeOptimizer=(type:string,reset:boolean)=>{
    form.change(sheet=>{
      if(locked(sheet.config)||get(sheet.config,'optimizer.type')===type)return sheet;
      const config=update(sheet.config,'optimizer.type',type);
      return {...sheet,config:reset?update(config,'optimizer.args',{}):config};
    });
  };
  const additional=typeof args==='string'?args:Object.fromEntries(Object.entries(obj(args)).filter(([key])=>!regular.has(key)));
  const fields:Field[]=(item?.fields??[]).map(field=>[
    'optimizer.args.'+field.key,field.label??field.key,
    field.kind==='number'?'num':field.kind==='pair'?'pair':'bool',
    field.default===undefined?undefined:'默认值 '+String(field.default),
    {
      min:positiveArgKeys.has(field.key)?Number.MIN_VALUE:field.min,
      max:field.max,integer:field.integer,optional:true,
      placeholder:field.default===undefined?undefined:String(field.default),
    },
  ]);
  const primary = full ? fields : fields.slice(0,2);
  const advanced = full ? [] : fields.slice(2);
  const defaultLrText=item?.defaultLr===1?'1.0':String(item?.defaultLr??1e-4);
  const lrHint=item?.defaultLr===1
    ?'自适应步长优化器，默认主学习率标定为 1.0'
    :item?.defaultLr!==undefined&&item.defaultLr!==1e-4
      ?`算法默认主学习率标定为 ${item.defaultLr}`:'';
  const cpuBnb=form.sheet.settings.hardware==='CPU'&&item?.dependency==='bitsandbytes';
  return <>
    <div className={full?'min-w-0':'sx-optimizer'}>
    <Area title="优化器">
      <Select aria-label="优化器" title={item?.label??current} value={customMode?'__custom':current} disabled={form.disabled}
        onChange={e=>{
          if(e.target.value==='__custom'){chooseCustom(true);return;}
          chooseCustom(false);changeOptimizer(e.target.value,true);
        }}>
        {!current&&!customMode&&<option value="">请选择</option>}
        {groupNames.map(group=><optgroup label={group} key={group}>
          {registry.filter(row=>row.group===group).map(row=>
            <option key={row.id} value={row.id} disabled={row.available===false}>
              {row.label??row.id}{row.dependency&&row.available===false?' · 缺少 '+row.dependency:''}
            </option>)}
        </optgroup>)}
        <option value="__custom">自定义类</option>
      </Select>
      {customMode&&<Input aria-label="优化器模块类名" placeholder="module.ClassName" disabled={form.disabled}
        value={item?'':current} onChange={e=>changeOptimizer(e.target.value,!!item)}/>}
    </Area>
    </div>
    <FieldGrid form={form} base="optimizer" fields={[
      ['lr','主学习率','num',`每次参数更新的步长（默认标定 ${defaultLrText}）`,{min:Number.MIN_VALUE,placeholder:defaultLrText}],
      ['weightDecay','权重衰减'],
      ...(full?[
        ['unetLr','主干学习率','nullable'],['textEncoderLr','文本编码器 1 学习率','nullable'],
        ['textEncoder2Lr','文本编码器 2 学习率','nullable'],
        ['loraPlusLrRatio','LoRA+ 学习率倍率','nullable'],['maxGradNorm','梯度裁剪上限'],['gradExplodeThreshold','梯度告警阈值'],
      ] satisfies Field[]:[]),
    ]}/>
    {!!primary.length&&<FieldGrid form={form} fields={primary}/>}
    {(item?.dependency||lrHint)&&<div className="sx-optimizer-note col-span-full flex flex-wrap gap-2 text-xs" style={quiet}>
      {item?.dependency&&item.available===false?<p role="alert" style={red}>当前环境缺少依赖包 {item.dependency}，该优化器不可用</p>
        :cpuBnb?<p role="alert" style={red}>当前算力档位为 CPU，bitsandbytes 8 位优化器需要 CUDA</p>
        :item?.dependency==='bitsandbytes'?<p>所选会话需预装与 CUDA 匹配的 bitsandbytes，补齐运行依赖时不会安装此包。</p>
        :item?.dependency?<p>运行依赖 {item.dependency}</p>:null}
      {lrHint&&<p>{lrHint}</p>}
    </div>}
    <details key={current}><summary className="cursor-pointer text-xs" style={quiet}>
      {advanced.length?'更多专属参数（'+advanced.length+'）与附加参数 JSON':'附加参数 JSON'}</summary>
      {!!advanced.length&&<div className="pt-3"><FieldGrid form={form} fields={advanced}/></div>}
      <div className="pt-2"><FieldGrid form={form} data={{args:additional}} fields={[[ 'args','附加参数 JSON','json' ]]}
        set={(_,next)=>form.set('optimizer.args',typeof next==='string'?next:
          {...Object.fromEntries(Object.entries(obj(next)).filter(([key])=>!regular.has(key))),
            ...Object.fromEntries(Object.entries(obj(args)).filter(([key])=>regular.has(key)))})}/></div>
    </details>
  </>;
}
