import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { computeSessionKey, isTerminalRunStatus, TrainControlCommandSchema, VALID_GPU_TIERS,
  type PluginContext, type PluginHttpResponse, type RunRecord, type TrainingWorkloadCancelResult } from '@stelaxis/plugin-sdk';
import type { TrainStartController } from '../trainRunner.js';
import { checkedRun, controlsFor, emergencyStop, liveIdentity } from './commands.js';
import { nextHandoff, resumeFiles, verifyLocal } from './checkpoints.js';
import { record, sameSession, text } from './compute.js';
import { lock, reattach, safeMessage, type Active } from './lifecycle.js';
import { CheckError, nativeId, prepare, type Body } from './prepare.js';
import { fromRequest, lookup, references, submit } from './submission.js';
import { registerLocalModelScan } from './localModelScan.js';
import { registerArtifactResume } from './artifactResume.js';
import { registerCloudRoutes } from './cloudRoutes.js';
import { hardwareStatus, workbenchCatalog } from './catalog.js';
import { favoriteSummary, selectedFavorite } from './favorite.js';
import { resume, resumePayload } from './resume.js';
import { isProtectedGpu, shQuote } from '../policy.js';
import { resolveTrainingDataset } from '../trainingDataset.js';

const empty=z.object({}).strict();
const idValue=z.string().min(1).max(192).regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/u);
const bodyValue=z.record(z.unknown());
const resumeTarget=z.object({
  providerId:idValue,hardware:z.enum(VALID_GPU_TIERS),fallbackTiers:z.array(z.enum(VALID_GPU_TIERS)).max(4).optional(),
  reuseSession:z.string().min(1).max(256).optional(),
  minVramMib:z.number().int().safe().nonnegative().optional(),expectedAccountId:z.string().min(1).max(180).optional(),
  acceptedRiskId:z.string().regex(/^[a-f0-9]{64}$/i).optional(),
}).strict();
const confirmation=z.object({confirmRunId:idValue}).strict();
const historyKey='workbench-hidden-runs';
const localPath=z.string().trim().min(1).max(4096).regex(/^[^\p{Cc}]+$/u);
const favoriteBody=z.object({storageFavorite:idValue,storageFavoriteIdentity:z.string().regex(/^[a-f0-9]{64}$/i)}).strict();
const hardwareBody=z.object({providerId:idValue,refresh:z.boolean().optional()}).strict();
const checkWeightBody=z.object({path:localPath,sha256:z.string().regex(/^[a-f0-9]{64}$/i).optional()}).strict();
const resumeBody=z.object({target:resumeTarget.optional()}).strict();
const datasetReviewBody=z.union([
  z.object({localDatasetPath:localPath}).strict(),
  z.object({datasetId:z.string().min(1).max(255),datasetProviderId:idValue}).strict(),
]);

