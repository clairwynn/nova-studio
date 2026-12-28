import React, {useState} from 'react';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { Modal } from '@stelaxis/ui';
import { studio, type Host } from './state.js';
import { quiet } from './Controls.js';

export function localImages(run:RunRecord,host:Host){
  if(run.legacyReadOnly)return [];
  const base=studio+'/runs/'+encodeURIComponent(run.id)+'/samples/';
  return (run.metrics.samples??[]).flatMap(item=>{
    const location=item.localPreviewPath;
    if(!location?.startsWith(base))return [];
    const name=location.slice(base.length);
    if(!name||name.includes('..')||/[\\/?#]|%2f|%5c|%2e/i.test(name)||!/[.](png|webp|jpg|jpeg)$/i.test(name))return [];
    return [{...item,url:host.apiBase+location}];
  }).sort((a,b)=>a.step-b.step||a.createdAt-b.createdAt);
}
export function Samples({run,host,latest=false}:{run:RunRecord;host:Host;latest?:boolean}){
  const list=localImages(run,host);
  const [expanded,open]=useState('');
  const [missing,hide]=useState<string[]>([]);
  const current=list.find(i=>i.url===expanded);
  if(!list.length)return <p className="py-14 text-center text-sm" style={quiet}>暂无已回传的预览图</p>;
  return <div className={latest?'flex justify-center':'flex gap-4 overflow-x-auto py-2'}>
    {(latest?list.slice(-1):list).map(i=><figure key={i.url} className={latest?'min-w-0 w-full':'w-52 shrink-0'}>
      <button type="button" disabled={missing.includes(i.url)}
        aria-label={'放大第 '+i.step+' 步采样'} className="w-full" onClick={()=>open(i.url)}>
      {missing.includes(i.url)?<span style={quiet}>本机预览不可用</span>:<img src={i.url} loading="lazy" alt={'采样 '+i.step}
        onError={()=>hide(prev=>[...prev,i.url])} className={'w-full object-contain rounded-xl '+(latest?'h-[286px]':'aspect-square')}
        style={{background:'var(--stelaxis-surface-hover)'}}/>}
      </button>
      <figcaption className="text-center text-xs mt-2" style={quiet}>第 {i.step} 步 · 提示 {i.promptIndex+1}</figcaption>
    </figure>)}
    <Modal open={!!current} title={'第 '+(current?.step??0)+' 步'} onClose={()=>open('')} maxWidthClass="max-w-5xl">
      {current&&<img alt="预览图" className="object-contain w-full max-h-[72vh]" src={current.url}/>}
    </Modal>
  </div>;
}
