import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VALID_GPU_TIERS,
  type ComputeProvider,
  type ComputeSession,
  type DatasetRecord,
  type Disposable,
  type GpuTier,
  type PluginContext,
  type RemoteTrainContext,
  type RunRecord,
  type TrainingEngine,
  type TrainJobSpec,
} from '@nova/plugin-sdk';
import {
  computeWeightFingerprint,
  INTERNAL_RESUME_FINGERPRINT_KEY,
  normalizeArtifactRelPath,
  resolveResumeInputFingerprint,
  type WeightFingerprint,
} from './artifactPolicy.js';
import { monitorRemoteAndFinish, type ActiveRunControl, type TrainerRunMetrics } from './monitor.js';
import { isProtectedGpu, resolveSafeLocalOutputDir, shQuote } from './policy.js';
import {
  createG4GuardedProvider,
  detectProtectedG4Hardware,
  evaluateCatchSessionRelease,
  formatG4ProtectionLog,
  formatG4RetainedRunMessage,
} from './sessionReleaseGuard.js';
import { resolveGpuVramGb, type StartTrainPayload } from './validator.js';

export interface TrainPipelineArgs {
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; grabLock: Disposable;
  cleanupControl: (runId: string) => void; provider: ComputeProvider; engine: TrainingEngine;
  profileId: string; dataset: DatasetRecord; body: StartTrainPayload;
  resolvedConfig: Record<string, unknown>; extraConfig: Record<string, unknown>;
  safeJobName: string; remoteRunDir: string; remoteDatasetDir: string;
  remoteOutputDir: string; remoteSecretsPath: string;
  effectiveUseDrive: boolean; driveSubdir: string; driveOutputDir?: string;
  localOutputDir: string; resumePath: string; protectedG4: boolean;
  expectedAccountId?: string;
}

const normCase = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const isInsideRootDir = (rootReal: string, targetReal: string): boolean => {
  const rel = path.relative(normCase(rootReal), normCase(targetReal));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

export function sanitizeRunIdSegment(runId: string): string {
  const cleaned = runId.trim().replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').replace(/\.{2,}/g, '_');
  return !cleaned ? 'run' : cleaned.length > 64 ? cleaned.slice(-64) : cleaned;
}

export function buildIsolatedOutputSegment(safeJobName: string, runId: string): string {
  const safeId = sanitizeRunIdSegment(runId);
  const maxPrefix = Math.max(1, 120 - 2 - safeId.length);
  const cleanJob = safeJobName.trim().replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').replace(/\.{2,}/g, '_');
  const prefix = (cleanJob || 'nova_run').slice(0, maxPrefix).replace(/\.+$/, '') || 'nova_run';
  return `${prefix}__${safeId}`;
}

function hasRunIdTag(dirPath: string, runId: string): boolean {
  const cleanId = runId.trim();
  if (!cleanId) return false;
  const base = normCase(path.basename(path.resolve(dirPath)));
  const raw = normCase(cleanId);
  const safe = normCase(sanitizeRunIdSegment(cleanId));
  return base === raw || base === safe || base.endsWith(`__${raw}`) || base.endsWith(`__${safe}`);
}

export function resolveIsolatedLocalOutputDir(outputRoot: string, safeJobName: string, runId: string): string {
  const segment = buildIsolatedOutputSegment(safeJobName, runId);
  if (/[\\/]/.test(segment) || segment === '.' || segment === '..') throw new Error(`非法任务隔离目录名：${segment}`);
  const candidate = resolveSafeLocalOutputDir(outputRoot, segment);
  const resolvedRoot = path.resolve(outputRoot);
  let rootReal = resolvedRoot;
  try {
    if (!fs.statSync(resolvedRoot).isDirectory()) throw new Error(`本地输出根非目录：${resolvedRoot}`);
    rootReal = fs.realpathSync(resolvedRoot);
  } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err; }
  try {
    const lst = fs.lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error(`本地输出目录不安全或非目录：${candidate}`);
    if (!isInsideRootDir(rootReal, fs.realpathSync(candidate))) throw new Error(`本地输出目录越界：${candidate}`);
  } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err; }
  return candidate;
}

