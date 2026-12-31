import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  ModelPackMeta, PluginContext, PreflightCheckItem, TrainingEngine, TrainingPlanV3, VerifiedModelInventory,
} from '@stelaxis/plugin-sdk';
import { checkLocalDiskPreflight } from '../preflightDisk.js';
import { fallbackCapacityMib, requiresNativeBf16, t4PrecisionIssue } from '../fallbackLimits.js';
import { resolveGpuVramGb } from '../requestSchemas.js';
import { inspectTarget, record, text, tier, type Target } from './compute.js';
import { estimateTrainingCu, type RateSource } from './pricing.js';
import { TrainingHandoffSchema } from '@stelaxis/plugin-sdk';
import { ArtifactId, verifyArtifactHandoff } from './artifactResume.js';
import { cloudInventory, recheckCloudFiles } from './cloudModels.js';
import { selectedFavorite, matchFavorite } from './favorite.js';
import { initialWeightName, resumeFiles, verifyLocal } from './checkpoints.js';
import { modelLabel, versionNotice } from './modelVersions.js';
import { checkOverrides, datasetsFor, type TrainingSource } from './inputs.js';

export const nativeId = 'stelaxis.training-engine';
export type Body = Record<string, unknown>;
export type ResumeInput = ({ mode: 'initWeightsPath' } | { mode: 'resumeStatePath'; step: number }) &
  { files: Awaited<ReturnType<typeof verifyLocal>>[] };
export interface Job {
  plan: TrainingPlanV3;
  engine: TrainingEngine;
  target: Target;
  sources: TrainingSource[];
  model?: VerifiedModelInventory;
  pack?: ModelPackMeta;
  proofId?: string;
  resume?: ResumeInput;
  smoke: boolean;
  useDrive: boolean;
  driveSubdir: string;
  cache: boolean;
  mirror: boolean;
  prepareEnv: boolean;
  storageId?: string;
  favorite?: {id:string;identity:string;hash:string;bytes:number;relative:string};
  report: {
    checks: PreflightCheckItem[];
    risks: TrainingPlanV3['risks'];
    estimate: TrainingPlanV3['estimate'];
    riskId: string;
    estimatedCu: number | null;
    rateSource?: RateSource;
    rateCuPerHour?: number | null;
    accountId: string;
    availableVramGb: number;
  };
}

export class CheckError extends Error {
  constructor(readonly checks: PreflightCheckItem[], message: string) { super(message); }
}

export function getEngine(ctx: PluginContext, payload: Body) {
  const engine = ctx.registry.getTrainingEngine(nativeId);
  if (payload.engineId !== nativeId || !engine?.prepareTraining || !engine.parseTelemetryLine ||
    !engine.buildControlCommandScript) throw new Error('请先启用内置训练引擎');
  return engine;
}

export function readPlan(ctx: PluginContext, p: Body) {
  const engine = getEngine(ctx, p);
  const cfg = record(p.extraConfig).stelaxisV3;
  const hardware = tier(p.hardware);
  const plan = engine.prepareTraining!(cfg, { hardware, relayEnabled: p.autoRelayOnDisconnect === true });
  const fallbackT4 = hardware !== 'G4' && !text(p.reuseSession) && Array.isArray(p.fallbackTiers) && p.fallbackTiers.includes('T4');
  if ((hardware === 'T4' || fallbackT4) && requiresNativeBf16(plan.mode, plan.config)) throw new Error(t4PrecisionIssue);
  const primary = plan.datasets.find(d => !d.isReg);
  if (text(p.datasetId) && primary?.id && p.datasetId !== primary.id) throw new Error('任务相册与实际训练参数不一致');
  if (p.profileId && p.profileId !== plan.modelPackId) throw new Error('模型包与训练配置不一致');
  if (plan.mode === 'script' && (p.smoke === true || p.autoRelayOnDisconnect === true || plan.resumeStatePath)) {
    throw new Error('脚本模式不提供受控单步试跑、完整状态或自动接力');
  }
  if (p.autoRelayOnDisconnect && !plan.saveState) throw new Error('自动接力需要定期保存完整状态');
  return { engine, plan };
}

