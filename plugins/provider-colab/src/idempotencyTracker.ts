import type { ComputeSession } from '@stelaxis/plugin-sdk';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import {
  findPendingAllocation,
  isPendingManagedSentinel,
  type PendingAllocationRecord,
} from './pendingAllocStore.js';

export type IdempotencyLookup =
  | { status: 'none' }
  | { status: 'pending'; record: PendingAllocationRecord }
  | { status: 'match'; session: ManagedSessionRecord }
  | { status: 'account_mismatch'; session: ManagedSessionRecord };

export type IdempotencyInflightLookup =
  | { status: 'none' }
  | { status: 'match'; promise: Promise<ComputeSession>; expectedAccountId?: string }
  | { status: 'account_mismatch'; accountId: string };

function findLiveManagedByEndpoint(
  ledger: ColabLedgerStore,
  endpoint: string,
  accountId: string,
): ManagedSessionRecord | null {
  const direct = ledger.getManaged(endpoint, accountId);
  if (direct && !isPendingManagedSentinel(direct)) return direct;
  const list = ledger.listManaged();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const rec = list[i]!;
    if (!isPendingManagedSentinel(rec) && rec.endpoint === endpoint && rec.accountId === accountId) {
      return rec;
    }
  }
  return null;
}

function findLiveManagedByIdempotencyKey(ledger: ColabLedgerStore, key: string): ManagedSessionRecord | null {
  const list = ledger.listManaged();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const rec = list[i]!;
    if (!isPendingManagedSentinel(rec) && rec.idempotencyKey?.trim() === key) {
      return rec;
    }
  }
  return null;
}

export class IdempotencyTracker {
  private readonly inflight = new Map<string, { accountId: string; promise: Promise<ComputeSession>; expectedAccountId?: string }>();
  private readonly completed = new Map<string, { accountId: string; endpoint: string }>();

  constructor(private readonly maxCompleted = 50) {}

  private rememberCompleted(key: string, accountId: string, endpoint: string): void {
    this.completed.set(key, { accountId, endpoint });
    while (this.completed.size > this.maxCompleted) {
      const oldest = this.completed.keys().next().value;
      if (oldest) this.completed.delete(oldest);
      else break;
    }
  }

  lookup(ledger: ColabLedgerStore, accountId: string, key?: string): IdempotencyLookup {
    const k = key?.trim();
    if (!k) return { status: 'none' };
    const pending = findPendingAllocation(ledger, { idempotencyKey: k });
    if (pending) return { status: 'pending', record: pending };
    const hit = this.completed.get(k);
    if (hit) {
      const live = findLiveManagedByEndpoint(ledger, hit.endpoint, hit.accountId);
      if (live) {
        return live.accountId === accountId
          ? { status: 'match', session: live }
          : { status: 'account_mismatch', session: live };
      }
      this.completed.delete(k);
    }
    const persisted = findLiveManagedByIdempotencyKey(ledger, k);
    if (persisted) {
      this.rememberCompleted(k, persisted.accountId, persisted.endpoint);
      return persisted.accountId === accountId
        ? { status: 'match', session: persisted }
        : { status: 'account_mismatch', session: persisted };
    }
    return { status: 'none' };
  }

  findLive(ledger: ColabLedgerStore, accountId: string, key?: string): ManagedSessionRecord | null {
    const res = this.lookup(ledger, accountId, key);
    return res.status === 'match' ? res.session : null;
  }

  lookupInflight(accountId: string, key?: string): IdempotencyInflightLookup {
    const k = key?.trim();
    if (!k) return { status: 'none' };
    const entry = this.inflight.get(k);
    if (!entry) return { status: 'none' };
    return entry.accountId === accountId
      ? { status: 'match', promise: entry.promise, expectedAccountId: entry.expectedAccountId }
      : { status: 'account_mismatch', accountId: entry.accountId };
  }

  getInflight(accountId: string, key: string): Promise<ComputeSession> | undefined {
    const res = this.lookupInflight(accountId, key);
    return res.status === 'match' ? res.promise : undefined;
  }

  async track(initialAccountId: string, key: string, promise: Promise<ComputeSession>, expectedAccountId?: string): Promise<ComputeSession> {
    const k = key.trim();
    if (!k) return promise;
    this.inflight.set(k, { accountId: initialAccountId, promise, expectedAccountId });
    try {
      const sess = await promise;
      if (sess.endpoint && sess.accountId) this.rememberCompleted(k, sess.accountId, sess.endpoint);
      return sess;
    } finally {
      if (this.inflight.get(k)?.promise === promise) this.inflight.delete(k);
    }
  }
}
