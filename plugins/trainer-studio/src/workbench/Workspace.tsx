import React,{useEffect,useRef,useState} from 'react';
import type {PluginClientHost,RunRecord} from '@stelaxis/plugin-sdk';
import { Activity, ArrowLeft, ArrowRight, Clock, Puzzle } from 'lucide-react';
import { Badge, Button, Card, ErrorState, Skeleton } from '@stelaxis/ui';
import { border, quiet, red } from './Controls.js';
import { DatasetStep, dataIssue } from './DatasetStep.js';
import { Parameters } from './Parameters.js';
import { HardwareStep, hardwareIssue, useHardware } from './HardwareStep.js';
import { LaunchActions, LaunchStep } from './LaunchStep.js';
import { Monitor } from './Monitor.js';
import { History } from './History.js';
import { useWorkbench } from './useWorkbench.js';
import { useEntry } from './useEntry.js';
import { useRecords, type Records } from './useRecords.js';
import { usePreflight } from './usePreflight.js';
import { restoreSheet, type Restore } from './restore.js';
import { failure, value, type Data, type Form } from './state.js';

const labels=['数据集','训练参数','显卡选择','启动'];
const bg={background:'var(--stelaxis-surface-elevated)',...border};
type WorkspaceState=ReturnType<typeof useWorkbench>;
type View=(id:string,logs?:boolean)=>void;

function Header({step,go,history,monitor,valid,records}:{
  step:number;go:(n:number)=>void;history:()=>void;monitor:View;valid:boolean[];records:Records;
}){
  const live=records.live;
  const current=live??records.run;
  return <header className="sticky top-0 z-20 border-b px-5 py-3 grid gap-3 items-center grid-cols-2 xl:grid-cols-[1fr_auto_1fr]" style={bg}>
    <div className="flex items-center gap-2"><h1 className="font-semibold tracking-tight text-[22px]">训练</h1>
      {live&&<Badge tone={live.status==='paused'?'neutral':'accent'}>{live.status==='paused'?'已暂停':'运行中'}</Badge>}
    </div>
    <nav aria-label="训练步骤" className="order-3 xl:order-none col-span-full xl:col-span-1 justify-self-center max-w-full flex items-center flex-wrap gap-1 p-1 rounded-2xl"
      style={{background:'var(--stelaxis-surface-hover)'}}>
      {labels.map((label,n)=><button type="button" key={label} data-testid={'v3-step-'+(n+1)}
        className="rounded-xl relative py-2 px-3 text-[13px] font-medium transition-colors"
        aria-current={step===n?'step':undefined} onClick={()=>go(n)}
        style={step===n?{background:'var(--stelaxis-surface-elevated)',color:'var(--stelaxis-accent)',
          boxShadow:'0 1px 4px var(--stelaxis-border-strong)'}:quiet}>
        {n+1}. {label}
        {!valid[n]&&<span title="待完成" aria-label="待完成" className="absolute size-1.5 top-1.5 right-1 rounded-full"
          style={{background:'var(--stelaxis-red-signal)'}}/>}
      </button>)}
    </nav>
    <div className="flex gap-2 justify-end items-center">
      {current&&<Button size="sm" onClick={()=>monitor(current.id)}><Activity size={14}/>查看监控</Button>}
      <Button size="sm" variant="ghost" onClick={history}><Clock size={14}/>历史</Button>
    </div>
  </header>;
}
function Missing({host,children}:{host:PluginClientHost;children:React.ReactNode}){
  return <Card className="flex items-center gap-4 flex-wrap p-5">
    <span className="flex-1">{children}</span><Button onClick={()=>host.navigate('/plugins')}><Puzzle size={15}/>前往插件</Button>
  </Card>;
}

