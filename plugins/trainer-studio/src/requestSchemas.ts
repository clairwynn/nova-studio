import { VALID_GPU_TIERS, type GpuTier, type ModelProfile, type TrainingRecipe } from '@stelaxis/plugin-sdk';
import { DTYPE_SET, parseSeedInput, validateStartTopLevelFields } from './fieldGuards.js';
import { isProtectedG4Hardware } from './sessionReleaseGuard.js';
import { parseTrainingDatasetInput } from './trainingDatasetInput.js';
import { parseTrainingFavoriteInput, type TrainingFavoriteInput } from './trainingFavoriteInput.js';
export {
  checkSafeOptionalString, CONTROL_CHAR_RE, DTYPE_SET, MAX_SEED, parseSeedInput,
  validateRawQuantizeTypes, validateStartExtraConfig, type SeedParseResult,
} from './fieldGuards.js';
export const GPU_VRAM_GB: Readonly<Record<GpuTier, number>> = Object.freeze({
  T4: 15, L4: 22.5, G4: 96, A100: 40, H100: 80, V5E1: 16, V6E1: 32, CPU: 0,
});
export interface GpuTierOption { tier: GpuTier; vramGb: number; label: string; isProtected?: boolean; }
export const GPU_TIER_CATALOG: readonly GpuTierOption[] = Object.freeze([
  { tier: 'T4', vramGb: 15, label: 'T4 · 15 GB' },
  { tier: 'L4', vramGb: 22.5, label: 'L4 · 22.5 GB' },
  { tier: 'G4', vramGb: 96, label: 'G4 · 96 GB', isProtected: true },
  { tier: 'A100', vramGb: 40, label: 'A100 · 40 GB' },
  { tier: 'H100', vramGb: 80, label: 'H100 · 80 GB' },
]);
export interface EstimateRequest {
  engineId: string; profileId: string; hardware: GpuTier; gpuVramGb?: number; highMem?: boolean; config: Record<string, unknown>;
}

export interface StartTrainPayload extends TrainingFavoriteInput {
  jobName?: string;
  engineId: string;
  profileId: string;
  recipeId: string;
  datasetId: string;
  datasetProviderId?: string;
  localDatasetPath?: string;
  providerId?: string;
  hardware: GpuTier;
  fallbackTiers?: GpuTier[];
  highMem?: boolean;
  gpuVramGb?: number;
  minVramMib?: number;
  reuseSession?: string;
  autoRetry?: boolean;
  retryIntervalSec?: number;
  maxAttempts?: number;
  useDrive?: boolean;
  driveSubdir?: string;
  autoStop?: boolean;
  autoStopOnFinish?: boolean;
  useCloudCache?: boolean;
  preferMirror?: boolean;
  expectedAccountId?: string;
  _idempotencyKey?: string;
  enableSmokeTest?: boolean;
  triggerWord?: string;
  steps?: number;
  learningRate?: number;
  loraRank?: number;
  resolution?: number;
  batchSize?: number;
  gradAccum?: number;
  saveEvery?: number;
  optimizer?: string;
  scheduler?: string;
  dtype?: 'bf16' | 'fp16' | 'fp32';
  seed?: number;
  quantizeMode?: string;
  quantize?: boolean;
  cacheTextEmbeddings?: boolean;
  gradientCheckpointing?: boolean;
  disableSampling?: boolean;
  sampleEvery?: number;
  samplePrompts?: string[];
  resumeCheckpointPath?: string;
  modelNameOrPath?: string;
  extraConfig: Record<string, unknown>;
}

export type ParseResult<T> = { success: true; data: T } | { success: false; error: string };

const GPU_SET: ReadonlySet<string> = new Set(VALID_GPU_TIERS);

export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export const toFiniteNum = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
};

export const cleanSafeRecord = (input?: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (!isPlainRecord(input)) return out;
  for (const k of Object.keys(input)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = input[k];
  }
  return out;
};

export function parseSamplePrompts(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean);
  if (typeof raw === 'string') return raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return undefined;
}

