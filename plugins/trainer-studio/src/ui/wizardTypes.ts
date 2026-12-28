import type { GpuTier, ModelProfile, ModelProfileDtype, TrainingRecipe } from '@stelaxis/plugin-sdk';
import {
  MANAGED_ADVANCED_FIELD_KEYS, resolveDefaultEnableSmokeTest, resolveSmokeSupportInfo,
  type BuildStartTrainOptions, type EstimateTrainRequest, type StartTrainRequest,
  type UserTrainingPreset, type WizardFormState,
} from './wizardModels.js';

export * from './wizardModels.js';

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype', '__stelaxisSmokeProbeId']);
const PROTECTED_KEYS: ReadonlySet<string> = new Set([
  'jobName', 'triggerWord', 'datasetId', 'datasetProviderId', 'engineId', 'profileId', 'recipeId', 'providerId', 'reuseSession',
]);
const GPU_SET: ReadonlySet<string> = new Set(['T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1', 'CPU']);
const DTYPE_SET: ReadonlySet<string> = new Set(['bf16', 'fp16', 'fp32']);

const posInt = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.round(v) : fb);
const posNum = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb);
const nonEmpty = (v: unknown, fb: string): string => (typeof v === 'string' && v.trim() ? v.trim() : fb);
const pickDtype = (v: unknown, fb: ModelProfileDtype): ModelProfileDtype =>
  typeof v === 'string' && DTYPE_SET.has(v) ? (v as ModelProfileDtype) : fb;
const toPrompts = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean) : [];

