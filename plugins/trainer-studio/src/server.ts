import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defineServerPlugin,
  TrainingRecipeSchema,
  type ComputeProvider,
  type ComputeSession,
  type GpuTier,
  type PluginContext,
  type RemoteTrainContext,
  type RunRecord,
  type TrainingEngine,
  type TrainJobSpec,
} from '@nova/plugin-sdk';
import { shouldAutoStopAfterFinish } from './policy.js';

interface ActiveRunControl {
  runId: string;
  abort: AbortController;
  cancelled: boolean;
  stopSessionRequested: boolean;
  confirmDriveAuth?: () => void;
  extendTimer?: ReturnType<typeof setInterval>;
}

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
      controls.delete(runId);
    };

    ctx.subscriptions.push({
      dispose: () => {
        for (const ctrl of controls.values()) {
          if (ctrl.extendTimer) clearInterval(ctrl.extendTimer);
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

    const monitorRemoteAndFinish = async (opts: {
      run: RunRecord;
      ctrl: ActiveRunControl;
      provider: ComputeProvider;
      engine: TrainingEngine;
      session: ComputeSession;
      remoteRunDir: string;
      remoteOutputDir: string;
      useDrive: boolean;
      driveOutputDir?: string;
      localOutputDir: string;
    }) => {
      const { run, ctrl, provider, engine, session, remoteRunDir, remoteOutputDir } = opts;

      // 15-minute watchdog auto-extend
      ctrl.extendTimer = setInterval(() => {
        provider.extend(session).then((r) => {
          if (r.ok) ctx.runs.appendLog(run.id, 'info', '[*] 15m 看门狗自动续期成功');
        }).catch(() => {});
      }, 15 * 60 * 1000);

      let logOffset = run.logOffset || 0;
      let consecutivePollErrs = 0;
      const maxPollErrs = 20;
      let exitCode: number | null = null;

      while (true) {
        if (ctrl.cancelled) {
          ctx.runs.appendLog(run.id, 'warn', '[*] 正在优雅终止云端训练进程组 (kill -TERM)...');
          // CRITICAL: ignoreCancel=true so cancel flag never kills our own kill -TERM command!
          await provider.exec(
            session,
            `if [ -f '${remoteRunDir}/train.pid' ]; then P=$(cat '${remoteRunDir}/train.pid'); kill -TERM -- -"$P" 2>/dev/null || kill -TERM "$P" 2>/dev/null || true; fi`,
            { timeoutMs: 15_000, ignoreCancel: true },
          );
          break;
        }

        const pollScript = `python3 - <<'PY'
import json, os
log_p = '${remoteRunDir}/train.log'
pid_p = '${remoteRunDir}/train.pid'
exit_p = '${remoteRunDir}/train.exit'
off = ${logOffset}
chunk = ''
new_off = off
if os.path.exists(log_p):
    sz = os.path.getsize(log_p)
    if off < sz:
        with open(log_p, 'rb') as f:
            f.seek(off)
            raw = f.read(65536)
            new_off = off + len(raw)
            chunk = raw.decode('utf-8', errors='replace')
alive = False
if os.path.exists(pid_p):
    try:
        pid = int(open(pid_p).read().strip())
        os.kill(pid, 0)
        alive = True
    except Exception:
        alive = False
rc = None
if os.path.exists(exit_p):
    try:
        rc = int(open(exit_p).read().strip())
    except Exception:
        rc = 1
print("NOVA_POLL:" + json.dumps({"offset": new_off, "alive": alive, "rc": rc, "chunk": chunk}))
PY`;

        const pollRes = await provider.exec(session, pollScript, { timeoutMs: 45_000 });
        if (!pollRes.ok) {
          consecutivePollErrs++;
          ctx.runs.appendLog(
            run.id,
            'warn',
            `[!] 远端日志轮询网络抖动（${consecutivePollErrs}/${maxPollErrs}，云端训练进程不受影响）：${pollRes.error || ''}`,
          );
          if (consecutivePollErrs >= maxPollErrs) {
            throw new Error(`连续 ${maxPollErrs} 次无法连接云端训练会话`);
          }
          await sleep(Math.min(20_000, 3000 * consecutivePollErrs));
          continue;
        }
        consecutivePollErrs = 0;

        const m = pollRes.stdout.match(/NOVA_POLL:(\{.*\})/);
        if (m) {
          const parsed = JSON.parse(m[1]!) as { offset: number; alive: boolean; rc: number | null; chunk: string };
          logOffset = parsed.offset;
          ctx.runs.updateRun(run.id, { logOffset });
          if (parsed.chunk) {
            for (const rawLine of parsed.chunk.split(/\r|\n/)) {
              const line = rawLine.trim();
              if (!line) continue;
              const metric = engine.parseLogLine(line);
              if (metric) {
                ctx.runs.updateRun(run.id, {
                  metrics: {
                    step: metric.step,
                    totalSteps: metric.totalSteps,
                    loss: metric.loss,
                    speedText: metric.speedText,
                    message: `训练中：${metric.step ?? '?'}/${metric.totalSteps ?? '?'}${metric.speedText ? ` (${metric.speedText})` : ''}`,
                  },
                });
                ctx.runs.appendLog(run.id, 'metric', line, { step: metric.step, loss: metric.loss });
              } else {
                ctx.runs.appendLog(run.id, 'info', line);
              }
            }
          }
          if (!parsed.alive && parsed.rc !== null) {
            exitCode = parsed.rc;
            break;
          }
        }
        await sleep(12_000);
      }

      if (ctrl.extendTimer) {
        clearInterval(ctrl.extendTimer);
        ctrl.extendTimer = undefined;
      }

      if (ctrl.cancelled) {
        const stopCard = shouldAutoStopAfterFinish({
          autoStop: run.autoStop,
          reused: Boolean(session.reused),
          downloadedLocal: false,
          syncedDrive: false,
          cancelledByUser: true,
          stopSessionOnCancel: ctrl.stopSessionRequested,
        });
        if (stopCard) {
          await provider.release(session);
        }
        ctx.runs.updateRun(run.id, {
          status: 'stopped',
          metrics: { message: stopCard ? '已停止训练并释放云卡' : '已停止训练进程（保留云卡）', autoStopped: stopCard },
        });
        return;
      }

      if (exitCode !== 0) {
        throw new Error(`云端训练异常退出（退出码 ${exitCode}）`);
      }

      // Step F: Decoupled artifact recovery + zero-data-loss auto-stop guard
      ctx.runs.updateRun(run.id, { status: 'finishing', metrics: { message: '训练完成，正在安全回传产物...' } });
      let downloadedLocal = false;
      let syncedDrive = false;

      if (opts.useDrive && opts.driveOutputDir) {
        const syncRes = await provider.exec(
          session,
          `set -euo pipefail
mkdir -p '${opts.driveOutputDir}'
cp -ru '${remoteOutputDir}/.' '${opts.driveOutputDir}/'
sync
python3 - <<'PY'
try:
    from google.colab import drive
    drive.flush_and_unmount()
    print('[+] Drive flush_and_unmount 完成')
except Exception as e:
    print('[!] Drive flush 提示（cp + sync 已完成）:', e)
PY`,
          { timeoutMs: 300_000 },
        );
        syncedDrive = syncRes.ok;
        ctx.runs.appendLog(run.id, syncedDrive ? 'info' : 'warn', syncedDrive ? '[+] 产物已同步至 Google Drive' : `[!] Drive 同步失败：${syncRes.error || ''}`);
      }

      if (provider.downloadAndExtractDir) {
        try {
          const dl = await provider.downloadAndExtractDir(session, remoteOutputDir, opts.localOutputDir, {
            onProgress: (p) => {
              ctx.runs.updateRun(run.id, {
                metrics: {
                  message: `正在分片下载产物：${(p.transferredBytes / (1024 * 1024)).toFixed(1)} / ${(p.totalBytes / (1024 * 1024)).toFixed(1)} MB`,
                },
              });
            },
          });
          downloadedLocal = dl.downloadedBytes > 0;
          ctx.runs.appendLog(run.id, 'info', `[+] 产物已安全下载并 SHA-256 校验通过：${opts.localOutputDir}`);
        } catch (err) {
          ctx.runs.appendLog(run.id, 'error', `[!] 本地分片下载失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const canAutoStop = shouldAutoStopAfterFinish({
        autoStop: run.autoStop,
        reused: Boolean(session.reused),
        downloadedLocal,
        syncedDrive,
        cancelledByUser: false,
        stopSessionOnCancel: false,
      });

      if (canAutoStop) {
        await provider.release(session);
        ctx.runs.appendLog(run.id, 'info', '[+] 产物已确认落盘，自动停卡释放计费完成');
      } else if (run.autoStop && !session.reused && !downloadedLocal && !syncedDrive) {
        ctx.runs.appendLog(
          run.id,
          'error',
          `[!] 零丢数据守卫生效：双路回传均未成功，已强制保留云卡 ${session.name}（产物位于 ${remoteOutputDir}）`,
        );
      }

      ctx.runs.updateRun(run.id, {
        status: 'completed',
        metrics: {
          message: downloadedLocal ? '训练完成，产物已回传本机' : syncedDrive ? '训练完成，产物已存 Drive' : '训练完成但回传失败（已保留云卡）',
          localOutputPath: downloadedLocal ? opts.localOutputDir : undefined,
          driveOutputPath: syncedDrive ? opts.driveOutputDir : undefined,
          autoStopped: canAutoStop,
        },
      });
      ctx.events.emit({
        type: 'notification',
        level: 'success',
        title: `训练完成：${run.title}`,
        body: downloadedLocal ? `产物已保存至 ${opts.localOutputDir}` : '请前往工坊查看结果',
      });
    };

    // Register automatic restart reattach handler!
    ctx.runs.registerReattachHandler(ctx.pluginId, async (run) => {
      const provider = ctx.registry.getComputeProvider(run.providerId);
      const engine = run.engineId ? ctx.registry.getTrainingEngine(run.engineId) : null;
      if (!provider || !engine || !run.session || !run.remoteRunDir) {
        throw new Error('缺少算力插件或训练器引擎，无法重附着');
      }
      const ov = await provider.getOverview({ bypassCache: true });
      const live = ov.sessions.find((s) => s.name === run.session?.name);
      if (!live) throw new Error(`云端会话 ${run.session.name} 已不存在`);

      const ctrl: ActiveRunControl = {
        runId: run.id,
        abort: new AbortController(),
        cancelled: false,
        stopSessionRequested: false,
      };
      controls.set(run.id, ctrl);
      ctx.runs.appendLog(run.id, 'info', `[+] 服务重启后已自动重附着云端会话 ${live.name}，继续监控与 15m 自动续期`);
      const localOutputDir = path.join(getLocalOutputRoot(), String(run.config.jobName || run.id));
      void monitorRemoteAndFinish({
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
            metrics: { message: err instanceof Error ? err.message : String(err) },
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
        const saved = await engine.importRecipe(parsed.data);
        return { body: { ok: true, recipe: saved } };
      },
    });

    ctx.registerRoute({
      method: 'POST',
      path: '/start',
      handler: async (req) => {
        const body = (req.body ?? {}) as StartTrainPayload;
        const provider = ctx.registry.getComputeProvider(body.providerId);
        if (!provider) return { status: 400, body: { ok: false, error: '未启用任何算力插件，请先在插件中心启用 Colab 算力引擎' } };
        const engine = ctx.registry.getTrainingEngine(body.engineId);
        if (!engine) return { status: 400, body: { ok: false, error: `找不到训练器引擎：${body.engineId}` } };
        const dsProv = ctx.registry.getDatasetProvider();
        const dataset = dsProv ? await dsProv.getDataset(body.datasetId) : null;
        if (!dataset) return { status: 400, body: { ok: false, error: `找不到数据集：${body.datasetId}` } };

        const runId = `train-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
        const grabLock = ctx.runs.acquireGlobalGrabLock(runId);
        if (!grabLock) {
          return { status: 409, body: { ok: false, error: '当前已有另一项云卡抢占任务正在进行中，请稍候' } };
        }

        const remoteRunDir = `/content/runs/${runId}`;
        const remoteDatasetDir = `${remoteRunDir}/dataset`;
        const remoteOutputDir = `${remoteRunDir}/output`;
        const remoteSecretsPath = `${remoteRunDir}/secrets.env`;
        const driveSubdir = (body.driveSubdir || 'ai-toolkit').replace(/[^a-zA-Z0-9_-]/g, '_');
        const driveOutputDir = body.useDrive ? `/content/drive/MyDrive/${driveSubdir}/output/${body.jobName}` : undefined;
        const localOutputDir = path.join(getLocalOutputRoot(), body.jobName || runId);

        const run = ctx.runs.createRun({
          id: runId,
          pluginId: ctx.pluginId,
          kind: 'train',
          title: body.jobName || `${dataset.name}_lora`,
          status: 'grabbing',
          providerId: provider.id,
          engineId: engine.id,
          session: null,
          remoteRunDir,
          config: { ...body, driveOutputDir },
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

        // Execute pipeline asynchronously
        void (async () => {
          let session: ComputeSession | null = null;
          try {
            // Step A: Acquire GPU
            session = await provider.acquire(
              {
                hardware: body.hardware || 'L4',
                minVramMib: body.minVramMib || 0,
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
                      metrics: { message: '请在浏览器完成 Google Drive 授权后点击确认', authUrl: url, authAccountEmail: email },
                    });
                  },
                  waitForConfirm: () =>
                    new Promise<void>((resolve, reject) => {
                      ctrl.confirmDriveAuth = resolve;
                      ctrl.abort.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
                    }),
                },
              );
              if (!mRes.ok) throw new Error(mRes.error || 'Drive 挂载失败');
            }

            // Step C: Upload dataset, optional resume checkpoint & job files
            ctx.runs.updateRun(runId, { status: 'uploading', metrics: { message: '正在分片上传数据集与配置...' } });
            await provider.exec(
              session,
              `mkdir -p '${remoteRunDir}' '${remoteDatasetDir}' '${remoteOutputDir}'`,
              { timeoutMs: 30_000, signal: ctrl.abort.signal },
            );
            if (provider.packAndUploadDir) {
              const up = await provider.packAndUploadDir(session, dataset.localPath, remoteDatasetDir, {
                signal: ctrl.abort.signal,
              });
              ctx.runs.appendLog(runId, 'info', `[+] 数据集已上传并校验（${up.fileCount} 文件，${(up.archiveBytes / (1024 * 1024)).toFixed(1)} MB）`);
            }

            if (body.resumeCheckpointPath && fs.existsSync(body.resumeCheckpointPath)) {
              const ckptName = path.basename(body.resumeCheckpointPath);
              ctx.runs.appendLog(runId, 'info', `[*] 正在上传断点续训检查点：${ckptName}`);
              await provider.uploadFile(session, body.resumeCheckpointPath, `${remoteOutputDir}/${ckptName}`, {
                signal: ctrl.abort.signal,
              });
            }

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
              jobName: body.jobName || run.title,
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
              resumeCheckpointPath: body.resumeCheckpointPath,
              extraConfig: body.extraConfig ?? {},
            };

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
                  await provider.exec(session, `chmod ${f.mode} '${f.remotePath}'`, { timeoutMs: 20_000 });
                }
              } finally {
                fs.rmSync(tmp, { force: true });
              }
            }

            // Step D: Headless Engine Install
            ctx.runs.updateRun(runId, { status: 'installing', metrics: { message: `正在云端部署训练器引擎（${engine.displayName}）...` } });
            const installRes = await provider.exec(session, engine.buildInstallScript(runCtx), {
              timeoutMs: 900_000,
              signal: ctrl.abort.signal,
            });
            if (!installRes.ok) throw new Error(installRes.error || installRes.stderr || '云端环境安装失败');
            ctx.runs.appendLog(runId, 'info', '[+] 云端无头训练环境部署完成');

            // Step E: Launch detached setsid training + enter resilient monitor
            ctx.runs.updateRun(runId, { status: 'running', metrics: { message: '训练已脱钩启动，正在采集实时进度...' } });
            const launchRes = await provider.exec(
              session,
              `rm -f '${remoteRunDir}/train.pid' '${remoteRunDir}/train.exit' '${remoteRunDir}/train.log'
: > '${remoteRunDir}/train.log'
setsid bash '${remoteRunDir}/_run_train.sh' >> '${remoteRunDir}/train.log' 2>&1 < /dev/null &
echo $! > '${remoteRunDir}/train.pid'`,
              { timeoutMs: 30_000, signal: ctrl.abort.signal },
            );
            if (!launchRes.ok) throw new Error(launchRes.error || '启动远端训练进程失败');

            await monitorRemoteAndFinish({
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
            if (session && !session.reused && ctrl.stopSessionRequested) {
              await provider.release(session).catch(() => {});
            }
            ctx.runs.updateRun(runId, {
              status: ctrl.cancelled ? 'stopped' : 'failed',
              metrics: { message: msg },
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
        const ctrl = body.runId ? controls.get(body.runId) : Array.from(controls.values()).find((c) => c.confirmDriveAuth);
        if (!ctrl?.confirmDriveAuth) return { status: 400, body: { ok: false, error: '当前无等待 Drive 授权的训练任务' } };
        ctrl.confirmDriveAuth();
        ctrl.confirmDriveAuth = undefined;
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
          ctx.runs.updateRun(body.runId, { status: 'cancelling', metrics: { message: '正在安全中止训练...' } });
          return { body: { ok: true } };
        }
        return { status: 404, body: { ok: false, error: '未找到活跃中的该训练任务' } };
      },
    });
  },
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
