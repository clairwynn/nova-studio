import type { ComputeProvider, GpuTier } from '@stelaxis/plugin-sdk';

type Limits = ComputeProvider['fallbackVramMib'];

/** Only the managed engine uses the native BF16 runtime probe. Script precision is user-defined. */
export function requiresNativeBf16(mode: unknown, config?: Record<string, unknown>): boolean {
  const runtime = config?.runtime;
  return mode === 'engine' && typeof runtime === 'object' && runtime !== null &&
    'mixedPrecision' in runtime && runtime.mixedPrecision === 'bf16';
}

export const t4PrecisionIssue = 'T4 不支持原生 BF16。请改选显卡，或在训练参数中选择兼容的混合精度。';

export function providerMinimum(minMib: number | undefined) {
  if (minMib === undefined) return 0;
  if (!Number.isSafeInteger(minMib) || minMib < 0) throw new Error('算力插件的最小显存设置无效');
  return minMib;
}

/** A zero on the training sheet has always inherited the provider's default on new GPUs. */
export function effectiveMinimum(hardware: GpuTier, minMib: number, reuse: boolean, defaultMib?: number) {
  return minMib || reuse || hardware === 'CPU' ? minMib : providerMinimum(defaultMib);
}

function bound(tier: GpuTier, limits: Limits) {
  const n = limits && Object.hasOwn(limits, tier) ? limits[tier] : undefined;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** Only expose declared capacities for tiers used by this workbench. */
export function publicTierLimits(tiers: readonly GpuTier[], limits: Limits): Limits {
  if (limits === undefined) return undefined;
  const result: Partial<Record<GpuTier, number>> = {};
  for (const tier of tiers) {
    const mib = bound(tier, limits);
    if (mib) result[tier] = mib;
  }
  return result;
}

/** Only an explicit larger variant can raise the primary estimate. Never use this for downgrades. */
export function primaryCapacityGb(tier: GpuTier, nominalGb: number, minMib: number, larger: Limits) {
  if (!nominalGb || minMib <= nominalGb * 1024) return nominalGb;
  return Math.max(nominalGb, bound(tier, larger) / 1024);
}

export function fallbackCapacityMib(tier: GpuTier, nominalGb: number, limits: Limits) {
  const nominal = nominalGb * 1024;
  return limits === undefined ? nominal : Math.min(nominal, bound(tier, limits));
}

export function meetsFallbackMinimum(tier: GpuTier, nominalGb: number, minMib: number, limits: Limits) {
  const capacity = fallbackCapacityMib(tier, nominalGb, limits);
  return capacity > 0 && capacity >= minMib;
}
