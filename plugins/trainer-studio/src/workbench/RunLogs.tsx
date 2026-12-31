import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Switch } from '@stelaxis/ui';
import { Copy, Download } from 'lucide-react';
import type { RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import { failure, type Host } from './state.js';
import { mergeLogs, runPath } from './useRecords.js';
import { border, quiet, red } from './Controls.js';
import { saveText } from './Presets.js';

const flatten=(s:string)=>s.replace(/[\r\n]+/g,' ');
// Layout and filtering also format rows outside the rendered viewport.
const logTime=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const stamp=(x:RunEventRecord)=>Number.isFinite(x.createdAt)&&Math.abs(x.createdAt)<=8.64e15?logTime.format(x.createdAt):'—';
const format=(x:RunEventRecord)=>'['+stamp(x)+'] '+x.level.toUpperCase()+'  '+x.message;
type Level=RunEventRecord['level'];
const levels:Level[]=['info','metric','warn','error'];
const names:Record<Level,string>={info:'信息',metric:'指标',warn:'警告',error:'错误'};
const workerScript="onmessage=({data})=>{try{const r=new RegExp(data.query,data.flags);postMessage(data.lines.flatMap((line,i)=>r.test(line)?[i]:[]));}catch{postMessage(null);}}";

async function readUntil(host:Host,run:RunRecord,signal:AbortSignal,cursor:number,tail:number){
  const result:RunEventRecord[]=[];
  while(cursor<tail){
    const page=(await host.fetchJson<{logs:RunEventRecord[]}>(runPath(run)+'/logs?limit=1000&sinceSeq='+cursor,{signal})).logs;
    const lines=mergeLogs([],page,run.id).filter(row=>row.seq>cursor&&row.seq<=tail);
    const last=lines.at(-1)?.seq;
    if(!last||lines.some((row,i)=>i>0&&row.seq!==lines[i-1]!.seq+1)||
      (cursor>0&&lines[0]!.seq!==cursor+1))throw new Error('日志区间发生变化，未取得完整记录');
    result.push(...lines);cursor=last;
  }
  return result;
}
export async function snapshotLogs(host:Host,run:RunRecord,signal:AbortSignal,output?:RunEventRecord[]) {
  const tail=(await host.fetchJson<{logs:RunEventRecord[]}>(runPath(run)+'/logs?limit=1&tail=1',{signal})).logs.at(-1)?.seq??0;
  const lines=await readUntil(host,run,signal,0,tail);
  if(output)for(const line of lines)output.push(line);
  return output?'':lines.map(format).join('\r\n');
}
function rowHeight(line:string,columns:number){
  return 8+line.split(/\r?\n/u).reduce((height,text)=>height+Math.max(1,Math.ceil((text.length+(text.match(/[^\x00-\x7f]/gu)?.length??0))/columns))*18,0);
}
function rowAt(positions:number[],top:number){
  let left=0,right=positions.length-1;
  while(left<right){
    const mid=Math.ceil((left+right)/2);
    if(positions[mid]!<=top)left=mid;else right=mid-1;
  }
  return left;
}

export function RunLogs({run,host,items}:{run:RunRecord;host:Host;items:RunEventRecord[]}){
  const [filter,search]=useState('');
  const [active,select]=useState<Level[]>([]);
  const [matchCase,setCase]=useState(false),[regex,setRegex]=useState(false),[wrap,changeWrap]=useState(true);
  const [full,fill]=useState<RunEventRecord[]>();
  const [busy,wait]=useState(false);
  const [error,report]=useState('');
  const [filterError,setFilterError]=useState('');
  const [matches,setMatches]=useState<{candidates:RunEventRecord[];query:string;flags:string;lines:RunEventRecord[]}>();
  const [choice,pick]=useState(-1);
  const [top,scroll]=useState(0);
  const [layout,measure]=useState({height:400,width:600});
  const box=useRef<HTMLDivElement>(null), bottom=useRef(true);
  const ongoing=useRef<AbortController|undefined>(undefined);
  const flags=matchCase?'u':'iu';
  const merged=full??items;
  const candidates=useMemo(()=>active.length?merged.filter(x=>active.includes(x.level)):merged,[merged,active]);
  const lines=useMemo(()=>{
    if(!filter)return candidates;
    if(regex)return matches?.candidates===candidates&&matches.query===filter&&matches.flags===flags?matches.lines:[];
    const q=matchCase?filter:filter.toLocaleLowerCase();
    return candidates.filter(x=>(matchCase?format(x):format(x).toLocaleLowerCase()).includes(q));
  },[filter,candidates,regex,matchCase,matches,flags]);
  const positions=useMemo(()=>{
    const cols=Math.max(12,Math.floor(((layout.width||600)-30)/7.3));
    const result=[0];
    for(const row of lines)result.push(result.at(-1)!+(wrap?rowHeight(format(row),cols):26));
    return result;
  },[lines,wrap,layout.width]);
  const start=Math.max(0,rowAt(positions,top)-6);
  const end=Math.min(lines.length,rowAt(positions,top+layout.height)+8);
  const visible=lines.slice(start,end);
  useEffect(()=>{
    setFilterError('');
    if(!regex||!filter)return;
    if(filter.length>256){setFilterError('正则表达式超过 256 字符');return;}
    const url=URL.createObjectURL(new Blob([workerScript],{type:'text/javascript'}));
    let worker:Worker;
    try{worker=new Worker(url);}
    catch{URL.revokeObjectURL(url);setFilterError('当前环境无法匹配正则');return;}
    const close=()=>{worker.terminate();URL.revokeObjectURL(url);};
    const timer=setTimeout(()=>{close();setFilterError('正则匹配超时');},1000);
    worker.onerror=()=>{clearTimeout(timer);close();setFilterError('当前环境无法匹配正则');};
    worker.onmessage=(e:MessageEvent<number[]|null>)=>{
      clearTimeout(timer);close();
      if(!e.data){setFilterError('正则表达式无效');return;}
      const selected=e.data.flatMap(i=>candidates[i]?[candidates[i]]:[]);
      setMatches({candidates,query:filter,flags,lines:selected});
    };
    worker.postMessage({query:filter,flags,lines:candidates.map(format)});
    return ()=>{clearTimeout(timer);close();};
  },[regex,filter,flags,candidates]);
  useEffect(()=>{
    const node=box.current;
    if(!node)return;
    const observer=new ResizeObserver(()=>measure(prev=>({
      height:node.clientHeight||prev.height, width:node.clientWidth||prev.width,
    })));
    observer.observe(node);
    return ()=>{observer.disconnect();ongoing.current?.abort();};
  },[]);
  useEffect(()=>{
    const node=box.current;
    if(node&&bottom.current)node.scrollTop=node.scrollHeight;
  },[lines.length,lines.at(-1)?.seq,wrap]);
  useEffect(()=>{fill(undefined);pick(-1);report('');setFilterError('');},[run.id]);
  const lastLoaded=full?.at(-1)?.seq;
  const firstLive=items[0]?.seq;
  const liveTail=items.at(-1)?.seq;
  useEffect(()=>{
    if(!full||!liveTail||liveTail<=(lastLoaded??0))return;
    if(lastLoaded!==undefined&&firstLive!==undefined&&firstLive<=lastLoaded+1){
      fill(current=>current?mergeLogs(current,items,run.id):current);return;
    }
    const task=new AbortController();
    void readUntil(host,run,task.signal,lastLoaded??0,liveTail).then(gap=>{
      if(!task.signal.aborted)fill(current=>current?mergeLogs(current,gap,run.id):current);
    }).catch(e=>{if(!task.signal.aborted)report(failure(e));});
    return ()=>task.abort();
  },[host,run.id,firstLive,lastLoaded,liveTail,!!full]);
  const jump=(forward:boolean)=>{
    const node=box.current;
    if(!node||!lines.length)return;
    const next=((choice<0?(forward?0:lines.length-1):choice+(forward?1:-1))+lines.length)%lines.length;
    pick(next);bottom.current=false;node.scrollTop=positions[next]??0;
  };
  const operation=async(action:'copy'|'download'|'complete'|'read')=>{
    if(busy)return;
    const task=new AbortController();ongoing.current=task;
    wait(true);report('');
    try{
      if(action==='read'){
        const loaded:RunEventRecord[]=[];
        await snapshotLogs(host,run,task.signal,loaded);
        if(!task.signal.aborted)fill(loaded);
        return;
      }
      const text=action==='complete'?await snapshotLogs(host,run,task.signal):lines.map(format).join('\r\n');
      if(task.signal.aborted)return;
      if(action==='copy'){await navigator.clipboard.writeText(text);host.toast('success','已复制当前日志');}
      else saveText('training-'+run.id+(action==='complete'?'-full':'')+'.log',text,'text/plain;charset=utf-8');
    }catch(e){if(!task.signal.aborted)report(failure(e));}
    finally{if(!task.signal.aborted)wait(false);}
  };
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-40 flex-1"><Input placeholder="过滤日志" aria-label="过滤日志" value={filter} maxLength={256}
        onChange={e=>{search(e.target.value);pick(-1);}}/></div>
      <Switch label="区分大小写" checked={matchCase} onChange={v=>{pick(-1);setCase(v);}}/>
      <Switch label="正则" checked={regex} onChange={v=>{pick(-1);setRegex(v);}}/>
      <Switch label="折行" checked={wrap} onChange={changeWrap}/>
    </div>
    <div className="flex flex-wrap gap-2 items-center">
      {levels.map(level=><Button key={level} size="sm" aria-pressed={active.includes(level)} variant={active.includes(level)?'primary':'ghost'}
        onClick={()=>{pick(-1);select(old=>old.includes(level)?old.filter(item=>item!==level):[...old,level]);}}>{names[level]}</Button>)}
      {filter&&<><Button size="sm" disabled={!lines.length} onClick={()=>jump(false)}>上一条</Button>
        <Button size="sm" disabled={!lines.length} onClick={()=>jump(true)}>下一条</Button></>}
      <Button size="sm" onClick={()=>{bottom.current=true;if(box.current)box.current.scrollTop=box.current.scrollHeight;}}>滚到底部</Button>
    </div>
    <div ref={box} tabIndex={0} aria-label="训练日志" className="rounded-xl overflow-auto border font-mono text-xs"
      style={{height:'min(54vh,580px)',background:'var(--stelaxis-surface)',...border}}
      onScroll={e=>{const n=e.currentTarget;bottom.current=n.scrollHeight-n.clientHeight-n.scrollTop<30;scroll(n.scrollTop);}}>
      {!lines.length?<p className="p-5" style={quiet}>没有符合条件的日志</p>:<div style={{height:positions.at(-1),position:'relative'}}>
        {visible.map((x,i)=><div key={x.seq} title={x.message} data-stelaxis-copy={x.message}
          className={wrap?'px-3 absolute inset-x-0 whitespace-pre-wrap break-all overflow-hidden':'px-3 absolute whitespace-pre w-max min-w-full'}
          style={{height:positions[start+i+1]!-positions[start+i]!,lineHeight:wrap?'18px':'26px',paddingTop:wrap?4:0,top:positions[start+i],
            background:start+i===choice?'var(--stelaxis-accent-soft)':undefined,
            color:x.level==='error'?'var(--stelaxis-red)':x.level==='warn'?'var(--stelaxis-amber)':'var(--stelaxis-text)'}}>
          <span style={quiet}>{stamp(x)}　{names[x.level]}　</span>{wrap?x.message:flatten(x.message)}
        </div>)}
      </div>}
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs flex-1" style={error||filterError?red:quiet} role="status">
        {error||filterError||(busy?'正在读取…':(full?'已读取保存范围':'最近记录')+' · '+(choice>=0?(choice+1)+' / ':'')+lines.length+' 条')}
      </span>
      <Button size="sm" disabled={busy||!!full} onClick={()=>void operation('read')}>读取全部</Button>
      <Button size="sm" disabled={busy||!lines.length} onClick={()=>void operation('copy')}><Copy size={14}/>复制</Button>
      <Button size="sm" disabled={busy||!lines.length} onClick={()=>void operation('download')}><Download size={14}/>导出筛选结果</Button>
      <Button size="sm" disabled={busy} onClick={()=>void operation('complete')}>下载完整日志</Button>
    </div>
  </div>;
}
