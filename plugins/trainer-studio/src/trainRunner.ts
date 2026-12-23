import crypto from 'node:crypto';
import {
  VALID_GPU_TIERS,
  type DatasetProvider,
  type DatasetRecord,
  type GpuTier,
  type PluginContext,
  type RunRecord,
} from '@nova/plugin-sdk';
import {
  INTERNAL_RESUME_FINGERPRINT_KEY,
  resolveResumeInputFingerprint,
  validateResumeCheckpointFile,
  type WeightFingerprint,
} from './artifactPolicy.js';
import { readDatasetHealth, resolveEngineProfile } from './datasetHealth.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from './monitor.js';
import { isProtectedGpu, sanitizeJobName, shQuote } from './policy.js';
import { validateStartExtraConfig } from './fieldGuards.js';
import { buildIsolatedOutputSegment, executeTrainPipeline, resolveIsolatedLocalOutputDir, resolveReattachLocalOutputDir } from './trainLaunch.js';
import { evaluateTrainingEstimate, resolveGpuVramGb, StartTrainPayloadSchema, type StartTrainPayload } from './validator.js';

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function mergeStartConfigForEstimate(payload: StartTrainPayload): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload.extraConfig)) {
    if (!FORBIDDEN_KEYS.has(k)) merged[k] = v;
  }
  const fields: ReadonlyArray<[string, unknown]> = [
    ['steps', payload.steps], ['learningRate', payload.learningRate], ['loraRank', payload.loraRank],
    ['resolution', payload.resolution], ['batchSize', payload.batchSize], ['gradAccum', payload.gradAccum],
    ['saveEvery', payload.saveEvery], ['optimizer', payload.optimizer], ['scheduler', payload.scheduler],
    ['dtype', payload.dtype], ['seed', payload.seed], ['quantizeMode', payload.quantizeMode],
    ['quantize', payload.quantize], ['cacheTextEmbeddings', payload.cacheTextEmbeddings],
    ['gradientCheckpointing', payload.gradientCheckpointing], ['disableSampling', payload.disableSampling],
    ['sampleEvery', payload.sampleEvery], ['samplePrompts', payload.samplePrompts],
    ['resumeCheckpointPath', payload.resumeCheckpointPath], ['modelNameOrPath', payload.modelNameOrPath],
  ];
  for (const [k, v] of fields) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

const STRIPPED_EXTRA_KEYS: ReadonlySet<string> = new Set([
  'qtype', 'resumeCheckpointPath', 'disableSampling', 'cacheTextEmbeddings',
  INTERNAL_RESUME_FINGERPRINT_KEY, 'resumeInputFingerprint',
]);

export function buildEngineExtraConfig(
  resolvedConfig: Record<string, unknown>,
  payload: StartTrainPayload,
): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload.extraConfig)) {
    if (!FORBIDDEN_KEYS.has(k) && !STRIPPED_EXTRA_KEYS.has(k)) extra[k] = v;
  }
  for (const k of [
    'optimizer', 'scheduler', 'dtype', 'quantize', 'quantizeMode',
    'gradientCheckpointing', 'sampleEvery', 'samplePrompts', 'noiseScheduler', 'quantizeTe',
  ]) {
    if (resolvedConfig[k] !== undefined) extra[k] = resolvedConfig[k];
  }
  if (resolvedConfig.seed !== undefined) extra.seed = resolvedConfig.seed;
  else delete extra.seed;
  const explicitModel =
    typeof resolvedConfig.modelNameOrPath === 'string' ? resolvedConfig.modelNameOrPath.trim() : '';
  if (explicitModel) extra.modelNameOrPath = explicitModel;
  else delete extra.modelNameOrPath;
  if (payload.useCloudCache !== undefined) extra.useCloudCache = payload.useCloudCache;
  if (payload.preferMirror !== undefined) extra.preferMirror = payload.preferMirror;
  for (const k of STRIPPED_EXTRA_KEYS) delete extra[k];
  return extra;
}

async function resolveDataset(
  ctx: PluginContext,
  datasetId: string,
  datasetProviderId?: string,
): Promise<{ dataset: DatasetRecord; provider: DatasetProvider } | null> {
  if (datasetProviderId) {
    const dp = ctx.registry.getDatasetProvider(datasetProviderId);
    if (!dp) return null;
    const found = await dp.getDataset(datasetId).catch(() => null);
    return found ? { dataset: found, provider: dp } : null;
  }
  for (const dp of ctx.registry.listDatasetProviders()) {
    const found = await dp.getDataset(datasetId).catch(() => null);
    if (found) return { dataset: found, provider: dp };
  }
  return null;
}

