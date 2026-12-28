import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Switch } from '@stelaxis/ui';
import { Copy, Download } from 'lucide-react';
import type { RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import { failure, type Host } from './state.js';
import { runPath } from './useRecords.js';
import { border, quiet, red } from './Controls.js';
import { saveText } from './Presets.js';

const flatten=(s:string)=>s.replace(/[\r\n]+/g,' ');
const stamp=(x:RunEventRecord)=>new Date(x.createdAt).toLocaleTimeString('zh-CN',{hour12:false});
const format=(x:RunEventRecord)=>'['+stamp(x)+'] '+x.level.toUpperCase()+'  '+x.message;
export async function snapshotLogs(host:Host,run:RunRecord,signal:AbortSignal,output?:RunEventRecord[]) {
  const get=async(args:string)=>(await host.fetchJson<{logs:RunEventRecord[]}>(runPath(run)+'/logs?'+args,{signal})).logs;
  const tail=(await get('limit=1&tail=1')).at(-1)?.seq??0;
  let cursor=0;
  const chunks:string[]=[];
  while(cursor<tail){
    const batch=await get('limit=1000&sinceSeq='+cursor);
    const lines=batch.filter(r=>r.runId===run.id&&r.seq>cursor&&r.seq<=tail).sort((a,b)=>a.seq-b.seq);
    const next=lines.at(-1)?.seq??0;
    if(next<=cursor)throw new Error('日志发生变化，未导出不完整内容');
    if(output)output.push(...lines);
    else chunks.push(lines.map(format).join('\r\n'));
    cursor=next;
  }
  return chunks.join('\r\n');
}

export function RunLogs({run,host,items}:{run:RunRecord;host:Host;items:RunEventRecord[]}){
  const [filter,search]=useState('');
  const [issues,toggle]=useState(false);
  const [full,fill]=useState<RunEventRecord[]>();
  const [busy,wait]=useState(false);
  const [error,report]=useState('');
  const [top,scroll]=useState(0);
  const [height,measure]=useState(400);
  const box=useRef<HTMLDivElement>(null), bottom=useRef(true);
  const ongoing=useRef<AbortController|undefined>(undefined);
  const lines=useMemo(()=>{
    const merged=full?[...new Map([...full,...items].map(x=>[x.seq,x])).values()].sort((a,b)=>a.seq-b.seq):items;
    return merged.filter(x=>(!issues||x.level==='warn'||x.level==='error')&&
      (!filter||format(x).toLowerCase().includes(filter.toLowerCase())));
  },[items,filter,issues,full]);
  useEffect(()=>{
    const node=box.current;
    if(!node)return;
    const observer=new ResizeObserver(()=>measure(node.clientHeight));
    observer.observe(node);
    return ()=>{observer.disconnect();ongoing.current?.abort();};
  },[]);
  useEffect(()=>{
    const node=box.current;
    if(node&&bottom.current)node.scrollTop=node.scrollHeight;
  },[lines.length,lines.at(-1)?.seq]);
  const start=Math.max(0,Math.floor(top/26)-8);
  const visible=lines.slice(start,start+Math.ceil(height/26)+17);
  const operation=async(action:'copy'|'download'|'read')=>{
    if(busy)return;
    const request=new AbortController();ongoing.current=request;
    wait(true);report('');
    try{
      if(action==='read'){
        const loaded:RunEventRecord[]=[];
        await snapshotLogs(host,run,request.signal,loaded);
        if(!request.signal.aborted)fill(loaded);
        return;
      }
      const text=await snapshotLogs(host,run,request.signal);
      if(request.signal.aborted)return;
      if(action==='download')saveText('training-'+run.id+'.log',text,'text/plain;charset=utf-8');
      else{ await navigator.clipboard.writeText(text);host.toast('success','已复制完整日志'); }
    }catch(e){if(!request.signal.aborted)report(failure(e));}
    finally{if(!request.signal.aborted)wait(false);}
  };
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-3">
      <div className="min-w-40 flex-1"><Input placeholder="过滤日志" aria-label="过滤日志" value={filter}
        onChange={e=>{search(e.target.value);bottom.current=true;}}/></div>
      <Switch label="警告和错误" checked={issues} onChange={toggle}/>
      <Button disabled={busy} onClick={()=>void operation('read')}>读取全部</Button>
      <Button disabled={busy} onClick={()=>void operation('copy')}><Copy size={14}/>复制</Button>
      <Button disabled={busy} onClick={()=>void operation('download')}><Download size={14}/>完整日志</Button>
    </div>
    <div ref={box} tabIndex={0} aria-label="训练日志" className="rounded-xl overflow-auto border font-mono text-xs"
      style={{height:'min(54vh,580px)',background:'var(--stelaxis-surface)',...border}}
      onScroll={e=>{const n=e.currentTarget;bottom.current=n.scrollHeight-n.clientHeight-n.scrollTop<30;scroll(n.scrollTop);}}>
      {!lines.length?<p className="p-5" style={quiet}>没有符合条件的日志</p>:<div style={{height:lines.length*26,position:'relative'}}>
        {visible.map((x,i)=><div key={x.seq} title={x.message} data-stelaxis-copy={x.message} className="px-3 whitespace-pre absolute w-max min-w-full"
          style={{height:26,lineHeight:'26px',top:(start+i)*26,color:x.level==='error'?'var(--stelaxis-red)':x.level==='warn'?'var(--stelaxis-amber)':'var(--stelaxis-text)'}}>
          <span style={quiet}>{stamp(x)}　</span>{flatten(x.message)}
        </div>)}
      </div>}
    </div>
    <div className="text-xs" style={error?red:quiet} role="status">{error||(busy?'正在读取…':(full?'全部记录':'最近记录')+' · '+lines.length+' 条')}</div>
  </div>;
}
