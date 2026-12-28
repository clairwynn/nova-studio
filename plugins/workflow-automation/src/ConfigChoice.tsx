import React from 'react';
import {Button,Select} from '@stelaxis/ui';
import type {PluginClientHost} from '@stelaxis/plugin-sdk';
import type {TrainerDraft} from './trainerDraft.js';
import type {WorkflowStateSnapshot} from './types.js';
import {configFor,object} from './queuePolicy.js';
import type {Act} from './QueueCards.js';

export type Choice={id:string;label:string;payload:Record<string,unknown>;quote:number};
export type ComposerProps={host:PluginClientHost;state:WorkflowStateSnapshot;busy:boolean;act:Act;choices:Choice[];close:()=>void};
export function choicesFor(state:WorkflowStateSnapshot,draft?:TrainerDraft|null){
  const rows:Choice[]=[];
  const add=(id:string,label:string,original:Record<string,unknown>,quote:number)=>{
    const payload=structuredClone(original);
    const v=configFor(payload),extra=object(payload.extraConfig);
    if(v.mode!=='engine'||payload.engineId!=='stelaxis.training-engine')return;
    if(extra.stelaxisHandoff){
      delete extra.stelaxisHandoff;delete payload.resumeCheckpointPath;
      v.resumeStatePath='';v.initWeightsPath='';
    }
    rows.push({id,label,payload,quote});
  };
  if(draft)add('new','当前训练 · '+draft.draft.jobName,draft.draft,draft.estimatedCu??0);
  for(const row of state.items.slice().reverse()){
    if(row.pipeline)row.pipeline.stages.forEach((step,n)=>add(row.id+'-'+n,row.title+' · '+step.title,step.config,Number(step.config.estimatedCu??0)));
    else add(row.id,row.title,row.payload,row.estimatedCu);
  }
  return rows;
}
export function ConfigChoice({choices,host,id,select}:{choices:Choice[];host:PluginClientHost;id:string;select:(id:string)=>void}){
  return <div className="space-y-2 text-xs">
    <div className="flex justify-between items-center gap-2">
      <span>基础训练配置</span>
      <Button variant="ghost" size="sm" onClick={()=>host.navigate('/p/stelaxis.trainer-studio')}>前往训练</Button>
    </div>
    {!choices.length?<p>请先在训练页配置模型和数据集，再从第 4 步加入这里。</p>:
      <Select aria-label="基础训练配置" value={id} onChange={e=>select(e.target.value)}>
        {choices.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
      </Select>}
  </div>;
}
