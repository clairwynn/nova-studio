import type {
  ComputeProvider,
  ComputeSession,
  GpuTier,
  ModelProfile,
  TrainingEngine,
} from '@stelaxis/plugin-sdk';
import type { PreflightActionHint, TrainerPreflightCheckItem } from './preflightTypes.js';
import {
  evaluateTrainingEstimate,
  resolveGpuVramGb,
  type EstimateConflict,
  type EstimateResult,
} from './validator.js';

export const VRAM_WARNING_RATIO = 0.92;
export const VRAM_PROBE_TIMEOUT_MS = 15_000;
export const NVIDIA_SMI_VRAM_CMD =
  'nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits';

const RATIO_EPSILON = 1e-9;

export interface CheckVramPreflightOptions {
  engine?: TrainingEngine | null;
  profile: ModelProfile;
  hardware: GpuTier;
  gpuVramGb?: number;
  highMem?: boolean;
  config?: Record<string, unknown>;
  phase?: 'pre_acquire' | 'post_acquire';
  estimate?: EstimateResult;
  vramSource?: 'nvidia-smi' | 'session' | 'tier';
}

export interface VramPreflightResult {
  check: TrainerPreflightCheckItem;
  estimate: EstimateResult;
  estimatedVramGb: number;
  availableVramGb: number;
  ratio: number;
  autoFixPatch?: Record<string, unknown>;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const formatGb = (v: number): string => (Number.isFinite(v) ? v.toFixed(1) : '0.0');
const formatPct = (ratio: number): string =>
  Number.isFinite(ratio) ? `${(ratio * 100).toFixed(1)}%` : 'N/A';
const hasPatchKeys = (patch?: Record<string, unknown>): patch is Record<string, unknown> =>
  Boolean(patch && Object.keys(patch).length > 0);
const buildErrorAction = (autoFixPatch?: Record<string, unknown>): PreflightActionHint =>
  hasPatchKeys(autoFixPatch)
    ? { kind: 'apply_autofix', label: '自动开启低显存策略', autoFixPatch }
    : { kind: 'switch_gpu', label: '切换更高显存显卡' };

function mergeConfigWithPatch(
  base: Record<string, unknown> | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(base ?? {}), ...patch };
  if (typeof patch.quantizeMode === 'string') {
    delete next.qtype;
    if (patch.quantize === undefined) next.quantize = patch.quantizeMode.trim().toLowerCase() !== 'none';
  }
  return next;
}

export function parseNvidiaSmiVramMib(stdout: string): number | undefined {
  if (typeof stdout !== 'string' || !stdout.trim()) return undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^(\d+(?:\.\d+)?)(?:\s*MiB)?$/i.exec(rawLine.trim());
    if (!match) continue;
    const mib = Number(match[1]);
    if (Number.isFinite(mib) && mib > 0) return mib;
  }
  return undefined;
}

