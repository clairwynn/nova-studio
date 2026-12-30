import React from 'react';
import { attentionOptions, scheduleOptions, type OptimizerDescriptor } from '../trainFields.js';
import { KeyValueEditor } from './KeyValueEditor.js';
import { OptimizerEditor } from './OptimizerEditor.js';
import { MinSnr } from './CoreParameters.js';
import { FieldGrid, Group, Pairs, type Field } from './Controls.js';
import { get, numeric, obj, type Form } from './state.js';

const scheduler:Field[] = [
  ['type','学习率曲线',scheduleOptions],
  ['warmupSteps','预热步数','num','无预热（若需预热选择 constant_with_warmup）'],['warmupRatio','预热占比','nullable'],['numCycles','周期数'],['power','多项式指数'],
  ['minLrRatio','最低学习率比例'],['args','调度器参数','json'],
];
const diffusion:Field[] = [
  ['noiseScheduler','噪声调度器','optional'],['timestepSampling','时间步采样',
    ['uniform','sigmoid','shift','flux_shift','weighted','linear','sigma','truncated_logit_normal','lognorm_blend']],
  ['discreteFlowShift','流匹配偏移'],['weightingScheme','加权方案',['none','sigma_sqrt','cosmap','mode','logit_normal']],
  ['noiseOffset','噪声偏移'],['multiresNoiseIterations','多尺度噪声层数'],
  ['multiresNoiseDiscount','多尺度噪声衰减'],['ipNoiseGamma','输入扰动系数'],['lossType','损失函数',['l2','l1','huber','smooth_l1']],
  ['huberC','Huber 系数'],['huberSchedule','Huber 曲线',['constant','snr','exponential']],
  ['vParameterization','v 预测','bool'],['zeroTerminalSnr','末端零信噪比','bool'],
  ['debiasedEstimation','去偏估计','bool'],['scaleVPredLoss','缩放 v 预测损失','bool'],
];

const timeProfileFields:Field[] = [
  ['tokens','Token 基准','num',undefined,{min:1,integer:true,optional:true}],
  ['baseTokens','下界 Token','num',undefined,{min:1,integer:true,optional:true}],
  ['maxTokens','上界 Token','num',undefined,{min:1,integer:true,optional:true}],
  ['baseShift','下界偏移','num',undefined,{min:-60,max:60,optional:true}],
  ['maxShift','上界偏移','num',undefined,{min:-60,max:60,optional:true}],
  ['logSigmaMean','Log-Sigma 均值','num',undefined,{min:-60,max:60,optional:true}],
  ['logSigmaStd','Log-Sigma 标准差','num',undefined,{min:Number.MIN_VALUE,optional:true}],
  ['logitLimit','Logit 截断上限','num',undefined,{min:Number.MIN_VALUE,optional:true}],
  ['logitBlend','Logit 混合占比','num',undefined,{min:0,max:1,optional:true}],
];

export function Optimization({form,registry}:{form:Form;registry:OptimizerDescriptor[]}) {
  const setTimeProfile=(path:string,v:unknown)=>{
    const key=path.replace(/^diffusion\.timeProfile\./,'');
    const next={...obj(get(form.sheet.config,'diffusion.timeProfile'))};
    if(v===undefined||v==='')delete next[key];
    else next[key]=v;
    form.set('diffusion.timeProfile',Object.keys(next).length?next:undefined);
  };
  return <>
    <Group title="优化器与分层学习率">
      <OptimizerEditor form={form} registry={registry} full/>
    </Group>
    <Group title="学习率调度" sub={get(form.sheet.config,'scheduler.type')==='constant'?'无预热（若需预热选择 constant_with_warmup）':undefined}>
      <FieldGrid form={form} base="scheduler" fields={scheduler}/>
      {get(form.sheet.config,'scheduler.type')==='piecewise'&&<Pairs form={form} title="分段锚点" path="scheduler.piecewisePoints"
        keys={[[ 'step','起始步数','num'],['lrMultiplier','学习率倍率','num']]} start={items=>({step:items.length?(numeric(items.at(-1)?.step)??0)+100:0,lrMultiplier:1})}/>}
    </Group>
    <Group title="扩散与损失">
      <FieldGrid form={form} base="diffusion" fields={diffusion}/>
      <details><summary className="cursor-pointer font-medium">时间步分布参数</summary>
        <div className="pt-4"><FieldGrid form={form} base="diffusion.timeProfile" fields={timeProfileFields} set={setTimeProfile}/></div>
      </details>
      <MinSnr form={form}/>
    </Group>
  </>;
}

export function Performance({form}:{form:Form}){
  return <>
    <Group title="精度与量化">
      <FieldGrid form={form} base="runtime" fields={[
        ['mixedPrecision','计算精度',['bf16','fp16','fp32']],['loraPrecision','LoRA 精度',['fp32','bf16','fp16']],['savePrecision','保存精度',['bf16','fp16','fp32','fp8']],
        ['quantizeBackend','量化后端',{auto:'自动',torchao:'torchao',bitsandbytes:'bitsandbytes',emulated:'模拟量化'}],
        ['quantizeMode','量化方式',['none','qfloat8','fp8','int8','nf4']],['quantizeGranularity','量化粒度',
          {tensor:'按张量',row:'按行',channel:'按通道'}],['quantizeTextEncoder','量化文本编码器','bool'],
      ]}/>
    </Group>
    <Group title="显存与计算">
      <FieldGrid form={form} base="runtime" fields={[
        ['attentionBackend','注意力后端',attentionOptions],
        ['blocksToSwap','交换层数'],['cpuOffload','分块卸载优化器状态','bool'],['layerOffload','逐层卸载','bool'],
        ['gradientCheckpointing','梯度检查点','bool','反向传播时重新计算中间激活值'],['allowTf32','允许 TF32','bool'],
        ['numWorkers','加载并发数','num','原图使用进程，缓存使用共享内存的线程',{min:0,max:16,integer:true}],['pinMemory','锁页内存','bool'],['prefetchFactor','预取批数'],
        ['torchCompile','torch.compile','bool'],['persistCompileCache','复用编译缓存','bool'],['vaeTiling','VAE 分块','bool'],['vaeSlicing','VAE 切片','bool'],
      ]}/>
    </Group>
    <Group title="进程与多卡">
      <FieldGrid form={form} base="runtime" fields={[
        ['distributedMode','分布式策略',{single:'单进程',ddp:'DDP',fsdp:'FSDP',deepspeed:'DeepSpeed · 单机 ZeRO 0'}],
        ['numProcesses','进程数'],
      ]}/>
      <KeyValueEditor form={form} path="runtime.distributedArgs" title="分布式参数"/>
    </Group>
  </>;
}
