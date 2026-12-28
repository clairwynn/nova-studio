import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {PersistedStateSchema,createInitialState} from './queueSchema.js';
import {guardQueueData} from './queuePolicy.js';
import type {PersistedWorkflowState} from './types.js';

export function restoreQueue(file:string,now:number,recover:boolean){
  if(recover)fs.mkdirSync(path.dirname(file),{recursive:true});
  if(!fs.existsSync(file))return createInitialState(now);
  if(fs.lstatSync(file).isSymbolicLink())throw new Error('任务队列文件不能是链接');
  try{
    const data=PersistedStateSchema.parse(JSON.parse(fs.readFileSync(file,'utf8')));
    for(const row of data.items){
      guardQueueData([row.title,row.payload,row.pipeline]);
      if((row.kind==='train_pipeline')!==!!row.pipeline)throw new Error('阶段记录缺失');
    }
    return data;
  }catch{
    if(recover)fs.renameSync(file,file+'.corrupt.'+now+'-'+randomUUID());
    const empty=createInitialState(now);
    empty.paused=true;
    empty.pauseReason='队列文件无法读取，已保留原件，请核对运行任务后恢复';
    return empty;
  }
}

export function commitQueue(file:string,state:PersistedWorkflowState){
  const data=JSON.stringify(state,null,2)+'\n';
  const tmp=file+'.'+randomUUID()+'.tmp';
  fs.mkdirSync(path.dirname(file),{recursive:true});
  try{
    fs.writeFileSync(tmp,data,{flag:'wx',flush:true,mode:0o600});
    fs.renameSync(tmp,file);
  }catch(e){
    try{fs.rmSync(tmp,{force:true});}catch{/* Retain the committed file. */}
    throw e;
  }
  return data;
}