export function resolveGpuVramGb(hardware: GpuTier, opts?: { gpuVramGb?: number; highMem?: boolean }): number {
  if (typeof opts?.gpuVramGb === 'number' && Number.isFinite(opts.gpuVramGb) && opts.gpuVramGb > 0) return opts.gpuVramGb;
  if (hardware === 'A100' && opts?.highMem) return 80;
  return GPU_VRAM_GB[hardware] ?? 0;
}

export const EstimateRequestSchema = {
  safeParse(input: unknown): ParseResult<EstimateRequest> {
    if (!isPlainRecord(input)) return { success: false, error: '估算请求体必须为 JSON 对象' };
    const engineId = typeof input.engineId === 'string' ? input.engineId.trim() : '';
    if (!engineId) return { success: false, error: '缺少必填参数 engineId' };
    const profileId =
      typeof input.profileId === 'string' && input.profileId.trim()
        ? input.profileId.trim()
        : typeof input.recipeId === 'string' && input.recipeId.trim()
          ? input.recipeId.trim()
          : '';
    if (!profileId) return { success: false, error: '缺少必填参数 profileId' };
    const hw = typeof input.hardware === 'string' ? input.hardware.trim() : '';
    if (!GPU_SET.has(hw)) return { success: false, error: `不支持的显卡档位：${hw || '(空)'}` };
    const gpuVramGb = input.gpuVramGb !== undefined ? toFiniteNum(input.gpuVramGb) : undefined;
    if (input.gpuVramGb !== undefined && (!gpuVramGb || gpuVramGb <= 0)) return { success: false, error: 'gpuVramGb 必须为正数' };
    const config = input.config === undefined ? {} : isPlainRecord(input.config) ? cleanSafeRecord(input.config) : null;
    if (!config) return { success: false, error: 'config 必须为对象' };
    return { success: true, data: { engineId, profileId, hardware: hw as GpuTier, gpuVramGb, highMem: Boolean(input.highMem), config } };
  },
};