async function readResume(ctx: PluginContext, p: Body, plan: TrainingPlanV3, signal: AbortSignal): Promise<ResumeInput | undefined> {
  if (plan.initWeightsPath) initialWeightName(plan.initWeightsPath);
  const extra = record(p.extraConfig);
  if (extra.stelaxisHandoff) {
    const existing=TrainingHandoffSchema.parse(extra.stelaxisHandoff);
    const artifactId=extra.stelaxisArtifactId===undefined?undefined:ArtifactId.parse(extra.stelaxisArtifactId);
    if(artifactId&&existing.handoffMode!=='resumeStatePath')throw new Error('成品证明需要完整训练状态');
    const { h, files } = artifactId ? await verifyArtifactHandoff(ctx,{
      id:artifactId,path:existing.weights.path,sha256:existing.weights.sha256,resumeStatePath:existing.state!.path,
      modelPackId:plan.modelPackId,
    },signal) : await resumeFiles(ctx,existing,signal);
    if(JSON.stringify(h)!==JSON.stringify(existing))throw new Error('完整断点与成品证明不一致');
    const source = h.handoffMode === 'initWeightsPath' ? h.weights.path : h.state!.path;
    if (plan[h.handoffMode] !== source) throw new Error('来源任务与配置中的断点路径不一致');
    return h.handoffMode === 'resumeStatePath' ? { mode: h.handoffMode, files, step: h.step } : { mode: h.handoffMode, files };
  }
  if (plan.resumeStatePath || p.resumeCheckpointPath) throw new Error('请从对应任务选择已验证的完整断点');
  if (!plan.initWeightsPath) return;
  if (!/\.safetensors$/i.test(plan.initWeightsPath) || !/^[a-f0-9]{64}$/.test(text(extra.initSha256))) {
    throw new Error('需先核对初始化权重文件和摘要');
  }
  const file = await verifyLocal(plan.initWeightsPath, signal, text(extra.initSha256));
  return { mode: 'initWeightsPath' as const, files: [file] };
}

