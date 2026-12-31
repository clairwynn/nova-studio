import { validateCloudAsset, verifyCloudAsset, type VerifiedCloudAsset } from './assetPreflight.js';
import { assetTargetKey } from './catalogContract.js';
import { resolveComfyFavorite } from './comfySelections.js';
import type {Frozen} from './rebuild.js';
import {computeSessionKey,type ComputeSession,type PluginContext} from '@stelaxis/plugin-sdk';
import {z} from 'zod';
import {localChoices} from './syncLaunch.js';
import {selectedLocalModels} from './localModelSelection.js';
import {environment,planId,type EnvPlan} from './environment.js';
import {ComfyLaunchRequestSchema,type ComfyPresetStore} from './comfyPresets.js';
import {buildRemoteLoraPath,validateGitRef} from './helpers.js';
import {findReusableOverviewSession,readProviderPendingAllocations} from './comfyProviderInspect.js';
import {diskPlan,readRemote,sha,type Channel} from './remote.js';
import {indexModels,localRoot,localRootAsync,inspectWorkflows,type Inspection,type ModelDir} from './workflowInspection.js';
import {balance} from './deployment.js';
import {hotInstall} from './hotInstall.js';

export const Choices=z.object({
  fillDependencies:z.boolean().default(false),snapshot:z.boolean().default(false),lockId:sha.optional(),
  localModelIds:z.array(sha).max(16).optional(),preflightId:sha.optional(),modelSourceChoices:z.record(z.string().min(1).max(128)).optional(),allowIncomplete:z.boolean().default(false),
});
export function sources(ctx:PluginContext,config?:string){
  return {root:localRoot(ctx,config),workflows:ctx.settings.get<string>('comfyWorkflowsDir','').trim()};
}
export async function sourcesAsync(ctx:PluginContext,config?:string){
  return {root:await localRootAsync(ctx,config),workflows:ctx.settings.get<string>('comfyWorkflowsDir','').trim()};
}
export const needKind={checkpoints:'model',diffusion_models:'model',loras:'lora',vae:'vae',
  text_encoders:'text_encoder',controlnet:'controlnet',clip:'text_encoder',unet:'model',embeddings:'model',upscale_models:'model'} as const;
