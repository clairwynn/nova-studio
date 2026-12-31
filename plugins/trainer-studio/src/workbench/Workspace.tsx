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
import { VramBudgetBar } from './VramBudgetBar.js';
import { useParamValidation } from './useParamValidation.js';
import { usePreflight } from './usePreflight.js';
import { restoreSheet, type Restore } from './restore.js';
import { PausedModelReview } from './PausedModelReview.js';
import { resumeRoute } from './resumeRoute.js';
import { failure, value, type Data, type Form, type Sheet } from './state.js';

const labels=['数据集','训练参数','显卡选择','启动'];
const bg={background:'var(--stelaxis-surface-elevated)',...border};
type WorkspaceState=ReturnType<typeof useWorkbench>;
type View=(id:string,logs?:boolean)=>void;
type StepState='unknown'|'error'|'ok';

function Header({step,go,history,monitor,valid,records,form}:{
  step:number;go:(n:number)=>void;history:()=>void;monitor:View;valid:StepState[];records:Records;form:Form;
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
        {valid[n]!=='ok'&&<span title={valid[n]==='error'?'有待处理项':'未检查'} aria-label={valid[n]==='error'?'有待处理项':'未检查'}
          className="absolute size-1.5 top-1.5 right-1 rounded-full"
          style={{background:valid[n]==='error'?'var(--stelaxis-red-signal)':'var(--stelaxis-border-strong)'}}/>}
      </button>)}
    </nav>
    <div className="flex gap-2 justify-end items-center">
      {current&&<Button size="sm" onClick={()=>monitor(current.id)}><Activity size={14}/>查看监控</Button>}
      <Button size="sm" variant="ghost" onClick={history}><Clock size={14}/>历史</Button>
    </div>
    {step===1&&form.mode==='engine'&&form.catalog.engine&&<VramBudgetBar form={form}/>}
  </header>;
}
function Missing({host,children}:{host:PluginClientHost;children:React.ReactNode}){
  return <Card className="flex items-center gap-4 flex-wrap p-5">
    <span className="flex-1">{children}</span><Button onClick={()=>host.navigate('/plugins')}><Puzzle size={15}/>前往插件</Button>
  </Card>;
}

