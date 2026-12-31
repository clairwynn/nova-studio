import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Card, InfoTooltip, Input, Select, Switch, Textarea } from '@stelaxis/ui';
import { Plus, X } from 'lucide-react';
import { get, numeric, rows, value, type Data, type Form } from './state.js';
import { numberPattern } from './parameterImport.js';

export const quiet={color:'var(--stelaxis-text-secondary)'};
export const border={borderColor:'var(--stelaxis-border)'};
export const red={color:'var(--stelaxis-red)'};
export const accent={color:'var(--stelaxis-accent)'};
export const keyStyle='font-mono text-xs leading-5';
export function Group({title,children,action,sub}:{title:string;children:ReactNode;action?:ReactNode;sub?:ReactNode}) {
  return <Card className="min-w-0">
    <header className="flex flex-wrap justify-between items-center gap-2 border-b px-5 py-4" style={border}>
      <div className="min-w-0"><h3 className="font-semibold text-sm break-words">{title}</h3>
        {sub&&<div className="mt-1 text-xs break-words" style={quiet}>{sub}</div>}</div>{action}
    </header>
    <div className="space-y-4 px-5 py-4">{children}</div>
  </Card>;
}
export function Label({title,tip}:{title:string;tip?:string}) {
  return <span className="flex gap-1 items-center text-xs font-medium min-h-5" style={quiet}>
    {title}{tip&&<InfoTooltip content={tip} label={'关于'+title}/>}
  </span>;
}
export function Area({title,children,wide,tip}:{title:string;children:ReactNode;wide?:boolean;tip?:string}){
  return <div className={'space-y-1 min-w-0 '+(wide?'col-span-full':'')}><Label title={title} tip={tip}/>{children}</div>;
}
export const grid='grid gap-x-5 gap-y-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,185px),1fr))]';
type Kind='text'|'num'|'nullable'|'bool'|'multiline'|'lines'|'sizes'|'pair'|'json'|'optional'|string[]|Record<string,string>;
interface FieldOptions {
  min?:number; max?:number; integer?:boolean; unit?:string; disabled?:boolean; optional?:boolean; placeholder?:string;
}
export type Field=[string,string,Kind?,string?,FieldOptions?];
const fieldLimits:Record<string,FieldOptions>={
  steps:{integer:true,min:1,unit:'步'}, epochs:{integer:true,min:1,unit:'轮'},
  batchSize:{integer:true,min:1}, gradAccum:{integer:true,min:1}, seed:{integer:true},
  'network.linearDim':{integer:true,min:1}, 'network.linearAlpha':{min:Number.MIN_VALUE},
  'network.convDim':{integer:true,min:0}, 'network.convAlpha':{min:0}, 'network.factor':{integer:true,placeholder:'-1'},
  'network.networkDropout':{min:0,max:1}, 'network.rankDropout':{min:0,max:1}, 'network.moduleDropout':{min:0,max:1},
  'bucketing.step':{integer:true,min:1,unit:'px'}, 'bucketing.minRes':{integer:true,min:1,unit:'px'}, 'bucketing.maxRes':{integer:true,min:1,unit:'px'},
  'caching.ramCacheMb':{integer:true,min:0,max:65536,unit:'MiB'},
  'optimizer.weightDecay':{min:0}, 'optimizer.maxGradNorm':{min:0}, 'optimizer.gradExplodeThreshold':{min:Number.MIN_VALUE},
  'optimizer.unetLr':{min:Number.MIN_VALUE}, 'optimizer.textEncoderLr':{min:Number.MIN_VALUE},
  'optimizer.textEncoder2Lr':{min:Number.MIN_VALUE}, 'optimizer.loraPlusLrRatio':{min:Number.MIN_VALUE},
  'scheduler.warmupSteps':{integer:true,min:0,unit:'步'}, 'scheduler.warmupRatio':{min:0,max:1},
  'scheduler.numCycles':{min:Number.MIN_VALUE}, 'scheduler.power':{min:Number.MIN_VALUE}, 'scheduler.minLrRatio':{min:0,max:1},
  'diffusion.discreteFlowShift':{min:Number.MIN_VALUE}, 'diffusion.multiresNoiseIterations':{integer:true,min:0,max:16},
  'diffusion.multiresNoiseDiscount':{min:0}, 'diffusion.ipNoiseGamma':{min:0}, 'diffusion.huberC':{min:Number.MIN_VALUE},
  'runtime.numWorkers':{integer:true,min:0,max:16,unit:'线程'}, 'runtime.prefetchFactor':{integer:true,min:1,max:16,unit:'批'},
  'runtime.blocksToSwap':{integer:true,min:0}, 'runtime.numProcesses':{integer:true,min:1,max:64},
  'sampling.every':{integer:true,min:1}, 'sampling.steps':{integer:true,min:1,max:1000,unit:'步'}, 'sampling.guidanceScale':{min:0},
  'sampling.width':{integer:true,min:64,max:8192,unit:'px'}, 'sampling.height':{integer:true,min:64,max:8192,unit:'px'}, 'sampling.seed':{integer:true},
  'saving.saveEverySteps':{integer:true,min:0,unit:'步'}, 'saving.saveEveryEpochs':{integer:true,min:0,unit:'轮'},
  'saving.maxSavesToKeep':{integer:true,min:0,unit:'份'}, 'saving.ema.decay':{min:0,max:1},
  repeats:{integer:true,min:1}, weight:{min:Number.MIN_VALUE}, keepTokens:{integer:true,min:0},
  captionDropout:{min:0,max:1}, tokenDropout:{min:0,max:1},
};
function noConvTargets(form:Form) {
  const id = form.sheet.config.modelPackId;
  const pack = form.catalog.packs.find(p => p.id === id);
  return form.mode === 'engine' && ['moss_image','krea2','anima'].includes(String(pack?.inspectionFamily ?? id));
}
function inlineFact(form:Form,path:string):string|undefined {
  if(form.mode!=='engine')return undefined;
  const cfg=form.sheet.config, id=value(cfg.modelPackId);
  const pack=form.catalog.packs.find(p=>p.id===id);
  const family=String(pack?.inspectionFamily??pack?.family??id);
  if(path==='runtime.mixedPrecision'&&family==='moss_image'&&get(cfg,'runtime.mixedPrecision')==='fp16')return 'MOSS Image 计算使用 BF16 或 FP32';
  if(path==='runtime.loraPrecision'&&get(cfg,'runtime.mixedPrecision')==='fp16'&&get(cfg,'runtime.loraPrecision')==='fp16')return 'FP16 计算需要 FP32 或 BF16 的 LoRA 精度';
  if(path==='runtime.quantizeMode'&&get(cfg,'network.type')==='full'&&get(cfg,'runtime.quantizeMode')&&get(cfg,'runtime.quantizeMode')!=='none')return '全量训练需关闭量化';
  if(path==='bucketing.maxRes'&&get(cfg,'bucketing.enabled')===true){
    const lo=numeric(get(cfg,'bucketing.minRes')), hi=numeric(get(cfg,'bucketing.maxRes'));
    if(lo!==null&&hi!==null&&lo>hi)return '最大边长小于最小边长';
  }
  if(path==='caching.cacheTextEmbeddings'&&get(cfg,'caching.cacheTextEmbeddings')===true&&
    (get(cfg,'network.trainTextEncoder')===true||get(cfg,'network.trainTextEncoder2')===true))return '训练文本编码器时不能固定文本嵌入';
  if(path==='network.trainTextEncoder'&&family==='moss_image'&&get(cfg,'network.trainTextEncoder')===true)return 'MOSS Image 需要冻结文本编码器';
  if(path==='sampling.useEma'&&get(cfg,'sampling.enabled')===true&&get(cfg,'sampling.useEma')===true&&get(cfg,'saving.ema.enabled')!==true)return '未启用 EMA，无法使用其权重采样';
  if(path==='network.factor'&&get(cfg,'network.type')==='lokr'){
    const f=numeric(get(cfg,'network.factor'));
    if(f!==null&&f!==-1&&f<1)return 'LoKr 分解因子须为 -1 或正整数';
  }
  if(path==='optimizer.args.maxLr'){
    const lo=numeric(get(cfg,'optimizer.args.minLr')), hi=numeric(get(cfg,'optimizer.args.maxLr'));
    if(lo!==null&&hi!==null&&lo>hi)return '最高学习率低于最低学习率';
  }
  if(path==='runtime.numProcesses'&&get(cfg,'runtime.distributedMode')==='single'){
    const n=numeric(get(cfg,'runtime.numProcesses'));
    if(n!==null&&n!==1)return '单进程模式的进程数须为 1';
  }
  return undefined;
}
const disabledField = (form:Form,path:string) => {
  const cfg=form.sheet.config;
  if(path.startsWith('bucketing.')&&path!=='bucketing.enabled'&&get(cfg,'bucketing.enabled')!==true)return true;
  if(path==='runtime.persistCompileCache'&&get(cfg,'runtime.torchCompile')!==true)return true;
  if(path==='runtime.prefetchFactor'&&get(cfg,'runtime.numWorkers')===0)return true;
  if((path==='runtime.quantizeBackend'||path==='runtime.quantizeGranularity')&&get(cfg,'runtime.quantizeMode')==='none')return true;
  if(path.startsWith('sampling.')&&path!=='sampling.enabled'&&get(cfg,'sampling.enabled')!==true)return true;
  if(path==='sampling.useEma'&&get(cfg,'saving.ema.enabled')!==true&&get(cfg,'sampling.useEma')!==true)return true;
  if(path==='saving.ema.decay'&&get(cfg,'saving.ema.enabled')!==true)return true;
  if(path==='caching.cacheLatentsToDisk'&&get(cfg,'caching.cacheLatents')!==true)return true;
  if(path==='caching.cacheTextEmbeddingsToDisk'&&get(cfg,'caching.cacheTextEmbeddings')!==true)return true;
  if(path.startsWith('diffusion.huber')&&!['huber','smooth_l1'].includes(String(get(cfg,'diffusion.lossType'))))return true;
  if(path.startsWith('scheduler.warmup')&&get(cfg,'scheduler.type')==='constant')return true;
  if(path==='scheduler.numCycles'&&!String(get(cfg,'scheduler.type')).includes('cosine'))return true;
  if(path==='scheduler.power'&&get(cfg,'scheduler.type')!=='polynomial')return true;
  if(path==='scheduler.minLrRatio'&&['constant','constant_with_warmup','piecewise'].includes(String(get(cfg,'scheduler.type'))))return true;
  if(['network.linearDim','network.linearAlpha','network.networkDropout','network.rankDropout','network.moduleDropout'].includes(path)&&get(cfg,'network.type')==='full')return true;
  if(['network.convDim','network.convAlpha'].includes(path)&&(get(cfg,'network.type')!=='locon'||noConvTargets(form)))return true;
  if(path==='network.factor'&&get(cfg,'network.type')!=='lokr')return true;
  return false;
};
const asText=(v:unknown,kind:Kind)=>{
  if (kind==='json') return typeof v==='string'?v:JSON.stringify(v??{},null,2);
  if(Array.isArray(v))return v.join(kind==='sizes'||kind==='pair'?', ':'\n');
  return v===undefined||v===null?'':String(v);
};
function parse(text:string,type:Kind,optional=false) {
  if(optional&&!text.trim())return undefined;
  if(type==='pair')return /^\s*[^,]+,[^,]+$/u.test(text)&&text.split(',').every(x=>numberPattern.test(x.trim())&&Number.isFinite(Number(x)))?text.split(',').map(Number):text;
  if(type==='optional')return text||undefined;
  if(type==='json'){
    try{
      const result:unknown=JSON.parse(text);
      if (result&&!Array.isArray(result)&&typeof result==='object')return result;
    }catch{}
    return text;
  }
  if(type==='sizes')return text.split(/[,，\s]+/).filter(Boolean).map(t=>Number.isFinite(+t)?+t:t);
  if(type==='lines')return text.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
  if(type==='num'||type==='nullable'){
    if(!text.trim()&&type==='nullable')return null;
    return numberPattern.test(text.trim())&&Number.isFinite(Number(text))?Number(text):text;
  }
  return text;
}
function InputField({title,kind,v,change,disabled,options,issue}:{title:string;kind:Kind;v:unknown;change:(v:unknown)=>void;
  disabled:boolean;options:FieldOptions;issue?:string}) {
  const canonical=asText(v,kind);
  const [text,edit]=useState(canonical);
  const focused=useRef(false);
  const own = useRef(canonical);
  useEffect(()=>{if(!focused.current||canonical!==own.current) edit(canonical);},[canonical]);
  const props={
    disabled,'aria-label':title,value:text,
    onFocus:()=>{focused.current=true;},
    onBlur:()=>{focused.current=false;edit(canonical);},
    onChange:(e:React.ChangeEvent<HTMLInputElement|HTMLTextAreaElement>)=>{
      const raw=e.target.value, next=parse(raw,kind,options.optional);
      own.current=asText(next,kind);edit(raw);change(next);
    },
  };
  const invalid=kind==='json'&&typeof v==='string';
  if(['lines','json','multiline'].includes(String(kind)))return <>
    <Textarea {...props} rows={kind==='json'?3:4} className={kind==='json'?keyStyle:''}
      placeholder={kind==='lines'?'每行一项':undefined} aria-invalid={invalid} spellCheck={false}/>
    {invalid&&<div style={red} className="text-xs">请输入 JSON 对象</div>}</>;
  const numericInput=kind==='num'||kind==='nullable'||kind==='pair';
  const values=Array.isArray(v)?v:[v];
  const numberError=numericInput&&v!=null?values.some(n=>typeof n!=='number'||!Number.isFinite(n)||
    !!options.integer&&!Number.isSafeInteger(n)||options.min!==undefined&&n<options.min||options.max!==undefined&&n>options.max):false;
  const message=!disabled&&(issue||(numberError?(kind==='pair'?'请输入逗号分隔的两个有效数字':'数值的格式或范围无效'):''));
  const displayed=!message&&numericInput&&typeof v==='number'&&/e/i.test(text)?v.toLocaleString('en-US',{useGrouping:false,maximumSignificantDigits:21}):'';
  const hints=[displayed&&'= '+displayed,options.unit,
    options.min===Number.MIN_VALUE?'> 0':options.min!==undefined?'下限 '+options.min:'',
    options.max!==undefined?'上限 '+options.max:''].filter(Boolean);
  return <>
    <Input {...props} autoComplete="off" aria-invalid={!!message}
      placeholder={options.placeholder??(kind==='nullable'?'未指定':kind==='optional'?'沿用默认值':undefined)}/>
    {message&&<p className="text-xs" role="alert" style={red}>{message}</p>}
    {hints.length>0&&<p data-limit={displayed?'converted':message?'invalid':'range'} className="text-xs" style={quiet}>{hints.join(' · ')}</p>}
  </>;
}
export function FieldGrid({form,fields,base='',data,set}:{form:Form;fields:Field[];base?:string;data?:Data;set?:(k:string,v:unknown)=>void}) {
  const state=data??form.sheet.config;
  return <div className={grid} data-parameter-grid="">
    {fields.map(([key,title,kind='num',tip,opts={}])=>{
      const path=base?base+'.'+key:key;
      const current=get(state,path);
      const disabled=form.disabled||opts.disabled===true||disabledField(form,path);
      const defaults=state===form.sheet.config?get(form.defaults[form.mode],path):undefined;
      const issueFact=form.validation?.errors.find(issue=>issue.field===path)?.fact??inlineFact(form,path);
      const limits=fieldLimits[path]??{};
      const change=(v:unknown)=>(set??form.set)(path,v);
      if(kind==='bool')return <div data-toggle="" key={path} className="min-h-9 space-y-1 self-end">
        <div className="flex gap-2 items-center justify-between">
          <Label title={title} tip={tip}/><Switch checked={current===true} ariaLabel={title} aria-invalid={!!issueFact} disabled={disabled} onChange={change}/>
        </div>
        {!disabled&&issueFact&&<p style={red} className="text-xs" role="alert">{issueFact}</p>}
      </div>;
      const choices=Array.isArray(kind)?kind.map(v=>[v,v]):typeof kind==='object'?Object.entries(kind):undefined;
      const id=typeof current==='string'?current:'';
      const canReset=!disabled&&(defaults!==undefined&&current!==defaults&&(defaults===null||(!Array.isArray(defaults)&&typeof defaults!=='object'))||
        path.startsWith('optimizer.args.')&&current!==undefined);
      const resetValue=path.startsWith('optimizer.args.')&&defaults===undefined?undefined:defaults;
      return <Area key={path} title={title} tip={tip} wide={kind==='lines'||kind==='multiline'||kind==='json'}>
        {choices?<Select aria-label={title} value={id} disabled={disabled} aria-invalid={!!issueFact} onChange={e=>change(e.target.value)}>
          {!choices.some(([k])=>k===id)&&<option value={id}>{id||'请选择'}</option>}
          {choices.map(([k,label])=>{
            const blocked=path==='network.type'&&k==='locon'&&noConvTargets(form);
            return <option key={k} value={k} disabled={blocked}>{blocked?'LoCon · 当前主干无卷积层':label}</option>;
          })}
        </Select>:<InputField title={title} kind={kind} disabled={disabled} v={current} change={change} options={{...limits,...opts}} issue={issueFact}/>}
        {choices&&!disabled&&issueFact&&<p style={red} className="text-xs" role="alert">{issueFact}</p>}
        {canReset&&<button data-field-reset="" type="button" className="text-xs" style={quiet} aria-label={'重置 '+title} onClick={()=>change(resetValue)}>重置</button>}
      </Area>;
    })}
  </div>;
}

