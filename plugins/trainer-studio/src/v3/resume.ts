import { type PluginContext } from '@stelaxis/plugin-sdk';
import { nextHandoff } from './checkpoints.js';
import { checkedRun } from './commands.js';
import { record, sameSession, text } from './compute.js';
import { approved, prepare, type Body } from './prepare.js';
import { disposeTask, execute, follow, task, type Active } from './lifecycle.js';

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

export async function resume(ctx: PluginContext, active: Active, root: string, id: string, selected?: Body) {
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
    const live = original && overview.sessions.find(s => sameSession(s, original) && s.status === 'running');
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
    approved(job, p);
    const latest = checkedRun(ctx, id);
    if (latest.status !== 'paused' || latest.config.launchPending === true ||
        latest.metrics.verifiedHandoff?.state?.manifestSha256 !== run.metrics.verifiedHandoff?.state?.manifestSha256) {
      throw new Error('恢复点已变化，请刷新后重试');
    }
    if (!live) ctx.runs.updateRun(id, { session: null });
    ctx.runs.updateRun(id, { status: 'preflight', config: { resumedFrom: run.metrics.verifiedHandoff?.step },
      metrics: { message: '断点已复核，正在准备恢复' } });
    void follow(ctx, active, ctrl, () => execute(ctx, ctrl, p, root, job, live ? { ...live, reused: true } : undefined));
    return { accepted: true, status: 202 };
  } catch (e) {
    disposeTask(active, ctrl);
    throw e;
  }
}
