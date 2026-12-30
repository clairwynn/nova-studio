export interface OptimizerField {
  key:string;
  label?:string;
  kind:'number'|'boolean'|'pair';
  min?:number;
  max?:number;
  integer?:boolean;
  default?:number|boolean|[number,number];
}
export interface OptimizerDescriptor {
  id:string;
  group:string;
  label?:string;
  defaultLr?:number;
  dependency?:string;
  available?:boolean;
  fields:OptimizerField[];
}
const n=(key:string,min=0,max?:number,integer=false):OptimizerField=>({key,kind:'number',min,max,integer});
const b=(key:string):OptimizerField=>({key,kind:'boolean'});
const pair=(key:string):OptimizerField=>({key,kind:'pair',min:0,max:1});
const descriptor=(group:string,id:string,fields:OptimizerField[],defaultLr=1e-4,dependency?:string):OptimizerDescriptor=>
  ({group,id,fields,defaultLr,dependency});
const adam=[pair('betas'),n('eps'),b('amsgrad')];
const magic=[n('minLr'),n('maxLr'),n('lrBump'),n('clipThreshold'),n('decayRate',-1,0),n('beta2',0,1)];
const adaptive=[pair('betas'),n('eps'),n('d0'),n('dCoef'),b('safeguardWarmup'),b('useBiasCorrection'),n('sliceP',1,undefined,true)];
const dadapt=[pair('betas'),n('eps'),n('growthRate'),n('d0'),b('decouple')];
const lowMemory=[pair('betas'),n('eps'),n('min8bitSize',1,undefined,true),b('blockWise')];
const mix=[n('alpha'),n('beta3',0,1)];
const adaptiveGroup='自适应调率', first='经典一阶', eight='8 位省显存', memory='内存分解与符号', second='免调度与二阶近似';
export const trainingOptimizers:OptimizerDescriptor[]=[
  descriptor(adaptiveGroup,'automagic3',[...magic,n('polarityHistory',2,64,true),b('useStochasticRounding')]),
  descriptor(adaptiveGroup,'automagic2',[...magic,n('agreementThreshold',0,1)]),
  descriptor(adaptiveGroup,'automagic',magic),
  descriptor(adaptiveGroup,'prodigy',adaptive,1,'prodigyopt'),
  descriptor(adaptiveGroup,'prodigy8bit',adaptive,1,'prodigyopt'),
  descriptor(adaptiveGroup,'prodigy_schedulefree',adaptive.filter(f=>!['sliceP','safeguardWarmup'].includes(f.key)),1,'prodigy-plus-schedule-free'),
  ...['dadapt_adam','dadapt_lion','dadapt_adagrad'].map(id=>descriptor(adaptiveGroup,id,dadapt.filter(f=>id==='dadapt_adam'||(id==='dadapt_lion'?!['eps','growthRate','decouple'].includes(f.key):!['betas','decouple'].includes(f.key))),1,'dadaptation')),
  ...['adamw','adam'].map(id=>descriptor(first,id,adam)),
  descriptor(first,'radam',[pair('betas'),n('eps')]),
  descriptor(first,'sgd',[n('momentum'),b('nesterov'),n('dampening')]),
  descriptor(first,'rmsprop',[n('alpha',0,1),n('momentum'),n('eps'),b('centered')]),
  ...['adamw8bit','adam8bit','lion8bit'].map(id=>descriptor(eight,id,lowMemory,1e-4,'bitsandbytes')),
  descriptor(eight,'ademamix8bit',[...lowMemory,...mix],1e-4,'bitsandbytes'),
  descriptor(memory,'adafactor',[b('scaleParameter'),b('relativeStep'),b('warmupInit'),n('clipThreshold')],1e-4,'transformers'),
  descriptor(memory,'came',[pair('betas'),n('beta3',0,1),pair('eps'),n('clipThreshold')],3e-5),
  descriptor(memory,'lion',[pair('betas')],3e-5),
  descriptor(memory,'ademamix',[pair('betas'),n('eps'),...mix]),
  descriptor(second,'adamw_schedulefree',[pair('betas'),n('eps'),n('warmupSteps',0,undefined,true),n('r')],1e-4),
  descriptor(second,'muon',[n('momentum'),b('nesterov'),n('nsSteps',1,undefined,true)],.02,'pytorch-optimizer'),
  descriptor(second,'soap',[pair('betas'),n('eps'),n('preconditionFrequency',1,undefined,true),n('shampooBeta',-1,1)],1e-4,'pytorch-optimizer'),
  descriptor(second,'cautious_adamw',[pair('betas'),n('eps')]),
  descriptor(second,'adopt',[pair('betas'),n('eps')],1e-4,'pytorch-optimizer'),
  descriptor(second,'sophia',[pair('betas'),n('rho'),n('k',1,undefined,true)]),
  descriptor(second,'compass',[pair('betas'),n('eps'),n('ampFac')]),
  descriptor(second,'ranger',[pair('betas'),n('eps'),n('alpha'),n('k',1,undefined,true)],1e-4,'pytorch-optimizer'),
];
