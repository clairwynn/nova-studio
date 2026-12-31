import React, { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Button, Input } from '@stelaxis/ui';
import { engine, failure, get, obj, post, value, type Form } from './state.js';
import { FieldGrid, Group, keyStyle, quiet, red } from './Controls.js';

export function EnvPreview({form}:{form:Form}) {
  const [env,setEnv]=useState<Record<string,string>>();
  const [error,report]=useState('');
  const {host,sheet:{config}}=form;
  useEffect(()=>{
    const task=new AbortController();
    const timer=setTimeout(()=>{
      void host.fetchJson<{env:Record<string,string>}>(engine+'/script-env-preview',{...post({config}),signal:task.signal})
        .then(result=>{if(!task.signal.aborted){setEnv(result.env);report('');}})
        .catch(e=>{if(!task.signal.aborted){setEnv(undefined);report(failure(e));}});
    },280);
    return ()=>{clearTimeout(timer);task.abort();};
  },[config,host]);
  return <div className="space-y-2">
    <h4 className="font-medium text-xs">环境变量预览</h4>
    {error?<p style={quiet}>{error}</p>:<pre className={keyStyle+' break-all whitespace-pre-wrap rounded-xl p-3'}
      style={{background:'var(--stelaxis-surface)'}}>
      {env?Object.entries(env).map(([k,v])=>k+'='+v).join('\n'):'正在读取…'}
    </pre>}
  </div>;
}
const secret=/(?:^|[_-])(?:api[_-]?key|access[_-]?key|private[_-]?key|password|passwd|passphrase|token|secret|cookie|credentials?|authorization|bearer)$/iu;
export function EnvEditor({form}:{form:Form}){
  const vars=obj(get(form.sheet.config,'scriptMode.env'));
  const [key,type]=useState('');
  const [shown,show]=useState<string[]>([]);
  const [expanded,expand]=useState(false);
  const [error,report]=useState('');
  const add=()=>{
    const name=key.trim();
    if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)||/^(?:STELAXIS_|LD_|DYLD_|BASH_ENV$|ENV$|PATH$|PYTHONPATH$|NODE_OPTIONS$|__proto__$|constructor$|prototype$)/i.test(name)){
      report('变量名无效或已由系统使用');return;
    }
    if(Object.hasOwn(vars,name)){report('变量名已存在');return;}
    form.set('scriptMode.env',{...vars,[name]:''}); type('');report('');
  };
  return <>
  <Group title="脚本权重交付">
    <FieldGrid form={form} base="scriptMode" fields={[[ 'artifactExtensions','附加权重后缀','lines' ]]}/>
    <p style={quiet} className="text-xs">默认核验 .safetensors、.pt、.ckpt。其他后缀每行填写一项，如 .bin、.pth、.gguf、.onnx 或 .lora。仅交付已核验的模型文件。</p>
    <details className="text-xs" style={quiet}><summary className="cursor-pointer">脚本如何确认安全停止</summary>
      <p>读取 $STELAXIS_GRACEFUL_STOP_FILE 中的 requestId。保存权重后，输出下列回执并以 0 退出。将示例中的编号替换为实际值。</p>
      <code className="break-all">{'__STELAXIS_TELEMETRY__ {"status":"stopped","requestId":"请求编号"}'}</code>
    </details>
    {form.validation?.errors.filter(item=>item.field.startsWith('scriptMode.artifactExtensions')).map((item,i)=>
      <p key={i} role="alert" className="text-xs" style={red}>{item.fact}</p>)}
  </Group>
  <Group title="环境变量">
    {Object.entries(vars).map(([name,v])=>{
      const guarded=secret.test(name.replace(/([a-z0-9])([A-Z])/g,'$1_$2'));
      return <div className="grid grid-cols-[minmax(90px,1fr)_2fr_auto_auto] gap-2 items-center" key={name}>
        <code className="truncate text-xs" title={name}>{name}</code>
        <Input type={guarded&&!shown.includes(name)?'password':'text'} autoComplete="off" aria-label={name} disabled={form.disabled}
          placeholder={guarded?'$变量名':'变量值'} value={value(v)}
          onChange={e=>form.set('scriptMode.env',{...vars,[name]:e.target.value})}/>
        <div>{guarded&&<Button size="sm" variant="ghost" aria-label={(shown.includes(name)?'隐藏 ':'显示 ')+name}
          onClick={()=>show(prev=>prev.includes(name)?prev.filter(k=>k!==name):[...prev,name])}>
          {shown.includes(name)?'隐藏':'显示'}</Button>}</div>
        <Button size="sm" variant="ghost" disabled={form.disabled} aria-label={'移除变量 '+name} onClick={()=>{
          const next={...vars};delete next[name];show(prev=>prev.filter(k=>k!==name));form.set('scriptMode.env',next);
        }}><X size={14}/></Button>
      </div>;
    })}
    <div className="flex items-center gap-2">
      <Input placeholder="变量名" aria-label="新增变量名" value={key} disabled={form.disabled} onChange={e=>type(e.target.value)} onKeyDown={e=>{
        if(e.key==='Enter'&&!e.nativeEvent.isComposing&&key.trim()&&!form.disabled)add();}}/>
      <Button disabled={!key.trim()||form.disabled} onClick={add}><Plus size={15}/>添加变量</Button>
    </div>
    {error&&<p role="alert" style={red}>{error}</p>}
    <p className="text-xs" style={quiet}>敏感项只填写目标会话已有的变量引用，例如 $ACCESS_TOKEN。</p>
    <details onToggle={e=>expand(e.currentTarget.open)}><summary className="cursor-pointer">查看脱敏值</summary>
      {expanded&&<EnvPreview form={form}/>}</details>
  </Group></>;
}
