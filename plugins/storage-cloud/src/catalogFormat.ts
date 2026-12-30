import type { CatalogFile,CatalogFolder,CatalogKind,CatalogRole } from './catalogTypes.js';
import { validateRepoId,validateSafeRelPath } from './urlGuard.js';

export function object(data:unknown):Record<string,unknown>{
  return data&&typeof data==='object'&&!Array.isArray(data)?data as Record<string,unknown>:{};
}
export const array=(data:unknown):unknown[]=>Array.isArray(data)?data:[];
export const text=(data:unknown):string=>typeof data==='string'?data.trim():'';
export function size(data:unknown){
  const v=typeof data==='string'&&/^\d+$/.test(data)?Number(data):data;
  return typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:undefined;
}
export function sha(data:unknown){
  return typeof data==='string'&&/^[a-f0-9]{64}$/i.test(data)?data.toLowerCase():undefined;
}
export function commit(data:unknown){
  return typeof data==='string'&&/^[a-f0-9]{40,64}$/i.test(data)?data.toLowerCase():undefined;
}
export function repoId(data:unknown){
  try{return validateRepoId(text(data),'模型仓库');}catch{return '';}
}
export function cleanFile(data:unknown){
  try{return validateSafeRelPath(text(data),'仓库文件');}catch{return '';}
}
export function guessRole(name:string):CatalogRole|undefined{
  if(/(?:^|[\/_-])(?:lora|lycoris)(?:[\/_.-]|$)/i.test(name))return 'lora';
  if(/(?:^|[\/_-])(?:vae|autoencoder|ae)(?:[\/_.-]|$)/i.test(name))return 'vae';
  if(/(?:^|[\/_-])(?:text_encoder|clip(?:_[lg])?|t5(?:xxl)?)(?:[\/_.-]|$)/i.test(name))return 'text_encoder';
  if(/(?:^|\/)tokeniz/i.test(name))return 'tokenizer';
  if(/(?:^|\/)scheduler/i.test(name))return 'scheduler';
  if(/\.(?:safetensors|gguf|bin|ckpt|pt|pth|onnx)$/i.test(name))return 'transformer';
}
export function guessPrecision(name:string){
  const match=/(?:^|[._/ -])(bf16|fp16|fp32|fp8|f16|f32|f8[_.-]?e[45]m[23])(?=[._/ -]|$)/i.exec(name);
  return match?.[1]?.toUpperCase();
}
export function guessKind(value:string):CatalogKind|undefined{
  if(/lora|lycoris/i.test(value))return 'lora';
  if(/vae|autoencoder/i.test(value))return 'vae';
  if(/text.encoder|(?:^| )clip|t5xxl/i.test(value))return 'te';
  if(/checkpoint|diffusion|text-to-image|image-to-image/i.test(value))return 'base';
}
export function decorateFile(value:Omit<CatalogFile,'role'|'precisionSource'>):CatalogFile{
  const precision=value.precision??guessPrecision(value.path);
  return {...value,role:guessRole(value.path),precision,precisionSource:precision?(value.precision?'catalog':'filename'):undefined};
}
export function buildTree(files:CatalogFile[]):CatalogFolder{
  const root:CatalogFolder={name:'',path:'',folders:[],files:[]};
  const folders=new Map([['',root]]);
  for(const file of files){
    let node=root,at='';
    for(const name of file.path.split('/').slice(0,-1)){
      const key=at?at+'/'+name:name;
      let child=folders.get(key);
      if(!child){
        child={name,path:key,folders:[],files:[]};
        node.folders.push(child);folders.set(key,child);
      }
      at=key;node=child;
    }
    node.files.push(file);
  }
  return root;
}
