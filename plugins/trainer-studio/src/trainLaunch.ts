import {
  VALID_GPU_TIERS, type AutoRelayCheckpoint, type ComputeProvider, type ComputeSession, type DatasetRecord, type Disposable,
  type GpuTier, type ModelProfile, type PluginContext, type RemoteFilePayload,
  type RemoteTrainContext, type RunRecord, type TrainingEngine, type TrainJobSpec,
} from '@stelaxis/plugin-sdk';
import { ensureTrainingAssets } from './assetPrep.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from './monitor.js';
import { isProtectedGpu, shQuote } from './policy.js';
import { markProfileSmokeSeen, runPostAcquirePreflight } from './preflight.js';
import { redactSecretText } from './preflightAuth.js';
import { diagnoseTerminalTrainingError, diagnosticSecrets, redactDiagnosticText } from './trainingDiagnosis.js';
import type { TrainerPreflightReport, TrainerPreflightRunMetrics } from './preflightTypes.js';
import {
  createG4GuardedProvider, detectProtectedG4Hardware, evaluateCatchSessionRelease,
  formatG4ProtectionLog, formatG4RetainedRunMessage,
} from './sessionReleaseGuard.js';
import { executeCloudSmokeTest, smokeResultToCheckItem } from './smokeTest.js';
import {
  buildDetachedLaunchScript, buildRemoteTrainSpec, checkCancel, mergeFullReport,
  mountDriveIfNeeded, PipelineBlockError, resolveSessionVramGb, uploadRemoteFile, uploadResumeIfNeeded,
} from './trainLaunchHelpers.js';
import type { StartTrainPayload } from './validator.js';
import { CHANGED_TRAINING_FAVORITE, isTrainingModelSourceStillBound, type TrainingModelSource } from './trainingModelSource.js';

export interface TrainPipelineArgs {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; grabLock: Disposable;
  cleanupControl: (runId: string) => void; provider: ComputeProvider; engine: TrainingEngine;
  profile: ModelProfile; profileId: string; dataset: DatasetRecord; body: StartTrainPayload;
  modelSource?: TrainingModelSource;
  resolvedConfig: Record<string, unknown>; extraConfig: Record<string, unknown>;
  safeJobName: string; remoteRunDir: string; remoteDatasetDir: string;
  remoteOutputDir: string; remoteSecretsPath: string;
  effectiveUseDrive: boolean; driveSubdir: string; driveOutputDir?: string;
  localOutputDir: string; resumePath: string; protectedG4: boolean; relayCheckpoint?: AutoRelayCheckpoint;
  expectedAccountId?: string; preReport?: TrainerPreflightReport; enableSmokeTest?: boolean;
}

