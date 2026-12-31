import type { PluginContext, RunRecord, VerifiedModelInventory } from '@stelaxis/plugin-sdk';
import { checkedRun } from './commands.js';
import { record, text } from './compute.js';
import { checkOverrides } from './inputs.js';
import { nativeId } from './prepare.js';

function pausedIdentity(ctx: PluginContext, id: string, manifest: string) {
  const run = checkedRun(ctx, id);
  if (run.status !== 'paused' || run.config.mode !== 'engine' || run.config.launchPending === true ||
      !manifest || run.metrics.verifiedHandoff?.state?.manifestSha256 !== manifest) {
    throw new Error('暂停状态或断点已变化，未更新模型凭证');
  }
  return run;
}

function matchModel(run: RunRecord, model: VerifiedModelInventory) {
  const original = run.config;
  const config = record(record(original.extraConfig).stelaxisV3);
  if (!/^[a-f0-9]{64}$/u.test(text(original.modelDigest)) || !/^[a-f0-9]{64}$/u.test(text(original.packDigest)) ||
      !text(original.modelVariant) || !text(original.derivative) || model.modelPackId !== config.modelPackId ||
      model.artifactSha256 !== original.modelDigest || model.packSha256 !== original.packDigest ||
      model.variant !== original.modelVariant || model.derivative !== original.derivative ||
      (!model.files.length && !model.cloudFiles?.length)) {
    throw new Error('底模、组件、模型包摘要或权重版本与暂停记录不一致，未更新模型凭证');
  }
  checkOverrides({config}, model);
}

/** Only the new proof ID comes from the picker. No client-supplied training parameters or digests are trusted. */
export async function recheckPausedModel(ctx: PluginContext, id: string, proofId: string, manifest: string,
  signal: AbortSignal, busy: () => boolean) {
  signal.throwIfAborted();
  if (busy()) throw new Error('任务正在切换状态');
  const before = pausedIdentity(ctx, id, manifest);
  const engine = ctx.registry.getTrainingEngine(nativeId);
  if (!engine?.verifiedModel) throw new Error('训练引擎暂时无法核对模型');
  const extra = record(before.config.extraConfig);
  const packId = text(record(extra.stelaxisV3).modelPackId);
  if (!packId) throw new Error('原模型包记录不完整');
  const verified = await engine.verifiedModel(proofId, packId, signal);
  signal.throwIfAborted();
  const current = pausedIdentity(ctx, id, manifest);
  if (busy() || ctx.registry.getTrainingEngine(nativeId) !== engine || current.updatedAt !== before.updatedAt ||
      current.config.launchAttempt !== before.config.launchAttempt ||
      record(current.config.extraConfig).stelaxisProofId !== extra.stelaxisProofId) {
    throw new Error('任务或模型记录已变化，未更新模型凭证');
  }
  matchModel(before, verified);
  matchModel(current, verified);
  const saved = ctx.runs.updateRun(id, {config:{
    extraConfig:{...record(current.config.extraConfig),stelaxisProofId:proofId},
    modelFavoriteIds:[...new Set(verified.cloudFiles?.flatMap(file=>file.favorite?[file.favorite.id]:[])??[])],
  }});
  if (saved?.status !== 'paused' || record(saved.config.extraConfig).stelaxisProofId !== proofId) {
    throw new Error('未能保存模型凭证');
  }
  return {proofId, sha256:verified.artifactSha256};
}
