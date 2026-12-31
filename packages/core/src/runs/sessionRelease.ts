import { computeSessionKey, isTerminalRunStatus, type ComputeSession, type RunStatus } from '@stelaxis/plugin-sdk';
import type { StelaxisDatabase } from '../db/database.js';
import type { SessionLocks } from './sessionLocks.js';

type Hold = ComputeSession['releaseHold'];

export interface SessionReleaseState {
  releaseHold: Hold;
  reused: boolean;
}

const PRIORITY: Record<NonNullable<Hold>, number> = {
  reused: 1,
  busy: 2,
  paused: 3,
  unarchived: 4,
  pending: 5,
};

// Resolve the physical endpoint across all runs, including paused and failed
// jobs that are absent from the active list and the paginated history.
export function inspectSessionReleaseState(
  storage: StelaxisDatabase,
  locks: SessionLocks,
  session: ComputeSession,
  ignoreLockOwnerId?: string,
): SessionReleaseState {
  let hold: Hold;
  let reused = session.reused === true;
  const raise = (next: Hold) => {
    if (!next) return;
    if (next === 'reused') reused = true;
    if (!hold || PRIORITY[next] > PRIORITY[hold]) hold = next;
  };
  if (reused) raise('reused');
  const ownHold = Boolean(
    ignoreLockOwnerId && session.releaseHold === 'busy' && session.lockOwner?.ownerRunId === ignoreLockOwnerId,
  );
  if (session.releaseHold && !ownHold) raise(session.releaseHold);

  const hasEndpoint = session.endpoint !== undefined;
  const endpoint = session.endpoint?.trim() ?? '';
  if (!session.providerId?.trim() || !session.id?.trim() || (hasEndpoint && !endpoint)) {
    return { releaseHold: 'pending', reused };
  }

  const key = computeSessionKey(session);
  const localOwner = locks.owner(key);
  let locked = false;
  for (const owner of [session.lockOwner, localOwner]) {
    if (owner && (!ignoreLockOwnerId || owner.ownerRunId !== ignoreLockOwnerId)) {
      locked = true;
    }
  }

  const records = storage.db.prepare(`
    SELECT id, kind, status, session_json,
      CASE WHEN json_valid(config_json) THEN json_extract(config_json, '$.launchPending') ELSE 1 END AS pending,
      CASE WHEN json_valid(metrics_json) THEN
        CASE WHEN json_type(metrics_json, '$.deliveryState') = 'object' THEN
          json_type(metrics_json, '$.deliveryState.deliveryVerified') = 'true'
          AND json_type(metrics_json, '$.deliveryState.archivedAllRequiredTargets') = 'true'
          AND COALESCE(json_type(metrics_json, '$.deliveryState.retryable'), 'false') != 'true'
          AND (CASE WHEN json_type(metrics_json, '$.deliveryState.failedTargets') = 'array'
            THEN json_array_length(metrics_json, '$.deliveryState.failedTargets') = 0
            ELSE json_type(metrics_json, '$.deliveryState.failedTargets') IS NULL END)
          AND COALESCE(json_type(metrics_json, '$.delivered'), 'true') != 'false'
          AND COALESCE(json_type(metrics_json, '$.archivedAllRequiredTargets'), 'true') != 'false'
        ELSE
          json_type(metrics_json, '$.delivered') = 'true'
          AND json_type(metrics_json, '$.archivedAllRequiredTargets') = 'true'
        END
      ELSE 0 END AS archived
    FROM runs
    WHERE session_json IS NOT NULL
      AND (provider_id = ? OR (json_valid(session_json) AND json_extract(session_json, '$.providerId') = ?))
      AND CASE WHEN json_valid(session_json) THEN
        (? != '' AND TRIM(CAST(COALESCE(json_extract(session_json, '$.endpoint'), '') AS TEXT)) = ?) OR
        ((? = '' OR NULLIF(TRIM(CAST(COALESCE(json_extract(session_json, '$.endpoint'), '') AS TEXT)), '') IS NULL)
          AND json_extract(session_json, '$.id') = ?)
      ELSE 1 END
  `).iterate(session.providerId, session.providerId, endpoint, endpoint, endpoint, session.id);

  for (const row of records) {
    let attached: Partial<ComputeSession>;
    try { attached = JSON.parse(String(row.session_json)) as Partial<ComputeSession>; }
    catch { raise('pending'); continue; }
    if (!attached || attached.providerId !== session.providerId) { raise('pending'); continue; }
    if (attached.accountId && session.accountId && attached.accountId !== session.accountId) continue;
    if (attached.reused) raise('reused');
    if (row.pending) { raise('pending'); continue; }
    if (row.status === 'paused') {
      // Only the paused owner may waive its own hold after checkpoint review.
      raise(localOwner && row.id !== localOwner.ownerRunId ? 'pending' : 'paused');
      continue;
    }
    if (!isTerminalRunStatus(row.status as RunStatus)) {
      // A caller may waive its own startup/finish lock, never another live
      // job on the same endpoint. Keep terminal delivery holds visible too.
      if (localOwner && row.id !== localOwner.ownerRunId) raise('pending');
      else raise('busy');
    }
    else if (row.kind === 'train' && (row.status === 'failed' || row.archived !== 1)) raise('unarchived');
  }
  if ((hold === 'busy' || hold === 'paused') && reused && localOwner) hold = 'reused';
  return { releaseHold: hold ?? (locked ? 'busy' : undefined), reused };
}

export function sessionReleaseHold(
  storage: StelaxisDatabase,
  locks: SessionLocks,
  session: ComputeSession,
  ignoreLockOwnerId?: string,
): Hold {
  return inspectSessionReleaseState(storage, locks, session, ignoreLockOwnerId).releaseHold;
}