export function requireFree(ctx:PluginContext,session:ComputeSession){
  const owner=ctx.runs.getSessionLockOwner?.(computeSessionKey(session));
  if(owner)throw new Error('会话正在使用 · '+owner.label);
}
export async function launchPlan(ctx:PluginContext,store:ComfyPresetStore,input:unknown,signal:AbortSignal,
  config?:string,launch=false,frozen?:Frozen){
  const flags=Choices.parse(input),parsed=ComfyLaunchRequestSchema.safeParse(input);
  if(!parsed.success)throw new Error(parsed.error.message);
  const req=parsed.data,preset=frozen?.preset??store.get(req.presetId);
  if(!preset)throw new Error('环境预设不存在');
  const provider=ctx.registry.getComputeProvider(req.providerId);
  if(!provider&&launch)throw new Error('未启用算力插件');
  const env=environment(ctx);
  let snapshot=flags.lockId?env.byId(flags.lockId):env.pinned(preset);
  if(flags.lockId&&!snapshot)throw new Error('指定的环境快照不存在');
  const installed=req.customNodes??preset.customNodes;
  const folders=await sourcesAsync(ctx,config);
  if(frozen){
    folders.workflows=frozen.root;
    req.syncWorkflows=Object.keys(frozen.hashes);
    req.customNodes=frozen.preset.customNodes;
  }
  const overview=provider&&(launch||req.reuseSession)?await provider.getOverview({bypassCache:true}):null;
  const accountId=launch&&overview?balance(overview,req.minBalanceCu):'';
  if(launch&&overview?.sessionsFresh!==true)throw new Error('请先刷新算力会话再启动');
  let live:ComputeSession|null=null,cloud:Awaited<ReturnType<typeof readRemote>>|undefined;
  if(req.reuseSession&&overview&&provider){
    live=findReusableOverviewSession(overview,req.reuseSession,await readProviderPendingAllocations(provider,overview));
    if(!live)throw new Error('找不到指定的复用会话');
    requireFree(ctx,live);
    const hold=ctx.runs.getSessionReleaseHold?.(live);
    if(hold&&hold!=='reused')throw new Error('复用会话正在使用、待核实或尚未归档');
    if(live.hardware!==req.hardware)throw new Error('复用会话与所选硬件不一致，请重新选择');
    cloud=await readRemote({provider,session:live,signal},true);
  }
  const report=await inspectWorkflows(ctx,folders.root,folders.workflows,req.syncWorkflows??false,installed,cloud,signal,flags.modelSourceChoices);
  const extraNodes=report.nodes.flatMap(n=>n.install?[n.install]:[]);
  const allNodes=[...installed];
  if(flags.fillDependencies){
    for(const node of extraNodes){
      const existing=allNodes.find(n=>n.name.toLowerCase()===node.name.toLowerCase());
      if(existing&&existing.repoUrl!==node.repoUrl)throw new Error('无法合并同名节点目录');
      if(!existing)allNodes.push(node);
    }
  }
  const unknown=[...report.nodes.filter(n=>n.state==='unknown').map(n=>n.name),
    ...report.models.filter(m=>m.state==='unknown').map(m=>m.file)];
  const missing=!!extraNodes.length||report.models.some(m=>m.state==='source'||m.state==='local');
  if(launch&&report.models.some(m=>m.candidates?.length))throw new Error('同类同名模型存在多个来源，请选择其中一项');
  if(launch&&!flags.allowIncomplete&&(unknown.length||missing&&!flags.fillDependencies))
    throw new Error(unknown.length?'仍有未识别的工作流依赖':'需要补齐所选工作流的依赖');
  if(launch&&cloud?.alive&&flags.fillDependencies&&extraNodes.length)throw new Error('复用服务不能改装启动环境，请在运行页热装所需节点');
  const storage=ctx.registry.getStorageProvider();
  const checkedAssets: VerifiedCloudAsset[]=[];
  const targets=new Set();
  for(const asset of req.cloudModelAssets??[]){
    validateCloudAsset(asset);
    const check=launch?await verifyCloudAsset(storage,asset,{preferMirror:req.preferMirror,signal})
      :{asset,label:asset.filename??asset.role,approxBytes:asset.approxBytes};
    for(const file of check.files??[check.asset]){
      const target=assetTargetKey(file);
      if(target&&targets.has(target))throw new Error('多个云端模型指向同一目标，请保留其中一个');
      if(target)targets.add(target);
    }
    checkedAssets.push(check);
  }
  const assets=checkedAssets.map(({label,approxBytes})=>({label,approxBytes}));
  const localLoras=[...(req.syncLocalLoras??[]),...(req.syncLoras??[])];
  const local=await localChoices(ctx,localLoras,signal);
  for(const {label,approxBytes} of local){
    const target=buildRemoteLoraPath(label).replace('/content/ComfyUI/models/','').toLowerCase();
    if(targets.has(target))throw new Error('两个选中的模型指向同一位置');
    targets.add(target);assets.push({label,approxBytes});
  }
  const selectedModels=await selectedLocalModels(folders.root,flags.localModelIds??[],signal);
  for(const model of selectedModels){
    const target=(model.folder+'/'+model.file).toLowerCase();
    if(targets.has(target))throw new Error('本机模型与云端模型指向同一位置');
    targets.add(target);assets.push({label:target,approxBytes:model.bytes});
  }
  let favoriteAsset: VerifiedCloudAsset['asset'] | undefined;
  if(req.storageFavorite){
    const favorite=await resolveComfyFavorite(ctx,req.storageFavorite,req.storageFavoriteIdentity);
    const check=launch?await verifyCloudAsset(favorite.provider,favorite.asset,{preferMirror:req.preferMirror,signal}):null;
    favoriteAsset=check?.asset;
    const target=favorite.targetDir.replace('/content/ComfyUI/models/','')+'/'+favorite.targetFile;
    if(targets.has(target.toLowerCase()))throw new Error('收藏与另一所选模型指向同一位置');
    targets.add(target.toLowerCase());
    assets.push({label:favorite.id,approxBytes:check?.approxBytes??favorite.asset.approxBytes});
  }
  if(req.deliverySelection)assets.push({label:'训练产物',approxBytes:undefined});
  if(flags.fillDependencies)for(const item of report.models){
    if(item.state==='cloud'||selectedModels.some(model=>model.folder===item.folder&&model.file===item.file))continue;
    if(launch&&item.sourceId){
      const favorite=await resolveComfyFavorite(ctx,item.sourceId,item.identity);
      const check=await verifyCloudAsset(favorite.provider,favorite.asset,{preferMirror:req.preferMirror,signal});
      assets.push({label:item.file,approxBytes:check.approxBytes??item.bytes});
    }else assets.push({label:item.file,approxBytes:item.bytes});
  }
  if(report.bytes)assets.push({label:'工作流',approxBytes:report.bytes});
  const plan:EnvPlan={ref:validateGitRef(preset.comfyRef||ctx.settings.get<string>('comfyPinnedRef','master')||'master'),
    nodes:allNodes,extra:preset.extraPipPackages??[]};
  const mode=env.mode();
  if(!snapshot&&!cloud?.alive&&mode!=='ephemeral'){
    const wanted=planId(plan);
    snapshot=env.list().find(s=>s.plan===wanted&&s.mode===mode&&s.archive);
  }
  if(snapshot&&snapshot.plan!==planId(plan)&&
    (snapshot.environment.commit!==plan.ref||snapshot.environment.nodes.length!==plan.nodes.length||
      snapshot.environment.nodes.some(n=>!plan.nodes.some(p=>p.name===n.name&&p.repoUrl===n.repo&&p.ref===n.commit))))
    throw new Error('启动环境已变更，无法应用所选环境锁');
  const disk=diskPlan(assets,allNodes.length,cloud?.available,snapshot?.mode===mode?snapshot?.archive?.bytes:undefined,cloud?.alive);
  if(launch&&mode==='remote_drive'&&!provider?.mountStorage&&!live?.driveMounted)throw new Error('算力插件不支持挂载云盘缓存');
  return {req:{...req,providerId:provider?.id,requireVisibleSession:!!req.reuseSession,useDrive:mode==='remote_drive',
    autoStopMin:null,customNodes:allNodes},flags,report,folders,assets,unknown,missing,plan,disk,preset,local,
    selectedModels,favoriteAsset,accountId,checkedAssets:checkedAssets.map(item=>item.asset),
    transferAssets:checkedAssets.flatMap(item=>item.files??[item.asset]),existing:live,lockId:snapshot?.lock,cacheMode:mode,snapshotBytes:snapshot?.archive?.bytes};
}
export type LaunchPlan=Awaited<ReturnType<typeof launchPlan>>;
export async function installMissing(ctx:PluginContext,io:Channel,report:Inspection,root:string,selected:LaunchPlan['selectedModels']=[]){
  const explicit=new Set(selected.map(model=>model.folder+'/'+model.file));
  const current=await indexModels(root,false,io.signal);
  for(const model of report.models){
    if(model.state==='cloud'||model.state==='unknown'||explicit.has(model.folder+'/'+model.file))continue;
    const folder:ModelDir=model.folder;
    const file=model.local&&current.get(model.local.id);
    if(!model.sourceId&&!file)throw new Error('工作流所需的本机文件已变化');
    const result=await hotInstall(ctx,io,{kind:needKind[folder],onConflict:'skip',
      ...(model.sourceId?{sourceId:model.sourceId,sourceIdentity:model.identity}:{localPath:file!.path,expectedSha256:model.local?.sha256})},
      {folder,name:model.file});
    if(!result.ok)throw new Error(result.conflict?'同名文件已经存在，未覆盖 · '+model.file:result.error||'工作流资产同步失败');
  }
}
