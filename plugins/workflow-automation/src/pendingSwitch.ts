import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { commitQueue } from './queuePersistence.js';

const switchSchema=z.object({from:z.string().min(1).max(128),target:z.string().min(1).max(128)}).strict();
export type PendingSwitch=z.infer<typeof switchSchema>;
type Records=Record<string,PendingSwitch>;

export function pendingSwitchJournal(dataDir: string | undefined){
  if(!dataDir)return undefined;
  const file=path.join(dataDir,'pending-account-switch.json');
  const read=():Records=>{
    try{return z.record(switchSchema).parse(JSON.parse(fs.readFileSync(file,'utf8')));}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {};throw new Error('账号切换记录无法核验');}
  };
  return {
    get:(providerId:string)=>{const entries=read();return Object.hasOwn(entries,providerId)?entries[providerId]:undefined;},
    set:(providerId:string,value:PendingSwitch|undefined)=>{
      const entries=read();
      if(value)Object.defineProperty(entries,providerId,{enumerable:true,configurable:true,writable:true,value});
      else delete entries[providerId];
      commitQueue(file,entries);
    },
  };
}
export type PendingSwitchJournal=ReturnType<typeof pendingSwitchJournal>;
