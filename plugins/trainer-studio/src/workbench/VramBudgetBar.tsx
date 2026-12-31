import React from 'react';
import { estimateVramFromRule, type GpuTier } from '@stelaxis/plugin-sdk';
import { get, numeric, rows, type Form } from './state.js';
import { quiet, red } from './Controls.js';
import { effectiveMinimum, primaryCapacityGb } from '../fallbackLimits.js';

function textOffload(form:Form){
  const cfg=form.sheet.config;
  if(!get(cfg,'caching.cacheTextEmbeddings'))return '未开启文本缓存';
  if(get(cfg,'network.trainTextEncoder')||get(cfg,'network.trainTextEncoder2'))return '训练中的文本编码器无法卸载';
  if(!get(cfg,'caching.cacheTextEmbeddingsToDisk')&&get(cfg,'caching.ramCacheMb')===0)return '文本磁盘缓存和内存缓存均已关闭';
  const training=rows(cfg.datasets).filter(d=>!cfg.validationDataset||d.id!==cfg.validationDataset);
  if(!training.length)return '待选择训练数据集';
  if(training.some(d=>d.shuffleTokens||Number(d.captionDropout)>0||Number(d.tokenDropout)>0))return '标注随训练变化，文本编码器保留在显存中';
  return '';
}
export function cacheSummary(form:Form){
  const cfg=form.sheet.config;
  const saving=form.catalog.packs.find(p=>p.id===cfg.modelPackId)?.vram?.teOffloadSavingGb;
  const vae=get(cfg,'caching.cacheLatents')?'固定图像全部缓存后可卸载 VAE':'未开启潜变量缓存';
  const text=textOffload(form)||('固定文本全部缓存后可卸载文本编码器'+(saving&&saving>0?'，约省显存 '+saving.toFixed(1)+' GB':''));
  return vae+' · '+text;
}
export const tierVram:Partial<Record<GpuTier,number>>={T4:15,L4:22.5,G4:96,A100:40,H100:80};
export function estimatedVram(form:Form){
  const cfg=form.sheet.config;
  const estimate=form.validation?.estimate?.estimatedGb;
  if(estimate!=null)return estimate;
  const pack=form.catalog.packs.find(pack=>pack.id===cfg.modelPackId);
  if(!pack||!pack.vram||form.disabled||get(cfg,'network.type')==='full')return null;
  const global=numeric(cfg.resolution)??pack.dominantResolution;
  const sizes=rows(cfg.datasets).flatMap(row=>Array.isArray(row.resolution)?row.resolution.flatMap(value=>{
    const size=numeric(value);
    return size===null?[]:[size];
  }):[global]);
  const batch=numeric(cfg.batchSize)??1;
  const rank=numeric(get(cfg,'network.linearDim'))??32;
  const quantize=get(cfg,'runtime.quantizeMode');
  return estimateVramFromRule({
    vram:{...pack.vram,minSupportedVramGb:pack.vram.minVramGb,recommendedVramGb:pack.vram.targetVramGb},
    quantize:typeof quantize==='string'&&quantize!=='none',cacheTextEmbeddings:!textOffload(form),
    batchSize:batch,loraRank:rank,resolution:sizes.length?Math.max(...sizes):global,
  }).totalGb;
}
export function VramBudgetBar({form}:{form:Form}){
  const gb=estimatedVram(form), tier=form.sheet.settings.hardware;
  const settings=form.sheet.settings;
  const provider=form.catalog.providers.find(p=>p.id===settings.providerId);
  const min=effectiveMinimum(tier,settings.minVramMib,!!settings.reuseSession,provider?.defaultMinVramMib);
  const capacity=primaryCapacityGb(tier,tierVram[tier]??0,min,provider?.largerTierVramMib)||undefined;
  const over=gb!==null&&capacity!==undefined&&gb>capacity;
  const description=gb===null?'未取得显存估算':`预计显存 ${gb.toFixed(1)} GB${capacity?` / ${tier} ${capacity} GB（档位参考）`:''}`;
  return <div className="col-span-full flex items-center gap-x-3 gap-y-1 flex-wrap" style={over?red:quiet}>
    <span className="text-xs">{description}</span>
    {gb!==null&&capacity!==undefined&&<meter aria-label="预计显存占用" className="h-2 flex-1 min-w-24 accent-[var(--stelaxis-accent)]"
      min={0} max={capacity} value={Math.min(gb,capacity)}/>}
    {over&&<span className="text-xs">高于档位参考容量</span>}
  </div>;
}
