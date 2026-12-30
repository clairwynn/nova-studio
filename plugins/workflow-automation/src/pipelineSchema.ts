import {z} from 'zod';
import {guardQueueData,configFor,object} from './queuePolicy.js';
const title=z.string().trim().min(1).max(120);
export const Stage=z.object({
  title,config:z.record(z.unknown()),
  handoffMode:z.enum(['initWeightsPath','resumeStatePath','none']).default('initWeightsPath'),
}).strict();
export const NewPipeline=z.object({
  title,stages:z.array(Stage).min(1).max(64),notifyOnFinish:z.boolean().default(true),
  pushFinalToComfy:z.boolean().default(false),comfyInstanceId:z.string().trim().min(1).max(120).optional(),
  scheduleAt:z.number().safe().int().positive().nullable().optional(),
  autoRelayOnDisconnect:z.boolean().optional(),maxAutoRelays:z.number().int().min(0).max(3).optional(),
}).strict();
export const PipelineSchema=z.object({
  stages:z.array(Stage).min(1).max(64),index:z.number().int().min(0),
  completed:z.array(z.object({runId:z.string(),step:z.number().int(),at:z.number(),weight:z.string().optional()})),
  pushFinalToComfy:z.boolean(),comfyInstanceId:z.string().optional(),
  push:z.enum(['submitting','done','failed']).optional(),pushError:z.string().optional(),
}).refine(p=>p.index<p.stages.length&&p.completed.length<=p.index+1);
export type Pipeline=z.infer<typeof PipelineSchema>;

export function stageConfig(value:unknown,first=false){
  const stage=structuredClone(Stage.parse(value));
  guardQueueData(stage);
  const input=stage.config;
  let v=configFor(input);
  if(!v.mode&&input.mode==='engine'){
    v=input;
    const ds=object(Array.isArray(v.datasets)?v.datasets[0]:null);
    stage.config={
      ...input,
      datasetId:typeof input.datasetId==='string'&&input.datasetId.trim()?input.datasetId:ds.id,
      extraConfig:{...object(input.extraConfig),stelaxisV3:v},
    };
  }
  if(v.mode!=='engine'||typeof v.modelPackId!=='string'||!v.modelPackId||
    typeof stage.config.datasetId!=='string'||!stage.config.datasetId.trim())
    throw new Error('请选择包含模型包和托管数据集的 V3 训练配置');
  if((v.resumeStatePath||v.initWeightsPath||stage.config.resumeCheckpointPath)&&!first)
    throw new Error('非首阶段请使用阶段间传递方式，不要额外指定断点');
  if(!first&&stage.handoffMode!=='none'&&object(v.rawOverride).locked)
    throw new Error('原文锁定的阶段不能注入权重或状态，请在训练页核对源码');
  if(object(stage.config.extraConfig).stelaxisHandoff)throw new Error('阶段来源证明由队列生成');
  stage.config.engineId='stelaxis.training-engine';
  stage.config.profileId=v.modelPackId;
  stage.config.jobName=v.jobName||stage.title;
  if(first)stage.handoffMode='none';
  return stage;
}
function canonical(v:unknown):unknown{
  if(Array.isArray(v))return v.map(canonical);
  if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)
    .map(([k,a])=>[k,canonical(a)]));
  return v;
}
export function continuation(from:Pipeline['stages'][number],to:Pipeline['stages'][number]){
  if(to.handoffMode!=='resumeStatePath')return;
  const prior=configFor(from.config),next=configFor(to.config);
  const field=prior.horizonMode==='epochs'?'epochs':'steps';
  const n=(v:Record<string,unknown>)=>Number(v[field]??(field==='epochs'?10:2000));
  if(!Number.isSafeInteger(n(next))||n(next)<=n(prior))
    throw new Error('完整续训的目标'+(field==='epochs'?'轮数':'步数')+'须大于上阶段的 '+n(prior));
  if(object(prior.saving).saveStateOnEnd===false)throw new Error('上一阶段未启用完训状态保存');
  for(const k of ['modelPackId','datasets','network','optimizer','scheduler','gradAccum','batchSize','seed',
    'deterministic','diffusion','packOptions','horizonMode','bucketing','triggerWord']){
    if(JSON.stringify(canonical(prior[k]))!==JSON.stringify(canonical(next[k])))
      throw new Error('完整状态不兼容 · '+k+' 已变化。切换参数或数据集时可仅传递权重。');
  }
}
export function makePipeline(input:unknown){
  const req=NewPipeline.parse(input);
  guardQueueData(req);
  const pipeline:Pipeline={stages:req.stages.map((s,i)=>stageConfig(s,i===0)),index:0,completed:[],
    pushFinalToComfy:req.pushFinalToComfy,comfyInstanceId:req.comfyInstanceId};
  pipeline.stages.slice(1).forEach((stage,i)=>continuation(pipeline.stages[i]!,stage));
  return {req,pipeline};
}
