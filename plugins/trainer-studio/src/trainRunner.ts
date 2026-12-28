import crypto from 'node:crypto';
import {
  isTerminalRunStatus, VALID_GPU_TIERS,
  type ComputeProvider, type GpuTier, type PluginContext, type RunRecord, type TrainingWorkloadStartOptions,
} from '@stelaxis/plugin-sdk';
import { INTERNAL_RESUME_FINGERPRINT_KEY, validateResumeCheckpointFile, type WeightFingerprint } from './artifactPolicy.js';
import { resolveEngineProfile } from './datasetHealth.js';
import { resolveTrainingDataset } from './trainingDataset.js';
import { resolveTrainingModelSource } from './trainingModelSource.js';
import { validateStartExtraConfig } from './fieldGuards.js';
import type { ActiveRunControl } from './monitor.js';
import { isProtectedGpu, sanitizeJobName } from './policy.js';
import { listSmokeSeenProfileIds, resolveEngineSmokeSupport, runPreAcquirePreflight } from './preflight.js';
import { redactSecretText } from './preflightAuth.js';
import { INTERNAL_SMOKE_PROBE_ID_KEY, type PreflightActionHint, type TrainerPreflightReport, type TrainerPreflightRunMetrics } from './preflightTypes.js';
import { checkApprovedResumeInput } from './resumeSpec.js';
import { detectProtectedG4Hardware } from './sessionReleaseGuard.js';
import { executeTrainPipeline } from './trainLaunch.js';
import { buildIsolatedOutputSegment, resolveIsolatedLocalOutputDir } from './trainReattach.js';
import { evaluateTrainingEstimate, resolveGpuVramGb, StartTrainPayloadSchema, type EstimateResult, type StartTrainPayload } from './validator.js';

export {
  buildIsolatedOutputSegment, createReattachHandler, isInsideRootDir, normCasePath,
  resolveIsolatedLocalOutputDir, resolveReattachLocalOutputDir, sanitizeRunIdSegment,
} from './trainReattach.js';

const normalizeTrimmed = (raw?: unknown): string => (typeof raw === 'string' ? raw.trim() : '');

export type StartTrainInternalResult =
  | { ok: true; status: number; run: RunRecord; estimate?: EstimateResult; preflightReport?: TrainerPreflightReport; deduplicated?: boolean }
  | { ok: false; status: number; error: string; preflightReport?: TrainerPreflightReport; action?: PreflightActionHint; autoFixPatch?: Record<string, unknown>; conflicts?: EstimateResult['conflicts']; estimate?: EstimateResult };

export interface TrainStartOptions extends TrainingWorkloadStartOptions { signal?: AbortSignal; }

export interface TrainStartController {
  startTraining: (rawBody: Record<string, unknown>, opts?: TrainStartOptions) => Promise<StartTrainInternalResult>;
  findRunByIdempotencyKey: (rawKey: string) => RunRecord | null;
  clearCaches: () => void;
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_EXTRA_KEYS: ReadonlySet<string> = new Set([
  'qtype', 'resumeCheckpointPath', 'disableSampling', 'cacheTextEmbeddings',
  INTERNAL_RESUME_FINGERPRINT_KEY, 'resumeInputFingerprint', INTERNAL_SMOKE_PROBE_ID_KEY,
]);
const ESTIMATE_KEYS: readonly (keyof StartTrainPayload)[] = [
  'steps', 'learningRate', 'loraRank', 'resolution', 'batchSize', 'gradAccum', 'saveEvery',
  'optimizer', 'scheduler', 'dtype', 'seed', 'quantizeMode', 'quantize', 'cacheTextEmbeddings',
  'gradientCheckpointing', 'disableSampling', 'sampleEvery', 'samplePrompts', 'resumeCheckpointPath', 'modelNameOrPath',
];
const ENGINE_EXTRA_KEYS = [
  'optimizer', 'scheduler', 'dtype', 'quantize', 'quantizeMode',
  'gradientCheckpointing', 'sampleEvery', 'samplePrompts', 'noiseScheduler', 'quantizeTe',
] as const;

export function mergeStartConfigForEstimate(payload: StartTrainPayload): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload.extraConfig)) if (!FORBIDDEN_KEYS.has(k) && k !== INTERNAL_SMOKE_PROBE_ID_KEY) merged[k] = v;
  for (const k of ESTIMATE_KEYS) if (payload[k] !== undefined) merged[k] = payload[k];
  return merged;
}

