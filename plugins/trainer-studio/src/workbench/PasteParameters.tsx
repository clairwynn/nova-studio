import React, { useMemo, useState } from 'react';
import { Button, Modal, Textarea } from '@stelaxis/ui';
import { quiet, red } from './Controls.js';
import { applyImport, previewImport } from './parameterImport.js';
import { get, type Form, type Sheet } from './state.js';

export function PasteParameters({form,optimizerIds,applied,close}:{
  form:Form;optimizerIds:ReadonlySet<string>;applied?:(previous:Sheet,current:Sheet)=>void;close:()=>void;
}){
  const [source,edit]=useState('');
  const [review,show]=useState(false);
  const parsed=useMemo(()=>review?previewImport(source,optimizerIds):undefined,[review,source,optimizerIds]);
  const tooLong=source.length>64*1024;
  const blocked=form.disabled||form.mode!=='engine';
  const apply=()=>{
    if(!parsed||blocked)return;
    const previous=form.sheet;
    const current=applyImport(previous,parsed);
    if(current===previous)return;
    form.change(()=>current);
    applied?.(previous,current);
    close();
  };
  return <Modal open title="粘贴训练参数" onClose={close}>
    <div className="space-y-3">
      {blocked&&<p role="alert" className="text-xs" style={red}>
        {form.mode!=='engine'?'仅训练引擎模式支持参数粘贴导入。':'源码已锁定，解除锁定后可应用粘贴导入。'}
      </p>}
      {!review&&<Textarea autoFocus aria-label="训练参数文本" rows={10} spellCheck={false} value={source} disabled={blocked}
        placeholder={'步数4000\n500步一轮\n训练分辨率1024\n学习率: 1E-4'} onChange={e=>edit(e.target.value)}/>}
      {tooLong&&<p role="alert" style={red}>文本超过 64 Ki 字符</p>}
      {parsed&&<div role="status" className="text-xs" style={parsed.issues.length?red:quiet}>
        {parsed.changes.length} 项参数 · {parsed.pending.length} 个文件待选择 · {parsed.issues.length} 条需核对
      </div>}
      {parsed&&<div className="space-y-3 max-h-[48vh] overflow-auto text-sm">
        {parsed.issues.length>0&&<section><strong>需要核对的行（{parsed.issues.length}）</strong><ul className="mt-2 space-y-1 break-all" style={red}>
          {parsed.issues.map((item,i)=><li key={i}>第 {item.line} 行 · {item.text} · {item.fact}</li>)}</ul></section>}
        {parsed.pending.length>0&&<section><strong>待绑定文件（{parsed.pending.length}）</strong><ul className="mt-2 space-y-1 break-all">
          {parsed.pending.map(c=><li key={c.path}>{c.label} · {c.value}</li>)}</ul>
          <p className="mt-1" style={quiet}>文件名仅作提示。应用后会保留当前模型包和来源选择，清除旧凭证。请在“项目与模型”里核对模型包和文件。</p></section>}
        {parsed.changes.length>0&&<section><strong>将更新的参数（{parsed.changes.length}）</strong><ul className="mt-2 space-y-1">
          {parsed.changes.map(c=><li key={c.path}>{c.label} · {c.value===null?'关闭':typeof c.value==='boolean'?c.value?'开启':'关闭':String(c.value)}</li>)}</ul></section>}
        {parsed.changes.some(c=>c.path==='resolution')&&<p style={quiet}>全局分辨率同时联动分桶上限。</p>}
        {parsed.changes.some(c=>c.path==='optimizer.type'&&c.value!==get(form.sheet.config,'optimizer.type'))&&
          <p style={quiet}>更换优化器会用本次导入的优化器参数替换旧参数。</p>}
        {!parsed.changes.length&&!parsed.pending.length&&<p>没有可应用的参数</p>}
      </div>}
      <div className="flex justify-end gap-2">
        <Button onClick={review?()=>show(false):close}>{review?'返回编辑':'取消'}</Button>
        {review?<Button variant="primary" onClick={apply} disabled={blocked||!(parsed?.changes.length||parsed?.pending.length)}>应用已识别项</Button>
          :<Button variant="primary" disabled={!source.trim()||tooLong||blocked} onClick={()=>show(true)}>预览</Button>}
      </div>
    </div>
  </Modal>;
}
