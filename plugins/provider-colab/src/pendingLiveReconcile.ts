import type { ComputeSession } from '@stelaxis/plugin-sdk';
import type { ColabLedgerStore } from './ledger.js';
import { isPendingManagedSentinel, listPendingAllocations, recordPendingAllocation } from './pendingAllocStore.js';

/** Non-destructive sync enrichment during UsageTracker refresh ticks when `cli-sessions` maps `sessionName -> endpoint`. */
export function reconcilePendingFromLiveSessions(ledger: ColabLedgerStore, liveSessions: readonly ComputeSession[]): void {
  const pending = listPendingAllocations(ledger);
  if (pending.length === 0) return;
  const managedEps = new Set(ledger.listManaged().filter((m) => !isPendingManagedSentinel(m) && Boolean(m.endpoint)).map((m) => `${m.accountId}:${m.endpoint}`));
  const ownedPendingEps = new Set(pending.filter((p) => Boolean(p.endpoint)).map((p) => `${p.accountId}:${p.endpoint}`));
  for (const rec of pending) {
    if (rec.endpoint) continue;
    const hit = liveSessions.find((s) =>
      s.unmanaged === true && s.accountId === rec.accountId && Boolean(s.endpoint) && s.name === rec.sessionName &&
      !managedEps.has(`${rec.accountId}:${s.endpoint}`) && !ownedPendingEps.has(`${rec.accountId}:${s.endpoint}`),
    );
    if (!hit?.endpoint) continue;
    ownedPendingEps.add(`${rec.accountId}:${hit.endpoint}`);
    recordPendingAllocation(ledger, {
      accountId: rec.accountId, idempotencyKey: rec.idempotencyKey, sessionName: rec.sessionName,
      hardware: rec.hardware, endpoint: hit.endpoint, reason: rec.reason, detail: rec.detail,
    });
  }
}
