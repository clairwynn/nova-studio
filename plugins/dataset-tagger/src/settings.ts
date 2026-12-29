import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import type { PluginContext, TaggerBackend } from '@stelaxis/plugin-sdk';
import { z } from 'zod';

export const backends = ['wd14','ollama','vllm','llama.cpp','api'] as const;
export type Backend = typeof backends[number];
const labels = {wd14:'WD14',ollama:'Ollama',vllm:'vLLM','llama.cpp':'llama.cpp',api:'兼容 API'};
const defaultUrls = {wd14:'',ollama:'http://127.0.0.1:11434/v1',vllm:'http://127.0.0.1:8000/v1',
  'llama.cpp':'http://127.0.0.1:8080/v1',api:''};
const localFile = z.string().trim().max(1024).refine(v=>!v || (path.isAbsolute(v)&&!v.includes('\0')&&!/^[/\\]{2}/.test(v)));
const fields = z.object({
  backendId:z.enum(backends),
  python:localFile.default(''), onnx:localFile.default(''), csv:localFile.default(''),
  threshold:z.number().min(0).max(1).default(0.35),
  exclude:z.array(z.string().trim().min(1).max(180)).max(500).default([]),
  template:z.enum(['JoyCaption','Qwen-VL','ToriiGate']).default('Qwen-VL'),
  interval:z.number().min(0.25).max(600).default(3),
  baseUrl:z.string().trim().max(2048).default(''),
  model:z.string().trim().max(180).default(''),
});
export const SettingsInput = fields.extend({
  apiKey:z.string().max(4096).regex(/^[\x21-\x7e]*$/).optional()
}).strict();
export type Profile = z.output<typeof fields> & {apiKey?:string};
const stored = fields.extend({sealed:z.string().max(9000).optional()}).strict();

export function endpoint(id:Backend, value:string){
  if(id==='wd14'||!value)return '';
  let url:URL;
  try{url=new URL(value);}catch{throw new Error('请填写完整的接口地址');}
  if(url.username||url.password||url.search||url.hash||!/^https?:$/.test(url.protocol))throw new Error('地址不能含凭据、查询参数或片段');
  if(id==='api'){
    if(url.protocol!=='https:'||isIP(url.hostname)||url.hostname.includes(':')||!url.hostname.includes('.')||
        /(?:^|\.)(localhost|local|internal)\.?$/i.test(url.hostname))throw new Error('外部接口须使用公网 HTTPS 域名');
  }else{
    if(url.hostname==='localhost')url.hostname='127.0.0.1';
    if(!['127.0.0.1','[::1]'].includes(url.hostname))throw new Error('本机后端只允许回环地址');
  }
  return url.href.replace(/\/+$/,'');
}

function secretKey(dir:string,create:boolean){
  const file=path.join(dir,'tagger.key');
  if(create&&!fs.existsSync(file)){
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(file,randomBytes(32),{flag:'wx',mode:0o600});
  }
  const state=fs.lstatSync(file);
  if(!state.isFile()||state.size!==32||state.nlink!==1)throw new Error('本地密钥文件无效');
  return fs.readFileSync(file);
}

function seal(dir:string,binding:string,value:string){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',secretKey(dir,true),iv);
  cipher.setAAD(Buffer.from(binding));
  const body=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),body]).toString('base64');
}
function open(dir:string,binding:string,value:string){
  try{
    const packed=Buffer.from(value,'base64');
    const decipher=createDecipheriv('aes-256-gcm',secretKey(dir,false),packed.subarray(0,12));
    decipher.setAAD(Buffer.from(binding));
    decipher.setAuthTag(packed.subarray(12,28));
    return Buffer.concat([decipher.update(packed.subarray(28)),decipher.final()]).toString('utf8');
  }catch{throw new Error('密钥不可读，请重新填写');}
}

export function profiles(ctx:PluginContext){
  const key=(id:Backend)=>'profile-'+id;
  function get(backendId:Backend){
    const raw=ctx.settings.get(key(backendId),{backendId,baseUrl:defaultUrls[backendId]});
    const row=stored.parse(raw);
    if(row.backendId!==backendId||row.baseUrl!==endpoint(backendId,row.baseUrl))throw new Error('打标配置无效');
    return row;
  }
  function show(id:Backend){
    const {sealed,...safe}=get(id);
    return {...safe,hasApiKey:!!sealed};
  }
  function save(value:unknown){
    const {apiKey,...config}=SettingsInput.parse(value),id=config.backendId;
    config.baseUrl=endpoint(id,config.baseUrl);
    if(config.python&&!/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(path.basename(config.python)))throw new Error('请选择 Python 解释器');
    let current:ReturnType<typeof get>|undefined;
    try{current=get(id);}catch{/* A complete replacement can repair an invalid configuration. */}
    const keep=(apiKey===undefined||apiKey==='__REDACTED__')&&current?.baseUrl===config.baseUrl;
    const sealed=id==='wd14'||!config.baseUrl?undefined:keep?current?.sealed:
      apiKey&&apiKey!=='__REDACTED__'?seal(ctx.dataDir,id+'@'+config.baseUrl,apiKey):undefined;
    ctx.settings.set(key(id),{...config,sealed},{secret:true});
    return show(id);
  }
  function list():TaggerBackend[]{
    return backends.map(id=>{
      let row:ReturnType<typeof show>;
      try{row=show(id);}catch{return {id,kind:id==='api'?'api':'local',name:labels[id],
        ready:false,detail:'配置无法读取，请重新保存'};}
      const readable=(file:string)=>{
        try{return Boolean(file&&fs.statSync(file).isFile());}catch{return false;}
      };
      const ready=id==='wd14'?[row.python,row.onnx,row.csv].every(readable):Boolean(row.baseUrl&&row.model);
      return {id,kind:id==='api'?'api':'local',name:labels[id],ready,
        detail:ready?'已配置，运行时检查连通性和依赖':id==='wd14'?'选择 Python、ONNX 和标签 CSV':'请配置接口地址与模型'};
    });
  }
  function resolve(id:Backend,confirmed?:string):Profile{
    const {sealed,...profile}=get(id);
    if(!list().find(b=>b.id===id)?.ready)throw new Error('请先配置打标后端');
    if(id==='api'&&profile.baseUrl!==confirmed)throw new Error('发送前请确认接收内容的外部接口地址');
    return {...profile,apiKey:sealed?open(ctx.dataDir,id+'@'+profile.baseUrl,sealed):undefined};
  }
  function editable(id:Backend){
    try{return show(id);}catch{
      return {...fields.parse({backendId:id,baseUrl:defaultUrls[id]}),hasApiKey:false};
    }
  }
  return {list,save,resolve,show:editable};
}
