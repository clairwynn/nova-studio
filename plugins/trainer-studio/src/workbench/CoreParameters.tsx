import React from 'react';
import { Select } from '@stelaxis/ui';
import { attentionOptions, scheduleOptions, type OptimizerDescriptor } from '../trainFields.js';
import { Area, FieldGrid, quiet } from './Controls.js';
import { Band, DailySheet, ModelSummary } from './CoreLayout.js';
import { OptimizerEditor } from './OptimizerEditor.js';
import { withResolution } from './parameterImport.js';
import { get, locked, numeric, rows, type Form } from './state.js';

const resolutions=[512,768,1024,1280,1536];
export function CoreParameters({form,registry}:{form:Form;registry:OptimizerDescriptor[]}){
  const {config,settings}=form.sheet;
  const pack=form.catalog.packs.find(item=>item.id===config.modelPackId);
  const resolution=numeric(config.resolution)??pack?.dominantResolution??1024;
  const custom=!resolutions.includes(resolution)||typeof config.resolution==='string';
  const [manualCustom,setManualCustom]=React.useState(false);
  React.useEffect(()=>{
    const n=numeric(config.resolution);
    if(n!==null&&resolutions.includes(n))setManualCustom(false);
  },[config.resolution]);
  const showCustom=manualCustom||custom;
  const dataset=rows(config.datasets).filter(item=>!item.isReg&&(!config.validationDataset||item.id!==config.validationDataset));
  const batch=(numeric(config.batchSize)??1)*(numeric(config.gradAccum)??1)*
    (get(config,'runtime.distributedMode')==='single'?1:numeric(get(config,'runtime.numProcesses'))??1);
  const steps=config.horizonMode==='steps'?numeric(config.steps):null;
  const saveSteps=numeric(get(config,'saving.saveEverySteps'));
  const saveEpochs=numeric(get(config,'saving.saveEveryEpochs'));
  const albumImages=dataset.reduce((sum,item)=>{
    const entry=form.catalog.albums.find(a=>a.id===item.id&&a.provider===settings.datasetProviderId)??
      form.catalog.albums.find(a=>a.id===item.id);
    return sum+(entry?.images??0)*(numeric(item.repeats)??1);
  },0);
  const epochs=config.horizonMode==='epochs'?numeric(config.epochs):steps&&albumImages?steps*batch/albumImages:null;
  const saveCount=config.horizonMode==='epochs'
    ?(epochs&&saveEpochs?Math.ceil(epochs/saveEpochs):null)
    :(steps&&saveSteps?Math.ceil(steps/saveSteps):null);
  const lengthReadout=[
    saveCount?`共保存 ${saveCount} 份`:'',
    `有效批大小 ${batch}`,
    epochs!==null?`约合 ${epochs.toLocaleString('zh-CN',{maximumFractionDigits:2})} Epoch`:'',
  ].filter(Boolean).join(' · ');
  const dim=numeric(get(config,'network.linearDim'));
  const alpha=numeric(get(config,'network.linearAlpha'));
  const networkRatio=get(config,'network.type')!=='full'&&dim&&alpha?'缩放比 α/r = '+(alpha/dim).toFixed(2):undefined;
  const teSaving=pack?.vram?.teOffloadSavingGb;
  const cacheSub=teSaving&&teSaving>0
    ?`预计算完成后卸载冻结的 VAE / TE，约省显存 ${teSaving.toFixed(1)} GB`
    :'固定特征可预计算，完成后卸载冻结的 VAE / 文本编码器';
  const updateResolution=(_:string,size:unknown)=>form.change(sheet=>locked(sheet.config)?sheet:{...sheet,config:withResolution(sheet.config,size)});
  return <DailySheet>
    <Band title="项目与模型" sub="展开选择组件与版本">
      <FieldGrid form={form} fields={[[ 'jobName','任务名称','text' ],['triggerWord','触发词','text']]}/>
      <ModelSummary form={form}/>
    </Band>
    <Band title="尺寸与训练长度" sub={lengthReadout}>
      <Area title="全局训练分辨率" tip="每个数据集可在「网络与数据」设置自己的分辨率。">
        <Select aria-label="训练分辨率档位" value={showCustom?'custom':resolution} disabled={form.disabled}
          onChange={e=>{const next=e.target.value;setManualCustom(next==='custom');if(next!=='custom')updateResolution('resolution',Number(next));}}>
          {resolutions.map(size=><option key={size} value={size}>{size} px</option>)}<option value="custom">自定义</option>
        </Select>
      </Area>
      {showCustom&&<FieldGrid form={form} data={{resolution:config.resolution??resolution}}
        fields={[[ 'resolution','自定义分辨率','num',undefined,{min:64,max:16384,integer:true,unit:'px'} ]]} set={updateResolution}/>}
      <FieldGrid form={form} fields={[
        ['bucketing.enabled','分辨率分桶','bool'],['bucketing.step','分桶步长','num',undefined,{min:1,integer:true,unit:'px'}],
        ['horizonMode','计量方式',{steps:'按步数',epochs:'按轮数'}],config.horizonMode==='epochs'?['epochs','总轮数']:['steps','总步数'],
        config.horizonMode==='epochs'?['saving.saveEveryEpochs','每隔几轮保存']:['saving.saveEverySteps','每隔几步保存'],
      ]}/>
    </Band>
    <Band title="网络与精度" sub={networkRatio}>
      <FieldGrid form={form} fields={[
        ['network.type','网络结构',['lora','locon','loha','lokr','dora','oft','boft','full']],
        ['network.linearDim','线性层维度'],['network.linearAlpha','线性层 Alpha'],['network.trainTextEncoder','训练 TE','bool','训练文本编码器'],
        ['runtime.mixedPrecision','混合精度',['bf16','fp16','fp32']],['runtime.loraPrecision','LoRA 精度',['fp32','bf16','fp16']],
        ['runtime.attentionBackend','注意力后端',attentionOptions],
      ]}/>
    </Band>
    <Band title="优化与调度" sub={get(config,'scheduler.type')==='constant'?'无预热（若需预热选择 constant_with_warmup）':undefined}>
      <OptimizerEditor form={form} registry={registry}/>
      <FieldGrid form={form} fields={[
        ['scheduler.type','学习率调度',scheduleOptions],
        ['scheduler.warmupSteps','预热步数','num','无预热（若需预热选择 constant_with_warmup）'],
      ]}/>
    </Band>
    <Band title="吞吐与显存" sub={cacheSub}>
      <FieldGrid form={form} fields={[
        ['batchSize','每批大小'],['gradAccum','梯度累积'],['runtime.numWorkers','加载并发数','num',undefined,{min:0,max:16,integer:true,unit:'线程'}],
        ['runtime.gradientCheckpointing','梯度检查点','bool'],
        ['caching.cacheLatents','潜变量缓存','bool'],['caching.cacheLatentsToDisk','潜变量写入磁盘','bool'],
        ['caching.cacheTextEmbeddings','文本缓存','bool'],['caching.cacheTextEmbeddingsToDisk','文本嵌入写入磁盘','bool'],
      ]}/>
    </Band>
    <Band title="常用开关">
      <FieldGrid form={form} fields={[
        ['saving.ema.enabled','开启 EMA','bool'],['saving.ema.decay','EMA 衰减率'],['sampling.enabled','定时采样','bool'],
      ]}/>
      <MinSnr form={form}/>
    </Band>
  </DailySheet>;
}
export function MinSnr({form}:{form:Form}){
  const enabled=get(form.sheet.config,'diffusion.minSnrGamma')!=null;
  const scheduler=String(get(form.sheet.config,'diffusion.noiseScheduler')??'').toLowerCase();
  const pack=form.catalog.packs.find(item=>item.id===form.sheet.config.modelPackId);
  const family=String(pack?.inspectionFamily??pack?.family??form.sheet.config.modelPackId??'');
  const flow=scheduler?scheduler.includes('flow'):['moss_image','krea2','anima'].includes(family);
  return <>
    <FieldGrid form={form} data={{enabled}} fields={[[ 'enabled','Min-SNR','bool' ]]}
      set={(_,next)=>form.set('diffusion.minSnrGamma',next?5:null)}/>
    <FieldGrid form={form} fields={[[ 'diffusion.minSnrGamma','Min-SNR 系数','nullable',undefined,
      {disabled:!enabled,min:Number.MIN_VALUE} ]]}/>
    <p className="col-span-full text-xs" style={quiet}>{flow?'当前目标为 Flow Matching，Min-SNR 仅对噪声预测 / v 预测目标生效。':'适用于噪声预测 / v 预测目标。'}</p>
  </>;
}
