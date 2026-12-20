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
import { resolveSafeLocalOutputDir, sanitizeJobName, shouldAutoStopAfterFinish, shQuote } from './policy.js';

function assertPositiveFinite(name: string, val: unknown, fallback: number, min = 0, allowZero = false): number {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || (allowZero ? num < min : num <= min)) {
    throw new Error(`参数 ${name} 必须为有效数值`);
  }
  return num;
}

interface StartTrainPayload {
  jobName: string;
  engineId: string;
  recipeId: string;
  datasetId: string;
  datasetProviderId?: string;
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
          ctrl.pluginDisposing = true;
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

    // Register automatic restart/reload reattach handler (ONLY for already-launched running tasks!)
    ctx.runs.registerReattachHandler(ctx.pluginId, async (run) => {
      if (controls.has(run.id)) return;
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
      if (live.accountId && ov.activeAccountId && live.accountId !== ov.activeAccountId) {
        throw new Error(`云端会话 ${live.name} 属于其他账号，当前活跃账号不匹配，无法自动重附着`);
      }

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
        session: { ...live, reused: Boolean(run.session?.reused) },
        remoteRunDir: run.remoteRunDir,
        remoteOutputDir: `${run.remoteRunDir}/output`,
        useDrive: Boolean(run.config.useDrive && provider.mountStorage),
        driveOutputDir: typeof run.config.driveOutputDir === 'string' ? run.config.driveOutputDir : undefined,
        localOutputDir,
      })
        .catch((err) => {
          if (ctrl.pluginDisposing) return;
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
        const engineList = ctx.registry.listTrainingEngines();
        const engineSettled = await Promise.allSettled(
          engineList.map(async (e) => ({
            id: e.id,
            displayName: e.displayName,
            description: e.description,
            versionInfo: await e.getVersionInfo(),
            recipes: await e.listRecipes(),
            supportsUpdateCheck: typeof e.checkUpstreamUpdate === 'function',
          })),
        );
        const engines = engineSettled
          .filter((r): r is PromiseFulfilledResult<{
            id: string;
            displayName: string;
            description: string;
            versionInfo: Awaited<ReturnType<(typeof engineList)[number]['getVersionInfo']>>;
            recipes: Awaited<ReturnType<(typeof engineList)[number]['listRecipes']>>;
            supportsUpdateCheck: boolean;
          }> => r.status === 'fulfilled')
          .map((r) => r.value);

        const dsProviders = ctx.registry.listDatasetProviders();
        const dsSettled = await Promise.allSettled(
          dsProviders.map(async (dp) => {
            const list = await dp.listDatasets();
            return list.map((d) => ({ ...d, providerId: dp.id }));
          }),
        );
        const datasets = dsSettled
          .filter((r): r is PromiseFulfilledResult<(Awaited<ReturnType<(typeof dsProviders)[number]['listDatasets']>>[number] & { providerId: string })[]> => r.status === 'fulfilled')
          .flatMap((r) => r.value);

        const providers = ctx.registry.listComputeProviders().map((p) => ({
          id: p.id,
          displayName: p.displayName,
          supportsStorageMount: Boolean(p.mountStorage),
          supportsDirTransfer: Boolean(p.packAndUploadDir && p.downloadAndExtractDir),
        }));
        const datasetManagePath = dsProviders[0] ? `/p/${dsProviders[0].id}` : null;
        return { body: { engines, datasets, providers, datasetManagePath } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/engines/:engineId/check-update',
      handler: async (req) => {
        const engineId = req.params.engineId || '';
        const engine = ctx.registry.getTrainingEngine(engineId);
        if (!engine) {
          return { status: 404, body: { ok: false, error: `找不到训练器引擎：${engineId}` } };
        }
        if (!engine.checkUpstreamUpdate) {
          return { body: { currentRef: '', latestCommit: null, hasUpdate: false, message: '该训练器引擎无需远端上游版本检查' } };
        }
        return { body: await engine.checkUpstreamUpdate() };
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
          return { status: 400, body: { ok: false, error: '未启用任何算力插件，请先在插件中心启用云端算力插件' } };
        }
        if (!provider.packAndUploadDir || !provider.downloadAndExtractDir) {
          return {
            status: 400,
            body: {
              ok: false,
              error: `所选算力插件「${provider.displayName}」未实现目录分片上传/下载能力，暂不支持云端训练`,
            },
          };
        }
        const engine = ctx.registry.getTrainingEngine(body.engineId);
        if (!engine) return { status: 400, body: { ok: false, error: `找不到训练器引擎：${body.engineId}` } };
        let dataset = null;
        if (body.datasetProviderId) {
          const dp = ctx.registry.getDatasetProvider(body.datasetProviderId);
          dataset = dp ? await dp.getDataset(body.datasetId) : null;
        } else {
          for (const dp of ctx.registry.listDatasetProviders()) {
            const found = await dp.getDataset(body.datasetId).catch(() => null);
            if (found) {
              dataset = found;
              break;
            }
          }
        }
        if (!dataset) return { status: 400, body: { ok: false, error: `找不到数据集：${body.datasetId}` } };

        const resumePath = typeof body.resumeCheckpointPath === 'string' ? body.resumeCheckpointPath.trim() : '';
        if (resumePath) {
          let isFile = false;
          try {
            isFile = fs.existsSync(resumePath) && fs.statSync(resumePath).isFile();
          } catch {
            isFile = false;
          }
          if (!isFile) {
            return { status: 400, body: { ok: false, error: `找不到有效的断点续训检查点文件：${resumePath}` } };
          }
        }

        let validatedNums: {
          steps: number;
          learningRate: number;
          loraRank: number;
          batchSize: number;
          gradAccum: number;
          saveEvery: number;
          resolution: number;
          minVramMib: number;
          retryIntervalSec: number;
          maxAttempts: number;
        };
        try {
          validatedNums = {
            steps: Math.round(assertPositiveFinite('steps', body.steps, 2000, 0)),
            learningRate: assertPositiveFinite('learningRate', body.learningRate, 0.0001, 0),
            loraRank: Math.round(assertPositiveFinite('loraRank', body.loraRank, 32, 0)),
            batchSize: Math.round(assertPositiveFinite('batchSize', body.batchSize, 1, 0)),
            gradAccum: Math.round(assertPositiveFinite('gradAccum', body.gradAccum, 4, 0)),
            saveEvery: Math.round(assertPositiveFinite('saveEvery', body.saveEvery, 250, 0)),
            resolution: Math.round(assertPositiveFinite('resolution', body.resolution, 1024, 0)),
            minVramMib: Math.round(assertPositiveFinite('minVramMib', body.minVramMib, 0, 0, true)),
            retryIntervalSec: Math.round(assertPositiveFinite('retryIntervalSec', body.retryIntervalSec, 15, 0)),
            maxAttempts: Math.round(assertPositiveFinite('maxAttempts', body.maxAttempts, 20, 0)),
          };
        } catch (err) {
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }

        const runId = `train-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
        const grabLock = ctx.runs.acquireGlobalGrabLock(runId);
        if (!grabLock) {
          return { status: 409, body: { ok: false, error: '当前已有另一项云卡抢占任务正在进行中，请稍候' } };
        }

        let safeJobName: string;
        let remoteRunDir: string;
        let remoteDatasetDir: string;
        let remoteOutputDir: string;
        let remoteSecretsPath: string;
        let driveSubdir: string;
        let driveOutputDir: string | undefined;
        let localOutputDir: string;
        let run: ReturnType<typeof ctx.runs.createRun>;
        let ctrl: ActiveRunControl;
        const effectiveUseDrive = Boolean(body.useDrive && provider.mountStorage);
        try {
          safeJobName = sanitizeJobName(body.jobName, `${dataset.name}_lora`);
          remoteRunDir = `/content/runs/${runId}`;
          remoteDatasetDir = `${remoteRunDir}/dataset`;
          remoteOutputDir = `${remoteRunDir}/output`;
          remoteSecretsPath = `${remoteRunDir}/secrets.env`;
          driveSubdir = (body.driveSubdir || 'ai-toolkit').replace(/[^a-zA-Z0-9_-]/g, '_');
          driveOutputDir = effectiveUseDrive ? `/content/drive/MyDrive/${driveSubdir}/output/${safeJobName}` : undefined;
          localOutputDir = resolveSafeLocalOutputDir(getLocalOutputRoot(), safeJobName);

          run = ctx.runs.createRun({
            id: runId,
            pluginId: ctx.pluginId,
            kind: 'train',
            title: safeJobName,
            status: 'grabbing',
            providerId: provider.id,
            engineId: engine.id,
            session: null,
            remoteRunDir,
            config: { ...body, ...validatedNums, useDrive: effectiveUseDrive, jobName: safeJobName, driveOutputDir },
            metrics: { message: '正在抢占/连接云端 GPU...' },
            autoStop: body.autoStopOnFinish !== false,
          });

          ctrl = {
            runId,
            abort: new AbortController(),
            cancelled: false,
            stopSessionRequested: false,
          };
          controls.set(runId, ctrl);
        } catch (err) {
          grabLock.dispose();
          return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
        }

        void (async () => {
          let session: ComputeSession | null = null;
          let trainingLaunched = false;
          let secretsUploaded = false;
          try {
            // Step A: Acquire GPU
            session = await provider.acquire(
              {
                hardware: body.hardware || 'L4',
                minVramMib: validatedNums.minVramMib,
                reuseSession: body.reuseSession?.trim() || undefined,
                autoRetry: body.autoRetry !== false,
                retryIntervalSec: validatedNums.retryIntervalSec,
                maxAttempts: validatedNums.maxAttempts,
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
            if (effectiveUseDrive && provider.mountStorage) {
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
                      if (ctrl.abort.signal.aborted) {
                        reject(new Error('已取消'));
                        return;
                      }
                      const onAbort = () => {
                        ctrl.confirmDriveAuth = undefined;
                        reject(new Error('已取消'));
                      };
                      ctrl.confirmDriveAuth = () => {
                        ctrl.abort.signal.removeEventListener('abort', onAbort);
                        resolve();
                      };
                      ctrl.abort.signal.addEventListener('abort', onAbort, { once: true });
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
              steps: validatedNums.steps,
              learningRate: validatedNums.learningRate,
              loraRank: validatedNums.loraRank,
              batchSize: validatedNums.batchSize,
              gradAccum: validatedNums.gradAccum,
              saveEvery: validatedNums.saveEvery,
              resolution: validatedNums.resolution,
              disableSampling: body.disableSampling !== false,
              cacheTextEmbeddings: Boolean(body.cacheTextEmbeddings),
              resumeCheckpointPath: resumePath || undefined,
              extraConfig: body.extraConfig ?? {},
            };

            const ckptRemoteDir = engine.resolveCheckpointRemoteDir?.(spec, runCtx) ?? remoteOutputDir;
            const mkdirRes = await provider.exec(
              session,
              `mkdir -p ${shQuote(remoteRunDir)} ${shQuote(remoteDatasetDir)} ${shQuote(remoteOutputDir)} ${shQuote(ckptRemoteDir)}`,
              { timeoutMs: 30_000, signal: ctrl.abort.signal },
            );
            if (!mkdirRes.ok) throw new Error(mkdirRes.error || mkdirRes.stderr || '创建云端任务目录失败');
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
                content: `export HF_TOKEN=${shQuote(hfToken)}\n`,
                mode: '0600',
              });
            }

            for (const f of files) {
              const tmp = path.join(os.tmpdir(), `nova-f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
              fs.writeFileSync(tmp, f.content, 'utf8');
              try {
                await provider.uploadFile(session, tmp, f.remotePath, { signal: ctrl.abort.signal });
                if (f.remotePath === remoteSecretsPath) secretsUploaded = true;
                if (f.mode) {
                  const chmodRes = await provider.exec(session, `chmod ${f.mode} ${shQuote(f.remotePath)}`, {
                    timeoutMs: 20_000,
                    signal: ctrl.abort.signal,
                  });
                  if (!chmodRes.ok) throw new Error(chmodRes.error || `chmod ${f.mode} 失败`);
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
              useDrive: effectiveUseDrive,
              driveOutputDir,
              localOutputDir,
            });
          } catch (err) {
            grabLock.dispose();
            if (ctrl.pluginDisposing) {
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            ctx.runs.appendLog(runId, 'error', `[!] 任务中止：${msg}`);
            if (session && secretsUploaded && !trainingLaunched) {
              await provider
                .exec(session, `rm -f ${shQuote(remoteSecretsPath)}`, { timeoutMs: 15_000, ignoreCancel: true })
                .catch(() => {});
            }
            const shouldReleaseOnFail = session
              ? ctrl.cancelled
                ? shouldAutoStopAfterFinish({
                    autoStop: run.autoStop,
                    reused: Boolean(session.reused),
                    downloadedLocal: false,
                    syncedDrive: false,
                    cancelledByUser: true,
                    stopSessionOnCancel: ctrl.stopSessionRequested,
                  })
                : Boolean(!session.reused && !trainingLaunched && run.autoStop)
              : false;
            if (session && shouldReleaseOnFail) {
              ctx.runs.appendLog(runId, 'warn', `[*] 正在回收云卡 ${session.name} 避免空转计费...`);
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