interface Props {
  form:Form; store:WorkspaceState; records:Records; step:number;go:(n:number)=>void;view:View;
  openHistory:()=>void;paused?:string;clearPause:()=>void;
}
function Wizard({form,store,records,step,go,view,openHistory,paused,clearPause}:Props){
  const {host,catalog,sheet,mode}=form;
  const device=useHardware(host,sheet.settings.providerId,step>=2);
  const gate=usePreflight(form,device,step===3&&catalog.engine&&!!catalog.providers.length,paused,view,store.flush);
  const hasEngine=catalog.engine;
  const ready=hasEngine&&!!catalog.providers.length;
  const mainSource=mode==='script'||!!sheet.settings.evidence;
  const valid=[!dataIssue(form),hasEngine&&mainSource&&!gate.result?.validation?.errors?.length,
    ready&&!!sheet.settings.hardware&&(!device.info||!hardwareIssue(form,device)),!!gate.result?.report?.ok&&!gate.block];
  const busy=gate.busy;
  const blocked=!!records.live&&records.live.id!==paused;
  const changeStep=(n:number)=>{if(!busy)go(n);};
  return <div className="min-h-full flex flex-col">
    <Header step={step} go={changeStep} history={openHistory} monitor={view} records={records} valid={valid}/>
    <div className="flex-1 w-full max-w-5xl min-w-0 mx-auto px-5 sm:px-7 py-6 space-y-4">
      {!!store.saveIssue&&<p className="text-xs break-all" role="status" style={red}>{store.saveIssue}</p>}
      {paused&&<Card className="flex flex-wrap gap-3 items-center px-4 py-3">
        <div className="flex-1 min-w-0"><strong>恢复暂停任务</strong>
          <p data-stelaxis-copy={value(sheet.config.resumeStatePath)} role="button" tabIndex={0} aria-label="复制断点路径" style={quiet} className="truncate text-xs" title={value(sheet.config.resumeStatePath)}>{value(sheet.config.resumeStatePath)}</p>
        </div><Button onClick={clearPause} disabled={busy}>返回监控</Button>
      </Card>}
      {!hasEngine&&<Missing host={host}>训练引擎未启用，仍可选择本机目录和查看历史。</Missing>}
      {step>=2&&!catalog.providers.length&&<Missing host={host}>尚未启用算力插件</Missing>}
      {blocked&&step===3&&<p>已有正在运行或已暂停的训练，请先查看监控。</p>}
      <div key={step} className="stelaxis-training-step">
        {step===0?<DatasetStep form={form}/>:step===1&&hasEngine?<Parameters form={form} mode={store.switchMode}
          list={store.initial?.presets??[]} update={store.updateShelf}/>:step===2&&catalog.providers.length?
          <HardwareStep form={form} device={device} resuming={!!paused}/>:step===3&&ready?
          <LaunchStep form={form} gate={gate} device={device} paused={paused}/>:null}
      </div>
    </div>
    <footer className="sticky bottom-0 z-10 flex items-center gap-3 px-5 py-3 border-t" style={bg}>
      {step>0&&<Button disabled={busy} onClick={()=>changeStep(step-1)}><ArrowLeft size={14}/>上一步</Button>}
      <div className="flex-1 min-w-0 flex items-center justify-end gap-2 flex-wrap">
        {step<3?<Button disabled={busy} variant="primary" onClick={()=>changeStep(step+1)}>下一步<ArrowRight size={14}/></Button>:
          ready&&!blocked?<LaunchActions gate={gate} form={form} paused={paused}/>:<Button variant="primary" disabled>启动训练</Button>}
      </div>
    </footer>
  </div>;
}

export function Workspace({host}:{host:PluginClientHost}){
  const store=useWorkbench(host);
  const records=useRecords(host);
  const [step,page]=useState(0);
  const [pause,fix]=useState<string>();
  const [history,drawer]=useState(false);
  const [screen,open]=useState<{id:string;tab:string}>();
  const [pending,move]=useState(false);
  const root=useRef<HTMLDivElement>(null);
  const changed=useRef(0);
  useEffect(()=>{root.current?.closest('main')?.scrollTo?.({top:0});},[step,screen]);
  useEffect(()=>()=>{changed.current++;},[]);
  const go=(n:number)=>{page(n);open(undefined);if(n<2)fix(undefined);};
  const view:View=(id,logs=false)=>{
    records.select(id);drawer(false);open({id,tab:logs?'logs':'overview'});fix(undefined);
  };
  useEntry({form:store.form,switchSheet:store.replace,show:go,monitor:view,drafts:store.draft});
  const restore=async(run:RunRecord,method:Restore,paused?:Data)=>{
    if(!store.catalog?.engine){host.toast('warning','请先启用训练引擎');return;}
    const token=++changed.current;
    move(true);
    try{
      const result=await restoreSheet(host,store.catalog,run,method,paused);
      if(changed.current!==token)return;
      store.replace(result.mode,result.sheet);
      fix(paused?run.id:undefined);drawer(false);open(undefined);page(paused?2:1);
    }catch(e){host.toast('error','配置未恢复',failure(e));}
    finally{if(changed.current===token)move(false);}
  };
  const active=screen&&records.run?.id===screen.id?records.run:undefined;
  return <div className="h-full min-w-0 text-[13px] tabular-nums" ref={root} style={{color:'var(--stelaxis-text)',background:'var(--stelaxis-sidebar)'}}>
    {pending?<Skeleton label="正在恢复配置"/>:screen?active?
      <Monitor key={screen.id+screen.tab} tab={screen.tab} host={host} records={records} run={active} exit={()=>open(undefined)}
        openHistory={()=>drawer(true)} restore={(...args)=>void restore(...args)}/>:
      records.error?<ErrorState description={records.error} onRetry={()=>open(undefined)}/>:<Skeleton label="正在读取训练记录"/>:
      store.form?<Wizard form={store.form} store={store} records={records} step={step} go={go} view={view} paused={pause}
        clearPause={()=>{if(pause)view(pause);}} openHistory={()=>drawer(true)}/>:
      store.error?<ErrorState description={store.error} onRetry={store.retry}/>:<Skeleton label="正在读取草稿"/>}
    {history&&<History records={records} close={()=>drawer(false)} view={view} choose={(run,method)=>void restore(run,method)}/>}
  </div>;
}
