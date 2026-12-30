import React,{useEffect,useRef,useState} from 'react';
import { Button, Input, Modal, Select, Switch } from '@stelaxis/ui';
import { quiet, red } from './Controls.js';
import { failure, obj, plug, rows, storageId, value, type Host } from './state.js';
import { fileSize, type CatalogFileChoice, type Component, type Hub } from './modelSources.js';

const api=plug(storageId)+'/catalog';
const scalar=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)?String(v):value(v);
function searchKind(role:string){
  if(role==='vae')return 'vae';
  if(role.startsWith('text_encoder'))return 'te';
  return ['repo','transformer','unet'].includes(role)?'base':undefined;
}
export function CloudCatalogPicker({host,component,choose,close}:{host:Host;component:Component;
  choose:(c:CatalogFileChoice)=>void;close:()=>void}){
  const [source,setSource]=useState<Hub>('hf');
  const [query,type]=useState('');
  const [auth,setAuth]=useState(false);
  const [results,setResults]=useState<{repo:string;label:string}[]>([]);
  const [repo,setRepo]=useState('');
  const [revision,setRevision]=useState('');
  const [branches,setBranches]=useState<string[]>([]);
  const [files,setFiles]=useState<{path:string;fileId?:string;size?:number;precision?:string}[]>([]);
  const [file,setFile]=useState('');
  const [detail,setDetail]=useState('');
  const [checked,setChecked]=useState('');
  const [error,report]=useState('');
  const [busy,wait]=useState(false);
  const [searched,setSearched]=useState(false);
  const live=useRef<AbortController|undefined>(undefined);
  useEffect(()=>()=>live.current?.abort(),[]);
  const read=async<T,>(endpoint:string,values:Record<string,string|undefined>,signal:AbortSignal)=>{
    const params=new URLSearchParams({source,...(auth?{auth:'1'}:{})});
    for(const [k,v] of Object.entries(values))if(v)params.set(k,v);
    return host.fetchJson<T>(api+'/'+endpoint+'?'+params,{signal});
  };
  const resetFiles=()=>{setFile('');setChecked('');setDetail('');setFiles([]);};
  const run=async(work:(signal:AbortSignal)=>Promise<void>)=>{
    live.current?.abort();
    const controller=new AbortController();live.current=controller;wait(true);report('');
    try{await work(controller.signal);}
    catch(e){if(!controller.signal.aborted)report(failure(e));}
    finally{if(!controller.signal.aborted)wait(false);}
  };
  const search=()=>void run(async signal=>{
    setRepo('');setRevision('');setBranches([]);resetFiles();setResults([]);setSearched(false);
    const response=await read<{models:unknown}>('search',{q:query.trim(),kind:searchKind(component.role),limit:'20'},signal);
    signal.throwIfAborted();
    setResults(rows(response.models).flatMap(item=>{
      const repo=value(item.repo)||value(item.repoId)||scalar(item.id)||value(item.modelId);
      return repo?[{repo,label:value(item.name)||value(item.title)||repo}]:[];
    }));setSearched(true);
  });
  const open=(target:string,ref?:string)=>void run(async signal=>{
    setRepo(target);resetFiles();
    const response=await read<{files:unknown;branches:unknown;revision?:string;repoCommit?:string}>('files',{repo:target,revision:ref},signal);
    signal.throwIfAborted();
    const branchNames=Array.isArray(response.branches)?response.branches.map((branch:unknown)=>value(branch)||value(obj(branch).name)).filter(Boolean):[];
    const resolved=ref||response.revision||branchNames[0]||'main';
    const choice=source==='hf'&&/^[a-f0-9]{40}$/iu.test(response.repoCommit??'')?response.repoCommit!:resolved;
    setBranches([...new Set([choice,...branchNames])]);setRevision(choice);
    setFiles(rows(response.files).flatMap(item=>{
      const path=value(item.path)||value(item.filename)||value(item.name);
      const id=scalar(item.fileId??item.id);
      const size=typeof item.bytes==='number'?item.bytes:typeof item.size==='number'?item.size:undefined;
      return path&&(!/[\p{Cc}\\?]/u.test(path))&&path.split('/').every(p=>p&&!p.startsWith('.'))?
        [{path,fileId:id||undefined,size,precision:value(item.precision)||undefined}]:[];
    }));
  });
  const select=(key:string)=>{
    setFile(key);setChecked('');setDetail('');report('');
    const row=files.find(item=>(item.fileId??'')+'|'+item.path===key);
    if(!row)return;
    if(!/\.safetensors(?:\.index\.json)?$/iu.test(row.path)){
      setChecked(key);setDetail(fileSize(row.size));return;
    }
    void run(async signal=>{
      const info=await read<{header?:unknown;tensors?:number;layers?:number}>('inspect',
        {repo,revision,filename:row.path,fileId:row.fileId},signal);
      signal.throwIfAborted();
      const header=obj(info.header);
      const precisions=Object.keys(obj(header.precisionBreakdown));
      const n=typeof header.tensors==='number'?header.tensors:info.tensors;
      setDetail([fileSize(row.size),precisions.join(' / ')||row.precision,n===undefined?'':n+' 个张量'].filter(Boolean).join(' · '));
      setChecked(key);
    });
  };
  const row=files.find(item=>(item.fileId??'')+'|'+item.path===file);
  return <Modal open title={'浏览'+component.label+'文件'} onClose={close} maxWidthClass="max-w-2xl">
    <div className="space-y-4">
      <div className="flex gap-2 flex-wrap items-center">
        <div className="w-36"><Select aria-label="模型站点" value={source} disabled={busy} onChange={e=>{
          const next=e.target.value;
          if(next==='hf'||next==='modelscope'||next==='civitai')setSource(next);
          setResults([]);setRepo('');setSearched(false);resetFiles();
        }}><option value="hf">Hugging Face</option><option value="modelscope">ModelScope</option><option value="civitai">Civitai</option></Select></div>
        <Switch label="访问受限内容" checked={auth} disabled={busy} onChange={enabled=>{
          setAuth(enabled);setResults([]);setRepo('');setSearched(false);resetFiles();
        }}/>
      </div>
      {auth&&<p className="text-xs" style={quiet}>受限仓库仅使用官方源，不通过镜像发送凭据。</p>}
      <form className="flex gap-2" onSubmit={e=>{e.preventDefault();if(query.trim()&&!busy)search();}}>
        <Input aria-label="搜索云端仓库" placeholder={component.filename??'仓库名或关键词'} maxLength={128} value={query}
          onChange={e=>type(e.target.value)}/><Button type="submit" disabled={busy||!query.trim()}>搜索</Button>
      </form>
      {searched&&!results.length&&<p className="text-xs" style={quiet}>没有匹配的仓库。</p>}
      {!!results.length&&<Select aria-label="搜索结果" value={repo} disabled={busy} onChange={e=>{if(e.target.value)open(e.target.value);}}>
        <option value="">选择仓库</option>{results.map(item=><option key={item.repo} value={item.repo}>{item.label} · {item.repo}</option>)}
      </Select>}
      {repo&&branches.length>0&&<Select aria-label="仓库版本" value={revision} disabled={busy} onChange={e=>open(repo,e.target.value)}>
        {branches.map(branch=><option key={branch}>{branch}</option>)}
      </Select>}
      {!!files.length&&<Select aria-label="仓库文件" value={file} disabled={busy} onChange={e=>select(e.target.value)}>
        <option value="">选择文件</option>{files.map(item=>{
          const key=(item.fileId??'')+'|'+item.path;
          return <option key={key} value={key}>{item.path}{item.size?' · '+fileSize(item.size):''}</option>;
        })}
      </Select>}
      {detail&&<p style={quiet} className="text-xs">{detail}</p>}
      {busy&&<p role="status" style={quiet}>正在读取源站…</p>}
      {error&&<p role="alert" style={red} className="break-words">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={close}>取消</Button><Button variant="primary" disabled={!row||!revision||!file||checked!==file||busy}
          onClick={()=>row&&choose({kind:'catalog_file',source,repo,filename:row.path,fileId:row.fileId,revision,requiresAuth:auth})}>选择文件</Button>
      </div>
    </div>
  </Modal>;
}
