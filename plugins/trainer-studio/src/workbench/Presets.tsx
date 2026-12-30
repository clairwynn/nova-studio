import React, { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Tabs, renderOverlayPortal, useOverlayLayer } from '@stelaxis/ui';
import { Download, Pencil, Save, Trash2, Upload } from 'lucide-react';
import { border, quiet, red } from './Controls.js';
import {
  categories, engine, failure, isProtected, obj, post, type Data, type Form, type Mode, type Preset, type Sheet, type Tab,
} from './state.js';

const presetMode=(p:Preset):Mode|undefined=>p.mode??(p.group?(obj(obj(p).patch).scriptMode!==undefined?'script':'engine'):undefined);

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
  if (!same('modelPackId','assets','modelOverridePath')) {delete settings.evidence; delete settings.favorite; settings.assets={};
    delete settings.modelSources;delete settings.modelComponents;}
  if (!same('modelPackId','initWeightsPath','resumeStatePath')){delete settings.initSha256;delete settings.handoff;delete settings.favorite;}
  const hw=form.catalog.providers.find(p=>p.id===settings.providerId)?.tiers.find(t=>t===result.hardware);
  if (hw&&hw!==settings.hardware) {
    settings.hardware=hw;
    delete settings.reuseSession;
    delete settings.fallbackTiers;
    if (isProtected(hw))settings.autoStopOnFinish=false;
  }
  return {config:result.config,settings};
}

