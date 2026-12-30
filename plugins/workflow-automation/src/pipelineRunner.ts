import type {PluginContext,RunRecord,TrainingHandoff} from '@stelaxis/plugin-sdk';
import type {WorkflowQueueItem} from './types.js';
import type {RunLifecycleDeps} from './runLifecycle.js';
import {checkedOutput,linkConfig} from './handoff.js';
import {object} from './queuePolicy.js';

export async function pushFinal(ctx:PluginContext,id:string|undefined,proof:TrainingHandoff){
  const ports=ctx.registry.listComfyWorkloads?.()??[ctx.registry.getComfyWorkload?.()].filter(port=>port!=null);
  if(!ports.length)throw new Error('请启用 ComfyUI');
  const entries=(await Promise.all(ports.map(async port=>(await port.listActiveInstances()).map(instance=>({port,instance}))))).flat();
  const hit=id?entries.find(entry=>entry.instance.instanceId===id):entries.length===1?entries[0]:null;
  if(!hit)throw new Error('未找到唯一的目标 ComfyUI 实例');
  const result=await hit.port.hotInstallAsset(hit.instance.instanceId,{kind:'lora',localPath:proof.weights.path,
    expectedSha256:proof.weights.sha256,onConflict:'skip'});
  if(!result.ok)throw new Error(result.conflict?'已保留同名文件，未覆盖':'推送未完成，权重保留在本机');
}
export async function completeStage(deps:RunLifecycleDeps,item:WorkflowQueueItem,run:RunRecord,
  finish:(row:WorkflowQueueItem)=>void){
  const pipeline=item.pipeline!;
  const stage=pipeline.stages[pipeline.index+1];
  const mode=stage?.handoffMode;
  const tail=!stage&&pipeline.pushFinalToComfy;
  let proof:TrainingHandoff|undefined;
  try{
    if(tail||mode&&mode!=='none'){
      proof=await checkedOutput(run,tail?'initWeightsPath':mode as TrainingHandoff['handoffMode'],deps.signal);
    }
  }catch{
    if(deps.signal?.aborted)return;
    const reason=(mode==='resumeStatePath'?'完整训练状态':'交付权重')+'缺失、已变化或与当前运行不符，已停在本阶段';
    deps.store.mutateItem(item.id,t=>{
      finish(t);t.status='failed';t.finishedAt=deps.now();t.lastError=reason;
    });
    deps.emitQueueUpdated();
    if(item.notifyOnFinish)await deps.notifier.notify({eventType:'job_failed',title:item.title,body:reason,level:'error'});
    return;
  }
  if(deps.signal?.aborted)return;
  const paused=deps.store.getState().paused;
  deps.store.mutateItem(item.id,t=>{
    finish(t);
    const p=t.pipeline!;
    const step=proof?.step??run.metrics.step??0;
    p.completed.push({runId:run.id,step,at:deps.now(),weight:proof?.weights.path});
    if(stage){
      p.index++;
      t.payload=linkConfig(stage.config,proof);
      t.handoff=proof;
      t.status=paused?'paused':'queued';t.relayCount=0;t.relayCheckpoint=null;
      t.lastError=null;t.latestCheckpointPath=null;t.verifiedCheckpoint=undefined;t.lastCheckpointStep=0;
      t.estimatedCu=typeof stage.config.estimatedCu==='number'?stage.config.estimatedCu:0;
      t.metrics={};t.scheduleAt=null;t.startedAt=null;
      t.priority=Math.max(...deps.store.listItems().map(v=>v.priority),0)+1;
    }else{
      t.status='completed';t.finishedAt=deps.now();t.lastError=null;
      if(tail)p.push='submitting';
    }
  });
  deps.store.resetRecentFailures();
  deps.emitQueueUpdated();
  if(stage)return;
  let failed=false;
  if(tail&&proof){
    try{
      if(!deps.ctx||deps.signal?.aborted)return;
      await pushFinal(deps.ctx,pipeline.comfyInstanceId,proof);
      if(deps.signal?.aborted)return;
      deps.store.mutateItem(item.id,t=>{t.pipeline!.push='done';});
    }catch(e){
      if(deps.signal?.aborted)return;
      failed=true;
      const detail=deps.notifier.redactSensitiveText(e instanceof Error?e.message:'服务未确认');
      deps.store.mutateItem(item.id,t=>{t.pipeline!.push='failed';t.pipeline!.pushError=detail;});
    }
    deps.emitQueueUpdated();
  }
  if(item.notifyOnFinish&&!deps.signal?.aborted)await deps.notifier.notify({eventType:'job_completed',
    title:'流水线已完成 · '+item.title,level:failed?'warning':'success',
    body:failed?'训练结果已保留，推送未完成':'已完成 '+pipeline.stages.length+' 个阶段'});
}

export function nextDispatchKey(t:WorkflowQueueItem){
  return t.id+(t.pipeline?':s'+t.pipeline.index:'')+(t.retryCount?':u'+t.retryCount:'')+':r'+t.relayCount;
}
export function resumableV3(item:WorkflowQueueItem,run:RunRecord){
  const metrics=object(run.metrics);
  return object(item.payload.extraConfig).stelaxisV3&&run.status==='failed'&&metrics.failureKind==='disconnect'&&
    metrics.relayEligible===true&&metrics.oomDetected!==true&&run.metrics.verifiedHandoff?.state;
}
