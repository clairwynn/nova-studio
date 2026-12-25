import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isTerminalRunStatus, VALID_GPU_TIERS,
  type DatasetProvider, type DatasetRecord, type GpuTier, type PluginContext, type RunRecord,
} from '@nova/plugin-sdk';
import { INTERNAL_RESUME_FINGERPRINT_KEY, validateResumeCheckpointFile, type WeightFingerprint } from './artifactPolicy.js';
import { readDatasetHealth, resolveEngineProfile } from './datasetHealth.js';
import { validateStartExtraConfig } from './fieldGuards.js';
import type { ActiveRunControl } from './monitor.js';
import { isProtectedGpu, resolveSafeLocalOutputDir, sanitizeJobName } from './policy.js';
import { listSmokeSeenProfileIds, resolveEngineSmokeSupport, runPreAcquirePreflight } from './preflight.js';
import { redactSecretText } from './preflightAuth.js';
import { INTERNAL_SMOKE_PROBE_ID_KEY, type TrainerPreflightRunMetrics } from './preflightTypes.js';
import { executeTrainPipeline } from './trainLaunch.js';
import { evaluateTrainingEstimate, resolveGpuVramGb, StartTrainPayloadSchema, type StartTrainPayload } from './validator.js';

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_EXTRA_KEYS: ReadonlySet<string> = new Set([
  'qtype', 'resumeCheckpointPath', 'disableSampling', 'cacheTextEmbeddings',
  INTERNAL_RESUME_FINGERPRINT_KEY, 'resumeInputFingerprint', INTERNAL_SMOKE_PROBE_ID_KEY,
]);

export const normCasePath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
export const isInsideRootDir = (rootReal: string, targetReal: string): boolean => {
  const rel = path.relative(normCasePath(rootReal), normCasePath(targetReal));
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

export function mergeStartConfigForEstimate(payload: StartTrainPayload): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload.extraConfig)) {
    if (!FORBIDDEN_KEYS.has(k) && k !== INTERNAL_SMOKE_PROBE_ID_KEY) merged[k] = v;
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
  for (const [k, v] of fields) if (v !== undefined) merged[k] = v;
  return merged;
}

export function buildEngineExtraConfig(resolvedConfig: Record<string, unknown>, payload: StartTrainPayload): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload.extraConfig)) {
    if (!FORBIDDEN_KEYS.has(k) && !STRIPPED_EXTRA_KEYS.has(k)) extra[k] = v;
  }
  for (const k of ['optimizer', 'scheduler', 'dtype', 'quantize', 'quantizeMode', 'gradientCheckpointing', 'sampleEvery', 'samplePrompts', 'noiseScheduler', 'quantizeTe']) {
    if (resolvedConfig[k] !== undefined) extra[k] = resolvedConfig[k];
  }
  if (resolvedConfig.seed !== undefined) extra.seed = resolvedConfig.seed;
  else delete extra.seed;
  const explicitModel = typeof resolvedConfig.modelNameOrPath === 'string' ? resolvedConfig.modelNameOrPath.trim() : '';
  if (explicitModel) extra.modelNameOrPath = explicitModel;
  else delete extra.modelNameOrPath;
  if (payload.useCloudCache !== undefined) extra.useCloudCache = payload.useCloudCache;
  if (payload.preferMirror !== undefined) extra.preferMirror = payload.preferMirror;
  for (const k of STRIPPED_EXTRA_KEYS) delete extra[k];
  return extra;
}

async function resolveDataset(
  ctx: PluginContext, datasetId: string, datasetProviderId?: string,
): Promise<{ dataset: DatasetRecord; provider: DatasetProvider } | null> {
  const providers = datasetProviderId
    ? [ctx.registry.getDatasetProvider(datasetProviderId)].filter((p): p is DatasetProvider => Boolean(p))
    : ctx.registry.listDatasetProviders();
  for (const dp of providers) {
    const found = await dp.getDataset(datasetId).catch(() => null);
    if (found) return { dataset: found, provider: dp };
  }
  return null;
}

function hasActiveControl(ctx: PluginContext, controls: Map<string, ActiveRunControl>): boolean {
  for (const [id, ctrl] of controls) {
    if (ctrl.pluginDisposing) continue;
    const rec = ctx.runs.getRun(id);
    if (!rec || !isTerminalRunStatus(rec.status)) return true;
  }
  return false;
}

