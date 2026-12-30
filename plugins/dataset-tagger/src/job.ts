import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DatasetMedia, DatasetProvider, PluginContext } from '@stelaxis/plugin-sdk';
import { backends, type Profile, profiles } from './settings.js';
import { createLocalRuntime, frames } from './local.js';
import { complete } from './transport.js';

const file=z.string().min(1).max(2048);
const endpoint=z.string().max(2048).optional();
export const Start=z.object({
  backendId:z.enum(backends),datasetId:file,scope:z.enum(['missing','selected','all']),
  selectedFiles:z.array(file).min(1).max(20000).optional(),mode:z.enum(['tags','natural','hybrid','video_frames']),
  overwriteMode:z.enum(['skip','append','overwrite']),triggerPrefix:z.string().trim().max(250).optional(),
  confirmedEndpoint:endpoint,hybridStrategy:z.enum(['parallel','combined']).default('parallel'),
}).strict().refine(r=>r.scope!=='selected'||!!r.selectedFiles);
export const Rewrite=z.object({backendId:z.enum(backends),text:z.string().trim().min(1).max(24000),
  maxLength:z.number().int().min(1).max(24000).optional(),stylePrompt:z.string().trim().max(600).optional(),
  confirmedEndpoint:endpoint}).strict();

export interface TagProgress {
  jobId:string; datasetId:string; done:number; total:number; stage:'running'|'cancelled'|'completed'|'failed';
  failures:{file:string;reason:string}[];
  executionProvider?:string;
}

type Task=z.infer<typeof Start>;
const prompts={
  JoyCaption:'Use a fluent visual caption. Cover composition, lighting, setting and visible subjects.',
  'Qwen-VL':'准确描述画面主体、动作、位置、光色和背景。只写能看到的内容，返回一段自然语言。',
  ToriiGate:'Write a concise image caption. Describe subject attributes before scene and style. Do not invent names.',
};
const normalize=(v:string)=>v.trim().toLowerCase().replace(/\s+/g,'_');
export function filterTags(raw:string[],profile:Profile){
  const banned=new Set(profile.exclude.map(normalize));
  return [...new Set(raw.flatMap(s=>s.split(/[,，\n]/)).map(normalize)
    .filter(tag=>tag&&!banned.has(tag)))].join(', ');
}

async function generate(album:DatasetProvider,p:Profile,task:Task,item:DatasetMedia,signal:AbortSignal,
  local:ReturnType<typeof createLocalRuntime>, state:TagProgress){
  if(!item.captionEditable||item.corrupted||item.unpaired)throw new Error('素材损坏、未配对或标注只读');
  const id=task.datasetId, images:string[]=[];
  signal.throwIfAborted();
  let desc=prompts[p.template];
  if(item.kind==='video'){
    if('rangeError'in item&&item.rangeError)throw new Error('请先重新选取视频片段');
    if(!album.videoSource||!item.duration)throw new Error('缺少视频时长或未启用素材库');
    const src=await album.videoSource(id,item.filename,item.revision);
    images.push(...await frames(p,src,item.range??{start:0,end:item.duration},signal));
    desc+=' 依照帧顺序描述动作与镜头变化。';
  }else{
    const tags:string[]=[];
    for(const name of item.peer?[item.filename,item.peer]:[item.filename]){
      if(!album.readMedia)throw new Error('请启用素材库');
      const {bytes,mime}=await album.readMedia(id,name,item.revision);
      if(p.backendId==='wd14'){
        const result=await local.recognize(p,bytes,signal);
        tags.push(...result.tags);
        state.executionProvider=result.provider;
      }else{
        images.push('data:'+mime+';base64,'+Buffer.from(bytes).toString('base64'));
      }
    }
    if(p.backendId==='wd14')return filterTags(tags,p);
    if(item.peer)desc+=' Describe how to edit the first image into the second as a direct instruction.';
  }
  if(task.mode==='natural'||task.mode==='video_frames')return complete(p,desc,images,signal);
  const tagPrompt='Return only comma-separated visual tags, without commentary.';
  if(task.mode==='tags')return filterTags([await complete(p,tagPrompt,images,signal)],p);
  if(task.hybridStrategy==='combined'){
    const text=await complete(p,'Return comma-separated tags on line one and the description on subsequent lines. '+desc,images,signal);
    const [tags,...caption]=text.trim().split(/\r?\n/);
    if(!caption.join('').trim())throw new Error('后端没有分别返回标签和描述');
    return [filterTags([tags??''],p),caption.join('\n').trim()].filter(Boolean).join('\n');
  }
  const request=new AbortController();
  const combined=AbortSignal.any([signal,request.signal]);
  try{
    const [tags,caption]=await Promise.all([complete(p,tagPrompt,images,combined),complete(p,desc,images,combined)]);
    return [filterTags([tags],p),caption].filter(Boolean).join('\n');
  }finally{request.abort();}
}

export function truncateCaption(text:string,max:number){
  if([...text].length<=max)return text;
  const segmenter=new Intl.Segmenter(undefined,{granularity:'sentence'});
  let sentences='',length=0;
  for(const {segment} of segmenter.segment(text)){
    length+=[...segment].length;
    if(length>max)break;
    sentences+=segment;
  }
  if(sentences.trim())return sentences.trimEnd();
  const words=new Intl.Segmenter(undefined,{granularity:'word'});
  let out='',total=0;
  for(const {segment} of words.segment(text)){
    total+=[...segment].length;
    if(total>max)break;
    out+=segment;
  }
  return out.trimEnd() || [...text].slice(0,max).join('');
}