export async function prepare(ctx: PluginContext, p: Body, localOutput: string, signal: AbortSignal,
  expected?: string, owner?: string): Promise<Job> {
  const checks: PreflightCheckItem[] = [];
  const add = (id: PreflightCheckItem['id'], label: string, detail: string, severity: PreflightCheckItem['severity'] = 'ok') =>
    checks.push({ id, label, detail, severity, ok: severity !== 'error' });
  let current: [PreflightCheckItem['id'], string] = ['assets', '训练配置'];
  try {
    signal.throwIfAborted();
    const { engine, plan: initial } = readPlan(ctx, p);
    const extra = record(p.extraConfig);
    const storage = ctx.registry.getStorageProvider();
    const useDrive = p.useDrive === true;
    const driveSubdir = text(p.driveSubdir) || 'Stelaxis';
    if (useDrive && (storage?.getCacheMode?.() !== 'remote_drive' ||
      !/^[\p{L}\p{N}_-][\p{L}\p{N} _.-]{0,79}$/u.test(driveSubdir))) throw new Error('备份位置不可用或云盘子目录无效');
    current = ['dataset', '数据集'];
    const pack=initial.mode==='engine'?(await engine.listModelPacks?.())?.find(item=>item.id===initial.modelPackId):undefined;
    signal.throwIfAborted();
    const media=pack?.modality==='video'||pack?.modality==='edit';
    if(media&&(useDrive||p.storageFavorite||p.storageFavoriteIdentity))
      throw new Error('外装视频和配对适配器请使用本机模型，关闭云盘备份并清除收藏来源');
    const sources = await datasetsFor(ctx, initial, text(p.datasetProviderId), signal, pack);
    if(media&&p.smoke!==true)throw new Error('请开启 1 步试跑探测，外装适配器须完成一次独立参数更新后才能启动');
    const count = sources.reduce((n, item) => n + item.count, 0);
    const missing = sources.reduce((n, item) => n + item.missing, 0);
    add(...current, count + ' 项有效样本 · ' + missing + ' 项没有标注', missing ? 'warning' : 'ok');
    current = ['disk', '临时盘空间'];
    const disk = checkLocalDiskPreflight(localOutput);
    if (!disk.ok) throw new Error(disk.detail);
    add(...current, disk.detail + ' · 分配后复核远端空间', disk.severity);
    current = ['token', '源站权限'];
    const proofId = text(extra.stelaxisProofId) || undefined;
    if (initial.mode === 'engine' && (!proofId || !engine.verifiedModel)) throw new Error('请先核对模型组件、来源与版本');
    const model = initial.mode === 'engine' ? await engine.verifiedModel!(proofId!, initial.modelPackId, signal) : undefined;
    if(model&&(model.modelPackId!==initial.modelPackId||pack&&model.family!==pack.family))throw new Error('模型证明与训练模型包不一致');
    const cloud = model ? cloudInventory(model,pack) : [];
    if(media&&(!model||cloud.length||!model.files.length||!model.packSha256))
      throw new Error('外装数据接口需要已复验的本机模型及适配器凭证');
    if(model&&!model.files.length&&!cloud.length)throw new Error('模型证明没有可使用的文件');
    if (model) checkOverrides(initial, model);
    await recheckCloudFiles(ctx,storage,cloud,p.mirror===true,signal);
    const origin = model && !cloud.length && (p.storageFavorite || p.storageFavoriteIdentity) ? await selectedFavorite(ctx,p) : undefined;
    const file = origin && model ? matchFavorite(origin,model) : undefined;
    const favorite = origin && file ? {id:origin.id,identity:origin.identity,hash:file.sha256,bytes:file.bytes,relative:file.relative} : undefined;
    add(...current, model ? (cloud.length?'云端组件已复验 · ':'本机文件已复验 · ') + modelLabel(model.family,model.variant,model.derivative) : '脚本由用户提供，外部权限由脚本管理');
    current = ['assets', '资产可达性'];
    const resume = await readResume(ctx, p, initial, signal);
    const n = (model?.files.length ?? 0) + (resume?.files.length ?? 0) + cloud.length;
    add(...current, n ? n + ' 个文件与来源证明一致' : '脚本运行时自行加载资产');
    current = ['vram', '显存预算与账号'];
    const target = await inspectTarget(ctx, p, signal, expected, owner);
    if(media&&target.reuse?.driveMounted)throw new Error('外装视频和配对适配器不能使用已挂载云盘的会话');
    if (useDrive && !target.provider.mountStorage) throw new Error('当前算力插件不支持备份挂载');
    const primarySamples = sources.filter(item => !item.isReg).reduce((n, item) => n + item.count * item.repeats, 0);
    const batchesPerEpoch = primarySamples > 0 ? Math.max(1, Math.ceil(primarySamples / Math.max(1, initial.batchSize))) : undefined;
    const plan = engine.prepareTraining!(extra.stelaxisV3, {
      hardware: target.hardware, availableVramGb: target.availableVramGb || undefined,
      batchesPerEpoch, pauseEnabled: initial.mode === 'engine', relayEnabled: p.autoRelayOnDisconnect === true,
    });
    const estimate = plan.estimate;
    const risk = [...plan.risks];
    if (plan.mode === 'engine' && typeof estimate.estimatedGb === 'number') {
      for (const fallback of target.fallbackTiers ?? []) {
        const mib = fallbackCapacityMib(fallback, resolveGpuVramGb(fallback), target.provider.fallbackVramMib);
        if (estimate.estimatedGb * 1024 > mib) risk.push({field:'hardware',code:'VRAM',
          fact:'预计显存 ' + estimate.estimatedGb + ' GB，备选 ' + fallback + ' 参考容量为 ' + mib + ' MiB，降档后可能显存不足。'});
      }
    }
    const notice = model && versionNotice(model.family,model.variant);
    if (notice) risk.push(notice);
    const prepareEnv = plan.mode === 'engine' && p.prepareEnv === true;
    if(origin&&!favorite)risk.push({field:'storageFavorite',code:'LOCAL_PRIMARY',
      fact:'所选收藏未提供单文件名或摘要，使用本机已核实的模型文件，不下载收藏链接'});
    if (prepareEnv) risk.push({ field: 'prepareEnv', code: 'INSTALL_WHEELS',
      fact: '若缺少依赖，将在所选会话内联网安装预设版本的二进制包。不会替换系统 PyTorch、显卡驱动或修改本机' });
    if (missing) risk.push({ field: 'datasets', code: 'MISSING_CAPTION', fact: missing + (media?' 个样本没有标注':' 张图片没有标注') });
    if(media)risk.push({field:'datasets',code:'MEDIA_ADAPTER',fact:'将上传 '+count+(pack?.modality==='video'?' 段完整视频':' 对源图与目标图')+
      ' 和配套标注。已批准的外装代码将在目标会话中读取这些内容，先执行一次计入用量的独立参数更新。'});
    if (disk.severity === 'warning') risk.push({ field: 'disk', code: 'DISK', fact: disk.detail });
    if (plan.mode === 'script') risk.push({ field: 'scriptMode', code: 'SCRIPT', fact: '自定义脚本将在目标会话执行，无法验证暂停和完整状态' });
    add(...current, (estimate.estimatedGb === null ? '不预估' : '预计 ' + estimate.estimatedGb + ' GB') +
      (target.availableVramGb ? ' · ' + target.hardware + ' ' + target.availableVramGb + ' GB' : ' · ' + target.hardware),
      risk.some(r => r.code === 'VRAM') ? 'warning' : 'ok');
    const estimatedCu = estimateTrainingCu(estimate.estimatedSeconds, target.rate, target.balanceCu, target.minBalanceCu);
    if (estimatedCu !== null) target.estimatedCu = estimatedCu;
    signal.throwIfAborted();
    const mediaProof=media?[model?.packSha256,model?.variant,sources.map(item=>[item.id,item.media?.provider,item.media?.digest])]:[];
    const riskId = createHash('sha256').update(JSON.stringify([target.hardware, model?.artifactSha256, risk,...mediaProof])).digest('hex');
    return { engine, plan, target, favorite, sources, proofId, model, pack, resume, useDrive, driveSubdir, prepareEnv, storageId: storage?.id,
      cache: p.cache === true && !!storage, mirror: p.mirror === true && !!storage, smoke: p.smoke === true,
      report: { checks, risks: risk, estimate, riskId, estimatedCu, rateSource: target.rateSource,
        rateCuPerHour: target.rate, accountId: target.accountId, availableVramGb: target.availableVramGb } };
  } catch (e) {
    const message = e instanceof Error ? e.message : '检查无法完成';
    add(...current, message, 'error');
    throw new CheckError(checks, message);
  }
}

export function approved(job: Job, p: Body) {
  if (job.report.risks.length && p.acceptedRiskId !== job.report.riskId) {
    throw new Error('风险项尚未确认或已经变化，请重新核对启动页');
  }
}

export const remoteBase = (id: string, attempt: number) => {
  if (!/^[a-z0-9-]+$/i.test(id) || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error('训练标识不合法');
  return path.posix.join('/content/runs', id + '-' + attempt);
};
