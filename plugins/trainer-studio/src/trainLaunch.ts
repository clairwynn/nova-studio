import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ComputeProvider,
  ComputeSession,
  DatasetRecord,
  Disposable,
  PluginContext,
  RemoteTrainContext,
  RunRecord,
  TrainingEngine,
  TrainJobSpec,
} from '@nova/plugin-sdk';
import { monitorRemoteAndFinish, type ActiveRunControl } from './monitor.js';
import { isProtectedGpu, shouldReleaseOnPrelaunchFailure, shQuote } from './policy.js';
import type { StartTrainPayload } from './validator.js';

export interface TrainPipelineArgs {
  ctx: PluginContext;
  run: RunRecord;
  ctrl: ActiveRunControl;
  grabLock: Disposable;
  cleanupControl: (runId: string) => void;
  provider: ComputeProvider;
  engine: TrainingEngine;
  profileId: string;
  dataset: DatasetRecord;
  body: StartTrainPayload;
  resolvedConfig: Record<string, unknown>;
  extraConfig: Record<string, unknown>;
  safeJobName: string;
  remoteRunDir: string;
  remoteDatasetDir: string;
  remoteOutputDir: string;
  remoteSecretsPath: string;
  effectiveUseDrive: boolean;
  driveSubdir: string;
  driveOutputDir?: string;
  localOutputDir: string;
  resumePath: string;
  protectedG4: boolean;
}

export async function executeTrainPipeline(args: TrainPipelineArgs): Promise<void> {
  const {
    ctx, run, ctrl, grabLock, cleanupControl, provider, engine, profileId, dataset,
    body, resolvedConfig: rc, extraConfig, safeJobName, remoteRunDir, remoteDatasetDir,
    remoteOutputDir, remoteSecretsPath, effectiveUseDrive, driveSubdir, driveOutputDir,
    localOutputDir, resumePath, protectedG4,
  } = args;
  const runId = run.id;
  let session: ComputeSession | null = null;
  let trainingLaunched = false;
  let secretsUploaded = false;

  try {
    session = await provider.acquire(
      {
        hardware: body.hardware,
        highMem: body.highMem,
        minVramMib: body.minVramMib ?? 0,
        reuseSession: body.reuseSession,
        autoRetry: body.autoRetry !== false,
        retryIntervalSec: body.retryIntervalSec ?? 15,
        maxAttempts: body.maxAttempts ?? 20,
        labelPrefix: 'nova-train',
      },
      (ev) => {
        ctx.runs.appendLog(runId, ev.stage === 'warning' ? 'warn' : 'info', `[抢卡] ${ev.message}`);
        ctx.runs.updateRun(runId, { metrics: { message: ev.message } });
      },
      ctrl.abort.signal,
    );
    grabLock.dispose();
    ctx.runs.updateRun(runId, { session });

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

    const ckptRemoteDir = engine.resolveCheckpointRemoteDir?.(spec, runCtx) ?? remoteOutputDir;
    const mkdirRes = await provider.exec(
      session,
      `mkdir -p ${shQuote(remoteRunDir)} ${shQuote(remoteDatasetDir)} ${shQuote(remoteOutputDir)} ${shQuote(ckptRemoteDir)}`,
      { timeoutMs: 30_000, signal: ctrl.abort.signal },
    );
    if (!mkdirRes.ok) throw new Error(mkdirRes.error || mkdirRes.stderr || '创建云端任务目录失败');

    const up = await provider.packAndUploadDir!(session, dataset.localPath, remoteDatasetDir, { signal: ctrl.abort.signal });
    ctx.runs.appendLog(runId, 'info', `[+] 数据集已上传并校验（${up.fileCount} 文件，${(up.archiveBytes / (1024 * 1024)).toFixed(1)} MB）`);

    if (resumePath) {
      const remoteCkptPath = `${ckptRemoteDir}/${path.basename(resumePath)}`;
      ctx.runs.appendLog(runId, 'info', `[*] 正在上传断点续训检查点至 ${remoteCkptPath}`);
      await provider.uploadFile(session, resumePath, remoteCkptPath, { signal: ctrl.abort.signal });
    }

    const files = engine.buildJobFiles(spec, runCtx);
    files.push({ remotePath: `${remoteRunDir}/_run_train.sh`, content: engine.buildLaunchScript(spec, runCtx), mode: '0755' });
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
      } finally {
        fs.rmSync(tmp, { force: true });
      }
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
    const isG4Session = protectedG4 || isProtectedGpu(session.hardware, session.gpuName);
    const monitorRun: RunRecord = isG4Session ? { ...latestRun, autoStop: false } : latestRun;
    await monitorRemoteAndFinish({
      ctx, run: monitorRun, ctrl, provider, engine, session, remoteRunDir, remoteOutputDir,
      useDrive: effectiveUseDrive, driveOutputDir, localOutputDir,
    });
  } catch (err) {
    grabLock.dispose();
    if (ctrl.pluginDisposing) return;
    const msg = err instanceof Error ? err.message : String(err);
    ctx.runs.appendLog(runId, 'error', `[!] 任务中止：${msg}`);
    if (session && secretsUploaded && !trainingLaunched) {
      await provider.exec(session, `rm -f ${shQuote(remoteSecretsPath)}`, { timeoutMs: 15_000, ignoreCancel: true }).catch(() => {});
    }
    const isG4Fail = protectedG4 || isProtectedGpu(session?.hardware, session?.gpuName);
    const shouldReleaseOnFail = session
      ? shouldReleaseOnPrelaunchFailure({
          autoStop: run.autoStop, reused: Boolean(session.reused), trainingLaunched,
          cancelledByUser: ctrl.cancelled, stopSessionOnCancel: ctrl.stopSessionRequested,
          hardware: isG4Fail ? 'G4' : (session.hardware ?? body.hardware),
          gpuName: session.gpuName,
        })
      : false;
    if (session && shouldReleaseOnFail) {
      ctx.runs.appendLog(runId, 'warn', `[*] 正在回收云卡 ${session.name} 避免空转计费...`);
      await provider.release(session).catch(() => {});
    }
    ctx.runs.updateRun(runId, {
      status: ctrl.cancelled ? 'stopped' : 'failed',
      metrics: { message: msg, autoStopped: shouldReleaseOnFail, authUrl: undefined, authAccountEmail: undefined },
    });
  } finally {
    grabLock.dispose();
    cleanupControl(runId);
  }
}
