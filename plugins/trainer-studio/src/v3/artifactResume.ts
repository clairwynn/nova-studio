import path from 'node:path';
import { TrainingHandoffSchema,type PluginContext,type RunRecord,type TrainingHandoff } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { verifyLocal, verifiedState } from './checkpoints.js';
import { record, text } from './compute.js';

export const ArtifactId=z.string().regex(/^[a-f0-9]{64}$/u);
const sha=z.string().regex(/^[a-f0-9]{64}$/u);
const absolute=z.string().max(2200).refine(p=>path.isAbsolute(p)&&!(/^[\\/]{2}/u.test(p))&&!/\p{Cc}/u.test(p)&&!p.split(/[\\/]/u).includes('..'));
const request=z.object({id:ArtifactId,path:absolute,sha256:sha,resumeStatePath:absolute,modelPackId:z.string().min(1).max(96).optional()}).strict();
const receipt=z.object({schemaVersion:z.literal(3),runId:z.string().min(1).max(160),modelPackId:z.string().optional(),
  artifacts:z.array(z.object({file:z.string(),sha256:sha,bytes:z.number().int().safe().positive()})).max(10000)});
type Receipt=z.infer<typeof receipt>;
type RegistryInput=z.infer<typeof request>;
const equal=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
function receiptPath(output:string,target:string){
  const rel=path.relative(output,target);
  return rel&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel)?rel.split(path.sep).join('/'):undefined;
}

export function bindArtifactHandoff(run:RunRecord,proof:Receipt,input:RegistryInput):TrainingHandoff{
  const current=run.metrics.verifiedHandoff;
  const cfg=record(record(run.config.extraConfig).stelaxisV3);
  const pack=text(cfg.modelPackId);
  const output=run.metrics.localOutputPath;
  if(run.id!==proof.runId||run.engineId!=='stelaxis.training-engine'||run.kind!=='train'||run.legacyReadOnly||
      !['completed','stopped','failed','paused'].includes(run.status)||!current?.state||
      cfg.mode!=='engine'||!pack||input.modelPackId&&input.modelPackId!==pack||proof.modelPackId&&proof.modelPackId!==pack){
    throw new Error('成品的来源任务或模型包与当前记录不一致');
  }
  const weight=path.resolve(input.path),state=path.resolve(input.resumeStatePath);
  if(input.sha256!==current.weights.sha256||!equal(path.basename(current.weights.path),path.basename(weight))){
    throw new Error('成品权重与完整断点不匹配');
  }
  const targets=proof.artifacts;
  const weightRel=output?receiptPath(output,weight):undefined;
  const stateManifestRel=output?receiptPath(output,path.join(state,'state_manifest.json')):undefined;
  if(!equal(weight,path.resolve(current.weights.path))&&(!weightRel||!targets.some(item=>
    equal(item.file,weightRel)&&item.sha256===current.weights.sha256&&item.bytes===current.weights.size))){
    throw new Error('成品权重不在该任务已核实的清单内');
  }
  if(!equal(state,path.resolve(current.state.path))&&(!stateManifestRel||!targets.some(item=>
    equal(item.file,stateManifestRel)&&item.sha256===current.state?.manifestSha256))){
    throw new Error('指定的状态目录与断点清单不一致');
  }
  return TrainingHandoffSchema.parse({runId:run.id,handoffMode:'resumeStatePath',step:current.step,
    weights:{...current.weights,path:weight},state:{...current.state,path:state}});
}

export async function verifyArtifactHandoff(ctx:PluginContext,input:RegistryInput,signal:AbortSignal){
  signal.throwIfAborted();
  const storage=ctx.registry.getStorageProvider();
  if(!storage?.readArtifactManifest)throw new Error('存储插件无法复核该成品');
  const proof=receipt.parse(await storage.readArtifactManifest(input.id));
  signal.throwIfAborted();
  const run=ctx.runs.getRun(proof.runId);
  if(!run||run.pluginId!==ctx.pluginId)throw new Error('找不到成品的来源任务');
  const h=bindArtifactHandoff(run,proof,input);
  await verifyLocal(h.weights.path,signal,h.weights.sha256,h.weights.size);
  const {files}=await verifiedState(h,signal);
  const latest=ctx.runs.getRun(run.id);
  if(ctx.registry.getStorageProvider(storage.id)!==storage||
     !latest||latest.pluginId!==ctx.pluginId||
     JSON.stringify(bindArtifactHandoff(latest,proof,input))!==JSON.stringify(h)){
    throw new Error('模型存储或断点在校验期间发生变化');
  }
  // The export authenticates the handoff but is not part of the three-file resume directory.
  return {h,files};
}

export function registerArtifactResume(ctx:PluginContext){
  ctx.registerRoute({method:'POST',path:'/v3/artifact-resume',async handler(req){
    const parsed=request.safeParse(req.body);
    if(!parsed.success)return {status:400,body:{error:'产物续训字段无效'}};
    try{
      const result=await verifyArtifactHandoff(ctx,parsed.data,req.signal);
      return {body:{runId:result.h.runId,handoff:result.h}};
    }catch{ return {status:409,body:{error:'无法复核这份完整断点。请在成品库刷新该产物后重试。'}}; }
  }});
}
