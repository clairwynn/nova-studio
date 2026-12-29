import React, { useState } from 'react';
import { Badge,Button,Card,Input,Select } from '@stelaxis/ui';
import { errorText,type AlbumPort,type Details } from './albumTypes.js';

type Preview={previewId:string;affectedCount:number;previews:{filename:string;before:string;after:string}[]};
type Props={port:AlbumPort;details:Details;selected:string[];onClear:()=>void};
const ops={prepend_trigger:'前置触发词',append_trigger:'末尾加词',remove:'删除指定词',
  replace:'替换标签',replace_text:'全局查找替换',create_missing:'补全缺失标注'};

export function BatchPane({port,details,selected,onClear}:Props){
  const [action,setAction]=useState('prepend_trigger'),[word,setWord]=useState(''),[replace,setReplace]=useState('');
  const [preview,setPreview]=useState<Preview|null>(null),[busy,setBusy]=useState(false);
  const change=(key:string)=>{setWord(key);setPreview(null);};
  const search=action==='replace'||action==='replace_text';
  const payload={
    files:selected.length?selected:undefined,action:action==='remove'?'replace':action,
    ...(search||action==='remove'?{find:word,replaceWith:action==='remove'?'':replace}:{triggerWord:word}),
  };
  const locked=Boolean(port.references.length);
  const apply=async(mode:'undo'|'preview'|'apply')=>{
    if(busy||locked&&mode!=='preview')return;
    setBusy(true);
    try{
      if(mode==='undo')await port.save('/batch-caption/undo',{});
      else{
        const result=await port.save<Preview>('/batch-caption',{...payload,dryRun:mode==='preview',
          preview:mode==='apply'?preview?.previewId:undefined});
        if(mode==='preview'){setPreview(result);return;}
      }
      setPreview(null);
      await port.refresh();
      port.host.toast('success',mode==='undo'?'已撤销上次批量操作':'已更新标注');
    }catch(e){setPreview(null);port.host.toast('error','批量处理失败',errorText(e));}
    finally{setBusy(false);}
  };
  return <div className="space-y-4">
    <Card className="p-4 space-y-4">
      <div className="flex items-center gap-3">
        <h2 className="font-medium text-sm">{selected.length?'选中 '+selected.length+' 项':'全部 '+details.summary.total+' 项'}</h2>
        {!!selected.length&&<Button size="sm" variant="ghost" disabled={busy} onClick={()=>{setPreview(null);onClear();}}>清空选择</Button>}
        <Button className="ml-auto" size="sm" disabled={busy||locked||!details.undoAvailable} onClick={()=>void apply('undo')}>撤销上次批量修改</Button>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <Select className="max-w-44" aria-label="批量操作" value={action} disabled={busy}
          onChange={e=>{setAction(e.target.value);setPreview(null);}}>
          {Object.entries(ops).map(([id,title])=><option value={id} key={id}>{title}</option>)}
        </Select>
        <Input className="flex-1 min-w-32" aria-label="要处理的词" disabled={busy} value={word} onChange={e=>change(e.target.value)}
          placeholder={search?'查找内容':'要处理的词'}/>
        {search&&<Input className="flex-1 min-w-32" aria-label="替换内容" value={replace} disabled={busy}
          onChange={e=>{setReplace(e.target.value);setPreview(null);}} placeholder="替换为，留空即删除"/>}
        <Button disabled={busy||!word.trim()} onClick={()=>void apply('preview')}>预览修改</Button>
      </div>
      {preview&&<div className="space-y-2 text-xs">
        <p>将修改 {preview.affectedCount} 条标注</p>
        {preview.previews.map(p=><article key={p.filename} className="rounded-lg p-2 space-y-1 break-words"
          style={{background:'var(--stelaxis-bg)'}}>
          <strong>{p.filename}</strong>
          <div className="line-through opacity-70">{p.before||'无原文'}</div>
          <div>{p.after||'清空内容'}</div></article>)}
        <Button disabled={!preview.affectedCount||busy||locked} variant="primary" onClick={()=>void apply('apply')}>确认修改</Button>
      </div>}
    </Card>
    <Card className="p-4 space-y-3">
      <h2 className="text-sm font-medium">词频 <span className="text-xs font-normal opacity-70">按出现的素材数排序，点词填入操作栏</span></h2>
      <div className="flex gap-2 flex-wrap">{details.summary.frequencies.map(([tag,n],idx)=>
        <button key={tag} onClick={()=>change(tag)} disabled={busy} title={tag} className="max-w-full">
          <Badge tone={idx===0?'accent':idx<8?'success':'neutral'}><span className="truncate">{tag}</span>{n}</Badge>
        </button>)}
        {!details.summary.frequencies.length&&<span className="text-xs">暂无标注</span>}</div>
    </Card>
  </div>;
}