function cleanExtra(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!FORBIDDEN_KEYS.has(k) && !MANAGED_ADVANCED_FIELD_KEYS.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export function createDefaultWizardState(overrides: Partial<WizardFormState> = {}): WizardFormState {
  return {
    datasetId: '', datasetProviderId: '', engineId: '', profileId: '', recipeId: '',
    jobName: 'stelaxis_lora_v1', triggerWord: '', steps: 2000, loraRank: 32, learningRate: 0.0001, resolution: 1024,
    batchSize: 1, gradAccum: 4, optimizer: 'adamw8bit', scheduler: 'constant', dtype: 'bf16', seed: null,
    quantizeMode: 'qfloat8', cacheTextEmbeddings: false, gradientCheckpointing: true,
    saveEvery: 250, disableSampling: true, sampleEvery: 500, samplePrompts: [],
    resumeCheckpointPath: '', modelNameOrPath: '', extraConfig: {},
    providerId: '', hardware: 'L4', highMem: false, minVramGb: 0, reuseSession: '',
    retryIntervalSec: 15, maxAttempts: 20, useCloudCache: true, preferMirror: false,
    useDrive: false, driveSubdir: 'ai-toolkit', autoStopOnFinish: true, enableSmokeTest: true,
    ...overrides,
  };
}

export function applyProfileDefaultsRespectingDirty(
  state: WizardFormState,
  profile: ModelProfile & { engineId?: string; supportsOneStepSmoke?: boolean; smokeUnsupportedReason?: string },
  dirtyFields?: ReadonlySet<string> | readonly string[],
  opts?: { smokeSeenProfileIds?: readonly string[]; supportsOneStepSmoke?: boolean },
): WizardFormState {
  const dirty = dirtyFields instanceof Set ? dirtyFields : new Set(dirtyFields ?? []);
  const d = profile.defaults, cap = profile.capabilities;
  const supportsQuantize = cap.supportsQuantize !== false, supportsTeCache = cap.supportsTeCache !== false;
  const supportsGc = cap.supportsGradientCheckpointing !== false, supportsMidSample = cap.supportsMidSampling !== false;
  const supportsResume = cap.supportsResume !== false;
  const keep = <K extends keyof WizardFormState>(k: K, nextVal: WizardFormState[K]): WizardFormState[K] => (dirty.has(k) ? state[k] : nextVal);
  const nextExtra: Record<string, unknown> = {};
  for (const f of profile.advancedFields) {
    if (FORBIDDEN_KEYS.has(f.key) || MANAGED_ADVANCED_FIELD_KEYS.has(f.key)) continue;
    if (f.key === 'quantizeTe' && !supportsQuantize) { nextExtra[f.key] = false; continue; }
    if ((dirty.has(`extraConfig.${f.key}`) || dirty.has(f.key)) && f.key in state.extraConfig) nextExtra[f.key] = state.extraConfig[f.key];
    else if (f.defaultValue !== undefined) nextExtra[f.key] = f.defaultValue;
  }
  const nextQuantizeMode = !supportsQuantize
    ? 'none'
    : dirty.has('quantizeMode') && cap.quantizeModes.includes(state.quantizeMode) ? state.quantizeMode : d.quantizeMode;
  const nextResolution =
    dirty.has('resolution') && (cap.supportedResolutions.length === 0 || cap.supportedResolutions.includes(state.resolution))
      ? state.resolution : d.resolution;
  const engHint = opts?.supportsOneStepSmoke !== undefined ? { supportsOneStepSmoke: opts.supportsOneStepSmoke } : null;
  const supSmoke = resolveSmokeSupportInfo({ engine: engHint, profile, extraConfig: nextExtra }).supported;
  return {
    ...state,
    engineId: typeof profile.engineId === 'string' && profile.engineId ? profile.engineId : state.engineId,
    profileId: profile.id, recipeId: profile.id,
    steps: keep('steps', d.steps), learningRate: keep('learningRate', d.learningRate), loraRank: keep('loraRank', d.loraRank),
    batchSize: keep('batchSize', d.batchSize), gradAccum: keep('gradAccum', d.gradAccum), resolution: nextResolution,
    saveEvery: keep('saveEvery', d.saveEvery), optimizer: keep('optimizer', d.optimizer), scheduler: keep('scheduler', d.scheduler),
    dtype: keep('dtype', d.dtype), quantizeMode: nextQuantizeMode,
    cacheTextEmbeddings: !supportsTeCache ? false : keep('cacheTextEmbeddings', d.cacheTextEmbeddings),
    gradientCheckpointing: !supportsGc ? false : keep('gradientCheckpointing', true),
    disableSampling: !supportsMidSample ? true : keep('disableSampling', d.disableSampling),
    sampleEvery: keep('sampleEvery', d.sampleEvery),
    resumeCheckpointPath: !supportsResume ? '' : state.resumeCheckpointPath,
    modelNameOrPath: keep('modelNameOrPath', ''),
    enableSmokeTest: keep('enableSmokeTest', resolveDefaultEnableSmokeTest(profile.id, opts?.smokeSeenProfileIds, supSmoke)),
    extraConfig: nextExtra,
  };
}

export function applyRecipeDefaultsRespectingDirty(
  state: WizardFormState,
  recipe: TrainingRecipe,
  dirtyFields?: ReadonlySet<string> | readonly string[],
  opts?: { smokeSeenProfileIds?: readonly string[]; supportsOneStepSmoke?: boolean },
): WizardFormState {
  const dirty = dirtyFields instanceof Set ? dirtyFields : new Set(dirtyFields ?? []);
  const c = recipe.defaultConfig;
  const rawQm = typeof c.quantizeMode === 'string' && c.quantizeMode.trim() ? c.quantizeMode.trim() : 'none';
  const recipeQm = rawQm.toLowerCase() !== 'none' && c.quantize !== false ? rawQm : 'none';
  const nextExtra = cleanExtra(c);
  for (const f of recipe.advancedFields) {
    if (FORBIDDEN_KEYS.has(f.key) || MANAGED_ADVANCED_FIELD_KEYS.has(f.key)) continue;
    if ((dirty.has(`extraConfig.${f.key}`) || dirty.has(f.key)) && f.key in state.extraConfig) nextExtra[f.key] = state.extraConfig[f.key];
    else if (f.defaultValue !== undefined && !(f.key in nextExtra)) nextExtra[f.key] = f.defaultValue;
  }
  const engHint = opts?.supportsOneStepSmoke !== undefined ? { supportsOneStepSmoke: opts.supportsOneStepSmoke } : null;
  const supSmoke = resolveSmokeSupportInfo({ engine: engHint, extraConfig: nextExtra }).supported;
  return {
    ...state, engineId: recipe.engineId || state.engineId, profileId: '', recipeId: recipe.id,
    steps: dirty.has('steps') ? state.steps : posInt(c.steps, 1000),
    learningRate: dirty.has('learningRate') ? state.learningRate : posNum(c.learningRate, 1e-4),
    loraRank: dirty.has('loraRank') ? state.loraRank : posInt(c.loraRank, 16),
    batchSize: dirty.has('batchSize') ? state.batchSize : posInt(c.batchSize, 1),
    gradAccum: dirty.has('gradAccum') ? state.gradAccum : posInt(c.gradAccum, 1),
    resolution: dirty.has('resolution') ? state.resolution : posInt(c.resolution, 1024),
    saveEvery: dirty.has('saveEvery') ? state.saveEvery : posInt(c.saveEvery, 250),
    optimizer: dirty.has('optimizer') ? state.optimizer : nonEmpty(c.optimizer, 'adamw8bit'),
    scheduler: dirty.has('scheduler') ? state.scheduler : nonEmpty(c.scheduler, 'constant'),
    dtype: dirty.has('dtype') ? state.dtype : pickDtype(c.dtype, 'bf16'),
    quantizeMode: dirty.has('quantizeMode') ? state.quantizeMode : recipeQm,
    cacheTextEmbeddings: dirty.has('cacheTextEmbeddings') ? state.cacheTextEmbeddings : Boolean(c.cacheTextEmbeddings),
    gradientCheckpointing: dirty.has('gradientCheckpointing') ? state.gradientCheckpointing : (typeof c.gradientCheckpointing === 'boolean' ? c.gradientCheckpointing : true),
    disableSampling: dirty.has('disableSampling') ? state.disableSampling : c.disableSampling !== false,
    sampleEvery: dirty.has('sampleEvery') ? state.sampleEvery : posInt(c.sampleEvery, 500),
    modelNameOrPath: dirty.has('modelNameOrPath') ? state.modelNameOrPath : '',
    enableSmokeTest: dirty.has('enableSmokeTest') ? state.enableSmokeTest : resolveDefaultEnableSmokeTest(recipe.id, opts?.smokeSeenProfileIds, supSmoke),
    extraConfig: nextExtra,
  };
}

export function applyAutoFixPatch(state: WizardFormState, patch: Record<string, unknown> | undefined | null): WizardFormState {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return state;
  const next: WizardFormState = { ...state, extraConfig: cleanExtra(state.extraConfig) };
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(k) || PROTECTED_KEYS.has(k) || v === undefined) continue;
    if (k === 'quantizeMode' && typeof v === 'string' && v.trim()) next.quantizeMode = v.trim();
    else if (k === 'quantize' && v === false && !('quantizeMode' in patch)) next.quantizeMode = 'none';
    else if (k === 'batchSize') next.batchSize = posInt(v, next.batchSize);
    else if (k === 'gradAccum') next.gradAccum = posInt(v, next.gradAccum);
    else if (k === 'resolution') next.resolution = posInt(v, next.resolution);
    else if (k === 'loraRank') next.loraRank = posInt(v, next.loraRank);
    else if (k === 'steps') next.steps = posInt(v, next.steps);
    else if (k === 'learningRate') next.learningRate = posNum(v, next.learningRate);
    else if (k === 'saveEvery') next.saveEvery = posInt(v, next.saveEvery);
    else if (k === 'sampleEvery') next.sampleEvery = posInt(v, next.sampleEvery);
    else if (k === 'cacheTextEmbeddings' && typeof v === 'boolean') next.cacheTextEmbeddings = v;
    else if (k === 'gradientCheckpointing' && typeof v === 'boolean') next.gradientCheckpointing = v;
    else if (k === 'disableSampling' && typeof v === 'boolean') next.disableSampling = v;
    else if (k === 'enableSmokeTest' && typeof v === 'boolean') next.enableSmokeTest = v;
    else if (k === 'optimizer' && typeof v === 'string' && v.trim()) next.optimizer = v.trim();
    else if (k === 'scheduler' && typeof v === 'string' && v.trim()) next.scheduler = v.trim();
    else if (k === 'dtype') next.dtype = pickDtype(v, next.dtype);
    else if (k === 'seed') next.seed = v === null || v === '' ? null : (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 2_147_483_647 ? (v === 0 ? 0 : v) : null);
    else if (k === 'resumeCheckpointPath' && typeof v === 'string') next.resumeCheckpointPath = v.trim();
    else if (k === 'samplePrompts' && Array.isArray(v)) next.samplePrompts = toPrompts(v);
    else if (k === 'hardware' && typeof v === 'string' && GPU_SET.has(v)) next.hardware = v as GpuTier;
    else if (k === 'highMem' && typeof v === 'boolean') next.highMem = v;
    else if (!MANAGED_ADVANCED_FIELD_KEYS.has(k)) next.extraConfig[k] = v;
  }
  return next;
}