export function buildEngineExtraConfig(resolvedConfig: Record<string, unknown>, payload: StartTrainPayload): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload.extraConfig)) if (!FORBIDDEN_KEYS.has(k) && !STRIPPED_EXTRA_KEYS.has(k)) extra[k] = v;
  for (const k of ENGINE_EXTRA_KEYS) if (resolvedConfig[k] !== undefined) extra[k] = resolvedConfig[k];
  if (resolvedConfig.seed !== undefined) extra.seed = resolvedConfig.seed; else delete extra.seed;
  const explicitModel = typeof resolvedConfig.modelNameOrPath === 'string' ? resolvedConfig.modelNameOrPath.trim() : '';
  if (explicitModel) extra.modelNameOrPath = explicitModel; else delete extra.modelNameOrPath;
  if (payload.useCloudCache !== undefined) extra.useCloudCache = payload.useCloudCache;
  if (payload.preferMirror !== undefined) extra.preferMirror = payload.preferMirror;
  for (const k of STRIPPED_EXTRA_KEYS) delete extra[k];
  return extra;
}

function hasActiveControl(ctx: PluginContext, controls: Map<string, ActiveRunControl>): boolean {
  for (const [id, ctrl] of controls) {
    if (ctrl.pluginDisposing) continue;
    const rec = ctx.runs.getRun(id);
    if (!rec || !isTerminalRunStatus(rec.status)) return true;
  }
  return false;
}

async function inspectReusedSession(
  provider: ComputeProvider, reuseSession: string | undefined, fallbackHw: GpuTier, expectedAccountId: string,
): Promise<{ ok: true; hardware: GpuTier; gpuName?: string } | { ok: false; error: string }> {
  if (!reuseSession || typeof provider.getOverview !== 'function') return { ok: true, hardware: fallbackHw };
  let ov: Awaited<ReturnType<NonNullable<typeof provider.getOverview>>> | null = null;
  try { ov = await provider.getOverview({ bypassCache: false }); } catch { return { ok: true, hardware: fallbackHw }; }
  const live = ov?.sessions.find((s) => s.name === reuseSession);
  if (!live) return { ok: true, hardware: fallbackHw };
  const liveAcc = normalizeTrimmed(live.accountId), activeAcc = normalizeTrimmed(ov?.activeAccountId);
  if (expectedAccountId && (!liveAcc || liveAcc !== expectedAccountId)) {
    return { ok: false, error: `复用会话 ${live.name} 账号（${liveAcc || '未知'}）与核准账号（${expectedAccountId}）不一致，拒绝启动训练` };
  }
  if (liveAcc && activeAcc && liveAcc !== activeAcc) return { ok: false, error: `复用会话 ${live.name} 属于其他账号，与当前活跃账号不匹配，拒绝启动训练` };
  const hardware = (VALID_GPU_TIERS as readonly string[]).includes(live.hardware) ? (live.hardware as GpuTier) : fallbackHw;
  return { ok: true, hardware, gpuName: live.gpuName };
}

