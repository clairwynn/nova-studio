import React, { useLayoutEffect, useRef, useState } from 'react';
import { Badge,Button,Card,Input,Select,useDraftGuard } from '@stelaxis/ui';
import { errorText,type AlbumPort,type Details,type MediaRow } from './albumTypes.js';
import {
  batchPayload,checkedBatch,checkingBatch,emptyBatch,reviseBatch,type BatchDraft,type BatchPreview,
} from './batchDraft.js';

type Mode='undo'|'preview'|'apply';
type Props={batch:ReturnType<typeof useBatchDraft>;details:Details;onClear:()=>void};
const ops={prepend_trigger:'前置触发词',append_trigger:'末尾加词',remove:'删除指定词',
  replace:'替换标签',replace_text:'全局查找替换',create_missing:'补全缺失标注'};

// Owned by the keyed album, not the active tab. These arrays change only on
// edits, selection changes or a reload. Switching views keeps the preview.
export function useBatchDraft(port:AlbumPort,selected:string[],rows:MediaRow[],refreshing:boolean,back:()=>void){
  const [draft,setDraft]=useState(()=>emptyBatch());
  const [operation,setOperation]=useState<Mode>();
  const active=useRef(false);
  const busy=!!operation,writing=operation==='apply'||operation==='undo';
  const locked=Boolean(port.references.length);
  const guard=useDraftGuard(true,[draft.word,draft.replace],back,writing);
  useLayoutEffect(()=>{setDraft(current=>reviseBatch(current));},[selected,rows,refreshing]);
  const edit=(patch:Partial<Pick<BatchDraft,'word'|'action'|'replace'>>)=>{
    setDraft(current=>reviseBatch(current,patch));
  };
  const apply=async(mode:Mode)=>{
    if(active.current||refreshing||locked&&mode!=='preview')return;
    const payload=mode==='undo'?{}:batchPayload(draft,selected,mode==='preview');
    if(!payload)return;
    active.current=true;
    setOperation(mode);
    const pending=mode==='preview'?checkingBatch(draft):undefined;
    try{
      if(pending){
        setDraft(pending);
        const result=await port.save<BatchPreview>('/batch-caption',payload);
        setDraft(current=>checkedBatch(current,pending,result));
        return;
      }
      if(mode==='undo'){
        await port.save('/batch-caption/undo',payload);
        setDraft(current=>({...reviseBatch(current),error:undefined}));
      }else{
        await port.save('/batch-caption',payload);
        setDraft(emptyBatch(draft.action));
      }
      await port.refresh();
      port.host.toast('success',mode==='undo'?'已撤销上次批量操作':'已更新标注');
    }catch(e){
      const error=errorText(e);
      setDraft(current=>pending&&pending!==current?current:{...reviseBatch(current),error});
    }finally{active.current=false;setOperation(undefined);}
  };
  return {draft,edit,apply,selected,busy,writing,locked,guard,refreshing};
}

export function BatchPane({batch,details,onClear}:Props){
  const {draft,edit,apply,selected,busy,locked,refreshing}=batch;
  const {action,word,replace,check,error}=draft;
  const preview=typeof check==='object'?check:undefined;
  const change=(key:string)=>edit({word:key});
  const search=action==='replace'||action==='replace_text';
  return <div className="space-y-4">
    <Card className="p-4 space-y-4">
      <div className="flex items-center gap-3">
        <h2 className="font-medium text-sm">{selected.length?'选中 '+selected.length+' 项':'全部 '+details.summary.total+' 项'}</h2>
        {!!selected.length&&<Button size="sm" variant="ghost" disabled={busy} onClick={onClear}>清空选择</Button>}
        <Button className="ml-auto" size="sm" disabled={busy||refreshing||locked||!details.undoAvailable} onClick={()=>void apply('undo')}>撤销上次批量修改</Button>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <Select className="max-w-44" aria-label="批量操作" value={action} disabled={busy}
          onChange={e=>edit({action:e.target.value})}>
          {Object.entries(ops).map(([id,title])=><option value={id} key={id}>{title}</option>)}
        </Select>
        <Input className="flex-1 min-w-32" aria-label="要处理的词" disabled={busy} value={word} onChange={e=>change(e.target.value)}
          placeholder={search?'查找内容':'要处理的词'}/>
        {search&&<Input className="flex-1 min-w-32" aria-label="替换内容" value={replace} disabled={busy}
          onChange={e=>edit({replace:e.target.value})} placeholder="替换为，留空即删除"/>}
        <Button disabled={busy||refreshing||!word.trim()} onClick={()=>void apply('preview')}>
          {check==='pending'?'正在预览…':'预览修改'}</Button>
      </div>
      {error?<p role="alert" className="text-sm break-words">{error}</p>:
        check==='expired'&&!!word.trim()&&<p role="status" className="text-sm">内容或选择已变化，请重新预览。</p>}
      {preview&&<div className="space-y-2 text-xs">
        <p>将修改 {preview.affectedCount} 条标注</p>
        {preview.previews.map(p=><article key={p.filename} className="rounded-lg p-2 space-y-1 break-words"
          style={{background:'var(--stelaxis-bg)'}}>
          <strong>{p.filename}</strong>
          <div className="line-through opacity-70">{p.before||'无原文'}</div>
          <div>{p.after||'清空内容'}</div></article>)}
        <Button disabled={!preview.affectedCount||busy||refreshing||locked} variant="primary" onClick={()=>void apply('apply')}>确认修改</Button>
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
