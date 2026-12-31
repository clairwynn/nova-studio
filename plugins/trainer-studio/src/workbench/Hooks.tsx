import React, { useEffect, useRef, useState } from 'react';
import { Badge, Button, Input, Modal, Select, Tabs, Textarea } from '@stelaxis/ui';
import { ArrowDown, ArrowUp, Play, Plus, Trash2 } from 'lucide-react';
import { Area, FieldGrid, Group, border, grid, keyStyle, quiet, red } from './Controls.js';
import type { Validation } from './request.js';
import { engine, failure, post, rows, value, type Data, type Form } from './state.js';

const stages:Record<string,string>={pre_install:'安装前',pre_train:'训练前',on_step:'训练步',on_save:'保存时',on_sample:'出图时',post_train:'训练后'};
const postStatuses:[string,string][]=[['completed','完成'],['paused','暂停'],['failed','失败']];
type Trial = 'syntax' | 'sandbox';
interface DryRunResult { mode?:Trial; ok?:boolean; exitCode?:number; stdout?:string; stderr?:string; elapsedMs?:number; error?:string }

export function Hooks({form}:{form:Form}){
  const [stage,choose]=useState('pre_train');
  const [testing,setTesting]=useState<string>('');
  const [results,setResults]=useState<Record<string,DryRunResult>>({});
  const [trial,review]=useState<{i:number;key:string;config:Data;sha256:string;approved:boolean}>();
  const abort=useRef<AbortController|undefined>(undefined);
  useEffect(()=>()=>abort.current?.abort(),[]);
  const hooks=rows(form.sheet.config.hooks);
  const keys=useRef<string[]>([]);
  while(keys.current.length<hooks.length)keys.current.push(crypto.randomUUID());
  if(keys.current.length>hooks.length)keys.current.length=hooks.length;
  const entries=hooks.map((item,i)=>({item,i})).filter(row=>row.item.stage===stage);
  const put=(next:Data[])=>{abort.current?.abort();setTesting('');setResults({});review(undefined);form.set('hooks',next);};
  const modify=(i:number,key:string,v:unknown)=>put(hooks.map((row,n)=>n===i?{...row,[key]:v}:row));
  const reorder=(a:number,b:number)=>{
    const next=[...hooks];[next[a],next[b]]=[next[b]!,next[a]!];
    [keys.current[a],keys.current[b]]=[keys.current[b]!,keys.current[a]!];put(next);
  };
  const number=(s:string)=>s.trim()?Number(s):'';
  const togglePostOn=(i:number,item:Data,status:string,checked:boolean)=>{
    const current=Array.isArray(item.postTrainOn)?item.postTrainOn.map(String):['completed'];
    const next=checked?[...new Set([...current,status])]:current.filter(s=>s!==status);
    if(!next.length)return;
    modify(i,'postTrainOn',next);
  };
  const runTest=async(i:number,key:string,mode:Trial,confirmed?:string)=>{
    abort.current?.abort();
    const ctrl=new AbortController();abort.current=ctrl;
    setTesting(key);
    try{
      const check=await form.host.fetchJson<Validation>(engine+'/validate',{
        ...post({config:form.sheet.config,context:{hardware:form.sheet.settings.hardware}}),signal:ctrl.signal,
      });
      if(ctrl.signal.aborted)return;
      if(!check.ok||!check.config||!check.executionReview?.sha256){
        const err=check.errors?.[0];
        throw new Error(err?err.field+' · '+err.fact:'钩子配置尚未通过校验');
      }
      const sha256=check.executionReview.sha256;
      if(mode==='sandbox'){
        if(form.disabled)throw new Error('当前配置为只读，无法试跑');
        if(!confirmed){
          const {approvals}=await form.host.fetchJson<{approvals:{sha256:string}[]}>(engine+'/hooks/approvals',{signal:ctrl.signal});
          if(!ctrl.signal.aborted)review({i,key,config:form.sheet.config,sha256,approved:approvals.some(item=>item.sha256===sha256)});
          return;
        }
        if(confirmed!==sha256)throw new Error('可执行内容已变化，请重新核对');
      }
      const res=await form.host.fetchJson<DryRunResult>(engine+'/hooks/test',{
        ...post({config:check.config,sha256,hookIndex:i,mode}),signal:ctrl.signal,
      });
      if(!ctrl.signal.aborted)setResults(prev=>({...prev,[key]:res}));
    }catch(e){
      if(!ctrl.signal.aborted)setResults(prev=>({...prev,[key]:{error:failure(e)}}));
    }finally{
      if(!ctrl.signal.aborted)setTesting('');
    }
  };
  return <>
    <Group title="脚本钩子" sub="钩子使用净化后的环境变量。输出保留脱敏尾行，event.json 记录当前指标。" action={<Button size="sm" disabled={form.disabled} onClick={()=>put([...hooks,{
      stage,script:'',language:'bash',onError:'warn',timeoutSec:120,...(stage==='on_step'?{everyNSteps:100}:{}),
      ...(stage==='post_train'?{postTrainOn:['completed']}:{}),
    }])}><Plus size={14}/>添加钩子</Button>}>
      <Tabs options={Object.entries(stages).map(([id,label])=>{
        const n=hooks.filter(item=>item.stage===id).length;
        return {value:id,label:n?label+' · '+n:label};
      })} value={stage} onChange={choose} className="flex-wrap"/>
      {!entries.length&&<p className="text-xs" style={quiet}>此节点未配置脚本</p>}
      {entries.map(({item,i},pos)=>{
        const rowKey=keys.current[i]!;
        const activePost=Array.isArray(item.postTrainOn)?item.postTrainOn.map(String):['completed'];
        const outcome=results[rowKey];
        const busy=testing===rowKey;
        return <div key={rowKey} className="space-y-3">
          <div className="flex justify-between items-center gap-2 flex-wrap"><Badge>{stage} · {pos+1}</Badge>
            <div className="flex gap-1 items-center">
              <Button size="sm" variant="ghost" aria-label={'检查钩子语法 '+(pos+1)} disabled={!!testing||!value(item.script).trim()}
                onClick={()=>void runTest(i,rowKey,'syntax')}>检查语法</Button>
              {busy?<Button size="sm" onClick={()=>{abort.current?.abort();setTesting('');}}>取消检查</Button>:
                <Button size="sm" variant="ghost" aria-label={'试跑钩子 '+(pos+1)} disabled={!!testing||form.disabled||!value(item.script).trim()}
                  onClick={()=>void runTest(i,rowKey,'sandbox')}><Play size={13}/>试跑钩子</Button>}
              <Button size="sm" variant="ghost" aria-label={'上移钩子 '+(pos+1)} disabled={form.disabled||pos===0}
                onClick={()=>reorder(i,entries[pos-1]!.i)}><ArrowUp size={14}/></Button>
              <Button size="sm" variant="ghost" aria-label={'下移钩子 '+(pos+1)} disabled={form.disabled||pos===entries.length-1}
                onClick={()=>reorder(i,entries[pos+1]!.i)}><ArrowDown size={14}/></Button>
              <Button size="sm" variant="ghost" aria-label={'移除钩子 '+(pos+1)} disabled={form.disabled}
                onClick={()=>{keys.current.splice(i,1);put(hooks.filter((_,n)=>n!==i));}}><Trash2 size={14}/></Button>
            </div></div>
          <div className={grid}>
            <Area title="语言"><Select aria-label={'脚本语言 '+(pos+1)} value={value(item.language)} disabled={form.disabled} onChange={e=>modify(i,'language',e.target.value)}>
              <option value="bash">Bash</option><option value="python">Python</option><option value="powershell">PowerShell</option>
            </Select></Area>
            <Area title="最长运行时间（秒）"><Input aria-label={'钩子超时 '+(pos+1)} aria-invalid={item.timeoutSec===''||!Number.isInteger(Number(item.timeoutSec))||Number(item.timeoutSec)<1||Number(item.timeoutSec)>600} type="number" min={1} max={600} value={String(item.timeoutSec??'')}
              disabled={form.disabled} onChange={e=>modify(i,'timeoutSec',number(e.target.value))}/>
              {item.timeoutSec===''?<p className="text-xs" style={red}>需要填写秒数</p>:
                !Number.isInteger(Number(item.timeoutSec))||Number(item.timeoutSec)<1||Number(item.timeoutSec)>600?<p className="text-xs" style={red}>需为 1–600 的整数</p>:
                  Number(item.timeoutSec)>120&&<p className="text-xs" style={quiet}>最长运行时间超过 120 秒</p>}
            </Area>
            {stage==='on_step'&&<Area title="每隔 N 步"><Input type="number" min={1} aria-label={'钩子间隔 '+(pos+1)} aria-invalid={item.everyNSteps===''||!Number.isInteger(Number(item.everyNSteps??100))||Number(item.everyNSteps??100)<1} disabled={form.disabled}
              value={String(item.everyNSteps??100)} onChange={e=>modify(i,'everyNSteps',number(e.target.value))}/>
              {item.everyNSteps===''?<p className="text-xs" style={red}>需要填写间隔步数</p>:
                (!Number.isInteger(Number(item.everyNSteps??100))||Number(item.everyNSteps??100)<1)&&<p className="text-xs" style={red}>需为正整数</p>}</Area>}
            <Area title="失败时"><Select disabled={form.disabled} aria-label={'失败处理 '+(pos+1)} value={value(item.onError)} onChange={e=>modify(i,'onError',e.target.value)}>
              <option value="warn">记录警告并继续</option><option value="abort">终止任务</option>
            </Select></Area>
          </div>
          {stage==='post_train'&&<fieldset className="flex flex-wrap items-center gap-3 text-xs">
            <legend className="text-xs font-medium mb-1" style={quiet}>触发状态</legend>
            {postStatuses.map(([code,label])=><label key={code} className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" disabled={form.disabled} checked={activePost.includes(code)}
                onChange={e=>togglePostOn(i,item,code,e.target.checked)}/>
              {label}
            </label>)}
          </fieldset>}
          <Textarea className={keyStyle} rows={8} aria-label={stages[stage]+'脚本 '+(pos+1)} spellCheck={false} disabled={form.disabled}
            value={value(item.script)} onChange={e=>modify(i,'script',e.target.value)}/>
          {outcome&&<div className="rounded-xl border p-3 space-y-1.5 text-xs" style={border} role="status">
            {outcome.error?<p style={red}>{outcome.error}</p>:<>
              <div className="flex items-center gap-2 flex-wrap">
                <Badge tone={outcome.ok?'success':'danger'}>{outcome.ok?(outcome.mode==='sandbox'?'隔离试跑通过':'语法通过'):'退出码 '+String(outcome.exitCode)}</Badge>
                {outcome.elapsedMs!==undefined&&<span style={quiet}>{outcome.elapsedMs} ms</span>}
              </div>
              {outcome.stdout&&<pre className={keyStyle+' whitespace-pre-wrap break-all'}>{outcome.stdout}</pre>}
              {outcome.stderr&&<pre className={keyStyle+' whitespace-pre-wrap break-all'} style={red}>{outcome.stderr}</pre>}
            </>}
          </div>}
        </div>;
      })}
    </Group>
    {trial&&<Modal open title="在本机隔离试跑" onClose={()=>review(undefined)}>
      <div className="space-y-3 text-sm">
        <p>使用 Windows 临时隔离环境和第 20 步样例事件。只运行所选钩子，最长 15 秒，限单进程。外部工具和第三方 Python 包不可用。</p>
        <pre className={keyStyle+' max-h-40 overflow-auto whitespace-pre-wrap break-words'}>{value(rows(trial.config.hooks)[trial.i]?.script)}</pre>
        {!trial.approved&&<p role="alert" style={red}>此配置尚未获得执行授权。可在启动核对页审阅并批准，在训练引擎页撤销。</p>}
        {trial.config!==form.sheet.config&&<p role="alert" style={red}>配置已变化，请重新核对。</p>}
        <div className="flex justify-end gap-2">
          <Button data-stelaxis-cancel onClick={()=>review(undefined)}>取消</Button>
          <Button variant="primary" disabled={!trial.approved||trial.config!==form.sheet.config||form.disabled}
            onClick={()=>{review(undefined);void runTest(trial.i,trial.key,'sandbox',trial.sha256);}}>运行所选钩子</Button>
        </div>
      </div>
    </Modal>}
    {form.mode==='script'&&<Group title="附加启动参数"><FieldGrid form={form} fields={[[ 'extraArgs','逐项参数','lines' ]]}/></Group>}
  </>;
}
