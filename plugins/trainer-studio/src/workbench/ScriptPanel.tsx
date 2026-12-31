import React, { useRef, useState } from 'react';
import { Button, Input, Textarea } from '@stelaxis/ui';
import { FileCode, Upload } from 'lucide-react';
import { Area, FieldGrid, Group, keyStyle, quiet, red } from './Controls.js';
import { engine, failure, locked, obj, post, value, type Form, type Format } from './state.js';
import { JobFields } from './BaseParameters.js';
import { EnvEditor } from './EnvEditor.js';
import { Hooks } from './Hooks.js';
import { Templates } from './Templates.js';
import { RegexPreview } from './RegexPreview.js';

const variables=['DATASET_DIR','OUTPUT_DIR','MODELS_DIR','CONFIG_FILE','STEPS','EPOCHS','LR','RANK','RESOLUTION','RUN_ID',
  'JOB_NAME','RUN_DIR','TRIGGER_WORD','RESUME_PATH','CONTROL_DIR','GRACEFUL_STOP_FILE','BATCH_SIZE','GRAD_ACCUM',
  'SEED','DETERMINISTIC','OUTPUT_FORMAT','RESOLUTIONS','HORIZON_MODE','LIMIT_FLAG','LIMIT_VALUE'];
export function ScriptPanel({form,code}:{form:Form;code:()=>void}){
  const script=obj(form.sheet.config.scriptMode);
  const file=obj(script.configFile);
  const disabled=form.disabled;
  const command=value(script.launchCommand);
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const source=locked(form.sheet.config)?obj(form.sheet.config.rawOverride):file;
  const upload=useRef<HTMLInputElement>(null);
  const input=useRef<HTMLDivElement>(null);
  const cursor=useRef<[number,number]|null>(null);
  const insert=(key:string)=>{
    const tag='"$STELAXIS_'+key+'"';
    const [start,end]=cursor.current??[command.length,command.length];
    const before=command.slice(0,start), after=command.slice(end);
    const next=before+(before&&!/\s$/.test(before)?' ':'')+tag;
    form.set('scriptMode.launchCommand',next+after);
    cursor.current=[next.length,next.length];
    requestAnimationFrame(()=>{
      const entry=input.current?.querySelector('input');
      entry?.focus();entry?.setSelectionRange(next.length,next.length);
    });
  };
  async function load(f?:File) {
    if(!f||disabled||busy)return;
    report('');wait(true);
    try{
      const suffix=f.name.split('.').pop()?.toLowerCase();
      const kind=suffix==='yml'?'yaml':suffix;
      if(!kind||!['toml','json','yaml'].includes(kind))throw new Error('请选择 JSON、YAML 或 TOML 文件');
      if(f.size>1024*1024)throw new Error('文件超过 1 MiB');
      const content=new TextDecoder('utf-8',{fatal:true}).decode(await f.arrayBuffer());
      if (/[/\\\p{Cc}]/u.test(f.name))throw new Error('文件名无效');
      const format=kind as Format;
      await form.host.fetchJson(engine+'/parse-raw',post({content,format}));
      form.change(s=>locked(s.config)?s:{...s,config:{...s.config,
        scriptMode:{...obj(s.config.scriptMode),configFile:{filename:f.name,format,content}}}});
    }catch(e){report(failure(e));}finally{wait(false);}
  }
  return <>
    <JobFields form={form}/>
    <Group title="脚本与入口">
      <Templates form={form}/>
      <Area title="安装脚本" tip="在目标会话准备阶段运行的 Bash 脚本">
        <Textarea className={keyStyle} spellCheck={false} rows={5} disabled={disabled} aria-label="安装脚本"
          value={value(script.installScript)} onChange={e=>form.set('scriptMode.installScript',e.target.value)}/>
      </Area>
      <div className="space-y-2">
        <p className="text-xs" style={quiet}>插入启动变量</p>
        <div className="flex flex-wrap gap-1.5">
          {variables.map(k=><button type="button" disabled={disabled} key={k} onClick={()=>insert(k)}
            className="rounded-full font-mono text-xs py-1 px-2.5" title={'$STELAXIS_'+k}
            style={{background:'var(--stelaxis-accent-soft)',color:'var(--stelaxis-accent)'}}>{'$STELAXIS_'+k}</button>)}
        </div>
        <div ref={input}><Area title="启动命令"><Input className={keyStyle} spellCheck={false} aria-label="启动命令"
          value={command} disabled={disabled} placeholder="python train.py"
          onSelect={e=>{const el=e.currentTarget;cursor.current=[el.selectionStart??0,el.selectionEnd??0];}}
          onChange={e=>form.set('scriptMode.launchCommand',e.target.value)}/></Area></div>
      </div>
      <div className="flex items-center flex-wrap gap-2">
        <input type="file" className="hidden" ref={upload} data-testid="script-config-upload" accept=".json,.yaml,.yml,.toml"
          onChange={e=>{void load(e.target.files?.[0]);e.target.value='';}}/>
        <Button onClick={()=>upload.current?.click()} disabled={disabled||busy}><Upload size={15}/>导入配置文件</Button>
        <Button variant="ghost" onClick={code}><FileCode size={15}/>代码视图</Button>
        {!!source.format&&<><span style={quiet} className="text-xs">{value(file.filename)||'user_config.'+value(source.format)}</span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={()=>form.change(s=>({...s,config:{...s.config,
            rawOverride:{locked:false},scriptMode:{...obj(s.config.scriptMode),configFile:undefined}}}))}>移除配置</Button></>}
      </div>
      {error&&<p style={red} role="alert">{error}</p>}
      <FieldGrid form={form} base="scriptMode" fields={[
        ['stepRegex','步数正则','optional','从脚本输出中提取当前步数'],['lossRegex','Loss 正则','optional','从脚本输出中提取损失值'],
      ]}/>
      <RegexPreview step={value(script.stepRegex)} loss={value(script.lossRegex)}/>
    </Group>
    <EnvEditor form={form}/><Hooks form={form}/>
  </>;
}
