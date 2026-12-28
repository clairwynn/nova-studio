import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Card, InfoTooltip, Input, Select, Switch, Textarea } from '@stelaxis/ui';
import { Plus, X } from 'lucide-react';
import { get, rows, value, type Data, type Form } from './state.js';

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
type Kind='text'|'num'|'nullable'|'bool'|'multiline'|'lines'|'sizes'|'json'|'optional'|string[]|Record<string,string>;
export type Field=[string,string,Kind?,string?];
const asText=(v:unknown,kind:Kind)=>{
  if (kind==='json') return typeof v==='string'?v:JSON.stringify(v??{},null,2);
  if(Array.isArray(v))return v.join(kind==='sizes'?', ':'\n');
  return v===undefined||v===null?'':String(v);
};
function parse(text:string,type:Kind) {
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
    return text.trim()&&Number.isFinite(Number(text))?Number(text):text;
  }
  return text;
}
function InputField({title,kind,v,change,disabled}:{title:string;kind:Kind;v:unknown;change:(v:unknown)=>void;disabled:boolean}) {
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
      const raw=e.target.value, next=parse(raw,kind);
      own.current=asText(next,kind);edit(raw);change(next);
    },
  };
  const invalid=kind==='json'&&typeof v==='string';
  if(['lines','json','multiline'].includes(String(kind)))return <>
    <Textarea {...props} rows={kind==='json'?3:4} className={kind==='json'?keyStyle:''}
      placeholder={kind==='lines'?'每行一项':undefined} aria-invalid={invalid} spellCheck={false}/>
    {invalid&&<div style={red} className="text-xs">请输入 JSON 对象</div>}</>;
  return <Input {...props} inputMode={kind==='num'||kind==='nullable'?'decimal':undefined} autoComplete="off"
    placeholder={kind==='nullable'?'未指定':kind==='optional'?'沿用默认值':undefined}/>;
}
export function FieldGrid({form,fields,base='',data,set}:{form:Form;fields:Field[];base?:string;data?:Data;set?:(k:string,v:unknown)=>void}) {
  const state=data??form.sheet.config;
  return <div className={grid}>
    {fields.map(([key,title,kind='num',tip])=>{
      const path=base?base+'.'+key:key;
      const current=get(state,path);
      const change=(v:unknown)=>(set??form.set)(path,v);
      if(kind==='bool')return <div key={path} className="min-h-9 flex gap-2 items-center justify-between self-end">
        <Label title={title} tip={tip}/><Switch checked={current===true} ariaLabel={title} disabled={form.disabled} onChange={change}/>
      </div>;
      const choices=Array.isArray(kind)?kind.map(v=>[v,v]):typeof kind==='object'?Object.entries(kind):undefined;
      const id=typeof current==='string'?current:'';
      return <Area key={path} title={title} tip={tip} wide={kind==='lines'||kind==='multiline'||kind==='json'}>
        {choices?<Select aria-label={title} value={id} disabled={form.disabled} onChange={e=>change(e.target.value)}>
          {!choices.some(([k])=>k===id)&&<option value={id}>{id||'请选择'}</option>}
          {choices.map(([k,label])=><option key={k} value={k}>{label}</option>)}
        </Select>:<InputField title={title} kind={kind} disabled={form.disabled} v={current} change={change}/>}
      </Area>;
    })}
  </div>;
}

export function Pairs({form,path,title,start,keys}:{form:Form;path:string;title:string;start:Data;keys:[string,string,'text'|'num'][]}) {
  const items=rows(get(form.sheet.config,path));
  return <div className="space-y-2">
    <div className="flex justify-between gap-2 items-center"><Label title={title}/>
      <Button size="sm" disabled={form.disabled} onClick={()=>form.set(path,[...items,start])}><Plus size={14}/>添加一行</Button></div>
    {items.map((row,i)=><div key={i} className="flex gap-2 items-center">
      {keys.map(([key,label,kind])=><div key={key} className="flex-1 min-w-0">
        <Input aria-label={label+' '+(i+1)} disabled={form.disabled} placeholder={label}
          value={kind==='num'?String(row[key]??''):value(row[key])}
          onChange={e=>form.set(path,items.map((item,n)=>i===n?{...item,[key]:parse(e.target.value,kind)}:item))}/>
      </div>)}
      <Button size="sm" variant="ghost" disabled={form.disabled} aria-label={'移除'+title+' '+(i+1)}
        onClick={()=>form.set(path,items.filter((_,n)=>n!==i))}><X size={14}/></Button>
    </div>)}
  </div>;
}
