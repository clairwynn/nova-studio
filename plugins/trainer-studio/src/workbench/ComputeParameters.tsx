import React from 'react';
import { Input } from '@stelaxis/ui';
import { Area, FieldGrid, Group, Pairs, type Field } from './Controls.js';
import { get, value, type Form } from './state.js';

const optimizers = ['adamw','adamw8bit','adam8bit','adafactor','prodigy','prodigy8bit','lion','lion8bit','came',
  'ademamix8bit','automagic','dadapt_adam','dadapt_lion','adamw_schedulefree','prodigy_schedulefree'];
const rates:Field[] = [
  ['lr','主学习率','num','每次参数更新的步长'],['unetLr','主干学习率','nullable'],['textEncoderLr','文本编码器 1 学习率','nullable'],
  ['textEncoder2Lr','文本编码器 2 学习率','nullable'],['loraPlusLrRatio','LoRA+ 学习率倍率','nullable','B 矩阵相对 A 矩阵的学习率倍率'],
  ['weightDecay','权重衰减'],['maxGradNorm','梯度裁剪上限'],['args','优化器参数','json','传给优化器构造函数的键值对'],
];
const scheduler:Field[] = [
  ['type','学习率曲线',['constant','constant_with_warmup','linear','cosine','cosine_with_restarts','polynomial','inverse_sqrt','rex','piecewise']],
  ['warmupSteps','预热步数'],['warmupRatio','预热占比','nullable'],['numCycles','周期数'],['power','多项式指数'],
  ['minLrRatio','最低学习率比例'],['args','调度器参数','json'],
];
const diffusion:Field[] = [
  ['noiseScheduler','噪声调度器','optional'],['timestepSampling','时间步采样',
    ['uniform','sigmoid','shift','flux_shift','weighted','linear','sigma','truncated_logit_normal','lognorm_blend']],
  ['discreteFlowShift','流匹配偏移'],['weightingScheme','加权方案',['none','sigma_sqrt','cosmap','mode','logit_normal']],
  ['minSnrGamma','Min-SNR 系数','nullable'],['noiseOffset','噪声偏移'],['multiresNoiseIterations','多尺度噪声层数'],
  ['multiresNoiseDiscount','多尺度噪声衰减'],['ipNoiseGamma','输入扰动系数'],['lossType','损失函数',['l2','l1','huber','smooth_l1']],
  ['huberC','Huber 系数'],['huberSchedule','Huber 曲线',['constant','snr','exponential']],
  ['distilledGuidanceScale','蒸馏引导强度','nullable'],['vParameterization','v 预测','bool'],['zeroTerminalSnr','末端零信噪比','bool'],
  ['debiasedEstimation','去偏估计','bool'],['scaleVPredLoss','缩放 v 预测损失','bool'],
];

export function Optimization({form}:{form:Form}) {
  return <>
    <Group title="优化器与分层学习率">
      <Area title="优化器" tip="可选择内置算法或输入已安装的完整模块类名">
        <Input list="training-optimizers" aria-label="优化器" placeholder="名称或 module.ClassName"
          value={value(get(form.sheet.config,'optimizer.type'))} disabled={form.disabled}
          onChange={e=>form.set('optimizer.type',e.target.value)}/>
        <datalist id="training-optimizers">{optimizers.map(name=><option key={name} value={name}/>)}</datalist>
      </Area>
      <FieldGrid form={form} base="optimizer" fields={rates}/>
    </Group>
    <Group title="学习率调度">
      <FieldGrid form={form} base="scheduler" fields={scheduler}/>
      {get(form.sheet.config,'scheduler.type')==='piecewise'&&<Pairs form={form} title="分段锚点" path="scheduler.piecewisePoints"
        keys={[[ 'step','起始步数','num'],['lrMultiplier','学习率倍率','num']]} start={{step:0,lrMultiplier:1}}/>}
    </Group>
    <Group title="扩散与损失"><FieldGrid form={form} base="diffusion" fields={diffusion}/></Group>
  </>;
}

export function Performance({form}:{form:Form}){
  return <>
    <Group title="精度与量化">
      <FieldGrid form={form} base="runtime" fields={[
        ['mixedPrecision','计算精度',['bf16','fp16','fp32']],['savePrecision','保存精度',['bf16','fp16','fp32','fp8']],
        ['quantizeMode','量化方式',['none','qfloat8','fp8','int8','nf4']],['quantizeGranularity','量化粒度',
          {tensor:'按张量',row:'按行',channel:'按通道'}],['quantizeTextEncoder','量化文本编码器','bool'],
      ]}/>
    </Group>
    <Group title="显存与计算">
      <FieldGrid form={form} base="runtime" fields={[
        ['attentionBackend','注意力后端',{sdpa:'SDPA',flash:'Flash',xformers:'xFormers',sage:'Sage · 近似梯度',math:'数学计算'}],
        ['blocksToSwap','交换层数'],['cpuOffload','CPU 卸载','bool'],['layerOffload','逐层卸载','bool'],
        ['gradientCheckpointing','梯度检查点','bool','反向传播时重新计算中间激活值'],['allowTf32','允许 TF32','bool'],
        ['torchCompile','torch.compile','bool'],['vaeTiling','VAE 分块','bool'],['vaeSlicing','VAE 切片','bool'],
      ]}/>
    </Group>
    <Group title="进程与多卡">
      <FieldGrid form={form} base="runtime" fields={[
        ['distributedMode','分布式策略',{single:'单进程',ddp:'DDP',fsdp:'FSDP',deepspeed:'DeepSpeed'}],
        ['numProcesses','进程数'],['distributedArgs','分布式参数','json'],
      ]}/>
    </Group>
  </>;
}
