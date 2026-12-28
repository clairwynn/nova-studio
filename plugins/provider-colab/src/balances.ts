import type { ComputeAccount } from '@stelaxis/plugin-sdk';

export const USAGE_STALE_AFTER_MS = 5 * 60 * 1000;
export type BalanceState = 'known' | 'unknown' | 'expired';

export function isBalance(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function accountState(account: ComputeAccount, now = Date.now()): BalanceState {
  const stamp = account.usageUpdatedAt;
  if (stamp !== undefined && stamp !== null &&
      (!Number.isSafeInteger(stamp) || stamp > now || now - stamp >= USAGE_STALE_AFTER_MS)) return 'expired';
  if (!isBalance(account.balanceCu) || account.stale || account.usageStale || stamp === null) {
    return stamp == null ? 'unknown' : 'expired';
  }
  return 'known';
}

export function poolState(accounts: readonly ComputeAccount[], now = Date.now()): BalanceState {
  if (!accounts.length || new Set(accounts.map(({ id }) => id)).size !== accounts.length) return 'unknown';
  const states = accounts.map((account) => accountState(account, now));
  if (states.includes('unknown')) return 'unknown';
  return states.includes('expired') ? 'expired' : 'known';
}

export function balanceText(amount: number | null | undefined, state: BalanceState): string {
  if (state === 'expired') return '已过期';
  if (state !== 'known' || !isBalance(amount)) return '未知';
  if (amount > 0 && amount < 0.1) return '<0.1 CU';
  return amount.toFixed(1) + ' CU';
}

/** Partial totals may look like available funds, particularly when the only known balance is zero. */
export function sumAccountValues(
  accounts: readonly ComputeAccount[],
  field: 'balanceCu' | 'burnRateCuPerHour',
): number | null {
  if (poolState(accounts) !== 'known') return null;
  let total = 0;
  for (const account of accounts) {
    const amount = account[field];
    if (!isBalance(amount)) return null;
    total += amount;
  }
  return Number.isFinite(total) ? Number(total.toPrecision(14)) : null;
}