export function applyPresetToState(state: WizardFormState, preset: UserTrainingPreset): WizardFormState {
  const patched = applyAutoFixPatch(state, preset.config);
  return {
    ...patched, engineId: preset.engineId, profileId: preset.profileId, recipeId: preset.profileId,
    hardware: preset.hardware && GPU_SET.has(preset.hardware) ? preset.hardware : patched.hardware,
    modelNameOrPath: typeof preset.config.modelNameOrPath === 'string' ? preset.config.modelNameOrPath.trim() : patched.modelNameOrPath,
  };
}

function buildUnifiedConfig(state: WizardFormState, opts?: { includeResumePath?: boolean }): Record<string, unknown> {
  const quantizeMode = state.quantizeMode.trim() || 'none', quantize = quantizeMode.toLowerCase() !== 'none';
  const cleanModel = state.modelNameOrPath.trim(), cleanResume = state.resumeCheckpointPath.trim();
  const seed: number | undefined = state.seed !== null && state.seed !== undefined ? (state.seed === 0 ? 0 : state.seed) : undefined;
  return {
    ...cleanExtra(state.extraConfig),
    steps: posInt(state.steps, 2000), loraRank: posInt(state.loraRank, 32), learningRate: posNum(state.learningRate, 0.0001),
    resolution: posInt(state.resolution, 1024), batchSize: posInt(state.batchSize, 1), gradAccum: posInt(state.gradAccum, 4),
    optimizer: nonEmpty(state.optimizer, 'adamw8bit'), scheduler: nonEmpty(state.scheduler, 'constant'), dtype: pickDtype(state.dtype, 'bf16'),
    ...(seed !== undefined ? { seed } : {}),
    quantizeMode, quantize, cacheTextEmbeddings: Boolean(state.cacheTextEmbeddings),
    gradientCheckpointing: Boolean(state.gradientCheckpointing), saveEvery: posInt(state.saveEvery, 250),
    disableSampling: Boolean(state.disableSampling), sampleEvery: posInt(state.sampleEvery, 500),
    samplePrompts: toPrompts(state.samplePrompts),
    ...(opts?.includeResumePath && cleanResume ? { resumeCheckpointPath: cleanResume } : {}),
    ...(cleanModel ? { modelNameOrPath: cleanModel } : {}),
  };
}

