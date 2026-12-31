import type { ComputeSession, ProvisionEvent } from '@stelaxis/plugin-sdk';
import type { SavedAccountMeta } from './accountStore.js';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import type { ProvisionerDeps } from './provisionerGuards.js';
import { notifyProvisionObserver } from './provisionObserver.js';
import { toReusedComputeSession } from './provisionerOps.js';
import { findPendingAllocation } from './pendingAllocStore.js';

const changes = new WeakMap<ColabLedgerStore, Set<string>>();

export class ComputeSessionChangedError extends Error {
  readonly code = 'compute_session_changed';
  constructor() { super('已核准会话无法确认'); }
}

/** Serialize the decisions that arm, cancel or release a physical endpoint. Never let a stale timer win. */
export async function withSessionChange<T>(
  ledger: ColabLedgerStore, endpoint: string, action: () => Promise<T>,
): Promise<T> {
  let active = changes.get(ledger);
  if (!active) {
    active = new Set<string>();
    changes.set(ledger, active);
  }
  if (!endpoint || active.has(endpoint)) throw new ComputeSessionChangedError();
  active.add(endpoint);
  try { return await action(); } finally { active.delete(endpoint); }
}

export function currentIdentity(ledger: ColabLedgerStore, session: ManagedSessionRecord): ManagedSessionRecord {
  const matches = ledger.listManaged().filter((row) =>
    row.endpoint === session.endpoint || (row.accountId === session.accountId && row.name === session.name));
  const current = matches[0];
  if (matches.length !== 1 || !current || current.name !== session.name || current.endpoint !== session.endpoint ||
      current.accountId !== session.accountId || current.startedAtMs !== session.startedAtMs ||
      current.hardware !== session.hardware || current.gpuName !== session.gpuName) throw new ComputeSessionChangedError();
  return current;
}

export async function protectReusedSession(
  deps: ProvisionerDeps, session: ManagedSessionRecord, owner: SavedAccountMeta, onEvent: (event: ProvisionEvent) => void,
  signal?: AbortSignal,
): Promise<ComputeSession> {
  return withSessionChange(deps.ledger, session.endpoint, async () => {
    const validate = () => {
      if (owner.id !== session.accountId || deps.accounts.getActiveAccountId() !== owner.id ||
          findPendingAllocation(deps.ledger, { accountId: owner.id, endpoint: session.endpoint, sessionName: session.name }) ||
          deps.accounts.isOAuthInProgress?.()) throw new ComputeSessionChangedError();
      return currentIdentity(deps.ledger, session);
    };
    const current = validate();
    // Persist protection before the first await. A failed cancellation must never enter a release path.
    deps.ledger.upsertManaged({ ...current, reused: true });
    if (current.watchdogArmed || current.autoStopAtMs !== null || current.policy.idleTimeoutSec !== null) {
      const cancelled = await deps.execRunner.updateWatchdogConfig(current.name, owner.id, {
        cancelled: true, deadline_epoch: null, idle_timeout_s: null,
      }).catch(() => false);
      if (!cancelled) {
        const message = '未能确认旧自动停卡任务已经取消，已暂停复用。原定时任务可能仍在运行。';
        const latest = validate();
        deps.ledger.upsertManaged({ ...latest, guardWarnings: [...new Set([...latest.guardWarnings, message])] });
        notifyProvisionObserver(() => deps.onChange());
        throw new Error(message);
      }
    }
    const latest = validate();
    const safe = {
      ...latest, reused: true, watchdogArmed: false, autoStopAtMs: null,
      policy: { ...latest.policy, maxRuntimeSec: null, idleTimeoutSec: null },
      guardWarnings: ['复用会话不自动停卡，使用期间持续计费'],
    };
    deps.ledger.upsertManaged(safe);
    notifyProvisionObserver(() => deps.onChange());
    if (signal?.aborted) throw new Error('复用已取消，原会话保留');
    notifyProvisionObserver(onEvent, { stage: 'ready', gpuName: safe.gpuName, vramMib: safe.vramMib, message: '已复用云端会话 ' + safe.name });
    return toReusedComputeSession(deps.providerId, safe, owner);
  });
}
