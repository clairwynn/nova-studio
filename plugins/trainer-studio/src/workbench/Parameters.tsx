import React, { useEffect, useState } from 'react';
import { Button, Tabs, Badge } from '@stelaxis/ui';
import { ChevronDown, ClipboardPaste, FileCode, RotateCcw } from 'lucide-react';
import { CoreParameters } from './CoreParameters.js';
import { useOptimizers } from './OptimizerEditor.js';
import { PasteParameters } from './PasteParameters.js';
import { BaseParameters } from './BaseParameters.js';
import { DataParameters } from './DataParameters.js';
import { Optimization, Performance } from './ComputeParameters.js';
import { Saving } from './Saving.js';
import { Hooks } from './Hooks.js';
import { ScriptPanel } from './ScriptPanel.js';
import { CodeDrawer } from './CodeDrawer.js';
import { Presets } from './Presets.js';
import { categories, type Form, type Tab, type Sheet, type Preset, type Mode } from './state.js';

const sections={basic:BaseParameters,network_data:DataParameters,memory_speed:Performance,
  sample_save:Saving,hooks:Hooks};
interface Props {
  form:Form;
  mode:(v:Mode)=>void;
  resuming?:boolean;
  list:Preset[];
  update:(items:Preset[])=>void;
}
export function Parameters({form,mode,list,update,resuming}:Props){
  const [tab,show]=useState<Tab>('core');
  const groupId=React.useId();
  const keys=Object.keys(categories) as Tab[];
  const moveTab=(event:React.KeyboardEvent<HTMLButtonElement>,current:Tab)=>{
    const i=keys.indexOf(current);
    const next=event.key==='ArrowRight'?keys[(i+1)%keys.length]:event.key==='ArrowLeft'?
      keys[(i+keys.length-1)%keys.length]:event.key==='Home'?keys[0]:event.key==='End'?keys.at(-1):undefined;
    if(!next)return;
    event.preventDefault();
    show(next);
    event.currentTarget.ownerDocument.getElementById(groupId+'-'+next)?.focus();
  };
  const [anchor,drop]=useState<{rect:DOMRect;trigger:HTMLElement}>();
  const [code,drawer]=useState(false);
  const [paste,openPaste]=useState(false);
  const registry=useOptimizers(form.host,form.mode==='engine');
  const [undo,remember]=useState<{previous:Sheet;current:Sheet}>();
  useEffect(()=>{
    if(!undo)return;
    const timer=setTimeout(()=>remember(undefined),3000);
    return ()=>clearTimeout(timer);
  },[undo]);
  const Section=tab==='core'||tab==='optim_loss'?undefined:sections[tab];
  return <div className="space-y-4">
    <div className="flex items-center gap-3 flex-wrap justify-between">
      {resuming?<Badge>断点参数只读</Badge>:<Tabs value={form.mode} onChange={v=>{mode(v==='engine'?'engine':'script');remember(undefined);}}
        options={[{value:'engine',label:'训练引擎'},{value:'script',label:'自定义脚本'}]}/>}
      <div className="flex gap-2 items-center flex-wrap">
        {form.disabled&&!resuming&&<Badge tone="accent">已锁定源码</Badge>}
        <Button aria-haspopup="dialog" aria-expanded={!!anchor} onClick={e=>drop({rect:e.currentTarget.getBoundingClientRect(),trigger:e.currentTarget})}>预设<ChevronDown size={14}/></Button>
        <Button disabled={resuming} onClick={()=>drawer(true)}><FileCode size={15}/>代码视图</Button>
        {form.mode==='engine'&&<Button disabled={form.disabled} onClick={()=>openPaste(true)}><ClipboardPaste size={15}/>粘贴导入</Button>}
        {!form.disabled&&undo&&undo.current===form.sheet&&<div role="status" className="inline-flex items-center gap-1 text-xs">
          已套用<Button size="sm" variant="ghost" onClick={()=>{form.change(()=>undo.previous);remember(undefined);}}><RotateCcw size={13}/>撤销</Button>
        </div>}
      </div>
    </div>
    {form.mode==='engine'?<>
      <div className="flex flex-wrap gap-1 border-b" role="tablist" aria-label="训练参数分类" style={{borderColor:'var(--stelaxis-border)'}}>
        {keys.map(k=><button role="tab" key={k} type="button" aria-selected={k===tab}
          id={groupId+'-'+k} aria-controls={groupId+'-panel'} tabIndex={tab===k?0:-1} onKeyDown={e=>moveTab(e,k)}
          onClick={()=>show(k)} className="px-3 py-2.5 border-b-2 font-medium text-[13px] -mb-px whitespace-nowrap"
          style={{color:k===tab?'var(--stelaxis-accent)':'var(--stelaxis-text-secondary)',borderColor:k===tab?'var(--stelaxis-accent)':'transparent'}}>
          {categories[k]}
        </button>)}
      </div>
      <div role="tabpanel" id={groupId+'-panel'} aria-labelledby={groupId+'-'+tab} key={tab} className="space-y-4">
        {tab==='core'?<CoreParameters form={form} registry={registry}/>:tab==='optim_loss'?
          <Optimization form={form} registry={registry}/>:Section&&<Section form={form}/>}
      </div>
    </>:<ScriptPanel form={form} code={()=>drawer(true)}/>}
    {anchor&&<Presets form={form} anchor={anchor.rect} trigger={anchor.trigger} tab={tab} list={list} update={update}
      applied={(previous,current)=>remember({previous,current})} close={()=>drop(undefined)}/>}
    {code&&<CodeDrawer form={form} close={()=>drawer(false)}/>}
    {paste&&<PasteParameters form={form} optimizerIds={new Set(registry.map(item=>item.id))}
      applied={(previous,current)=>remember({previous,current})} close={()=>openPaste(false)}/>}
  </div>;
}
