import React, { useEffect, useRef, useState } from 'react';
import { engine, failure, obj, post, studio, value, workflowId, type Data, type Form } from './state.js';
import { requestFor, targetFor, type Check, type Intent, type Preview, type Validation } from './request.js';
import { hardwareIssue, type DeviceState } from './HardwareStep.js';
import { tierVram } from './VramBudgetBar.js';
import type { RunRecord } from '@stelaxis/plugin-sdk';

export function scriptEntryIssue(cfg:Data){
  if(cfg.mode!=='script')return '';
  const s=obj(cfg.scriptMode), env=obj(s.env), cmd=value(s.launchCommand);
  if(!['diffusers-entrypoint','kohya-entrypoint'].includes(value(s.templateId)))return '';
  const missing=[
    /\$(?:\{)?TRAIN_ENTRYPOINT\b/.test(cmd)&&!value(env.TRAIN_ENTRYPOINT).trim()?'TRAIN_ENTRYPOINT':'',
    /\$(?:\{)?BASE_MODEL\b/.test(cmd)&&!value(env.BASE_MODEL).trim()?'BASE_MODEL':'',
  ].filter(Boolean);
  return missing.length?'请在自定义脚本页填写 '+missing.join(' 和 '):'';
}

interface Result {
  key:string;
  validation?:Validation;
  error?:string;
  checks?:Check[];
  review?:boolean;
  request?:Data;
  report?:Preview;
}
interface Start {
  run?:RunRecord; accepted?:boolean; error?:string;
}
export type Preflight = ReturnType<typeof usePreflight>;
export function usePreflight(form:Form, device:DeviceState, enabled:boolean, pausedRunId:string|undefined,
  selected:(id:string)=>void, flush:()=>Promise<void>){
  const {host,sheet,catalog}=form;
  const [result,set]=useState<Result>();
  const [revision,retry]=useState(0);
  const [allowed,accept]=useState('');
  const [confirm,ask]=useState<Intent>();
  const [busy,wait]=useState(false);
  const [error,report]=useState('');
  const active=useRef(false);
  const sameRequest=useRef<{key:string;id:string}|undefined>(undefined);
  const session=device.info?.sessions.find(s=>s.id===sheet.settings.reuseSession);
  const availableVramGb=session?.vram?session.vram/1024:tierVram[sheet.settings.hardware];
  const datasetStatus=Object.fromEntries(catalog.albums.filter(a=>a.provider===sheet.settings.datasetProviderId).map(a=>
    [a.id,{exists:!a.broken,validFiles:form.mode==='script'?a.images+a.videos:a.images}]));
  const hwIssue=hardwareIssue(form,device);
  const params=requestFor(form,device,sheet.config,pausedRunId);
  const key=JSON.stringify([params,revision,allowed,device.info?.usable,device.info?.stale,hwIssue,availableVramGb,datasetStatus,catalog.engine]);
  const usable=result?.key===key?result:undefined;
  useEffect(()=>{
    if(!enabled) {set(undefined);ask(undefined);report('');return;}
    const task=new AbortController();
    const signal=task.signal;
    const call=<T,>(path:string,data:unknown)=>host.fetchJson<T>(path,{...post(data),signal});
    async function check(){
      let validation:Validation|undefined, request:Data|undefined;
      try{
        validation=await call<Validation>(engine+'/validate',{config:sheet.config,context:{
          hardware:sheet.settings.hardware,availableVramGb,datasetStatus,pauseEnabled:form.mode==='engine',
          relayEnabled:sheet.settings.autoRelayOnDisconnect,
        }});
        if(signal.aborted)return;
        if(!validation.ok||!validation.config){
          const item=validation.errors[0];
          set({key,validation,error:item?item.field+' · '+item.fact:'训练配置无效'});return;
        }
        const cfg=validation.config;
        if(cfg.mode==='engine'&&(!sheet.settings.evidence||sheet.settings.evidence.modelPackId!==cfg.modelPackId)){
          set({key,validation,error:'请在训练参数页检查模型并确认来源'});return;
        }
        if(cfg.initWeightsPath&&!sheet.settings.initSha256&&!sheet.settings.handoff){
          set({key,validation,error:'请先核对初始权重文件'});return;
        }
        const review=validation.executionReview;
        if(review?.required&&review.sha256!==allowed){
          set({key,validation,review:true,error:'请核对本次任务的可执行内容'});return;
        }
        const scriptProblem=scriptEntryIssue(cfg);
        if(scriptProblem){set({key,validation,error:scriptProblem});return;}
        request=requestFor(form,device,cfg,pausedRunId);
        if(device.busy&&!device.info)return;
        if(hwIssue){set({key,validation,error:hwIssue});return;}
        const response=await call<Preview>(studio+'/v3/preflight',request);
        if(signal.aborted)return;
        if(!response.ok||!response.accountId)throw new Error('预检没有返回可核准的账号');
        set({key,validation,request,report:response,checks:response.checks});
      }catch(e){
        if(signal.aborted)return;
        const body=obj(obj(e).payload);
        set({key,validation,request,error:failure(e),checks:Array.isArray(body.checks)?body.checks:[]});
      }
    }
    report('');ask(undefined);
    const start=setTimeout(()=>{void check();},180);
    return ()=>{clearTimeout(start);task.abort();};
  },[key,enabled,host,!!device.info,device.busy&&!device.info,device.busy?'':hwIssue]);

  const authorize=async()=>{
    const review=usable?.validation?.executionReview;
    if(!review?.required||active.current)return;
    active.current=true;wait(true);report('');
    try{
      const ack=await host.fetchJson<{sha256:string}>(engine+'/execution-confirm',post({
        config:usable?.validation?.config,sha256:review.sha256,accepted:true,
      }));
      if(ack.sha256!==review.sha256)throw new Error('确认内容与当前配置不一致');
      accept(ack.sha256);
    }catch(e){report(failure(e));}finally{active.current=false;wait(false);}
  };
  const block=!enabled?'':!usable?'正在检查':usable.error||hwIssue||(!usable.report?.ok?'尚未通过检查':'');
  const submit=async(intent:Intent,confirmed=false)=>{
    if(!usable?.request||!usable.report||block||active.current)return;
    if(usable.report.risks.length&&!confirmed){ask(intent);return;}
    active.current=true;wait(true);report('');ask(undefined);
    const request={...usable.request,acceptedRiskId:usable.report.riskId,expectedAccountId:usable.report.accountId};
    try{
      await flush();
      if(intent!=='start'){
        const item=usable.request;
        if(!item.datasetId||!item.datasetProviderId)throw new Error('队列需要已登记的相册，本机目录可直接启动');
        if(!host.isPluginActive?.(workflowId))throw new Error('任务队列插件未启用');
        const pack=catalog.packs.find(p=>p.id===item.profileId);
        host.navigate('/p/'+workflowId,{kind:'trainer.workflow-draft',payload:{
          mode:intent,draft:request,estimatedCu:usable.report.estimatedCu,autoRelayOnDisconnect:item.autoRelayOnDisconnect===true,
          engineLabel:form.mode==='script'?'自定义脚本':'训练引擎',profileLabel:pack?.name??'自定义脚本',
        }});
        return;
      }
      if(sameRequest.current?.key!==key)sameRequest.current={key,id:crypto.randomUUID()};
      const result=pausedRunId?
        await host.fetchJson<Start>(studio+'/v3/runs/'+encodeURIComponent(pausedRunId)+'/resume',post({target:targetFor(request)})):
        await host.fetchJson<Start>(studio+'/start',post({...request,_idempotencyKey:sameRequest.current.id}));
      const runId=result.run?.id||(result.accepted?pausedRunId:undefined);
      if(!runId)throw new Error(result.error||'任务未被受理');
      sameRequest.current=undefined;
      selected(runId);
    }catch(e){report(failure(e));}
    finally{active.current=false;wait(false);}
  };
  return {result:usable,block,busy,error,confirm,submit,authorize,cancel:()=>ask(undefined),
    refresh:()=>{accept('');retry(i=>i+1);device.refresh();}};
}