export function createReattachHandler(
  ctx: PluginContext,
  controls: Map<string, ActiveRunControl>,
  cleanupControl: (runId: string) => void,
  getLocalOutputRoot: () => string,
): (run: RunRecord) => Promise<void> {
  return async (run) => {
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
    const probe = await provider.exec(
      live,
      `test -f ${shQuote(`${run.remoteRunDir}/train.pid`)} || test -f ${shQuote(`${run.remoteRunDir}/train.exit`)}`,
      { timeoutMs: 25_000 },
    );
    if (!probe.ok) throw new Error('云端未检测到 train.pid 或 train.exit，无法确认训练已启动');

    const safeName = sanitizeJobName(String(run.config.jobName || ''), run.id);
    const localOutputDir = resolveReattachLocalOutputDir(run, getLocalOutputRoot(), safeName);
    const remoteOutputDir = `${run.remoteRunDir}/output`;
    const driveOutputDir = typeof run.config.driveOutputDir === 'string' ? run.config.driveOutputDir : undefined;
    const session = { ...live, reused: Boolean(run.session?.reused) };
    const profileId =
      typeof run.config.profileId === 'string' && run.config.profileId.trim()
        ? run.config.profileId.trim()
        : typeof run.config.recipeId === 'string' && run.config.recipeId.trim()
          ? run.config.recipeId.trim()
          : undefined;
    const reattachedResumeFp = resolveResumeInputFingerprint(run) ?? undefined;
    const ctrl: ActiveRunControl = {
      runId: run.id, abort: new AbortController(), cancelled: false, stopSessionRequested: false,
      provider, engine, session, remoteRunDir: run.remoteRunDir,
      remoteDatasetDir: `${run.remoteRunDir}/dataset`, remoteOutputDir,
      remoteSecretsPath: `${run.remoteRunDir}/secrets.env`, driveOutputDir, localOutputDir,
      profileId, sampleDedupeSet: new Set<string>(),
      ...(reattachedResumeFp ? { resumeInputFingerprint: reattachedResumeFp } : {}),
    };
    controls.set(run.id, ctrl);
    ctx.runs.appendLog(run.id, 'info', `[+] 服务重启后已自动重附着云端会话 ${live.name}，继续监控与 15m 自动续期`);
    const protectedRun: RunRecord = isProtectedGpu(live.hardware, live.gpuName) ? { ...run, autoStop: false } : run;
    void monitorRemoteAndFinish({
      ctx, run: protectedRun, ctrl, provider, engine, session,
      remoteRunDir: run.remoteRunDir, remoteOutputDir,
      useDrive: Boolean(run.config.useDrive && provider.mountStorage),
      driveOutputDir, localOutputDir, requireVerifiedRecovery: true,
    })
      .catch((err) => {
        if (ctrl.pluginDisposing || ctrl.gracefulStopFailed) return;
        ctx.runs.updateRun(run.id, {
          status: 'failed',
          metrics: { message: err instanceof Error ? err.message : String(err), authUrl: undefined, authAccountEmail: undefined },
        });
      })
      .finally(() => cleanupControl(run.id));
  };
}

