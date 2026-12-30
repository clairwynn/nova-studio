import fs from 'node:fs';
import path from 'node:path';
import type { ComputeProvider, ComputeSession, PluginContext, RunRecord, TrainingEngine } from '@stelaxis/plugin-sdk';
import {
  classifyArtifactFile, DELIVERABLE_WEIGHT_EXTS, resolveResumeInputFingerprint,
} from './artifactPolicy.js';
import { executeDeliveryTransaction, recordBlockedDelivery, type ExecuteDeliveryTransactionOptions } from './delivery.js';
import { buildGracefulWeightPolicy } from './deliveryRequirements.js';
import { readTrainingSecrets, redactManifestText } from './manifestRedaction.js';
import type { ActiveRunControl, GracefulStopOutcome, TrainerRunMetrics } from './monitor.js';
import { isProtectedGpu, shouldAutoStopAfterFinish, shouldReleaseOnExplicitStop } from './policy.js';
import { deliveryFailureDiagnostic } from './trainingDiagnosis.js';

export { parseWeightStep } from './artifactPolicy.js';

const BAD_GRACEFUL_OUTCOMES: ReadonlySet<GracefulStopOutcome> = new Set(['forced_kill', 'timed_out', 'not_running', 'failed']);
const MAX_SCAN_DEPTH = 16;

export interface FinishMonitorOptions {
  ctx: PluginContext;
  run: RunRecord;
  ctrl: ActiveRunControl;
  provider: ComputeProvider;
  session: ComputeSession;
  remoteRunDir?: string;
  remoteOutputDir: string;
  useDrive: boolean;
  driveOutputDir?: string;
  localOutputDir: string;
  localOutputRoot?: string;
  engine?: TrainingEngine | null;
  requireVerifiedRecovery?: boolean;
  checkpointSyncTimedOut?: boolean;
}
export interface LocalArtifactCheckResult { checkedOnDisk: boolean; nonEmptyFileCount: number; loraFiles: string[]; }

const normCmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const withSep = (p: string): string => (p.endsWith(path.sep) ? p : p + path.sep);

export async function verifyDownloadedOutputDir(localOutputDir: string): Promise<LocalArtifactCheckResult> {
  const empty: LocalArtifactCheckResult = { checkedOnDisk: false, nonEmptyFileCount: 0, loraFiles: [] };
  if (!localOutputDir) return empty;
  let rootLstat: fs.Stats;
  try { rootLstat = await fs.promises.lstat(localOutputDir); } catch { return empty; }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return { ...empty, checkedOnDisk: true };
  let realRoot: string;
  try { realRoot = await fs.promises.realpath(localOutputDir); } catch { return { ...empty, checkedOnDisk: true }; }
  const rootPrefix = withSep(normCmp(realRoot));
  const visitedDirs = new Set<string>([normCmp(realRoot)]);
  const loraFiles: string[] = [];
  let nonEmptyFileCount = 0;

  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const [full, rel] = [path.join(dir, ent.name), relPrefix ? `${relPrefix}/${ent.name}` : ent.name];
      try {
        if (ent.isDirectory()) {
          const subCmp = normCmp(await fs.promises.realpath(full));
          if (!subCmp.startsWith(rootPrefix) || visitedDirs.has(subCmp)) continue;
          visitedDirs.add(subCmp);
          await walk(full, rel, depth + 1);
        } else if (ent.isFile()) {
          const st = await fs.promises.lstat(full);
          if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || !normCmp(await fs.promises.realpath(full)).startsWith(rootPrefix)) continue;
          nonEmptyFileCount += 1;
          const cls = await classifyArtifactFile(rel, { fullPath: full });
          if (cls.ok) loraFiles.push(rel);
          else if (cls.kind === 'excluded_dir' && DELIVERABLE_WEIGHT_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
        }
      } catch { continue; }
    }
  };
  await walk(localOutputDir, '', 0);
  return { checkedOnDisk: true, nonEmptyFileCount, loraFiles };
}

