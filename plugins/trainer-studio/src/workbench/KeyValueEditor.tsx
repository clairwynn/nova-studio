import React,{useState} from 'react';
import { Button, Input } from '@stelaxis/ui';
import { Plus, X } from 'lucide-react';
import { Label, quiet, red } from './Controls.js';
import { numberPattern } from './parameterImport.js';
import { get, obj, type Form } from './state.js';

type Kind='number'|'text'|'json';
const validKey=(v:string)=>!!v&&v.length<=255&&!/[\p{Cc}]/u.test(v)&&!['__proto__','constructor','prototype'].includes(v);
function decode(input:string,kind:Kind){
  if(kind==='text')return input;
  if(kind==='number'){
    if(!numberPattern.test(input.trim())||!Number.isFinite(Number(input)))throw new Error('请输入有效数字');
    return Number(input);
  }
  try{return JSON.parse(input) as unknown;}
  catch{throw new Error('请输入 JSON 值');}
}
const encode=(input:unknown,kind:Kind)=>kind==='json'?JSON.stringify(input)??'':String(input??'');
export function KeyValueEditor({form,path,title,kind='json'}:{form:Form;path:string;title:string;kind?:Kind}){
  const map=obj(get(form.sheet.config,path));
  const [name,setName]=useState(''),[content,setContent]=useState('');
  const [problem,report]=useState('');
  const add=()=>{
    const key=name.trim();
    if(!validKey(key)||Object.hasOwn(map,key)){report('键名无效或重复');return;}
    try{
      form.set(path,{...map,[key]:decode(content,kind)});setName('');setContent('');report('');
    }catch(e){report(e instanceof Error?e.message:'无法添加字段');}
  };
  return <section className="space-y-2">
    <Label title={title}/>
    {Object.entries(map).map(([key,v])=><Entry key={key} title={title} name={key} current={v} kind={kind}
      disabled={form.disabled}
      save={next=>form.set(path,{...map,[key]:next})}
      remove={()=>form.set(path,Object.fromEntries(Object.entries(map).filter(([name])=>name!==key)))}/>)}
    {!form.disabled&&<div className="flex gap-2 items-center">
      <Input aria-label={title+'新键'} placeholder="新增键名" value={name} onChange={e=>setName(e.target.value)}/>
      <Input aria-label={title+'新值'} placeholder={kind==='json'?'JSON 值':'值'} value={content} onChange={e=>setContent(e.target.value)}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&name.trim())add();}}/>
      <Button size="sm" aria-label={'添加'+title} disabled={!name.trim()} onClick={add}><Plus size={15}/></Button>
    </div>}
    {problem&&<p role="alert" className="text-xs" style={red}>{problem}</p>}
  </section>;
}
function Entry({title,name,current,kind,disabled,save,remove}:{title:string;name:string;current:unknown;kind:Kind;
  disabled:boolean;save:(next:unknown)=>void;remove:()=>void}){
  const canonical=encode(current,kind);
  const [draft,edit]=useState<{base:string;value:string}>();
  const [problem,report]=useState('');
  const value=draft?.base===canonical?draft.value:canonical;
  const commit=()=>{
    if(disabled||value===canonical)return;
    try{save(decode(value,kind));edit(undefined);report('');}
    catch(e){report(e instanceof Error?e.message:'无法应用字段');}
  };
  return <div className="space-y-1">
    <div className="grid grid-cols-[minmax(70px,1fr)_2fr_auto] gap-2 items-center">
      <code title={name} className="truncate text-xs" style={quiet}>{name}</code>
      <Input aria-label={title+' · '+name} value={value} disabled={disabled} aria-invalid={!!problem}
        onChange={e=>{edit({base:canonical,value:e.target.value});report('');}} onBlur={commit}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)e.currentTarget.blur();}}/>
      <Button size="sm" variant="ghost" aria-label={'移除 '+name} disabled={disabled} onClick={remove}><X size={14}/></Button>
    </div>
    {problem&&<p role="alert" className="text-xs" style={red}>{problem}</p>}
  </div>;
}
