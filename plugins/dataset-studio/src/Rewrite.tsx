import React, { useEffect, useState } from 'react';
import { Button,Input,Select } from '@stelaxis/ui';
import type {PluginClientHost,TaggerBackend} from '@stelaxis/plugin-sdk';
import {errorText} from './albumTypes.js';

export function Rewrite({host,id,text,apply}:{host:PluginClientHost;id:string;text:string;apply:(v:string)=>void}){
  const api='/api/plugins/'+id;
  const [list,setList]=useState<TaggerBackend[]>([]),[backend,setBackend]=useState('');
  const [choice,setChoice]=useState('润色'),[max,setMax]=useState(160);
  const [dest,setDest]=useState(''),[consent,setConsent]=useState(false),[busy,setBusy]=useState(false);
  const [result,setResult]=useState<{source:string;draft:string}>(),[error,setError]=useState('');
  const remote=list.find(b=>b.id===backend)?.kind==='api';
  useEffect(()=>{
    let alive=true;
    void host.fetchJson<{backends:TaggerBackend[]}>(api+'/backends').then(r=>{
      if(!alive)return;
      const items=r.backends.filter(b=>b.id!=='wd14'&&b.ready);
      setList(items);setBackend(items[0]?.id??'');
    }).catch(e=>{if(alive)setError(errorText(e));});
    return ()=>{alive=false;};
  },[api,host]);
  useEffect(()=>{
    setConsent(false);setDest('');
    if(!remote)return;
    let alive=true;
    void host.fetchJson<{baseUrl:string}>(api+'/settings?backendId='+encodeURIComponent(backend)).then(r=>{
      if(alive)setDest(r.baseUrl);
    }).catch(e=>{if(alive)setError(errorText(e));});
    return ()=>{alive=false;};
  },[api,host,backend,remote]);
  const generate=async()=>{
    if(busy)return;
    setError('');setBusy(true);
    try{
      const body={backendId:backend,text,stylePrompt:choice,maxLength:choice==='精简'?max:undefined,
        confirmedEndpoint:remote&&consent?dest:undefined};
      const value=await host.fetchJson<{text:string}>(api+'/rewrite',{method:'POST',body:JSON.stringify(body)});
      setResult({source:text,draft:value.text});
    }catch(e){setError(errorText(e));}finally{setBusy(false);setConsent(false);}
  };
  return <details className="text-xs">
    <summary className="cursor-pointer font-medium">AI 改写</summary>
    {!list.length?<p className="mt-2">请在打标页配置一个语言模型。</p>:
      <fieldset disabled={busy} className="space-y-2 pt-2">
        <div className="flex gap-1">
          <Select aria-label="改写后端" value={backend} onChange={e=>setBackend(e.target.value)}>
            {list.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
          <Select aria-label="改写方式" value={choice} onChange={e=>setChoice(e.target.value)}>
            <option>润色</option><option>去掉冗词</option><option>精简</option>
          </Select>
        </div>
        {choice==='精简'&&<label>最多字符<Input type="number" min={1} max={24000} value={max} onChange={e=>setMax(prev=>Number.isFinite(e.target.valueAsNumber)?e.target.valueAsNumber:prev)}/></label>}
        {remote&&dest&&<label className="block break-all"><input type="checkbox" checked={consent}
          onChange={e=>setConsent(e.target.checked)}/> 向 {dest} 发送当前文字，对方可能收费</label>}
        <Button disabled={!text.trim()||busy||remote&&(!consent||!dest)} size="sm" onClick={()=>void generate()}>生成候选</Button>
        {result&&<div className="space-y-2 break-words">
          <p>{result.draft}</p>
          {result.source!==text?<p>原文已更改，请重新生成。</p>:
            <Button size="sm" onClick={()=>{apply(result.draft);setResult(undefined);}}>放入编辑框</Button>}
        </div>}
      </fieldset>}
    {error&&<p role="alert">{error}</p>}
  </details>;
}