export function registerNative(ctx: PluginContext, root: () => string, previous: TrainStartController) {
  registerCloudRoutes(ctx);
  registerArtifactResume(ctx);
  registerLocalModelScan(ctx);
  const active: Active = new Map();
  const releaseMutex=new Set<string>();
  const control = controlsFor(ctx, active);
  const owns = (r: RunRecord | null) => !!r && !r.legacyReadOnly && r.engineId === nativeId && r.pluginId === ctx.pluginId;
  const controller: TrainStartController = {
    clearCaches: () => previous.clearCaches(),
    startTraining: async (p, opts) => p.engineId === nativeId || record(p.extraConfig).stelaxisV3 !== undefined
      ? submit(ctx, active, root, p, opts) : previous.startTraining(p, opts),
    findRunByIdempotencyKey: key => lookup(ctx, key) ?? previous.findRunByIdempotencyKey(key),
  };
  const getRun = (id: string) => checkedRun(ctx, id);
  const current = (id: string) => {
    const ctrl = active.get(id);
    if (!ctrl) throw new Error('当前训练未接入监控');
    return ctrl;
  };
  const startResume = (id: string, selected?: Body) => {
    if(releaseMutex.has(id))throw new Error('会话正在释放');
    return resume(ctx, active, root(), id, selected);
  };

  async function stop(id: string): Promise<TrainingWorkloadCancelResult> {
    const run = getRun(id);
    if(releaseMutex.has(id))return {accepted:false,error:'会话正在释放'};
    if (run.config.launchPending === true) {
      return {accepted:false,error:'正式启动结果待核对，请先接回原会话'};
    }
    if (run.status === 'paused' && !active.has(id)) {
      const saved = ctx.runs.updateRun(id, { status: 'stopped', metrics: { message: '已结束暂停任务，完整状态与会话保留' } });
      return saved?.status === 'stopped' ? {accepted:true} : {accepted:false,error:'暂停任务记录已变化'};
    }
    const ctrl = current(id);
    if (run.status === 'running' && run.config.mode==='script') {
      if(ctrl.gracefulStopRequested)return {accepted:true};
      const {remote,provider,session}=await liveIdentity(ctx,run,ctrl);
      const marker=remote.remoteRunDir+'/.stelaxis_graceful_stop';
      const script='umask 077; test -d '+shQuote(remote.remoteRunDir)+' && test ! -L '+shQuote(marker)+' && touch -- '+shQuote(marker);
      const result=await provider.exec(session,script,{timeoutMs:20000,ignoreCancel:true});
      if(!result.ok||result.exitCode!==0)return {accepted:false,error:'未能写入脚本停止标记'};
      ctrl.gracefulStopRequested=true;
      ctx.runs.updateRun(id,{config:{autoStopOnFinish:false,studioScriptStopRequested:true},metrics:{message:'已写入停止标记，等待脚本保存并退出'}});
      ctrl.wakePoll?.();
      return {accepted:true};
    }
    if (run.status === 'running') {
      return control(id, { kind: 'graceful_stop', requestId: 'stop-' + id + '-' + run.config.launchAttempt });
    }
    if (run.status === 'finishing' || run.status === 'paused') {
      return { accepted: false, error: '任务正在切换状态，请稍后重试' };
    }
    ctrl.cancelled = true;
    ctrl.abort.abort();
    ctrl.wakePoll?.();
    return { accepted: true };
  }

  const result = async (fn: () => Promise<TrainingWorkloadCancelResult>): Promise<TrainingWorkloadCancelResult> => {
    try { return await fn(); } catch (e) { return { accepted: false, status: 409, error: safeMessage(ctx, e) }; }
  };
  const invalid=():PluginHttpResponse=>({status:400,body:{ok:false,error:'请求字段无效'}});
  const reply=async(fn:()=>Promise<unknown>):Promise<PluginHttpResponse>=>{
    try{return {body:{ok:true,...record(await fn())}};}
    catch(e){return {status:409,body:{ok:false,error:safeMessage(ctx,e),...(e instanceof CheckError?{checks:e.checks}:{})}};}
  };

  ctx.registerRoute({method:'POST',path:'/v3/favorite',handler:async req=>{
    const d=favoriteBody.safeParse(req.body??{}); return !d.success?invalid():reply(async()=>favoriteSummary(await selectedFavorite(ctx,d.data)));
  }});
  ctx.registerRoute({method:'POST',path:'/v3/catalog',handler:async req=>{
    const d=empty.safeParse(req.body??{}); return !d.success?invalid():reply(()=>workbenchCatalog(ctx,req.signal));
  }});
  ctx.registerRoute({method:'POST',path:'/v3/hardware',handler:async req=>{
    const d=hardwareBody.safeParse(req.body??{}); return !d.success?invalid():reply(()=>hardwareStatus(ctx,d.data,req.signal));
  }});
  ctx.registerRoute({method:'POST',path:'/v3/runs/:id/resume-input',handler:async req=>{
    const d=empty.safeParse(req.body??{}); if(!d.success)return invalid();
    return reply(async()=>{
      const payload=resumePayload(ctx,text(req.params.id));
      return {config:payload.extraConfig.stelaxisV3,checkpointStep:payload.extraConfig.stelaxisHandoff.step,
        manifestSha256:payload.extraConfig.stelaxisHandoff.state!.manifestSha256};
    });
  }});
  ctx.registerRoute({method:'POST',path:'/v3/preflight',handler:async req=>{
    const d=bodyValue.safeParse(req.body??{}); if(!d.success)return invalid();
    return reply(async()=>{
      const data=d.data;
      const owner=data.pausedRunId===undefined?undefined:idValue.parse(data.pausedRunId);
      const raw:Body=owner?resumePayload(ctx,owner):data;
      if(owner&&text(raw.providerId)!==text(data.providerId))throw new Error('续训需要使用原算力插件');
      if(owner)for(const k of ['providerId','hardware','fallbackTiers','reuseSession','minVramMib','expectedAccountId','accountId'])raw[k]=data[k];
      const {payload}=fromRequest(ctx,raw);
      const checked=await prepare(ctx,payload,root(),req.signal,text(payload.expectedAccountId),owner);
      const datasetBytes=checked.sources.reduce((total,source)=>total+source.bytes,0);
      const modelBytes=[...(checked.model?.files??[]),...(checked.model?.cloudFiles??[])].reduce((total,file)=>total+file.bytes,0);
      const stateBytes=checked.resume?.files.reduce((total,file)=>total+file.size,0)??0;
      const measured=checked.plan.mode==='script'||!!checked.model;
      return {...checked.report,transferBytes:datasetBytes+modelBytes+stateBytes,
        remoteDiskBytes:datasetBytes*2+modelBytes+stateBytes,assetSizesIncomplete:!measured||checked.plan.mode==='script'};
    });
  }});
  ctx.registerRoute({method:'POST',path:'/v3/check-weight',handler:async req=>{
    const d=checkWeightBody.safeParse(req.body??{}); if(!d.success)return invalid();
    return reply(async()=>{
      const file=text(d.data.path);
      if(!/\.safetensors$/i.test(file))throw new Error('初始化需要 safetensors 权重');
      return verifyLocal(file,req.signal,text(d.data.sha256)||undefined);
    });
  }});
  ctx.registerRoute({method:'POST',path:'/v3/runs/:id/control',handler:async req=>{
    const d=TrainControlCommandSchema.safeParse(req.body??{}); return !d.success?invalid():reply(()=>control(text(req.params.id),d.data));
  }});
  ctx.registerRoute({method:'POST',path:'/v3/runs/:id/stop',handler:async req=>{
    const d=empty.safeParse(req.body??{}); return !d.success?invalid():reply(()=>stop(text(req.params.id)));
  }});
  ctx.registerRoute({method:'POST',path:'/v3/runs/:id/emergency-stop',handler:async req=>{
    const d=confirmation.safeParse(req.body??{}); return !d.success?invalid():reply(async()=>{const id=text(req.params.id);await emergencyStop(ctx,id,current(id),d.data.confirmRunId);return {accepted:true};});
  }});
  ctx.registerRoute({method:'POST',path:'/v3/runs/:id/resume',handler:async req=>{
    const d=resumeBody.safeParse(req.body??{}); if(!d.success)return invalid();
    return reply(async()=>{const id=text(req.params.id);if(releaseMutex.has(id))throw new Error('会话正在释放，请等完成后再恢复');return startResume(id,d.data.target);});
  }});
  ctx.registerRoute({method:'POST',path:'/v3/dataset-review',handler:async req=>{
    const d=datasetReviewBody.safeParse(req.body??{}); if(!d.success)return invalid();
    return reply(async()=>{
      const result=await resolveTrainingDataset(ctx,d.data,{review:true,signal:req.signal});
      req.signal.throwIfAborted();
      if('error' in result)throw new Error(result.error);
      const {dataset,health,provider,review}=result;
      const media=provider?.listMedia?await provider.listMedia(dataset.id):undefined;
      req.signal.throwIfAborted();
      const dimensions=new Map<string,number>();
      for(const item of media??[])if(item.width&&item.height){const size=item.width+' × '+item.height;dimensions.set(size,(dimensions.get(size)??0)+1);}
      const count=(predicate:(item:NonNullable<typeof media>[number])=>boolean)=>media?.filter(predicate).length;
      return {
        name:dataset.name,images:count(m=>m.kind==='image'&&!m.corrupted)??dataset.imageCount??health?.totalImages,
        videos:count(m=>m.kind==='video')??review?.videos,pairs:count(m=>m.kind==='pair')??review?.pairs,
        unpaired:count(m=>m.unpaired===true)??review?.unpaired??health?.unpairedCount,symlinks:review?.symlinks,
        truncated:review?.truncated||health?.truncatedByDepth,
        missing:count(m=>m.captionStatus==='missing'||m.captionStatus==='empty')??health?.missingCaptionCount,
        corrupted:count(m=>m.corrupted)??health?.corruptedCount,small:count(m=>m.lowRes)??health?.smallImageCount,
        transparent:count(m=>m.transparent),resolution:[...dimensions].sort((a,b)=>b[1]-a[1])[0]?.[0]??review?.resolution,bytes:dataset.totalBytes,
      };
    });
  }});
  const hidden=()=>z.array(idValue).max(5000).parse(ctx.settings.get(historyKey,[]));
  ctx.registerRoute({method:'POST',path:'/v3/history/hidden',handler:async req=>{
    const d=empty.safeParse(req.body??{}); return !d.success?invalid():reply(async()=>({ids:hidden()}));
  }});
  ctx.registerRoute({method:'POST',path:'/v3/runs/:id/hide',handler:async req=>{
    const d=confirmation.safeParse(req.body??{}); if(!d.success)return invalid();
    return reply(async()=>{
      const id=text(req.params.id);
      if(d.data.confirmRunId!==id)throw new Error('记录编号不一致');
      const run=getRun(id);
      if(!isTerminalRunStatus(run.status)||active.has(id))throw new Error('任务尚未结束');
      if(!ctx.registry.listResourceRefs)throw new Error('无法核对产物引用');
      const handoff=run.metrics.verifiedHandoff;
      const refs=[id,run.metrics.localOutputPath,handoff?.weights.path,handoff?.state?.path].filter((value):value is string=>!!value);
      for(const ref of refs)for(const kind of ['checkpoint','artifact'] as const){
        if((await ctx.registry.listResourceRefs(kind,ref)).length)throw new Error('记录仍被训练或交付任务引用');
      }
      if(!isTerminalRunStatus(getRun(id).status)||active.has(id))throw new Error('任务状态已变化');
      const ids=hidden();
      if(!ids.includes(id)){if(ids.length>=5000)throw new Error('已达到可隐藏记录数量');ctx.settings.set(historyKey,[...ids,id]);}
      return {hidden:true};
    });
  }});
  ctx.registerRoute({method:'POST',path:'/v3/runs/:id/release-paused',handler:async req=>{
    const d=confirmation.safeParse(req.body??{}); if(!d.success)return invalid();
    return reply(async()=>{
      const id=text(req.params.id);
      if(d.data.confirmRunId!==id||releaseMutex.has(id)||active.has(id))throw new Error('任务正在切换状态');
      const run=getRun(id), session=run.session;
      if(run.status!=='paused'||run.config.launchPending===true||!session||session.status!=='running'||session.reused!==false||session.unmanaged||
          !session.accountId||!session.endpoint||!session.startedAt||isProtectedGpu(session.hardware,session.gpuName)) {
        throw new Error('此暂停任务没有可释放的独占会话');
      }
      const provider=ctx.registry.getComputeProvider(run.providerId);
      if(!provider?.releaseConfirmedSession)throw new Error('算力插件不支持确认释放');
      releaseMutex.add(id);
      try{
        await resumeFiles(ctx,nextHandoff(ctx,id,'resumeStatePath'),req.signal);
        const snapshot=await provider.getOverview({bypassCache:true});
        const found=snapshot.sessions.filter(item=>sameSession(item,session));
        const fresh=getRun(id);
        if(!snapshot.connected||!snapshot.canMutate||!snapshot.sessionsFresh||snapshot.activeAccountId!==session.accountId||
            found.length!==1||found[0]?.status!=='running'||found[0].reused||found[0].unmanaged||
            isProtectedGpu(found[0].hardware,found[0].gpuName)||fresh.status!=='paused'||fresh.config.launchPending===true||
            !fresh.session||!sameSession(fresh.session,session)||
            ctx.runs.getSessionLockOwner?.(computeSessionKey(session))?.ownerRunId!==id){
          throw new Error('会话状态或区域已变化，已保留会话');
        }
        req.signal.throwIfAborted();
        await provider.releaseConfirmedSession({
          session:{...session,accountId:session.accountId,endpoint:session.endpoint,startedAt:session.startedAt},
          expectedActiveAccountId:session.accountId,deadlineMs:Date.now()+30000,signal:req.signal,
        });
        ctx.runs.updateRun(id,{session:{...session,status:'stopped'},metrics:{message:'断点已复核，会话已释放'}});
        return {released:true};
      }finally{releaseMutex.delete(id);}
    });
  }});
  ctx.registry.registerResourceRefProvider?.(() => references(ctx));
  for (const run of ctx.runs.listRuns?.({ kind: 'train', pluginId: ctx.pluginId, limit: 200 }) ?? []) {
    if (!owns(run) || run.status !== 'paused' || !run.session || run.session.status === 'stopped') continue;
    try { lock(ctx, run, run.session); }
    catch { ctx.logger.warn('暂停任务等待重新核对会话占用'); }
  }
  ctx.subscriptions.push({ dispose() {
    for (const ctrl of active.values()) {
      ctrl.pluginDisposing = true;
      ctrl.abort.abort();
      ctrl.wakePoll?.();
      if (ctrl.extendTimer) clearInterval(ctrl.extendTimer);
    }
    active.clear();
  } });
  return {
    controller, owns, active,
    attach: (run: RunRecord) => reattach(ctx, active, run, root()),
    pause: (id: string) => result(() => control(id, { kind: 'pause', requestId: randomUUID() })),
    resume: (id: string) => result(() => startResume(id)),
    stop: (id: string) => result(() => stop(id)),
  };
}
