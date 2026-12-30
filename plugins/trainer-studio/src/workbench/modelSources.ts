import type { ModelPackMeta } from '@stelaxis/plugin-sdk';
import type { Evidence } from './state.js';
import { canonicalModelRole, manifestModelRole } from '../v3/modelRoles.js';

export type Hub='hf'|'modelscope'|'civitai';
export type CatalogFileChoice={
  kind:'catalog_file';source:Hub;repo:string;revision:string;filename:string;fileId?:string;requiresAuth?:boolean;
};
export type CloudChoice={kind:'declared_repo'}|{kind:'storage_favorite';id:string;identity:string}|CatalogFileChoice;
export type CloudSelections=Record<string,CloudChoice>;
export interface ComponentInfo { filename?:string;precision?:string;bytes?:number;architecture?:string }
export interface CloudReceipt { evidence:Evidence;sources?:CloudSelections;components?:Record<string,ComponentInfo> }
export type SourcePlace='cloud'|'local'|'drive'|'session';
export const placeLabels:Record<SourcePlace,string>={
  cloud:'仅云端链接',local:'本机缓存',drive:'云盘缓存',session:'会话临时盘',
};
export interface CachedSourceInfo { repoOrUrl:string;revision:string;filename:string;place:Exclude<SourcePlace,'cloud'> }
export interface FavoriteSource {
  id:string;identity:string;name:string;role:string;category:string;revision:string;filename?:string;precision?:string;
  family?:string;architecture?:string;bytes?:number;requiresAuth?:boolean;pairedRoles:string[];place?:SourcePlace;
}
export interface Component extends ComponentInfo { role:string;label:string;declared:boolean;required?:boolean;repoOrUrl?:string;revision?:string }

export const modelRoleLabels:Record<string,string>={transformer:'主干权重',unet:'主干权重',repo:'完整模型仓库',vae:'VAE',
  text_encoder:'文本编码器',text_encoder_2:'第二文本编码器',auxiliary:'辅助组件',tokenizer:'分词器',t5_tokenizer:'T5 分词器',
  text_conditioner:'文本条件适配器',llm_adapter:'文本适配器',scheduler:'调度器'};

export function componentRows(pack:ModelPackMeta){
  const map=new Map<string,Component>();
  for(const asset of pack.assets){
    const role=manifestModelRole(asset);
    map.set(role,{role,label:asset.label??modelRoleLabels[role]??role,declared:asset.sourceType!=='local_path',
      required:asset.required,filename:asset.expectedFilename??asset.filename,precision:asset.precision,bytes:asset.approxBytes,
      architecture:asset.architecture,repoOrUrl:asset.repoOrUrl,revision:asset.revision});
  }
  const fallback:Component[]=[
    {role:'transformer',label:'主干权重',declared:false},{role:'text_encoder',label:'文本编码器',declared:false},
    {role:'vae',label:'VAE',declared:false},
  ];
  if((pack.inspectionFamily??pack.family)==='moss_image'){
    Object.assign(fallback[0]!,{filename:'moss_image_base_bf16.safetensors',precision:'BF16',architecture:'MOSS Image'});
    Object.assign(fallback[1]!,{filename:'qwen3.5_9b_bf16.safetensors',precision:'BF16',architecture:'Qwen3.5-9B'});
    Object.assign(fallback[2]!,{filename:'flux2-vae.safetensors',architecture:'FLUX.2 VAE'});
  }
  for(const item of fallback)if(!map.has(item.role))map.set(item.role,item);
  return [...map.values()];
}

export function fitsFavorite(component:Component,source:FavoriteSource,pack:ModelPackMeta){
  if(source.family&&source.family!==pack.family)return false;
  if(canonicalModelRole(source.role)===component.role||source.pairedRoles.some(role=>canonicalModelRole(role)===component.role))return true;
  if(['repo','transformer'].includes(component.role))return source.category==='base_model';
  return component.role==='vae'&&source.category==='vae'||component.role==='text_encoder'&&source.category==='text_encoder';
}
export function fileSize(n?:number){
  return typeof n==='number'&&Number.isFinite(n)&&n>0?
    (n>=1024**3?(n/1024**3).toFixed(2)+' GiB':(n/1024**2).toFixed(2)+' MiB'):'';
}