export function composeCaption(prefix:string|undefined,existing:string,generated:string,mode:'skip'|'append'|'overwrite'){
  const cleanPrefix=prefix?.trim()??'';
  const prior=mode==='append'?existing.trim():'';
  const hasPrefix=Boolean(cleanPrefix&&prior&&(
    prior.toLowerCase()===cleanPrefix.toLowerCase()||
    prior.toLowerCase().startsWith(cleanPrefix.toLowerCase()+',')||
    prior.toLowerCase().startsWith(cleanPrefix.toLowerCase()+'，')||
    /^\s/.test(prior.slice(cleanPrefix.length))&&prior.toLowerCase().startsWith(cleanPrefix.toLowerCase())
  ));
  return [hasPrefix?'':cleanPrefix,prior,generated].filter(Boolean).join(', ');
}

export function tagJobs(ctx:PluginContext) {
  const config=profiles(ctx), lifetime=new AbortController(), local=createLocalRuntime();
  const history=new Map<string,TagProgress>();
  let active:{controller:AbortController; state:TagProgress; settled:Promise<void>}|undefined;
  const announce=(s:TagProgress)=>{
    const event={type:'dataset.tagger.progress' as const,datasetId:s.datasetId,
      jobId:s.jobId,done:s.done,total:s.total,stage:s.stage,failed:s.failures.length,executionProvider:s.executionProvider};
    ctx.events.emit(event);
  };
  async function execute(album:DatasetProvider,task:Task,p:Profile,state:TagProgress,signal:AbortSignal){
    const finish='beginDatasetWrites'in album&&typeof album.beginDatasetWrites==='function'?
      album.beginDatasetWrites(signal) as ()=>void:undefined;
    try{
      const selection=new Set(task.selectedFiles);
      const items=(await album.listMedia!(task.datasetId))
        .filter(item=>task.scope!=='selected'||selection.has(item.filename))
        .filter(item=>task.scope!=='missing'||item.captionStatus==='empty'||item.captionStatus==='missing')
        .filter(item=>task.overwriteMode!=='skip'||!item.caption.trim())
        .filter(item=>(task.mode==='video_frames')===(item.kind==='video'))
        .map(item=>structuredClone(item));
      state.total=items.length;
      announce(state);
      for(const item of items){
        signal.throwIfAborted();
        try{
          const text=(await generate(album,p,task,item,signal,local,state)).trim();
          if(!text)throw new Error('后端未生成有效内容');
          signal.throwIfAborted();
          if(ctx.registry.getDatasetProvider()!==album)throw new Error('素材库已更换');
          const caption=composeCaption(task.triggerPrefix,item.caption,text,task.overwriteMode);
          await album.saveCaption!(state.datasetId,item.filename,caption,item.revision,signal);
        }catch(e){
          if(signal.aborted)break;
          state.failures.push({file:item.filename,reason:e instanceof Error?e.message.slice(0,250):'打标失败'});
        }
        state.done++;announce(state);
      }
      state.stage=signal.aborted?'cancelled':'completed';
    }catch{
      state.stage=signal.aborted?'cancelled':'failed';
      if(!signal.aborted)state.failures.push({file:'',reason:'无法读取数据集，请检查目录和插件'});
    }finally{
      if(signal.aborted)await local.stop();
      finish?.();
      active=undefined;
      announce(state);
    }
  }
  async function start(input:unknown){
    lifetime.signal.throwIfAborted();
    if(active)throw new Error('已有打标任务正在运行');
    const task=Start.parse(input),p=config.resolve(task.backendId,task.confirmedEndpoint);
    if(p.backendId==='wd14'&&task.mode!=='tags')throw new Error('WD14 只支持标签模式');
    const album=ctx.registry.getDatasetProvider();
    if(!album?.listMedia||!album.saveCaption)throw new Error('请启用数据集插件');
    const state:TagProgress={jobId:randomUUID(),datasetId:task.datasetId,done:0,total:0,stage:'running',failures:[]};
    while(history.size>=12)history.delete(history.keys().next().value!);
    history.set(state.jobId,state);
    const controller=new AbortController();
    active={controller,state,settled:Promise.resolve().then(()=>execute(album,task,p,state,controller.signal))};
    return {jobId:state.jobId};
  }
  async function cancel(id:string){
    if(active?.state.jobId!==id)return false;
    active.controller.abort();
    await active.settled;
    return true;
  }
  async function rewrite(input:unknown,signal?:AbortSignal){
    const req=Rewrite.parse(input);
    if(req.backendId==='wd14')throw new Error('改写需使用语言模型');
    const p=config.resolve(req.backendId,req.confirmedEndpoint);
    const prompt=['仅返回改写后的标注，不新增事实。',req.stylePrompt??'润色并去掉重复描述。',
      req.maxLength?'最多 '+req.maxLength+' 个字符。':'','原文',req.text].join('\n');
    const text=await complete(p,prompt,[],signal?AbortSignal.any([signal,lifetime.signal]):lifetime.signal);
    return {text:req.maxLength?truncateCaption(text,req.maxLength):text};
  }
  ctx.subscriptions.push({async dispose(){
    lifetime.abort();
    if(active)await cancel(active.state.jobId);
    await local.stop();
    history.clear();
  }});
  return {config,start,rewrite,cancel,get:(id:string)=>history.get(id),latest:(id:string)=>
    [...history.values()].reverse().find(x=>x.datasetId===id)};
}
