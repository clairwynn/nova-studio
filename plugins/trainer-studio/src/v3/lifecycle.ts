import path from 'node:path';
import {
  computeSessionKey, isTerminalRunStatus, rollbackStartup, type ComputeSession, type PluginContext, type RunRecord,
} from '@stelaxis/plugin-sdk';
import { resolveIsolatedLocalOutputDir } from '../trainReattach.js';
import { executeDeliveryTransaction } from '../delivery.js';
import { readTrainingSecrets, redactManifestText } from '../manifestRedaction.js';
import type { ActiveRunControl } from '../monitor.js';
import { openMeter, closeMeter } from './meter.js';
import { allocate, finishSession, sameSession, text } from './compute.js';
import { approved, type Job, type Body, prepare, getEngine } from './prepare.js';
import { observe, ConnectionLost, type Watch } from './observe.js';
import { remoteContext } from './stageFiles.js';
import { launch } from './launch.js';
import { checkedRun } from './commands.js';

export type Active = Map<string, ActiveRunControl>;

export function task(active: Active, id: string) {
  if (active.has(id)) throw new Error('此任务正在处理另一条操作');
  const ctrl: ActiveRunControl = { runId: id, abort: new AbortController(), cancelled: false, stopSessionRequested: false };
  active.set(id, ctrl);
  return ctrl;
}

export function disposeTask(active: Active, ctrl: ActiveRunControl) {
  if (ctrl.extendTimer) clearInterval(ctrl.extendTimer);
  if (ctrl.driveBackupTimer) clearInterval(ctrl.driveBackupTimer);
  ctrl.wakePoll?.();
  if (active.get(ctrl.runId) === ctrl) active.delete(ctrl.runId);
}

export function lock(ctx: PluginContext, run: RunRecord, session: ComputeSession) {
  const key = computeSessionKey(session);
  const existing = ctx.runs.getSessionLockOwner?.(key);
  if (existing?.ownerRunId === run.id) return;
  if (existing || !ctx.runs.acquireSessionLock?.(key, run.id, run.title)) throw new Error('会话已由其他任务占用');
}

export function safeMessage(ctx: PluginContext, e: unknown) {
  const raw = e instanceof Error ? e.message : '训练任务出现异常';
  return redactManifestText(raw, readTrainingSecrets(ctx)).slice(0, 512);
}

export function follow(ctx: PluginContext, active: Active, ctrl: ActiveRunControl, work: () => Promise<void>) {
  const id = ctrl.runId;
  return work().catch(async e => {
    if (ctrl.pluginDisposing) return;
    const run = ctx.runs.getRun(id);
    if (!run || isTerminalRunStatus(run.status)) return;
    if (run.session && ctrl.provider && !ctrl.pluginDisposing) {
      await closeMeter(ctx,run,ctrl.provider).catch(()=>undefined);
    }
    if (ctrl.pluginDisposing) return;
    const message = ctrl.cancelled ? '训练已停止' : safeMessage(ctx, e);
    ctx.runs.appendLog(id, ctrl.cancelled ? 'warn' : 'error', message);
    let lost = false;
    if (e instanceof ConnectionLost && run.session && ctrl.provider && !ctrl.cancelled) {
      const view = await ctrl.provider.getOverview({ bypassCache: true }).catch(() => null);
      lost = !!view?.connected && view.sessionsFresh === true && view.activeAccountId === run.session.accountId &&
        !view.sessions.some(s => sameSession(s, run.session!) && s.status !== 'stopped');
    }
    if (ctrl.pluginDisposing) return;
    const verified = run.metrics.verifiedHandoff;
    const eligible = lost && !!verified?.state && run.metrics.lastSyncedCheckpoint?.runId === id &&
      run.metrics.lastSyncedCheckpoint.remotePath.startsWith((run.remoteRunDir ?? '') + '/output/');
    ctx.runs.updateRun(id, { status: ctrl.cancelled ? 'stopped' : 'failed', metrics: {
      message, failureKind: lost ? 'disconnect' : ctrl.cancelled ? 'cancelled' : 'runtime',
      relayEligible: eligible, autoStopped: false, authUrl: undefined, authAccountEmail: undefined,
    } });
  }).finally(() => disposeTask(active, ctrl));
}

