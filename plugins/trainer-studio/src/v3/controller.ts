import { randomUUID } from 'node:crypto';
import type { PluginContext, PluginHttpRequest, RunRecord, TrainingWorkloadCancelResult } from '@stelaxis/plugin-sdk';
import type { TrainStartController } from '../trainRunner.js';
import { checkedRun, controlsFor, emergencyStop } from './commands.js';
import { verifyLocal } from './checkpoints.js';
import { record, text } from './compute.js';
import { lock, reattach, safeMessage, type Active } from './lifecycle.js';
import { CheckError, nativeId, prepare, type Body } from './prepare.js';
import { fromRequest, lookup, references, submit } from './submission.js';
import { workbenchCatalog, hardwareStatus } from './catalog.js';
import { favoriteSummary, selectedFavorite } from './favorite.js';
import { resume, resumePayload } from './resume.js';

export function registerNative(ctx: PluginContext, root: () => string, previous: TrainStartController) {
  const active: Active = new Map();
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
  const startResume = (id: string, selected?: Body) => resume(ctx, active, root(), id, selected);

  async function stop(id: string): Promise<TrainingWorkloadCancelResult> {
    const run = getRun(id);
    if (run.status === 'paused' && !active.has(id)) {
      ctx.runs.updateRun(id, { status: 'stopped', metrics: { message: '已结束暂停任务，完整状态与会话保留' } });
      return { accepted: true };
    }
    const ctrl = current(id);
    if (run.status === 'running') {
      return control(id, { kind: 'graceful_stop', requestId: 'stop-' + id + '-' + run.config.launchAttempt });
    }
    if (run.config.launchPending || run.status === 'finishing' || run.status === 'paused') {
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
  function post(path: string, fn: (req: PluginHttpRequest, data: Body, id: string) => Promise<unknown>) {
    ctx.registerRoute({ method: 'POST', path: '/v3/' + path, handler: async req => {
      try {
        const body = await fn(req, record(req.body), text(req.params.id));
        return { body: { ok: true, ...record(body) } };
      } catch (e) {
        return { status: 409, body: { ok: false, error: safeMessage(ctx, e),
          ...(e instanceof CheckError ? { checks: e.checks } : {}) } };
      }
    } });
  }

  post('favorite', async (_request, data) => favoriteSummary(await selectedFavorite(ctx, data)));
  post('catalog', async req => workbenchCatalog(ctx, req.signal));
  post('hardware', async (req, body) => hardwareStatus(ctx, body, req.signal));
  post('runs/:id/resume-input', async (_req, _data, id) => {
    // Reconstruct on the server. Only the checkpoint already bound to this run can be approved.
    const payload = resumePayload(ctx, id);
    return { config: payload.extraConfig.stelaxisV3,
      checkpointStep: payload.extraConfig.stelaxisHandoff.step,
      manifestSha256: payload.extraConfig.stelaxisHandoff.state!.manifestSha256 };
  });
  post('preflight', async (req, data) => {
    const owner = text(data.pausedRunId);
    const raw: Body = owner ? resumePayload(ctx, owner) : data;
    if (owner) for (const k of ['providerId','hardware','reuseSession','minVramMib','expectedAccountId','accountId']) {
      raw[k] = data[k];
    }
    const { payload } = fromRequest(ctx, raw);
    return (await prepare(ctx, payload, root(), req.signal, text(payload.expectedAccountId), owner)).report;
  });
  post('check-weight', async (req, data) => {
    const file = text(data.path);
    if (!/\.safetensors$/i.test(file)) throw new Error('初始化需要 safetensors 权重');
    return verifyLocal(file, req.signal, text(data.sha256) || undefined);
  });
  post('runs/:id/control', async (_req, data, id) => control(id, data));
  post('runs/:id/stop', async (_req, _data, id) => stop(id));
  post('runs/:id/emergency-stop', async (_req, data, id) => {
    await emergencyStop(ctx, id, current(id), data.confirmRunId);
    return { accepted: true };
  });
  post('runs/:id/resume', async (_req, data, id) => startResume(id, data.target ? record(data.target) : undefined));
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
