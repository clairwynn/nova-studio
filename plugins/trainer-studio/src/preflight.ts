import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  VALID_GPU_TIERS,
  type ComputeProvider, type ComputeSession, type DatasetProvider, type DatasetRecord,
  type GpuTier, type ModelProfile, type PluginContext, type RemoteTrainContext,
  type StorageCloudProvider, type TrainingEngine, type TrainJobSpec,
} from '@stelaxis/plugin-sdk';
import { readDatasetHealth, resolveEngineProfile, type DatasetHealthSummary } from './datasetHealth.js';
import { CONTROL_CHAR_RE, validateStartExtraConfig, validateStartTopLevelFields } from './fieldGuards.js';
import { checkTokenAccessPreflight, DEFAULT_SOURCE_CHECK_TIMEOUT_MS, redactSecretText } from './preflightAuth.js';
import { checkDatasetPreflight } from './preflightDataset.js';
import { checkLocalDiskPreflight, checkRemoteDiskPreflight, computeRequiredRemoteDiskBytes } from './preflightDisk.js';
import { INTERNAL_SMOKE_PROBE_ID_KEY, type PreflightActionHint, type TrainerPreflightCheckItem, type TrainerPreflightReport } from './preflightTypes.js';
import { checkVramPreflight, probeRemoteGpuVramGb } from './preflightVram.js';
import { cleanSafeRecord, isPlainRecord, parseSamplePrompts, parseSeedInput, resolveGpuVramGb, toFiniteNum } from './requestSchemas.js';
import { evaluateTrainingEstimate, type EstimateResult } from './validator.js';
import { parseTrainingDatasetInput } from './trainingDatasetInput.js';
import { parseTrainingFavoriteInput } from './trainingFavoriteInput.js';
import { resolveTrainingDataset } from './trainingDataset.js';
import { CHANGED_TRAINING_FAVORITE, isTrainingModelSourceActive, isTrainingModelSourceStillBound, registerTrainingFavoritePreview, resolveTrainingModelSource, type TrainingModelSource } from './trainingModelSource.js';

