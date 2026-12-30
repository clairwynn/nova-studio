import React,{useEffect,useRef,useState} from 'react';
import {Badge,Button,Select} from '@stelaxis/ui';
import type {PluginClientHost} from '@stelaxis/plugin-sdk';
import type {ModelPackReview} from './packs/packIdentity.js';

type Preview={file:string;text:string;truncated:boolean};
const capabilityLabels={catalog:'仅目录',declarative:'声明式',adapter:'可执行适配器'};

export function PackReviewPanel({info,host,base,candidateId}:{info:ModelPackReview;host:PluginClientHost;base:string;candidateId?:string}){
  const [file,setFile]=useState(info.files.find(row=>row.path==='README.md')?.path??info.files[0]?.path??'');
  const [body,setBody]=useState<Preview>();
  const [error,setError]=useState('');
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  async function load(){
    pending.current?.abort();
    const next=new AbortController();pending.current=next;setError('');setBody(undefined);
    const query=new URLSearchParams({file,...(candidateId?{candidateId}:{})});
    try{
      const text=await host.fetchJson<Preview>(base+'/model-packs/'+encodeURIComponent(info.meta.id)+'/file?'+query,{signal:next.signal});
      if(!next.signal.aborted)setBody(text);
    }catch(e){if(!next.signal.aborted)setError(e instanceof Error?e.message:'无法打开文件');}
  }
  const {meta}=info;
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      <strong>{meta.name} · v{meta.version}</strong>
      <Badge>{meta.isBuiltin?'内置':info.approved?'已批准':'待确认'}</Badge>
      <Badge>{capabilityLabels[meta.execution??'catalog']}</Badge>
      {meta.inspectionFamily?<span>验证器 {meta.inspectionFamily}</span>:meta.execution==='adapter'?
        <span>自定义适配器 {meta.family}</span>:<span>仅目录浏览与模板导出</span>}
    </div>
    {meta.execution==='adapter'&&!meta.isBuiltin?<p>确认后，该版本的 Python 适配器可在明确启动训练时执行。</p>:null}
    <p className="break-all">{info.source.label}{info.source.revision?' · '+info.source.revision:''}</p>
    <p className="break-all font-mono text-xs">SHA-256 {info.sha256}</p>
    <p className="text-xs opacity-70">审查与运行时打包口径一致，均包含 README、许可证、配置和源代码，审查摘要同时绑定来源。</p>
    <details>
      <summary>组件、默认选项和权重变体</summary>
      <ul className="mt-2 max-h-44 space-y-1 overflow-auto text-xs">
        {meta.assets.map((asset,index)=><li key={index} className="break-all">{asset.label??asset.componentRole??asset.role}
          {' · '+(asset.expectedFilename??asset.filename??asset.repoOrUrl)}
          {' · '+(!asset.precision||asset.precision==='unknown'?'精度未知':asset.precision)}
          {asset.approxBytes?(' · '+(asset.approxBytes/1024**3).toFixed(2)+' GiB'):''}</li>)}
      </ul>
      {meta.variants?.length?<p className="mt-2 text-xs">权重变体 {meta.variants.map(v=>v.label??v.id).join('、')}</p>:null}
      <p className="mt-2 text-xs">分桶对齐 {meta.alignment??16} · 默认显存目标 {meta.vram.targetVramGb} GB
        {' · L4 步耗时 '+(meta.estimatedSecPerStepL4===null?'未标定':meta.estimatedSecPerStepL4+' 秒')}</p>
      <dl className="mt-2 max-h-44 space-y-1 overflow-auto text-xs">
        {Object.entries(meta.defaults).map(([key,value])=><div key={key} className="grid grid-cols-[7rem_1fr] gap-2">
          <dt>{key}</dt><dd className="break-all">{value&&typeof value==='object'&&!Array.isArray(value)?
            Object.entries(value).map(([field,initial])=>field+' '+String(initial)).join(' · '):String(value)}</dd>
        </div>)}
      </dl>
    </details>
    <details open={meta.isBuiltin||undefined}>
      <summary>README 与源文件</summary>
      <ul className="my-2 max-h-32 space-y-1 overflow-auto text-xs">
        {info.files.map(row=><li key={row.path} className="break-all">
          <span>{row.path} · {row.size} B</span><code className="ml-2 opacity-70">{row.sha256}</code>
        </li>)}
      </ul>
      <div className="flex gap-2">
        <Select aria-label="预览文件" value={file} onChange={e=>{pending.current?.abort();setFile(e.target.value);setBody(undefined);}}>
          {info.files.map(row=><option key={row.path} value={row.path}>{row.path}</option>)}
        </Select>
        <Button variant="secondary" disabled={!file} onClick={()=>void load()}>预览</Button>
      </div>
      {error?<p role="alert" className="mt-2 text-xs">{error}</p>:null}
      {body?<><pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{body.text}</pre>
        {body.truncated?<p className="text-xs opacity-70">已显示文件前 64 KiB。</p>:null}</>:null}
    </details>
  </div>;
}
