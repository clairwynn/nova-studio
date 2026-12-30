import {configFor,guardQueueData,object} from './queuePolicy.js';
import type {GridExpandedItem,GridPreviewResult,GridSweepRequest} from './types.js';
type Choice=number|string|boolean;
const aliases:Record<string,string>={learningRate:'optimizer.lr',loraRank:'network.linearDim',
  rank:'network.linearDim',optimizer:'optimizer.type',scheduler:'scheduler.type'};
const realKey=(k:string)=>Object.hasOwn(aliases,k)?aliases[k]!:k;
const finite=(v:Choice):v is number=>typeof v==='number'&&Number.isFinite(v);
const optimizer=['adamw','adamw8bit','adam8bit','adafactor','prodigy','lion','came','dadapt_adam','dadapt_lion','adamw_schedulefree'];
const scheduler=['constant','constant_with_warmup','linear','cosine','cosine_with_restarts','polynomial','inverse_sqrt','rex','piecewise'];
function allowed(name:string,value:Choice,base:Record<string,unknown>){
  if(name==='optimizer.type')return optimizer.includes(String(value));
  if(name==='scheduler.type')return scheduler.includes(String(value));
  if(name==='network.type')return ['lora','locon','loha','lokr','dora','oft','boft','full'].includes(String(value));
  if(name==='diffusion.timestepSampling')return ['uniform','sigmoid','shift','flux_shift','weighted','linear','sigma','truncated_logit_normal','lognorm_blend'].includes(String(value));
  if(name==='resolution')return finite(value)&&Number.isInteger(value)&&value>=64&&value<=8192&&value%8===0;
  if(name==='seed')return finite(value)&&Number.isSafeInteger(value)&&value>=0;
  if(['steps','epochs','batchSize','gradAccum','network.linearDim','scheduler.numCycles'].includes(name))
    return finite(value)&&Number.isSafeInteger(value)&&value>0;
  if(['optimizer.lr','optimizer.unetLr','optimizer.textEncoderLr','network.linearAlpha','scheduler.power'].includes(name))
    return finite(value)&&value>0;
  if(['optimizer.weightDecay','optimizer.maxGradNorm','diffusion.noiseOffset'].includes(name))return finite(value)&&value>=0;
  if(['network.networkDropout','network.rankDropout','network.moduleDropout','scheduler.minLrRatio','scheduler.warmupRatio'].includes(name))
    return finite(value)&&value>=0&&value<=1;
  if(!/^(?:optimizer|network|scheduler|diffusion|bucketing|packOptions)\.[a-zA-Z][a-zA-Z0-9_]{0,80}$/.test(name))return false;
  const [group,key]=name.split('.') as [string,string];
  const ref=object(base[group])[key];
  if(typeof ref==='boolean')return typeof value==='boolean';
  return typeof ref==='number'&&finite(value)&&value>=0&&(!Number.isInteger(ref)||Number.isSafeInteger(value));
}
export function cartesian(req:GridSweepRequest){
  const v=configFor(req.baseJobSpec);
  if(v.mode!=='engine'||!v.modelPackId)throw new Error('自由维度需要一份有效的 V3 引擎配置');
  if(v.resumeStatePath||object(v.rawOverride).locked)throw new Error('完整续训或原文锁定无法更改对比参数');
  guardQueueData(req);
  const dimensions=Object.entries(req.axes.dimensions??{}).map(([k,values])=>[realKey(k),values] as const);
  if(req.axes.learningRates)dimensions.push(['optimizer.lr',req.axes.learningRates]);
  if(req.axes.loraRanks)dimensions.push(['network.linearDim',req.axes.loraRanks]);
  if(req.axes.stepsList)dimensions.push(['steps',req.axes.stepsList]);
  if(!dimensions.length||new Set(dimensions.map(([k])=>k)).size!==dimensions.length)
    throw new Error('请添加维度，每个参数只能出现一次');
  let count=1;
  for(const [key,values] of dimensions){
    if(new Set(values).size!==values.length||values.some(n=>!allowed(key,n,v)))throw new Error('对比字段或取值无效 · '+key);
    count*=values.length;
    if(count>Math.min(12,req.maxCombinations))throw new Error('组合数超出上限，每批最多 12 组');
  }
  let result:Record<string,Choice>[]=[{}];
  for(const [key,values] of dimensions)result=result.flatMap(row=>values.map(value=>({...row,[key]:value})));
  return result;
}
export function experiment(req:GridSweepRequest,batchName:string,batchId:string,limit?:number|null):GridPreviewResult{
  const groups=cartesian(req),base=configFor(req.baseJobSpec);
  const datasets=Array.isArray(base.datasets)?base.datasets.map(object):[];
  const size=(ds:Record<string,unknown>)=>{
    const value=Array.isArray(ds.resolution)?Number(ds.resolution[0]):1024;
    return Number.isFinite(value)&&value>0?value:1024;
  };
  const quote=req.estimatedCuPerJob??Number(req.baseJobSpec.estimatedCu);
  if(!Number.isFinite(quote)||quote<=0)throw new Error('请先估算基准任务 CU');
  const items:GridExpandedItem[]=groups.map((values,index)=>{
    const payload=structuredClone(req.baseJobSpec),cfg=configFor(payload);
    for(const [key,value] of Object.entries(values)){
      if(key==='resolution'){
        if(!Array.isArray(cfg.datasets)||!cfg.datasets.length)throw new Error('未选择对比数据集');
        const editable=cfg.datasets.filter((ds): ds is Record<string,unknown> => Boolean(ds)&&typeof ds==='object'&&!Array.isArray(ds)&&(ds as Record<string,unknown>).isReg!==true);
        if(!editable.length)throw new Error('没有可调整分辨率的训练数据集');
        for(const ds of editable)ds.resolution=[value];
      }else if(key.includes('.')){
        const [parent,field]=key.split('.') as [string,string];
        cfg[parent]={...object(cfg[parent]),[field]:value};
      }else cfg[key]=value;
    }
    const suffix=batchId.slice(-6)+'_'+String(index+1).padStart(2,'0');
    const title=batchName+' · '+String(index+1).padStart(2,'0');
    const jobName=String(base.jobName||'experiment').slice(0,44)+'_'+suffix;
    const steps=Number(cfg.steps??2000),learningRate=Number(object(cfg.optimizer).lr??1e-4);
    const loraRank=Number(object(cfg.network).linearDim??32);
    if(cfg.horizonMode==='epochs'&&values.steps!==undefined||cfg.horizonMode!=='epochs'&&values.epochs!==undefined)
      throw new Error('训练长度维度须与基础配置的计数方式一致');
    const ratio=(k:string)=>Number(cfg[k]??1)/Math.max(1,Number(base[k]??1));
    const resolution=values.resolution;
    const basePixels=datasets.reduce((sum,ds)=>sum+size(ds)**2,0);
    const pixelScale=typeof resolution==='number'&&basePixels>0?
      datasets.reduce((sum,ds)=>sum+(ds.isReg===true?size(ds):resolution)**2,0)/basePixels:1;
    const cost=quote*pixelScale*(cfg.horizonMode==='epochs'?ratio('epochs'):ratio('steps')*ratio('batchSize')*ratio('gradAccum'));
    if(!Number.isFinite(cost)||cost<=0)throw new Error('组合 CU 无法估算');
    const estimatedCu=Math.ceil(cost*10000)/10000;
    cfg.jobName=jobName;
    Object.assign(payload,{jobName,steps,learningRate,loraRank,batchSize:cfg.batchSize,gradAccum:cfg.gradAccum,
      gridBatchId:batchId,gridIndex:index,gridTitle:title,estimatedCu,...(values.resolution?{resolution:values.resolution}:{})});
    return {index,title,steps,learningRate,loraRank,estimatedCu,values,payload};
  });
  const estimatedTotalCu=Number(items.reduce((s,i)=>s+i.estimatedCu,0).toFixed(4));
  const budget=Math.min(req.maxTotalCuBudget??Infinity,limit??Infinity);
  const maxTotalCuBudget=Number.isFinite(budget)?Math.max(0,budget):null;
  return {batchId,batchName,totalCombinations:groups.length,effectiveMaxCombinations:req.maxCombinations,items,
    estimatedTotalCu,maxTotalCuBudget,exceedsCuBudget:maxTotalCuBudget!==null&&estimatedTotalCu>maxTotalCuBudget};
}
