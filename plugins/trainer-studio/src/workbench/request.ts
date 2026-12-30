import { isProtected, obj, rows, type Data, type Form } from './state.js';
import type { DeviceState } from './HardwareStep.js';
import { tierVram } from './VramBudgetBar.js';

export type Intent = 'start'|'queue'|'pipeline'|'grid';
export interface Estimate { estimatedGb:number|null; estimatedSeconds:number|null; estimatedSteps:number|null; precision:string }
export interface Review { sha256:string; required:boolean; stages:string[] }
export interface Issue {field:string;code:string;fact:string}
export interface Validation { ok:boolean; errors:Issue[]; risks:Issue[]; estimate?:Estimate; config?:Data; executionReview?:Review }
export interface Check { id:string; label:string; severity:'ok'|'warning'|'error'; detail:string }
export interface Preview {
  ok:boolean; checks:Check[]; estimate?:Estimate; risks:Issue[]; riskId:string; estimatedCu:number|null;
  accountId:string; availableVramGb:number; transferBytes?:number; remoteDiskBytes?:number; assetSizesIncomplete?:boolean;
}
export function requestFor(form:Form,device:DeviceState,cfg:Data,pausedRunId?:string) {
  const s=form.sheet.settings;
  const native=cfg.mode==='engine';
  const ds=rows(cfg.datasets).find(d=>!d.isReg);
  const provider=form.catalog.providers.find(p=>p.id===s.providerId);
  const reuse=device.info?.sessions.find(item=>item.id===s.reuseSession);
  const auto=!!s.autoStopOnFinish && !isProtected(s.hardware) && !isProtected(reuse?.gpuName??'') && !s.reuseSession && !pausedRunId;
  const useDrive=!!(provider?.mount&&form.catalog.drive&&s.useDrive);
  const sortedFallbacks=!s.reuseSession&&!isProtected(s.hardware)&&s.fallbackTiers?.length
    ?[...new Set(s.fallbackTiers)].sort((a,b)=>(tierVram[b]??0)-(tierVram[a]??0)):undefined;
  const fallbacks=sortedFallbacks?.length?sortedFallbacks:undefined;
  const payload={
    engineId:'stelaxis.training-engine',providerId:s.providerId,hardware:s.hardware,fallbackTiers:fallbacks,
    reuseSession:s.reuseSession,minVramMib:s.minVramMib,expectedAccountId:device.info?.accountId,
    autoStopOnFinish:auto,smoke:native&&s.smoke,autoRelayOnDisconnect:native&&s.autoRelayOnDisconnect&&form.catalog.workflow,
    datasetId:ds?.id,datasetProviderId:ds?.id?s.datasetProviderId:undefined,jobName:cfg.jobName,
    profileId:native?cfg.modelPackId:'script',steps:cfg.steps,learningRate:obj(cfg.optimizer).lr,
    loraRank:obj(cfg.network).linearDim,batchSize:cfg.batchSize,gradAccum:cfg.gradAccum,
    storageFavorite:native?s.favorite?.id:undefined,storageFavoriteIdentity:native?s.favorite?.identity:undefined,
    useDrive,driveSubdir:useDrive?s.driveSubdir:'Stelaxis',prepareEnv:native&&s.prepareEnv,
    cache:form.catalog.storage&&s.cache,mirror:form.catalog.storage&&s.mirror,pausedRunId,
    extraConfig:{stelaxisV3:cfg,stelaxisProofId:native?s.evidence?.proofId:undefined,
      stelaxisHandoff:native?s.handoff:undefined,stelaxisArtifactId:native&&s.handoff?s.handoffArtifactId:undefined,initSha256:native?s.initSha256:undefined},
  };
  return JSON.parse(JSON.stringify(payload)) as Data;
}
export function targetFor(request:Data){
  const {providerId,hardware,fallbackTiers,reuseSession,minVramMib,expectedAccountId,acceptedRiskId}=request;
  return {providerId,hardware,...(fallbackTiers!==undefined?{fallbackTiers}:{}),reuseSession,minVramMib,expectedAccountId,acceptedRiskId};
}