function getGracefulFailureReason(ctrl: ActiveRunControl): string | null {
  if (ctrl.gracefulStopFailed) return ctrl.gracefulStopFailed;
  if (ctrl.gracefulStopOutcome && BAD_GRACEFUL_OUTCOMES.has(ctrl.gracefulStopOutcome)) {
    return ctrl.gracefulStopOutcome === 'forced_kill' || ctrl.gracefulStopOutcome === 'timed_out'
      ? '优雅早停等待超时或被迫终止，无法确认当前步权重已保存（已保留云卡）'
      : '优雅早停未确认训练进程正常保存当前步权重（已保留云卡）';
  }
  if (ctrl.gracefulStopRequested && ctrl.gracefulStopSucceeded === false && !ctrl.gracefulStopCommandSent && ctrl.gracefulStopOutcome !== 'exited_gracefully') {
    return '优雅早停未确认完成，无法确认当前步权重已保存（已保留云卡）';
  }
  return null;
}

export async function finishCancelledRun(opts: FinishMonitorOptions, duringRecovery = false): Promise<void> {
  const { ctx, run, ctrl, provider, session } = opts;
  const secrets = readTrainingSecrets(ctx);
  const protectedSession = isProtectedGpu(session.hardware, session.gpuName) || session.reused !== false;
  const rawStopCard = shouldReleaseOnExplicitStop({
    reused: session.reused !== false,
    cancelledByUser: true, stopSessionOnCancel: ctrl.stopSessionRequested, hardware: session.hardware, gpuName: session.gpuName,
  });
  const stopCard = rawStopCard && !protectedSession && !session.unmanaged;
  if (ctrl.stopSessionRequested && protectedSession) {
    ctx.runs.appendLog(run.id, 'warn', `[!] 检测到受保护显卡或复用会话（${session.name}），已拦截停卡释放并保留云卡`);
  }
  let releasedOk = false;
  if (stopCard) {
    try { await provider.release(session); releasedOk = true; }
    catch (err) { ctx.runs.appendLog(run.id, 'warn', `[!] 停止训练后释放云卡失败，请前往云端算力页手动确认：${redactManifestText(err instanceof Error ? err.message : String(err), secrets)}`); }
  }
  const message = duringRecovery
    ? (stopCard ? (releasedOk ? '回收阶段已中止并释放云卡' : '回收阶段已中止（释放云卡时出现警告，请核查）') : '回收阶段已中止（保留云卡）')
    : (stopCard ? (releasedOk ? '已停止训练并释放云卡' : '已停止训练（释放云卡时出现警告，请核查）') : '已停止训练进程（保留云卡）');
  ctx.runs.updateRun(run.id, {
    status: 'stopped',
    metrics: { message, autoStopped: releasedOk, failureKind: 'cancelled', relayEligible: false, authUrl: undefined, authAccountEmail: undefined } as TrainerRunMetrics,
  });
}

function buildCompletionMessage(graceful: boolean, syncedDrive: boolean, comfyImported: boolean): string {
  const prefix = graceful ? '优雅早停完成，当前步' : '训练完成，';
  if (syncedDrive && comfyImported) return `${prefix}本机、Drive 与 ComfyUI LoRA 全部必需目标均已核验并落盘`;
  if (syncedDrive) return `${prefix}本机与 Drive 双副本均已核验并落盘`;
  if (comfyImported) return `${prefix}本机与 ComfyUI LoRA 归档均已核验并落盘`;
  return graceful ? '优雅早停完成，当前步模型权重已核验并回传本机' : '训练完成，模型产物已核验并回传本机';
}

function buildDeliveryFailureMessage(
  graceful: boolean, reason: string | undefined, hasResumeFp: boolean, errorCode: string | undefined,
): string {
  const base = (reason ?? '').trim() || (graceful ? '优雅早停产物回传失败或未核验到当前步有效模型权重' : '训练产物回传失败或未核验到有效模型权重');
  const withHint = hasResumeFp && errorCode === 'NO_VALID_WEIGHTS' && !base.includes('未变更续训输入')
    ? `${base}（已排除未变更续训输入）` : base;
  return withHint.includes('保留云卡') ? withHint : `${withHint}（已保留云卡）`;
}

