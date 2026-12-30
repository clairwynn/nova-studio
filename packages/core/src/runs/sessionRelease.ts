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
  unarchived: 2,
  busy: 3,
  paused: 4,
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
  for (const owner of [session.lockOwner, locks.owner(key)]) {
    if (owner && (!ignoreLockOwnerId || owner.ownerRunId !== ignoreLockOwnerId)) {
      raise('busy');
    }
  }

  const records = storage.db.prepare(`
    SELECT kind, status, session_json,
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
    if (row.status === 'paused') { raise('paused'); continue; }
    if (!isTerminalRunStatus(row.status as RunStatus)) raise('busy');
    else if (row.kind === 'train' && (row.status === 'failed' || row.archived !== 1)) raise('unarchived');
  }
  return { releaseHold: hold, reused };
}

export function sessionReleaseHold(
  storage: StelaxisDatabase,
  locks: SessionLocks,
  session: ComputeSession,
  ignoreLockOwnerId?: string,
): Hold {
  return inspectSessionReleaseState(storage, locks, session, ignoreLockOwnerId).releaseHold;
}
