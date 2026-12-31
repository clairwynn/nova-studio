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
    delete settings.favorite;
    delete settings.modelSources;delete settings.modelComponents;
    settings.assets={};
  }
  if(s.config.initWeightsPath!==cfg.initWeightsPath||s.config.resumeStatePath!==cfg.resumeStatePath){
    delete settings.initSha256;
    delete settings.handoff;
    delete settings.favorite;
  }
  return {config:cfg,settings};
}
export function CodeDrawer({form,close}:{form:Form;close:()=>void}){
  const {host,sheet:{config},mode,change}=form;
  const raw=obj(config.rawOverride), command=obj(config.scriptMode), file=obj(command.configFile);
  const script=mode==='script';
  const [format,select]=useState<Format>(()=>{
    const chosen=locked(config)?raw.format:file.format??raw.format;
    return formats.find(v=>v===chosen)??'json';
  });
  const [text,setText]=useState(locked(config)?value(raw.content):'');
  const [busy,wait]=useState(!locked(config));
  const [edited,mark]=useState(locked(config));
  const [checked,check]=useState<Checked>();
  const [discard,confirm]=useState(false);
  const [notice,report]=useState('');
  const [pending,pendingState]=useState(locked(config));
  const [top,scroll]=useState(0);
  const [height,resize]=useState(400);
  const job=useRef<AbortController|undefined>(undefined);
  const editor=useRef<HTMLTextAreaElement>(null);
  const base=useRef(config);
  const clean=useRef<{format:Format;text:string}|undefined>(undefined);
  const opened=useRef({format,text});
  const unsaved=locked(base.current)
    ?text!==opened.current.text||format!==opened.current.format
    :edited;
  const filename=script&&value(file.filename)?value(file.filename).replace(/\.(?:toml|ya?ml|json)$/iu,format==='yaml'&&file.format===format?'.'+value(file.filename).split('.').at(-1):'.'+format):
    'user_config.'+format;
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
      if(edited){check(undefined);pendingState(true);}
      else clean.current={format:f,text:content.replace(/\r\n?/g,'\n')};
      select(f);setText(content);scroll(0);
    }catch(e){if(!request.signal.aborted)report(failure(e));}
    finally{if(!request.signal.aborted)wait(false);}
  };
  useEffect(()=>{
    if(!locked(base.current))void load(format,base.current);
    const node=editor.current;
    const observer=node?new ResizeObserver(()=>resize(node.clientHeight)):undefined;
    if(node)observer?.observe(node);
    return ()=>{job.current?.abort();observer?.disconnect();};
  },[]);
  useEffect(()=>{
    if(!edited)return;
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      void host.fetchJson<Checked>(engine+'/workbench/source',{...post({config:base.current,content:text,format}),signal:controller.signal})
        .then(r=>{if(!controller.signal.aborted)check(r);})
        .catch(e=>{if(!controller.signal.aborted)check({ok:false,error:failure(e)});})
        .finally(()=>{if(!controller.signal.aborted)pendingState(false);});
    },210);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[edited,format,text,host]);
  const apply=(unlock:boolean)=>{
    if(busy)return;
    if(!edited){close();return;}
    const result=checked?.config;
    if(pending||!checked?.ok||!result){
      report(pending?'正在核对源码':'修正源码，或放弃本次修改并解锁');
      return;
    }
    const next=unlock?{...result,rawOverride:{locked:false,format,content:''}}:result;
    if(script)next.scriptMode={...obj(next.scriptMode),configFile:{filename,format,content:text}};
    change(s=>replaceConfig(s,next));
    close();
  };
  const go=()=>{
    if(!checked?.line||!editor.current)return;
    const first=text.split('\n').slice(0,checked.line-1).reduce((n,t)=>n+t.length+1,0);
    editor.current.focus();
    editor.current.setSelectionRange(first,first+(text.split('\n')[checked.line-1]?.length??0));
    editor.current.scrollTop=Math.max(0,(checked.line-4)*20);
  };
  const lineCount=React.useMemo(()=>text.split('\n').length,[text]);
  const first=Math.max(0,Math.floor(top/20)-3);
  const visible=Math.min(Math.max(0,lineCount-first),Math.ceil(height/20)+8);
  const args=Array.isArray(config.extraArgs)?config.extraArgs.map(t=>"'"+String(t).replaceAll("'","'\\''")+"'"):[];
  const preview=script&&(!edited||(!pending&&checked?.ok));
  return <InspectorDrawer wide open title="代码视图" onClose={()=>apply(false)}>
    <div className="flex flex-wrap gap-2 items-center">
      <Tabs value={format} options={formats.map(f=>({value:f,label:f.toUpperCase()}))}
        onChange={v=>{
          const next=formats.find(f=>f===v);
          if(!next||v===format||busy)return;
          if(edited&&(!checked?.config||pending)){report('请处理当前格式中的错误');return;}
          void load(next,checked?.config??config);
        }}/>
      {edited&&<Badge tone="accent">源码草稿</Badge>}
      {edited&&<Button size="sm" disabled={busy||pending||!checked?.ok} onClick={()=>apply(true)}>应用并解除锁定</Button>}
    </div>
    {script&&<h3 className="font-medium text-sm">{filename}</h3>}
    <div className={'relative overflow-hidden flex rounded-xl border '+keyStyle} style={border}>
      <div className="w-12 shrink-0 text-right select-none overflow-hidden relative" aria-hidden="true"
        style={{height:'48vh',background:'var(--stelaxis-surface-hover)',...quiet}}>
        {Array.from({length:visible},(_,i)=>{
          const n=first+i+1;
          return <div key={n} className="pr-2 h-5 absolute inset-x-0" style={{top:12+(n-1)*20-top,
            ...(checked?.line===n?{...red,background:'var(--stelaxis-red-soft)',fontWeight:700}:{})}}>{n}</div>;
        })}
      </div>
      <textarea className="flex-1 min-w-0 block resize-none py-3 px-3 outline-none font-mono leading-5 text-xs"
        style={{height:'48vh',lineHeight:'20px',color:'var(--stelaxis-text)',background:'var(--stelaxis-surface)'}}
        wrap="off" ref={editor} aria-label="配置源码" data-stelaxis-unsaved={unsaved} value={text} readOnly={busy} aria-invalid={checked?.ok===false}
        autoCapitalize="off" autoCorrect="off" spellCheck={false} onScroll={e=>scroll(e.currentTarget.scrollTop)}
        onChange={e=>{
          const next=e.target.value;
          const changed=clean.current?.format!==format||clean.current.text!==next;
          setText(next);report('');check(undefined);mark(changed);pendingState(changed);
        }}/>
    </div>
    <div className="flex justify-between gap-2 flex-wrap items-center text-xs">
      <div style={notice||checked?.error?red:quiet} aria-live="polite">
        {checked?.line&&<button onClick={go} className="font-semibold underline mr-2">第 {checked.line} 行</button>}
        {checked?.error||notice||(busy?'生成中…':pending?'检查中…':edited?'完成后锁定源码':'编辑后可锁定源码')}
      </div>
      {edited&&<Button variant="ghost" size="sm" onClick={()=>confirm(true)}>放弃源码改动并解锁</Button>}
    </div>
    {preview&&<EnvPreview form={form}/>}
    {script&&<><h3 className="text-xs font-semibold">启动脚本预览</h3>
      <pre className={keyStyle+' whitespace-pre-wrap break-all'}>{[value(command.launchCommand),...args].join(' ')}</pre></>}
    <div className="flex justify-end"><Button variant="primary" disabled={busy||edited&&(pending||!checked?.ok)}
      onClick={()=>apply(false)}>完成</Button></div>
    <Modal dangerous open={discard} onClose={()=>confirm(false)} title="放弃源码改动？">
      <p>恢复表单中最后一次可用的配置并解除锁定。</p>
      <div className="mt-5 flex gap-2 justify-end"><Button data-stelaxis-cancel onClick={()=>confirm(false)}>取消</Button>
        <Button variant="danger" onClick={()=>{
          const restored={...base.current,rawOverride:{locked:false}};
          change(s=>replaceConfig(s,restored));close();
        }}>确认放弃</Button></div>
    </Modal>
  </InspectorDrawer>;
}
