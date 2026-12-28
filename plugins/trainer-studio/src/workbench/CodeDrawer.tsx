import React, { useEffect, useRef, useState } from 'react';
import { Badge, Button, InspectorDrawer, Modal, Tabs } from '@stelaxis/ui';
import { EnvPreview } from './EnvEditor.js';
import { border, keyStyle, quiet, red } from './Controls.js';
import { engine, failure, locked, obj, post, value, type Data, type Form, type Format, type Sheet } from './state.js';

const formats:Format[]=['json','yaml','toml'];
interface Checked { ok:boolean; config?:Data; line?:number; error?:string }
function replaceConfig(s:Sheet,cfg:Data):Sheet {
  const settings={...s.settings};
  if (['modelPackId','modelOverridePath','assets'].some(k=>JSON.stringify(s.config[k])!==JSON.stringify(cfg[k]))){
    delete settings.evidence;
    settings.assets={};
  }
  if(s.config.initWeightsPath!==cfg.initWeightsPath||s.config.resumeStatePath!==cfg.resumeStatePath){
    delete settings.initSha256;
    delete settings.handoff;
  }
  return {config:cfg,settings};
}
export function CodeDrawer({form,close}:{form:Form;close:()=>void}){
  const {host,sheet:{config},mode,change}=form;
  const raw=obj(config.rawOverride), command=obj(config.scriptMode), file=obj(command.configFile);
  const script=mode==='script';
  const [format,select]=useState<Format>((locked(config)?raw.format:file.format??raw.format??'json') as Format);
  const [text,setText]=useState(locked(config)?value(raw.content):'');
  const [busy,wait]=useState(!locked(config));
  const [edited,mark]=useState(locked(config));
  const [checked,check]=useState<Checked>();
  const [discard,confirm]=useState(false);
  const [notice,report]=useState('');
  const [pending,pendingState]=useState(locked(config));
  const [finishing,finish]=useState(false);
  const job=useRef<AbortController|undefined>(undefined);
  const editor=useRef<HTMLTextAreaElement>(null);
  const numbers=useRef<HTMLDivElement>(null);
  const previous=useRef({...config,rawOverride:{locked:false}});
  const lock=(content:string,f:Format)=>{
    mark(true);check(undefined);pendingState(true);
    change(s=>({...s,config:{...s.config,rawOverride:{locked:true,format:f,content}}}));
  };
  const load=async(f:Format,source:Data)=>{
    job.current?.abort();
    const request=new AbortController();job.current=request;
    wait(true);report('');
    try{
      const empty=script&&!obj(source.scriptMode).configFile;
      const content=empty?(f==='toml'?'# user_config.toml\n':'{}\n'):
        (await host.fetchJson<{content:string}>(engine+'/serialize',{...post({
          config:source,format:f,target:script?'script_file':'job',
        }),signal:request.signal})).content;
      if(request.signal.aborted)return;
      select(f);setText(content);
      if(edited)lock(content,f);
    }catch(e){if(!request.signal.aborted)report(failure(e));}
    finally{if(!request.signal.aborted)wait(false);}
  };
  useEffect(()=>{
    if(!edited)void load(format,config);
    return ()=>job.current?.abort();
  },[]);
  useEffect(()=>{
    if(!edited)return;
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      void host.fetchJson<Checked>(engine+'/workbench/source',{...post({config,content:text,format}),signal:controller.signal})
        .then(r=>{if(!controller.signal.aborted)check(r);})
        .catch(e=>{if(!controller.signal.aborted)check({ok:false,error:failure(e)});})
        .finally(()=>{if(!controller.signal.aborted)pendingState(false);});
    },210);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[edited,format,text,config,host]);
  const apply=(unlock:boolean)=>{
    if(pending&&edited&&!unlock){finish(true);return;}
    const result=checked?.config;
    if(edited&&result&&!pending){
      change(s=>replaceConfig(s,unlock?{...result,rawOverride:{locked:false,format,content:''}}:result));
    }
    close();
  };
  useEffect(()=>{
    if(finishing&&!pending)apply(false);
  },[finishing,pending]);
  const go=()=>{
    if(!checked?.line||!editor.current)return;
    const first=text.split('\n').slice(0,checked.line-1).reduce((n,t)=>n+t.length+1,0);
    editor.current.focus();
    editor.current.setSelectionRange(first,first+(text.split('\n')[checked.line-1]?.length??0));
    editor.current.scrollTop=Math.max(0,(checked.line-4)*20);
  };
  const args = Array.isArray(config.extraArgs)?config.extraArgs.map(t=>"'"+String(t).replaceAll("'","'\\''")+"'"):[];
  return <InspectorDrawer wide open title="代码视图" onClose={()=>apply(false)}>
    <div className="flex flex-wrap gap-2 items-center">
      <Tabs value={format} options={formats.map(f=>({value:f,label:f.toUpperCase()}))}
        onChange={v=>{
          if(v===format||busy)return;
          if(edited&&(!checked?.config||pending)){report('请先处理当前格式中的错误');return;}
          void load(v as Format,checked?.config??config);
        }}/>
      {edited&&<Badge tone="accent">已锁定源码</Badge>}
      {edited&&<Button size="sm" disabled={busy||pending||!checked?.ok} onClick={()=>apply(true)}>解除锁定</Button>}
    </div>
    {script&&<h3 className="font-medium text-sm">user_config.{format}</h3>}
    <div className={'relative overflow-hidden flex rounded-xl border '+keyStyle} style={border}>
      <div className="w-12 shrink-0 py-3 text-right select-none overflow-hidden" ref={numbers} aria-hidden="true"
        style={{height:'48vh',background:'var(--stelaxis-surface-hover)',...quiet}}>
        {text.split('\n').map((_,i)=><div key={i} className="pr-2 h-5" style={checked?.line===i+1?
          {...red,background:'var(--stelaxis-red-soft)',fontWeight:700}:undefined}>{i+1}</div>)}
        <div className="h-7"/>
      </div>
      <textarea className="flex-1 min-w-0 block resize-none py-3 px-3 outline-none font-mono leading-5 text-xs"
        style={{height:'48vh',lineHeight:'20px',color:'var(--stelaxis-text)',background:'var(--stelaxis-surface)'}}
        wrap="off" ref={editor} aria-label="配置源码" value={text} readOnly={busy||finishing} aria-invalid={checked?.ok===false}
        autoCapitalize="off" autoCorrect="off" spellCheck={false}
        onScroll={e=>{if(numbers.current)numbers.current.scrollTop=e.currentTarget.scrollTop;}}
        onChange={e=>{const content=e.target.value;setText(content);report('');lock(content,format);}}/>
    </div>
    <div className="flex justify-between gap-2 flex-wrap items-center text-xs">
      <div style={notice||checked?.error?red:quiet} aria-live="polite">
        {checked?.line&&<button onClick={go} className="font-semibold underline mr-2">第 {checked.line} 行</button>}
        {notice||checked?.error||(busy?'生成中…':pending?'检查中…':edited?'已锁定，表单不会覆盖源码':'编辑后将锁定源码')}
      </div>
      {edited&&<Button variant="ghost" size="sm" onClick={()=>confirm(true)}>放弃源码修改</Button>}
    </div>
    {script&&<>
      <EnvPreview form={form}/>
      <h3 className="text-xs font-semibold">启动脚本预览</h3>
      <pre className={keyStyle+' whitespace-pre-wrap break-all'}>{[value(command.launchCommand),...args].join(' ')}</pre>
    </>}
    <div className="flex justify-end"><Button variant="primary" disabled={finishing||busy} onClick={()=>apply(false)}>{finishing?'检查中…':'完成'}</Button></div>
    <Modal dangerous open={discard} onClose={()=>confirm(false)} title="放弃源码修改？">
      <p>恢复表单中最后一次可用的配置并解除锁定。</p>
      <div className="mt-5 flex gap-2 justify-end"><Button data-stelaxis-cancel onClick={()=>confirm(false)}>取消</Button>
        <Button variant="danger" onClick={()=>{change(s=>replaceConfig(s,previous.current));close();}}>确认放弃</Button></div>
    </Modal>
  </InspectorDrawer>;
}
