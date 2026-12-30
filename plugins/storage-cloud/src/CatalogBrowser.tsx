import React, {useEffect,useRef,useState} from 'react';
import {Badge,Button,Input,Select,Switch} from '@stelaxis/ui';
import type {PluginClientHost} from '@stelaxis/plugin-sdk';
import type {CatalogFile,CatalogFiles,CatalogKind,CatalogModel,CatalogSource,HeaderReport} from './catalogTypes.js';
import type {DraftForm} from './sourceDraft.js';
import {fmtBytes} from './CacheTab.js';

const labels={hf:'Hugging Face',modelscope:'ModelScope',civitai:'Civitai'};
const roles={lora:'lora_base',vae:'vae',text_encoder:'text_encoder',transformer:'transformer',
  tokenizer:'auxiliary',scheduler:'auxiliary'} as const;
const categories={lora:'lora',vae:'vae',text_encoder:'text_encoder',transformer:'base_model',
  tokenizer:'other',scheduler:'other'} as const;
const archLabels:Record<HeaderReport['architecture'],string>={weights:'完整底模权重',adapter:'LoRA 适配器',gguf:'GGUF 权重',sharded:'分片模型'};

export function CatalogBrowser({host,pluginId,onChoose}:{
  host:PluginClientHost;pluginId:string;onChoose:(value:Partial<DraftForm>)=>void;
}){
  const [source,setSource]=useState<CatalogSource>('hf');
  const [q,setQuery]=useState(''),[kind,setKind]=useState<CatalogKind|''>('');
  const [auth,setAuth]=useState(false),[busy,setBusy]=useState(false);
  const [models,setModels]=useState<CatalogModel[]|null>(null);
  const [model,setModel]=useState<CatalogModel>(),[files,setFiles]=useState<CatalogFiles>();
  const [scope,setScope]=useState(''),[filter,setFilter]=useState(''),[shown,setShown]=useState(30);
  const [selected,setSelected]=useState<CatalogFile>(),[header,setHeader]=useState<HeaderReport>();
  const [error,setError]=useState('');
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  const reset=()=>{
    request.current?.abort();
    setBusy(false);setError('');setModels(null);setModel(undefined);setFiles(undefined);
    setSelected(undefined);setHeader(undefined);
  };
  async function run<T>(route:string,parameters:Record<string,string>,apply:(result:T)=>void){
    request.current?.abort();
    const ctrl=new AbortController();
    request.current=ctrl;
    setBusy(true);setError('');
    const params=new URLSearchParams({source,auth:auth?'1':'0',...parameters});
    try{
      const data=await host.fetchJson<T>('/api/plugins/'+pluginId+'/catalog/'+route+'?'+params,{signal:ctrl.signal});
      if(!ctrl.signal.aborted)apply(data);
    }catch(e){
      if(!ctrl.signal.aborted)setError(e instanceof Error?e.message:String(e));
    }finally{if(!ctrl.signal.aborted)setBusy(false);}
  }
  function lookup(){
    if(!q.trim())return;
    setModel(undefined);setFiles(undefined);setSelected(undefined);setHeader(undefined);
    void run<{models:CatalogModel[]}>('search',{q:q.trim(),...(kind?{kind}:{})},data=>setModels(data.models));
  }
  function browse(next:CatalogModel,revision?:string){
    setModel(next);setFiles(undefined);setScope('');setFilter('');setShown(30);
    setSelected(undefined);setHeader(undefined);
    void run<CatalogFiles>('files',{repo:next.repo,...(revision?{revision}:{})},setFiles);
  }
  function inspect(){
    if(!files||!selected)return;
    void run<{header:HeaderReport}>('inspect',{repo:files.repo,revision:files.revision,filename:selected.path,...(selected.fileId?{fileId:selected.fileId}:{})},
      data=>setHeader(data.header));
  }
  function choose(file?:CatalogFile){
    if(!files||!model)return;
    if(file?.path.toLowerCase().endsWith('.safetensors.index.json'))file=undefined;
    const role=file?.role??(file?({lora:'lora',vae:'vae',te:'text_encoder',base:'transformer'} as const)[model.kind??'base']:'transformer');
    const allBytes=files.files.every(entry=>entry.bytes!==undefined)?files.files.reduce((sum,entry)=>sum+entry.bytes!,0):undefined;
    const bytes=file?file.bytes:allBytes;
    onChoose({name:model.name.slice(0,80),sourceType:source==='hf'?'huggingface':source,
      repoOrUrl:file?.sourceUrl??files.repo,revision:(source==='hf'?files.commit:undefined)??files.revision,
      filename:file?.path??'',role:file?roles[role]:'repo',category:categories[role],sha256:file?.sha256??'',
      approxBytes:bytes?String(bytes):'',fileCount:file?'':String(files.files.length),requiresAuth:file?.requiresAuth??files.requiresAuth,
      precision:header?.precision??file?.precision??'',architecture:header?.architecture??''});
  }
  const folder=scope.split('/').filter(Boolean).reduce<CatalogFiles['tree']|undefined>(
    (node,part)=>node?.folders.find(child=>child.name===part),files?.tree);
  const visible=(filter.trim()?files?.files.filter(file=>file.path.toLowerCase().includes(filter.trim().toLowerCase())):folder?.files)??[];
  const bytes=files?.files.every(entry=>entry.bytes!==undefined)?files.files.reduce((n,entry)=>n+entry.bytes!,0):undefined;
  return <details className="rounded-md border border-[var(--stelaxis-border)] p-3">
    <summary className="cursor-pointer text-sm font-medium">搜索云端模型并选择文件</summary>
    <div className="space-y-2 pt-2">
      <div className="flex flex-wrap gap-2">
        <Select aria-label="搜索源站" value={source} onChange={ev=>{reset();setSource(ev.target.value as CatalogSource);}}>
          {Object.entries(labels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
        </Select>
        <Select aria-label="搜索模型类型" value={kind} onChange={ev=>setKind(ev.target.value as CatalogKind|'')}>
          <option value="">全部类型</option><option value="base">底模</option><option value="lora">LoRA</option>
          <option value="vae">VAE</option><option value="te">文本编码器</option>
        </Select>
        <Input aria-label="模型关键词" placeholder="模型名或仓库名" value={q} onChange={ev=>setQuery(ev.target.value)}
          onKeyDown={ev=>{if(ev.key==='Enter'){ev.preventDefault();lookup();}}}/>
        <Button type="button" disabled={busy||!q.trim()} onClick={lookup}>搜索</Button>
      </div>
      <Switch label="使用已保存的官方源凭据" checked={auth} onChange={next=>{reset();setAuth(next);}}/>
      {busy?<p role="status" className="text-xs">正在读取源站目录…</p>:null}
      {error?<p role="alert" className="text-xs text-[var(--stelaxis-red)]">{error}</p>:null}
      {models?<div className="max-h-32 overflow-auto space-y-1">
        {models.length?models.map(item=><Button type="button" key={item.repo} variant="ghost" size="sm"
          disabled={busy} aria-pressed={model?.repo===item.repo} onClick={()=>browse(item,item.revision)}>
          {item.name}{item.name!==item.repo?' · '+item.repo:''}{item.requiresAuth?' · 需授权':''}
        </Button>):<p className="text-xs">没有匹配的模型。</p>}
      </div>:null}
      {files&&model?<div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Select aria-label="文件版本" value={files.revision} disabled={busy} onChange={ev=>browse(model,ev.target.value)}>
            {files.branches.map(branch=><option key={branch.name} value={branch.name}>{branch.name}</option>)}
          </Select>
          <Input aria-label="筛选文件路径" placeholder="筛选文件路径" value={filter} onChange={ev=>{setShown(30);setFilter(ev.target.value);}}/>
          {source!=='civitai'&&files.files.length>0?<><Button type="button" variant="secondary" onClick={()=>choose()}>选用整仓</Button><span className="text-xs text-[var(--stelaxis-text-muted)]">{files.files.length} 件 · {bytes===undefined?'体积未知':fmtBytes(bytes)}</span></>:null}
        </div>
        {!filter.trim()?<div className="flex flex-wrap gap-1" aria-label="仓库目录">
          {scope?<Button type="button" variant="ghost" size="sm" onClick={()=>{setShown(30);setScope(scope.split('/').slice(0,-1).join('/'));}}>上一级 · {scope}</Button>:null}
          {folder?.folders.map(item=><Button type="button" variant="ghost" size="sm" key={item.path}
            onClick={()=>{setShown(30);setScope(item.path);}}>{item.name}/</Button>)}
        </div>:null}
        <ul className="max-h-48 overflow-auto space-y-1">
          {visible.slice(0,shown).map(file=><li key={file.sourceUrl??file.path} className="flex flex-wrap items-center gap-1.5">
            <Button type="button" variant="ghost" size="sm" aria-pressed={selected===file} onClick={()=>{
              request.current?.abort();setBusy(false);setError('');setSelected(file);setHeader(undefined);
            }} title={file.path}>{file.path}</Button>
            {(file.bytes!==undefined||file.precision||file.requiresAuth)?<span className="text-xs text-[var(--stelaxis-text-muted)]">
              {[file.bytes!==undefined?fmtBytes(file.bytes):'',file.precision?file.precision+(file.precisionSource==='filename'?'（文件名）':''):'',file.requiresAuth?'需授权':''].filter(Boolean).join(' · ')}
            </span>:null}
          </li>)}
        </ul>
        {visible.length>shown?<Button type="button" size="sm" variant="ghost" onClick={()=>setShown(n=>n+30)}>加载更多文件</Button>:null}
        {selected?<div className="flex flex-wrap items-center gap-2">
          {selected.role?<Badge tone="neutral">{selected.role}</Badge>:null}
          {/\.(?:safetensors(?:\.index\.json)?|gguf)$/i.test(selected.path)?
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={inspect}>校验文件头 / 分片</Button>:null}
          <Button type="button" size="sm" disabled={busy||selected.path.toLowerCase().endsWith('.safetensors.index.json')&&(source==='civitai'||header?.architecture!=='sharded')} onClick={()=>choose(selected)}>{selected.path.toLowerCase().endsWith('.safetensors.index.json')?'填入整仓以保留分片':'填入模型源'}</Button>
        </div>:null}
        {header?<div className="space-y-1 text-xs">
          <div>{archLabels[header.architecture]}{header.tensors!==undefined?' · '+header.tensors+' 个张量':''}
            {header.layers?' · 约 '+header.layers+' 层':''}{header.shards?' · '+header.shards.length+' 个已找到分片':''}</div>
          {header.precisionBreakdown?.map(item=><Badge key={item.dtype} tone="neutral">
            {item.dtype} · {item.tensors} 张量 · {fmtBytes(item.bytes)}
            {' · '+Math.round(100*item.bytes/Math.max(1,header.precisionBreakdown!.reduce((sum,row)=>sum+row.bytes,0)))+'%'}
          </Badge>)}
        </div>:null}
      </div>:null}
    </div>
  </details>;
}
