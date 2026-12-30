import { useEffect, useState } from 'react';
import { engine, post, type Form } from './state.js';
import type { Validation } from './request.js';

export function useParamValidation(form:Form,enabled:boolean){
  const {host,sheet:{config,settings}}=form;
  const hardware=settings.hardware;
  const [result,set]=useState<{config:Form['sheet']['config'];hardware:string;validation:Validation}>();
  useEffect(()=>{
    if(!enabled)return;
    const task=new AbortController();
    const timer=setTimeout(()=>{
      void host.fetchJson<Validation>(engine+'/validate',{...post({config,context:{hardware}}),signal:task.signal})
        .then(validation=>{if(!task.signal.aborted)set({config,hardware,validation});}).catch(()=>undefined);
    },250);
    return ()=>{clearTimeout(timer);task.abort();};
  },[host,config,hardware,enabled]);
  return result?.config===config&&result.hardware===hardware?result.validation:undefined;
}
