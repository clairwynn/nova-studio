import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {TrainStateManifestSchema,TrainingHandoffSchema,VerifiedHandoffSchema,type PluginContext,type RunRecord,type TrainingHandoff} from '@stelaxis/plugin-sdk';
import type {WorkflowQueueItem} from './types.js';
import {configFor,object} from './queuePolicy.js';

function real(local:string,dir=false){
  const stat=fs.lstatSync(local);
  if(!path.isAbsolute(local)||path.resolve(local)!==fs.realpathSync.native(local)||stat.isSymbolicLink()||
    (dir?!stat.isDirectory():!stat.isFile()||stat.nlink!==1))throw new Error('交接路径须指向本机独立文件');
  return stat;
}
async function verifyFile(file:string,sha:string,signal?:AbortSignal,size?:number){
  const stat=real(file);
  if(!stat.size||size!==undefined&&stat.size!==size)throw new Error('交接文件大小发生变化');
  const h=createHash('sha256');
  for await(const chunk of fs.createReadStream(file,{signal}))h.update(chunk);
  const after=real(file);
  if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||h.digest('hex')!==sha)
    throw new Error('交接文件的 SHA-256 与训练记录不一致');
}
export async function verifyHandoff(input:TrainingHandoff,run:RunRecord|null|undefined,signal?:AbortSignal){
  const proof=TrainingHandoffSchema.parse(input);
  if(!run||run.kind!=='train'||run.id!==proof.runId||run.legacyReadOnly||
    !['completed','paused','failed'].includes(run.status))throw new Error('找不到对应训练轮次');
  const actual=VerifiedHandoffSchema.parse(run.metrics.verifiedHandoff);
  if(JSON.stringify(actual)!==JSON.stringify(VerifiedHandoffSchema.parse({
    step:proof.step,weights:proof.weights,...(proof.state?{state:proof.state}:{})})))throw new Error('断点与训练轮次不符');
  if(!/\.safetensors$/i.test(actual.weights.path))throw new Error('交接权重格式无效');
  await verifyFile(actual.weights.path,actual.weights.sha256,signal,actual.weights.size);
  if(proof.handoffMode==='resumeStatePath'){
    const state=actual.state;
    if(!state)throw new Error('前一阶段没有完整状态，无法续训');
    real(state.path,true);
    const manifest=path.join(state.path,'state_manifest.json');
    if(real(manifest).size>65536)throw new Error('状态清单过大');
    const raw=fs.readFileSync(manifest);
    if(createHash('sha256').update(raw).digest('hex')!==state.manifestSha256)throw new Error('状态清单已变化');
    const data=TrainStateManifestSchema.parse(JSON.parse(raw.toString('utf8')));
    if(data.checkpoint.name!==path.basename(actual.weights.path)||data.checkpoint.sha256!==actual.weights.sha256)
      throw new Error('状态清单与交接权重不匹配');
    if(data.step!==proof.step||fs.readdirSync(state.path).length!==3)throw new Error('完整状态的步数或文件集合不符');
    for(const [name,entry] of Object.entries(data.files))await verifyFile(path.join(state.path,name),entry.sha256,signal,entry.size);
  }
  return proof;
}
export async function checkedOutput(run:RunRecord,mode:TrainingHandoff['handoffMode'],signal?:AbortSignal){
  const data=VerifiedHandoffSchema.safeParse(run.metrics.verifiedHandoff);
  if(!data.success)throw new Error('本阶段尚无已验证的产物');
  if(mode==='resumeStatePath'&&!data.data.state)throw new Error('只有权重，缺少完整续训状态');
  return verifyHandoff({...data.data,runId:run.id,handoffMode:mode},run,signal);
}
export function linkConfig(source:Record<string,unknown>,proof?:TrainingHandoff){
  const target=structuredClone(source),extra=object(target.extraConfig),v=configFor(target);
  delete target.resumeCheckpointPath;
  delete extra.stelaxisHandoff;
  v.initWeightsPath='';v.resumeStatePath='';
  if(proof){
    const location=proof.handoffMode==='initWeightsPath'?proof.weights.path:proof.state!.path;
    v[proof.handoffMode]=location;
    extra.stelaxisHandoff=proof;
  }
  return target;
}
export async function checkIncoming(ctx:PluginContext,item:WorkflowQueueItem,signal?:AbortSignal){
  const given=object(item.payload.extraConfig).stelaxisHandoff;
  if(!item.handoff&&!given)return;
  const stored=TrainingHandoffSchema.parse(given);
  if(!item.handoff||JSON.stringify(stored)!==JSON.stringify(TrainingHandoffSchema.parse(item.handoff)))
    throw new Error('运行来源和队列记录不一致');
  await verifyHandoff(stored,ctx.runs.getRun(stored.runId),signal);
}
