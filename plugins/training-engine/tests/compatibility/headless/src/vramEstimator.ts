import {
  estimateModelProfileVram,
  PARAM_CONFLICT_MESSAGE_MAX_LENGTH,
  type ModelProfile,
  type ParamConflictSeverity,
  type VramEstimateBreakdown,
  type VramEstimateConfig,
} from '@stelaxis/plugin-sdk';
import { applyGcActivationAdjustment, collectCapabilityConflicts } from './configValidation.js';
import { resolveProfileQuantize } from './quantizeConfig.js';

export const VRAM_SAFETY_MARGIN_GB = 1.0;

const PROTECTED_FIX_KEYS: ReadonlySet<string> = new Set([
  '__proto__', 'constructor', 'prototype', 'jobName', 'triggerWord', 'datasetId',
  'datasetName', 'datasetLocalPath', 'datasetRemotePath', 'runId', 'engineId', 'recipeId', 'hardware',
]);

export interface EvaluatedParamConflict {
  id: string;
  severity: ParamConflictSeverity;
  message: string;
  autoFixPatch?: Record<string, unknown>;
}

export interface VramEvaluationResult {
  estimate: VramEstimateBreakdown;
  estimatedGb: number;
  gpuVramGb?: number;
  headroomGb?: number;
  conflicts: EvaluatedParamConflict[];
  autoFixPatch?: Record<string, unknown>;
}

export interface AutoFixResult {
  config: Record<string, unknown>;
  estimate: VramEstimateBreakdown;
  conflicts: EvaluatedParamConflict[];
  appliedPasses: number;
  converged: boolean;
  hitPassLimit: boolean;
}

function roundGb(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function toFiniteNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function sanitizePatch(raw?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const clean: Record<string, unknown> = {};
  let hasAny = false;
  for (const rawKey of Object.keys(raw)) {
    const key = rawKey === 'qtype' ? 'quantizeMode' : rawKey;
    if (PROTECTED_FIX_KEYS.has(key)) continue;
    clean[key] = raw[rawKey];
    hasAny = true;
  }
  return hasAny ? clean : undefined;
}

function cloneSafeRecord(input?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const key of Object.keys(input)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = input[key];
  }
  return out;
}

export function toVramEstimateConfig(
  profile: ModelProfile,
  config?: Record<string, unknown>,
): VramEstimateConfig {
  const src = config ?? {};
  const resolvedQuant = resolveProfileQuantize(profile, src);
  const cacheTextEmbeddings =
    typeof src.cacheTextEmbeddings === 'boolean'
      ? src.cacheTextEmbeddings
      : profile.defaults.cacheTextEmbeddings;

  return {
    quantize: resolvedQuant.quantize,
    quantizeMode: resolvedQuant.quantizeMode,
    cacheTextEmbeddings,
    batchSize: toFiniteNumber(src.batchSize) ?? profile.defaults.batchSize,
    resolution: toFiniteNumber(src.resolution) ?? profile.defaults.resolution,
    loraRank: toFiniteNumber(src.loraRank) ?? profile.defaults.loraRank,
    cudaBaselineGb: toFiniteNumber(src.cudaBaselineGb),
  };
}

export function estimateProfileVramGb(
  profile: ModelProfile,
  config?: Record<string, unknown>,
): number {
  const base = estimateModelProfileVram(profile, toVramEstimateConfig(profile, config));
  return applyGcActivationAdjustment(profile, base, config).totalGb;
}