export async function executeTrainPipeline(args: TrainPipelineArgs): Promise<void> {
  const {
    ctx, run, ctrl, grabLock, cleanupControl, provider, engine, profile, profileId, dataset, modelSource,
    body, resolvedConfig: rc, extraConfig, safeJobName, remoteRunDir, remoteDatasetDir,
    remoteOutputDir, remoteSecretsPath, effectiveUseDrive, driveOutputDir,
    localOutputDir, resumePath, protectedG4, expectedAccountId, preReport, enableSmokeTest,
  } = args;
  const runId = run.id;
  const hfToken = ctx.settings.getCore<string>('hfToken', '').trim();
  const civitaiToken = ctx.settings.getCore<string>('civitaiToken', '').trim();
  const secrets = [hfToken, civitaiToken];
  let session: ComputeSession | null = null;
  let trainingLaunched = false;
  let secretsUploaded = false;
  let foreignOrUnverifiedSession = false;
  let smokeSecretsPath = '';

  Object.assign(ctrl, {
    provider, engine, profileId, remoteRunDir, remoteDatasetDir,
    remoteOutputDir, remoteSecretsPath, driveOutputDir, localOutputDir,
  });

  try {
    checkCancel(ctrl);
    if (modelSource?.favorite && !await isTrainingModelSourceStillBound(ctx, modelSource)) throw new Error(CHANGED_TRAINING_FAVORITE);
    checkCancel(ctrl);
    const expectedAcc = typeof expectedAccountId === 'string' ? expectedAccountId.trim() : '';
    if (expectedAcc && provider.supportsAccountBoundAcquire !== true) throw new Error('当前算力插件无法在开卡时核对核准账号，已拒绝启动');
    ctx.runs.updateRun(runId, { status: 'grabbing', metrics: { message: '正在抢占/连接云端 GPU...' } });
    session = await provider.acquire(
      {
        hardware: body.hardware, highMem: body.highMem, minVramMib: body.minVramMib ?? 0,
        idempotencyKey: body._idempotencyKey?.trim() || runId,
        ...(body.fallbackTiers?.length ? { fallbackTiers: body.fallbackTiers } : {}),
        ...(expectedAcc ? { expectedAccountId: expectedAcc } : {}),
        reuseSession: body.reuseSession, autoRetry: body.autoRetry !== false,
        ...(body.retryIntervalSec !== undefined ? { retryIntervalSec: body.retryIntervalSec } : {}),
        ...(body.maxAttempts !== undefined ? { maxAttempts: body.maxAttempts } : {}),
        labelPrefix: 'stelaxis-train',
      },
      (ev) => {
        const cleanMsg = redactSecretText(ev.message, secrets);
        ctx.runs.appendLog(runId, ev.stage === 'warning' ? 'warn' : 'info', `[抢卡] ${cleanMsg}`);
        ctx.runs.updateRun(runId, { metrics: { message: cleanMsg } });
      },
      ctrl.abort.signal,
    );
    grabLock.dispose();
    ctrl.session = session;

    const liveAcc = typeof session.accountId === 'string' ? session.accountId.trim() : '';
    if (expectedAcc && (!liveAcc || liveAcc !== expectedAcc)) {
      foreignOrUnverifiedSession = true;
      throw new Error(`分配会话账号（${liveAcc || '未知'}）与核准账号（${expectedAcc}）不一致，已拒绝启动并保留原会话`);
    }

    checkCancel(ctrl);
    let effectiveVramGb = resolveSessionVramGb(session, body);
    const acqMetrics: TrainerPreflightRunMetrics = { ...(effectiveVramGb > 0 ? { gpuVramGb: effectiveVramGb } : {}) };
    ctx.runs.updateRun(runId, { session, metrics: acqMetrics });

    await mountDriveIfNeeded(args, session, secrets);

    checkCancel(ctrl);
    ctx.runs.updateRun(runId, { metrics: { message: '正在核验云端实卡显存与磁盘空间...' } });
    const postReport = await runPostAcquirePreflight({
      provider, session, engine, profile, hardware: body.hardware, highMem: body.highMem,
      config: rc, localFreeBytes: preReport?.diskSummary?.localFreeBytes, signal: ctrl.abort.signal,
    });
    checkCancel(ctrl);
    if (postReport.availableVramGb && postReport.availableVramGb > 0) effectiveVramGb = postReport.availableVramGb;
    let fullReport = mergeFullReport(preReport, postReport);
    for (const c of postReport.checks) {
      if (c.severity === 'warning') ctx.runs.appendLog(runId, 'warn', `[云端预检警告] ${c.label}：${redactSecretText(c.detail, secrets)}`);
    }
    if (!postReport.ok) {
      const block = postReport.blockingCheck ?? postReport.checks.find((c) => !c.ok || c.severity === 'error') ?? null;
      throw new PipelineBlockError(
        block?.detail || '云端实卡显存或磁盘空间不足，已终止启动',
        { preflightReport: fullReport, preflightAction: block?.action },
      );
    }
    const postMetrics: TrainerPreflightRunMetrics = {
      preflightOk: true, preflightReport: fullReport,
      ...(effectiveVramGb > 0 ? { gpuVramGb: effectiveVramGb } : {}),
    };
    ctx.runs.updateRun(runId, { metrics: postMetrics });

    checkCancel(ctrl);
    const assetRes = await ensureTrainingAssets({
      ctx, runId, session, profile, modelSource, preferMirror: body.preferMirror, useRemoteCache: body.useCloudCache !== false,
      hfToken: hfToken || undefined, civitaiToken: civitaiToken || undefined, signal: ctrl.abort.signal,
    });
    checkCancel(ctrl);
    if (!assetRes.ok) throw new Error(assetRes.error || '云端底模下载失败');
    const effectiveExtraConfig = Object.keys(assetRes.resolvedPaths).length > 0
      ? { ...extraConfig, resolvedAssetPaths: assetRes.resolvedPaths }
      : extraConfig;

    checkCancel(ctrl);
    ctx.runs.updateRun(runId, { status: 'uploading', metrics: { message: '正在分片上传数据集与配置...', authUrl: undefined, authAccountEmail: undefined } });
    const { runCtx, spec } = buildRemoteTrainSpec({
      runId, safeJobName, engine, profileId, dataset, body, resolvedConfig: rc, extraConfig: effectiveExtraConfig,
      remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath, hfToken, driveOutputDir, resumePath,
    });

    const ckptRemoteDir = resumePath ? (engine.resolveCheckpointRemoteDir?.(spec, runCtx) ?? `${remoteRunDir}/resume`) : '';
    const mkdirDirs = [remoteRunDir, remoteDatasetDir, remoteOutputDir, ...(ckptRemoteDir ? [ckptRemoteDir] : [])].map(shQuote).join(' ');
    const mkdirRes = await provider.exec(session, `mkdir -p ${mkdirDirs}`, { timeoutMs: 30_000, signal: ctrl.abort.signal });
    checkCancel(ctrl);
    if (!mkdirRes.ok) throw new Error(mkdirRes.error || mkdirRes.stderr || '创建云端任务目录失败');

    const up = await provider.packAndUploadDir!(session, dataset.localPath, remoteDatasetDir, { signal: ctrl.abort.signal, datasetOnly: true });
    checkCancel(ctrl);
    ctx.runs.appendLog(runId, 'info', `[+] 数据集已上传并校验（${up.fileCount} 文件，${(up.archiveBytes / (1024 * 1024)).toFixed(1)} MB）`);

    const remoteCkptPath = await uploadResumeIfNeeded(args, session, ckptRemoteDir);
    const remoteSpec: TrainJobSpec = {
      ...spec,
      ...(remoteCkptPath ? { resumeCheckpointPath: remoteCkptPath } : {}),
      ...(modelSource?.favorite ? { storageFavoriteRole: modelSource.favorite.asset.role } : {}),
    };
    const files: RemoteFilePayload[] = [
      ...engine.buildJobFiles(remoteSpec, runCtx),
      { remotePath: `${remoteRunDir}/_run_train.sh`, content: engine.buildLaunchScript(remoteSpec, runCtx), mode: '0755' },
      ...(hfToken ? [{ remotePath: remoteSecretsPath, content: `export HF_TOKEN=${shQuote(hfToken)}\n`, mode: '0600' as const }] : []),
    ];
    for (const f of files) {
      checkCancel(ctrl);
      await uploadRemoteFile(
        provider, session, f, ctrl.abort.signal,
        f.remotePath === remoteSecretsPath ? () => { secretsUploaded = true; } : undefined,
      );
      checkCancel(ctrl);
    }

    ctx.runs.updateRun(runId, { status: 'installing', metrics: { message: `正在云端部署训练器引擎（${engine.displayName}）...` } });
    const installRes = await provider.exec(session, engine.buildInstallScript(runCtx, remoteSpec), { timeoutMs: 900_000, signal: ctrl.abort.signal });
    checkCancel(ctrl);
    if (!installRes.ok) throw new Error(installRes.error || installRes.stderr || '云端环境安装失败');
    ctx.runs.appendLog(runId, 'info', '[+] 云端无头训练环境部署完成');

    const isolatedSmokeSecretsPath = `${remoteRunDir}/smoke_secrets.env`;
    if (enableSmokeTest !== false && typeof engine.buildSmokeTestScript === 'function' && hfToken) {
      checkCancel(ctrl);
      smokeSecretsPath = isolatedSmokeSecretsPath;
      await uploadRemoteFile(provider, session, { remotePath: smokeSecretsPath, content: `export HF_TOKEN=${shQuote(hfToken)}\n`, mode: '0600' }, ctrl.abort.signal);
      checkCancel(ctrl);
    }
    const smokeRunCtx: RemoteTrainContext = { ...runCtx, remoteSecretsPath: isolatedSmokeSecretsPath };
    const sessionHw: GpuTier = (VALID_GPU_TIERS as readonly string[]).includes(session.hardware) ? (session.hardware as GpuTier) : body.hardware;
    const smokeRes = await executeCloudSmokeTest({
      enableSmokeTest: enableSmokeTest !== false, provider, session, engine, profile, hardware: sessionHw,
      gpuVramGb: effectiveVramGb, remoteSpec, runCtx: smokeRunCtx, resolvedConfig: rc,
      formalOutputDir: remoteOutputDir, driveOutputDir, signal: ctrl.abort.signal,
      onLog: (lvl, line) => ctx.runs.appendLog(runId, lvl, line), secretsToRedact: secrets,
    });
    checkCancel(ctrl);
    const smokeCheck = smokeResultToCheckItem(smokeRes);
    fullReport = mergeFullReport(preReport, postReport, smokeCheck, smokeRes);
    if (!smokeRes.ok) {
      throw new PipelineBlockError(smokeRes.detail, {
        preflightReport: fullReport, preflightAction: smokeRes.action ?? smokeCheck.action, smokeSummary: smokeRes,
      });
    }
    if (smokeRes.executed && smokeRes.ok && smokeRes.executedSteps === 1) await markProfileSmokeSeen(ctx.dataDir, profile.id);
    const smokeOkMetrics: TrainerPreflightRunMetrics = { preflightOk: true, preflightReport: fullReport, smokeSummary: smokeRes };
    ctx.runs.updateRun(runId, { metrics: smokeOkMetrics });

    checkCancel(ctrl);
    ctx.runs.updateRun(runId, { status: 'running', metrics: { message: '训练已脱钩启动，正在采集实时进度...' } });
    const launchRes = await provider.exec(session, buildDetachedLaunchScript(remoteRunDir, smokeSecretsPath), { timeoutMs: 30_000, signal: ctrl.abort.signal });
    if (!launchRes.ok) throw new Error(launchRes.error || '启动远端训练进程失败');
    trainingLaunched = true;

    const latestRun = ctx.runs.getRun(runId) ?? run;
    const g4Ctx = { session, requestedHardware: protectedG4 ? 'G4' : body.hardware };
    const protectedLabel = detectProtectedG4Hardware(g4Ctx);
    const isG4Session = protectedG4 || Boolean(protectedLabel) || isProtectedGpu(session.hardware, session.gpuName);
    const isReusedSession = Boolean(session.reused || body.reuseSession);
    if (protectedLabel && ctrl.stopSessionRequested) {
      ctrl.stopSessionRequested = false;
      ctx.runs.appendLog(runId, 'warn', formatG4ProtectionLog(session.name, protectedLabel, 'cancel'));
    }
    const guardedProvider = protectedLabel
      ? createG4GuardedProvider(provider, g4Ctx, (target, label) => {
          ctx.runs.appendLog(runId, 'warn', formatG4ProtectionLog(target.name, label, 'finish'));
        })
      : provider;
    const monitorSession = isReusedSession && !session.reused ? { ...session, reused: true } : session;
    const monitorRun: RunRecord = (isG4Session || isReusedSession) ? { ...latestRun, autoStop: false } : latestRun;
    await monitorRemoteAndFinish({
      ctx, run: monitorRun, ctrl, provider: guardedProvider, engine, session: monitorSession, remoteRunDir, remoteOutputDir,
      useDrive: effectiveUseDrive, driveOutputDir, localOutputDir, profile, requireVerifiedRecovery: true,
    });
  } catch (err) {
    grabLock.dispose();
    if (ctrl.pluginDisposing || ctrl.gracefulStopFailed) return;
    const baseMsg = redactDiagnosticText(err instanceof Error ? err.message : String(err), diagnosticSecrets(ctx)) || '任务执行异常';
    ctx.runs.appendLog(runId, 'error', `[!] 任务中止：${baseMsg}`);
    if (session && (secretsUploaded || smokeSecretsPath) && !trainingLaunched && !foreignOrUnverifiedSession) {
      const rmTargets = [secretsUploaded ? shQuote(remoteSecretsPath) : '', smokeSecretsPath ? shQuote(smokeSecretsPath) : ''].filter(Boolean).join(' ');
      if (rmTargets) await provider.exec(session, `rm -f ${rmTargets}`, { timeoutMs: 15_000, ignoreCancel: true }).catch(() => {});
    }
    const isReusedFail = Boolean(session?.reused || body.reuseSession);
    const effectiveSession = session && isReusedFail && !session.reused ? { ...session, reused: true } : session;
    const isG4Fail = protectedG4 || Boolean(detectProtectedG4Hardware({ session, requestedHardware: body.hardware })) || isProtectedGpu(session?.hardware, session?.gpuName);
    const releaseDecision = evaluateCatchSessionRelease({
      session: effectiveSession,
      requestedHardware: protectedG4 ? 'G4' : body.hardware,
      foreignOrUnverifiedSession,
      cancelledByUser: ctrl.cancelled,
      stopSessionOnCancel: ctrl.stopSessionRequested,
      autoStop: run.autoStop,
      trainingLaunched,
    });
    let releasedOk = false;
    let finalMsg = baseMsg;
    if (session && releaseDecision.blockedByG4Guard && releaseDecision.protectedHardwareLabel) {
      ctx.runs.appendLog(runId, 'warn', formatG4ProtectionLog(session.name, releaseDecision.protectedHardwareLabel, ctrl.cancelled ? 'cancel' : 'failure'));
      finalMsg = formatG4RetainedRunMessage(baseMsg, session.name);
    } else if (session && releaseDecision.shouldRelease && !isG4Fail && !isReusedFail) {
      ctx.runs.appendLog(runId, 'warn', `[*] 正在回收云卡 ${session.name} 避免空转计费...`);
      try { await provider.release(session); releasedOk = true; }
      catch (relErr) {
        ctx.runs.appendLog(runId, 'warn', `[!] 回收云卡失败，请前往云端算力页手动确认：${redactSecretText(relErr instanceof Error ? relErr.message : String(relErr), secrets)}`);
      }
    } else if (session && releaseDecision.shouldRelease && isReusedFail) {
      ctx.runs.appendLog(runId, 'warn', `[!] 检测到复用会话（${session.name}），已拦截停卡释放并保留云卡`);
    }
    if (session && !releasedOk && !releaseDecision.blockedByG4Guard && !ctrl.cancelled) {
      finalMsg += '（会话已保留，可能继续计费）';
    }
    const blk = err instanceof PipelineBlockError ? err.payload : null;
    const latest = ctx.runs.getRun(runId) ?? run;
    const trainingDiagnostic = ctrl.cancelled ? null : await diagnoseTerminalTrainingError({
      ctx, run: latest, engine, session, profile, message: baseMsg,
      oomDetected: blk?.smokeSummary?.oomDetected === true || (latest.metrics as TrainerPreflightRunMetrics).oomDetected === true,
    });
    if (ctrl.pluginDisposing) return;
    const failMetrics: TrainerPreflightRunMetrics = {
      trainingDiagnostic, message: finalMsg, autoStopped: releasedOk, authUrl: undefined, authAccountEmail: undefined,
      ...(blk ? { preflightOk: false } : {}), ...(blk?.preflightReport ? { preflightReport: blk.preflightReport } : {}),
      ...(blk?.preflightAction ? { preflightAction: blk.preflightAction } : {}), ...(blk?.smokeSummary ? { smokeSummary: blk.smokeSummary } : {}),
    };
    ctx.runs.updateRun(runId, { status: ctrl.cancelled ? 'stopped' : 'failed', metrics: failMetrics });
  } finally {
    grabLock.dispose();
    cleanupControl(runId);
  }
}