export function registerTrainRoutes(
  ctx: PluginContext, controls: Map<string, ActiveRunControl>,
  cleanupControl: (runId: string) => void, getLocalOutputRoot: () => string,
): void {
  let startInFlight = false;
  ctx.registerRoute({
    method: 'POST', path: '/start',
    handler: async (req) => {
      const parsed = StartTrainPayloadSchema.safeParse(req.body);
      if (!parsed.success) return { status: 400, body: { ok: false, error: parsed.error } };
      const body = parsed.data;
      delete body.extraConfig[INTERNAL_SMOKE_PROBE_ID_KEY];
      const extraErr = validateStartExtraConfig(body);
      if (extraErr) return { status: 400, body: { ok: false, error: extraErr } };
      if (startInFlight || hasActiveControl(ctx, controls)) {
        return { status: 409, body: { ok: false, error: '当前已有训练任务正在启动或运行中，请勿重复启动' } };
      }
      startInFlight = true;
      try {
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

        let effectiveHardware: GpuTier = body.hardware;
        let reusedGpuName: string | undefined;
        if (body.reuseSession && typeof provider.getOverview === 'function') {
          try {
            const live = (await provider.getOverview({ bypassCache: false })).sessions.find((s) => s.name === body.reuseSession);
            if (live) {
              if ((VALID_GPU_TIERS as readonly string[]).includes(live.hardware)) effectiveHardware = live.hardware as GpuTier;
              reusedGpuName = live.gpuName;
            }
          } catch { /* fallback to requested hardware */ }
        }

        const tierCapGb = resolveGpuVramGb(effectiveHardware, { highMem: body.highMem });
        const cappedGpuVramGb = body.gpuVramGb !== undefined && body.gpuVramGb < tierCapGb ? body.gpuVramGb : tierCapGb;
        const estimateCfg = mergeStartConfigForEstimate(body);
        const estimate = evaluateTrainingEstimate({
          engine, profile: profileResolved.profile, hardware: effectiveHardware,
          gpuVramGb: cappedGpuVramGb, highMem: body.highMem, config: estimateCfg,
        });
        const smokeSupport = resolveEngineSmokeSupport(engine, { profile: profileResolved.profile, extraConfig: estimateCfg });
        const effectiveEnableSmokeTest = body.enableSmokeTest !== undefined
          ? body.enableSmokeTest
          : (smokeSupport.supportsOneStepSmoke ? !listSmokeSeenProfileIds(ctx.dataDir).includes(profileResolved.profile.id) : false);

        const localOutputRoot = getLocalOutputRoot();
        const preReport = await runPreAcquirePreflight({
          ctx, engine, profile: profileResolved.profile, dataset, datasetId: body.datasetId,
          datasetProviderId: body.datasetProviderId, datasetProvider: dsProvider, datasetHealth: dsHealth,
          hardware: effectiveHardware, gpuVramGb: cappedGpuVramGb, highMem: body.highMem,
          config: estimateCfg, estimate, localOutputDir: localOutputRoot,
          preferMirror: body.preferMirror, enableSmokeTest: effectiveEnableSmokeTest, signal: req.signal,
        });
        if (!preReport.ok) {
          const block = preReport.blockingCheck ?? preReport.checks.find((c) => !c.ok || c.severity === 'error') ?? null;
          return {
            status: 400,
            body: {
              ok: false, error: block?.detail || '启动前预检未通过', preflightReport: preReport,
              ...(block?.action ? { action: block.action } : {}), conflicts: estimate.conflicts, estimate,
              ...(preReport.autoFixPatch ? { autoFixPatch: preReport.autoFixPatch } : {}),
            },
          };
        }
        const blockingError = estimate.conflicts.find((c) => c.severity === 'error');
        if (blockingError) return { status: 400, body: { ok: false, error: blockingError.message, preflightReport: preReport, conflicts: estimate.conflicts, estimate } };
        if (req.signal?.aborted) return { status: 400, body: { ok: false, error: '启动请求已取消' } };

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
        const remoteDatasetDir = `${remoteRunDir}/dataset`, remoteOutputDir = `${remoteRunDir}/output`, remoteSecretsPath = `${remoteRunDir}/secrets.env`;
        const driveSubdir = (body.driveSubdir || 'ai-toolkit').replace(/[^a-zA-Z0-9_-]/g, '_');
        const driveOutputDir = effectiveUseDrive ? `/content/drive/MyDrive/${driveSubdir}/output/${buildIsolatedOutputSegment(safeJobName, runId)}` : undefined;

        let localOutputDir: string;
        let run: RunRecord;
        let ctrl: ActiveRunControl;
        try {
          localOutputDir = resolveIsolatedLocalOutputDir(localOutputRoot, safeJobName, runId);
          const initialMetrics: TrainerPreflightRunMetrics = { preflightOk: true, preflightReport: preReport, message: '启动前预检通过，正在准备抢占云端 GPU...' };
          run = ctx.runs.createRun({
            id: runId, pluginId: ctx.pluginId, kind: 'train', title: safeJobName, status: 'preflight',
            providerId: provider.id, engineId: engine.id, session: null, remoteRunDir,
            config: {
              ...effectiveBody, ...rc, extraConfig, useDrive: effectiveUseDrive, jobName: safeJobName,
              localOutputDir, driveOutputDir, autoStopOnFinish: effectiveAutoStop, enableSmokeTest: effectiveEnableSmokeTest,
              ...(resumeFingerprint ? { [INTERNAL_RESUME_FINGERPRINT_KEY]: resumeFingerprint } : {}),
            },
            metrics: initialMetrics, autoStop: effectiveAutoStop,
          });
          for (const chk of preReport.checks) if (chk.severity === 'warning') ctx.runs.appendLog(runId, 'warn', `[预检警告] ${chk.label}：${chk.detail}`);
          ctrl = {
            runId, abort: new AbortController(), cancelled: false, stopSessionRequested: false,
            provider, engine, remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath,
            driveOutputDir, localOutputDir, profileId: profileResolved.profile.id, sampleDedupeSet: new Set<string>(),
            ...(resumeFingerprint ? { resumeInputFingerprint: resumeFingerprint } : {}),
          };
          controls.set(runId, ctrl);
        } catch (err) {
          grabLock.dispose();
          return { status: 400, body: { ok: false, error: redactSecretText(err instanceof Error ? err.message : String(err)) } };
        }

        void executeTrainPipeline({
          ctx, run, ctrl, grabLock, cleanupControl, provider, engine, profile: profileResolved.profile,
          profileId: profileResolved.profile.id, dataset, body: effectiveBody, resolvedConfig: rc, extraConfig,
          safeJobName, remoteRunDir, remoteDatasetDir, remoteOutputDir, remoteSecretsPath, effectiveUseDrive,
          driveSubdir, driveOutputDir, localOutputDir, resumePath, protectedG4, preReport,
          enableSmokeTest: effectiveEnableSmokeTest,
        });
        return { body: { ok: true, run, estimate, preflightReport: preReport } };
      } finally {
        startInFlight = false;
      }
    },
  });
}
