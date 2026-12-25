import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VALID_GPU_TIERS, type ComputeProvider, type ComputeSession, type DatasetRecord, type Disposable,
  type GpuTier, type ModelProfile, type PluginContext, type RemoteFilePayload,
  type RemoteTrainContext, type RunRecord, type TrainingEngine, type TrainJobSpec,
} from '@nova/plugin-sdk';
import { computeWeightFingerprint, INTERNAL_RESUME_FINGERPRINT_KEY, normalizeArtifactRelPath, resolveResumeInputFingerprint, type WeightFingerprint } from './artifactPolicy.js';
import { ensureTrainingAssets } from './assetPrep.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from './monitor.js';
import { isProtectedGpu, shouldReleaseOnPrelaunchFailure, shQuote } from './policy.js';
import { markProfileSmokeSeen, runPostAcquirePreflight } from './preflight.js';
import { redactSecretText } from './preflightAuth.js';
import type { PreflightActionHint, SmokeTestResult, TrainerPreflightCheckItem, TrainerPreflightReport, TrainerPreflightRunMetrics } from './preflightTypes.js';
import { executeCloudSmokeTest, smokeResultToCheckItem } from './smokeTest.js';
import { resolveGpuVramGb, type StartTrainPayload } from './validator.js';

export interface TrainPipelineArgs {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; grabLock: Disposable;
  cleanupControl: (runId: string) => void; provider: ComputeProvider; engine: TrainingEngine;
  profile: ModelProfile; profileId: string; dataset: DatasetRecord; body: StartTrainPayload;
  resolvedConfig: Record<string, unknown>; extraConfig: Record<string, unknown>;
  safeJobName: string; remoteRunDir: string; remoteDatasetDir: string;
  remoteOutputDir: string; remoteSecretsPath: string;
  effectiveUseDrive: boolean; driveSubdir: string; driveOutputDir?: string;
  localOutputDir: string; resumePath: string; protectedG4: boolean;
  preReport?: TrainerPreflightReport; enableSmokeTest?: boolean;
}

interface BlockPayload { preflightReport?: TrainerPreflightReport; preflightAction?: PreflightActionHint; smokeSummary?: SmokeTestResult; }
class PipelineBlockError extends Error {
  constructor(message: string, readonly payload: BlockPayload = {}) { super(message); }
}

const checkCancel = (ctrl: ActiveRunControl): void => { if (ctrl.cancelled || ctrl.abort.signal.aborted) throw new Error('任务已取消'); };

function resolveSessionVramGb(session: ComputeSession, body: StartTrainPayload): number {
  if (typeof session.vramMib === 'number' && Number.isFinite(session.vramMib) && session.vramMib > 0) return Math.round((session.vramMib / 1024) * 10) / 10;
  const hw = (VALID_GPU_TIERS as readonly string[]).includes(session.hardware) ? (session.hardware as GpuTier) : body.hardware;
  return resolveGpuVramGb(hw, { gpuVramGb: body.gpuVramGb, highMem: body.highMem ?? session.highMem });
}

function mergeFullReport(
  pre: TrainerPreflightReport | undefined, post: TrainerPreflightReport,
  smokeCheck?: TrainerPreflightCheckItem, smokeSummary?: SmokeTestResult,
): TrainerPreflightReport {
  const checks: TrainerPreflightCheckItem[] = [...(pre?.checks ?? []).filter((c) => c.id !== 'vram'), ...post.checks, ...(smokeCheck ? [smokeCheck] : [])];
  const blockingCheck = checks.find((c) => !c.ok || c.severity === 'error') ?? null;
  const autoFixPatch = blockingCheck?.action?.autoFixPatch ?? smokeSummary?.autoFixPatch ?? post.autoFixPatch ?? pre?.autoFixPatch;
  const localFreeBytes = post.diskSummary?.localFreeBytes ?? pre?.diskSummary?.localFreeBytes;
  return {
    ok: blockingCheck === null, phase: 'full', estimatedVramGb: post.estimatedVramGb, availableVramGb: post.availableVramGb,
    checks, blockingCheck, ...(autoFixPatch ? { autoFixPatch } : {}), ...(smokeSummary ? { smokeSummary } : {}),
    diskSummary: {
      ...(localFreeBytes !== undefined ? { localFreeBytes } : {}),
      ...(post.diskSummary?.remoteFreeBytes !== undefined ? { remoteFreeBytes: post.diskSummary.remoteFreeBytes } : {}),
      requiredRemoteBytes: post.diskSummary?.requiredRemoteBytes ?? pre?.diskSummary?.requiredRemoteBytes ?? 0,
    },
    assetBytesTotal: post.assetBytesTotal, checkedAt: Date.now(),
  };
}