export function resolveReattachLocalOutputDir(run: RunRecord, outputRoot: string, safeJobName: string): string {
  const raw = typeof run.config?.localOutputDir === 'string' ? run.config.localOutputDir.trim() : '';
  if (raw && !raw.includes('\0') && path.isAbsolute(raw)) {
    const candidate = path.resolve(raw);
    const resolvedRoot = path.resolve(outputRoot);
    let rootReal = resolvedRoot;
    try { rootReal = fs.realpathSync(resolvedRoot); } catch { /* lexical fallback */ }
    const lexicalInside = isInsideRootDir(resolvedRoot, candidate);
    if (lexicalInside || hasRunIdTag(candidate, run.id)) {
      try {
        const lst = fs.lstatSync(candidate);
        if (!lst.isSymbolicLink() && lst.isDirectory() && (!lexicalInside || isInsideRootDir(rootReal, fs.realpathSync(candidate)))) {
          return candidate;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          try {
            const parent = path.dirname(candidate);
            const pLst = fs.lstatSync(parent);
            if (!pLst.isSymbolicLink() && pLst.isDirectory() && (!lexicalInside || isInsideRootDir(rootReal, path.join(fs.realpathSync(parent), path.basename(candidate))))) {
              return candidate;
            }
          } catch (pErr) { if ((pErr as NodeJS.ErrnoException)?.code === 'ENOENT') return candidate; }
        }
      }
    }
  }
  return resolveIsolatedLocalOutputDir(outputRoot, safeJobName, run.id);
}

function resolveSessionVramGb(session: ComputeSession, body: StartTrainPayload): number {
  if (typeof session.vramMib === 'number' && Number.isFinite(session.vramMib) && session.vramMib > 0) {
    return Math.round((session.vramMib / 1024) * 10) / 10;
  }
  const hw = (VALID_GPU_TIERS as readonly string[]).includes(session.hardware) ? (session.hardware as GpuTier) : body.hardware;
  return resolveGpuVramGb(hw, { gpuVramGb: body.gpuVramGb, highMem: body.highMem ?? session.highMem });
}

