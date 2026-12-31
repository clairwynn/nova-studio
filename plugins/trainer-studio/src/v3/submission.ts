import { createHash, randomUUID } from 'node:crypto';
import {
  isActiveRunStatus, TrainingHandoffSchema, type PluginContext, type ResourceReference, type RunRecord,
} from '@stelaxis/plugin-sdk';
import type { TrainStartOptions, StartTrainInternalResult } from '../trainRunner.js';
import { ArtifactId } from './artifactResume.js';
import { resolveIsolatedLocalOutputDir } from '../trainReattach.js';
import { isProtectedGpu } from '../policy.js';
import { parseFallbacks, record, text, tier } from './compute.js';
import { effectiveMinimum } from '../fallbackLimits.js';
import { nativeId, readPlan, type Body } from './prepare.js';
import { execute, follow, safeMessage, task, type Active } from './lifecycle.js';

const keyId = (key: string) => 'v3-' + createHash('sha256').update('stelaxis.training/v3/' + key).digest('hex').slice(0,32);
const validKey = /^[a-z0-9][a-z0-9:._-]{0,191}$/i;
export const reserved = (r: RunRecord) => r.kind === 'train' && !r.legacyReadOnly && (r.status === 'paused' || isActiveRunStatus(r.status));

export function lookup(ctx: PluginContext, key: string) {
  if (!validKey.test(key)) return null;
  const r = ctx.runs.getRun(keyId(key));
  return r && !r.legacyReadOnly && r.kind === 'train' && r.pluginId === ctx.pluginId && r.engineId === nativeId &&
    r.config._idempotencyKey === key ? r : null;
}

function safeId(value: unknown, label: string) {
  const s = text(value);
  if (s && !validKey.test(s)) throw new Error(label + '无效');
  return s || undefined;
}

export function fromRequest(ctx: PluginContext, p: Body, opts?: TrainStartOptions) {
  const extra = record(p.extraConfig);
  const { plan } = readPlan(ctx, p);
  const provider = ctx.registry.getComputeProvider(text(p.providerId) || undefined);
  if (!provider) throw new Error('请先启用算力插件');
  const account = text(opts?.expectedAccountId) || text(p.expectedAccountId) || text(p.accountId);
  if ([p.accountId, p.expectedAccountId].some(k => text(k) && text(k) !== account)) throw new Error('账号与启动请求不一致');
  if (account && (account.length > 180 || /[\0\r\n]/.test(account))) throw new Error('账号标识无效');
  const assetProof = safeId(extra.stelaxisProofId, '模型检查记录');
  if (plan.mode === 'engine' && !assetProof) throw new Error('请先核实底模及配套文件');
  const handoff = extra.stelaxisHandoff ? TrainingHandoffSchema.parse(extra.stelaxisHandoff) : undefined;
  const artifactId=extra.stelaxisArtifactId===undefined?undefined:ArtifactId.parse(extra.stelaxisArtifactId);
  if(artifactId&&handoff?.handoffMode!=='resumeStatePath')throw new Error('成品证明缺少完整训练状态');
  if (opts?.relayCheckpoint || p.resumeCheckpointPath && !handoff) throw new Error('新训练不接受未经绑定的旧断点路径');
  const datasetId = plan.datasets.find(d => !d.isReg)?.id;
  const reuse = text(p.reuseSession);
  const minMib = typeof p.minVramMib === 'number' && Number.isFinite(p.minVramMib) ? p.minVramMib : 0;
  const hardware = tier(p.hardware);
  const bound = effectiveMinimum(hardware, minMib, Boolean(reuse), provider.defaultMinVramMib);
  const fallbackTiers = parseFallbacks(p.fallbackTiers, hardware, bound, Boolean(reuse), provider.fallbackVramMib);
  const autoStop = p.autoStopOnFinish === true && !reuse && !isProtectedGpu(text(p.hardware));
  const payload: Body = {
    engineId: nativeId, modelPackId: plan.modelPackId, profileId: plan.modelPackId, jobName: plan.jobName, mode: plan.mode,
    providerId: provider.id, hardware: p.hardware, ...(fallbackTiers ? { fallbackTiers } : {}), expectedAccountId: account || undefined, minVramMib: p.minVramMib ?? 0,
    reuseSession: reuse || undefined, minBalanceCu: p.minBalanceCu ?? 0, autoStopOnFinish: autoStop,
    datasetId, datasetProviderId: safeId(p.datasetProviderId, '数据集插件'), autoRelayOnDisconnect: p.autoRelayOnDisconnect === true,
    steps: plan.steps, learningRate: plan.learningRate, loraRank: plan.loraRank, gradAccum: plan.gradAccum, batchSize: plan.batchSize,
    acceptedRiskId: safeId(p.acceptedRiskId, '风险确认'), cache: p.cache === true, mirror: p.mirror === true, smoke: p.smoke === true,
    storageFavorite: safeId(p.storageFavorite, '收藏来源'), storageFavoriteIdentity: safeId(p.storageFavoriteIdentity, '来源版本'),
    prepareEnv: plan.mode === 'engine' && p.prepareEnv === true,
    useDrive: p.useDrive === true, driveSubdir: text(p.driveSubdir) || 'Stelaxis', queueId: safeId(p.queueId, '队列标识'),
    extraConfig: { stelaxisV3: plan.config, stelaxisHandoff: handoff, stelaxisProofId: assetProof,stelaxisArtifactId:artifactId,
      initSha256: safeId(extra.initSha256, '初始权重摘要') },
  };
  return { provider, payload, plan, autoStop };
}