export async function finishCompletedOrGracefulRun(opts: FinishMonitorOptions): Promise<void> {
  const { ctx, run, ctrl, provider, session, remoteOutputDir } = opts;
  const secrets = readTrainingSecrets(ctx);
  const redact = (text: string) => redactManifestText(text, secrets);
  if (ctrl.pluginDisposing) return;
  const strictRecovery = opts.requireVerifiedRecovery === true || ctrl.gracefulStopRequested === true || opts.checkpointSyncTimedOut === true;
  const failGraceful = (rawReason: string): void => {
    const reason = redact(rawReason);
    ctx.runs.appendLog(run.id, 'error', `[!] 优雅早停失败，已保留云卡未自动停卡：${reason}`);
    ctx.runs.updateRun(run.id, {
      status: 'failed',
      metrics: { message: reason, autoStopped: false, failureKind: 'delivery_failed', relayEligible: false, authUrl: undefined, authAccountEmail: undefined } as TrainerRunMetrics,
    });
  };
  const preFail = getGracefulFailureReason(ctrl);
  if (preFail) { failGraceful(preFail); return; }

  ctx.runs.updateRun(run.id, {
    status: 'finishing',
    metrics: {
      message: ctrl.gracefulStopRequested ? '已收到优雅早停退出，正在回传并核验当前步模型权重...' : '训练完成，正在安全回传并核验模型产物...',
      authUrl: undefined, authAccountEmail: undefined,
    },
  });

  if (!strictRecovery && !opts.useDrive && typeof provider.downloadAndExtractDir !== 'function' && typeof provider.downloadFile !== 'function') {
    ctx.runs.updateRun(run.id, {
      status: 'completed',
      metrics: { message: '训练完成但回传失败（已保留云卡）', autoStopped: false, authUrl: undefined, authAccountEmail: undefined },
    });
    return;
  }

  const latestRun = typeof ctx.runs.getRun === 'function' ? (ctx.runs.getRun(run.id) ?? run) : run;
  const resumeFp = (await resolveResumeInputFingerprint(latestRun, ctrl.resumeInputFingerprint)) ?? (await resolveResumeInputFingerprint(run, ctrl.resumeInputFingerprint));
  const txOptions: ExecuteDeliveryTransactionOptions = {
    ctx, run: latestRun, ctrl, provider, session,
    remoteOutputDir, remoteRunDir: opts.remoteRunDir ?? ctrl.remoteRunDir ?? latestRun.remoteRunDir ?? undefined,
    localOutputDir: opts.localOutputDir, localOutputRoot: opts.localOutputRoot,
    useDrive: opts.useDrive, driveOutputDir: opts.driveOutputDir,
    engine: opts.engine ?? ctrl.engine ?? null,
    resumeInputFingerprint: resumeFp,
    gracefulWeightPolicy: buildGracefulWeightPolicy(run, latestRun, ctrl),
    requireCompleteDelivery: opts.requireVerifiedRecovery === true,
    strictRecovery,
    onProgress: (p) => {
      if (p.overallTotalBytes > 0) {
        ctx.runs.updateRun(run.id, {
          metrics: { message: `正在分片下载产物：${(p.overallTransferredBytes / (1024 * 1024)).toFixed(1)} / ${(p.overallTotalBytes / (1024 * 1024)).toFixed(1)} MB` },
        });
      }
    },
  };
  const tx = opts.checkpointSyncTimedOut
    ? await recordBlockedDelivery(txOptions, '检查点同步未在限时内完成，已保留云卡，可重试完整交付')
    : await executeDeliveryTransaction(txOptions);

  if (ctrl.pluginDisposing) return;
  if (ctrl.cancelled) { await finishCancelledRun(opts, true); return; }
  const postFail = getGracefulFailureReason(ctrl);
  if (postFail) { failGraceful(postFail); return; }

  const canAutoStop = !session.unmanaged && !ctrl.abort.signal.aborted && !ctrl.gracefulStopInFlight && !getGracefulFailureReason(ctrl) && shouldAutoStopAfterFinish({
    autoStop: run.autoStop, reused: session.reused !== false,
    downloadedLocal: tx.downloadedLocal, syncedDrive: tx.syncedDrive,
    deliveryVerified: tx.deliveryState.deliveryVerified,
    archivedAllRequiredTargets: tx.deliveryState.archivedAllRequiredTargets,
    cancelledByUser: false, stopSessionOnCancel: false, hardware: session.hardware, gpuName: session.gpuName,
  });

  if (!tx.ok) {
    const failureMsg = buildDeliveryFailureMessage(Boolean(ctrl.gracefulStopRequested), tx.failureReason, Boolean(resumeFp), tx.errorCode);
    ctx.runs.appendLog(run.id, 'error', redact(`[!] 零丢数据守卫生效：${failureMsg}（已保留云卡 ${session.name}，远端产物位于 ${remoteOutputDir}）`));
    if (strictRecovery) {
      ctx.runs.updateRun(run.id, {
        status: 'failed',
        metrics: {
          message: failureMsg, autoStopped: false, failureKind: 'delivery_failed', relayEligible: false,
          deliveryState: tx.deliveryState, trainingDiagnostic: deliveryFailureDiagnostic(),
          localOutputPath: tx.downloadedLocal ? tx.localOutputPath : undefined,
          driveOutputPath: tx.syncedDrive ? tx.driveOutputPath : undefined,
          authUrl: undefined, authAccountEmail: undefined,
        } as TrainerRunMetrics,
      });
      ctx.events.emit({ type: 'notification', level: 'error', title: redact(`产物回传失败：${run.title}`), body: redact(`${failureMsg}（云卡 ${session.name}）`) });
    } else {
      ctx.runs.updateRun(run.id, {
        status: 'completed',
        metrics: {
          message: '训练完成但回传失败（已保留云卡）', autoStopped: false, deliveryState: tx.deliveryState,
          localOutputPath: undefined, driveOutputPath: undefined, authUrl: undefined, authAccountEmail: undefined,
        } as TrainerRunMetrics,
      });
    }
    return;
  }

  let autoStopped = false;
  if (canAutoStop) {
    try {
      await provider.release(session);
      autoStopped = true;
      ctx.runs.appendLog(run.id, 'info', '[+] 全部必需目标已核验并落盘，自动停卡释放计费完成');
    } catch (err) {
      ctx.runs.appendLog(run.id, 'warn', `[!] 产物已落盘，但自动停卡释放失败，请前往云端算力页手动停止：${redact(err instanceof Error ? err.message : String(err))}`);
    }
  } else if (run.autoStop && !session.reused && !isProtectedGpu(session.hardware, session.gpuName)) {
    ctx.runs.appendLog(run.id, 'warn', `[!] 交付校验或必需归档未全绿，已强制保留云卡 ${session.name}`);
  }

  const message = buildCompletionMessage(Boolean(ctrl.gracefulStopRequested), tx.syncedDrive, tx.comfyImported);
  ctx.runs.updateRun(run.id, {
    status: 'completed',
    metrics: {
      message, localOutputPath: tx.localOutputPath, driveOutputPath: tx.driveOutputPath,
      deliveryState: tx.deliveryState, trainingDiagnostic: null, autoStopped, authUrl: undefined, authAccountEmail: undefined,
    } as TrainerRunMetrics,
  });
  const notifyBody = tx.syncedDrive
    ? `本机（${tx.localOutputPath ?? opts.localOutputDir}）与 Drive（${tx.driveOutputPath ?? opts.driveOutputDir}）均已核验并落盘`
    : `产物已核验并保存至 ${tx.localOutputPath ?? opts.localOutputDir}`;
  ctx.events.emit({
    type: 'notification', level: 'success',
    title: redact(ctrl.gracefulStopRequested ? `优雅早停完成：${run.title}` : `训练完成：${run.title}`),
    body: redact(notifyBody),
  });
}
