import type { HelperResponse } from './accountStore.js';
import { isBalance, USAGE_STALE_AFTER_MS } from './balances.js';
import type { AccountUsageSnapshot } from './usageMath.js';

const HISTORY_CAPACITY = 120;
type UsageRecord = Record<string, unknown>;

function missing(accountId: string, previous?: AccountUsageSnapshot): AccountUsageSnapshot {
  return {
    accountId, balanceCu: null, burnRateCuPerHour: null, etaHours: null, stale: true,
    assignmentsCount: previous?.assignmentsCount ?? 0, updatedAt: previous?.updatedAt ?? null,
    history: previous?.history ?? [],
  };
}

export function usageAt(snapshot: AccountUsageSnapshot, now: number): AccountUsageSnapshot {
  const { updatedAt, balanceCu } = snapshot;
  const stale = snapshot.stale !== false || !isBalance(balanceCu) || updatedAt === null ||
    !Number.isSafeInteger(updatedAt) || now < updatedAt || now - updatedAt >= USAGE_STALE_AFTER_MS;
  const current = stale ? missing(snapshot.accountId, snapshot) : snapshot;
  return { ...current, history: current.history.map((entry) => ({ ...entry })) };
}

function record(value: unknown): value is UsageRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Treat missing, failed or ambiguous account rows as failures of that refresh. Never retain a fresh old balance. */
export function applyUsageResponse(
  cache: Map<string, AccountUsageSnapshot>,
  ids: readonly string[],
  response: HelperResponse<unknown> | undefined,
  now: number,
): void {
  const data = response?.ok === true && !response.error ? response.data : null;
  const rows: unknown[] = record(data) && Array.isArray(data.accounts) ? data.accounts : [];
  const matches = new Map<string, UsageRecord | null>();
  for (const item of rows) {
    if (!record(item) || typeof item.id !== 'string' || !ids.includes(item.id)) continue;
    matches.set(item.id, matches.has(item.id) ? null : item);
  }
  for (const id of ids) {
    const prev = cache.get(id);
    const item = matches.get(id);
    if (!item || item.ok !== true || item.error != null || (item.stale !== undefined && item.stale !== false)
      || !isBalance(item.balance) || (item.rate != null && !isBalance(item.rate))
      || (item.assignments != null && (!isBalance(item.assignments) || !Number.isSafeInteger(item.assignments)))) {
      cache.set(id, missing(id, prev));
      continue;
    }
    const rate = item.rate ?? null;
    const eta = rate !== null && rate > 0.01 ? Math.round((item.balance / rate) * 10) / 10 : null;
    cache.set(id, {
      accountId: id, balanceCu: item.balance, burnRateCuPerHour: rate, assignmentsCount: item.assignments ?? 0,
      etaHours: eta !== null && Number.isFinite(eta) ? eta : null, updatedAt: now, stale: false,
      history: [...(prev?.history ?? []).slice(1 - HISTORY_CAPACITY), { ts: now, balanceCu: item.balance, rate }],
    });
  }
}

function isTransientRowError(row: unknown): boolean {
  if (!record(row) || row.ok === true) return false;
  const err = record(row.error) ? row.error : null;
  const kind = err?.kind ?? err?.code;
  return kind === 'network_error' || kind === 'timeout';
}

export async function readUsageWithRetry(
  read: () => Promise<HelperResponse<unknown>>,
): Promise<HelperResponse<unknown> | undefined> {
  const pending = () => read().catch(() => undefined);
  const first = await pending();
  const envelopeTransient =
    !first || first.error?.kind === 'network_error' || first.error?.kind === 'timeout' || (!first.ok && !first.error);
  const rows = record(first?.data) && Array.isArray(first.data.accounts) ? first.data.accounts : [];
  if (envelopeTransient || rows.some(isTransientRowError)) {
    return pending();
  }
  return first;
}