function buildVramOverflowFix(
  profile: ModelProfile,
  effective: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const rawMode =
    typeof effective.quantizeMode === 'string'
      ? effective.quantizeMode.trim()
      : profile.defaults.quantizeMode;
  const quantDisabled =
    effective.quantize === false ||
    rawMode.toLowerCase() === 'none' ||
    !profile.capabilities.quantizeModes.includes(rawMode);
  if (profile.capabilities.supportsQuantize && quantDisabled) {
    const preferredMode =
      profile.capabilities.quantizeModes.find((m) => m.toLowerCase() !== 'none') ?? 'qfloat8';
    return effective.quantize === false
      ? { quantize: true, quantizeMode: preferredMode }
      : { quantizeMode: preferredMode };
  }
  if (profile.capabilities.supportsTeCache && !Boolean(effective.cacheTextEmbeddings) && profile.vram.teOffloadSavingGb > 0) {
    return { cacheTextEmbeddings: true };
  }
  if (profile.capabilities.supportsGradientCheckpointing && effective.gradientCheckpointing === false) {
    return { gradientCheckpointing: true };
  }
  const batchSize = toFiniteNumber(effective.batchSize) ?? profile.defaults.batchSize;
  if (batchSize > 1) return { batchSize: 1 };
  const currentRes = toFiniteNumber(effective.resolution) ?? profile.defaults.resolution;
  const supportedResolutions = profile.capabilities.supportedResolutions;
  const lowerSupported = supportedResolutions.filter((r) => r >= 256 && r < currentRes).sort((a, b) => b - a)[0];
  if (lowerSupported !== undefined) return { resolution: lowerSupported };
  if (supportedResolutions.length === 0 && currentRes > 512) return { resolution: 512 };
  const loraRank = toFiniteNumber(effective.loraRank) ?? profile.defaults.loraRank;
  return loraRank > 8 ? { loraRank: Math.max(8, Math.floor(loraRank / 2)) } : undefined;
}

function truncateConflictMsg(msg: string): string {
  return msg.length <= PARAM_CONFLICT_MESSAGE_MAX_LENGTH
    ? msg
    : `${msg.slice(0, PARAM_CONFLICT_MESSAGE_MAX_LENGTH - 1)}…`;
}

export function evaluateVramAndConflicts(
  profile: ModelProfile,
  config?: Record<string, unknown>,
  gpuVramGb?: number,
): VramEvaluationResult {
  const overrides = cloneSafeRecord(config);
  const resolvedQuant = resolveProfileQuantize(profile, overrides);
  delete overrides.qtype;
  const effective: Record<string, unknown> = {
    ...profile.defaults,
    gradientCheckpointing: profile.capabilities.supportsGradientCheckpointing,
    ...overrides,
    quantize: resolvedQuant.quantize,
    quantizeMode: resolvedQuant.quantizeMode,
  };
  const baseEstimate = estimateModelProfileVram(profile, toVramEstimateConfig(profile, effective));
  const estimate = applyGcActivationAdjustment(profile, baseEstimate, effective);
  const hasGpuVram = typeof gpuVramGb === 'number' && Number.isFinite(gpuVramGb) && gpuVramGb > 0;
  const belowMinVram = hasGpuVram && gpuVramGb < profile.vram.minSupportedVramGb;
  const conflicts: EvaluatedParamConflict[] = collectCapabilityConflicts(profile, effective, belowMinVram);

  for (const rule of profile.conflictRules) {
    const matched = Object.entries(rule.when).every(([key, expected]) => {
      if (key === 'maxVramGb') return hasGpuVram && gpuVramGb <= Number(expected);
      if (key === 'minVramGb') return hasGpuVram && gpuVramGb >= Number(expected);
      const lookupKey = key === 'qtype' ? 'quantizeMode' : key;
      return Object.prototype.hasOwnProperty.call(effective, lookupKey) && effective[lookupKey] === expected;
    });
    if (matched) {
      conflicts.push({
        id: rule.id,
        severity: rule.severity,
        message: truncateConflictMsg(rule.message),
        autoFixPatch: belowMinVram ? undefined : sanitizePatch(rule.autoFixPatch),
      });
    }
  }

  let headroomGb: number | undefined;
  if (hasGpuVram) {
    headroomGb = roundGb(gpuVramGb - estimate.totalGb);
    if (belowMinVram) {
      conflicts.push({
        id: 'vram-below-min-supported',
        severity: 'error',
        message: truncateConflictMsg(`当前显卡 ${gpuVramGb}G 低于最低显存要求 ${profile.vram.minSupportedVramGb}G，无法运行此配方`),
      });
    }
    if (estimate.totalGb > gpuVramGb - VRAM_SAFETY_MARGIN_GB) {
      conflicts.push({
        id: 'vram-budget-exceeded',
        severity: estimate.totalGb > gpuVramGb ? 'error' : 'warning',
        message: truncateConflictMsg(`预计显存 ${estimate.totalGb.toFixed(1)}G 逼近/超出 ${gpuVramGb}G 警戒线`),
        autoFixPatch: belowMinVram ? undefined : buildVramOverflowFix(profile, effective),
      });
    }
  }

  const mergedFix: Record<string, unknown> = {};
  let hasMergedFix = false;
  if (!belowMinVram) {
    for (const item of conflicts) {
      if (!item.autoFixPatch) continue;
      for (const [key, val] of Object.entries(item.autoFixPatch)) {
        if (!PROTECTED_FIX_KEYS.has(key)) {
          mergedFix[key] = val;
          hasMergedFix = true;
        }
      }
    }
  }

  return {
    estimate, estimatedGb: estimate.totalGb,
    gpuVramGb: hasGpuVram ? gpuVramGb : undefined, headroomGb,
    conflicts, autoFixPatch: hasMergedFix ? mergedFix : undefined,
  };
}

