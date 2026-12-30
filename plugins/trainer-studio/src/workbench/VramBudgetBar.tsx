import React from 'react';
import { estimateVramFromRule, type GpuTier } from '@stelaxis/plugin-sdk';
import { get, numeric, rows, type Form } from './state.js';
import { quiet, red } from './Controls.js';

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
    quantize:typeof quantize==='string'&&quantize!=='none',cacheTextEmbeddings:get(cfg,'caching.cacheTextEmbeddings')===true,
    batchSize:batch,loraRank:rank,resolution:sizes.length?Math.max(...sizes):global,
  }).totalGb;
}
export function VramBudgetBar({form}:{form:Form}){
  const gb=estimatedVram(form), tier=form.sheet.settings.hardware;
  const capacity=tierVram[tier];
  const over=gb!==null&&capacity!==undefined&&gb>capacity;
  const description=gb===null?'未取得显存估算':`预计显存 ${gb.toFixed(1)} GB${capacity?` / ${tier} ${capacity} GB（档位参考）`:''}`;
  return <div className="col-span-full flex items-center gap-x-3 gap-y-1 flex-wrap" style={over?red:quiet}>
    <span className="text-xs">{description}</span>
    {gb!==null&&capacity!==undefined&&<meter aria-label="预计显存占用" className="h-2 flex-1 min-w-24 accent-[var(--stelaxis-accent)]"
      min={0} max={capacity} value={Math.min(gb,capacity)}/>}
    {over&&<span className="text-xs">高于档位参考容量</span>}
  </div>;
}
