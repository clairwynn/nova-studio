import type { ComputeProvider, ComputeSession, ModelProfile, PluginContext, RunEventRecord, RunRecord, TrainingEngine } from '@stelaxis/plugin-sdk';
import type { WeightFingerprint } from './artifactPolicy.js';
import { isSafeArtifactPathForRecord, readTrainingSecrets } from './manifestRedaction.js';
import { createCheckpointSyncQueue } from './checkpointSync.js';
import { finishCancelledRun, finishCompletedOrGracefulRun } from './monitorFinish.js';
import { downloadAndRegisterSample, drainSamplePreviews } from './monitorSamples.js';
import {
  createTelemetryTracker, type TrainerRunMetrics,
} from './monitorTelemetry.js';
import { appendPartialLine, buildPollScript, sleepAbortableOrWake } from './monitorPolling.js';
import { shQuote } from './policy.js';
import { createTrainerDiagnosisTracker } from './trainingDiagnosis.js';
import { classifyRunFailure, triggerDisconnectRecovery } from './resumeSpec.js';

export type { TrainerRunMetrics };
export type GracefulStopOutcome = 'exited_gracefully' | 'forced_kill' | 'timed_out' | 'not_running' | 'failed';
interface PollPayload { offset: number; size?: number; alive: boolean; rc: number | null; chunk: string; partial?: boolean; }

export interface ActiveRunControl {
  runId: string; abort: AbortController; cancelled: boolean; pluginDisposing?: boolean; stopSessionRequested: boolean;
  confirmDriveAuth?: () => void; extendTimer?: ReturnType<typeof setInterval>; driveBackupTimer?: ReturnType<typeof setInterval>;
  gracefulStopRequested?: boolean; gracefulStopCommandSent?: boolean; gracefulStopInFlight?: boolean; gracefulStopSucceeded?: boolean;
  gracefulStopOutcome?: GracefulStopOutcome; gracefulStopStep?: number; preGracefulCheckpoints?: Set<string>;
  gracefulStopFailed?: string; gracefulStopPromise?: Promise<void>; recoveryStarted?: boolean; sampleInFlight?: boolean;
  wakePoll?: () => void; provider?: ComputeProvider; engine?: TrainingEngine; session?: ComputeSession;
  remoteRunDir?: string; remoteOutputDir?: string; remoteDatasetDir?: string; remoteSecretsPath?: string;
  driveOutputDir?: string; localOutputDir?: string; profileId?: string; sampleDedupeSet?: Set<string>;
  resumeInputFingerprint?: WeightFingerprint;
  launchDispatched?: boolean;
}

export interface MonitorOptions {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; provider: ComputeProvider; engine: TrainingEngine;
  session: ComputeSession; remoteRunDir: string; remoteOutputDir: string; useDrive: boolean;
  driveOutputDir?: string; localOutputDir: string; localOutputRoot?: string;
  pollIntervalMs?: number; maxPollErrs?: number; requireVerifiedRecovery?: boolean; profile?: ModelProfile | null;
}

function buildForceKillScript(remoteRunDir: string): string {
  const qPid = shQuote(`${remoteRunDir}/train.pid`);
  return `if [ -f ${qPid} ]; then
  P=$(cat ${qPid} 2>/dev/null | tr -dc '0-9')
  if [ -n "$P" ]; then
    kill -TERM -- -"$P" 2>/dev/null || kill -TERM "$P" 2>/dev/null || true
    sleep 2
    if kill -0 "$P" 2>/dev/null; then kill -KILL -- -"$P" 2>/dev/null || kill -KILL "$P" 2>/dev/null || true; fi
  fi
fi`;
}

