import React, { useEffect, useRef, useState } from 'react';
import { Badge, EmptyState } from '@stelaxis/ui';
import type { DatasetMedia } from '@stelaxis/plugin-sdk';
import { labels } from './albumTypes.js';

type Props={
  rows:DatasetMedia[]; selected:Set<string>; media:(name:string)=>string;
  toggle:(name:string)=>void; onEdit:(row:DatasetMedia)=>void;
};
const gap=12;
export function visibleTiles(count:number,width:number,height:number,scrollTop:number){
  const cols=Math.max(1,Math.floor((width+gap)/174)),cell=Math.floor((width-gap*(cols-1))/cols);
  const stride=Math.max(120,cell)+44,lines=Math.ceil(count/cols);
  const top=Math.min(Math.max(0,Math.floor(scrollTop/stride)-1),Math.max(0,lines-1));
  const bottom=Math.min(lines,Math.ceil((scrollTop+height)/stride)+2);
  return {cols,cell,stride,height:lines*stride,start:top*cols,end:Math.min(count,bottom*cols)};
}
export function VirtualTiles({rows,selected,media,toggle,onEdit}:Props){
  const frame=useRef<HTMLDivElement>(null);
  const [rect,setRect]=useState({width:680,height:460,top:0});
  useEffect(()=>{
    const el=frame.current;
    if(!el)return;
    const resize=()=>setRect({width:el.clientWidth,height:el.clientHeight,top:el.scrollTop});
    const observer=new ResizeObserver(resize);
    observer.observe(el);resize();
    return ()=>observer.disconnect();
  },[!!rows.length]);
  if(!rows.length)return <EmptyState title="没有符合条件的素材" description="换一个筛选条件，或检查素材文件夹。"/>;
  const view=visibleTiles(rows.length,rect.width,rect.height,rect.top);
  return <div ref={frame} className="relative overflow-y-auto" style={{height:'clamp(260px, calc(100vh - 256px), 1240px)'}}
    onScroll={e=>{const top=e.currentTarget.scrollTop;setRect(s=>({...s,top}));}}>
    <div className="relative" style={{height:view.height}}>
      {rows.slice(view.start,view.end).map((item,k)=>{
        const i=view.start+k,file=item.filename,picked=selected.has(file);
        return <article key={file} className="absolute rounded-xl overflow-hidden border"
          style={{left:(i%view.cols)*(view.cell+gap),top:Math.floor(i/view.cols)*view.stride,width:view.cell,
            background:'var(--stelaxis-surface)',borderColor:picked?'var(--stelaxis-accent)':'var(--stelaxis-border)'}}>
          <button type="button" className="block w-full text-left" title={file} onClick={()=>onEdit(item)}>
            <div className="relative flex items-center justify-center overflow-hidden" style={{height:Math.max(120,view.cell)}}>
              {item.corrupted?<Badge tone="danger">无法读取</Badge>:item.kind==='video'?
                <video muted preload="metadata" className="object-cover w-full h-full" src={media(file)+'#t=0.1'}/>:
                [file,item.peer].filter((s):s is string=>!!s).map(name=>
                  <img key={name} loading="lazy" decoding="async" className="min-w-0 flex-1 h-full object-cover" alt={name} src={media(name)}/>)}
              <span className="absolute right-2 top-2 flex gap-1">
                {item.kind!=='image'&&<Badge>{labels[item.kind]}</Badge>}
                {item.unpaired?<Badge tone="warning">未配对</Badge>:item.captionStatus!=='ok'&&
                  <Badge tone="warning">{item.captionEditable?'缺标注':'只读'}</Badge>}
              </span>
            </div>
            <div className="px-2 text-xs truncate h-8 leading-8">{file}</div>
          </button>
          <input type="checkbox" aria-label={'选择 '+file} checked={picked}
            className="absolute left-2 top-2 w-4 h-4 cursor-pointer" onChange={()=>toggle(file)}/>
        </article>;
      })}
    </div>
  </div>;
}