export async function executeTrainPipeline(args: TrainPipelineArgs): Promise<void> {
  const {
    ctx, run, ctrl, grabLock, cleanupControl, provider, engine, profileId, dataset,
    body, resolvedConfig: rc, extraConfig, safeJobName, remoteRunDir, remoteDatasetDir,
    remoteOutputDir, remoteSecretsPath, effectiveUseDrive, driveSubdir, driveOutputDir,
    localOutputDir, resumePath, protectedG4, expectedAccountId,
  } = args;
  const runId = run.id;
  let session: ComputeSession | null = null;
  let trainingLaunched = false;
  let secretsUploaded = false;
  let foreignOrUnverifiedSession = false;

  Object.assign(ctrl, {
    provider, engine, profileId, remoteRunDir, remoteDatasetDir,
    remoteOutputDir, remoteSecretsPath, driveOutputDir, localOutputDir,
  });

  try {
    session = await provider.acquire(
      {
        hardware: body.hardware, highMem: body.highMem, minVramMib: body.minVramMib ?? 0,
        reuseSession: body.reuseSession, autoRetry: body.autoRetry !== false,
        retryIntervalSec: body.retryIntervalSec ?? 15, maxAttempts: body.maxAttempts ?? 20, labelPrefix: 'nova-train',
      },
      (ev) => {
        ctx.runs.appendLog(runId, ev.stage === 'warning' ? 'warn' : 'info', `[抢卡] ${ev.message}`);
        ctx.runs.updateRun(runId, { metrics: { message: ev.message } });
      },
      ctrl.abort.signal,
    );
    grabLock.dispose();
    ctrl.session = session;
    const expectedAcc = typeof expectedAccountId === 'string' ? expectedAccountId.trim() : '';
    const liveAcc = typeof session.accountId === 'string' ? session.accountId.trim() : '';
    if (expectedAcc && (!liveAcc || liveAcc !== expectedAcc)) {
      foreignOrUnverifiedSession = true;
      throw new Error(`分配会话账号（${liveAcc || '未知'}）与核准账号（${expectedAcc}）不一致，已拒绝启动并保留原会话`);
    }
    const sessionGpuVramGb = resolveSessionVramGb(session, body);
    const acquireMetrics: TrainerRunMetrics = { preflightOk: true, ...(sessionGpuVramGb > 0 ? { gpuVramGb: sessionGpuVramGb } : {}) };
    ctx.runs.updateRun(runId, { session, metrics: acquireMetrics });

    if (effectiveUseDrive && provider.mountStorage) {
      ctx.runs.updateRun(runId, { status: 'mounting', metrics: { message: '正在挂载 Google Drive...' } });
      const mRes = await provider.mountStorage(session, { subdir: driveSubdir, maxAttempts: 3 }, {
        signal: ctrl.abort.signal,
        onLog: (line) => ctx.runs.appendLog(runId, 'info', line),
        onAuthUrl: (url, email) => ctx.runs.updateRun(runId, {
          status: 'awaiting_auth',
          metrics: { message: '请在浏览器完成 Google Drive 授权后点击确认', authUrl: url, authAccountEmail: email },
        }),
        waitForConfirm: () => new Promise<void>((resolve, reject) => {
          if (ctrl.abort.signal.aborted) { reject(new Error('已取消')); return; }
          const onAbort = () => { ctrl.confirmDriveAuth = undefined; reject(new Error('已取消')); };
          ctrl.confirmDriveAuth = () => { ctrl.abort.signal.removeEventListener('abort', onAbort); resolve(); };
          ctrl.abort.signal.addEventListener('abort', onAbort, { once: true });
        }),
      });
      ctx.runs.updateRun(runId, { metrics: { authUrl: undefined, authAccountEmail: undefined } });
      if (!mRes.ok) throw new Error(mRes.error || 'Drive 挂载失败');
    }

    ctx.runs.updateRun(runId, {
      status: 'uploading',
      metrics: { message: '正在分片上传数据集与配置...', authUrl: undefined, authAccountEmail: undefined },
    });
    const hfToken = ctx.settings.getCore<string>('hfToken', '').trim();
    const runCtx: RemoteTrainContext = {
      runId, remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath,
      hfToken: hfToken || undefined, driveOutputDir,
    };
    const spec: TrainJobSpec = {
      runId, jobName: safeJobName, engineId: engine.id, recipeId: profileId,
      datasetId: dataset.id, datasetName: dataset.name, datasetLocalPath: dataset.localPath,
      datasetRemotePath: remoteDatasetDir, triggerWord: body.triggerWord ?? '',
      steps: Number(rc.steps), learningRate: Number(rc.learningRate), loraRank: Number(rc.loraRank),
      batchSize: Number(rc.batchSize), gradAccum: Number(rc.gradAccum), saveEvery: Number(rc.saveEvery),
      resolution: Number(rc.resolution), disableSampling: Boolean(rc.disableSampling),
      cacheTextEmbeddings: Boolean(rc.cacheTextEmbeddings), resumeCheckpointPath: resumePath || undefined,
      extraConfig,
    };

    const ckptRemoteDir = resumePath ? (engine.resolveCheckpointRemoteDir?.(spec, runCtx) ?? `${remoteRunDir}/resume`) : '';
    const mkdirDirs = [remoteRunDir, remoteDatasetDir, remoteOutputDir, ...(ckptRemoteDir ? [ckptRemoteDir] : [])].map(shQuote).join(' ');
    const mkdirRes = await provider.exec(session, `mkdir -p ${mkdirDirs}`, { timeoutMs: 30_000, signal: ctrl.abort.signal });
    if (!mkdirRes.ok) throw new Error(mkdirRes.error || mkdirRes.stderr || '创建云端任务目录失败');

    const up = await provider.packAndUploadDir!(session, dataset.localPath, remoteDatasetDir, { signal: ctrl.abort.signal });
    ctx.runs.appendLog(runId, 'info', `[+] 数据集已上传并校验（${up.fileCount} 文件，${(up.archiveBytes / (1024 * 1024)).toFixed(1)} MB）`);

    let remoteCkptPath = '';
    if (resumePath) {
      remoteCkptPath = `${ckptRemoteDir}/${path.basename(resumePath)}`;
      const outPrefix = remoteOutputDir.endsWith('/') ? remoteOutputDir : `${remoteOutputDir}/`;
      const remoteRelPath = remoteCkptPath.startsWith(outPrefix)
        ? normalizeArtifactRelPath(remoteCkptPath.slice(outPrefix.length)) : undefined;
      const baseFp = computeWeightFingerprint(resumePath, remoteRelPath) ?? resolveResumeInputFingerprint(run, ctrl.resumeInputFingerprint);
      const resumeFp: WeightFingerprint | undefined = baseFp ? { ...baseFp, ...(remoteRelPath ? { remoteRelPath } : {}) } : undefined;
      if (resumeFp) {
        ctrl.resumeInputFingerprint = resumeFp;
        const curRun = ctx.runs.getRun(runId) ?? run;
        ctx.runs.updateRun(runId, { config: { ...curRun.config, [INTERNAL_RESUME_FINGERPRINT_KEY]: resumeFp } });
      }
      ctx.runs.appendLog(runId, 'info', remoteRelPath
        ? `[*] 正在上传断点续训输入至 ${remoteCkptPath}（已记录内容指纹，未变更原件不计入本次新产物）`
        : `[*] 正在上传断点续训输入至隔离目录 ${remoteCkptPath}`);
      await provider.uploadFile(session, resumePath, remoteCkptPath, { signal: ctrl.abort.signal });
    }

    const remoteSpec: TrainJobSpec = remoteCkptPath ? { ...spec, resumeCheckpointPath: remoteCkptPath } : spec;
    const files = engine.buildJobFiles(remoteSpec, runCtx);
    files.push({ remotePath: `${remoteRunDir}/_run_train.sh`, content: engine.buildLaunchScript(remoteSpec, runCtx), mode: '0755' });
    if (hfToken) files.push({ remotePath: remoteSecretsPath, content: `export HF_TOKEN=${shQuote(hfToken)}\n`, mode: '0600' });

    for (const f of files) {
      const tmp = path.join(os.tmpdir(), `nova-f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
      fs.writeFileSync(tmp, f.content, 'utf8');
      try {
        await provider.uploadFile(session, tmp, f.remotePath, { signal: ctrl.abort.signal });
        if (f.remotePath === remoteSecretsPath) secretsUploaded = true;
        if (f.mode) {
          const chmodRes = await provider.exec(session, `chmod ${f.mode} ${shQuote(f.remotePath)}`, { timeoutMs: 20_000, signal: ctrl.abort.signal });
          if (!chmodRes.ok) throw new Error(chmodRes.error || `chmod ${f.mode} 失败`);
        }
      } finally { fs.rmSync(tmp, { force: true }); }
    }

    ctx.runs.updateRun(runId, { status: 'installing', metrics: { message: `正在云端部署训练器引擎（${engine.displayName}）...` } });
    const installRes = await provider.exec(session, engine.buildInstallScript(runCtx, spec), { timeoutMs: 900_000, signal: ctrl.abort.signal });
    if (!installRes.ok) throw new Error(installRes.error || installRes.stderr || '云端环境安装失败');
    ctx.runs.appendLog(runId, 'info', '[+] 云端无头训练环境部署完成');

    ctx.runs.updateRun(runId, { status: 'running', metrics: { message: '训练已脱钩启动，正在采集实时进度...' } });
    const launchRes = await provider.exec(
      session,
      `rm -f ${shQuote(`${remoteRunDir}/train.pid`)} ${shQuote(`${remoteRunDir}/train.exit`)} ${shQuote(`${remoteRunDir}/train.log`)}\n: > ${shQuote(`${remoteRunDir}/train.log`)}\nsetsid bash ${shQuote(`${remoteRunDir}/_run_train.sh`)} >> ${shQuote(`${remoteRunDir}/train.log`)} 2>&1 < /dev/null &\necho $! > ${shQuote(`${remoteRunDir}/train.pid`)}`,
      { timeoutMs: 30_000, signal: ctrl.abort.signal },
    );
    if (!launchRes.ok) throw new Error(launchRes.error || '启动远端训练进程失败');
    trainingLaunched = true;

    const latestRun = ctx.runs.getRun(runId) ?? run;
    const protectedLabel = detectProtectedG4Hardware({ session, requestedHardware: body.hardware });
    const isG4Session = protectedG4 || Boolean(protectedLabel) || isProtectedGpu(session.hardware, session.gpuName);
    if (protectedLabel && ctrl.stopSessionRequested) {
      ctrl.stopSessionRequested = false;
      ctx.runs.appendLog(runId, 'warn', formatG4ProtectionLog(session.name, protectedLabel, 'cancel'));
    }
    const guardedProvider = protectedLabel
      ? createG4GuardedProvider(provider, { session, requestedHardware: body.hardware }, (target, label) => {
          ctx.runs.appendLog(runId, 'warn', formatG4ProtectionLog(target.name, label, 'finish'));
        })
      : provider;
    const monitorRun: RunRecord = isG4Session ? { ...latestRun, autoStop: false } : latestRun;
    await monitorRemoteAndFinish({
      ctx, run: monitorRun, ctrl, provider: guardedProvider, engine, session, remoteRunDir, remoteOutputDir,
      useDrive: effectiveUseDrive, driveOutputDir, localOutputDir, requireVerifiedRecovery: true,
    });
  } catch (err) {
    grabLock.dispose();
    if (ctrl.pluginDisposing || ctrl.gracefulStopFailed) return;
    const baseMsg = err instanceof Error ? err.message : String(err);
    ctx.runs.appendLog(runId, 'error', `[!] 任务中止：${baseMsg}`);
    if (session && secretsUploaded && !trainingLaunched && !foreignOrUnverifiedSession) {
      await provider.exec(session, `rm -f ${shQuote(remoteSecretsPath)}`, { timeoutMs: 15_000, ignoreCancel: true }).catch(() => {});
    }
    const releaseDecision = evaluateCatchSessionRelease({
      session,
      requestedHardware: body.hardware,
      foreignOrUnverifiedSession,
      cancelledByUser: ctrl.cancelled,
      stopSessionOnCancel: ctrl.stopSessionRequested,
      autoStop: run.autoStop,
      trainingLaunched,
    });
    let releasedOk = false;
    let finalMsg = baseMsg;
    if (session && releaseDecision.blockedByG4Guard && releaseDecision.protectedHardwareLabel) {
      ctx.runs.appendLog(
        runId,
        'warn',
        formatG4ProtectionLog(session.name, releaseDecision.protectedHardwareLabel, ctrl.cancelled ? 'cancel' : 'failure'),
      );
      finalMsg = formatG4RetainedRunMessage(baseMsg, session.name);
    } else if (session && releaseDecision.shouldRelease) {
      ctx.runs.appendLog(runId, 'warn', `[*] 正在回收云卡 ${session.name} 避免空转计费...`);
      try { await provider.release(session); releasedOk = true; }
      catch (relErr) {
        ctx.runs.appendLog(runId, 'warn', `[!] 回收云卡失败，请前往云端算力页手动确认：${relErr instanceof Error ? relErr.message : String(relErr)}`);
      }
    }
    ctx.runs.updateRun(runId, {
      status: ctrl.cancelled ? 'stopped' : 'failed',
      metrics: { message: finalMsg, autoStopped: releasedOk, authUrl: undefined, authAccountEmail: undefined },
    });
  } finally {
    grabLock.dispose();
    cleanupControl(runId);
  }
}
