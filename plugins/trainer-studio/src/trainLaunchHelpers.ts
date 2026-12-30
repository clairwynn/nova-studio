import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VALID_GPU_TIERS, type AutoRelayCheckpoint, type ComputeProvider, type ComputeSession, type DatasetRecord, type GpuTier,
  type PluginContext, type RemoteFilePayload, type RemoteTrainContext, type RunRecord,
  type TrainingEngine, type TrainJobSpec,
} from '@stelaxis/plugin-sdk';
import {
  computeWeightFingerprint, INTERNAL_RESUME_FINGERPRINT_KEY, normalizeArtifactRelPath,
  resolveResumeInputFingerprint, type WeightFingerprint,
} from './artifactPolicy.js';
import type { ActiveRunControl } from './monitor.js';
import { shQuote } from './policy.js';
import { redactSecretText } from './preflightAuth.js';
import type {
  PreflightActionHint, SmokeTestResult, TrainerPreflightCheckItem, TrainerPreflightReport,
} from './preflightTypes.js';
import { resolveGpuVramGb, type StartTrainPayload } from './validator.js';

export interface BlockPayload {
  preflightReport?: TrainerPreflightReport;
  preflightAction?: PreflightActionHint;
  smokeSummary?: SmokeTestResult;
}

export class PipelineBlockError extends Error {
  constructor(message: string, readonly payload: BlockPayload = {}) {
    super(message);
  }
}

export interface MountDriveArgs {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl;
  provider: ComputeProvider; effectiveUseDrive: boolean; driveSubdir: string;
}

export interface UploadResumeArgs {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl;
  provider: ComputeProvider; remoteOutputDir: string; resumePath: string; relayCheckpoint?: AutoRelayCheckpoint;
}

export interface BuildRemoteSpecArgs {
  runId: string; safeJobName: string; engine: TrainingEngine; profileId: string;
  dataset: DatasetRecord; body: StartTrainPayload; resolvedConfig: Record<string, unknown>;
  extraConfig: Record<string, unknown>; remoteRunDir: string; remoteDatasetDir: string;
  remoteOutputDir: string; remoteSecretsPath: string; hfToken: string;
  driveOutputDir?: string; resumePath: string;
}

export const checkCancel = (ctrl: ActiveRunControl): void => {
  if (ctrl.cancelled || ctrl.abort.signal.aborted) throw new Error('任务已取消');
};

export function resolveSessionVramGb(session: ComputeSession, body: StartTrainPayload): number {
  if (typeof session.vramMib === 'number' && Number.isFinite(session.vramMib) && session.vramMib > 0) {
    return Math.round((session.vramMib / 1024) * 10) / 10;
  }
  const hw = (VALID_GPU_TIERS as readonly string[]).includes(session.hardware) ? (session.hardware as GpuTier) : body.hardware;
  return resolveGpuVramGb(hw, { gpuVramGb: body.gpuVramGb, highMem: body.highMem ?? session.highMem });
}

export function buildRemoteTrainSpec(args: BuildRemoteSpecArgs): { runCtx: RemoteTrainContext; spec: TrainJobSpec } {
  const {
    runId, safeJobName, engine, profileId, dataset, body, resolvedConfig: rc, extraConfig,
    remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath, hfToken, driveOutputDir, resumePath,
  } = args;
  const runCtx: RemoteTrainContext = {
    runId, remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath,
    hfToken: hfToken || undefined, driveOutputDir,
  };
  const spec: TrainJobSpec = {
    runId, jobName: safeJobName, engineId: engine.id, recipeId: profileId, datasetId: dataset.id, datasetName: dataset.name,
    datasetLocalPath: dataset.localPath, datasetRemotePath: remoteDatasetDir, triggerWord: body.triggerWord ?? '',
    steps: Number(rc.steps), learningRate: Number(rc.learningRate), loraRank: Number(rc.loraRank),
    batchSize: Number(rc.batchSize), gradAccum: Number(rc.gradAccum), saveEvery: Number(rc.saveEvery),
    resolution: Number(rc.resolution), disableSampling: Boolean(rc.disableSampling), cacheTextEmbeddings: Boolean(rc.cacheTextEmbeddings),
    resumeCheckpointPath: resumePath || undefined, extraConfig,
  };
  return { runCtx, spec };
}

export function buildDetachedLaunchScript(remoteRunDir: string, smokeSecretsPath: string): string {
  const cleanExtra = smokeSecretsPath ? ` ${shQuote(smokeSecretsPath)}` : '';
  return `rm -f ${shQuote(`${remoteRunDir}/train.pid`)} ${shQuote(`${remoteRunDir}/train.exit`)} ${shQuote(`${remoteRunDir}/train.log`)}${cleanExtra}\n: > ${shQuote(`${remoteRunDir}/train.log`)}\nsetsid bash ${shQuote(`${remoteRunDir}/_run_train.sh`)} >> ${shQuote(`${remoteRunDir}/train.log`)} 2>&1 < /dev/null &\necho $! > ${shQuote(`${remoteRunDir}/train.pid`)}`;
}

