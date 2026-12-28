import type {
  GpuTier,
  ModelProfile,
  ParamConflictSeverity,
  TrainingEngine,
} from '@stelaxis/plugin-sdk';
import { estimateTrainingCost } from './policy.js';
import {
  cleanSafeRecord,
  isPlainRecord,
  resolveGpuVramGb,
  toFiniteNum,
} from './requestSchemas.js';
import {
  buildEffectiveConfig,
  collectParamRangeConflicts,
  computeVramBreakdown,
  getPreferredQuantizeMode,
  type VramSegment,
} from './vramMath.js';

export {
  EstimateRequestSchema,
  GPU_TIER_CATALOG,
  GPU_VRAM_GB,
  recipeToSyntheticProfile,
  resolveGpuVramGb,
  StartTrainPayloadSchema,
  type EstimateRequest,
  type GpuTierOption,
  type ParseResult,
  type StartTrainPayload,
} from './requestSchemas.js';
export type { VramSegment } from './vramMath.js';

export interface EstimateConflict {
  id: string;
  severity: ParamConflictSeverity;
  message: string;
  autoFixPatch?: Record<string, unknown>;
}

export interface EstimateResult {
  estimatedVramGb: number;
  gpuVramGb: number;
  estimatedDurationMin: number;
  estimatedCu: number;
  vramSegments: VramSegment[];
  conflicts: EstimateConflict[];
  autoFixPatch?: Record<string, unknown>;
  resolvedConfig: Record<string, unknown>;
}

const PROTECTED_FIX_KEYS: ReadonlySet<string> = new Set([
  '__proto__', 'constructor', 'prototype', 'jobName', 'triggerWord', 'datasetId',
  'datasetName', 'datasetLocalPath', 'datasetRemotePath', 'runId', 'engineId', 'profileId', 'recipeId', 'hardware',
]);
const SPEED_MULT: Readonly<Record<string, number>> = {
  T4: 1.8, L4: 1.0, G4: 0.75, A100: 0.45, H100: 0.25, V5E1: 0.8, V6E1: 0.5, CPU: 8.0,
};

