import type { ModelPackMeta } from '@stelaxis/plugin-sdk';

export const versions: Record<string,Record<string,string>> = {
  krea2:{raw:'RAW'},
  moss_image:{base:'Base',sft:'SFT',fp16_healed:'FP16 Healed'},
  anima:{base:'Base',aesthetic:'Aesthetic',preview:'Preview'},
};

export function packVersions(pack:ModelPackMeta|undefined, family:string):Record<string,string> {
  const variants=pack&&'variants' in pack?pack.variants:undefined;
  if(Array.isArray(variants)&&variants.length){
    const mapped=Object.fromEntries(variants.flatMap((entry:unknown)=>{
      if(typeof entry==='string')return /^[a-zA-Z0-9._-]+$/u.test(entry)?[[entry,entry]]:[];
      if(!entry||typeof entry!=='object'||!('id' in entry)||typeof entry.id!=='string'||!/^[a-zA-Z0-9._-]+$/u.test(entry.id))return [];
      const label='label' in entry&&typeof entry.label==='string'&&entry.label.trim()?entry.label:'name' in entry&&typeof entry.name==='string'&&entry.name.trim()?entry.name:entry.id;
      return [[entry.id,label]];
    }));
    if(Object.keys(mapped).length)return mapped;
  }
  return versions[family]??{base:'Base'};
}

const warnings = new Map([
  ['moss_image/sft','MOSS Image SFT 已做监督微调，本次从微调后的参数开始。'],
  ['moss_image/fp16_healed','MOSS Image FP16 Healed 使用半精度修复权重。请核对与之配套的配置和分片。'],
  ['anima/aesthetic','Anima Aesthetic 已做审美微调，训练起点带有原有风格倾向。'],
  ['anima/preview','Anima Preview 属于预览版，请核对具体发布批次和配套组件。'],
]);
export function versionNotice(family:string,variant:string) {
  const fact = warnings.get(family+'/'+variant);
  return fact ? {field:'modelPackId',code:'MODEL_VARIANT',fact} : undefined;
}
export function modelLabel(family:string,variant:string,derivative:string,pack?:ModelPackMeta) {
  const familyLabel = family==='krea2'?'Krea 2':family==='moss_image'?'MOSS Image':family==='anima'?'Anima':pack?.name||'模型';
  const label = packVersions(pack,family)[variant] ?? versions[family]?.[variant];
  const origin = derivative==='merge'?'同架构合并':derivative==='finetune'?'同架构特调':
    derivative==='original'?'原版':'来源待核对';
  return familyLabel+' '+(typeof label==='string'?label:variant||'待核对版本')+' · '+origin;
}

export function modelReason(code:string){
  const specific:Record<string,string>={
    VARIANT_UNVERIFIED_CANNOT_DISTINGUISH_RAW_VS_TURBO:'仅凭结构无法区分 RAW 和 Turbo，请核对来源。只有 RAW 可以训练。',
    VARIANT_UNVERIFIED_CANNOT_DISTINGUISH_BASE_AESTHETIC_TURBO:'仅凭结构无法区分 Anima 版本。请核对发布版本，Turbo 仅供推理。',
    VARIANT_UNVERIFIED_MOSS_BASE_VS_SFT_IDENTICAL_CONFIG:'Base 和 SFT 可使用相同配置，请按权重实际来源确认。',
    MOSS_FP16_REQUIRES_PROVENANCE:'检测到 FP16 权重，请核实是否为 FP16 Healed 版本。',
    SUSPECTED_DMD_ALL_F32_REQUIRE_CONFIRMATION:'全部主干张量为 FP32，尚未排除蒸馏版本，暂不能训练。',
    UNVERIFIED_DERIVATIVE:'当前文件的版本信息未能核对，请检查衍生来源。',
    VARIANT_PROVENANCE_REQUIRED:'请核对实际权重版本和来源。',
    AIO_BUNDLE_NEEDS_STREAMING_UNPACK:'需要将合并封装的组件分别导出后再检查。',
    WEIGHTS_NOT_IN_TRANSFER:'权重清单不完整，请选择标准 SafeTensors 文件和对应分片。',
    AUXILIARY_COMPONENT_ONLY_VAE:'只有 VAE，缺少主干权重。',
    MISSING_TOKENIZER_CHAT_TEMPLATE:'缺少分词器对话模板。',
  };
  if (Object.hasOwn(specific,code))return specific[code]!;
  if (/^NEEDS_DIRECTORY/.test(code))return '配套组件需要完整目录及配置文件';
  if (/CONFLICT|MISMATCH/.test(code))return '配置、张量形状或版本证据不一致';
  if (/ADAPTER_ONLY/.test(code))return '独立适配器不能作为底模';
  if (/TURBO|DMD|DISTILL/.test(code))return '此蒸馏版本仅供推理';
  if (/QUANTI|LOW_PRECISION/.test(code))return '不支持这份预量化权重';
  if (/SHARD|INDEX/.test(code))return '权重分片或索引不完整';
  if (/UNREADABLE|EMPTY|CORRUPT/.test(code))return '未读取到完整权重';
  if (/FAMILY|ARCHITECTURE/.test(code))return '模型架构与所选家族不符';
  if (/MISSING|INCOMPLETE/.test(code))return '模型组件不完整';
  if (/REQUIRES_SEPARATE_PACK/.test(code))return '这份架构变体不在当前适配范围';
  return code;
}