export function applyAutoFixSafely(
  profile: ModelProfile,
  initialConfig: Record<string, unknown>,
  gpuVramGb?: number,
  options?: { maxPasses?: number },
): AutoFixResult {
  const rawMax = options?.maxPasses ?? 4;
  const maxPasses = Number.isInteger(rawMax) && rawMax >= 1 ? Math.min(rawMax, 16) : 4;
  const current = cloneSafeRecord(initialConfig);
  const hasGpuVram = typeof gpuVramGb === 'number' && Number.isFinite(gpuVramGb) && gpuVramGb > 0;
  const belowMinVram = hasGpuVram && gpuVramGb < profile.vram.minSupportedVramGb;
  let appliedPasses = 0;
  let evaluated = evaluateVramAndConflicts(profile, current, gpuVramGb);

  while (!belowMinVram && appliedPasses < maxPasses) {
    const fixable = evaluated.conflicts.filter(
      (c): c is EvaluatedParamConflict & { autoFixPatch: Record<string, unknown> } =>
        Boolean(c.autoFixPatch && Object.keys(c.autoFixPatch).length > 0),
    );
    if (fixable.length === 0) break;

    let changed = false;
    for (const conflict of fixable) {
      for (const rawKey of Object.keys(conflict.autoFixPatch)) {
        const key = rawKey === 'qtype' ? 'quantizeMode' : rawKey;
        if (PROTECTED_FIX_KEYS.has(key)) continue;
        const nextVal = conflict.autoFixPatch[rawKey];
        if (!Object.is(current[key], nextVal)) {
          current[key] = nextVal;
          changed = true;
        }
        if (key === 'quantizeMode' && typeof nextVal === 'string') {
          if (Object.prototype.hasOwnProperty.call(current, 'qtype')) {
            delete current.qtype;
            changed = true;
          }
          const wantsQuant = nextVal.trim().toLowerCase() !== 'none';
          if (typeof current.quantize === 'boolean' && current.quantize !== wantsQuant) {
            current.quantize = wantsQuant;
            changed = true;
          }
        }
      }
    }

    appliedPasses += 1;
    evaluated = evaluateVramAndConflicts(profile, current, gpuVramGb);
    if (!changed) break;
  }

  return {
    config: current, estimate: evaluated.estimate, conflicts: evaluated.conflicts, appliedPasses,
    converged: !belowMinVram && evaluated.conflicts.every((c) => c.severity !== 'error'),
    hitPassLimit:
      !belowMinVram &&
      appliedPasses >= maxPasses &&
      evaluated.conflicts.some((c) => Boolean(c.autoFixPatch && Object.keys(c.autoFixPatch).length > 0)),
  };
}