function sanitizePatch(raw?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const rawKey of Object.keys(raw)) {
    const key = rawKey === 'qtype' ? 'quantizeMode' : rawKey;
    if (!PROTECTED_FIX_KEYS.has(key)) out[key] = raw[rawKey];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function applyPatchToConfig(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const next = cleanSafeRecord(base);
  for (const [k, v] of Object.entries(patch)) {
    if (PROTECTED_FIX_KEYS.has(k)) continue;
    next[k] = v;
    if (k === 'quantizeMode' && typeof v === 'string') {
      delete next.qtype;
      next.quantize = v.trim().toLowerCase() !== 'none';
    }
  }
  return next;
}

function evaluateCore(
  profile: ModelProfile,
  engine: TrainingEngine | null | undefined,
  hardware: GpuTier,
  gpuVramGb: number,
  rawConfig?: Record<string, unknown>,
) {
  const { resolved, quant, issues } = buildEffectiveConfig(profile, rawConfig);
  const { totalGb, vramSegments } = computeVramBreakdown(profile, engine, resolved, !quant.invalidReason);
  const minRes = profile.capabilities.supportedResolutions.length > 0 ? Math.min(...profile.capabilities.supportedResolutions) : 512;
  const curRank = toFiniteNum(resolved.loraRank);
  const minSafeCfg: Record<string, unknown> = {
    ...resolved,
    quantize: getPreferredQuantizeMode(profile) !== 'none',
    quantizeMode: getPreferredQuantizeMode(profile),
    cacheTextEmbeddings: profile.capabilities.supportsTeCache !== false,
    gradientCheckpointing: profile.capabilities.supportsGradientCheckpointing !== false,
    batchSize: 1,
    resolution: minRes,
    loraRank: curRank !== undefined && curRank >= 4 ? Math.min(curRank, 8) : 8,
  };
  const minPossibleGb = computeVramBreakdown(profile, engine, minSafeCfg, true).totalGb;
  const isHardwareInsufficient = gpuVramGb < profile.vram.minSupportedVramGb || minPossibleGb > gpuVramGb;
  const conflicts: EstimateConflict[] = collectParamRangeConflicts(profile, resolved, quant, issues);

  for (const rule of profile.conflictRules) {
    const matched = Object.entries(rule.when).every(([k, expected]) => {
      if (k === 'hardware') return hardware === expected;
      if (k === 'maxVramGb') return gpuVramGb <= Number(expected);
      if (k === 'minVramGb') return gpuVramGb >= Number(expected);
      return resolved[k === 'qtype' ? 'quantizeMode' : k] === expected;
    });
    if (matched) conflicts.push({ id: rule.id, severity: rule.severity, message: rule.message, autoFixPatch: sanitizePatch(rule.autoFixPatch) });
  }
  if (isHardwareInsufficient) {
    const needed = Math.max(profile.vram.minSupportedVramGb, Math.ceil(minPossibleGb));
    conflicts.push({
      id: 'vram-hardware-insufficient',
      severity: 'error',
      message: `${hardware} (${gpuVramGb}G) 显存不足，最低需 ${needed}G，请更换更高显存显卡`,
    });
  } else if (totalGb > gpuVramGb) {
    conflicts.push({ id: 'vram-budget-exceeded', severity: 'error', message: `预估显存 ${totalGb.toFixed(1)}G 超出 ${hardware} (${gpuVramGb}G) 上限` });
  } else if (totalGb > gpuVramGb - 1.0) {
    conflicts.push({ id: 'vram-budget-warning', severity: 'warning', message: `预估显存 ${totalGb.toFixed(1)}G 接近 ${hardware} (${gpuVramGb}G) 上限` });
  }
  return { resolved, totalGb, vramSegments, isHardwareInsufficient, conflicts };
}

function solveMinimalVramPatch(
  profile: ModelProfile,
  engine: TrainingEngine | null | undefined,
  hardware: GpuTier,
  gpuVramGb: number,
  startCfg: Record<string, unknown>,
): Record<string, unknown> | undefined {
  let cur = cleanSafeRecord(startCfg);
  const patch: Record<string, unknown> = {};
  const setStep = (k: string, v: unknown) => { patch[k] = v; cur = applyPatchToConfig(cur, { [k]: v }); };
  for (let pass = 0; pass < 16; pass++) {
    const ev = evaluateCore(profile, engine, hardware, gpuVramGb, cur);
    const hasVramErr = ev.totalGb > gpuVramGb || ev.conflicts.some((c) => c.severity === 'error' && (c.id === 'vram-budget-exceeded' || profile.conflictRules.some((r) => r.id === c.id)));
    if (!hasVramErr) return Object.keys(patch).length > 0 ? patch : undefined;
    const ruleFix = ev.conflicts.find((c) => c.severity === 'error' && c.autoFixPatch && profile.conflictRules.some((r) => r.id === c.id))?.autoFixPatch;
    if (ruleFix) {
      let changed = false;
      for (const [k, v] of Object.entries(ruleFix)) {
        if (!PROTECTED_FIX_KEYS.has(k) && !Object.is(cur[k], v)) { setStep(k, v); changed = true; }
      }
      if (changed) continue;
    }
    const prefQ = getPreferredQuantizeMode(profile);
    if (prefQ !== 'none' && (!cur.quantize || String(cur.quantizeMode ?? 'none').toLowerCase() === 'none')) { setStep('quantizeMode', prefQ); continue; }
    if (profile.capabilities.supportsGradientCheckpointing !== false && cur.gradientCheckpointing === false) { setStep('gradientCheckpointing', true); continue; }
    if (profile.capabilities.supportsTeCache !== false && cur.cacheTextEmbeddings !== true && profile.vram.teOffloadSavingGb > 0) { setStep('cacheTextEmbeddings', true); continue; }
    if ((toFiniteNum(cur.batchSize) ?? 1) > 1) { setStep('batchSize', 1); continue; }
    const curRes = toFiniteNum(cur.resolution) ?? profile.defaults.resolution;
    const lowerRes = [...profile.capabilities.supportedResolutions].filter((r) => r < curRes).sort((a, b) => b - a)[0];
    if (lowerRes !== undefined) { setStep('resolution', lowerRes); continue; }
    const rank = toFiniteNum(cur.loraRank) ?? profile.defaults.loraRank;
    if (rank > 8) { setStep('loraRank', Math.max(8, Math.floor(rank / 2))); continue; }
    break;
  }
  const finalEv = evaluateCore(profile, engine, hardware, gpuVramGb, cur);
  return finalEv.totalGb <= gpuVramGb && !finalEv.conflicts.some((c) => c.severity === 'error' && c.id === 'vram-budget-exceeded') && Object.keys(patch).length > 0 ? patch : undefined;
}

export function evaluateTrainingEstimate(opts: {
  engine?: TrainingEngine | null; profile: ModelProfile; hardware: GpuTier;
  gpuVramGb?: number; highMem?: boolean; config?: Record<string, unknown>;
}): EstimateResult {
  const gpuVramGb = resolveGpuVramGb(opts.hardware, { gpuVramGb: opts.gpuVramGb, highMem: opts.highMem });
  const base = evaluateCore(opts.profile, opts.engine, opts.hardware, gpuVramGb, opts.config);
  const hadQuantFalse = cleanSafeRecord(opts.config).quantize === false;
  const finalizePatch = (p: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
    const clean = sanitizePatch(p);
    if (!clean) return undefined;
    if (hadQuantFalse && typeof clean.quantizeMode === 'string' && clean.quantizeMode.toLowerCase() !== 'none') clean.quantize = true;
    return clean;
  };

  const verifiedConflicts: EstimateConflict[] = base.conflicts.map((conflict) => {
    if (base.isHardwareInsufficient) return { id: conflict.id, severity: conflict.severity, message: conflict.message };
    const isVramConflict = conflict.id === 'vram-budget-exceeded' || opts.profile.conflictRules.some((r) => r.id === conflict.id);
    let candidate = finalizePatch(conflict.autoFixPatch);
    if (isVramConflict) {
      const afterRule = candidate ? applyPatchToConfig(base.resolved, candidate) : base.resolved;
      const reAfterRule = evaluateCore(opts.profile, opts.engine, opts.hardware, gpuVramGb, afterRule);
      if (reAfterRule.totalGb > gpuVramGb || reAfterRule.conflicts.some((c) => c.id === conflict.id)) {
        const extra = solveMinimalVramPatch(opts.profile, opts.engine, opts.hardware, gpuVramGb, afterRule);
        candidate = finalizePatch({ ...(candidate ?? {}), ...(extra ?? {}) });
      }
    }
    if (!candidate) return { id: conflict.id, severity: conflict.severity, message: conflict.message };
    const reEval = evaluateCore(opts.profile, opts.engine, opts.hardware, gpuVramGb, applyPatchToConfig(base.resolved, candidate));
    const cleared = !reEval.conflicts.some((c) => c.id === conflict.id);
    const vramOk = !isVramConflict || (reEval.totalGb <= gpuVramGb && !reEval.conflicts.some((c) => c.id === 'vram-budget-exceeded'));
    return cleared && vramOk ? { ...conflict, autoFixPatch: candidate } : { id: conflict.id, severity: conflict.severity, message: conflict.message };
  });

  let mergedAutoFix: Record<string, unknown> | undefined;
  if (!base.isHardwareInsufficient) {
    const merged: Record<string, unknown> = {};
    for (const c of verifiedConflicts) if (c.autoFixPatch) Object.assign(merged, c.autoFixPatch);
    const cleanMerged = finalizePatch(merged);
    if (cleanMerged) {
      const reMerged = evaluateCore(opts.profile, opts.engine, opts.hardware, gpuVramGb, applyPatchToConfig(base.resolved, cleanMerged));
      if (!reMerged.conflicts.some((c) => c.severity === 'error')) mergedAutoFix = cleanMerged;
    }
  }

  const rawSteps = toFiniteNum(base.resolved.steps);
  const steps = Math.max(1, rawSteps !== undefined && rawSteps > 0 ? rawSteps : opts.profile.defaults.steps);
  const estimatedDurationMin = Math.max(1, Math.round((steps * opts.profile.estimatedSecPerStepL4 * (SPEED_MULT[opts.hardware] ?? 1.0)) / 60));
  const cost = estimateTrainingCost({ steps, secPerStepL4: opts.profile.estimatedSecPerStepL4, hardware: opts.hardware });

  return {
    estimatedVramGb: base.totalGb,
    gpuVramGb,
    estimatedDurationMin,
    estimatedCu: cost.estimatedCu,
    vramSegments: base.vramSegments,
    conflicts: verifiedConflicts,
    ...(mergedAutoFix ? { autoFixPatch: mergedAutoFix } : {}),
    resolvedConfig: base.resolved,
  };
}