export const StartTrainPayloadSchema = {
  safeParse(input: unknown): ParseResult<StartTrainPayload> {
    if (!isPlainRecord(input)) return { success: false, error: '启动请求体必须为 JSON 对象' };
    const engineId = typeof input.engineId === 'string' ? input.engineId.trim() : '';
    if (!engineId) return { success: false, error: '缺少训练器引擎 engineId' };
    const profileId =
      typeof input.profileId === 'string' && input.profileId.trim()
        ? input.profileId.trim()
        : typeof input.recipeId === 'string' && input.recipeId.trim()
          ? input.recipeId.trim()
          : '';
    if (!profileId) return { success: false, error: '缺少模型画像或配方 profileId / recipeId' };
    const dataset = parseTrainingDatasetInput(input);
    if (!dataset.success) return dataset;
    const favorite = parseTrainingFavoriteInput(input);
    if (!favorite.success) return favorite;
    const rawHw = typeof input.hardware === 'string' && input.hardware.trim() ? input.hardware.trim() : 'L4';
    const upperHw = rawHw.toUpperCase();
    const hw = GPU_SET.has(rawHw)
      ? rawHw
      : GPU_SET.has(upperHw)
        ? upperHw
        : isProtectedG4Hardware(rawHw)
          ? 'G4'
          : rawHw;
    if (!GPU_SET.has(hw)) return { success: false, error: `不支持的显卡档位：${rawHw}` };
    const extraConfig = input.extraConfig === undefined ? {} : isPlainRecord(input.extraConfig) ? cleanSafeRecord(input.extraConfig) : null;
    if (!extraConfig) return { success: false, error: 'extraConfig 必须为对象' };

    const checkPos = (k: string, allowZero = false): number | undefined | 'INVALID' => {
      if (input[k] === undefined || input[k] === null || input[k] === '') return undefined;
      const n = toFiniteNum(input[k]);
      return n === undefined || (allowZero ? n < 0 : n <= 0) ? 'INVALID' : n;
    };
    const [steps, learningRate, loraRank, resolution, batchSize, gradAccum, saveEvery, sampleEvery, minVramMib, retryIntervalSec, maxAttempts, gpuVramGb] = [
      checkPos('steps'), checkPos('learningRate'), checkPos('loraRank'), checkPos('resolution'),
      checkPos('batchSize'), checkPos('gradAccum'), checkPos('saveEvery'), checkPos('sampleEvery'),
      checkPos('minVramMib', true), checkPos('retryIntervalSec'), checkPos('maxAttempts'), checkPos('gpuVramGb'),
    ];
    if ([steps, learningRate, loraRank, resolution, batchSize, gradAccum, saveEvery, sampleEvery, minVramMib, retryIntervalSec, maxAttempts, gpuVramGb].includes('INVALID')) {
      return { success: false, error: '数值型训练参数必须为有效正数' };
    }
    const parsedSeed = parseSeedInput(input.seed);
    if (parsedSeed.status === 'invalid') {
      return { success: false, error: '随机种子 seed 需为 0–2147483647 之间的整数' };
    }
    const seed = parsedSeed.status === 'valid' ? parsedSeed.value : undefined;
    const topErr = validateStartTopLevelFields(input);
    if (topErr) return { success: false, error: topErr };
    if (input.enableSmokeTest !== undefined && typeof input.enableSmokeTest !== 'boolean') {
      return { success: false, error: '参数 enableSmokeTest 必须为布尔值' };
    }
    let fallbackTiers: GpuTier[] | undefined;
    if (input.fallbackTiers !== undefined) {
      if (!Array.isArray(input.fallbackTiers)) return { success: false, error: 'fallbackTiers 必须为显卡档位数组' };
      let prevGb = GPU_VRAM_GB[hw as GpuTier] ?? 0;
      const minMibNum = typeof minVramMib === 'number' ? minVramMib : 0;
      const list: GpuTier[] = [];
      for (const rawItem of input.fallbackTiers) {
        const item = typeof rawItem === 'string' ? rawItem.trim().toUpperCase() : '';
        const gb = GPU_SET.has(item) ? (GPU_VRAM_GB[item as GpuTier] ?? 0) : 0;
        if (!GPU_SET.has(item) || item === hw || item === 'G4' || item === 'V5E1' || item === 'V6E1' || gb <= 0 || gb >= prevGb || (minMibNum > 0 && gb * 1024 < minMibNum)) {
          return { success: false, error: `不支持的降档备选显卡：${String(rawItem)}` };
        }
        prevGb = gb;
        list.push(item as GpuTier);
      }
      if (list.length > 0) fallbackTiers = list;
    }
    const dtype = typeof input.dtype === 'string' && input.dtype.trim() ? input.dtype.trim() : undefined;
    const str = (k: string): string | undefined => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
    const bool = (k: string): boolean | undefined => (typeof input[k] === 'boolean' ? (input[k] as boolean) : undefined);

    return {
      success: true,
      data: {
        jobName: str('jobName'), engineId, profileId, recipeId: profileId, ...dataset.data,
        ...favorite.data,
        providerId: str('providerId')?.trim() || undefined,
        hardware: hw as GpuTier, ...(fallbackTiers ? { fallbackTiers } : {}), highMem: bool('highMem'), gpuVramGb: gpuVramGb as number | undefined,
        minVramMib: minVramMib !== undefined ? Math.round(minVramMib as number) : undefined,
        reuseSession: str('reuseSession')?.trim() || undefined,
        autoRetry: bool('autoRetry'), retryIntervalSec: retryIntervalSec !== undefined ? Math.round(retryIntervalSec as number) : undefined,
        maxAttempts: maxAttempts !== undefined ? Math.round(maxAttempts as number) : undefined,
        useDrive: bool('useDrive'), driveSubdir: str('driveSubdir'),
        autoStop: bool('autoStop'), autoStopOnFinish: bool('autoStopOnFinish'),
        useCloudCache: bool('useCloudCache'), preferMirror: bool('preferMirror'),
        expectedAccountId: str('expectedAccountId'), _idempotencyKey: str('_idempotencyKey'),
        enableSmokeTest: bool('enableSmokeTest'), triggerWord: str('triggerWord'),
        steps: steps as number | undefined, learningRate: learningRate as number | undefined,
        loraRank: loraRank as number | undefined, resolution: resolution as number | undefined,
        batchSize: batchSize as number | undefined, gradAccum: gradAccum as number | undefined,
        saveEvery: saveEvery as number | undefined, optimizer: str('optimizer')?.trim() || undefined,
        scheduler: str('scheduler')?.trim() || undefined, dtype: dtype as 'bf16' | 'fp16' | 'fp32' | undefined, seed,
        quantizeMode: str('quantizeMode')?.trim() || undefined, quantize: bool('quantize'),
        cacheTextEmbeddings: bool('cacheTextEmbeddings'), gradientCheckpointing: bool('gradientCheckpointing'),
        disableSampling: bool('disableSampling'), sampleEvery: sampleEvery as number | undefined,
        samplePrompts: parseSamplePrompts(input.samplePrompts), resumeCheckpointPath: str('resumeCheckpointPath')?.trim() || undefined,
        modelNameOrPath: str('modelNameOrPath')?.trim() || undefined, extraConfig,
      },
    };
  },
};