interface Props {
  form:Form; store:WorkspaceState; records:Records; step:number;go:(n:number)=>void;view:View;
  openHistory:()=>void;paused?:string;clearPause:()=>void;submitted:(id:string)=>void;
}
function Wizard({form:currentForm,store,records,step,go,view,openHistory,paused,clearPause,submitted}:Props){
  const validation=useParamValidation(currentForm,currentForm.catalog.engine&&step<3);
  const form={...currentForm,validation};
  const {host,catalog,sheet,mode}=form;
  const device=useHardware(host,sheet.settings.providerId,step>=2);
  useEffect(()=>{
    const minimum=device.info?.defaultMinVramMib;
    if(minimum!==undefined)store.rememberMinimum(sheet.settings.providerId,minimum);
  },[store.rememberMinimum,sheet.settings.providerId,device.info?.defaultMinVramMib]);
  const path=paused && step>=2 ? resumeRoute(records.history.find(r=>r.id===paused),
    sheet.settings.providerId,device.busy?undefined:device.info) : 'select';
  const select=path==='select';
  const gate=usePreflight(form,device,select&&step===3&&catalog.engine&&!!catalog.providers.length,paused,submitted,store.flush);
  const hasEngine=catalog.engine;
  const ready=hasEngine&&!!catalog.providers.length;
  const mainSource=mode==='script'||
    !!sheet.settings.evidence&&sheet.settings.evidence.modelPackId===sheet.config.modelPackId&&
    (!sheet.config.initWeightsPath||!!sheet.settings.initSha256||!!sheet.settings.handoff);
  const datasetProblem=dataIssue(form);
  const params=validation??gate.result?.validation;
  const valid:StepState[]=[datasetProblem?'error':'ok',
    !hasEngine||params?.errors.some(item=>!item.field.startsWith('datasets'))||!mainSource?'error':params?'ok':'unknown',
    !ready||device.error?'error':!device.info||device.busy?'unknown':!select?'unknown':hardwareIssue(form,device)?'error':'ok',
    !ready||gate.result?.error||gate.error?'error':gate.result?.report?.ok&&!gate.block?'ok':'unknown'];
  const busy=gate.busy;
  const blocked=!!records.live&&records.live.id!==paused;
  const changeStep=(n:number)=>{if(!busy)go(n);};
  const activeStep=useRef<HTMLDivElement>(null);
  const advance=()=>{
    if(step===1&&!paused){
      const invalid=activeStep.current?.querySelectorAll<HTMLElement>(
        'input[aria-invalid="true"]:enabled,textarea[aria-invalid="true"]:enabled,select[aria-invalid="true"]:enabled',
      );
      const first=Array.from(invalid??[]).find(field=>!field.closest('[hidden]')&&field.getClientRects().length>0);
      if(first){
        first.focus({preventScroll:true});
        first.scrollIntoView({block:'center',inline:'nearest'});
        return;
      }
    }
    changeStep(step+1);
  };
  return <div className="min-h-full flex flex-col">
    <Header step={step} go={changeStep} history={openHistory} monitor={view} records={records} valid={valid} form={form}/>
    <div className={'flex-1 w-full min-w-0 mx-auto space-y-4 '+(step===1?'max-w-[1600px] px-4 py-3':'max-w-5xl px-5 sm:px-7 py-6')}>
      {!!store.saveIssue&&<div className="flex items-center gap-2 text-xs" role="status" style={red}>
        <p className="break-all">{store.saveIssue}</p>{store.conflict&&<Button size="sm" onClick={store.loadLatest}>载入最新</Button>}
      </div>}
      {paused&&<Card className="flex flex-wrap gap-3 items-center px-4 py-3">
        <div className="flex-1 min-w-0"><strong>续训暂停任务 #{paused}</strong>
          <p data-stelaxis-copy={value(sheet.config.resumeStatePath)} role="button" tabIndex={0} aria-label="复制断点路径" style={quiet} className="truncate text-xs" title={value(sheet.config.resumeStatePath)}>{value(sheet.config.resumeStatePath)}</p>
        </div>
        {hasEngine&&<PausedModelReview key={paused} form={form} id={paused} disabled={busy}/>}
        <Button onClick={()=>view(paused)} disabled={busy}>查看监控</Button>
        <Button onClick={clearPause} disabled={busy}>退出续训</Button>
      </Card>}
      {!hasEngine&&<Missing host={host}>训练引擎未启用，仍可选择本机目录和查看历史。</Missing>}
      {step>=2&&!catalog.providers.length&&<Missing host={host}>尚未启用算力插件</Missing>}
      {blocked&&step===3&&records.live&&<Card className="flex justify-between gap-3 items-center p-4">
        <p>已有正在运行或已暂停的训练。</p><Button onClick={()=>view(records.live!.id)}>查看监控</Button>
      </Card>}
      <div key={step} className="stelaxis-training-step" ref={activeStep}>
        {paused&&!select?<Card className="space-y-3 p-4">
          <p role="status">{path==='monitor'?'原会话仍在运行。请在监控页点“恢复”，沿用原会话与断点。':
            device.busy?'正在核对原会话…':device.error||'尚未核实原会话。请确认已切回原账号，再刷新算力状态。'}</p>
          <div className="flex gap-2">
            <Button disabled={busy||device.busy} onClick={device.refresh}>刷新会话</Button>
            {path==='check'&&<Button disabled={busy} onClick={()=>host.navigate('/p/'+sheet.settings.providerId)}>查看算力账号</Button>}
          </div>
        </Card>:step===0?<DatasetStep form={form}/>:step===1&&hasEngine?<Parameters form={form} mode={store.switchMode} resuming={!!paused}
          list={store.initial?.presets??[]} update={store.updateShelf}/>:step===2&&catalog.providers.length?
          <HardwareStep form={form} device={device} resuming={!!paused}/>:step===3&&ready?
          <LaunchStep form={form} gate={gate} device={device} paused={paused} jump={changeStep}/>:null}
      </div>
      {step===0&&datasetProblem&&<p className="text-xs" style={red}>{datasetProblem}</p>}
    </div>
    <footer className="sticky bottom-0 z-10 flex items-center gap-3 px-5 py-3 border-t" style={bg}>
      {step>0&&<Button disabled={busy} onClick={()=>changeStep(step-1)}><ArrowLeft size={14}/>上一步</Button>}
      <div className="flex-1 min-w-0 flex items-center justify-end gap-2 flex-wrap">
        {paused&&!select?<Button disabled={busy} variant="primary" onClick={()=>view(paused)}>回监控页恢复</Button>:step<3?<>
          {(!hasEngine||step>=1&&!catalog.providers.length)&&<span className="text-xs" style={quiet}>{!hasEngine?'训练引擎未启用':'尚未启用算力插件'}</span>}
          <Button disabled={busy||!hasEngine||step>=1&&!catalog.providers.length} variant="primary" onClick={advance}>下一步<ArrowRight size={14}/></Button>
        </>:ready&&!blocked?<LaunchActions gate={gate} form={form} paused={paused}/>:<>
          {blocked&&<span className="text-xs" style={quiet}>已有运行中或已暂停的训练</span>}
          <Button variant="primary" disabled>启动训练</Button>
        </>}
      </div>
    </footer>
  </div>;
}

