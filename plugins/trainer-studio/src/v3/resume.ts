import { createHash } from 'node:crypto';
import { computeSessionKey, pendingForSession, type PluginContext } from '@stelaxis/plugin-sdk';
import { nextHandoff } from './checkpoints.js';
import { checkedRun } from './commands.js';
import { record, sameSession, text } from './compute.js';
import { approved, prepare, type Body } from './prepare.js';
import { disposeTask, execute, follow, safeMessage, task, type Active } from './lifecycle.js';

export function resumePayload(ctx: PluginContext, id: string) {
  const run = checkedRun(ctx, id);
  if (run.status !== 'paused' || run.config.launchPending === true || run.config.mode !== 'engine') throw new Error('仅已暂停的内置训练可以原地恢复');
  const proof = nextHandoff(ctx, id, 'resumeStatePath');
  const extra = record(run.config.extraConfig);
  const effective = record(extra.stelaxisV3);
  // The canonical config already reflects the locked document. Only inject the authenticated state for this attempt.
  const cfg = { ...effective, initWeightsPath: '', resumeStatePath: proof.state!.path, rawOverride: { locked: false } };
  return { ...run.config, fallbackTiers: undefined, extraConfig: { ...extra, stelaxisV3: cfg, stelaxisHandoff: proof,stelaxisArtifactId:undefined } };
}

export async function resume(ctx: PluginContext, active: Active, root: string, id: string, selected?: Body,
  confirmLiveRisk?: string) {
  const run = checkedRun(ctx, id);
  const p: Body = resumePayload(ctx, id);
  const provider = ctx.registry.getComputeProvider(run.providerId);
  if (!provider) throw new Error('原算力插件不可用');
  const ctrl = task(active, id);
  try {
    const overview = await provider.getOverview({ bypassCache: true });
    ctrl.abort.signal.throwIfAborted();
    if (!overview.connected || !overview.sessionsFresh || !overview.canMutate) throw new Error('无法确认原会话是否仍在运行');
    const original = run.session;
    if (original && original.status !== 'stopped') {
      if (!original.accountId || overview.activeAccountId !== original.accountId || overview.error ||
          pendingForSession(overview, original) ||
          pendingForSession({ ...overview, pendingAllocations: provider.listPendingAllocations?.() }, original)) {
        throw new Error('请先切回原账号并核对原会话及待确认的分配');
      }
      const similar = overview.sessions.filter(s => s.endpoint === original.endpoint ||
        (s.accountId === original.accountId && (s.id === original.id || s.name === original.name)));
      if (similar.length > 1 || similar.some(s => !sameSession(s, original))) {
        throw new Error('原会话身份已变化，请先核对算力状态');
      }
    }
    const live = original && overview.sessions.find(s => sameSession(s, original) && s.status === 'running');
    if (confirmLiveRisk && (!live || selected)) throw new Error('原会话已变化，本次确认不能用于申请新会话');
    if (live) {
      if (selected && (text(selected.reuseSession) !== live.id || text(selected.providerId) !== run.providerId)) {
        throw new Error('原会话仍然可用，请原地继续训练');
      }
      if (selected?.acceptedRiskId) p.acceptedRiskId = text(selected.acceptedRiskId);
      p.reuseSession = live.id;
      p.accountId = p.expectedAccountId = original!.accountId;
      p.autoStopOnFinish = false;
    } else {
      if (original && overview.sessions.some(s => sameSession(s, original) && s.status !== 'stopped')) {
        throw new Error('原会话正在切换，请稍后重试');
      }
      if (!selected) {
        disposeTask(active, ctrl);
        return { accepted: false, status: 409, selectHardware: true, error: '原会话已结束，请重新选择显卡',
          step: 3, checkpoint: run.metrics.verifiedHandoff };
      }
      for (const key of ['providerId','hardware','fallbackTiers','reuseSession','minVramMib','expectedAccountId','acceptedRiskId']) {
        p[key] = selected[key];
      }
      if (text(p.providerId) !== run.providerId) throw new Error('恢复同一任务需要原算力插件');
      p.accountId = p.expectedAccountId;
      p.autoStopOnFinish = false;
    }
    const job = await prepare(ctx, p, root, ctrl.abort.signal, text(p.expectedAccountId), id);
    // The provider may reuse a display name between the first overview and the preflight refresh.
    ctrl.abort.signal.throwIfAborted();
    if (live && (original?.status === 'stopped' || !job.target.reuse || !sameSession(live, job.target.reuse) ||
        ctx.runs.getSessionLockOwner?.(computeSessionKey(live))?.ownerRunId !== id)) {
      throw new Error('原会话身份或占用已变化，已保留暂停任务');
    }
    const latest = checkedRun(ctx, id);
    if (latest.status !== 'paused' || latest.config.launchPending === true ||
        latest.config.launchAttempt !== run.config.launchAttempt ||
        (original ? !latest.session || !sameSession(original,latest.session) || original.status !== latest.session.status : !!latest.session) ||
        latest.metrics.verifiedHandoff?.state?.manifestSha256 !== run.metrics.verifiedHandoff?.state?.manifestSha256) {
      throw new Error('恢复点已变化，请刷新后重试');
    }
    if (live && !selected && (confirmLiveRisk || (job.report.risks.length && p.acceptedRiskId !== job.report.riskId))) {
      // Recheck the target, checkpoint and current risks on each reply. A live approval can never allocate.
      const handoff = latest.metrics.verifiedHandoff!;
      const confirmation = createHash('sha256').update(JSON.stringify([
        id, latest.config.launchAttempt, latest.remoteRunDir, handoff.step, handoff.state!.manifestSha256,
        live.providerId, live.accountId, live.id, live.name, live.endpoint, live.startedAt, live.hardware,
        job.report.riskId, job.plan.config,
      ])).digest('hex');
      if (!confirmLiveRisk) {
        const facts = job.report.risks.map(r => safeMessage(ctx, new Error(r.fact)));
        disposeTask(active, ctrl);
        return { accepted: false, status: 409, error: '续训风险有变化，请在训练监控页重新确认',
          liveReview: { confirmation, step: handoff.step, hardware: live.hardware, facts } };
      }
      if (confirmLiveRisk !== confirmation) throw new Error('会话、断点或风险已变化，请重新核对续训');
      p.acceptedRiskId = job.report.riskId;
    }
    approved(job, p);
    if (!live) ctx.runs.updateRun(id, { session: null });
    ctx.runs.updateRun(id, { status: 'preflight', config: { resumedFrom: run.metrics.verifiedHandoff?.step, acceptedRiskId: p.acceptedRiskId },
      metrics: { message: '断点已复核，正在准备恢复' } });
    void follow(ctx, active, ctrl, () => execute(ctx, ctrl, p, root, job, live ? { ...live, reused: true } : undefined));
    return { accepted: true, status: 202 };
  } catch (e) {
    disposeTask(active, ctrl);
    throw e;
  }
}