export function recipeToSyntheticProfile(recipe: TrainingRecipe): ModelProfile {
  const dc = recipe.defaultConfig ?? {};
  const qm = typeof dc.quantizeMode === 'string' && dc.quantizeMode.trim() ? dc.quantizeMode.trim() : 'none';
  const supportsQuant = qm.toLowerCase() !== 'none' && dc.quantize !== false;
  const minVram = Math.max(1, recipe.minVramGb || 8);
  const repo = typeof dc.modelNameOrPath === 'string' && dc.modelNameOrPath.trim() ? dc.modelNameOrPath.trim() : 'custom/script';
  return {
    schemaVersion: 2, id: recipe.id, name: recipe.name, family: recipe.modelArch || 'custom',
    engineAdapter: recipe.engineId, tags: [], isBuiltin: recipe.isBuiltin,
    assets: [{ role: 'repo', sourceType: 'local_path', repoOrUrl: repo, revision: 'main', targetSubdir: '', requiresAuth: false }],
    vram: {
      baseModelGb: Math.round(Math.max(4, minVram * 0.7) * 100) / 100,
      quantizedModelGb: Math.round(Math.max(3, minVram * 0.5) * 100) / 100,
      teOffloadSavingGb: 1, perBatch1024Gb: 1.5, rank32OverheadGb: 0.4,
      minSupportedVramGb: minVram, recommendedVramGb: Math.max(minVram, 16),
    },
    capabilities: {
      supportsQuantize: supportsQuant, quantizeModes: supportsQuant ? [qm, 'none'] : ['none'],
      supportsTeCache: true, supportsGradientCheckpointing: true, supportsMidSampling: true,
      supportsResume: true, supportedResolutions: [512, 768, 1024],
    },
    defaults: {
      steps: Math.round(toFiniteNum(dc.steps) ?? 1000), learningRate: toFiniteNum(dc.learningRate) ?? 1e-4,
      loraRank: Math.round(toFiniteNum(dc.loraRank) ?? 16), batchSize: Math.round(toFiniteNum(dc.batchSize) ?? 1),
      gradAccum: Math.round(toFiniteNum(dc.gradAccum) ?? 1), resolution: Math.round(toFiniteNum(dc.resolution) ?? 1024),
      saveEvery: Math.round(toFiniteNum(dc.saveEvery) ?? 250), optimizer: typeof dc.optimizer === 'string' ? dc.optimizer : 'adamw8bit',
      scheduler: typeof dc.scheduler === 'string' ? dc.scheduler : 'constant',
      dtype: DTYPE_SET.has(String(dc.dtype)) ? (dc.dtype as 'bf16' | 'fp16' | 'fp32') : 'bf16',
      quantizeMode: supportsQuant ? qm : 'none', cacheTextEmbeddings: Boolean(dc.cacheTextEmbeddings),
      disableSampling: dc.disableSampling !== false, sampleEvery: Math.round(toFiniteNum(dc.sampleEvery) ?? 500),
    },
    advancedFields: recipe.advancedFields ?? [], conflictRules: [],
    estimatedSecPerStepL4: recipe.estimatedSecPerStepL4 || 4, outputFormat: 'safetensors',
  };
}