export function registerTrainRoutes(
  ctx: PluginContext,
  controls: Map<string, ActiveRunControl>,
  cleanupControl: (runId: string) => void,
  getLocalOutputRoot: () => string,
): void {
  ctx.registerRoute({
    method: 'POST',
    path: '/start',
    handler: async (req) => {
      const parsed = StartTrainPayloadSchema.safeParse(req.body);
      if (!parsed.success) return { status: 400, body: { ok: false, error: parsed.error } };
      const body = parsed.data;
      const extraErr = validateStartExtraConfig(body);
      if (extraErr) return { status: 400, body: { ok: false, error: extraErr } };

      const provider = ctx.registry.getComputeProvider(body.providerId);
      if (!provider) return { status: 400, body: { ok: false, error: '未启用任何算力插件，请先在插件中心启用云端算力插件' } };
      if (!provider.packAndUploadDir || !provider.downloadAndExtractDir) {
        return { status: 400, body: { ok: false, error: `算力插件「${provider.displayName}」未实现目录分片上传/下载能力，暂不支持云端训练` } };
      }

      const engine = ctx.registry.getTrainingEngine(body.engineId);
      if (!engine) return { status: 400, body: { ok: false, error: `找不到或未启用训练器引擎：${body.engineId}` } };

      const profileResolved = await resolveEngineProfile(engine, body.profileId);
      if (!profileResolved) return { status: 400, body: { ok: false, error: `找不到训练模型画像或配方：${body.profileId}` } };

      const dsResolved = await resolveDataset(ctx, body.datasetId, body.datasetProviderId);
      if (!dsResolved) return { status: 400, body: { ok: false, error: `找不到数据集：${body.datasetId}` } };
      const { dataset, provider: dsProvider } = dsResolved;
      const dsHealth = await readDatasetHealth(dsProvider, dataset.id);
      if (dataset.fileCount <= 0 || (dsHealth && dsHealth.totalImages <= 0)) {
        return { status: 400, body: { ok: false, error: `数据集「${dataset.name}」为空，没有可用于训练的图片` } };
      }

      let effectiveHardware: GpuTier = body.hardware;
      let reusedGpuName: string | undefined;
      if (body.reuseSession && typeof provider.getOverview === 'function') {
        try {
          const ov = await provider.getOverview({ bypassCache: false });
          const live = ov.sessions.find((s) => s.name === body.reuseSession);
          if (live) {
            if ((VALID_GPU_TIERS as readonly string[]).includes(live.hardware)) {
              effectiveHardware = live.hardware as GpuTier;
            }
            reusedGpuName = live.gpuName;
          }
        } catch { /* fallback to requested hardware */ }
      }

      const tierCapGb = resolveGpuVramGb(effectiveHardware, { highMem: body.highMem });
      const cappedGpuVramGb =
        body.gpuVramGb !== undefined && body.gpuVramGb < tierCapGb ? body.gpuVramGb : tierCapGb;
      const estimate = evaluateTrainingEstimate({
        engine,
        profile: profileResolved.profile,
        hardware: effectiveHardware,
        gpuVramGb: cappedGpuVramGb,
        highMem: body.highMem,
        config: mergeStartConfigForEstimate(body),
      });
      const blockingError = estimate.conflicts.find((c) => c.severity === 'error');
      if (blockingError) {
        return { status: 400, body: { ok: false, error: blockingError.message, conflicts: estimate.conflicts, estimate } };
      }

      const rc = estimate.resolvedConfig;
      const resumePath = typeof rc.resumeCheckpointPath === 'string' ? rc.resumeCheckpointPath : '';
      let resumeFingerprint: WeightFingerprint | undefined;
      if (resumePath) {
        const resumeCheck = validateResumeCheckpointFile(resumePath);
        if (!resumeCheck.ok) return { status: 400, body: { ok: false, error: resumeCheck.error } };
        resumeFingerprint = resumeCheck.fingerprint;
      }

      const runId = `train-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
      const grabLock = ctx.runs.acquireGlobalGrabLock(runId);
      if (!grabLock) return { status: 409, body: { ok: false, error: '当前已有另一项云卡抢占任务正在进行中，请稍候' } };

      const effectiveBody = effectiveHardware === body.hardware ? body : { ...body, hardware: effectiveHardware };
      const extraConfig = buildEngineExtraConfig(rc, effectiveBody);
      const protectedG4 = isProtectedGpu(effectiveHardware, reusedGpuName);
      const effectiveAutoStop = protectedG4 || Boolean(body.reuseSession) ? false : body.autoStopOnFinish !== false;
      const effectiveUseDrive = Boolean(body.useDrive && provider.mountStorage);
      const safeJobName = sanitizeJobName(body.jobName, `${dataset.name}_lora`);
      const remoteRunDir = `/content/runs/${runId}`;
      const remoteDatasetDir = `${remoteRunDir}/dataset`;
      const remoteOutputDir = `${remoteRunDir}/output`;
      const remoteSecretsPath = `${remoteRunDir}/secrets.env`;
      const driveSubdir = (body.driveSubdir || 'ai-toolkit').replace(/[^a-zA-Z0-9_-]/g, '_');
      const driveOutputDir = effectiveUseDrive ? `/content/drive/MyDrive/${driveSubdir}/output/${buildIsolatedOutputSegment(safeJobName, runId)}` : undefined;

      let localOutputDir: string;
      let run: RunRecord;
      let ctrl: ActiveRunControl;
      try {
        localOutputDir = resolveIsolatedLocalOutputDir(getLocalOutputRoot(), safeJobName, runId);
        run = ctx.runs.createRun({
          id: runId, pluginId: ctx.pluginId, kind: 'train', title: safeJobName, status: 'grabbing',
          providerId: provider.id, engineId: engine.id, session: null, remoteRunDir,
          config: {
            ...effectiveBody, ...rc, extraConfig, useDrive: effectiveUseDrive, jobName: safeJobName,
            localOutputDir, driveOutputDir, autoStopOnFinish: effectiveAutoStop,
            ...(resumeFingerprint ? { [INTERNAL_RESUME_FINGERPRINT_KEY]: resumeFingerprint } : {}),
          },
          metrics: { message: '正在抢占/连接云端 GPU...' },
          autoStop: effectiveAutoStop,
        });
        ctrl = {
          runId, abort: new AbortController(), cancelled: false, stopSessionRequested: false,
          provider, engine, remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath,
          driveOutputDir, localOutputDir, profileId: profileResolved.profile.id, sampleDedupeSet: new Set<string>(),
          ...(resumeFingerprint ? { resumeInputFingerprint: resumeFingerprint } : {}),
        };
        controls.set(runId, ctrl);
      } catch (err) {
        grabLock.dispose();
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }

      void executeTrainPipeline({
        ctx, run, ctrl, grabLock, cleanupControl, provider, engine, profileId: profileResolved.profile.id,
        dataset, body: effectiveBody, resolvedConfig: rc, extraConfig, safeJobName, remoteRunDir, remoteDatasetDir,
        remoteOutputDir, remoteSecretsPath, effectiveUseDrive, driveSubdir, driveOutputDir,
        localOutputDir, resumePath, protectedG4,
      });

      return { body: { ok: true, run, estimate } };
    },
  });
}