export async function monitorRemoteAndFinish(opts: MonitorOptions): Promise<void> {
  const { ctx, run, ctrl, provider, engine, session, remoteRunDir, remoteOutputDir } = opts;
  const pollIntervalMs = opts.pollIntervalMs ?? 12_000;
  const maxPollErrs = opts.maxPollErrs !== undefined && opts.maxPollErrs > 0 ? Math.floor(opts.maxPollErrs) : 20;
  Object.assign(ctrl, { provider, engine, session, remoteRunDir, remoteOutputDir, driveOutputDir: opts.driveOutputDir, localOutputDir: opts.localOutputDir });
  const samplePaths = ctrl.sampleDedupeSet ??= new Set<string>();

  ctrl.extendTimer = setInterval(() => {
    provider.extend(session).then((r) => { if (r.ok) ctx.runs.appendLog(run.id, 'info', '[*] 15m 看门狗自动续期成功'); }).catch(() => {});
  }, 15 * 60 * 1000);

  let driveBackupPromise: Promise<void> | null = null;
  if (opts.useDrive && opts.driveOutputDir) {
    const driveDir = opts.driveOutputDir;
    let backupBusy = false;
    ctrl.driveBackupTimer = setInterval(() => {
      if (backupBusy || ctrl.cancelled) return;
      backupBusy = true;
      driveBackupPromise = provider
        .exec(session, `mkdir -p ${shQuote(driveDir)} && cp -rf ${shQuote(`${remoteOutputDir}/.`)} ${shQuote(`${driveDir}/`)} && sync`, { timeoutMs: 120_000, signal: ctrl.abort.signal })
        .then((r) => { if (r.ok) ctx.runs.appendLog(run.id, 'info', '[*] 15m 增量备份至 Google Drive 完成'); })
        .catch(() => {})
        .finally(() => { backupBusy = false; });
    }, 15 * 60 * 1000);
  }

  let activeWakeResolver: (() => void) | null = null;
  ctrl.wakePoll = () => { const fn = activeWakeResolver; activeWakeResolver = null; fn?.(); };
  const clearTimers = () => {
    ctrl.wakePoll = undefined; activeWakeResolver = null;
    if (ctrl.extendTimer) { clearInterval(ctrl.extendTimer); ctrl.extendTimer = undefined; }
    if (ctrl.driveBackupTimer) { clearInterval(ctrl.driveBackupTimer); ctrl.driveBackupTimer = undefined; }
  };

  const initialRun = (typeof ctx.runs.getRun === 'function' ? ctx.runs.getRun(run.id) : null) ?? run;
  const secrets = readTrainingSecrets(ctx);
  const tracker = createTelemetryTracker(initialRun, samplePaths, (value) => isSafeArtifactPathForRecord(value, secrets));
  const diagnosis = await createTrainerDiagnosisTracker({ ctx, run: initialRun, engine, session, profile: opts.profile });
  let diagnosticMetrics = initialRun.metrics;
  const appendTrainingLog = (level: RunEventRecord['level'], line: string, metric?: { step?: number; loss?: number }) =>
    ctx.runs.appendLog(run.id, level, diagnosis.appendLine(line), metric);
  const ckptQueue = createCheckpointSyncQueue({
    ctx, run: initialRun, ctrl, provider, session,
    localOutputDir: opts.localOutputDir, resumeInputFingerprint: ctrl.resumeInputFingerprint,
  });
  const sampleAbort = new AbortController();
  const sampleSignal = AbortSignal.any([ctrl.abort.signal, sampleAbort.signal]);
  const pendingSampleTasks = new Set<Promise<void>>();
  let [logOffset, pendingLine, consecutivePollErrs, consecutiveMissingExit] = [run.logOffset || 0, '', 0, 0];
  let exitCode: number | null = null;
  let oomDetected = Boolean(((initialRun.metrics ?? {}) as TrainerRunMetrics).oomDetected);
  let disconnected = false;
  let loopError: Error | null = null;
  let terminalMetricsRecorded = false;

  const handleFailureRecovery = async (err: Error): Promise<never> => {
    sampleAbort.abort();
    await ckptQueue.drain(500, { cancelOnTimeout: true });
    ckptQueue.cancel();
    const failureKind = classifyRunFailure({
      cancelled: ctrl.cancelled || ctrl.gracefulStopRequested, oomDetected, disconnected, exitCode,
      error: err,
    });
    const latestRun = (typeof ctx.runs.getRun === 'function' ? ctx.runs.getRun(run.id) : null) ?? run;
    const rec = await triggerDisconnectRecovery({
      ctx, run: latestRun, failureKind, lastSyncedCheckpoint: ckptQueue.getLastSynced(),
      workflowPort: ctx.registry?.getWorkflowPort?.() ?? null, persistMetrics: !terminalMetricsRecorded,
    }).catch(() => {
      ctx.runs.updateRun(run.id, { metrics: { failureKind, relayEligible: false } as TrainerRunMetrics });
      return null;
    });
    if (rec?.triggered && rec.mode === 'standalone_enqueued') ctx.runs.appendLog(run.id, 'warn', `[!] 检测到云端断连，已基于校验检查点自动入队续训（queueId=${rec.queueId ?? 'unknown'}）`);
    else if (rec?.triggered && rec.mode === 'queue_managed') ctx.runs.appendLog(run.id, 'warn', '[!] 检测到云端断连，已标记可接力状态交由自动化队列自动续训');
    throw err;
  };

  try {
    while (true) {
      if (ctrl.pluginDisposing) { ckptQueue.cancel(); return; }
      if (ctrl.cancelled) {
        ckptQueue.cancel();
        ctx.runs.appendLog(run.id, 'warn', '[*] 正在优雅终止云端训练进程组 (kill -TERM)...');
        // CRITICAL: ignoreCancel=true so cancel flag never kills our own kill -TERM command!
        await provider.exec(session, buildForceKillScript(remoteRunDir), { timeoutMs: 20_000, ignoreCancel: true }).catch((err) => {
          appendTrainingLog('warn', `[!] 终止远端训练进程组时返回警告：${err instanceof Error ? err.message : String(err)}`);
        });
        break;
      }
      if (ctrl.gracefulStopFailed) break;

      const pollRes = await provider.exec(session, buildPollScript(remoteRunDir, logOffset), { timeoutMs: 45_000, signal: ctrl.abort.signal }).catch((err) => {
        if (ctrl.pluginDisposing || ctrl.cancelled || ctrl.gracefulStopFailed) {
          return { ok: false, exitCode: null, stdout: '', stderr: '', error: err instanceof Error ? err.message : String(err) };
        }
        throw err;
      });
      if (ctrl.pluginDisposing) { ckptQueue.cancel(); return; }
      if (ctrl.cancelled) continue;
      if (ctrl.gracefulStopFailed) break;

      const matched = pollRes.ok ? pollRes.stdout.match(/STELAXIS_POLL:(\{.*\})/) : null;
      let parsed: PollPayload | null = null;
      if (matched?.[1]) { try { parsed = JSON.parse(matched[1]) as PollPayload; } catch { parsed = null; } }
      if (!pollRes.ok || !parsed) {
        consecutivePollErrs++;
        const reason = !pollRes.ok
          ? `远端日志轮询网络抖动（${consecutivePollErrs}/${maxPollErrs}，云端训练进程不受影响）：${pollRes.error || ''}`
          : `远端日志轮询载荷解析异常（${consecutivePollErrs}/${maxPollErrs}），将在重试中恢复`;
        appendTrainingLog('warn', '[!] ' + reason);
        if (consecutivePollErrs >= maxPollErrs) {
          disconnected = !pollRes.ok && classifyRunFailure({ error: pollRes.error || pollRes.stderr }) === 'disconnect';
          throw new Error(!pollRes.ok ? `连续 ${maxPollErrs} 次无法连接云端训练会话` : `连续 ${maxPollErrs} 次远端日志轮询载荷异常`);
        }
        await sleepAbortableOrWake(Math.min(20_000, 3000 * consecutivePollErrs), ctrl.abort.signal, (fn) => { activeWakeResolver = fn; });
        continue;
      }
      consecutivePollErrs = 0;

      const prevLogOffset = logOffset;
      logOffset = parsed.offset;
      const advancedOffset = parsed.offset > prevLogOffset;
      const hasMoreLogToDrain = typeof parsed.size === 'number' && parsed.offset < parsed.size && advancedOffset;
      const willFinishLoop = !parsed.alive && !hasMoreLogToDrain && (parsed.rc !== null || consecutiveMissingExit + 1 >= 2);
      let completedLines: string[] = [];

      if (parsed.chunk) {
        if (parsed.partial === true) {
          pendingLine = appendPartialLine(pendingLine, parsed.chunk, (line) => appendTrainingLog('info', line));
        } else {
          const parts = parsed.chunk.split(/\r|\n/);
          if (pendingLine.length > 0) { parts[0] = pendingLine + (parts[0] ?? ''); pendingLine = ''; }
          completedLines = parts;
        }
      }
      if (willFinishLoop && pendingLine.length > 0) { completedLines.push(pendingLine); pendingLine = ''; }

      const batch = completedLines.length > 0
        ? tracker.consumeLines(completedLines, engine, appendTrainingLog)
        : { metricsPatch: null, newCheckpoints: [], newSamples: [], oomNewlyDetected: false };
      if (batch.oomNewlyDetected) oomDetected = true;

      // Batch run update ONCE per poll cycle; strip unverified latestCheckpoint (owned by checkpointSync after disk verify)
      const { latestCheckpoint: _unverifiedCkpt, ...safePatch } = batch.metricsPatch ?? {};
      if (batch.newSamples.length > 0) safePatch.observedSamplePaths = [...samplePaths];
      const abnormalExit = willFinishLoop && !ctrl.gracefulStopRequested && parsed.rc !== null && parsed.rc !== 0;
      if (abnormalExit) {
        safePatch.failureKind = classifyRunFailure({ oomDetected, exitCode: parsed.rc });
        safePatch.relayEligible = false;
        if (safePatch.failureKind === 'oom') safePatch.oomDetected = true;
      }
      if (safePatch.speedText) safePatch.speedText = diagnosis.redactLine(safePatch.speedText);
      if (safePatch.message) safePatch.message = diagnosis.redactLine(safePatch.message);
      diagnosticMetrics = { ...diagnosticMetrics, ...safePatch };
      const diagnostic = diagnosis.inspect(diagnosticMetrics, { terminal: abnormalExit, oomDetected: oomDetected || safePatch.oomDetected === true });
      if (diagnostic !== undefined) safePatch.trainingDiagnostic = diagnostic;
      if (Object.keys(safePatch).length > 0) ctx.runs.updateRun(run.id, { logOffset, metrics: safePatch });
      else if (advancedOffset) ctx.runs.updateRun(run.id, { logOffset });
      terminalMetricsRecorded ||= abnormalExit;

      for (const ckpt of batch.newCheckpoints) {
        if (!ctrl.gracefulStopRequested) {
          if (!ctrl.preGracefulCheckpoints) ctrl.preGracefulCheckpoints = new Set<string>();
          ctrl.preGracefulCheckpoints.add(ckpt.remotePath);
          const base = ckpt.remotePath.replace(/\\/g, '/').split('/').pop();
          if (base) ctrl.preGracefulCheckpoints.add(base);
        }
        ckptQueue.enqueue({ step: ckpt.step, remotePath: ckpt.remotePath });
      }
      for (const sample of batch.newSamples) {
        const task = downloadAndRegisterSample({
          ctx, runId: run.id, provider, session, remotePath: sample.remotePath,
          step: sample.step, signal: sampleSignal, dedupeSet: samplePaths,
        }).then((res) => {
          if (!res.ok && res.error && !sampleSignal.aborted) {
            appendTrainingLog('warn', `[!] 采样预览下载跳过（${sample.remotePath}）：${res.error}`);
          }
        }).catch(() => {}).finally(() => { pendingSampleTasks.delete(task); });
        pendingSampleTasks.add(task);
      }

      if (!parsed.alive && parsed.rc !== null) { if (hasMoreLogToDrain) continue; exitCode = parsed.rc; break; }
      if (!parsed.alive && parsed.rc === null) {
        if (hasMoreLogToDrain) continue;
        consecutiveMissingExit++;
        if (consecutiveMissingExit >= 2) {
          if (ctrl.gracefulStopRequested) break;
          throw new Error('云端训练进程已异常退出且未写入 train.exit');
        }
      } else { consecutiveMissingExit = 0; }
      if (hasMoreLogToDrain) continue;
      await sleepAbortableOrWake(pollIntervalMs, ctrl.abort.signal, (fn) => { activeWakeResolver = fn; });
    }
  } catch (err) {
    loopError = err instanceof Error ? err : new Error(String(err));
  } finally {
    ctrl.recoveryStarted = true;
    clearTimers();
    if (ctrl.pluginDisposing || ctrl.cancelled) { ckptQueue.cancel(); sampleAbort.abort(); }
    if (driveBackupPromise) await driveBackupPromise.catch(() => {});
  }

  if (ctrl.pluginDisposing) { ckptQueue.cancel(); await ckptQueue.drain(2_000).catch(() => {}); return; }
  if (ctrl.cancelled) { ckptQueue.cancel(); await ckptQueue.drain(2_000).catch(() => {}); await finishCancelledRun(opts, false); return; }
  if (loopError) await handleFailureRecovery(loopError);

  if (ctrl.gracefulStopPromise) await ctrl.gracefulStopPromise.catch(() => {});
  if (ctrl.pluginDisposing || ctrl.cancelled) {
    ckptQueue.cancel(); sampleAbort.abort();
    if (ctrl.cancelled && !ctrl.pluginDisposing) await finishCancelledRun(opts, false);
    return;
  }

  if (ctrl.gracefulStopRequested) {
    const badOutcome = ctrl.gracefulStopOutcome !== undefined && ctrl.gracefulStopOutcome !== 'exited_gracefully';
    const allowedGracefulExit = !badOutcome && (exitCode === 0 || exitCode === 138);
    if (!ctrl.gracefulStopFailed && !allowedGracefulExit) {
      ctrl.gracefulStopFailed = exitCode === null
        ? '优雅早停后训练进程异常退出且缺失 train.exit，无法确认当前步权重已保存（已保留云卡）'
        : `优雅早停后训练进程异常退出（退出码 ${exitCode}），无法确认当前步权重已保存（已保留云卡）`;
      if (!ctrl.gracefulStopOutcome || ctrl.gracefulStopOutcome === 'exited_gracefully') {
        ctrl.gracefulStopOutcome = exitCode === 124 ? 'timed_out' : exitCode === 137 || exitCode === 143 ? 'forced_kill' : 'failed';
      }
    }
  } else if (exitCode !== 0) {
    await handleFailureRecovery(new Error(`云端训练异常退出（退出码 ${exitCode ?? '未知'}）`));
  }
  const checkpointSyncTimedOut = !ctrl.gracefulStopFailed && !(await ckptQueue.drain(30_000, { cancelOnTimeout: true })).drained;
  ckptQueue.cancel();
  if (!checkpointSyncTimedOut && !ctrl.gracefulStopFailed) await drainSamplePreviews(pendingSampleTasks, sampleAbort);
  sampleAbort.abort();
  if (ctrl.pluginDisposing) return;
  if (ctrl.cancelled) { await finishCancelledRun(opts, false); return; }

  const lastStep = tracker.getLastStep();
  const finishOpts = lastStep !== undefined && typeof ctx.runs.getRun !== 'function' && (run.metrics?.step ?? 0) < lastStep
    ? { ...opts, run: { ...run, metrics: { ...run.metrics, step: lastStep } } }
    : opts;
  await finishCompletedOrGracefulRun({ ...finishOpts, checkpointSyncTimedOut });
}
