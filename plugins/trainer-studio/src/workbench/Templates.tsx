import React, { useEffect, useState } from 'react';
import { Button, Input, Modal, Select } from '@stelaxis/ui';
import { engine, failure, obj, post, value, type Data, type Form } from './state.js';
import { quiet, red } from './Controls.js';

interface Template { id:string; name:string; description:string; isSimulation:boolean; isBuiltin:boolean; scriptMode:Data }
export function Templates({form}:{form:Form}){
  const {host,sheet:{config},disabled}=form;
  const [items,list]=useState<Template[]>([]);
  const [name,type]=useState('');
  const [dialog,show]=useState<''|'add'|'rename'|'replace'|'remove'|'apply'>('');
  const [staged,stage]=useState<Template>();
  const [revision,retry]=useState(0);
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
  },[host,url,revision]);
  async function apply(){
    if (busy||disabled)return;
    wait(true);report('');
    try{
      if(dialog==='add'||dialog==='rename'||dialog==='replace'){
        if(dialog!=='add'&&(!selected||selected.isBuiltin))throw new Error('需要选择自定义模板');
        const id=dialog==='add'?'user-'+crypto.randomUUID():selected!.id;
        const content=dialog==='rename'?selected!.scriptMode:script;
        const targetName=dialog==='replace'?selected!.name:name.trim();
        const result=await host.fetchJson<{template:Template}>(url,post({
          id,name:targetName,description:selected?.description??'',scriptMode:{...content,templateId:id},
        }));
        list(l=>[...l.filter(t=>t.id!==id),result.template]);form.set('scriptMode.templateId',id);
      }else if(dialog==='apply'&&staged){
        form.set('scriptMode',structuredClone(staged.scriptMode));stage(undefined);
      }else if(dialog==='remove'&&selected&&!selected.isBuiltin){
        await host.fetchJson(url+'/'+encodeURIComponent(selected.id),{method:'DELETE'});
        list(l=>l.filter(t=>t.id!==selected.id));form.set('scriptMode.templateId',undefined);
      }
      show('');
    }catch(e){report(failure(e));}finally{wait(false);}
  }
  const hasDraft=Boolean(value(script.launchCommand).trim()||value(script.installScript).trim()||
    Object.keys(obj(script.env)).length||script.configFile||value(script.stepRegex).trim()||value(script.lossRegex).trim());
  const closeDialog=()=>{show('');stage(undefined);report('');};
  return <div className="space-y-2">
    <div className="flex flex-wrap gap-2 items-center">
      <div className="min-w-48 flex-1"><Select aria-label="脚本模板" disabled={disabled||busy} value={value(script.templateId)}
        onChange={e=>{
          const picked=items.find(t=>t.id===e.target.value);
          if(picked&&hasDraft&&JSON.stringify(script)!==JSON.stringify(picked.scriptMode)){
            report('');stage(picked);show('apply');
          }else if(picked)form.set('scriptMode',structuredClone(picked.scriptMode));
          else form.set('scriptMode.templateId',undefined);
        }}>
        <option value="">自定义命令</option>
        {items.map(t=><option key={t.id} value={t.id}>{t.name}{t.isBuiltin?' · 内置':''}</option>)}
      </Select></div>
      <Button disabled={disabled||busy||selected?.isSimulation} onClick={()=>{type('');report('');show('add');}}>保存为模板</Button>
      {selected&&!selected.isBuiltin&&<>
        <Button disabled={disabled||busy} variant="ghost" onClick={()=>{type(selected.name);report('');show('rename');}}>重命名</Button>
        <Button disabled={disabled||busy} variant="ghost" onClick={()=>{report('');show('replace');}}>覆盖模板</Button>
        <Button disabled={disabled||busy} variant="ghost" onClick={()=>{report('');show('remove');}}>删除模板</Button>
      </>}
    </div>
    {selected?.description&&<p className="text-xs" style={quiet}>{selected.description}</p>}
    {(disabled||selected?.isSimulation)&&<p className="text-xs" style={quiet}>{disabled?'源码锁定后不可更改模板':'模拟模板不能另存'}</p>}
    {!dialog&&error&&<div role="alert" style={red}>{error} <Button size="sm" onClick={()=>{report('');retry(n=>n+1);}}>重试</Button></div>}
    <Modal open={!!dialog} onClose={closeDialog} title={dialog==='add'?'保存脚本模板':dialog==='rename'?'重命名模板':dialog==='replace'?'覆盖脚本模板？':dialog==='apply'?'套用脚本模板？':'删除脚本模板'}
      dangerous={['remove','replace','apply'].includes(dialog)} closeDisabled={busy}>
      <div className="space-y-4 text-sm">
        {(dialog==='add'||dialog==='rename')?<Input aria-label="模板名称" maxLength={80} value={name} placeholder="模板名称"
          onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&!busy&&name.trim())void apply();}}
          onChange={e=>type(e.target.value)}/>:
          dialog==='apply'?<p>套用「{staged?.name}」将替换当前命令、环境和脚本配置。</p>:
            dialog==='replace'?<p>将用当前脚本覆盖「{selected?.name}」。</p>:<p>删除「{selected?.name}」后仍保留当前命令。</p>}
        {error&&<p style={red} role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button data-stelaxis-cancel disabled={busy} onClick={closeDialog}>取消</Button>
          <Button variant={dialog==='remove'?'danger':'primary'} disabled={busy||(dialog==='add'||dialog==='rename')&&!name.trim()}
            onClick={()=>void apply()}>{dialog==='remove'?'确认删除':dialog==='apply'?'确认套用':'保存'}</Button>
        </div>
      </div>
    </Modal>
  </div>;
}
