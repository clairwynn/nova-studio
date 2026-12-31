import type { ComputeOverview, ComputeProvider, ComputeSession, GpuTier } from '@stelaxis/plugin-sdk';

export type RateSource = 'session' | 'reference';
export type HourlyQuote = { rate: number; rateSource: RateSource } | { rate: null; rateSource?: undefined };

const valid = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Never attribute an entire account's burn rate to a new GPU. Use a matching
 * session's attributed rate or the selected provider's offline reference price. */
export function hourlyQuote(
  provider: ComputeProvider, view: ComputeOverview, tier: GpuTier, reuse?: ComputeSession,
  variant?: { minimum: number; reference: number },
): HourlyQuote {
  const account = view.accounts.find(a => a.active && a.id === view.activeAccountId);
  if (account && !account.stale && !account.usageStale && view.connected && view.sessionsFresh === true) {
    const observations = (reuse ? [reuse] : view.sessions).filter(s =>
      s.accountId === account.id && s.providerId === provider.id && s.hardware === tier &&
      (!variant || (s.vramMib ?? 0) >= variant.minimum) &&
      s.status === 'running' && !s.unmanaged && s.releaseHold !== 'pending' && (reuse || !s.highMem) &&
      valid(s.estimatedRateCuPerHour));
    // A selected session always wins. For several equally applicable observations
    // prefer the largest current estimate to avoid depending on enumeration order.
    const live = observations.filter(s => s.estimatedRateSource !== 'reference');
    const usable = live.length ? live : observations;
    if (usable.length) return {
      rate: usable.reduce((max, s) => Math.max(max, s.estimatedRateCuPerHour!), 0),
      rateSource: live.length ? 'session' : 'reference',
    };
  }
  try {
    const rate = provider.getReferenceRateCuPerHour?.(tier, reuse?.highMem === true, reuse?.vramMib ?? variant?.reference);
    if (valid(rate)) return { rate, rateSource: 'reference' };
  } catch { /* A provider without a usable price cannot supply a budget quote. */ }
  return { rate: null };
}

export function estimateTrainingCu(seconds: number | null, rate: number | null, balance: number, floor: number) {
  if (seconds === null || !valid(rate)) return null;
  const cu = seconds / 3600 * rate;
  if (!Number.isFinite(cu) || cu < 0) throw new Error('预计用量无效');
  if (balance <= floor || balance < floor + cu) throw new Error('预计消耗将超过可用余额');
  return cu;
}
