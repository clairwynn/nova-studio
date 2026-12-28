import React, { useRef, useState } from 'react';
import { Button, Input, Modal, Tabs, renderOverlayPortal, useOverlayLayer } from '@stelaxis/ui';
import { Download, Trash2, Upload } from 'lucide-react';
import { border, quiet, red } from './Controls.js';
import {
  categories, engine, failure, isProtected, post, type Data, type Form, type Preset, type Sheet, type Tab,
} from './state.js';

interface WriteResult { presets:Preset[] }
interface Applied { ok:boolean; error?:string; config:Data; hardware?:string }
export function saveText(name:string,content:string,type='application/json') {
  const url=URL.createObjectURL(new Blob([content],{type}));
  const link=document.createElement('a');
  link.href=url;link.download=name.replace(/[\\/:*?"<>|]/g,'_');
  document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function presetSheet(old:Sheet,result:Applied,form:Form):Sheet{
  const settings={...old.settings};
  const same=(...keys:string[])=>keys.every(k=>JSON.stringify(old.config[k])===JSON.stringify(result.config[k]));
  if (!same('modelPackId','assets','modelOverridePath')) {delete settings.evidence; settings.assets={};}
  if (!same('modelPackId','initWeightsPath','resumeStatePath')){delete settings.initSha256;delete settings.handoff;}
  const hw=form.catalog.providers.find(p=>p.id===settings.providerId)?.tiers.find(t=>t===result.hardware);
  if (hw&&hw!==settings.hardware) {
    settings.hardware=hw;
    delete settings.reuseSession;
    if (isProtected(hw))settings.autoStopOnFinish=false;
  }
  return {config:result.config,settings};
}

interface Props {
  anchor:DOMRect;form:Form;tab:Tab;list:Preset[];update:(items:Preset[])=>void;applied:(previous:Sheet,current:Sheet)=>void;close:()=>void;
}
export function Presets({anchor,form,tab,list,update,applied,close}:Props){
  const [type,mode]=useState<'all'|'section'>('all');
  const [name,change]=useState('');
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const [remove,ask]=useState<Preset>();
  const {host,sheet,disabled}=form;
  const url=engine+'/presets';
  const panel=useRef<HTMLDivElement>(null);
  const top=Math.min(anchor.bottom+6,Math.max(12,window.innerHeight-440));
  const width=Math.min(620,window.innerWidth-28);
  useOverlayLayer({open:true,containerRef:panel,trapFocus:true,locked:busy,
    onKeyDown:e=>{if(!busy&&e.key==='Escape'){e.preventDefault();close();}}});
  const chosen=type==='section'?tab:undefined;
  const run=async(op:()=>Promise<void>)=>{
    if(busy)return;
    report('');wait(true);
    try{await op();}catch(e){report(failure(e));}finally{wait(false);}
  };
  const write=async(path:string,init:RequestInit)=>{
    const response=await host.fetchJson<WriteResult>(url+path,init);
    update(response.presets);
  };
  async function add(){
    await write('',post({config:sheet.config,name:name.trim(),group:chosen,
      hardware:chosen?undefined:sheet.settings.hardware}));
    change('');
  }
  async function apply(p:Preset){
    const result=await host.fetchJson<Applied>(url+'/'+encodeURIComponent(p.id)+'/apply',post({config:sheet.config}));
    if(!result.ok)throw new Error(result.error??'预设无法套用');
    const current=presetSheet(sheet,result,form);
    form.change(()=>current);
    applied(sheet,current);
    close();
  }
  async function upload(file:File){
    if(file.size>1024*1024)throw new Error('预设文件超过 1 MiB');
    let data:unknown;
    try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()));}
    catch{throw new Error('无法解析预设文件');}
    await write('/import',post(data));
  }
  const column=(groups:boolean)=>{
    const visible=list.filter(p=>groups?!!p.group:!p.group);
    return <section className="min-w-0 space-y-2">
      <h3 className="text-xs font-semibold" style={quiet}>{groups?'单组小预设':'整套预设'}</h3>
      {!visible.length&&<p className="text-xs py-3" style={quiet}>{groups?'暂无参数组':'暂无整套预设'}</p>}
      {visible.map(p=><div key={p.id} className="flex items-center gap-1 border-b py-2" style={border}>
        <button className="flex-1 truncate text-left disabled:opacity-50" type="button" title={p.name}
          onClick={()=>void run(()=>apply(p))} disabled={busy||disabled||!!p.mode&&p.mode!==form.mode}>
          <span className="block truncate text-sm">{p.name}</span>
          <span className="text-xs" style={quiet}>{p.group?categories[p.group]:p.mode==='script'?'自定义脚本':p.modelPackId}</span>
        </button>
        <Button size="sm" variant="ghost" aria-label={'导出 '+p.name} onClick={()=>saveText(p.name+'.json',JSON.stringify(p,null,2))}><Download size={14}/></Button>
        <Button size="sm" variant="ghost" aria-label={'删除 '+p.name} onClick={()=>ask(p)} disabled={busy}><Trash2 size={14}/></Button>
      </div>)}
    </section>;
  };
  return renderOverlayPortal(<div data-stelaxis-overlay className="fixed inset-0"
    onMouseDown={e=>{if(e.target===e.currentTarget&&!busy)close();}}>
    <div ref={panel} tabIndex={-1} role="dialog" aria-label="预设" aria-modal="true" className="absolute overflow-auto p-5 rounded-2xl outline-none border"
      style={{top,width,left:Math.max(14,Math.min(anchor.right-width,window.innerWidth-width-14)),maxHeight:'calc(100dvh - '+(top+14)+'px)',
        background:'var(--stelaxis-surface-elevated)',boxShadow:'var(--stelaxis-shadow-md)',...border}}>
    <div className="space-y-5 text-sm">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 max-h-[44vh] overflow-y-auto">{column(false)}{column(true)}</div>
      <div className="pt-4 border-t space-y-3" style={border}>
        <div className="flex justify-between gap-2 flex-wrap items-center">
          {form.mode==='engine'?<Tabs options={[{value:'all',label:'保存整套'},{value:'section',label:'保存当前分类'}]}
            value={type} onChange={v=>mode(v==='all'?'all':'section')}/>:<span>保存整套</span>}
          <label className="cursor-pointer inline-flex items-center gap-1 text-xs"><Upload size={14}/>导入预设
            <input type="file" aria-label="导入预设" className="sr-only" accept=".json" disabled={busy}
              onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void run(()=>upload(file));}}/>
          </label>
        </div>
        <div className="flex gap-2 items-center">
          <Input value={name} onChange={e=>change(e.target.value)} aria-label="预设名称" maxLength={48}
            placeholder={chosen?categories[chosen]+' · 预设名称':'整套预设名称'}/>
          <Button variant="primary" disabled={!name.trim()||busy||disabled} onClick={()=>void run(add)}>保存预设</Button>
        </div>
      </div>
      {disabled&&<p className="text-xs" style={quiet}>解除源码锁定后可套用或保存预设。</p>}
      {error&&<p role="alert" style={red}>{error}</p>}
    </div>
    <Modal title="删除预设？" open={!!remove} onClose={()=>ask(undefined)} dangerous closeDisabled={busy}>
      <p>删除「{remove?.name}」不会更改当前表单。</p>
      <div className="flex justify-end gap-2 mt-4"><Button disabled={busy} data-stelaxis-cancel onClick={()=>ask(undefined)}>取消</Button>
        <Button disabled={busy} variant="danger" onClick={()=>{if(remove)void run(async()=>{
          await write('/'+encodeURIComponent(remove.id),{method:'DELETE'});ask(undefined);
        });}}>确认删除</Button></div>
    </Modal>
    </div>
  </div>);
}