interface Props {
  anchor:DOMRect;trigger?:HTMLElement;form:Form;tab:Tab;list:Preset[];update:(items:Preset[])=>void;applied:(previous:Sheet,current:Sheet)=>void;close:()=>void;
}
export function Presets({anchor,trigger,form,tab,list,update,applied,close}:Props){
  const [type,mode]=useState<'all'|'section'>('all');
  const [name,change]=useState('');
  const [query,search]=useState('');
  const [position,place]=useState(anchor);
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const [remove,ask]=useState<Preset>();
  const [renaming,editName]=useState<{preset:Preset;value:string}>();
  const [overwrite,confirmOverwrite]=useState<Preset>();
  const [sameName,confirmSameName]=useState<Preset>();
  const [duplicate,reviewImport]=useState<{data:unknown;name:string;replaceId?:string}>();
  const {host,sheet,disabled}=form;
  const url=engine+'/presets';
  const patch=(data:unknown):RequestInit=>({method:'PATCH',body:JSON.stringify(data)});
  const panel=useRef<HTMLDivElement>(null);
  const closeRef=useRef(close);
  closeRef.current=close;
  useEffect(()=>{
    const position=()=>{if(trigger?.isConnected)place(trigger.getBoundingClientRect());else closeRef.current();};
    window.addEventListener('resize',position);window.addEventListener('scroll',position,true);
    return ()=>{window.removeEventListener('resize',position);window.removeEventListener('scroll',position,true);};
  },[trigger]);
  const top=Math.min(position.bottom+6,Math.max(12,window.innerHeight-440));
  const width=Math.min(620,window.innerWidth-28);
  useOverlayLayer({open:true,containerRef:panel,trapFocus:true,locked:busy,
    onKeyDown:e=>{if(!busy&&e.key==='Escape'){e.preventDefault();close();}}});
  const chosen=type==='section'&&tab!=='core'&&form.mode==='engine'?tab:undefined;
  const run=async(op:()=>Promise<void>)=>{
    if(busy)return;
    report('');wait(true);
    try{await op();}catch(e){report(failure(e));}finally{wait(false);}
  };
  const write=async(path:string,init:RequestInit)=>{
    const response=await host.fetchJson<WriteResult>(url+path,init);
    update(response.presets);
  };
  async function saveNew(replaceId?:string){
    await write('',post({config:sheet.config,name:name.trim(),group:chosen,
      hardware:chosen?undefined:sheet.settings.hardware,...(replaceId?{replaceId}:{})}));
    confirmSameName(undefined);change('');
    host.toast('success',replaceId?'预设已覆盖':'预设已保存');
  }
  async function add(){
    const trimmed=name.trim();
    const hit=list.find(p=>p.name.toLocaleLowerCase()===trimmed.toLocaleLowerCase()&&
      p.group===chosen&&(presetMode(p)??form.mode)===form.mode);
    if(hit){confirmSameName(hit);return;}
    await saveNew();
  }
  async function renamePreset(){
    if(!renaming||!renaming.value.trim())return;
    await write('/'+encodeURIComponent(renaming.preset.id),patch({name:renaming.value.trim()}));
    editName(undefined);host.toast('success','预设已重命名');
  }
  async function overwritePreset(p:Preset){
    await write('/'+encodeURIComponent(p.id),patch({config:sheet.config,
      ...(p.group?{}:{hardware:sheet.settings.hardware})}));
    confirmOverwrite(undefined);host.toast('success','预设已更新');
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
    const incoming=obj(data);
    const name=typeof incoming.name==='string'?incoming.name.trim():'';
    const incomingGroup=typeof incoming.group==='string'?incoming.group:undefined;
    const hit=name?list.find(p=>p.name.toLocaleLowerCase()===name.toLocaleLowerCase()&&p.group===incomingGroup)
      ??list.find(p=>p.name.toLocaleLowerCase()===name.toLocaleLowerCase()):undefined;
    if(hit){reviewImport({data,name,replaceId:hit.id});return;}
    await importPreset(data);
  }
  async function importPreset(data:unknown,replaceId?:string){
    await write('/import',post(data));
    if(replaceId)await write('/'+encodeURIComponent(replaceId),{method:'DELETE'});
    reviewImport(undefined);host.toast('success',replaceId?'预设已覆盖导入':'预设已导入');
  }
  const column=(groups:boolean)=>{
    const visible=list.filter(p=>(groups?!!p.group:!p.group)&&p.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
    return <section className="min-w-0 space-y-2">
      <h3 className="text-xs font-semibold" style={quiet}>{groups?'单组小预设':'整套预设'}</h3>
      {!visible.length&&<p className="text-xs py-3" style={quiet}>{groups?'暂无参数组':'暂无整套预设'}</p>}
      {visible.map(p=>{
        const targetMode=presetMode(p)??form.mode;
        const compatible=targetMode===form.mode;
        const meta=p.group?categories[p.group]:p.mode==='script'?'自定义脚本':p.modelPackId;
        return <div key={p.id} className="flex items-center gap-1 border-b py-2" style={border}>
          <div className="flex-1 min-w-0">
            <button className="block w-full truncate text-left text-sm disabled:opacity-50" type="button" title={p.name}
              onClick={()=>void run(()=>apply(p))} disabled={busy||disabled||!compatible}>{p.name}</button>
            <div className="truncate text-xs" style={quiet}>{meta}{!compatible?' · 仅适用于'+(targetMode==='script'?'自定义脚本':'训练引擎')+'模式':''}</div>
          </div>
          <Button size="sm" variant="ghost" aria-label={'重命名 '+p.name} title="重命名" onClick={()=>editName({preset:p,value:p.name})} disabled={busy}><Pencil size={14}/></Button>
          <Button size="sm" variant="ghost" aria-label={'覆盖 '+p.name} title="用当前参数覆盖" onClick={()=>confirmOverwrite(p)} disabled={busy||disabled||!compatible}><Save size={14}/></Button>
          <Button size="sm" variant="ghost" aria-label={'导出 '+p.name} onClick={()=>saveText(p.name+'.json',JSON.stringify(p,null,2))}><Download size={14}/></Button>
          <Button size="sm" variant="ghost" aria-label={'删除 '+p.name} onClick={()=>ask(p)} disabled={busy}><Trash2 size={14}/></Button>
        </div>;
      })}
    </section>;
  };
  return renderOverlayPortal(<div data-stelaxis-overlay className="fixed inset-0"
    onMouseDown={e=>{if(e.target===e.currentTarget&&!busy)close();}}>
    <div ref={panel} tabIndex={-1} role="dialog" aria-label="预设" aria-modal="true" className="absolute overflow-auto p-5 rounded-2xl outline-none border"
      style={{top,width,left:Math.max(14,Math.min(position.right-width,window.innerWidth-width-14)),maxHeight:'calc(100dvh - '+(top+14)+'px)',
        background:'var(--stelaxis-surface-elevated)',boxShadow:'var(--stelaxis-shadow-md)',...border}}>
    <div className="space-y-5 text-sm">
      <Input aria-label="筛选预设" placeholder="筛选预设" value={query} onChange={e=>search(e.target.value)}/>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 max-h-[44vh] overflow-y-auto">{column(false)}{column(true)}</div>
      <div className="pt-4 border-t space-y-3" style={border}>
        <div className="flex justify-between gap-2 flex-wrap items-center">
          {form.mode==='engine'&&tab!=='core'?<Tabs options={[{value:'all',label:'保存整套'},{value:'section',label:'保存当前分类'}]}
            value={type} onChange={v=>mode(v==='all'?'all':'section')}/>:<span>保存整套</span>}
          <label className="cursor-pointer inline-flex items-center gap-1 text-xs"><Upload size={14}/>导入预设
            <input type="file" aria-label="导入预设" className="sr-only" accept=".json" disabled={busy}
              onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void run(()=>upload(file));}}/>
          </label>
        </div>
        <div className="flex gap-2 items-center">
          <Input value={name} onChange={e=>change(e.target.value)} aria-label="预设名称" maxLength={48}
            onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&name.trim()&&!disabled&&!busy)void run(add);}}
            placeholder={chosen?categories[chosen]+' · 预设名称':'整套预设名称'}/>
          <Button variant="primary" disabled={!name.trim()||busy||disabled} onClick={()=>void run(add)}>保存预设</Button>
        </div>
      </div>
      {disabled&&<p className="text-xs" style={quiet}>解除源码锁定后可套用或保存预设。</p>}
      {error&&<p role="alert" style={red}>{error}</p>}
    </div>
    <Modal title="重命名预设" open={!!renaming} onClose={()=>editName(undefined)} closeDisabled={busy}>
      <Input aria-label="新预设名称" maxLength={48} value={renaming?.value??''}
        onChange={e=>editName(cur=>cur?{...cur,value:e.target.value}:undefined)}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&renaming?.value.trim()&&!busy)void run(renamePreset);}}/>
      {error&&<p className="mt-2" role="alert" style={red}>{error}</p>}
      <div className="mt-4 flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>editName(undefined)}>取消</Button>
        <Button variant="primary" disabled={busy||!renaming?.value.trim()} onClick={()=>void run(renamePreset)}>保存名称</Button></div>
    </Modal>
    <Modal dangerous title="覆盖预设？" open={!!overwrite} onClose={()=>confirmOverwrite(undefined)} closeDisabled={busy}>
      <p>将用当前表单参数覆盖「{overwrite?.name}」。</p>
      {error&&<p className="mt-2" role="alert" style={red}>{error}</p>}
      <div className="mt-4 flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>confirmOverwrite(undefined)}>取消</Button>
        <Button variant="primary" disabled={busy} onClick={()=>{if(overwrite)void run(()=>overwritePreset(overwrite));}}>确认覆盖</Button></div>
    </Modal>
    <Modal dangerous title="已有同名预设" open={!!sameName} onClose={()=>confirmSameName(undefined)} closeDisabled={busy}>
      <p>已存在「{sameName?.name}」。可覆盖原预设或另存为新条目。</p>
      {error&&<p className="mt-2" role="alert" style={red}>{error}</p>}
      <div className="mt-4 flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>confirmSameName(undefined)}>取消</Button>
        <Button disabled={busy} onClick={()=>void run(()=>saveNew())}>另存新份</Button>
        <Button variant="primary" disabled={busy} onClick={()=>{if(sameName)void run(()=>saveNew(sameName.id));}}>覆盖已有</Button></div>
    </Modal>
    <Modal dangerous title="已有同名预设" open={!!duplicate} onClose={()=>reviewImport(undefined)} closeDisabled={busy}>
      <p>已存在「{duplicate?.name}」。可覆盖原预设，或在列表中保留两份。</p>
      {error&&<p role="alert" style={red}>{error}</p>}
      <div className="mt-4 flex justify-end gap-2"><Button data-stelaxis-cancel disabled={busy} onClick={()=>reviewImport(undefined)}>取消</Button>
        <Button disabled={busy} onClick={()=>{if(duplicate)void run(()=>importPreset(duplicate.data));}}>保留两份</Button>
        {duplicate?.replaceId&&<Button variant="primary" disabled={busy} onClick={()=>{if(duplicate)void run(()=>importPreset(duplicate.data,duplicate.replaceId));}}>覆盖已有</Button>}</div>
    </Modal>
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
