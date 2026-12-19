import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defineServerPlugin,
  TrainingRecipeSchema,
  type ComputeSession,
  type GpuTier,
  type PluginContext,
  type RemoteTrainContext,
  type TrainJobSpec,
} from '@nova/plugin-sdk';
import { monitorRemoteAndFinish, type ActiveRunControl } from './monitor.js';
import { resolveSafeLocalOutputDir, sanitizeJobName, shQuote } from './policy.js';

interface StartTrainPayload {
  jobName: string;
  engineId: string;
  recipeId: string;
  datasetId: string;
  providerId?: string;
  hardware: GpuTier;
  minVramMib?: number;
  reuseSession?: string;
  autoRetry?: boolean;
  retryIntervalSec?: number;
  maxAttempts?: number;
  useDrive?: boolean;
  driveSubdir?: string;
  autoStopOnFinish?: boolean;
  triggerWord?: string;
  steps?: number;
  learningRate?: number;
  loraRank?: number;
  batchSize?: number;
  gradAccum?: number;
  saveEvery?: number;
  resolution?: number;
  disableSampling?: boolean;
  cacheTextEmbeddings?: boolean;
  resumeCheckpointPath?: string;
  extraConfig?: Record<string, unknown>;
}

export default defineServerPlugin({
  activate(ctx: PluginContext) {
    const controls = new Map<string, ActiveRunControl>();

    const cleanupControl = (runId: string) => {
      const ctrl = controls.get(runId);
      if (ctrl?.extendTimer) clearInterval(ctrl.extendTimer);
      if (ctrl?.driveBackupTimer) clearInterval(ctrl.driveBackupTimer);
      controls.delete(runId);
    };

    ctx.subscriptions.push({
      dispose: () => {
        for (const ctrl of controls.values()) {
          if (ctrl.extendTimer) clearInterval(ctrl.extendTimer);
          if (ctrl.driveBackupTimer) clearInterval(ctrl.driveBackupTimer);
          ctrl.abort.abort();
        }
        controls.clear();
      },
    });

    const getLocalOutputRoot = (): string => {
      const configured = ctx.settings.getCore<string>('outputDir', '').trim();
      const dir = configured ? path.resolve(configured) : path.join(ctx.appDataRoot, 'output');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };

    // Register automatic restart reattach handler (ONLY for already-launched running tasks!)
    ctx.runs.registerReattachHandler(ctx.pluginId, async (run) => {
      if (run.status !== 'running') {
        throw new Error(`任务在启动前阶段（${run.status}）中断，无法自动续接监控`);
      }
      const provider = ctx.registry.getComputeProvider(run.providerId);
      const engine = run.engineId ? ctx.registry.getTrainingEngine(run.engineId) : null;
      if (!provider || !engine || !run.session || !run.remoteRunDir) {
        throw new Error('缺少算力插件或训练器引擎，无法重附着');
      }
      const ov = await provider.getOverview({ bypassCache: true });
      const live = ov.sessions.find((s) => s.name === run.session?.name);
      if (!live) throw new Error(`云端会话 ${run.session.name} 已不存在`);

      // Verify remote train.pid or train.exit actually exists so we never spin in an infinite loop
      const probe = await provider.exec(
        live,
        `test -f ${shQuote(`${run.remoteRunDir}/train.pid`)} || test -f ${shQuote(`${run.remoteRunDir}/train.exit`)}`,
        { timeoutMs: 25_000 },
      );
      if (!probe.ok) {
        throw new Error('云端未检测到 train.pid 或 train.exit，无法确认训练已启动');
      }

      const ctrl: ActiveRunControl = {
        runId: run.id,
        abort: new AbortController(),
        cancelled: false,
        stopSessionRequested: false,
      };
      controls.set(run.id, ctrl);
      ctx.runs.appendLog(run.id, 'info', `[+] 服务重启后已自动重附着云端会话 ${live.name}，继续监控与 15m 自动续期`);
      const safeName = sanitizeJobName(String(run.config.jobName || ''), run.id);
      const localOutputDir = resolveSafeLocalOutputDir(getLocalOutputRoot(), safeName);
      void monitorRemoteAndFinish({
        ctx,
        run,
        ctrl,
        provider,
        engine,
        session: live,
        remoteRunDir: run.remoteRunDir,
        remoteOutputDir: `${run.remoteRunDir}/output`,
        useDrive: Boolean(run.config.useDrive),
        driveOutputDir: typeof run.config.driveOutputDir === 'string' ? run.config.driveOutputDir : undefined,
        localOutputDir,
      })
        .catch((err) => {
          ctx.runs.updateRun(run.id, {
            status: 'failed',
            metrics: {
              message: err instanceof Error ? err.message : String(err),
              authUrl: undefined,
              authAccountEmail: undefined,
            },
          });
        })
        .finally(() => cleanupControl(run.id));
    });

    // --- Routes ---
    ctx.registerRoute({
      method: 'GET',
      path: '/catalog',
      handler: async () => {
        const engines = await Promise.all(
          ctx.registry.listTrainingEngines().map(async (e) => ({
            id: e.id,
            displayName: e.displayName,
            description: e.description,
            versionInfo: await e.getVersionInfo(),
            recipes: await e.listRecipes(),
          })),
        );
        const dsProv = ctx.registry.getDatasetProvider();
        const datasets = dsProv ? await dsProv.listDatasets() : [];
        const providers = ctx.registry.listComputeProviders().map((p) => ({ id: p.id, displayName: p.displayName }));
        return { body: { engines, datasets, providers } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/recipes/import',
      handler: async (req) => {
        const parsed = TrainingRecipeSchema.safeParse(req.body);
        if (!parsed.success) {
          return { status: 400, body: { ok: false, error: parsed.error.issues[0]?.message || '配方 JSON 格式无效' } };
        }
        const engine = ctx.registry.getTrainingEngine(parsed.data.engineId);
        if (!engine) return { status: 404, body: { ok: false, error: `找不到训练器引擎：${parsed.data.engineId}` } };
        try {
          const saved = await engine.importRecipe(parsed.data);
          return { body: { ok: true, recipe: saved } };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/start',
      handler: async (req) => {
        const body = (req.body ?? {}) as StartTrainPayload;
        const provider = ctx.registry.getComputeProvider(body.providerId);
        if (!provider) {
          return { status: 400, body: { ok: false, error: '未启用任何算力插件，请先在插件中心启用 Colab 算力引擎' } };
        }
        const engine = ctx.registry.getTrainingEngine(body.engineId);
        if (!engine) return { status: 400, body: { ok: false, error: `找不到训练器引擎：${body.engineId}` } };
        const dsProv = ctx.registry.getDatasetProvider();
        const dataset = dsProv ? await dsProv.getDataset(body.datasetId) : null;
        if (!dataset) return { status: 400, body: { ok: false, error: `找不到数据集：${body.datasetId}` } };

        const resumePath = body.resumeCheckpointPath?.trim();
        if (resumePath && !fs.existsSync(resumePath)) {
          return { status: 400, body: { ok: false, error: `找不到断点续训检查点文件：${resumePath}` } };
        }

        const runId = `train-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
        const grabLock = ctx.runs.acquireGlobalGrabLock(runId);
        if (!grabLock) {
          return { status: 409, body: { ok: false, error: '当前已有另一项云卡抢占任务正在进行中，请稍候' } };
        }

        const safeJobName = sanitizeJobName(body.jobName, `${dataset.name}_lora`);
        const remoteRunDir = `/content/runs/${runId}`;
        const remoteDatasetDir = `${remoteRunDir}/dataset`;
        const remoteOutputDir = `${remoteRunDir}/output`;
        const remoteSecretsPath = `${remoteRunDir}/secrets.env`;
        const driveSubdir = (body.driveSubdir || 'ai-toolkit').replace(/[^a-zA-Z0-9_-]/g, '_');
        const driveOutputDir = body.useDrive ? `/content/drive/MyDrive/${driveSubdir}/output/${safeJobName}` : undefined;
        const localOutputDir = resolveSafeLocalOutputDir(getLocalOutputRoot(), safeJobName);

        const run = ctx.runs.createRun({
          id: runId,
          pluginId: ctx.pluginId,
          kind: 'train',
          title: safeJobName,
          status: 'grabbing',
          providerId: provider.id,
          engineId: engine.id,
          session: null,
          remoteRunDir,
          config: { ...body, jobName: safeJobName, driveOutputDir },
          metrics: { message: '正在抢占/连接云端 GPU...' },
          autoStop: body.autoStopOnFinish !== false,
        });

        const ctrl: ActiveRunControl = {
          runId,
          abort: new AbortController(),
          cancelled: false,
          stopSessionRequested: false,
        };
        controls.set(runId, ctrl);

        void (async () => {
          let session: ComputeSession | null = null;
          let trainingLaunched = false;
          try {
            // Step A: Acquire GPU
            session = await provider.acquire(
              {
                hardware: body.hardware || 'L4',
                minVramMib: body.minVramMib || 0,
                reuseSession: body.reuseSession?.trim() || undefined,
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

            // Step B: Optional Drive mount
            if (body.useDrive && provider.mountStorage) {
              ctx.runs.updateRun(runId, { status: 'mounting', metrics: { message: '正在挂载 Google Drive...' } });
              const mRes = await provider.mountStorage(
                session,
                { subdir: driveSubdir, maxAttempts: 3 },
                {
                  signal: ctrl.abort.signal,
                  onLog: (line) => ctx.runs.appendLog(runId, 'info', line),
                  onAuthUrl: (url, email) => {
                    ctx.runs.updateRun(runId, {
                      status: 'awaiting_auth',
                      metrics: {
                        message: '请在浏览器完成 Google Drive 授权后点击确认',
                        authUrl: url,
                        authAccountEmail: email,
                      },
                    });
                  },
                  waitForConfirm: () =>
                    new Promise<void>((resolve, reject) => {
                      ctrl.confirmDriveAuth = resolve;
                      ctrl.abort.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
                    }),
                },
              );
              ctx.runs.updateRun(runId, { metrics: { authUrl: undefined, authAccountEmail: undefined } });
              if (!mRes.ok) throw new Error(mRes.error || 'Drive 挂载失败');
            }

            // Step C: Upload dataset, optional resume checkpoint & job files
            ctx.runs.updateRun(runId, {
              status: 'uploading',
              metrics: { message: '正在分片上传数据集与配置...', authUrl: undefined, authAccountEmail: undefined },
            });
            const hfToken = ctx.settings.getCore<string>('hfToken', '').trim();
            const runCtx: RemoteTrainContext = {
              runId,
              remoteRunDir,
              remoteDatasetDir,
              remoteOutputDir,
              remoteSecretsPath,
              hfToken: hfToken || undefined,
              driveOutputDir,
            };
            const spec: TrainJobSpec = {
              runId,
              jobName: safeJobName,
              engineId: engine.id,
              recipeId: body.recipeId,
              datasetId: dataset.id,
              datasetName: dataset.name,
              datasetLocalPath: dataset.localPath,
              datasetRemotePath: remoteDatasetDir,
              triggerWord: body.triggerWord || '',
              steps: body.steps ?? 2000,
              learningRate: body.learningRate ?? 0.0001,
              loraRank: body.loraRank ?? 32,
              batchSize: body.batchSize ?? 1,
              gradAccum: body.gradAccum ?? 4,
              saveEvery: body.saveEvery ?? 250,
              resolution: body.resolution ?? 1024,
              disableSampling: body.disableSampling !== false,
              cacheTextEmbeddings: Boolean(body.cacheTextEmbeddings),
              resumeCheckpointPath: resumePath,
              extraConfig: body.extraConfig ?? {},
            };

            const ckptRemoteDir = engine.resolveCheckpointRemoteDir?.(spec, runCtx) ?? remoteOutputDir;
            await provider.exec(
              session,
              `mkdir -p ${shQuote(remoteRunDir)} ${shQuote(remoteDatasetDir)} ${shQuote(remoteOutputDir)} ${shQuote(ckptRemoteDir)}`,
              { timeoutMs: 30_000, signal: ctrl.abort.signal },
            );
            if (provider.packAndUploadDir) {
              const up = await provider.packAndUploadDir(session, dataset.localPath, remoteDatasetDir, {
                signal: ctrl.abort.signal,
              });
              ctx.runs.appendLog(
                runId,
                'info',
                `[+] 数据集已上传并校验（${up.fileCount} 文件，${(up.archiveBytes / (1024 * 1024)).toFixed(1)} MB）`,
              );
            }

            if (resumePath) {
              const ckptName = path.basename(resumePath);
              const remoteCkptPath = `${ckptRemoteDir}/${ckptName}`;
              ctx.runs.appendLog(runId, 'info', `[*] 正在上传断点续训检查点至 ${remoteCkptPath}`);
              await provider.uploadFile(session, resumePath, remoteCkptPath, { signal: ctrl.abort.signal });
            }

            const files = engine.buildJobFiles(spec, runCtx);
            const launchScript = engine.buildLaunchScript(spec, runCtx);
            files.push({ remotePath: `${remoteRunDir}/_run_train.sh`, content: launchScript, mode: '0755' });
            if (hfToken) {
              files.push({
                remotePath: remoteSecretsPath,
                content: `export HF_TOKEN=${JSON.stringify(hfToken)}\n`,
                mode: '0600',
              });
            }

            for (const f of files) {
              const tmp = path.join(os.tmpdir(), `nova-f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
              fs.writeFileSync(tmp, f.content, 'utf8');
              try {
                await provider.uploadFile(session, tmp, f.remotePath, { signal: ctrl.abort.signal });
                if (f.mode) {
                  await provider.exec(session, `chmod ${f.mode} ${shQuote(f.remotePath)}`, { timeoutMs: 20_000 });
                }
              } finally {
                fs.rmSync(tmp, { force: true });
              }
            }

            // Step D: Headless Engine Install (pass spec so customInstallScript works!)
            ctx.runs.updateRun(runId, {
              status: 'installing',
              metrics: { message: `正在云端部署训练器引擎（${engine.displayName}）...` },
            });
            const installRes = await provider.exec(session, engine.buildInstallScript(runCtx, spec), {
              timeoutMs: 900_000,
              signal: ctrl.abort.signal,
            });
            if (!installRes.ok) throw new Error(installRes.error || installRes.stderr || '云端环境安装失败');
            ctx.runs.appendLog(runId, 'info', '[+] 云端无头训练环境部署完成');

            // Step E: Launch detached setsid training + enter resilient monitor
            ctx.runs.updateRun(runId, { status: 'running', metrics: { message: '训练已脱钩启动，正在采集实时进度...' } });
            const launchRes = await provider.exec(
              session,
              `rm -f ${shQuote(`${remoteRunDir}/train.pid`)} ${shQuote(`${remoteRunDir}/train.exit`)} ${shQuote(`${remoteRunDir}/train.log`)}
: > ${shQuote(`${remoteRunDir}/train.log`)}
setsid bash ${shQuote(`${remoteRunDir}/_run_train.sh`)} >> ${shQuote(`${remoteRunDir}/train.log`)} 2>&1 < /dev/null &
echo $! > ${shQuote(`${remoteRunDir}/train.pid`)}`,
              { timeoutMs: 30_000, signal: ctrl.abort.signal },
            );
            if (!launchRes.ok) throw new Error(launchRes.error || '启动远端训练进程失败');
            trainingLaunched = true;

            await monitorRemoteAndFinish({
              ctx,
              run: ctx.runs.getRun(runId)!,
              ctrl,
              provider,
              engine,
              session,
              remoteRunDir,
              remoteOutputDir,
              useDrive: Boolean(body.useDrive),
              driveOutputDir,
              localOutputDir,
            });
          } catch (err) {
            grabLock.dispose();
            const msg = err instanceof Error ? err.message : String(err);
            ctx.runs.appendLog(runId, 'error', `[!] 任务中止：${msg}`);
            const shouldReleaseOnFail =
              Boolean(session && !session.reused) &&
              (ctrl.stopSessionRequested || (!ctrl.cancelled && !trainingLaunched && run.autoStop));
            if (session && shouldReleaseOnFail) {
              ctx.runs.appendLog(runId, 'warn', `[*] 正在自动回收新抢云卡 ${session.name} 避免空转计费...`);
              await provider.release(session).catch(() => {});
            }
            ctx.runs.updateRun(runId, {
              status: ctrl.cancelled ? 'stopped' : 'failed',
              metrics: {
                message: msg,
                autoStopped: shouldReleaseOnFail,
                authUrl: undefined,
                authAccountEmail: undefined,
              },
            });
          } finally {
            grabLock.dispose();
            cleanupControl(runId);
          }
        })();

        return { body: { ok: true, run } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/confirm-drive',
      handler: (req) => {
        const body = (req.body ?? {}) as { runId?: string };
        const ctrl = body.runId
          ? controls.get(body.runId)
          : Array.from(controls.values()).find((c) => c.confirmDriveAuth);
        if (!ctrl?.confirmDriveAuth) {
          return { status: 400, body: { ok: false, error: '当前无等待 Drive 授权的训练任务' } };
        }
        ctrl.confirmDriveAuth();
        ctrl.confirmDriveAuth = undefined;
        ctx.runs.updateRun(ctrl.runId, {
          status: 'mounting',
          metrics: { message: '已确认授权，正在完成 Google Drive 挂载...', authUrl: undefined, authAccountEmail: undefined },
        });
        return { body: { ok: true } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/cancel',
      handler: async (req) => {
        const body = (req.body ?? {}) as { runId?: string; stopSession?: boolean };
        if (!body.runId) return { status: 400, body: { ok: false, error: '缺少 runId' } };
        const ctrl = controls.get(body.runId);
        if (ctrl) {
          ctrl.cancelled = true;
          ctrl.stopSessionRequested = Boolean(body.stopSession);
          ctrl.abort.abort();
          ctx.runs.updateRun(body.runId, {
            status: 'cancelling',
            metrics: { message: '正在安全中止训练...', authUrl: undefined, authAccountEmail: undefined },
          });
          return { body: { ok: true } };
        }
        return { status: 404, body: { ok: false, error: '未找到活跃中的该训练任务' } };
      },
    });
  },
});