export function submit(ctx: PluginContext, active: Active, output: () => string, raw: Body,
  opts?: TrainStartOptions): StartTrainInternalResult {
  try {
    opts?.signal?.throwIfAborted();
    const key = safeId(opts?.idempotencyKey ?? raw._idempotencyKey, '请求编号');
    const previous = key && lookup(ctx, key);
    if (previous) {
      const account = text(opts?.expectedAccountId) || text(raw.expectedAccountId);
      if ((account && previous.config.expectedAccountId !== account) || previous.config.queueId !== (text(raw.queueId) || undefined)) {
        throw new Error('该编号已由其他账号或队列占用');
      }
      return { ok: true, status: 200, run: previous, deduplicated: true };
    }
    if (active.size || ctx.runs.listRuns({ kind: 'train', limit: 200 }).some(reserved)) throw new Error('已有运行中或暂停中的训练任务');
    const { provider, payload, plan, autoStop } = fromRequest(ctx, raw, opts);
    const id = key ? keyId(key) : randomUUID();
    const root = output();
    const localOutputDir = resolveIsolatedLocalOutputDir(root, plan.jobName, id);
    const run = ctx.runs.createRun({ id, pluginId: ctx.pluginId, kind: 'train', engineId: nativeId, title: plan.jobName,
      status: 'preflight', providerId: provider.id, session: null, remoteRunDir: null, autoStop,
      config: { ...payload, localOutputDir, _idempotencyKey: key, launchAttempt: 0 },
      metrics: { message: '正在复验配置、模型、数据与会话' } });
    const ctrl = task(active, id);
    void follow(ctx, active, ctrl, () => execute(ctx, ctrl, payload, root));
    return { ok: true, status: 202, run };
  } catch (e) { return { ok: false, status: 409, error: safeMessage(ctx, e) }; }
}

export function references(ctx: PluginContext) {
  const refs: ResourceReference[] = [];
  for (const run of ctx.runs.listRuns({ kind: 'train', pluginId: ctx.pluginId, limit: 200 }).filter(reserved)) {
    if (run.engineId !== nativeId) continue;
    const extra = record(run.config.extraConfig), cfg = record(extra.stelaxisV3);
    function keep(resourceType: ResourceReference['resourceType'], value: unknown) {
      const resourceId = text(value);
      if (resourceId) refs.push({ resourceType, resourceId, refLabel: run.title });
    }
    keep('model_pack', cfg.modelPackId);
    keep('model_source', run.config.storageFavorite);
    keep('artifact',extra.stelaxisArtifactId);keep('checkpoint',extra.stelaxisArtifactId);
    for(const id of Array.isArray(run.config.modelFavoriteIds)?run.config.modelFavoriteIds:[])keep('model_source',id);
    for (const ds of Array.isArray(cfg.datasets) ? cfg.datasets : []) keep('dataset', record(ds).id);
    for (const slot of [cfg.resumeStatePath, cfg.initWeightsPath, run.metrics.verifiedHandoff?.weights.path,
      run.metrics.verifiedHandoff?.state?.path, record(record(extra.stelaxisHandoff).weights).path,record(record(extra.stelaxisHandoff).state).path]) {
      keep('artifact', slot);
      keep('checkpoint', slot);
    }
  }
  return refs;
}