export function mergeFullReport(
  pre: TrainerPreflightReport | undefined,
  post: TrainerPreflightReport,
  smokeCheck?: TrainerPreflightCheckItem,
  smokeSummary?: SmokeTestResult,
): TrainerPreflightReport {
  const checks: TrainerPreflightCheckItem[] = [
    ...(pre?.checks ?? []).filter((c) => c.id !== 'vram'),
    ...post.checks,
    ...(smokeCheck ? [smokeCheck] : []),
  ];
  const blockingCheck = checks.find((c) => !c.ok || c.severity === 'error') ?? null;
  const autoFixPatch = blockingCheck?.action?.autoFixPatch ?? smokeSummary?.autoFixPatch ?? post.autoFixPatch ?? pre?.autoFixPatch;
  const localFreeBytes = post.diskSummary?.localFreeBytes ?? pre?.diskSummary?.localFreeBytes;
  return {
    ok: blockingCheck === null, phase: 'full',
    estimatedVramGb: post.estimatedVramGb, availableVramGb: post.availableVramGb,
    checks, blockingCheck,
    ...(autoFixPatch ? { autoFixPatch } : {}),
    ...(smokeSummary ? { smokeSummary } : {}),
    diskSummary: {
      ...(localFreeBytes !== undefined ? { localFreeBytes } : {}),
      ...(post.diskSummary?.remoteFreeBytes !== undefined ? { remoteFreeBytes: post.diskSummary.remoteFreeBytes } : {}),
      requiredRemoteBytes: post.diskSummary?.requiredRemoteBytes ?? pre?.diskSummary?.requiredRemoteBytes ?? 0,
    },
    assetBytesTotal: post.assetBytesTotal, checkedAt: Date.now(),
  };
}

export async function uploadRemoteFile(
  provider: ComputeProvider, session: ComputeSession, f: RemoteFilePayload,
  signal: AbortSignal, onUploaded?: () => void,
): Promise<void> {
  const tmp = path.join(os.tmpdir(), `stelaxis-f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.writeFileSync(tmp, f.content, 'utf8');
  try {
    await provider.uploadFile(session, tmp, f.remotePath, { signal });
    onUploaded?.();
    if (f.mode) {
      const chmodRes = await provider.exec(session, `chmod ${f.mode} ${shQuote(f.remotePath)}`, { timeoutMs: 20_000, signal });
      if (!chmodRes.ok) throw new Error(chmodRes.error || `chmod ${f.mode} 失败`);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export async function mountDriveIfNeeded(
  args: MountDriveArgs, session: ComputeSession, secrets: readonly string[],
): Promise<void> {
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

export async function uploadResumeIfNeeded(
  args: UploadResumeArgs, session: ComputeSession, ckptRemoteDir: string,
): Promise<string> {
  const { ctx, run, ctrl, provider, remoteOutputDir, resumePath, relayCheckpoint } = args;
  if (!resumePath) {
    if (relayCheckpoint) throw new Error('缺少已批准的续训输入路径');
    return '';
  }
  const remoteCkptPath = `${ckptRemoteDir}/${path.basename(resumePath)}`;
  const outPrefix = remoteOutputDir.endsWith('/') ? remoteOutputDir : `${remoteOutputDir}/`;
  const remoteRelPath = remoteCkptPath.startsWith(outPrefix)
    ? normalizeArtifactRelPath(remoteCkptPath.slice(outPrefix.length))
    : undefined;
  const current = await computeWeightFingerprint(resumePath, remoteRelPath);
  if (relayCheckpoint && (current?.size !== relayCheckpoint.bytes || current?.sha256 !== relayCheckpoint.sha256)) {
    throw new Error('批准的接力检查点在上传前发生变化，请手动恢复');
  }
  const baseFp = current ?? await resolveResumeInputFingerprint(run, ctrl.resumeInputFingerprint);
  const resumeFp: WeightFingerprint | undefined = baseFp ? { ...baseFp, ...(remoteRelPath ? { remoteRelPath } : {}) } : undefined;
  if (resumeFp) {
    ctrl.resumeInputFingerprint = resumeFp;
    ctx.runs.updateRun(run.id, {
      config: { ...(ctx.runs.getRun(run.id) ?? run).config, [INTERNAL_RESUME_FINGERPRINT_KEY]: resumeFp },
    });
  }
  ctx.runs.appendLog(
    run.id, 'info',
    remoteRelPath
      ? `[*] 正在上传断点续训输入至 ${remoteCkptPath}（已记录内容指纹，未变更原件不计入本次新产物）`
      : `[*] 正在上传断点续训输入至隔离目录 ${remoteCkptPath}`,
  );
  await provider.uploadFile(session, resumePath, remoteCkptPath, { signal: ctrl.abort.signal });
  checkCancel(ctrl);
  if (relayCheckpoint) {
    const command = 'sha256sum -- ' + shQuote(remoteCkptPath);
    const remote = await provider.exec(session, command, { timeoutMs: 120_000, signal: ctrl.abort.signal });
    checkCancel(ctrl);
    if (!remote.ok || remote.stdout.trim().split(/\s+/, 1)[0] !== relayCheckpoint.sha256) {
      throw new Error('云端接力检查点与批准的摘要不一致，训练未启动');
    }
  }
  return remoteCkptPath;
}
