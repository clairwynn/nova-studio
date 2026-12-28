import React, { useEffect, useState } from 'react';
import { Button, Tabs, Badge } from '@stelaxis/ui';
import { ChevronDown, FileCode, RotateCcw } from 'lucide-react';
import { BaseParameters } from './BaseParameters.js';
import { DataParameters } from './DataParameters.js';
import { Optimization, Performance } from './ComputeParameters.js';
import { Saving } from './Saving.js';
import { Hooks } from './Hooks.js';
import { ScriptPanel } from './ScriptPanel.js';
import { CodeDrawer } from './CodeDrawer.js';
import { Presets } from './Presets.js';
import { categories, type Form, type Tab, type Sheet, type Preset, type Mode } from './state.js';

const sections={basic:BaseParameters,network_data:DataParameters,optim_loss:Optimization,memory_speed:Performance,
  sample_save:Saving,hooks:Hooks};
interface Props {
  form:Form;
  mode:(v:Mode)=>void;
  list:Preset[];
  update:(items:Preset[])=>void;
}
export function Parameters({form,mode,list,update}:Props){
  const [tab,show]=useState<Tab>('basic');
  const [anchor,drop]=useState<DOMRect>();
  const [code,drawer]=useState(false);
  const [undo,remember]=useState<{previous:Sheet;current:Sheet}>();
  useEffect(()=>{
    if(!undo)return;
    const timer=setTimeout(()=>remember(undefined),3000);
    return ()=>clearTimeout(timer);
  },[undo]);
  const Section=sections[tab];
  return <div className="space-y-4">
    <div className="flex items-center gap-3 flex-wrap justify-between">
      <Tabs value={form.mode} onChange={v=>{mode(v==='engine'?'engine':'script');remember(undefined);}}
        options={[{value:'engine',label:'训练引擎'},{value:'script',label:'自定义脚本'}]}/>
      <div className="flex gap-2 items-center flex-wrap">
        {form.disabled&&<Badge tone="accent">已锁定源码</Badge>}
        <Button aria-haspopup="dialog" aria-expanded={!!anchor} onClick={e=>drop(e.currentTarget.getBoundingClientRect())}>预设<ChevronDown size={14}/></Button>
        <Button onClick={()=>drawer(true)}><FileCode size={15}/>代码视图</Button>
      </div>
    </div>
    {form.mode==='engine'?<>
      <div className="flex flex-wrap gap-1 border-b" role="tablist" aria-label="训练参数分类" style={{borderColor:'var(--stelaxis-border)'}}>
        {(Object.keys(categories) as Tab[]).map(k=><button role="tab" key={k} type="button" aria-selected={k===tab}
          onClick={()=>show(k)} className="px-3 py-2.5 border-b-2 font-medium text-[13px] -mb-px whitespace-nowrap"
          style={{color:k===tab?'var(--stelaxis-accent)':'var(--stelaxis-text-secondary)',borderColor:k===tab?'var(--stelaxis-accent)':'transparent'}}>
          {categories[k]}
        </button>)}
      </div>
      <div role="tabpanel" key={tab} className="space-y-4"><Section form={form}/></div>
    </>:<ScriptPanel form={form} code={()=>drawer(true)}/>}
    {anchor&&<Presets form={form} anchor={anchor} tab={tab} list={list} update={update}
      applied={(previous,current)=>remember({previous,current})} close={()=>drop(undefined)}/>}
    {code&&<CodeDrawer form={form} close={()=>drawer(false)}/>}
    {undo&&undo.current===form.sheet&&<div role="status" className="fixed z-40 bottom-24 left-1/2 -translate-x-1/2 px-4 py-2 rounded-full flex gap-3 items-center text-sm"
      style={{background:'var(--stelaxis-ink)',color:'var(--stelaxis-ink-fg)',boxShadow:'var(--stelaxis-shadow-md)'}}>
      已套用<button className="inline-flex gap-1 items-center" onClick={()=>{form.change(()=>undo.previous);remember(undefined);}}><RotateCcw size={13}/>撤销</button>
    </div>}
  </div>;
}
