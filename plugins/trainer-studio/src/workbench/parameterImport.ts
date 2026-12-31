import { get, locked, update, type Data, type Sheet } from './state.js';

export type ValueKind = 'count'|'number'|'bool'|'text'|'choice'|'optimizer'|'filename';
type Definition = [path:string,label:string,kind:ValueKind,aliases:string[],choices?:string[]];
const definitions:Definition[] = [
  ['transformer','模型文件','filename',['模型','底模','model','base_model','modelFile','transformer','unet']],
  ['text_encoder','文本编码器文件','filename',['文本编码器','te','text_encoder','textEncoder']],
  ['text_encoder_2','第二文本编码器文件','filename',['te2','text_encoder_2']],
  ['vae','VAE 文件','filename',['vae']],
  ['jobName','任务名','text',['任务名','任务名称','job_name','name']],
  ['triggerWord','触发词','text',['触发词','trigger_word']],
  ['steps','总步数','count',['步数','总步数','max_train_steps']],
  ['epochs','总轮数','count',['轮数','总轮数','num_train_epochs']],
  ['saving.saveEverySteps','保存间隔','count',['保存间隔','每隔步数','saveEverySteps','save_every_steps']],
  ['saving.saveEveryEpochs','按轮保存','count',['saveEveryEpochs','save_every_epochs']],
  ['resolution','训练分辨率','count',['训练分辨率','分辨率','train_resolution']],
  ['bucketing.enabled','多分辨率分桶','bool',['多分辨率分桶','分辨率分桶','分桶','enable_bucket']],
  ['bucketing.step','分桶步长','count',['分桶步长','步长','bucket_step','bucket_reso_steps']],
  ['bucketing.minRes','分桶最小边长','count',['min_bucket_reso','minRes']],
  ['bucketing.maxRes','分桶最大边长','count',['max_bucket_reso','maxRes']],
  ['batchSize','每批大小','count',['每批大小','Batch Size','batch','train_batch_size']],
  ['gradAccum','梯度累积','count',['梯度累积','梯度累积步数','gradient_accumulation_steps']],
  ['network.linearDim','网络维度','count',['网络维度 dim','网络维度','dim','rank','network_dim']],
  ['network.linearAlpha','网络 Alpha','number',['网络 alpha','alpha','network_alpha']],
  ['network.trainTextEncoder','训练文本编码器','bool',['训练文本编码器','train_text_encoder']],
  ['optimizer.type','优化器','optimizer',['优化器','optimizer','optimizer_type']],
  ['optimizer.lr','学习率','number',['学习率','lr','learning_rate']],
  ['optimizer.weightDecay','权重衰减','number',['权重衰减','weight_decay']],
  ['optimizer.args.minLr','最低学习率','number',['min_lr','minLr']],
  ['optimizer.args.maxLr','最高学习率','number',['max_lr','maxLr']],
  ['optimizer.args.lrBump','调率增幅','number',['lr_bump']],
  ['optimizer.args.clipThreshold','裁剪阈值','number',['clip_threshold']],
  ['optimizer.args.decayRate','衰减率','number',['decay_rate']],
  ['optimizer.args.beta2','Beta 2','number',['beta2']],
  ['optimizer.args.polarityHistory','极性历史窗口','count',['polarity_history']],
  ['optimizer.args.agreementThreshold','一致性阈值','number',['agreement_threshold']],
  ['optimizer.args.useStochasticRounding','随机舍入','bool',['use_stochastic_rounding']],
  ['scheduler.type','学习率调度','choice',['学习率调度','调度器','scheduler','lr_scheduler'],
    ['constant','constant_with_warmup','linear','cosine','cosine_with_warmup','cosine_with_restarts','polynomial','inverse_sqrt','rex','piecewise']],
  ['scheduler.warmupSteps','预热步数','count',['预热','预热步数','warmup','warmup_steps','lr_warmup_steps']],
  ['runtime.mixedPrecision','混合精度','choice',['混合精度','mixed_precision'],['bf16','fp16','fp32']],
  ['runtime.loraPrecision','LoRA 精度','choice',['LoRA 精度','lora_precision'],['fp32','bf16','fp16']],
  ['runtime.attentionBackend','注意力后端','choice',['注意力加速','注意力后端','attention_backend'],['sdpa','flash','xformers','sage','math']],
  ['runtime.gradientCheckpointing','梯度检查点','bool',['梯度检查点','gradient_checkpointing']],
  ['runtime.numWorkers','数据加载线程','count',['数据加载线程','数据加载进程','num_workers','max_data_loader_n_workers']],
  ['runtime.pinMemory','锁页内存','bool',['pin_memory']],
  ['runtime.prefetchFactor','预取批数','count',['prefetch_factor']],
  ['caching.cacheLatents','潜变量缓存','bool',['Latent 缓存','潜变量缓存','cache_latents']],
  ['caching.cacheLatentsToDisk','潜变量写入磁盘','bool',['cache_latents_to_disk']],
  ['caching.cacheTextEmbeddings','文本嵌入缓存','bool',['文本编码器缓存','文本嵌入缓存','cache_text_encoder_outputs','cache_text_embeddings']],
  ['caching.cacheTextEmbeddingsToDisk','文本嵌入写入磁盘','bool',['cache_text_encoder_outputs_to_disk','cache_text_embeddings_to_disk']],
  ['saving.ema.enabled','EMA','bool',['ema','开启 EMA']],
  ['saving.ema.decay','EMA 衰减率','number',['ema_decay']],
  ['diffusion.minSnrGamma','Min-SNR','number',['Min-SNR','Min-SNR gamma','min_snr_gamma']],
  ['sampling.enabled','定时采样','bool',['定时采样','sampling']],
];