export async function probeRemoteGpuVramGb(
  provider: Pick<ComputeProvider, 'exec'>,
  session: ComputeSession,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (signal?.aborted) throw new Error('云端显存探测已取消');
  try {
    const res = await provider.exec(session, NVIDIA_SMI_VRAM_CMD, { timeoutMs: VRAM_PROBE_TIMEOUT_MS, signal });
    if (res.ok) {
      const mib = parseNvidiaSmiVramMib(res.stdout);
      if (mib !== undefined) return mib / 1024;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  if (typeof session.vramMib === 'number' && Number.isFinite(session.vramMib) && session.vramMib > 0) {
    return session.vramMib / 1024;
  }
  return undefined;
}

function resolveVramAutoFixPatch(
  opts: CheckVramPreflightOptions,
  estimate: EstimateResult,
  availableVramGb: number,
  vramConflicts: readonly EstimateConflict[],
  profileRuleIds: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (hasPatchKeys(estimate.autoFixPatch)) return estimate.autoFixPatch;
  const merged: Record<string, unknown> = {};
  for (const c of vramConflicts) {
    if (hasPatchKeys(c.autoFixPatch)) Object.assign(merged, c.autoFixPatch);
  }
  if (!hasPatchKeys(merged)) return undefined;
  const reEval = evaluateTrainingEstimate({
    engine: opts.engine, profile: opts.profile, hardware: opts.hardware,
    gpuVramGb: availableVramGb, highMem: opts.highMem,
    config: mergeConfigWithPatch(estimate.resolvedConfig, merged),
  });
  const stillBlocked =
    reEval.estimatedVramGb > availableVramGb + RATIO_EPSILON ||
    reEval.conflicts.some(
      (c) => c.severity === 'error' &&
        (c.id === 'vram-hardware-insufficient' || c.id === 'vram-budget-exceeded' || profileRuleIds.has(c.id)),
    );
  return stillBlocked ? undefined : merged;
}

function findWarningLowVramPatch(
  opts: CheckVramPreflightOptions,
  estimate: EstimateResult,
  availableVramGb: number,
): Record<string, unknown> | undefined {
  const targetGb = availableVramGb * VRAM_WARNING_RATIO;
  if (!(targetGb > 0)) return undefined;
  const tightProfile: ModelProfile = {
    ...opts.profile,
    vram: { ...opts.profile.vram, minSupportedVramGb: Math.min(opts.profile.vram.minSupportedVramGb, targetGb) },
  };
  const tightEst = evaluateTrainingEstimate({
    engine: opts.engine, profile: tightProfile, hardware: opts.hardware,
    gpuVramGb: targetGb, highMem: opts.highMem, config: opts.config,
  });
  const candidate = tightEst.autoFixPatch ?? tightEst.conflicts.find((c) => c.id === 'vram-budget-exceeded')?.autoFixPatch;
  if (!hasPatchKeys(candidate)) return undefined;
  const verify = evaluateTrainingEstimate({
    engine: opts.engine, profile: opts.profile, hardware: opts.hardware,
    gpuVramGb: availableVramGb, highMem: opts.highMem,
    config: mergeConfigWithPatch(opts.config, candidate),
  });
  return verify.estimatedVramGb < estimate.estimatedVramGb - 1e-6 && !verify.conflicts.some((c) => c.severity === 'error')
    ? candidate
    : undefined;
}

export function checkVramPreflight(opts: CheckVramPreflightOptions): VramPreflightResult {
  const phase = opts.phase ?? 'pre_acquire';
  const label = phase === 'post_acquire' ? '云端实卡显存核验' : '显存估算核验';
  const resolvedGpuVramGb = resolveGpuVramGb(opts.hardware, { gpuVramGb: opts.gpuVramGb, highMem: opts.highMem });
  const reuseEstimate = opts.estimate !== undefined && Math.abs(opts.estimate.gpuVramGb - resolvedGpuVramGb) <= 1e-6;
  const estimate = reuseEstimate
    ? opts.estimate!
    : evaluateTrainingEstimate({
        engine: opts.engine, profile: opts.profile, hardware: opts.hardware,
        gpuVramGb: resolvedGpuVramGb > 0 ? resolvedGpuVramGb : opts.gpuVramGb,
        highMem: opts.highMem, config: opts.config,
      });

  const estimatedVramGb = estimate.estimatedVramGb;
  const availableVramGb = estimate.gpuVramGb;
  const ratio = availableVramGb > 0 ? estimatedVramGb / availableVramGb : Number.POSITIVE_INFINITY;
  const metrics: Record<string, number | string | boolean> = {
    estimatedVramGb: round2(estimatedVramGb), availableVramGb: round2(availableVramGb),
    warningRatio: VRAM_WARNING_RATIO,
    ...(Number.isFinite(ratio) ? { ratio: round4(ratio) } : {}),
    ...(opts.vramSource ? { source: opts.vramSource } : {}),
  };

  const profileRuleIds = new Set(opts.profile.conflictRules.map((r) => r.id));
  const hwConflict = estimate.conflicts.find((c) => c.id === 'vram-hardware-insufficient' && c.severity === 'error');
  const isHardwareInsufficient =
    availableVramGb <= 0 || availableVramGb < opts.profile.vram.minSupportedVramGb - RATIO_EPSILON || Boolean(hwConflict);
  const exceedsVram = availableVramGb > 0 && estimatedVramGb > availableVramGb + RATIO_EPSILON;
  const vramBudgetConflict = estimate.conflicts.find((c) => c.id === 'vram-budget-exceeded' && c.severity === 'error');
  const vramRuleErrors = estimate.conflicts.filter((c) => c.severity === 'error' && profileRuleIds.has(c.id));
  const vramRuleWarnings = estimate.conflicts.filter((c) => c.severity === 'warning' && profileRuleIds.has(c.id));
  const cardDesc = phase === 'post_acquire' ? '云端实卡' : opts.hardware;
  const makeResult = (check: TrainerPreflightCheckItem, autoFixPatch?: Record<string, unknown>): VramPreflightResult => ({
    check, estimate, estimatedVramGb, availableVramGb, ratio, ...(autoFixPatch ? { autoFixPatch } : {}),
  });

  if (isHardwareInsufficient) {
    const detail = hwConflict?.message ??
      `${cardDesc}可用显存 ${formatGb(availableVramGb)} GB 低于最低要求 ${formatGb(opts.profile.vram.minSupportedVramGb)} GB，请切换更高显存显卡`;
    return makeResult({
      id: 'vram', phase, label, ok: false, severity: 'error',
      code: 'vram-hardware-insufficient', detail, action: buildErrorAction(), metrics,
    });
  }

  if (exceedsVram || vramRuleErrors.length > 0) {
    const blockingList = [...(vramBudgetConflict ? [vramBudgetConflict] : []), ...vramRuleErrors];
    const autoFixPatch = resolveVramAutoFixPatch(opts, estimate, availableVramGb, blockingList, profileRuleIds);
    const detail = exceedsVram
      ? `预估显存 ${formatGb(estimatedVramGb)} GB 超出${cardDesc}可用显存 ${formatGb(availableVramGb)} GB（${formatPct(ratio)}）`
      : vramRuleErrors[0]!.message;
    return makeResult({
      id: 'vram', phase, label, ok: false, severity: 'error',
      code: exceedsVram ? 'vram-budget-exceeded' : vramRuleErrors[0]!.id,
      detail, action: buildErrorAction(autoFixPatch), metrics,
    }, autoFixPatch);
  }

  if (estimatedVramGb > availableVramGb * VRAM_WARNING_RATIO + RATIO_EPSILON) {
    const warningPatch = findWarningLowVramPatch(opts, estimate, availableVramGb);
    return makeResult({
      id: 'vram', phase, label, ok: true, severity: 'warning', code: 'vram-near-limit',
      detail: `预估显存 ${formatGb(estimatedVramGb)} GB 占${cardDesc}显存 ${formatGb(availableVramGb)} GB 的 ${formatPct(ratio)}（超过 92% 警戒线）`,
      ...(warningPatch ? { action: { kind: 'apply_autofix', label: '自动开启低显存策略', autoFixPatch: warningPatch } } : {}),
      metrics,
    }, warningPatch);
  }

  if (vramRuleWarnings.length > 0) {
    const firstWarn = vramRuleWarnings[0]!;
    const warnPatch = hasPatchKeys(firstWarn.autoFixPatch) ? firstWarn.autoFixPatch : undefined;
    return makeResult({
      id: 'vram', phase, label, ok: true, severity: 'warning', code: firstWarn.id, detail: firstWarn.message,
      ...(warnPatch ? { action: { kind: 'apply_autofix', label: '自动开启低显存策略', autoFixPatch: warnPatch } } : {}),
      metrics,
    }, warnPatch);
  }

  return makeResult({
    id: 'vram', phase, label, ok: true, severity: 'ok', code: 'vram-ok',
    detail: `预估显存 ${formatGb(estimatedVramGb)} GB / ${cardDesc} ${formatGb(availableVramGb)} GB（${formatPct(ratio)}），余量充足`,
    metrics,
  });
}
