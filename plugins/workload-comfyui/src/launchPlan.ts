import type {Frozen} from './rebuild.js';
import {computeSessionKey,type ComputeSession,type PluginContext} from '@stelaxis/plugin-sdk';
import {z} from 'zod';
import {localChoices} from './syncLaunch.js';
import {environment,planId,type EnvPlan} from './environment.js';
import {ComfyLaunchRequestSchema,type ComfyPresetStore} from './comfyPresets.js';
import {validateGitRef} from './helpers.js';
import {findReusableOverviewSession} from './comfyProviderInspect.js';
import {diskPlan,readRemote,sha,type Channel} from './remote.js';
import {indexModels,localRoot,inspectWorkflows,type Inspection,type ModelDir} from './workflowInspection.js';
import {balance} from './deployment.js';
import {hotInstall} from './hotInstall.js';

export const Choices=z.object({
  fillDependencies:z.boolean().default(false),snapshot:z.boolean().default(false),lockId:sha.optional(),
  preflightId:sha.optional(),allowIncomplete:z.boolean().default(false),
});
export function sources(ctx:PluginContext,config?:string){
  return {root:localRoot(ctx,config),workflows:ctx.settings.get<string>('comfyWorkflowsDir','').trim()};
}
export const needKind={checkpoints:'model',diffusion_models:'model',loras:'lora',vae:'vae',
  text_encoders:'text_encoder',controlnet:'controlnet'} as const;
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
  const folders=sources(ctx,config);
  if(frozen){
    folders.workflows=frozen.root;
    req.syncWorkflows=Object.keys(frozen.hashes);
    req.customNodes=frozen.preset.customNodes;
  }
  const overview=provider&&(launch||req.reuseSession)?await provider.getOverview({bypassCache:true}):null;
  const accountId=launch&&overview?balance(overview):'';
  if(launch&&overview?.sessionsFresh!==true)throw new Error('请先刷新算力会话再启动');
  let live:ComputeSession|null=null,cloud:Awaited<ReturnType<typeof readRemote>>|undefined;
  if(req.reuseSession&&overview&&provider){
    live=findReusableOverviewSession(overview,req.reuseSession,[]);
    if(!live)throw new Error('找不到指定的复用会话');
    requireFree(ctx,live);
    if(live.hardware!==req.hardware)throw new Error('复用会话与所选硬件不一致，请重新选择');
    cloud=await readRemote({provider,session:live,signal},true);
  }
  const report=await inspectWorkflows(ctx,folders.root,folders.workflows,req.syncWorkflows??false,installed,cloud,signal);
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
  if(launch&&!flags.allowIncomplete&&(unknown.length||missing&&!flags.fillDependencies))
    throw new Error(unknown.length?'仍有未识别的工作流依赖':'需要补齐所选工作流的依赖');
  if(launch&&cloud?.alive&&flags.fillDependencies&&extraNodes.length)throw new Error('复用服务不能改装启动环境，请在运行页热装所需节点');
  const assets=(req.cloudModelAssets??[]).map(asset=>({label:asset.filename||asset.repoOrUrl,approxBytes:asset.approxBytes}));
  const localLoras=[...(req.syncLocalLoras??[]),...(req.syncLoras??[])];
  const local=await localChoices(ctx,localLoras,signal);
  for(const {label,approxBytes} of local)assets.push({label,approxBytes});
  if(req.storageFavorite)assets.push({label:req.storageFavorite,approxBytes:undefined});
  if(req.deliverySelection)assets.push({label:'训练产物',approxBytes:undefined});
  if(flags.fillDependencies)for(const item of report.models)if(item.state!=='cloud')assets.push({label:item.file,approxBytes:item.bytes});
  if(report.bytes)assets.push({label:'工作流',approxBytes:report.bytes});
  if(launch&&(req.cloudModelAssets?.length||req.storageFavorite||flags.fillDependencies&&report.models.some(m=>m.sourceId))
    &&!ctx.registry.getStorageProvider())throw new Error('需要启用模型与存储');
  for(const asset of req.cloudModelAssets??[]){
    if(/^[a-z]+:\/\//i.test(asset.repoOrUrl)){
      const url=new URL(asset.repoOrUrl);
      if(url.protocol!=='https:'||url.username||url.password||url.search)throw new Error('请使用不含凭据的 HTTPS 模型源');
    }
  }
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
    accountId,existing:live,lockId:snapshot?.lock,cacheMode:mode,snapshotBytes:snapshot?.archive?.bytes};
}
export type LaunchPlan=Awaited<ReturnType<typeof launchPlan>>;
export async function installMissing(ctx:PluginContext,io:Channel,report:Inspection,root:string){
  const current=await indexModels(root,false,io.signal);
  for(const model of report.models){
    if(model.state==='cloud'||model.state==='unknown')continue;
    const folder:ModelDir=model.folder;
    const file=model.local&&current.get(model.local.id);
    if(!model.sourceId&&!file)throw new Error('工作流所需的本机文件已变化');
    const result=await hotInstall(ctx,io,{kind:needKind[folder],onConflict:'skip',
      ...(model.sourceId?{sourceId:model.sourceId,sourceIdentity:model.identity}:{localPath:file!.path,expectedSha256:model.local?.sha256})},
      {folder,name:model.file});
    if(!result.ok)throw new Error(result.conflict?'同名文件已经存在，未覆盖 · '+model.file:result.error||'工作流资产同步失败');
  }
}
