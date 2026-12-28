import type { RunRecord, TrainingHandoff } from '@stelaxis/plugin-sdk';
import { datasetId, engine, obj, post, readOnly, startSettings, value,
  type Catalog, type Data, type Evidence, type Host, type Mode, type Sheet } from './state.js';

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
  settings.datasetProviderId=value(run.config.datasetProviderId)||datasetId;
  settings.smoke=mode==='engine'&&run.config.smoke===true;
  settings.cache=catalog.storage&&run.config.cache===true;
  settings.mirror=catalog.storage&&run.config.mirror===true;
  settings.useDrive=catalog.drive&&run.config.useDrive===true;
  settings.driveSubdir=value(run.config.driveSubdir)||'Stelaxis';
  settings.prepareEnv=run.config.prepareEnv===true;
  settings.autoStopOnFinish=false;
  settings.minVramMib=Number(run.config.minVramMib??0);
  if(mode==='engine'&&extra.stelaxisProofId){
    const res=await host.fetchJson<{evidence?:Evidence;assets?:Record<string,string>}>(engine+'/models/proof',post({
      proofId:extra.stelaxisProofId,modelPackId:cfg.modelPackId,
    }));
    settings.evidence=res.evidence??undefined;
    settings.assets=res.assets??{};
    if(!res.evidence)host.toast('warning','请重新检查模型来源');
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
    if(extra.initSha256)settings.initSha256=value(extra.initSha256);
  }
  return {mode, sheet:{config:cfg,settings} satisfies Sheet};
}
