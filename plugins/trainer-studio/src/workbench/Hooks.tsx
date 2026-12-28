import React, { useState } from 'react';
import { Badge, Button, Input, Select, Tabs, Textarea } from '@stelaxis/ui';
import { Plus, Trash2 } from 'lucide-react';
import { Area, FieldGrid, Group, grid, keyStyle, quiet } from './Controls.js';
import { rows, value, type Data, type Form } from './state.js';

const stages:Record<string,string>={pre_install:'安装前',pre_train:'训练前',on_step:'训练步',on_save:'保存时',on_sample:'出图时',post_train:'训练后'};
export function Hooks({form}:{form:Form}){
  const [stage,choose]=useState('pre_train');
  const hooks=rows(form.sheet.config.hooks);
  const entries=hooks.map((item,i)=>({item,i})).filter(row=>row.item.stage===stage);
  const put=(next:Data[])=>form.set('hooks',next);
  const modify=(i:number,key:string,v:unknown)=>put(hooks.map((row,n)=>n===i?{...row,[key]:v}:row));
  return <>
    <Group title="脚本钩子" action={<Button size="sm" disabled={form.disabled} onClick={()=>put([...hooks,{
      stage,script:'',language:'bash',onError:'warn',timeoutSec:120,...(stage==='on_step'?{everyNSteps:100}:{}),
    }])}><Plus size={14}/>添加钩子</Button>}>
      <Tabs options={Object.entries(stages).map(([id,label])=>{
        const n=hooks.filter(item=>item.stage===id).length;
        return {value:id,label:n?label+' · '+n:label};
      })} value={stage} onChange={choose} className="flex-wrap"/>
      {!entries.length&&<p className="text-xs" style={quiet}>此节点未配置脚本</p>}
      {entries.map(({item,i},pos)=><div key={i} className="space-y-3">
        <div className="flex justify-between items-center"><Badge>{stage} · {pos+1}</Badge>
          <Button size="sm" variant="ghost" disabled={form.disabled} onClick={()=>put(hooks.filter((_,n)=>n!==i))}><Trash2 size={14}/>移除</Button></div>
        <div className={grid}>
          <Area title="语言"><Select aria-label="脚本语言" value={value(item.language)} disabled={form.disabled} onChange={e=>modify(i,'language',e.target.value)}>
            <option value="bash">Bash</option><option value="python">Python</option>
          </Select></Area>
          <Area title="最长运行时间（秒）"><Input aria-label="钩子超时" type="number" min={1} max={600} value={Number(item.timeoutSec)}
            disabled={form.disabled} onChange={e=>modify(i,'timeoutSec',Number(e.target.value))}/></Area>
          {stage==='on_step'&&<Area title="每隔 N 步"><Input type="number" min={1} aria-label="钩子间隔" disabled={form.disabled}
            value={Number(item.everyNSteps??100)} onChange={e=>modify(i,'everyNSteps',Number(e.target.value))}/></Area>}
          <Area title="失败时"><Select disabled={form.disabled} aria-label="失败处理" value={value(item.onError)} onChange={e=>modify(i,'onError',e.target.value)}>
            <option value="warn">记录警告并继续</option><option value="abort">终止任务</option>
          </Select></Area>
        </div>
        <Textarea className={keyStyle} rows={8} aria-label={stages[stage]+'脚本'} spellCheck={false} disabled={form.disabled}
          value={value(item.script)} onChange={e=>modify(i,'script',e.target.value)}/>
      </div>)}
    </Group>
    {form.mode==='script'&&<Group title="附加启动参数"><FieldGrid form={form} fields={[[ 'extraArgs','逐项参数','lines' ]]}/></Group>}
  </>;
}
