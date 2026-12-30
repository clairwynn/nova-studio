import React,{useEffect,useState} from 'react';
import { Button, Input } from '@stelaxis/ui';
import { quiet } from './Controls.js';

const script="onmessage=({data})=>{try{const match=(p)=>{const m=p&&data.line.match(new RegExp(p));return m?m.slice(1,3):[];};postMessage({step:match(data.step),loss:match(data.loss)});}catch{postMessage(null);}}";
interface Matches { step:string[]; loss:string[] }
export function RegexPreview({step,loss}:{step:string;loss:string}){
  const [line,edit]=useState('');
  const [job,check]=useState<{step:string;loss:string;line:string}>();
  const [fact,report]=useState('');
  useEffect(()=>{
    if(!job)return;
    const url=URL.createObjectURL(new Blob([script],{type:'text/javascript'}));
    let worker:Worker;
    try{worker=new Worker(url);}
    catch{URL.revokeObjectURL(url);report('当前环境无法运行试匹配');return;}
    const cleanup=()=>{worker.terminate();URL.revokeObjectURL(url);};
    const timer=setTimeout(()=>{cleanup();report('匹配超时');},750);
    worker.onmessage=(event:MessageEvent<Matches|null>)=>{
      clearTimeout(timer);cleanup();
      const m=event.data;
      report(m?'步数 '+(m.step.join(' / ')||'未匹配')+' · Loss '+(m.loss[0]||'未匹配'):'正则表达式有语法错误');
    };
    worker.onerror=()=>{clearTimeout(timer);cleanup();report('当前环境无法运行试匹配');};
    worker.postMessage(job);
    return ()=>{clearTimeout(timer);cleanup();};
  },[job]);
  if(!step&&!loss)return null;
  return <div className="space-y-2">
    <div className="flex items-center gap-2"><Input aria-label="日志样例" placeholder="粘贴一行日志" maxLength={512} value={line}
      onChange={e=>{edit(e.target.value);report('');check(undefined);}}/>
      <Button disabled={!line||step.length>256||loss.length>256} onClick={()=>{report('匹配中…');check({step,loss,line});}}>试匹配</Button></div>
    {fact&&<p role="status" className="text-xs" style={quiet}>{fact}</p>}
  </div>;
}
