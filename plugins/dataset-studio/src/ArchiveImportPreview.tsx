import React,{useState} from 'react';
import { Button,Input,SegmentedControl } from '@stelaxis/ui';
import type { ArchiveDocuments,ZipImportPreview } from './archiveImportTypes.js';

export type ArchiveChoice={mode:'single';name:string}|{mode:'separate';names:string[]};

function DocumentList({documents,label}:{documents:ArchiveDocuments;label:string}){
  if(!documents.count)return null;
  return <details className="text-xs [overflow-wrap:anywhere]">
    <summary>{label} · {documents.count} 个文件</summary>
    <ul className="mt-1 list-disc pl-5">
      {documents.examples.map(file=><li key={file}>{file}</li>)}
      {documents.count>documents.examples.length&&<li>另有 {documents.count-documents.examples.length} 个文件</li>}
    </ul>
  </details>;
}

export function ArchiveImportPreview({preview,busy,commit}:{preview:ZipImportPreview;busy:boolean;commit:(choice:ArchiveChoice)=>void}){
  const [mode,setMode]=useState<ArchiveChoice['mode']>(preview.groups.length>1?'separate':'single');
  const [name,setName]=useState(preview.name),[names,setNames]=useState(()=>preview.groups.map(group=>group.name));
  const valid=mode==='single'?!!name.trim():names.every(value=>!!value.trim())&&
    new Set(names.map(value=>value.trim().normalize('NFC').toLowerCase())).size===names.length;
  return <div className="space-y-3">
    <p className="text-sm font-medium break-all">{preview.filename} · {preview.groups.length} 组素材</p>
    {preview.groups.length>1&&<SegmentedControl value={mode} onChange={value=>{
      if(!busy)setMode(value==='separate'?'separate':'single');
    }} options={[{value:'separate',label:'分别建立相册'},{value:'single',label:'合并为一个相册'}]}/>}
    {mode==='single'&&<label className="block text-xs">目标相册名称
      <Input value={name} maxLength={80} disabled={busy} onChange={event=>setName(event.target.value)}/>
    </label>}
    <ul className="space-y-2 max-h-64 overflow-y-auto">
      {preview.groups.map((group,index)=><li key={group.title} className="rounded-lg border p-3 space-y-2"
        style={{borderColor:'var(--stelaxis-border)'}}>
        <p className="break-all text-sm font-medium">{group.title}</p>
        <p className="text-xs">{group.media} 项素材 · {group.captions} 份标注</p>
        {mode==='separate'&&<label className="block text-xs">相册名称
          <Input value={names[index]} disabled={busy} maxLength={80} onChange={event=>{
            const value=event.target.value;
            setNames(previous=>previous.map((current,at)=>at===index?value:current));
          }}/>
        </label>}
        <details className="text-xs [overflow-wrap:anywhere]">
          <summary>素材示例</summary>
          <ul className="mt-1 list-disc pl-5">{group.samples.map(file=><li key={file}>{file}</li>)}</ul>
        </details>
        <DocumentList documents={group.documents} label="独立说明"/>
      </li>)}
    </ul>
    <DocumentList documents={preview.shared} label={mode==='single'?'外层说明':'外层说明 · 存入第一个相册'}/>
    {(preview.shared.count>0||preview.groups.some(group=>group.documents.count>0))&&
      <p className="text-xs opacity-75">独立说明保存在各组的「_导入说明」文件夹。</p>}
    {!valid&&<p role="status" className="text-xs">请填写有效且不重复的相册名称。</p>}
    <div className="flex justify-end">
      <Button variant="primary" disabled={!valid||busy}
        onClick={()=>commit(mode==='single'?{mode,name}:{mode,names})}>
        {busy?'导入中…':mode==='single'?'导入 1 个相册':'导入 '+names.length+' 个相册'}
      </Button>
    </div>
  </div>;
}
