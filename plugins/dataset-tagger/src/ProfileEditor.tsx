import React, { useEffect, useState } from 'react';
import { Button, Input, Select, Skeleton } from '@stelaxis/ui';
import type { PluginClientHost, TaggerBackend } from '@stelaxis/plugin-sdk';
import type { Profile } from './settings.js';

export type SafeProfile=Omit<Profile,'apiKey'>&{hasApiKey:boolean};
export type Options={host:PluginClientHost;api:string};
export function ProfileEditor({host,api,disabled,profile,onChange,backends,backend,select,changed,busy,setBusy}:Options&{
  disabled:boolean;profile?:SafeProfile;onChange:(config:SafeProfile)=>void;backends:TaggerBackend[];
  busy:boolean;setBusy:(value:boolean)=>void;
  backend:string;select:(id:string)=>void;changed:()=>void;
}){
  const [draft,setDraft]=useState<SafeProfile>(),[key,setKey]=useState<string>();
  const [exclude,setExclude]=useState(''),[error,setError]=useState('');
  useEffect(()=>{
    setDraft(profile);setKey(undefined);setExclude(profile?.exclude.join(', ')??'');setError('');
  },[profile]);
  const choose=async(field:'python'|'onnx'|'csv')=>{
    const windows=typeof navigator!=='undefined'&&/Windows/i.test(navigator.userAgent);
    setBusy(true);setError('');
    try{
      const file=await host.pickFile({title:'选择本机文件',extensions:field==='python'?(windows?['exe']:undefined):[field]});
      if(file){changed();setDraft(prev=>prev&&({...prev,[field]:file}));}
    }catch(e){setError(e instanceof Error?e.message:'无法选择文件');}finally{setBusy(false);}
  };
  const save=async()=>{
    if(!draft||busy)return;
    setBusy(true);setError('');
    const {hasApiKey,...data}=draft;
    try{
      const config=await host.fetchJson<SafeProfile>(api+'/settings',{method:'PUT',body:JSON.stringify({
        ...data,exclude:exclude.split(/[,，]/).map(s=>s.trim()).filter(Boolean),apiKey:key,
      })});
      onChange(config);host.toast('success','已保存打标设置');
    }catch(e){setError(e instanceof Error?e.message:'保存失败');}finally{setBusy(false);}
  };
  const file=(field:'python'|'onnx'|'csv',label:string)=>
    <label className="block">{label}
      <span className="flex items-center gap-2">
        <Input value={draft?.[field]??''} onChange={e=>setDraft(v=>v&&({...v,[field]:e.target.value}))} placeholder="选择本机文件"/>
        <Button type="button" onClick={()=>void choose(field)}>浏览</Button>
      </span>
    </label>;
  return <fieldset disabled={disabled||busy} className="space-y-3 min-w-0">
    <label className="block">后端<Select value={backend} onChange={e=>select(e.target.value)}>
      {backends.map(b=><option key={b.id} value={b.id}>{b.name} · {b.ready?'已配置':b.kind==='api'?'外部':'本机'}</option>)}
    </Select></label>
    {!draft||draft.backendId!==backend?<Skeleton lines={3}/>:<details open={!backends.find(b=>b.id===backend)?.ready}>
      <summary className="cursor-pointer text-sm">配置与依赖</summary>
      <div className="space-y-3 mt-3 text-xs" onChangeCapture={changed}>
        {backend==='wd14'?<>
          {file('python','Python 解释器')}{file('onnx','WD14 模型')}{file('csv','标签表')}
          <p>仅使用可信本机文件，需在此 Python 中备好 onnxruntime、numpy 和 Pillow。</p>
          <label className="block">置信阈值<Input type="number" min="0" max="1" step="0.05" value={draft.threshold}
            onChange={e=>setDraft({...draft,threshold:Number.isFinite(e.target.valueAsNumber)?e.target.valueAsNumber:draft.threshold})}/></label>
        </>:<>
          <label className="block">接口根地址<Input value={draft.baseUrl} placeholder="https://…/v1"
            onChange={e=>setDraft({...draft,baseUrl:e.target.value})}/></label>
          <label className="block">模型名称<Input value={draft.model} onChange={e=>setDraft({...draft,model:e.target.value})}/></label>
          <label className="block">密钥<Input type="password" autoComplete="off" value={key??''}
            placeholder={draft.hasApiKey?'已保存，地址不变时可留空':'按接口要求填写'} onChange={e=>setKey(e.target.value)}/></label>
          {draft.hasApiKey&&<Button size="sm" type="button" onClick={()=>{setKey('');changed();}}>{key===''?'保存后清除':'清除已存密钥'}</Button>}
          <label className="block">描述模板<Select value={draft.template}
            onChange={e=>setDraft({...draft,template:e.target.value as Profile['template']})}>
            {['Qwen-VL','JoyCaption','ToriiGate'].map(t=><option key={t}>{t}</option>)}</Select></label>
          {file('python','视频抽帧用 Python（仅视频，需 OpenCV）')}
          <label className="block">抽帧间隔（秒，每段最多 12 帧）<Input type="number" min="0.25" step="0.25" max="600"
            value={draft.interval} onChange={e=>setDraft({...draft,interval:Number.isFinite(e.target.valueAsNumber)?e.target.valueAsNumber:draft.interval})}/></label>
        </>}
        <label className="block">排除的标签<Input value={exclude} placeholder="用逗号分隔" onChange={e=>setExclude(e.target.value)}/></label>
        {error&&<p role="alert">{error}</p>}
        <Button onClick={()=>void save()} disabled={busy}>保存配置</Button>
      </div>
    </details>}
  </fieldset>;
}