async function uploadRemoteFile(provider: ComputeProvider, session: ComputeSession, f: RemoteFilePayload, signal: AbortSignal): Promise<void> {
  const tmp = path.join(os.tmpdir(), `nova-f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.writeFileSync(tmp, f.content, 'utf8');
  try {
    await provider.uploadFile(session, tmp, f.remotePath, { signal });
    if (f.mode) {
      const chmodRes = await provider.exec(session, `chmod ${f.mode} ${shQuote(f.remotePath)}`, { timeoutMs: 20_000, signal });
      if (!chmodRes.ok) throw new Error(chmodRes.error || `chmod ${f.mode} 失败`);
    }
  } finally { fs.rmSync(tmp, { force: true }); }
}

async function mountDriveIfNeeded(args: TrainPipelineArgs, session: ComputeSession, secrets: readonly string[]): Promise<void> {
  const { ctx, run, ctrl, provider, effectiveUseDrive, driveSubdir } = args;
  if (!effectiveUseDrive || !provider.mountStorage) return;
  checkCancel(ctrl);
  ctx.runs.updateRun(run.id, { status: 'mounting', metrics: { message: '正在挂载 Google Drive...' } });
  const mRes = await provider.mountStorage(session, { subdir: driveSubdir, maxAttempts: 3 }, {
    signal: ctrl.abort.signal,
    onLog: (line) => ctx.runs.appendLog(run.id, 'info', redactSecretText(line, secrets)),
    onAuthUrl: (url, email) => ctx.runs.updateRun(run.id, {
      status: 'awaiting_auth',
      metrics: { message: '请在浏览器完成 Google Drive 授权后点击确认', authUrl: url, authAccountEmail: email },
    }),
    waitForConfirm: () => new Promise<void>((resolve, reject) => {
      if (ctrl.abort.signal.aborted) { reject(new Error('任务已取消')); return; }
      const onAbort = () => { ctrl.confirmDriveAuth = undefined; reject(new Error('任务已取消')); };
      ctrl.confirmDriveAuth = () => { ctrl.abort.signal.removeEventListener('abort', onAbort); resolve(); };
      ctrl.abort.signal.addEventListener('abort', onAbort, { once: true });
    }),
  });
  ctx.runs.updateRun(run.id, { metrics: { authUrl: undefined, authAccountEmail: undefined } });
  checkCancel(ctrl);
  if (!mRes.ok) throw new Error(mRes.error || 'Drive 挂载失败');
}

async function uploadResumeIfNeeded(args: TrainPipelineArgs, session: ComputeSession, ckptRemoteDir: string): Promise<string> {
  const { ctx, run, ctrl, provider, remoteOutputDir, resumePath } = args;
  if (!resumePath) return '';
  const remoteCkptPath = `${ckptRemoteDir}/${path.basename(resumePath)}`;
  const outPrefix = remoteOutputDir.endsWith('/') ? remoteOutputDir : `${remoteOutputDir}/`;
  const remoteRelPath = remoteCkptPath.startsWith(outPrefix) ? normalizeArtifactRelPath(remoteCkptPath.slice(outPrefix.length)) : undefined;
  const baseFp = computeWeightFingerprint(resumePath, remoteRelPath) ?? resolveResumeInputFingerprint(run, ctrl.resumeInputFingerprint);
  const resumeFp: WeightFingerprint | undefined = baseFp ? { ...baseFp, ...(remoteRelPath ? { remoteRelPath } : {}) } : undefined;
  if (resumeFp) {
    ctrl.resumeInputFingerprint = resumeFp;
    ctx.runs.updateRun(run.id, { config: { ...(ctx.runs.getRun(run.id) ?? run).config, [INTERNAL_RESUME_FINGERPRINT_KEY]: resumeFp } });
  }
  ctx.runs.appendLog(run.id, 'info', remoteRelPath ? `[*] 正在上传断点续训输入至 ${remoteCkptPath}（已记录内容指纹，未变更原件不计入本次新产物）` : `[*] 正在上传断点续训输入至隔离目录 ${remoteCkptPath}`);
  await provider.uploadFile(session, resumePath, remoteCkptPath, { signal: ctrl.abort.signal });
  checkCancel(ctrl);
  return remoteCkptPath;
}

export async function executeTrainPipeline(args: TrainPipelineArgs): Promise<void> {
  const {
    ctx, run, ctrl, grabLock, cleanupControl, provider, engine, profile, profileId, dataset,
    body, resolvedConfig: rc, extraConfig, safeJobName, remoteRunDir, remoteDatasetDir,
    remoteOutputDir, remoteSecretsPath, effectiveUseDrive, driveOutputDir,
    localOutputDir, resumePath, protectedG4, preReport, enableSmokeTest,
  } = args;
  const runId = run.id;
  const hfToken = ctx.settings.getCore<string>('hfToken', '').trim();
  const civitaiToken = ctx.settings.getCore<string>('civitaiToken', '').trim();
  const secrets = [hfToken, civitaiToken];
  let session: ComputeSession | null = null;
  let trainingLaunched = false, secretsUploaded = false, smokeSecretsPath = '';
  Object.assign(ctrl, { provider, engine, profileId, remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath, driveOutputDir, localOutputDir });

  try {
    checkCancel(ctrl);
    ctx.runs.updateRun(runId, { status: 'grabbing', metrics: { message: '正在抢占/连接云端 GPU...' } });
    session = await provider.acquire(
      { hardware: body.hardware, highMem: body.highMem, minVramMib: body.minVramMib ?? 0, reuseSession: body.reuseSession, autoRetry: body.autoRetry !== false, retryIntervalSec: body.retryIntervalSec ?? 15, maxAttempts: body.maxAttempts ?? 20, labelPrefix: 'nova-train' },
      (ev) => {
        const cleanMsg = redactSecretText(ev.message, secrets);
        ctx.runs.appendLog(runId, ev.stage === 'warning' ? 'warn' : 'info', `[抢卡] ${cleanMsg}`);
        ctx.runs.updateRun(runId, { metrics: { message: cleanMsg } });
      },
      ctrl.abort.signal,
    );
    grabLock.dispose();
    ctrl.session = session;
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
    for (const c of postReport.checks) if (c.severity === 'warning') ctx.runs.appendLog(runId, 'warn', `[云端预检警告] ${c.label}：${c.detail}`);
    if (!postReport.ok) {
      const block = postReport.blockingCheck ?? postReport.checks.find((c) => !c.ok || c.severity === 'error') ?? null;
      throw new PipelineBlockError(block?.detail || '云端实卡显存或磁盘空间不足，已终止启动', { preflightReport: fullReport, preflightAction: block?.action });
    }
    const postMetrics: TrainerPreflightRunMetrics = { preflightOk: true, preflightReport: fullReport, ...(effectiveVramGb > 0 ? { gpuVramGb: effectiveVramGb } : {}) };
    ctx.runs.updateRun(runId, { metrics: postMetrics });

    checkCancel(ctrl);
    const assetRes = await ensureTrainingAssets({
      ctx, runId, session, profile, preferMirror: body.preferMirror, useRemoteCache: body.useCloudCache !== false,
      hfToken: hfToken || undefined, civitaiToken: civitaiToken || undefined, signal: ctrl.abort.signal,
    });
    checkCancel(ctrl);
    if (!assetRes.ok) throw new Error(assetRes.error || '云端底模下载失败');
    const effectiveExtraConfig = Object.keys(assetRes.resolvedPaths).length > 0 ? { ...extraConfig, resolvedAssetPaths: assetRes.resolvedPaths } : extraConfig;

    checkCancel(ctrl);
    ctx.runs.updateRun(runId, { status: 'uploading', metrics: { message: '正在分片上传数据集与配置...', authUrl: undefined, authAccountEmail: undefined } });
    const runCtx: RemoteTrainContext = { runId, remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath, hfToken: hfToken || undefined, driveOutputDir };
    const spec: TrainJobSpec = {
      runId, jobName: safeJobName, engineId: engine.id, recipeId: profileId, datasetId: dataset.id, datasetName: dataset.name,
      datasetLocalPath: dataset.localPath, datasetRemotePath: remoteDatasetDir, triggerWord: body.triggerWord ?? '',
      steps: Number(rc.steps), learningRate: Number(rc.learningRate), loraRank: Number(rc.loraRank),
      batchSize: Number(rc.batchSize), gradAccum: Number(rc.gradAccum), saveEvery: Number(rc.saveEvery),
      resolution: Number(rc.resolution), disableSampling: Boolean(rc.disableSampling), cacheTextEmbeddings: Boolean(rc.cacheTextEmbeddings),
      resumeCheckpointPath: resumePath || undefined, extraConfig: effectiveExtraConfig,
    };

    const ckptRemoteDir = resumePath ? (engine.resolveCheckpointRemoteDir?.(spec, runCtx) ?? `${remoteRunDir}/resume`) : '';
    const mkdirDirs = [remoteRunDir, remoteDatasetDir, remoteOutputDir, ...(ckptRemoteDir ? [ckptRemoteDir] : [])].map(shQuote).join(' ');
    const mkdirRes = await provider.exec(session, `mkdir -p ${mkdirDirs}`, { timeoutMs: 30_000, signal: ctrl.abort.signal });
    checkCancel(ctrl);
    if (!mkdirRes.ok) throw new Error(mkdirRes.error || mkdirRes.stderr || '创建云端任务目录失败');

    const up = await provider.packAndUploadDir!(session, dataset.localPath, remoteDatasetDir, { signal: ctrl.abort.signal });
    checkCancel(ctrl);
    ctx.runs.appendLog(runId, 'info', `[+] 数据集已上传并校验（${up.fileCount} 文件，${(up.archiveBytes / (1024 * 1024)).toFixed(1)} MB）`);

    const remoteCkptPath = await uploadResumeIfNeeded(args, session, ckptRemoteDir);
    const remoteSpec: TrainJobSpec = remoteCkptPath ? { ...spec, resumeCheckpointPath: remoteCkptPath } : spec;
    const files: RemoteFilePayload[] = [
      ...engine.buildJobFiles(remoteSpec, runCtx),
      { remotePath: `${remoteRunDir}/_run_train.sh`, content: engine.buildLaunchScript(remoteSpec, runCtx), mode: '0755' },
      ...(hfToken ? [{ remotePath: remoteSecretsPath, content: `export HF_TOKEN=${shQuote(hfToken)}\n`, mode: '0600' as const }] : []),
    ];
    for (const f of files) {
      checkCancel(ctrl);
      await uploadRemoteFile(provider, session, f, ctrl.abort.signal);
      if (f.remotePath === remoteSecretsPath) secretsUploaded = true;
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
    if (!smokeRes.ok) throw new PipelineBlockError(smokeRes.detail, { preflightReport: fullReport, preflightAction: smokeRes.action ?? smokeCheck.action, smokeSummary: smokeRes });
    if (smokeRes.executed && smokeRes.ok && smokeRes.executedSteps === 1) markProfileSmokeSeen(ctx.dataDir, profile.id);
    const smokeOkMetrics: TrainerPreflightRunMetrics = { preflightOk: true, preflightReport: fullReport, smokeSummary: smokeRes };
    ctx.runs.updateRun(runId, { metrics: smokeOkMetrics });

    checkCancel(ctrl);
    ctx.runs.updateRun(runId, { status: 'running', metrics: { message: '训练已脱钩启动，正在采集实时进度...' } });
    const cleanExtra = smokeSecretsPath ? ` ${shQuote(smokeSecretsPath)}` : '';
    const launchRes = await provider.exec(
      session,
      `rm -f ${shQuote(`${remoteRunDir}/train.pid`)} ${shQuote(`${remoteRunDir}/train.exit`)} ${shQuote(`${remoteRunDir}/train.log`)}${cleanExtra}\n: > ${shQuote(`${remoteRunDir}/train.log`)}\nsetsid bash ${shQuote(`${remoteRunDir}/_run_train.sh`)} >> ${shQuote(`${remoteRunDir}/train.log`)} 2>&1 < /dev/null &\necho $! > ${shQuote(`${remoteRunDir}/train.pid`)}`,
      { timeoutMs: 30_000, signal: ctrl.abort.signal },
    );
    if (!launchRes.ok) throw new Error(launchRes.error || '启动远端训练进程失败');
    trainingLaunched = true;

    const latestRun = ctx.runs.getRun(runId) ?? run;
    const monitorRun: RunRecord = (protectedG4 || isProtectedGpu(session.hardware, session.gpuName)) ? { ...latestRun, autoStop: false } : latestRun;
    await monitorRemoteAndFinish({
      ctx, run: monitorRun, ctrl, provider, engine, session, remoteRunDir, remoteOutputDir,
      useDrive: effectiveUseDrive, driveOutputDir, localOutputDir, requireVerifiedRecovery: true,
    });
  } catch (err) {
    grabLock.dispose();
    if (ctrl.pluginDisposing || ctrl.gracefulStopFailed) return;
    const msg = redactSecretText(err instanceof Error ? err.message : String(err), secrets) || '任务执行异常';
    ctx.runs.appendLog(runId, 'error', `[!] 任务中止：${msg}`);
    if (session && (secretsUploaded || smokeSecretsPath) && !trainingLaunched) {
      const rmTargets = [secretsUploaded ? shQuote(remoteSecretsPath) : '', smokeSecretsPath ? shQuote(smokeSecretsPath) : ''].filter(Boolean).join(' ');
      if (rmTargets) await provider.exec(session, `rm -f ${rmTargets}`, { timeoutMs: 15_000, ignoreCancel: true }).catch(() => {});
    }
    const isG4Fail = protectedG4 || isProtectedGpu(session?.hardware, session?.gpuName);
    const isReusedFail = Boolean(session?.reused || body.reuseSession);
    const shouldRelease = session && !(isG4Fail || isReusedFail)
      ? shouldReleaseOnPrelaunchFailure({ autoStop: run.autoStop, reused: isReusedFail, trainingLaunched, cancelledByUser: ctrl.cancelled, stopSessionOnCancel: ctrl.stopSessionRequested, hardware: isG4Fail ? 'G4' : (session.hardware ?? body.hardware), gpuName: session.gpuName })
      : false;
    let releasedOk = false;
    if (session && shouldRelease) {
      ctx.runs.appendLog(runId, 'warn', `[*] 正在回收云卡 ${session.name} 避免空转计费...`);
      try { await provider.release(session); releasedOk = true; }
      catch (relErr) { ctx.runs.appendLog(runId, 'warn', `[!] 回收云卡失败，请前往云端算力页手动确认：${redactSecretText(relErr instanceof Error ? relErr.message : String(relErr), secrets)}`); }
    }
    const blk = err instanceof PipelineBlockError ? err.payload : null;
    const failMetrics: TrainerPreflightRunMetrics = {
      message: msg, autoStopped: releasedOk, authUrl: undefined, authAccountEmail: undefined,
      ...(blk ? { preflightOk: false } : {}), ...(blk?.preflightReport ? { preflightReport: blk.preflightReport } : {}),
      ...(blk?.preflightAction ? { preflightAction: blk.preflightAction } : {}), ...(blk?.smokeSummary ? { smokeSummary: blk.smokeSummary } : {}),
    };
    ctx.runs.updateRun(runId, { status: ctrl.cancelled ? 'stopped' : 'failed', metrics: failMetrics });
  } finally { grabLock.dispose(); cleanupControl(runId); }
}
