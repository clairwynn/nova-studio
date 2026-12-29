import type {WorkflowQueueStore} from './queueStore.js';
import {continuation,makePipeline,stageConfig} from './pipelineSchema.js';
import {buildQueueItem} from './queueSchema.js';
import {guardQueueData} from './queuePolicy.js';
import type {PersistedWorkflowState,WorkflowQueueItem} from './types.js';

export type ItemAction='up'|'down'|'pause'|'resume'|'retry'|'delete';
const done=(item:WorkflowQueueItem)=>['completed','failed','cancelled'].includes(item.status);
export const byPriority=(a:WorkflowQueueItem,b:WorkflowQueueItem)=>b.priority-a.priority||
  Number(b.status==='relay_pending')-Number(a.status==='relay_pending')||a.createdAt-b.createdAt||a.id.localeCompare(b.id);
function queued(item:WorkflowQueueItem,state:PersistedWorkflowState,now:number){
  item.status=state.paused?'paused':(item.scheduleAt??0)>now?'waiting_schedule':item.relayCheckpoint?'relay_pending':'queued';
  item.blockedReason=null;
}
export function applyItemAction(store:WorkflowQueueStore,id:string,action:ItemAction,now:number){
  return store.change(state=>{
    const item=state.items.find(i=>i.id===id);
    if(!item)throw new Error('队列任务不存在');
    if(item.pendingDispatchKey||item.activeRunId||['running','dispatching','cancelling'].includes(item.status))
      throw new Error('请先核对派发或等待运行结束');
    if(action==='delete'){
      state.items=state.items.filter(i=>i.id!==id);
      for(const b of state.batches)b.itemIds=b.itemIds.filter(k=>k!==id);
      state.batches=state.batches.filter(b=>b.itemIds.length);
      return;
    }
    if(action==='retry'){
      if(item.blockedReason&&['waiting_schedule','queued','relay_pending'].includes(item.status)){
        if(item.capacityRetries)item.scheduleAt=null;
        delete item.capacityRetries;
        queued(item,state,now);item.updatedAt=now;return;
      }
      if(!['failed','cancelled'].includes(item.status))throw new Error('只能重试失败或取消的任务');
      delete item.capacityRetries;
      item.retryCount=(item.retryCount??0)+1;
      item.relayCount=0;item.relayCheckpoint=null;
      item.userCancelled=false;item.cancelRequested=false;delete item.cancelRequestStatus;
      item.lastError=null;item.startedAt=null;item.finishedAt=null;
      item.metrics={};item.scheduleAt=null;item.manualPause=false;
      queued(item,state,now);
    }else if(done(item))throw new Error('这项任务已经结束');
    else if(action==='pause'){
      item.status='paused';item.manualPause=true;
    }else if(action==='resume'){
      if(item.status!=='paused'||state.paused)throw new Error('请先恢复队列');
      item.manualPause=false;queued(item,state,now);
    }else{
      const items=state.items.filter(i=>!done(i)&&!i.pendingDispatchKey&&!i.activeRunId).sort(byPriority);
      const idx=items.findIndex(i=>i.id===id),next=action==='up'?idx-1:idx+1;
      if(idx<0||!items[next])throw new Error('已经在队列边缘');
      items[idx]=items[next]!;items[next]=item;
      items.forEach((i,k)=>{i.priority=items.length-k;i.updatedAt=now;});
    }
    item.updatedAt=now;
  });
}
export function enqueuePipeline(store:WorkflowQueueStore,input:unknown,defaultAutoRelay:boolean,now:number){
  const {req,pipeline}=makePipeline(input);
  return store.change(state=>{
    const first=pipeline.stages[0]!.config;
    const item=buildQueueItem({kind:'train_single',title:req.title,payload:first,
      scheduleAt:req.scheduleAt,autoRelayOnDisconnect:req.autoRelayOnDisconnect,maxAutoRelays:req.maxAutoRelays,
      notifyOnFinish:req.notifyOnFinish,estimatedCu:typeof first.estimatedCu==='number'?first.estimatedCu:0},
      {paused:state.paused,now,defaultAutoRelay});
    item.kind='train_pipeline';item.pipeline=pipeline;
    state.items.push(item);
    return item.id;
  });
}
export function appendStage(store:WorkflowQueueStore,id:string,input:unknown){
  const stage=stageConfig(input);
  const item=store.mutateItem(id,row=>{
    if(!row.pipeline||row.pipeline.stages.length>=64||done(row)||row.cancelRequested)
      throw new Error('该流水线无法追加阶段');
    continuation(row.pipeline.stages.at(-1)!,stage);
    row.pipeline.stages.push(stage);
    guardQueueData(row.pipeline);
  });
  if(!item)throw new Error('找不到指定流水线');
  return item.id;
}