export const extractPresetConfig = (state: WizardFormState): Record<string, unknown> => buildUnifiedConfig(state);

export function buildEstimateRequest(state: WizardFormState): EstimateTrainRequest {
  const profileId = state.profileId.trim() || undefined, recipeId = state.recipeId.trim() || profileId;
  return {
    engineId: state.engineId, ...(profileId ? { profileId } : {}), ...(recipeId ? { recipeId } : {}),
    hardware: state.hardware, ...(state.hardware === 'A100' && state.highMem ? { highMem: true } : {}),
    config: buildUnifiedConfig(state, { includeResumePath: true }),
  };
}

export function buildStartTrainRequest(state: WizardFormState, opts: BuildStartTrainOptions = {}): StartTrainRequest {
  const profileId = state.profileId.trim() || undefined, recipeId = state.recipeId.trim() || profileId || '';
  const quantizeMode = state.quantizeMode.trim() || 'none', quantize = quantizeMode.toLowerCase() !== 'none';
  const storageFavorite = state.storageFavorite?.trim(), localDatasetPath = state.localDatasetPath?.trim();
  const cleanModel = storageFavorite ? '' : state.modelNameOrPath.trim();
  const cleanResume = state.resumeCheckpointPath.trim(), cleanReuse = state.reuseSession.trim();
  const prompts = toPrompts(state.samplePrompts);
  const seed: number | undefined = state.seed !== null && state.seed !== undefined ? (state.seed === 0 ? 0 : state.seed) : undefined;
  const extraConfig: Record<string, unknown> = {
    ...cleanExtra(state.extraConfig),
    optimizer: nonEmpty(state.optimizer, 'adamw8bit'), scheduler: nonEmpty(state.scheduler, 'constant'),
    dtype: pickDtype(state.dtype, 'bf16'), quantizeMode, quantize,
    gradientCheckpointing: Boolean(state.gradientCheckpointing), sampleEvery: posInt(state.sampleEvery, 500),
    samplePrompts: prompts, ...(seed !== undefined ? { seed } : {}), ...(cleanModel ? { modelNameOrPath: cleanModel } : {}),
  };
  if (storageFavorite) delete extraConfig.modelNameOrPath;
  return {
    jobName: state.jobName.trim() || 'stelaxis_lora_v1', engineId: state.engineId, ...(profileId ? { profileId } : {}), recipeId,
    datasetId: localDatasetPath ? '' : state.datasetId,
    ...(localDatasetPath ? { localDatasetPath } : state.datasetProviderId.trim() ? { datasetProviderId: state.datasetProviderId.trim() } : {}),
    ...(storageFavorite ? { storageFavorite, storageFavoriteIdentity: state.storageFavoriteIdentity } : {}),
    ...(opts.hasWorkflowAutomation && !localDatasetPath && state.autoRelayOnDisconnect ? { autoRelayOnDisconnect: true } : {}),
    ...(state.providerId.trim() ? { providerId: state.providerId.trim() } : {}), hardware: state.hardware,
    ...(state.hardware === 'A100' && state.highMem ? { highMem: true } : {}),
    minVramMib: Math.max(0, Math.round((Number.isFinite(state.minVramGb) ? state.minVramGb : 0) * 1024)),
    ...(cleanReuse ? { reuseSession: cleanReuse } : {}), autoRetry: state.autoRetry ?? true,
    ...(state.expectedAccountId ? { expectedAccountId: state.expectedAccountId } : {}),
    retryIntervalSec: posInt(state.retryIntervalSec, 15), maxAttempts: posInt(state.maxAttempts, 20),
    useDrive: opts.supportsStorageMount === false ? false : Boolean(state.useDrive),
    driveSubdir: state.driveSubdir.trim() || 'ai-toolkit',
    autoStopOnFinish: state.hardware === 'G4' || Boolean(cleanReuse) ? false : Boolean(state.autoStopOnFinish),
    enableSmokeTest: Boolean(state.enableSmokeTest),
    ...(opts.hasStorageCloud === false ? {} : { useCloudCache: Boolean(state.useCloudCache), preferMirror: Boolean(state.preferMirror) }),
    triggerWord: state.triggerWord.trim(), steps: posInt(state.steps, 2000), loraRank: posInt(state.loraRank, 32),
    learningRate: posNum(state.learningRate, 0.0001), resolution: posInt(state.resolution, 1024),
    batchSize: posInt(state.batchSize, 1), gradAccum: posInt(state.gradAccum, 4),
    optimizer: nonEmpty(state.optimizer, 'adamw8bit'), scheduler: nonEmpty(state.scheduler, 'constant'),
    dtype: pickDtype(state.dtype, 'bf16'), ...(seed !== undefined ? { seed } : {}),
    quantizeMode, quantize, cacheTextEmbeddings: Boolean(state.cacheTextEmbeddings),
    gradientCheckpointing: Boolean(state.gradientCheckpointing), saveEvery: posInt(state.saveEvery, 250),
    disableSampling: Boolean(state.disableSampling), sampleEvery: posInt(state.sampleEvery, 500),
    samplePrompts: prompts, ...(cleanResume ? { resumeCheckpointPath: cleanResume } : {}),
    ...(cleanModel ? { modelNameOrPath: cleanModel } : {}), extraConfig,
  };
}

export const serializeTrainJson = (payload: unknown): string =>
  JSON.stringify(payload, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v));

export function pruneUnsupportedDirtyFields(dirty: Set<string>, profile: ModelProfile): void {
  const c = profile.capabilities;
  if (c.supportsQuantize === false) dirty.delete('quantizeMode');
  if (c.supportsTeCache === false) dirty.delete('cacheTextEmbeddings');
  if (c.supportsGradientCheckpointing === false) dirty.delete('gradientCheckpointing');
  if (c.supportsMidSampling === false) dirty.delete('disableSampling');
  if (c.supportsResume === false) dirty.delete('resumeCheckpointPath');
}

export function extractDatasetIdFromUrl(search: string, hash = ''): string {
  const fromSearch = new URLSearchParams(search).get('dataset')?.trim() || '';
  if (fromSearch) return fromSearch;
  const qIdx = hash.indexOf('?');
  return qIdx >= 0 ? new URLSearchParams(hash.slice(qIdx + 1)).get('dataset')?.trim() || '' : '';
}

export function formatDurationMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '< 1 分钟';
  if (minutes < 60) return `${Math.round(minutes)} 分钟`;
  const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
  return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
}