async function finish(w: Watch, outputRoot: string) {
  const { ctx, id, ctrl, session, provider, remote, engine } = w;
  const signal = ctrl.abort.signal;
  const status = await observe(w);
  signal.throwIfAborted();
  await closeMeter(ctx,checkedRun(ctx,id),provider);
  signal.throwIfAborted();
  const current = checkedRun(ctx, id);
  if (status === 'paused') {
    const h = current.metrics.verifiedHandoff!;
    ctx.runs.updateRun(id, { status, metrics: { message: '已暂停 · 完整状态已保存至本机', autoStopped: false } });
    ctx.events.emit({ type: 'train.paused', runId: id, step: h.step, checkpointPath: h.weights.path });
    return;
  }
  const run = ctx.runs.updateRun(id, { status: 'finishing', metrics: { message: '正在核对并交付权重、预览和训练日志' } })!;
  if (status === 'stopped') ctrl.gracefulStopSucceeded = true;
  const local = resolveIsolatedLocalOutputDir(outputRoot, run.title, id);
  if (path.resolve(text(run.config.localOutputDir)) !== path.resolve(local)) throw new Error('输出位置已变化，保留原会话');
  const result = await executeDeliveryTransaction({ ctx, run, ctrl, session, provider, engine, localOutputRoot: outputRoot,
    localOutputDir: local, remoteRunDir: remote.remoteRunDir, remoteOutputDir: remote.remoteOutputDir,
    driveOutputDir: remote.driveOutputDir, useDrive: !!remote.driveOutputDir, strictRecovery: true, requireCompleteDelivery: true });
  signal.throwIfAborted();
  if (!result.ok || !result.deliveryState.deliveryVerified || !result.deliveryState.archivedAllRequiredTargets) {
    throw new Error(result.failureReason || '交付未完成，原会话保留');
  }
  const autoStopped = status === 'completed' && await finishSession(ctx, id, provider, session, result.deliveryState, signal)
    .catch(() => { ctx.runs.appendLog(id, 'warn', '未能核实停卡结果，请在算力页检查原会话'); return false; });
  signal.throwIfAborted();
  ctx.runs.updateRun(id, { status, ...(autoStopped ? { session: { ...session, status: 'stopped' as const } } : {}),
    metrics: { message: status === 'completed' ? '训练完成 · 交付已核验' : '已安全保存并停止',
      autoStopped, delivered: true, archivedAllRequiredTargets: true } });
}

