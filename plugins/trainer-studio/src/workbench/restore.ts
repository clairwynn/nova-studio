import type { CloudReceipt } from './modelSources.js';
import type { RunRecord, TrainingHandoff } from '@stelaxis/plugin-sdk';
import { datasetId, engine, isProtected, obj, post, readOnly, startSettings, studio, value,
  type Catalog, type Data, type Evidence, type Host, type Mode, type Sheet } from './state.js';
import { fallbackChoices } from './fallbackChoices.js';
import { requiresNativeBf16 } from '../fallbackLimits.js';

export type Restore='replay'|'initWeightsPath'|'resumeStatePath';
export async function restoreSheet(host:Host,catalog:Catalog,run:RunRecord,method:Restore,paused?:Data){
  if(readOnly(run))throw new Error('旧版引擎已退役');
  const extra=obj(run.config.extraConfig);
  const cfg=structuredClone(paused??obj(extra.stelaxisV3));
  const mode:Mode=cfg.mode==='engine'?'engine':'script';
  const provider=catalog.providers.find(p=>p.id===run.providerId);
  const hardware=provider?.tiers.find(t=>t===run.config.hardware);
  const settings=startSettings(catalog,hardware??'L4');
  settings.providerId=run.providerId;
  if(!provider)host.toast('warning','原算力插件暂不可用',run.providerId);
  const favorite=value(run.config.storageFavorite), favoriteIdentity=value(run.config.storageFavoriteIdentity);
  if(catalog.storage&&favorite&&favoriteIdentity){
    try{settings.favorite=await host.fetchJson<NonNullable<Sheet['settings']['favorite']>>(studio+'/v3/favorite',post({
      storageFavorite:favorite,storageFavoriteIdentity:favoriteIdentity,
    }));}catch{host.toast('warning','原收藏来源暂不可用',favorite);}
  }
  settings.datasetProviderId=value(run.config.datasetProviderId)||datasetId;
  settings.smoke=mode==='engine'&&run.config.smoke===true;
  settings.cache=catalog.storage&&run.config.cache===true;
  settings.mirror=catalog.storage&&run.config.mirror===true;
  settings.useDrive=catalog.drive&&run.config.useDrive===true;
  settings.driveSubdir=value(run.config.driveSubdir)||'Stelaxis';
  settings.prepareEnv=run.config.prepareEnv===true;
  settings.autoStopOnFinish=false;
  const minimum=Number(run.config.minVramMib??0);
  settings.minVramMib=Number.isSafeInteger(minimum)&&[0,22528,40960,76800].includes(minimum)?minimum:0;
  if(method==='replay'&&!paused&&hardware&&!isProtected(hardware)&&Array.isArray(run.config.fallbackTiers)){
    const saved=new Set(run.config.fallbackTiers);
    const restored=fallbackChoices(provider,hardware,settings.minVramMib)
      .filter(t=>saved.has(t)&&(t!=='T4'||!requiresNativeBf16(mode,cfg)));
    if(restored.length<saved.size)host.toast('warning','原降档备选中有不可用的档位，已排除。请核对算力设置。');
    if(restored.length)settings.fallbackTiers=restored;
  }
  if(mode==='engine'&&extra.stelaxisProofId){
    try{
      const res=await host.fetchJson<Partial<CloudReceipt>&{evidence?:Evidence;assets?:Record<string,string>}>(engine+'/models/proof',post({
        proofId:extra.stelaxisProofId,modelPackId:cfg.modelPackId,
      }));
      settings.evidence=res.evidence??undefined;
      settings.assets=res.assets??{};
      if(res.sources){settings.modelSourceMode='cloud';settings.modelSources=res.sources;settings.modelComponents=res.components;}
    }catch{}
    if(!settings.evidence)host.toast('warning','模型来源凭证暂不可用');
  }
  if(method!=='replay'){
    const source=run.metrics.verifiedHandoff;
    if(!source||method==='resumeStatePath'&&!source.state)throw new Error('未找到已同步的断点');
    const handoff:TrainingHandoff={...source,runId:run.id,handoffMode:method};
    cfg.rawOverride={locked:false,content:'',format:'json'};
    cfg.resumeStatePath=method==='resumeStatePath'?source.state!.path:'';
    cfg.initWeightsPath=method==='initWeightsPath'?source.weights.path:'';
    settings.handoff=handoff;
  }else{
    if(extra.stelaxisHandoff)settings.handoff=structuredClone(extra.stelaxisHandoff) as TrainingHandoff;
    if(settings.handoff&&typeof extra.stelaxisArtifactId==='string')settings.handoffArtifactId=extra.stelaxisArtifactId;
    if(extra.initSha256)settings.initSha256=value(extra.initSha256);
  }
  return {mode, sheet:{config:cfg,settings} satisfies Sheet};
}