export function Pairs({form,path,title,start,keys}:{form:Form;path:string;title:string;start:Data|((items:Data[])=>Data);keys:[string,string,'text'|'num'][]}) {
  const items=rows(get(form.sheet.config,path));
  const issue=form.validation?.errors.find(e=>e.field===path||e.field.startsWith(path+'.'))?.fact;
  const badNum=items.some(row=>keys.some(([key,,kind])=>kind==='num'&&(typeof row[key]!=='number'||!Number.isFinite(row[key]))));
  return <div className="space-y-2">
    <div className="flex justify-between gap-2 items-center"><Label title={title}/>
      <Button size="sm" disabled={form.disabled} onClick={()=>form.set(path,[...items,typeof start==='function'?start(items):start])}><Plus size={14}/>添加一行</Button></div>
    {items.map((row,i)=><div key={i} className="flex gap-2 items-center">
      {keys.map(([key,label,kind])=>{
        const invalid=kind==='num'&&(typeof row[key]!=='number'||!Number.isFinite(row[key]));
        return <div key={key} className="flex-1 min-w-0">
          <Input aria-label={label+' '+(i+1)} disabled={form.disabled} placeholder={label} aria-invalid={invalid}
            value={kind==='num'?String(row[key]??''):value(row[key])}
            onChange={e=>form.set(path,items.map((item,n)=>i===n?{...item,[key]:parse(e.target.value,kind)}:item))}/>
        </div>;
      })}
      <Button size="sm" variant="ghost" disabled={form.disabled} aria-label={'移除'+title+' '+(i+1)}
        onClick={()=>form.set(path,items.filter((_,n)=>n!==i))}><X size={14}/></Button>
    </div>)}
    {(issue||badNum)&&<p role="alert" className="text-xs" style={red}>{issue??'数值的格式或范围无效'}</p>}
  </div>;
}
