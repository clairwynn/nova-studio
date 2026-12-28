import { hardwareRateKey } from './ledger.js';
import { isG4Tier } from './sessionProtection.js';

/** Published Colab fallback hourly CU rates (verified against Colab pricing). */
export const PUBLISHED_RATES_CU_PER_HOUR: Record<string, number> = {
  'CPU:STD': 0.08,
  'CPU:HIGH': 0.26,
  'T4:STD': 1.07,
  'T4:HIGH': 1.41,
  L4: 1.54,
  G4: 11.2,
  'A100:40G': 9.59,
  'A100:80G': 13.1,
  H100: 18.05,
  V5E1: 2.92,
  V6E1: 4.08,
};

export { USAGE_STALE_AFTER_MS } from './balances.js';
const MAX_SPEND_TICK_HOURS = 24;

export interface AccountUsageSnapshot {
  accountId: string;
  balanceCu: number | null;
  burnRateCuPerHour: number | null;
  assignmentsCount: number;
  etaHours: number | null;
  updatedAt: number | null;
  stale: boolean;
  history: { ts: number; balanceCu: number; rate: number | null }[];
}

export interface RemoteAssignment {
  endpoint: string;
  accelerator: string;
  variant: string;
  shape: string;
  proxyHost: string | null;
}

export interface CliSessionEntry {
  name: string;
  endpoint: string;
  createdAt?: string;
}

export function extractRegionFromProxyHost(proxyHost?: string | null): string | undefined {
  if (!proxyHost) return undefined;
  const m = proxyHost.match(/\.([a-z]+-[a-z0-9]+\d)\.prod\./i);
  return m ? m[1] : undefined;
}

export function normalizeHardwareName(raw: string, variant?: string): string {
  if (isG4Tier(raw, variant)) return 'G4';
  const up = (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (up.includes('H100')) return 'H100';
  if (up.includes('A100')) return 'A100';
  if (up.includes('L4')) return 'L4';
  if (up.includes('G4')) return 'G4';
  if (up.includes('T4')) return 'T4';
  if (up.includes('V6E1')) return 'V6E1';
  if (up.includes('V5E1')) return 'V5E1';
  if ((variant || '').toUpperCase().includes('TPU')) return 'V5E1';
  if (!up || up === 'NONE' || up === 'CPU') return 'CPU';
  return up;
}

export function getFallbackRateCuPerHour(
  hardware: string,
  highMem: boolean,
  vramMib: number | undefined,
  getMeasured: (key: string) => number | null,
): number {
  const key = hardwareRateKey(hardware, highMem, vramMib);
  const measured = getMeasured(key);
  if (measured !== null && measured > 0) return measured;
  return PUBLISHED_RATES_CU_PER_HOUR[key] ?? 1.5;
}

export interface RateAttributionInput {
  accountRateCuPerHour: number | null;
  sessions: { id: string; hardware: string; highMem: boolean; vramMib?: number; unmanaged: boolean }[];
  getMeasured: (key: string) => number | null;
}

export function attributeSessionRates(input: RateAttributionInput): Map<string, number> {
  const out = new Map<string, number>();
  if (input.sessions.length === 0) return out;
  const weights = input.sessions.map((s) => ({
    id: s.id,
    w: getFallbackRateCuPerHour(s.hardware, s.highMem, s.vramMib, input.getMeasured),
  }));
  const sumW = weights.reduce((acc, x) => acc + x.w, 0);
  if (input.accountRateCuPerHour !== null && input.accountRateCuPerHour > 0 && sumW > 0) {
    for (const item of weights) {
      out.set(item.id, Math.round(((item.w / sumW) * input.accountRateCuPerHour) * 100) / 100);
    }
  } else {
    for (const item of weights) {
      out.set(item.id, item.w);
    }
  }
  return out;
}

/**
 * Pure spend accumulator step: advances `estimatedSpendCu` and ALWAYS advances `lastSpendTickMs`,
 * even across gaps > 1 hour (capped at MAX_SPEND_TICK_HOURS so cost guards never freeze).
 */
export function advanceManagedSpend(opts: {
  estimatedSpendCu: number;
  lastSpendTickMs: number;
  rateCuPerHour: number;
  nowMs: number;
}): { estimatedSpendCu: number; lastSpendTickMs: number; changed: boolean } {
  const dtHours = Math.max(0, (opts.nowMs - opts.lastSpendTickMs) / 3_600_000);
  if (dtHours <= 0 || opts.rateCuPerHour <= 0) {
    return {
      estimatedSpendCu: opts.estimatedSpendCu,
      lastSpendTickMs: opts.lastSpendTickMs,
      changed: false,
    };
  }
  const boundedHours = Math.min(dtHours, MAX_SPEND_TICK_HOURS);
  const nextSpend = Math.round((opts.estimatedSpendCu + boundedHours * opts.rateCuPerHour) * 1000) / 1000;
  return {
    estimatedSpendCu: nextSpend,
    lastSpendTickMs: opts.nowMs,
    changed: true,
  };
}
