import type {ResourceReference,RunRecord} from '@stelaxis/plugin-sdk';
import type {WorkflowQueueItem} from './types.js';

export const object=(v:unknown):Record<string,unknown>=>
  !!v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
export const configFor=(payload:Record<string,unknown>)=>object(object(payload.extraConfig).stelaxisV3);
const secretKey=/^(?:authorization|bearer|cookie|setcookie|apitoken|token|hftoken|apikey|secret|password|passphrase|privatekey|webhookurl|webhooksecret|accesskey|accesstoken|refreshtoken|clientsecret|civitaitoken|modelscopetoken)$/i;
const secretText=/\b(?:hf_|ghp_|sk-)[A-Za-z0-9_-]{12,}|\bBearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|access_token|api[_-]?key|hf_token|secret)\s*[:=]\s*['"]?[^ '"]+/i;
export function guardQueueData(input:unknown){
  let count=0,bytes=0;
  const visit=(value:unknown,depth:number)=>{
    if(depth>28||++count>60000)throw new Error('任务配置过于复杂');
    if(typeof value==='string'){
      bytes+=new TextEncoder().encode(value).length;
      if(bytes>2*1024**2)throw new Error('队列只接受小型配置，请改为引用本机资源');
      if(secretText.test(value))throw new Error('队列不能保存凭据，请使用加密设置');
      for(const m of value.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi)){
        const url=new URL(m[0]);
        if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||
          /\/(?:api\/)?webhooks?\//i.test(url.pathname))throw new Error('队列不保存带凭据、签名或参数的链接');
      }
    }else if(Array.isArray(value))value.forEach(v=>visit(v,depth+1));
    else if(value&&typeof value==='object'){
      for(const [k,v] of Object.entries(value)){
        if(['__proto__','constructor','prototype'].includes(k)||secretKey.test(k.replace(/[_-]/g,''))&&v)
          throw new Error('队列不允许保存凭据或特殊属性');
        visit(v,depth+1);
      }
    }else if(typeof value==='number'&&!Number.isFinite(value))throw new Error('配置数字无效');
  };
  visit(input,0);
}
export function protectedQueueSession(run?:RunRecord|null){
  const s=run?.session;
  return !s||s.reused===true||s.unmanaged===true||!['L4','T4','A100','H100','CPU','V5E1','V6E1'].includes(s.hardware)||
    /\bg4\b|rtx[\s_-]*pro[\s_-]*6000/i.test(s.gpuName||'');
}
export function queueReferences(items:WorkflowQueueItem[]):ResourceReference[]{
  const result=new Map<string,ResourceReference>();
  for(const item of items){
    if(['cancelled','completed'].includes(item.status))continue;
    const add=(type:ResourceReference['resourceType'],v:unknown)=>{
      if(typeof v!=='string'||!v.trim())return;
      result.set(JSON.stringify([item.id,type,v]),{resourceType:type,resourceId:v,refLabel:'任务队列 · '+item.title});
    };
    const checkpoint=(v:unknown)=>{add('checkpoint',v);add('artifact',v);};
    checkpoint(item.latestCheckpointPath);
    for(const payload of [item.payload,...(item.pipeline?.stages.map(s=>s.config)??[])]){
      const extra=object(payload.extraConfig),config=configFor(payload);
      add('dataset',payload.datasetId);add('model_pack',config.modelPackId??payload.modelPackId);
      add('model_source',payload.storageFavorite);add('model_source',payload.storageFavoriteId);
      add('model_source',object(payload.storageFavorite).id);add('artifact',payload.artifactId);
      for(const v of [config.initWeightsPath,config.resumeStatePath,payload.resumeCheckpointPath,
        object(object(extra.stelaxisHandoff).weights).path,object(object(extra.stelaxisHandoff).state).path])checkpoint(v);
      for(const row of Array.isArray(config.datasets)?config.datasets:[])add('dataset',object(row).id);
      for(const items of [extra.stelaxisAssets,config.assets,payload.assets]){
        for(const a of Array.isArray(items)?items:Object.values(object(items))){
          const source=object(a);
          add('model_source',source.sourceId??source.favoriteId??source.storageFavoriteId);
        }
      }
    }
  }
  return [...result.values()];
}