export function Workspace({host}:{host:PluginClientHost}){
  const store=useWorkbench(host);
  const records=useRecords(host);
  const [step,page]=useState(0);
  const [pause,fix]=useState<{id:string;sheet:Sheet}>();
  const [history,drawer]=useState(false);
  const [screen,open]=useState<{id:string;tab:string}>();
  const [pending,move]=useState(false);
  const root=useRef<HTMLDivElement>(null);
  const changed=useRef(0);
  useEffect(()=>{root.current?.closest('main')?.scrollTo?.({top:0});},[step,screen]);
  useEffect(()=>()=>{changed.current++;},[]);
  const go=(n:number)=>{page(n);open(undefined);};
  const view:View=(id,logs=false)=>{
    records.select(id);drawer(false);open({id,tab:logs?'logs':'overview'});
  };
  useEntry({form:pause?undefined:store.form,switchSheet:store.replace,show:go,monitor:view,drafts:store.draft});
  const restore=async(run:RunRecord,method:Restore,paused?:Data)=>{
    if(pause&&!paused){host.toast('warning','退出当前续训后可复用其他配置');return;}
    if(!store.catalog?.engine){host.toast('warning','请先启用训练引擎');return;}
    const token=++changed.current;
    move(true);
    try{
      const result=await restoreSheet(host,store.catalog,run,method,paused);
      if(changed.current!==token)return;
      if(paused)fix({id:run.id,sheet:result.sheet});
      else {store.replace(result.mode,result.sheet);fix(undefined);}
      drawer(false);open(undefined);page(paused&&result.sheet.settings.evidence?2:1);
    }catch(e){host.toast('error','配置未恢复',failure(e));}
    finally{if(changed.current===token)move(false);}
  };
  const active=screen&&records.run?.id===screen.id?records.run:undefined;
  const form=store.form&&pause?{...store.form,sheet:pause.sheet,mode:'engine' as const,disabled:true,
    change:()=>undefined,set:()=>undefined,options:(next:Partial<Sheet['settings']>)=>fix(p=>p&&({...p,sheet:{...p.sheet,settings:{...p.sheet.settings,...next}}}))}:store.form;
  return <div className="h-full min-w-0 text-[13px] tabular-nums" ref={root} data-stelaxis-unsaved={store.unprotected}
    style={{color:'var(--stelaxis-text)',background:'var(--stelaxis-sidebar)'}}>
    {pending?<Skeleton label="正在恢复配置"/>:screen?active?
      <Monitor key={screen.id+screen.tab} tab={screen.tab} host={host} records={records} run={active} exit={()=>open(undefined)}
        openHistory={()=>drawer(true)} comfy={store.catalog?.comfy??undefined} restore={(...args)=>void restore(...args)}/>:
      records.error?<ErrorState description={records.error} onRetry={()=>open(undefined)}/>:<Skeleton label="正在读取训练记录"/>:
      form?<Wizard form={form} store={store} records={records} step={step} go={go} view={view} paused={pause?.id}
        submitted={id=>{fix(undefined);view(id);}} clearPause={()=>fix(undefined)} openHistory={()=>drawer(true)}/>:
      store.error?<ErrorState description={store.error} onRetry={store.retry}/>:<Skeleton label="正在读取草稿"/>}
    {history&&<History records={records} host={host} engineReady={store.catalog?.engine===true} close={()=>drawer(false)} view={view} choose={(run,method)=>void restore(run,method)}/>}
  </div>;
}