export function createTrainStartController(
  ctx: PluginContext, controls: Map<string, ActiveRunControl>,
  cleanupControl: (runId: string) => void, getLocalOutputRoot: () => string,
): TrainStartController {
  const idempotencyRunIds = new Map<string, string>();
  const inflightStarts = new Map<string, { expectedAccountId: string; storageFavorite: string; storageFavoriteIdentity: string; promise: Promise<StartTrainInternalResult> }>();
  let startInFlight = false;

  const findRunByIdempotencyKey = (rawKey: string): RunRecord | null => {
    const key = normalizeTrimmed(rawKey);
    if (!key) return null;
    const cachedId = idempotencyRunIds.get(key);
    if (cachedId) { const c = ctx.runs.getRun(cachedId); if (c && c.config?._idempotencyKey === key) return c; }
    if (typeof ctx.runs.listRuns === 'function') {
      const matched = ctx.runs.listRuns({ kind: 'train', pluginId: ctx.pluginId, limit: 200 }).find((r) => r.pluginId === ctx.pluginId && r.config?._idempotencyKey === key) ?? null;
      if (matched) { idempotencyRunIds.set(key, matched.id); return matched; }
    }
    return null;
  };

  const startTraining = async (rawBody: Record<string, unknown>, opts?: TrainStartOptions): Promise<StartTrainInternalResult> => {
    const hasOptAcc = opts !== undefined && 'expectedAccountId' in opts && opts.expectedAccountId !== undefined;
    const hasBodyAcc = Object.prototype.hasOwnProperty.call(rawBody, 'expectedAccountId') && rawBody.expectedAccountId !== undefined;
    const optAcc = normalizeTrimmed(opts?.expectedAccountId), bodyAcc = normalizeTrimmed(rawBody.expectedAccountId);
    if ((hasOptAcc && !optAcc) || (hasBodyAcc && !bodyAcc)) return { ok: false, status: 400, error: '核准算力账号标识无效，拒绝启动训练' };
    if (optAcc && bodyAcc && optAcc !== bodyAcc) return { ok: false, status: 400, error: '核准算力账号标识不一致，拒绝启动训练' };
    const expectedAccountId = optAcc || bodyAcc, storageFavorite = normalizeTrimmed(rawBody.storageFavorite);
    const storageFavoriteIdentity = normalizeTrimmed(rawBody.storageFavoriteIdentity);

    const idempotencyKey = normalizeTrimmed(opts?.idempotencyKey) || normalizeTrimmed(rawBody._idempotencyKey);
    if (idempotencyKey) {
      const existing = findRunByIdempotencyKey(idempotencyKey);
      const pending = inflightStarts.get(idempotencyKey);
      const boundId = existing ? normalizeTrimmed(existing.config?.expectedAccountId) : pending?.expectedAccountId;
      if (boundId !== undefined && boundId !== expectedAccountId) return { ok: false, status: 409, error: '相同请求已绑定不同的核准账号，已拒绝启动' };
      const boundFavorite = existing ? normalizeTrimmed(existing.config.storageFavorite) : pending?.storageFavorite;
      const boundIdentity = existing ? normalizeTrimmed(existing.config.storageFavoriteIdentity) : pending?.storageFavoriteIdentity;
      if (boundFavorite !== undefined && (boundFavorite !== storageFavorite || boundIdentity !== storageFavoriteIdentity)) {
        return { ok: false, status: 409, error: '相同请求已绑定不同的模型收藏，已拒绝启动' };
      }
      if (existing) return { ok: true, status: 200, run: existing, deduplicated: true };
      if (pending) { const res = await pending.promise; return res.ok ? { ...res, deduplicated: true } : res; }
    }

    const executeStart = async (): Promise<StartTrainInternalResult> => {
      const parsed = StartTrainPayloadSchema.safeParse(rawBody);
      if (!parsed.success) return { ok: false, status: 400, error: parsed.error };
      const body = parsed.data, relayCheckpoint = opts?.relayCheckpoint;
      const queueId = normalizeTrimmed(rawBody.queueId);
      const requiresRelay = Boolean(queueId) && typeof rawBody.attempt === 'number' && rawBody.attempt > 1;
      const relayError = checkApprovedResumeInput(ctx, relayCheckpoint, body.resumeCheckpointPath, requiresRelay);
      if (relayError) return { ok: false, status: 400, error: relayError };
      if (relayCheckpoint) delete body.extraConfig.resumeCheckpointPath;
      delete body.extraConfig[INTERNAL_SMOKE_PROBE_ID_KEY];
      if (body.storageFavorite) {
        delete body.modelNameOrPath;
        delete body.extraConfig.modelNameOrPath;
        delete body.extraConfig.resolvedAssetPaths;
      }
      const extraErr = validateStartExtraConfig(body);
      if (extraErr) return { ok: false, status: 400, error: extraErr };
      if (startInFlight || hasActiveControl(ctx, controls)) return { ok: false, status: 409, error: '当前已有训练任务正在启动或运行中，请勿重复启动' };
      startInFlight = true;
      try {
        const provider = ctx.registry.getComputeProvider(body.providerId);
        if (!provider) return { ok: false, status: 400, error: '未启用任何算力插件，请先在插件中心启用云端算力插件' };
        if (expectedAccountId && provider.supportsAccountBoundAcquire !== true) return { ok: false, status: 409, error: '当前算力插件无法在开卡时核对核准账号，已拒绝启动' };
        if (!provider.packAndUploadDir || !provider.downloadAndExtractDir) return { ok: false, status: 400, error: `算力插件「${provider.displayName}」未实现目录分片上传/下载能力，暂不支持云端训练` };
        const engine = ctx.registry.getTrainingEngine(body.engineId);
        if (!engine) return { ok: false, status: 400, error: `找不到或未启用训练器引擎：${body.engineId}` };
        const profileResolved = await resolveEngineProfile(engine, body.profileId);
        if (!profileResolved) return { ok: false, status: 400, error: `找不到训练模型画像或配方：${body.profileId}` };
        const dsResolved = await resolveTrainingDataset(ctx, body);
        if ('error' in dsResolved) return { ok: false, status: 400, error: dsResolved.error };
        const { dataset, provider: dsProvider, health: dsHealth } = dsResolved;
        const modelSource = await resolveTrainingModelSource(ctx, engine, profileResolved.profile, body.storageFavorite, body.storageFavoriteIdentity);
        if (!modelSource.ok) return { ok: false, status: 400, error: modelSource.error };
        const profile = modelSource.profile;
        const reused = await inspectReusedSession(provider, body.reuseSession, body.hardware, expectedAccountId);
        if (!reused.ok) return { ok: false, status: 400, error: reused.error };
        const effectiveHardware = reused.hardware, reusedGpuName = reused.gpuName;

        const tierCapGb = resolveGpuVramGb(effectiveHardware, { highMem: body.highMem });
        const cappedGpuVramGb = body.gpuVramGb !== undefined && body.gpuVramGb < tierCapGb ? body.gpuVramGb : tierCapGb;
        const estimateCfg = mergeStartConfigForEstimate(body);
        const estimate = evaluateTrainingEstimate({ engine, profile, hardware: effectiveHardware, gpuVramGb: cappedGpuVramGb, highMem: body.highMem, config: estimateCfg });
        const smokeSupport = resolveEngineSmokeSupport(engine, { profile, extraConfig: estimateCfg });
        const effectiveEnableSmokeTest = body.enableSmokeTest !== undefined
          ? body.enableSmokeTest : (smokeSupport.supportsOneStepSmoke ? !listSmokeSeenProfileIds(ctx.dataDir).includes(profile.id) : false);

        const localOutputRoot = getLocalOutputRoot();
        const preReport = await runPreAcquirePreflight({
          ctx, engine, profile, modelSource, dataset, datasetId: body.datasetId || dataset.id,
          datasetProviderId: body.datasetProviderId, datasetProvider: dsProvider, datasetHealth: dsHealth,
          hardware: effectiveHardware, gpuVramGb: cappedGpuVramGb, highMem: body.highMem, config: estimateCfg,
          estimate, localOutputDir: localOutputRoot, preferMirror: body.preferMirror, enableSmokeTest: effectiveEnableSmokeTest, signal: opts?.signal,
        });
        if (!preReport.ok) {
          const block = preReport.blockingCheck ?? preReport.checks.find((c) => !c.ok || c.severity === 'error') ?? null;
          return {
            ok: false, status: 400, error: block?.detail || '启动前预检未通过', preflightReport: preReport,
            ...(block?.action ? { action: block.action } : {}), conflicts: estimate.conflicts, estimate,
            ...(preReport.autoFixPatch ? { autoFixPatch: preReport.autoFixPatch } : {}),
          };
        }
        const blockingError = estimate.conflicts.find((c) => c.severity === 'error');
        if (blockingError) return { ok: false, status: 400, error: blockingError.message, preflightReport: preReport, conflicts: estimate.conflicts, estimate };
        if (opts?.signal?.aborted) return { ok: false, status: 400, error: '启动请求已取消' };
        const rc = estimate.resolvedConfig;
        const resumePath = typeof rc.resumeCheckpointPath === 'string' ? rc.resumeCheckpointPath : '';
        let resumeFingerprint: WeightFingerprint | undefined;
        if (resumePath) {
          const resumeCheck = validateResumeCheckpointFile(resumePath);
          if (!resumeCheck.ok) return { ok: false, status: 400, error: resumeCheck.error };
          resumeFingerprint = resumeCheck.fingerprint;
        }
        if (relayCheckpoint && (resumeFingerprint?.size !== relayCheckpoint.bytes || resumeFingerprint?.sha256 !== relayCheckpoint.sha256))
          return { ok: false, status: 400, error: '接力检查点在启动预检期间发生变化，请手动恢复' };

        const runId = `train-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
        const grabLock = ctx.runs.acquireGlobalGrabLock(runId);
        if (!grabLock) return { ok: false, status: 409, error: '当前已有另一项云卡抢占任务正在进行中，请稍候' };

        const effectiveBody = effectiveHardware === body.hardware ? body : { ...body, hardware: effectiveHardware };
        const extraConfig = buildEngineExtraConfig(rc, effectiveBody);
        const protectedG4 = isProtectedGpu(effectiveHardware, reusedGpuName)
          || Boolean(detectProtectedG4Hardware({ session: { hardware: effectiveHardware, gpuName: reusedGpuName }, requestedHardware: body.hardware }));
        const autoStopPref = typeof body.autoStopOnFinish === 'boolean' ? body.autoStopOnFinish : typeof body.autoStop === 'boolean' ? body.autoStop : true;
        const effectiveAutoStop = protectedG4 || Boolean(body.reuseSession) ? false : autoStopPref;
        const effectiveUseDrive = Boolean(body.useDrive && provider.mountStorage);
        const safeJobName = sanitizeJobName(body.jobName, `${dataset.name}_lora`);
        const remoteRunDir = `/content/runs/${runId}`, remoteDatasetDir = `${remoteRunDir}/dataset`;
        const remoteOutputDir = `${remoteRunDir}/output`, remoteSecretsPath = `${remoteRunDir}/secrets.env`;
        const driveSubdir = (body.driveSubdir || 'ai-toolkit').replace(/[^a-zA-Z0-9_-]/g, '_');
        const driveOutputDir = effectiveUseDrive ? `/content/drive/MyDrive/${driveSubdir}/output/${buildIsolatedOutputSegment(safeJobName, runId)}` : undefined;
        const autoRelayOnDisconnect = dsProvider && typeof rawBody.autoRelayOnDisconnect === 'boolean' ? rawBody.autoRelayOnDisconnect : undefined;

        let localOutputDir: string, run: RunRecord, ctrl: ActiveRunControl;
        try {
          localOutputDir = resolveIsolatedLocalOutputDir(localOutputRoot, safeJobName, runId);
          const initialMetrics: TrainerPreflightRunMetrics = { preflightOk: true, preflightReport: preReport, message: '启动前预检通过，正在准备抢占云端 GPU...' };
          run = ctx.runs.createRun({
            id: runId, pluginId: ctx.pluginId, kind: 'train', title: safeJobName, status: 'preflight',
            providerId: provider.id, engineId: engine.id, session: null, remoteRunDir,
            config: {
              ...effectiveBody, ...rc, extraConfig, useDrive: effectiveUseDrive, jobName: safeJobName, localOutputDir, driveOutputDir,
              __stelaxisStorageProviderId: modelSource.favorite ? modelSource.storageProvider?.id : undefined,
              autoStop: effectiveAutoStop, autoStopOnFinish: effectiveAutoStop, enableSmokeTest: effectiveEnableSmokeTest, protectedG4,
              ...(body.reuseSession ? { reuseSession: body.reuseSession } : {}), ...(queueId ? { queueId } : {}),
              ...(autoRelayOnDisconnect !== undefined ? { autoRelayOnDisconnect } : {}),
              ...(idempotencyKey ? { _idempotencyKey: idempotencyKey } : {}), ...(expectedAccountId ? { expectedAccountId } : {}),
              ...(resumeFingerprint ? { [INTERNAL_RESUME_FINGERPRINT_KEY]: resumeFingerprint } : {}),
            },
            metrics: initialMetrics, autoStop: effectiveAutoStop,
          });
          if (idempotencyKey) idempotencyRunIds.set(idempotencyKey, runId);
          for (const chk of preReport.checks) if (chk.severity === 'warning') ctx.runs.appendLog(runId, 'warn', `[预检警告] ${chk.label}：${chk.detail}`);
          ctrl = {
            runId, abort: new AbortController(), cancelled: false, stopSessionRequested: false, provider, engine,
            remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath, driveOutputDir, localOutputDir,
            profileId: profile.id, sampleDedupeSet: new Set<string>(),
            ...(resumeFingerprint ? { resumeInputFingerprint: resumeFingerprint } : {}),
          };
          controls.set(runId, ctrl);
        } catch (err) {
          grabLock.dispose();
          const secrets = [ctx.settings.getCore<string>('hfToken', ''), ctx.settings.getCore<string>('civitaiToken', '')];
          return { ok: false, status: 400, error: redactSecretText(err instanceof Error ? err.message : String(err), secrets) };
        }

        void executeTrainPipeline({
          ctx, run, ctrl, grabLock, cleanupControl, provider, engine, profile, modelSource, profileId: profile.id,
          dataset, body: effectiveBody, resolvedConfig: rc, extraConfig, safeJobName, remoteRunDir, remoteDatasetDir, remoteOutputDir,
          remoteSecretsPath, effectiveUseDrive, driveSubdir, driveOutputDir, localOutputDir, resumePath, protectedG4, relayCheckpoint,
          expectedAccountId: expectedAccountId || undefined, preReport, enableSmokeTest: effectiveEnableSmokeTest,
        });
        return { ok: true, status: 200, run, estimate, preflightReport: preReport };
      } finally { startInFlight = false; }
    };

    if (!idempotencyKey) return executeStart();
    const promise = executeStart();
    inflightStarts.set(idempotencyKey, { expectedAccountId, storageFavorite, storageFavoriteIdentity, promise });
    try { return await promise; } finally { inflightStarts.delete(idempotencyKey); }
  };

  return { startTraining, findRunByIdempotencyKey, clearCaches: () => { idempotencyRunIds.clear(); inflightStarts.clear(); startInFlight = false; } };
}

export function registerTrainRoutes(
  ctx: PluginContext, controls: Map<string, ActiveRunControl>, cleanupControl: (runId: string) => void,
  getLocalOutputRoot: () => string, controller?: TrainStartController,
): TrainStartController {
  const ctrl = controller ?? createTrainStartController(ctx, controls, cleanupControl, getLocalOutputRoot);
  ctx.registerRoute({
    method: 'POST', path: '/start',
    handler: async (req) => {
      const raw = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
      const res = await ctrl.startTraining(raw, { signal: req.signal });
      if (!res.ok) {
        return { status: res.status, body: { ok: false, error: res.error, ...(res.preflightReport ? { preflightReport: res.preflightReport } : {}), ...(res.action ? { action: res.action } : {}), ...(res.conflicts ? { conflicts: res.conflicts } : {}), ...(res.estimate ? { estimate: res.estimate } : {}), ...(res.autoFixPatch ? { autoFixPatch: res.autoFixPatch } : {}) } };
      }
      return { status: res.status, body: { ok: true, run: res.run, ...(res.estimate ? { estimate: res.estimate } : {}), ...(res.preflightReport ? { preflightReport: res.preflightReport } : {}), ...(res.deduplicated ? { deduplicated: true } : {}) } };
    },
  });
  return ctrl;
}
