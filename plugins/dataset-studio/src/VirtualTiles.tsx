import React, { useEffect, useRef, useState } from 'react';
import { Badge, EmptyState } from '@stelaxis/ui';
import { labels,type MediaRow } from './albumTypes.js';

type Props={
  rows:MediaRow[]; selected:Set<string>; thumb:(name:string,version?:string)=>string; annotation?:(row:MediaRow)=>string|undefined;
  toggle:(name:string)=>void; onEdit:(row:MediaRow)=>void;
};
const gap=12;
export function visibleTiles(count:number,width:number,height:number,scrollTop:number){
  const cols=Math.max(1,Math.floor((width+gap)/174)),cell=Math.floor((width-gap*(cols-1))/cols);
  const stride=Math.max(120,cell)+44,lines=Math.ceil(count/cols);
  const top=Math.min(Math.max(0,Math.floor(scrollTop/stride)-1),Math.max(0,lines-1));
  const bottom=Math.min(lines,Math.ceil((scrollTop+height)/stride)+2);
  return {cols,cell,stride,height:lines*stride,start:top*cols,end:Math.min(count,bottom*cols)};
}
export function VirtualTiles({rows,selected,thumb,annotation,toggle,onEdit}:Props){
  const frame=useRef<HTMLDivElement>(null);
  const [view,setView]=useState(()=>visibleTiles(rows.length,680,460,0));
  const frameRequest=useRef(0);
  const schedule=()=>{
    if(frameRequest.current)return;
    frameRequest.current=requestAnimationFrame(()=>{
      frameRequest.current=0;
      const el=frame.current;
      if(!el)return;
      const next=visibleTiles(rows.length,el.clientWidth,el.clientHeight,el.scrollTop);
      setView(prev=>prev.start===next.start&&prev.end===next.end&&prev.cell===next.cell&&prev.height===next.height?prev:next);
    });
  };
  useEffect(()=>{
    const el=frame.current;
    if(!el)return;
    const observer=new ResizeObserver(schedule);
    observer.observe(el);schedule();
    return ()=>{observer.disconnect();cancelAnimationFrame(frameRequest.current);frameRequest.current=0;};
  },[rows.length]);
  if(!rows.length)return <EmptyState title="没有符合条件的素材" description="可以切换筛选条件。"/>;
  return <div ref={frame} className="relative overflow-y-auto" style={{height:'clamp(260px, calc(100vh - 256px), 1240px)'}}
    onScroll={schedule}>
    <div className="relative" style={{height:view.height}}>
      {rows.slice(view.start,view.end).map((item,k)=>{
        const i=view.start+k,file=item.filename,picked=selected.has(file);
        return <article key={file} className="absolute rounded-xl overflow-hidden border"
          style={{left:(i%view.cols)*(view.cell+gap),top:Math.floor(i/view.cols)*view.stride,width:view.cell,
            background:'var(--stelaxis-surface)',borderColor:picked?'var(--stelaxis-accent)':'var(--stelaxis-border)'}}>
          <button type="button" className="block w-full text-left" title={file} onClick={()=>onEdit(item)}>
            <div className="relative flex items-center justify-center overflow-hidden" style={{height:Math.max(120,view.cell)}}>
              {item.corrupted?<Badge tone="danger">无法读取</Badge>:
                [file,item.peer].filter((s):s is string=>!!s).map(name=>
                  <Thumbnail key={name} src={thumb(name,item.mediaRevision)} name={name}/>)}
              <span className="absolute right-2 top-2 flex gap-1 flex-wrap justify-end">
                {item.kind!=='image'&&<Badge>{labels[item.kind]}</Badge>}
                {item.unpaired&&<Badge tone="warning">未配对</Badge>}
                {!item.captionEditable?<Badge tone="warning">只读</Badge>:item.captionStatus!=='ok'&&<Badge tone="warning">缺标注</Badge>}
              </span>
            </div>
            <div className="px-2 text-xs truncate h-8 leading-8">{annotation?.(item) ? annotation(item) + ' · ' : ''}{file}</div>
          </button>
          <input type="checkbox" aria-label={'选择 '+file} checked={picked}
            className="absolute left-2 top-2 w-4 h-4 cursor-pointer" onChange={()=>toggle(file)}/>
        </article>;
      })}
    </div>
  </div>;
}

export function Thumbnail({src,name}:{src:string;name:string}){
  const [invalid,setInvalid]=useState('');
  if(invalid===src)return <span className="text-xs opacity-70">无缩略图</span>;
  return <img loading="lazy" decoding="async" className="min-w-0 flex-1 h-full object-cover"
    alt={name} src={src} onError={()=>setInvalid(src)}/>;
}