const normalized = (s:string) => s.normalize('NFKC').toLowerCase().replace(/[\s_-]+/gu,'');
const aliases = new Map(definitions.flatMap(def => [def[0],...def[3]].map(alias => [normalized(alias),def] as const)));
const heads = definitions.flatMap(def => def[3]).sort((a,b)=>b.length-a.length);
const clean = (raw:string) => raw.trim().replace(/^(['"])(.*)\1$/u,'$2');
const restricted=/(?:token|api[\s_-]*key|password|secret|authorization|cookie|密钥|凭据|密码|凭证)/iu;
const secretValue=/(?:\bhf_[A-Za-z0-9]{8,}\b|\bsk-[A-Za-z0-9_-]{12,}\b|\bgh[pousr]_[A-Za-z0-9]{12,}\b|\bBearer\s+\S+|[?&](?:token|key|signature|password)=)/iu;
export const numberPattern=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;

interface Change { path:string; label:string; value:string|number|boolean|null; line:number }
export interface ImportPreview { changes:Change[]; pending:Change[]; issues:{line:number;text:string;fact:string}[] }
const flag=(v:string)=>{
  if(/^(true|yes|on|1|开启|打开|启用|开|是)$/iu.test(v))return true;
  if(/^(false|no|off|0|关闭|停用|禁用|关|否)$/iu.test(v))return false;
  return undefined;
};
function decode(def:Definition,raw:string,optimizerIds:ReadonlySet<string>) {
  const [path,,kind,,choices]=def;
  const v=clean(raw), lower=v.toLowerCase();
  if(!v||secretValue.test(v))return undefined;
  if(kind==='bool')return flag(v);
  if(kind==='filename')return /^[^<>:"/\\|?*\p{Cc}]{1,255}\.(?:safetensors|safetensors\.index\.json|bin|pt|pth|ckpt)$/iu.test(v)?v:undefined;
  if(kind==='text')return v;
  if(kind==='choice')return choices?.includes(lower)?lower:undefined;
  if(kind==='optimizer')return optimizerIds.has(lower)?lower:/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/u.test(v)?v:undefined;
  if(path==='diffusion.minSnrGamma'&&/^(false|no|off|0|关闭|禁用|关|否)$/iu.test(v))return null;
  if(path==='diffusion.minSnrGamma'&&flag(v)===true&&!numberPattern.test(v))return 5;
  if(!numberPattern.test(v))return undefined;
  const n=Number(v);
  if(!Number.isFinite(n)||kind==='count'&&(!Number.isSafeInteger(n)||n<0))return undefined;
  if(['optimizer.lr','diffusion.minSnrGamma','network.linearAlpha','optimizer.args.minLr','optimizer.args.maxLr'].includes(path)&&n<=0)return undefined;
  if(['steps','epochs','network.linearDim','batchSize','gradAccum','bucketing.step','runtime.prefetchFactor'].includes(path)&&n<1)return undefined;
  if(path==='resolution'&&(n<64||n>16384))return undefined;
  if(['runtime.numWorkers','runtime.prefetchFactor'].includes(path)&&n>16)return undefined;
  return n;
}

type Row = {line:number; key:string; raw:string; prefix?:string; local?:string};
function plainRows(source:string):Row[] {
  const result:Row[]=[];
  const sections:{indent:number;key:string}[]=[];
  let table='';
  source.split(/\r?\n/u).forEach((input,i)=>{
    const line=i+1, text=input.trim();
    if(!text||text.startsWith('#')||text==='---')return;
    const section=/^\[([A-Za-z][\w.]*)\]$/u.exec(text);
    if(section){
      table=section[1]!;
      if(!definitions.some(([path])=>path.startsWith(table+'.')))result.push({line,key:table,raw:''});
      return;
    }
    const indent=input.search(/\S/u);
    while(sections.length&&sections.at(-1)!.indent>=indent)sections.pop();
    const heading=/^([A-Za-z][\w.]*):\s*$/u.exec(text);
    if(heading){
      sections.push({indent,key:heading[1]!});
      const prefix=sections.map(s=>s.key).join('.');
      if(!definitions.some(([path])=>path.startsWith(prefix+'.')))result.push({line,key:prefix,raw:''});
      return;
    }
    for (const part of text.split(/\s*\|\s*|\s+\/\s+/u)){
      const value=part.trim().replace(/\s+#.*$/u,'');
      if(!value)continue;
      const every=/^(\d+)\s*步一轮(?:\s*\(saveEverySteps\))?$/iu.exec(value);
      if(every){result.push({line,key:'saveEverySteps',raw:every[1]!});continue;}
      const named=/^([^:=：]+?)\s*[:=：]\s*(.*)$/u.exec(value);
      const head=heads.find(name=>value.toLowerCase().startsWith(name.toLowerCase()));
      const headTail=head?value.slice(head.length).trim():'';
      const headDef=head?aliases.get(normalized(head)):undefined;
      const preferredHead=!!headTail&&!!headDef&&(!named||!aliases.has(normalized(named[1]!))&&named[1]!.includes('('));
      const key=preferredHead?head!:named?.[1]?.trim()??(headTail?head!:value);
      const raw=preferredHead?headTail:named?.[2]??headTail;
      const prefix=sections.map(s=>s.key).join('.')||table;
      result.push({line,key:prefix&&named?prefix+'.'+key:key,raw,prefix:prefix&&named?prefix:undefined,local:prefix&&named?key:undefined});
    }
  });
  return result;
}

export function previewImport(source:string, optimizerIds:ReadonlySet<string>):ImportPreview {
  const result:ImportPreview={changes:[],pending:[],issues:[]};
  const found=new Set<string>();
  const add=({key,raw,line,prefix,local}:Row)=>{
    const direct=aliases.get(normalized(key));
    const scoped=!direct&&prefix&&local?aliases.get(normalized(local)):undefined;
    const def=direct??(scoped&&scoped[0].startsWith(prefix+'.')?scoped:undefined);
    const blocked=restricted.test(key)||secretValue.test(key)||secretValue.test(raw);
    if(blocked||!def){
      result.issues.push({line,text:blocked?'敏感字段':key.slice(0,80),fact:blocked?'该行不会写入':'未识别的参数'});
      return;
    }
    const [path,label,kind]=def;
    const packed=kind==='optimizer'?/^(.+?)\s*\((.*)\)$/u.exec(raw):null;
    const value=decode(def,packed?.[1]??raw,optimizerIds);
    if(value===undefined){result.issues.push({line,text:label,fact:'值的格式或范围无效'});return;}
    if(found.has(path))result.issues.push({line,text:label,fact:'同一字段出现多次，以最后一个有效值为准'});
    found.add(path);
    const target=kind==='filename'?result.pending:result.changes;
    const earlier=target.findIndex(change=>change.path===path);
    if(earlier>=0)target.splice(earlier,1);
    target.push({path,label,value,line});
    if(packed)for(const arg of packed[2]!.split(/[,，]/u)){
      const kv=/^([^:=：]+)[:=：](.*)$/u.exec(arg.trim());
      const key=kv?.[1]?.trim()??arg.trim();
      if(aliases.get(normalized(key))?.[0].startsWith('optimizer.args.')){
        add({line,key,raw:kv?.[2]??''});
      }else result.issues.push({line,text:restricted.test(key)||secretValue.test(key)?'敏感字段':key.slice(0,80),fact:'未识别的优化器参数'});
    }
  };
  for(const row of plainRows(source))add(row);
  return result;
}

export function withResolution(cfg:Data,size:unknown):Data {
  const next=update(cfg,'resolution',size);
  if(typeof size!=='number')return next;
  const min=get(cfg,'bucketing.minRes');
  return update(next,'bucketing.maxRes',Math.max(size,typeof min==='number'?min:0));
}

export function applyImport(sheet:Sheet,preview:ImportPreview):Sheet {
  if(locked(sheet.config)||sheet.config.mode!=='engine')return sheet;
  let cfg=sheet.config;
  for(const {path,value} of preview.changes){
    cfg=path==='resolution'?withResolution(cfg,value):update(cfg,path,value);
    if(path==='steps'||path==='epochs')cfg=update(cfg,'horizonMode',path);
  }
  const importedWarmup=preview.changes.find(c=>c.path==='scheduler.warmupSteps');
  const importedScheduler=preview.changes.some(c=>c.path==='scheduler.type');
  if (importedWarmup) cfg=update(cfg,'scheduler.warmupRatio',null);
  if (get(cfg,'scheduler.type')==='constant') {
    if (importedWarmup&&Number(importedWarmup.value)>0||!importedScheduler&&(Number(get(cfg,'scheduler.warmupSteps'))>0||Number(get(cfg,'scheduler.warmupRatio'))>0)) {
      cfg=update(cfg,'scheduler.type','constant_with_warmup');
    } else if (importedScheduler) {
      cfg=update(update(cfg,'scheduler.warmupSteps',0),'scheduler.warmupRatio',null);
    }
  }
  if (get(cfg,'optimizer.type')!==get(sheet.config,'optimizer.type')) {
    const imported=preview.changes.filter(change=>change.path.startsWith('optimizer.args.'));
    cfg=update(cfg,'optimizer.args',{});
    for (const {path,value} of imported)cfg=update(cfg,path,value);
  }
  if(preview.changes.some(c=>c.path==='saving.ema.enabled'&&c.value===false)&&get(cfg,'sampling.useEma')===true){
    cfg=update(cfg,'sampling.useEma',false);
  }
  const pendingAssets={...sheet.settings.pendingAssets,...Object.fromEntries(preview.pending.map(c=>[c.path,String(c.value)]))};
  const settings={...sheet.settings,pendingAssets};
  if(preview.pending.length){
    // Pasted names are not proof of file contents. Keep the picker choices but require a fresh confirmation.
    delete settings.evidence;
    delete settings.modelComponents;
  }
  return {...sheet,config:cfg,settings};
}
