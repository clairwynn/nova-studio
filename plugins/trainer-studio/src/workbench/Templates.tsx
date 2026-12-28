import React, { useEffect, useState } from 'react';
import { Button, Input, Modal, Select } from '@stelaxis/ui';
import { engine, failure, obj, post, value, type Data, type Form } from './state.js';
import { quiet, red } from './Controls.js';

interface Template { id:string; name:string; description:string; isSimulation:boolean; isBuiltin:boolean; scriptMode:Data }
export function Templates({form}:{form:Form}){
  const {host,sheet:{config},disabled}=form;
  const [items,list]=useState<Template[]>([]);
  const [name,type]=useState('');
  const [dialog,show]=useState<''|'add'|'remove'>('');
  const [busy,wait]=useState(false);
  const [error,report]=useState('');
  const script=obj(config.scriptMode);
  const selected=items.find(t=>t.id===script.templateId);
  const url=engine+'/script-templates';
  useEffect(()=>{
    const job=new AbortController();
    void host.fetchJson<{templates:Template[]}>(url,{signal:job.signal}).then(v=>{if(!job.signal.aborted)list(v.templates);})
      .catch(e=>{if(!job.signal.aborted)report(failure(e));});
    return ()=>job.abort();
  },[host,url]);
  async function apply(){
    if (busy||disabled)return;
    wait(true);report('');
    try{
      if(dialog==='add'){
        const id='user-'+crypto.randomUUID();
        const result=await host.fetchJson<{template:Template}>(url,post({id,name:name.trim(),scriptMode:{...script,templateId:id}}));
        list(l=>[...l,result.template]);
        form.set('scriptMode.templateId',id);
      }else if(dialog==='remove'&&selected&&!selected.isBuiltin){
        await host.fetchJson(url+'/'+encodeURIComponent(selected.id),{method:'DELETE'});
        list(l=>l.filter(t=>t.id!==selected.id));form.set('scriptMode.templateId',undefined);
      }
      show('');
    }catch(e){report(failure(e));}finally{wait(false);}
  }
  return <div className="space-y-2">
    <div className="flex flex-wrap gap-2 items-center">
      <div className="min-w-48 flex-1"><Select aria-label="脚本模板" disabled={disabled||busy} value={value(script.templateId)}
        onChange={e=>{
          const picked=items.find(t=>t.id===e.target.value);
          if(picked)form.set('scriptMode',structuredClone(picked.scriptMode));
          else form.set('scriptMode.templateId',undefined);
        }}>
        <option value="">自定义命令</option>
        {items.map(t=><option key={t.id} value={t.id}>{t.name}{t.isBuiltin?' · 内置':''}</option>)}
      </Select></div>
      <Button disabled={disabled||busy||selected?.isSimulation} onClick={()=>{type('');report('');show('add');}}>保存为模板</Button>
      {selected&&!selected.isBuiltin&&<Button disabled={disabled||busy} variant="ghost" onClick={()=>show('remove')}>删除模板</Button>}
    </div>
    {selected?.description&&<p className="text-xs" style={quiet}>{selected.description}</p>}
    {!dialog&&error&&<p role="alert" style={red}>{error}</p>}
    <Modal open={!!dialog} onClose={()=>show('')} title={dialog==='add'?'保存脚本模板':'删除脚本模板'}
      dangerous={dialog==='remove'} closeDisabled={busy}>
      <div className="space-y-4 text-sm">
        {dialog==='add'?<Input aria-label="模板名称" maxLength={80} value={name} placeholder="模板名称" onChange={e=>type(e.target.value)}/>:
          <p>删除「{selected?.name}」后仍保留当前命令。</p>}
        {error&&<p style={red} role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button data-stelaxis-cancel disabled={busy} onClick={()=>show('')}>取消</Button>
          <Button variant={dialog==='add'?'primary':'danger'} disabled={busy||dialog==='add'&&!name.trim()}
            onClick={()=>void apply()}>{dialog==='add'?'保存模板':'确认删除'}</Button>
        </div>
      </div>
    </Modal>
  </div>;
}
