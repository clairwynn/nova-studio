import React, {useEffect,useState} from 'react';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { Button, Modal, Select, Switch } from '@stelaxis/ui';
import { get, obj, studio, value, type Host } from './state.js';
import { border, quiet } from './Controls.js';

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
  const [retry,retryImage]=useState<Record<string,number>>({});
  const [step,choose]=useState('');
  const [scale,zoom]=useState('medium');
  const [comparing,compare]=useState(false);
  const [selected,select]=useState<string[]>([]);
  const [viewComparison,showComparison]=useState(false);
  const resolution={small:'140px',medium:'210px',large:'320px'}[scale]??'210px';
  const steps=[...new Set(list.map(i=>i.step))];
  const collection=latest?list.slice(-1):list.filter(i=>!step||i.step===Number(step));
  const current=collection.find(i=>i.url===expanded);
  const promptValues=get(obj(run.config.extraConfig),'stelaxisV3.sampling.prompts');
  const prompt=(index:number)=>Array.isArray(promptValues)?value(promptValues[index]):'';
  const travel=(delta:number)=>{
    const index=collection.findIndex(i=>i.url===expanded);
    const next=collection[(index+delta+collection.length)%collection.length];
    if(next)open(next.url);
  };
  useEffect(()=>{open('');hide([]);select([]);choose('');showComparison(false);},[run.id]);
  useEffect(()=>{
    if(!expanded||collection.length<2)return;
    const arrows=(event:KeyboardEvent)=>{
      const tag=(event.target as HTMLElement|null)?.tagName??'';
      if(['INPUT','TEXTAREA','SELECT'].includes(tag))return;
      if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();travel(event.key==='ArrowLeft'?-1:1);}
    };
    window.addEventListener('keydown',arrows);
    return ()=>window.removeEventListener('keydown',arrows);
  },[expanded,step,collection.length]);
  const source=(url:string)=>url+(retry[url]?'?retry='+retry[url]:'');
  const reload=(url:string)=>{
    hide(items=>items.filter(item=>item!==url));retryImage(items=>({...items,[url]:(items[url]??0)+1}));
  };
  if(!list.length)return <p className="py-14 text-center text-sm" style={quiet}>暂无已回传的预览图</p>;
  return <div className="space-y-3">
    {!latest&&<div className="flex flex-wrap gap-2 items-center">
      <Select aria-label="筛选采样步数" value={step} onChange={e=>choose(e.target.value)}>
        <option value="">所有步数</option>{steps.map(n=><option key={n} value={n}>第 {n} 步</option>)}
      </Select>
      <Select aria-label="样图大小" value={scale} onChange={e=>zoom(e.target.value)}>
        <option value="small">小图</option><option value="medium">中图</option><option value="large">大图</option>
      </Select>
      <Switch label="选图对比" checked={comparing} onChange={compare}/>
      {comparing&&<Button size="sm" disabled={selected.length!==2} onClick={()=>showComparison(true)}>对比 {selected.length} / 2</Button>}
    </div>}
    <div className="grid gap-4" style={{gridTemplateColumns:latest?'minmax(0,1fr)':'repeat(auto-fit,minmax(min(100%, '+resolution+'),1fr))'}}>
      {collection.map(i=><figure key={i.url} className="min-w-0">
        {missing.includes(i.url)?<div className="grid place-items-center min-h-20" style={quiet}>
          <span>本机预览暂不可用</span><Button size="sm" onClick={()=>reload(i.url)}>重试</Button>
        </div>:<button type="button" aria-label={'放大第 '+i.step+' 步采样'} className="w-full" onClick={()=>open(i.url)}>
          <img src={source(i.url)} loading="lazy" alt={'采样 '+i.step}
            onError={()=>hide(prev=>prev.includes(i.url)?prev:[...prev,i.url])}
            className={'w-full object-contain rounded-xl '+(latest?'h-[286px]':'aspect-square')}
            style={{background:'var(--stelaxis-surface-hover)'}}/>
        </button>}
        <figcaption className="text-xs mt-2 space-y-1" style={quiet}>
          <div className="flex gap-2 flex-wrap items-center">
            <span>第 {i.step} 步 · 提示 {i.promptIndex+1}</span>
            <a href={i.url} download={i.url.split('/').pop()||'sample.png'} className="underline underline-offset-2">下载</a>
            {comparing&&<Button size="sm" aria-pressed={selected.includes(i.url)} onClick={()=>select(old=>
              old.includes(i.url)?old.filter(entry=>entry!==i.url):[...old.slice(-1),i.url])}>{selected.includes(i.url)?'已选':'选取'}</Button>}
          </div>
          {prompt(i.promptIndex)&&<p className="whitespace-pre-wrap break-words">{prompt(i.promptIndex)}</p>}
        </figcaption>
      </figure>)}
    </div>
    <Modal open={!!current} title={'第 '+(current?.step??0)+' 步'} onClose={()=>open('')} maxWidthClass="max-w-5xl">
      {current&&<>
        <img alt="预览图" className="object-contain w-full max-h-[68vh]" src={source(current.url)}/>
        {prompt(current.promptIndex)&&<p className="text-xs mt-2 whitespace-pre-wrap">{prompt(current.promptIndex)}</p>}
        <div className="flex gap-2 items-center justify-end mt-2">
          <a href={current.url} download={current.url.split('/').pop()||'sample.png'} className="text-xs underline underline-offset-2 mr-auto">下载原图</a>
          <Button disabled={collection.length<2} onClick={()=>travel(-1)}>上一张</Button>
          <Button disabled={collection.length<2} onClick={()=>travel(1)}>下一张</Button>
        </div>
      </>}
    </Modal>
    <Modal open={viewComparison} title="样图对比" onClose={()=>showComparison(false)} maxWidthClass="max-w-5xl">
      <div className="grid grid-cols-2 gap-4">{list.filter(item=>selected.includes(item.url)).map(i=><figure key={i.url}
        className="min-w-0 border rounded-lg" style={border}><img alt={'第 '+i.step+' 步采样'} src={source(i.url)}
          className="w-full object-contain max-h-[65vh]"/><figcaption className="p-2 text-xs">
          第 {i.step} 步 · {prompt(i.promptIndex)||'提示 '+(i.promptIndex+1)}</figcaption></figure>)}</div>
    </Modal>
  </div>;
}