const SMOKE_SEEN_FILENAME = 'smoke-seen-profiles.json';
export const SMOKE_UNSUPPORTED_CODE = 'SMOKE_UNSUPPORTED';
export const DISABLE_SMOKE_ACTION: Readonly<PreflightActionHint> = Object.freeze({ kind: 'disable_smoke', label: '关闭冒烟并重试' });
const GPU_TIER_SET: ReadonlySet<string> = new Set(VALID_GPU_TIERS);
const VRAM_CONFLICT_IDS: ReadonlySet<string> = new Set(['vram-hardware-insufficient', 'vram-budget-exceeded', 'vram-budget-warning']);
const UNSUPPORTED_CAP_ENV_RE = /\bSTELAXIS_SMOKE_CAPABILITY\s*=\s*['"]?unsupported['"]?/i;
const UNSUPPORTED_JSON_REC_RE = /["']kind["']\s*:\s*["']unsupported["']|["']status["']\s*:\s*["']unsupported["']/i;
const ONE_STEP_MARKER_RE = /["']kind["']\s*:\s*["']one_step_train["']|\bSTELAXIS_SMOKE_CAPABILITY\s*=\s*['"]?one_step_train['"]?/i;
const SCRIPT_REASON_RE = /["']reason["']\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/;
const TOP_CONFIG_KEYS: readonly string[] = [
  'steps', 'learningRate', 'loraRank', 'resolution', 'batchSize', 'gradAccum', 'saveEvery',
  'optimizer', 'scheduler', 'dtype', 'seed', 'quantizeMode', 'quantize', 'cacheTextEmbeddings',
  'gradientCheckpointing', 'disableSampling', 'sampleEvery', 'samplePrompts', 'resumeCheckpointPath', 'modelNameOrPath',
];

export interface EngineSmokeSupportResult { supportsOneStepSmoke: boolean; reason?: string; }
interface SmokeCapableEngine extends TrainingEngine {
  readonly supportsOneStepSmoke?: boolean; readonly smokeCapability?: string; readonly smokeUnsupportedReason?: string;
  supportsOneStepSmokeForSpec?(spec?: TrainJobSpec): boolean;
}

export interface PreAcquirePreflightOptions {
  ctx: PluginContext; engine: TrainingEngine; profile: ModelProfile;
  dataset?: DatasetRecord | null; datasetId?: string; datasetProviderId?: string;
  datasetProvider?: DatasetProvider | null; datasetHealth?: DatasetHealthSummary | null;
  datasetError?: string; modelSource?: TrainingModelSource;
  hardware: GpuTier; gpuVramGb?: number; highMem?: boolean;
  config?: Record<string, unknown>; estimate?: EstimateResult; localOutputDir?: string;
  storageProvider?: StorageCloudProvider | null; preferMirror?: boolean; enableSmokeTest?: boolean;
  hfToken?: string; civitaiToken?: string; sourceCheckTimeoutMs?: number; signal?: AbortSignal;
}

export interface PostAcquirePreflightOptions {
  provider: ComputeProvider; session: ComputeSession; engine: TrainingEngine; profile: ModelProfile;
  hardware: GpuTier; highMem?: boolean; config?: Record<string, unknown>;
  remoteDir?: string; localFreeBytes?: number; signal?: AbortSignal;
}

const readNumMetric = (check: TrainerPreflightCheckItem, keys: readonly string[]): number | undefined => {
  for (const k of keys) { const v = check.metrics?.[k]; if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v; }
  return undefined;
};

function extractScriptReason(script: string): string | undefined {
  const m = script.match(SCRIPT_REASON_RE);
  if (!m?.[1]) return undefined;
  try {
    const raw = m[1].startsWith('"') ? JSON.parse(m[1]) : m[1].slice(1, -1);
    if (typeof raw === 'string' && raw.trim()) return redactSecretText(raw.trim());
  } catch { /* ignore */ }
  return undefined;
}

export function resolveEngineSmokeSupport(
  engine: TrainingEngine, opts?: { profile?: ModelProfile | null; recipeId?: string; extraConfig?: Record<string, unknown> },
): EngineSmokeSupportResult {
  const capEng = engine as SmokeCapableEngine;
  const fallback = capEng.smokeUnsupportedReason?.trim() || `当前引擎「${engine.displayName}」或自定义脚本不支持受控 1 步冒烟探测，请关闭 1 步冒烟后直接启动训练`;
  if (typeof engine.buildSmokeTestScript !== 'function') return { supportsOneStepSmoke: false, reason: fallback };
  const probeRunId = 'smoke-capability-probe', probeRunDir = `/content/runs/${probeRunId}`;
  const probeCtx: RemoteTrainContext = {
    runId: probeRunId, remoteRunDir: probeRunDir, remoteDatasetDir: `${probeRunDir}/dataset`,
    remoteOutputDir: `${probeRunDir}/output`, remoteSecretsPath: `${probeRunDir}/smoke_secrets.env`,
  };
  const probeExtra = cleanSafeRecord(opts?.extraConfig);
  delete probeExtra[INTERNAL_SMOKE_PROBE_ID_KEY];
  const p = opts?.profile;
  const probeSpec: TrainJobSpec = {
    runId: probeRunId, jobName: 'capability_probe', engineId: engine.id, recipeId: p?.id || opts?.recipeId || 'default',
    datasetId: 'capability_probe_dataset', datasetName: 'capability_probe_dataset', datasetRemotePath: probeCtx.remoteDatasetDir,
    triggerWord: '', steps: p?.defaults.steps ?? 100, learningRate: p?.defaults.learningRate ?? 1e-4,
    loraRank: p?.defaults.loraRank ?? 16, batchSize: p?.defaults.batchSize ?? 1, gradAccum: p?.defaults.gradAccum ?? 1,
    saveEvery: p?.defaults.saveEvery ?? 100, resolution: p?.defaults.resolution ?? 1024, disableSampling: true,
    cacheTextEmbeddings: Boolean(p?.defaults.cacheTextEmbeddings), extraConfig: probeExtra,
  };
  let dynCap: boolean | undefined;
  if (typeof capEng.supportsOneStepSmokeForSpec === 'function') {
    try { dynCap = Boolean(capEng.supportsOneStepSmokeForSpec(probeSpec)); } catch { dynCap = false; }
  }
  let script = '';
  try { script = engine.buildSmokeTestScript(probeSpec, probeCtx); } catch { return { supportsOneStepSmoke: false, reason: fallback }; }
  if (typeof script !== 'string' || !script.trim()) return { supportsOneStepSmoke: false, reason: fallback };
  const hasOneStep = ONE_STEP_MARKER_RE.test(script);
  if (UNSUPPORTED_CAP_ENV_RE.test(script) || (UNSUPPORTED_JSON_REC_RE.test(script) && !hasOneStep)) {
    return { supportsOneStepSmoke: false, reason: extractScriptReason(script) || fallback };
  }
  if (dynCap === false && !hasOneStep) return { supportsOneStepSmoke: false, reason: extractScriptReason(script) || fallback };
  if ((capEng.supportsOneStepSmoke === false || capEng.smokeCapability === 'unsupported') && dynCap !== true && !hasOneStep) {
    return { supportsOneStepSmoke: false, reason: fallback };
  }
  return { supportsOneStepSmoke: true };
}

function collectAutoFixPatch(checks: readonly TrainerPreflightCheckItem[], blocking: TrainerPreflightCheckItem | null, fallback?: Record<string, unknown>): Record<string, unknown> | undefined {
  const merged: Record<string, unknown> = {};
  for (const c of checks) if ((!c.ok || c.severity === 'error') && c.action?.autoFixPatch) Object.assign(merged, c.action.autoFixPatch);
  if (blocking?.action?.autoFixPatch) Object.assign(merged, blocking.action.autoFixPatch);
  if (Object.keys(merged).length === 0 && blocking && fallback && Object.keys(fallback).length > 0) Object.assign(merged, fallback);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function finalizeReport(
  phase: 'pre_acquire' | 'post_acquire', checks: TrainerPreflightCheckItem[], secrets: readonly (string | undefined)[],
  profile: ModelProfile, estimatedVramGb: number, availableVramGb: number,
  fallbackVramPatch?: Record<string, unknown>, localFreeBytes?: number, remoteFreeBytes?: number,
): TrainerPreflightReport {
  const safeChecks = checks.map((c) => ({ ...c, detail: redactSecretText(c.detail, secrets) }));
  const blockingCheck = safeChecks.find((c) => !c.ok || c.severity === 'error') ?? null;
  const { assetBytesTotal, requiredBytes: requiredRemoteBytes } = computeRequiredRemoteDiskBytes(profile.assets);
  const autoFixPatch = collectAutoFixPatch(safeChecks, blockingCheck, blockingCheck?.id === 'vram' ? fallbackVramPatch : undefined);
  return {
    ok: blockingCheck === null, phase, estimatedVramGb, availableVramGb, checks: safeChecks, blockingCheck,
    ...(autoFixPatch ? { autoFixPatch } : {}), assetBytesTotal, checkedAt: Date.now(),
    diskSummary: { ...(localFreeBytes !== undefined ? { localFreeBytes } : {}), ...(remoteFreeBytes !== undefined ? { remoteFreeBytes } : {}), requiredRemoteBytes },
  };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try { fs.renameSync(tmp, filePath); } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}

export function listSmokeSeenProfileIds(dataDir: string): string[] {
  const filePath = path.join(dataDir, SMOKE_SEEN_FILENAME);
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return [];
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    const arr = Array.isArray(raw) ? raw : isPlainRecord(raw) && Array.isArray(raw.profileIds) ? raw.profileIds : [];
    const seen = new Set<string>();
    for (const item of arr) if (typeof item === 'string' && item.trim() && !CONTROL_CHAR_RE.test(item)) seen.add(item.trim());
    return Array.from(seen);
  } catch { return []; }
}

export function markProfileSmokeSeen(dataDir: string, profileId: string): string[] {
  const cleanId = profileId.trim(), current = listSmokeSeenProfileIds(dataDir);
  if (!cleanId || CONTROL_CHAR_RE.test(cleanId) || current.includes(cleanId)) return current;
  const next = [...current, cleanId];
  writeJsonAtomic(path.join(dataDir, SMOKE_SEEN_FILENAME), next);
  return next;
}

export async function runPreAcquirePreflight(opts: PreAcquirePreflightOptions): Promise<TrainerPreflightReport> {
  const hfToken = (opts.hfToken ?? opts.ctx.settings.getCore<string>('hfToken', '')).trim();
  const civitaiToken = (opts.civitaiToken ?? opts.ctx.settings.getCore<string>('civitaiToken', '')).trim();
  const storageProvider = opts.modelSource?.favorite
    ? isTrainingModelSourceActive(opts.ctx, opts.modelSource) ? opts.modelSource.storageProvider ?? null : null
    : opts.storageProvider !== undefined ? opts.storageProvider : opts.ctx.registry.getStorageProvider();
  let dataset = opts.dataset ?? null, datasetProvider = opts.datasetProvider ?? null;
  let resolvedHealth = opts.datasetHealth;
  if (!dataset && opts.dataset === undefined && opts.datasetId?.trim()) {
    const resolvedDs = await resolveTrainingDataset(opts.ctx, { datasetId: opts.datasetId, datasetProviderId: opts.datasetProviderId });
    if ('dataset' in resolvedDs) {
      dataset = resolvedDs.dataset; datasetProvider = resolvedDs.provider;
      if (resolvedHealth === undefined) resolvedHealth = resolvedDs.health;
    }
  }
  const datasetHealth = resolvedHealth !== undefined ? resolvedHealth : dataset && datasetProvider ? await readDatasetHealth(datasetProvider, dataset.id) : null;
  const cfgOutDir = opts.ctx.settings.getCore<string>('outputDir', '').trim();
  const localDir = opts.localOutputDir || (cfgOutDir ? path.resolve(cfgOutDir) : path.join(opts.ctx.appDataRoot, 'output'));
  const vramRes = checkVramPreflight({
    engine: opts.engine, profile: opts.profile, hardware: opts.hardware, gpuVramGb: opts.gpuVramGb ?? opts.estimate?.gpuVramGb,
    highMem: opts.highMem, config: opts.config, estimate: opts.estimate, phase: 'pre_acquire',
  });
  const tokenCheck = await checkTokenAccessPreflight({
    profile: opts.profile, selectedAsset: opts.modelSource?.favorite?.asset,
    storageProvider, ctx: opts.ctx, hfToken: hfToken || undefined, civitaiToken: civitaiToken || undefined,
    preferMirror: opts.preferMirror, timeoutMs: opts.sourceCheckTimeoutMs ?? DEFAULT_SOURCE_CHECK_TIMEOUT_MS, signal: opts.signal,
  });
  const datasetCheck = await checkDatasetPreflight({ dataset, datasetProvider, datasetId: opts.datasetId, health: datasetHealth, datasetRoute: datasetProvider ? `/p/${datasetProvider.id}` : undefined });
  if (opts.datasetError && !datasetCheck.ok) datasetCheck.detail = opts.datasetError;
  const localDiskCheck = checkLocalDiskPreflight(localDir);
  const checks: TrainerPreflightCheckItem[] = [tokenCheck, datasetCheck, vramRes.check, localDiskCheck];
  if (opts.enableSmokeTest === true) {
    const smokeSupport = resolveEngineSmokeSupport(opts.engine, { profile: opts.profile, extraConfig: opts.config });
    if (!smokeSupport.supportsOneStepSmoke) {
      checks.push({
        id: 'smoke', phase: 'pre_acquire', code: SMOKE_UNSUPPORTED_CODE, label: '1 步冒烟探测', ok: false, severity: 'error',
        detail: smokeSupport.reason || `当前引擎「${opts.engine.displayName}」或自定义模板不支持受控 1 步冒烟探测，请关闭 1 步冒烟后直接启动训练`,
        action: { ...DISABLE_SMOKE_ACTION },
      });
    }
  }
  const profileRuleIds = new Set(opts.profile.conflictRules.map((r) => r.id));
  for (const c of vramRes.estimate.conflicts) {
    if (c.severity !== 'error' || VRAM_CONFLICT_IDS.has(c.id) || profileRuleIds.has(c.id) || checks.some((x) => x.code === c.id)) continue;
    checks.push({ id: 'vram', phase: 'pre_acquire', code: c.id, label: '训练参数校验', ok: false, severity: 'error', detail: c.message, ...(c.autoFixPatch ? { action: { kind: 'apply_autofix', label: '自动应用推荐修复', autoFixPatch: c.autoFixPatch } } : {}) });
  }
  if (opts.modelSource?.favorite && !await isTrainingModelSourceStillBound(opts.ctx, opts.modelSource)) {
    checks.unshift({ id: 'token', phase: 'pre_acquire', code: 'MODEL_SOURCE_CHANGED', label: '收藏模型', ok: false, severity: 'error', detail: CHANGED_TRAINING_FAVORITE });
  }
  return finalizeReport('pre_acquire', checks, [hfToken, civitaiToken], opts.profile, vramRes.estimatedVramGb, vramRes.availableVramGb, vramRes.autoFixPatch ?? vramRes.estimate.autoFixPatch, readNumMetric(localDiskCheck, ['localFreeBytes', 'freeBytes', 'availableBytes']));
}

export async function runPostAcquirePreflight(opts: PostAcquirePreflightOptions): Promise<TrainerPreflightReport> {
  const effectiveHardware: GpuTier = GPU_TIER_SET.has(opts.session.hardware) ? (opts.session.hardware as GpuTier) : opts.hardware;
  const highMem = opts.highMem ?? opts.session.highMem;
  const measuredVramGb = await probeRemoteGpuVramGb(opts.provider, opts.session, opts.signal);
  const availableVramGb = measuredVramGb !== undefined && measuredVramGb > 0 ? measuredVramGb : resolveGpuVramGb(effectiveHardware, { highMem });
  const vramRes = checkVramPreflight({ engine: opts.engine, profile: opts.profile, hardware: effectiveHardware, gpuVramGb: availableVramGb, highMem, config: opts.config, phase: 'post_acquire', vramSource: measuredVramGb !== undefined ? 'nvidia-smi' : 'tier' });
  const remoteDiskCheck = await checkRemoteDiskPreflight({ provider: opts.provider, session: opts.session, assets: opts.profile.assets, remoteDir: opts.remoteDir ?? '/content', signal: opts.signal });
  return finalizeReport('post_acquire', [vramRes.check, remoteDiskCheck], [], opts.profile, vramRes.estimatedVramGb, vramRes.availableVramGb, vramRes.autoFixPatch ?? vramRes.estimate.autoFixPatch, opts.localFreeBytes, readNumMetric(remoteDiskCheck, ['remoteFreeBytes', 'freeBytes', 'availableBytes']));
}

function validatePreflightBody(raw: unknown): { ok: true; body: Record<string, unknown>; engineId: string; profileId: string; hardware: GpuTier; reqVram?: number } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) return { ok: false, error: '预检请求体必须为 JSON 对象' };
  const engineId = typeof raw.engineId === 'string' ? raw.engineId.trim() : '';
  const profileId = typeof raw.profileId === 'string' && raw.profileId.trim() ? raw.profileId.trim() : typeof raw.recipeId === 'string' && raw.recipeId.trim() ? raw.recipeId.trim() : '';
  const hw = typeof raw.hardware === 'string' && raw.hardware.trim() ? raw.hardware.trim() : 'L4';
  if (!engineId) return { ok: false, error: '缺少必填参数 engineId' };
  if (!profileId) return { ok: false, error: '缺少必填参数 profileId / recipeId' };
  if (!GPU_TIER_SET.has(hw)) return { ok: false, error: redactSecretText(`不支持的显卡档位：${hw}`) };
  if (raw.enableSmokeTest !== undefined && typeof raw.enableSmokeTest !== 'boolean') return { ok: false, error: '参数 enableSmokeTest 必须为布尔值' };
  if (raw.config !== undefined && !isPlainRecord(raw.config)) return { ok: false, error: 'config 必须为对象' };
  if (raw.extraConfig !== undefined && !isPlainRecord(raw.extraConfig)) return { ok: false, error: 'extraConfig 必须为对象' };
  const topErr = validateStartTopLevelFields(raw);
  if (topErr) return { ok: false, error: redactSecretText(topErr) };
  const parsedSeed = parseSeedInput(raw.seed);
  if (parsedSeed.status === 'invalid') return { ok: false, error: '随机种子 seed 需为 0–2147483647 之间的整数' };
  if (isPlainRecord(raw.extraConfig)) {
    const b = (k: string): boolean | undefined => (typeof raw[k] === 'boolean' ? (raw[k] as boolean) : undefined);
    const s = (k: string): string | undefined => (typeof raw[k] === 'string' ? (raw[k] as string).trim() : undefined);
    const extraErr = validateStartExtraConfig({
      seed: parsedSeed.status === 'valid' ? parsedSeed.value : undefined, quantize: b('quantize'), quantizeMode: s('quantizeMode'),
      cacheTextEmbeddings: b('cacheTextEmbeddings'), gradientCheckpointing: b('gradientCheckpointing'),
      disableSampling: b('disableSampling'), resumeCheckpointPath: s('resumeCheckpointPath'), extraConfig: cleanSafeRecord(raw.extraConfig),
    });
    if (extraErr) return { ok: false, error: redactSecretText(extraErr) };
  }
  const hasVram = raw.gpuVramGb !== undefined && raw.gpuVramGb !== null && raw.gpuVramGb !== '';
  const reqVram = hasVram ? toFiniteNum(raw.gpuVramGb) : undefined;
  if (hasVram && (!reqVram || reqVram <= 0)) return { ok: false, error: 'gpuVramGb 必须为正数' };
  return { ok: true, body: raw, engineId, profileId, hardware: hw as GpuTier, reqVram };
}

export function registerPreflightRoutes(ctx: PluginContext, getLocalOutputRoot: () => string): void {
  registerTrainingFavoritePreview(ctx);
  ctx.registerRoute({
    method: 'POST', path: '/preflight',
    handler: async (req) => {
      const parsed = validatePreflightBody(req.body);
      if (!parsed.ok) return { status: 400, body: { ok: false, error: parsed.error } };
      const { body, engineId, profileId, reqVram } = parsed;
      const engine = ctx.registry.getTrainingEngine(engineId);
      if (!engine) return { status: 404, body: { ok: false, error: redactSecretText(`找不到或未启用训练器引擎：${engineId}`) } };
      const resolved = await resolveEngineProfile(engine, profileId);
      if (!resolved) return { status: 404, body: { ok: false, error: redactSecretText(`找不到训练模型画像或配方：${profileId}`) } };
      const dataset = parseTrainingDatasetInput(body, false);
      if (!dataset.success) return { status: 400, body: { ok: false, error: dataset.error } };
      const favorite = parseTrainingFavoriteInput(body);
      if (!favorite.success) return { status: 400, body: { ok: false, error: favorite.error } };
      const modelSource = await resolveTrainingModelSource(ctx, engine, resolved.profile, favorite.data.storageFavorite, favorite.data.storageFavoriteIdentity);
      if (!modelSource.ok) return { status: 400, body: modelSource };
      const dsResult = await resolveTrainingDataset(ctx, dataset.data);
      const dsResolved = 'dataset' in dsResult ? dsResult : null;
      let effectiveHardware = parsed.hardware;
      const reuseSession = typeof body.reuseSession === 'string' ? body.reuseSession.trim() : '';
      const provider = ctx.registry.getComputeProvider(typeof body.providerId === 'string' ? body.providerId.trim() || undefined : undefined);
      if (reuseSession && provider && typeof provider.getOverview === 'function') {
        try { const live = (await provider.getOverview({ bypassCache: false })).sessions.find((s) => s.name === reuseSession); if (live && GPU_TIER_SET.has(live.hardware)) effectiveHardware = live.hardware as GpuTier; } catch { /* fallback */ }
      }
      const highMem = typeof body.highMem === 'boolean' ? body.highMem : undefined;
      const tierCapGb = resolveGpuVramGb(effectiveHardware, { highMem });
      const cappedVramGb = reqVram !== undefined && reqVram < tierCapGb ? reqVram : tierCapGb;
      const config: Record<string, unknown> = { ...(isPlainRecord(body.config) ? cleanSafeRecord(body.config) : {}), ...(isPlainRecord(body.extraConfig) ? cleanSafeRecord(body.extraConfig) : {}) };
      delete config[INTERNAL_SMOKE_PROBE_ID_KEY];
      for (const k of TOP_CONFIG_KEYS) if (body[k] !== undefined) config[k] = k === 'samplePrompts' ? parseSamplePrompts(body[k]) : body[k];
      if (modelSource.favorite) { delete config.modelNameOrPath; delete config.resolvedAssetPaths; }
      const estimate = evaluateTrainingEstimate({ engine, profile: modelSource.profile, hardware: effectiveHardware, gpuVramGb: cappedVramGb, highMem, config });
      const report = await runPreAcquirePreflight({
        ctx, engine, profile: modelSource.profile, modelSource, dataset: dsResolved?.dataset ?? null, datasetId: dataset.data.datasetId || undefined,
        datasetProvider: dsResolved?.provider ?? null, datasetHealth: dsResolved?.health ?? null, hardware: effectiveHardware,
        ...(dataset.data.localDatasetPath && 'error' in dsResult ? { datasetError: dsResult.error } : {}),
        gpuVramGb: cappedVramGb, highMem, config, estimate, localOutputDir: getLocalOutputRoot(),
        preferMirror: typeof body.preferMirror === 'boolean' ? body.preferMirror : undefined,
        enableSmokeTest: typeof body.enableSmokeTest === 'boolean' ? body.enableSmokeTest : undefined, signal: req.signal,
      });
      return { body: { ok: true, report, estimate } };
    },
  });
}