export async function execute(ctx: PluginContext, ctrl: ActiveRunControl, payload: Body, outputRoot: string,
  existing?: Job, original?: ComputeSession) {
  const id = ctrl.runId;
  const signal = ctrl.abort.signal;
  const job = existing ?? await prepare(ctx, payload, outputRoot, signal, text(payload.expectedAccountId));
  approved(job, payload);
  signal.throwIfAborted();
  const { plan, engine, target, sources } = job;
  const provider = target.provider;
  const attempt = Number(checkedRun(ctx, id).config.launchAttempt ?? 0) + 1;
  const remote = remoteContext(id, attempt, job.useDrive ? job.driveSubdir : undefined);
  const pack = (await engine.listModelPacks?.())?.find(p => p.id === plan.modelPackId);
  const version = (await engine.getVersionInfo()).pinnedRef;
  signal.throwIfAborted();
  ctx.runs.updateRun(id, { status: 'grabbing', remoteRunDir: remote.remoteRunDir, logOffset: 0,
    config: { launchAttempt: attempt, __stelaxisStorageProviderId: job.storageId, datasetNames: sources.map(s => s.name), datasetName: sources.find(s => !s.isReg)!.name,
      engineVersion: version, modelPackVersion: pack?.version, modelDigest: job.model?.artifactSha256,
      modelVariant: job.model?.variant, derivative: job.model?.derivative, packDigest: job.model?.packSha256,
      autoStopOnFinish: target.autoStop, useDrive: job.useDrive, driveOutputDir: remote.driveOutputDir, driveSubdir: job.driveSubdir,
      accountId: target.accountId, expectedAccountId: target.accountId, hardware: target.hardware,
      reuseSession: target.reuse?.id, launchPending: false },
    metrics: { message: '正在核对算力会话', telemetry: undefined, diagnostics: undefined, failureKind: undefined,
      relayEligible: false, controls: [] } });
  const key = id + '-' + attempt;
  const session = original ?? await allocate(ctx, id, target, signal, key);
  try {
    signal.throwIfAborted();
    lock(ctx, checkedRun(ctx, id), session);
    ctx.runs.updateRun(id, { session, config: openMeter(checkedRun(ctx,id),session,target.reuse), metrics:{estimatedRunCu:undefined} });
    ctrl.session = session;
    ctrl.provider = provider;
    ctrl.engine = engine;
    ctrl.remoteRunDir = remote.remoteRunDir;
    ctrl.remoteOutputDir = remote.remoteOutputDir;
    const input = job.resume?.mode === 'initWeightsPath' && job.resume.files[0];
    if (input) ctrl.resumeInputFingerprint = { size: input.size, sha256: input.sha256, baseName: 'init.safetensors' };
    await launch({ ctx, id, ctrl, job, session, remote }, original ? undefined : key);
  } catch (error) {
    const run = ctx.runs.getRun(id);
    if (!original && run && run.config.launchPending === false && run.status !== 'running') {
      await rollbackStartup(ctx, { runId: id, provider, session, accountId: target.accountId,
        hardware: target.hardware, requestedReuse: !!target.reuse });
    }
    throw error;
  }
  await finish({ ctx, id, ctrl, session, provider, remote, engine, script: plan.mode === 'script' }, outputRoot);
}

export async function reattach(ctx: PluginContext, active: Active, run: RunRecord, outputRoot: string) {
  if (!run.session || !run.remoteRunDir || run.legacyReadOnly ||
      !(run.status === 'running' || run.status === 'finishing' || run.config.launchPending === true)) {
    throw new Error('此前中断于正式启动前，未自动重发训练');
  }
  const engine = getEngine(ctx, run.config);
  const provider = ctx.registry.getComputeProvider(run.providerId);
  if (!provider) throw new Error('算力插件未启用');
  const session = run.session;
  const remote = remoteContext(run.id, Number(run.config.launchAttempt), run.config.useDrive ? text(run.config.driveSubdir) : undefined);
  if (remote.remoteRunDir !== run.remoteRunDir || remote.driveOutputDir !== run.config.driveOutputDir) throw new Error('任务目录不一致');
  lock(ctx, run, session);
  const ctrl = task(active, run.id);
  Object.assign(ctrl, { session, provider, engine, remoteRunDir: remote.remoteRunDir, remoteOutputDir: remote.remoteOutputDir });
  void follow(ctx, active, ctrl, async () => {
    const view = await provider.getOverview({ bypassCache: true });
    ctrl.abort.signal.throwIfAborted();
    if (!view.sessionsFresh || view.activeAccountId !== session.accountId ||
        !view.sessions.some(s => s.status === 'running' && sameSession(s, session))) throw new ConnectionLost('原训练会话不可用');
    ctx.runs.updateRun(run.id, { status: 'running', metrics: { message: '已接回原训练会话' } });
    await finish({ ctx, id: run.id, ctrl, session, provider, remote, engine, script: run.config.mode === 'script' }, outputRoot);
  });
}
