import React,{useEffect,useState} from 'react';
import {Badge,Button,Input,Textarea} from '@stelaxis/ui';
import type {PluginClientHost} from '@stelaxis/plugin-sdk';
import type {ScriptTemplate} from './scriptMode/builtinTemplates.js';

type Draft=Pick<ScriptTemplate,'id'|'name'|'description'|'scriptMode'>;
type Damaged={id:string;path:string;message:string;removable:boolean};
type Access={sha256:string;name?:string;label?:string;scope?:string;createdAt?:string};
const message=(error:unknown)=>error instanceof Error?error.message:'操作未完成';
const empty:Draft={id:'',name:'',description:'',scriptMode:{launchCommand:'',env:{}}} as Draft;

export function TemplatePanel({host,base,imported}:{host:PluginClientHost;base:string;imported?:{id:number;draft:Draft}}){
  const [items,setItems]=useState<ScriptTemplate[]>();
  const [damaged,setDamaged]=useState<Damaged[]>([]);
  const [draft,setDraft]=useState<Draft>();
  const [existing,setExisting]=useState<string>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [open,setOpen]=useState(false);
  useEffect(()=>{if(imported){setOpen(true);setExisting(undefined);setDraft(imported.draft);}},[imported]);
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    void host.fetchJson<{templates:ScriptTemplate[];damagedTemplates?:Damaged[]}>(base+'/script-templates',{signal:controller.signal})
      .then(data=>{if(!controller.signal.aborted){setItems(data.templates);setDamaged(data.damagedTemplates??[]);setError('');}})
      .catch(e=>{if(!controller.signal.aborted)setError(message(e));});
    return ()=>controller.abort();
  },[base,host,open]);
  async function refresh(){
    const result=await host.fetchJson<{templates:ScriptTemplate[];damagedTemplates?:Damaged[]}>(base+'/script-templates');
    setItems(result.templates);setDamaged(result.damagedTemplates??[]);
  }
  async function submit(){
    if(!draft||busy)return;
    if(!existing&&items?.some(item=>item.id===draft.id)){setError('模板 ID 已存在，请使用另一个 ID');return;}
    setBusy(true);setError('');
    try{
      await host.fetchJson(base+'/script-templates',{method:'POST',body:JSON.stringify(draft)});
      setDraft(undefined);setExisting(undefined);await refresh();
    }catch(e){setError(message(e));}finally{setBusy(false);}
  }
  async function remove(id:string){
    if(busy)return;
    setBusy(true);setError('');
    try{await host.fetchJson(base+'/script-templates/'+encodeURIComponent(id),{method:'DELETE'});await refresh();}
    catch(e){setError(message(e));}finally{setBusy(false);}
  }
  const draftField=(key:'id'|'name'|'description',value:string)=>setDraft(current=>current?{...current,[key]:value}:current);
  return <details className="rounded-lg border border-[var(--stelaxis-border)] p-4" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">自定义脚本模板</summary>
    <div className="mt-3 space-y-3 text-sm">
      <Button size="sm" onClick={()=>{setExisting(undefined);setDraft(structuredClone(empty));}} disabled={busy}>新建模板</Button>
      {items?.map(item=><div className="flex flex-wrap items-center gap-2" key={item.id}>
        <strong>{item.name}</strong><Badge>{item.isBuiltin?'内置':'自定义'}</Badge>
        <span className="text-xs opacity-70">{item.description}</span>
        {!item.isBuiltin?<><Button size="sm" variant="ghost" disabled={busy} onClick={()=>{
          setExisting(item.id);setDraft({id:item.id,name:item.name,description:item.description,scriptMode:item.scriptMode});
        }}>编辑</Button><details><summary className="text-xs">删除</summary>
          <Button variant="danger" size="sm" disabled={busy} onClick={()=>void remove(item.id)}>确认删除模板</Button></details></>:null}
      </div>)}
      {!!damaged.length?<details><summary>损坏模板 · {damaged.length}</summary>
        {damaged.map(row=><div key={row.path} className="flex flex-wrap items-center gap-2 break-all py-1 text-xs">
          <span>{row.id} · {row.message}</span>{row.removable?<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void remove(row.id)}>删除损坏项</Button>:null}
        </div>)}
      </details>:null}
      {draft?<div className="space-y-2 border-t border-[var(--stelaxis-border)] pt-3">
        <div className="grid grid-cols-2 gap-2">
          <label>模板 ID<Input value={draft.id} disabled={busy||Boolean(existing)} onChange={e=>draftField('id',e.target.value)}/></label>
          <label>名称<Input value={draft.name} disabled={busy} onChange={e=>draftField('name',e.target.value)}/></label>
        </div>
        <label className="block">说明<Input value={draft.description} disabled={busy} onChange={e=>draftField('description',e.target.value)}/></label>
        <label className="block">启动命令<Textarea rows={3} value={draft.scriptMode.launchCommand??''} disabled={busy}
          onChange={e=>setDraft(current=>current?{...current,scriptMode:{...current.scriptMode,launchCommand:e.target.value}}:current)}/></label>
        <div className="flex gap-2"><Button size="sm" disabled={busy||!items||!draft.id||!draft.name||!draft.scriptMode.launchCommand} onClick={()=>void submit()}>保存模板</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={()=>setDraft(undefined)}>取消</Button></div>
      </div>:null}
      {error?<p role="alert" className="text-xs">{error}</p>:null}
    </div>
  </details>;
}

export function AuthorizedPanel({host,base,packNames}:{host:PluginClientHost;base:string;packNames:string[]}){
  const [items,setItems]=useState<Access[]>();
  const [unsupported,setUnsupported]=useState(false);
  const [error,setError]=useState('');
  const [opened,setOpened]=useState(false);
  async function refresh(){
    try{const data=await host.fetchJson<{approvals:Access[]}>(base+'/hooks/approvals');setItems(data.approvals);setUnsupported(false);}
    catch{setUnsupported(true);}
  }
  async function revoke(id:string){
    setError('');
    try{await host.fetchJson(base+'/hooks/approvals/'+encodeURIComponent(id),{method:'DELETE'});await refresh();}
    catch(e){setError(message(e));}
  }
  return <details className="rounded-lg border border-[var(--stelaxis-border)] p-4" onToggle={event=>{
    if(event.currentTarget.open&&!opened){setOpened(true);void refresh();}
  }}>
    <summary className="cursor-pointer font-medium">已授权执行项</summary>
    <div className="mt-3 space-y-2 text-xs">
      {packNames.length?<p>已批准适配器 {packNames.join('、')}。可在对应模型包详情撤销。</p>:<p>暂无已批准的外部适配器。</p>}
      {unsupported?<p>当前引擎未开放脚本和钩子授权清单。</p>:null}
      {items?.length===0?<p>暂无已授权的脚本或钩子。</p>:null}
      {items?.map(item=><div key={item.sha256} className="flex flex-wrap items-center gap-2">
        <span>{item.name??item.label??(item.scope==='script'?'自定义训练脚本':'训练钩子或扩展组件')}</span>
        <code>{item.sha256.slice(0,12)}</code>
        {item.createdAt?<span className="opacity-70">{item.createdAt.slice(0,19).replace('T',' ')}</span>:null}
        <Button size="sm" variant="ghost" onClick={()=>void revoke(item.sha256)}>撤销</Button>
      </div>)}
      {error?<p role="alert">{error}</p>:null}
    </div>
  </details>;
}
