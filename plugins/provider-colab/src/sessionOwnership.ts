import { computeSessionKey, type ComputeOverview, type ComputeSession, type Disposable, type PluginContext } from '@stelaxis/plugin-sdk';
import { randomUUID } from 'node:crypto';
import type { ColabDriver } from './driverTypes.js';

export function withLockOwners(ctx: Partial<Pick<PluginContext, 'runs'>>, overview: ComputeOverview): ComputeOverview {
  if (!ctx.runs?.getSessionLockOwner) return overview;
  return {
    ...overview,
    sessions: overview.sessions.map((session) => ({
      ...session, lockOwner: ctx.runs!.getSessionLockOwner!(computeSessionKey(session)),
    })),
  };
}

type ManualClaim = { ok: true; lock?: Disposable; session?: ComputeSession } | {
  ok: false; status: 409; body: { ok: false; code: 'SESSION_LOCKED' | 'SESSION_CHANGED'; fact: string; error: string };
};

function conflict(code: 'SESSION_LOCKED' | 'SESSION_CHANGED', fact: string): ManualClaim {
  return { ok: false, status: 409, body: { ok: false, code, fact, error: fact } };
}

/** A direct UI action has no training/Comfy run. Hold the same endpoint lock only while dispatching it. */
export async function claimManualSession(
  ctx: Pick<PluginContext, 'runs'>, driver: ColabDriver,
  target: { name: string; endpoint?: string; accountId?: string }, action: string,
): Promise<ManualClaim> {
  if (!ctx.runs?.acquireSessionLock) return { ok: true };
  const overview = await driver.getOverview(true);
  const accountId = target.accountId || overview.activeAccountId;
  const available = overview.sessions.filter((session) => session.accountId === accountId &&
    (!target.endpoint || session.endpoint === target.endpoint) &&
    (session.name === target.name || session.endpoint === target.name));
  const session = available[0];
  if (!accountId || !overview.sessionsFresh || available.length !== 1 || !session?.endpoint) {
    return conflict('SESSION_CHANGED', '当前会话身份无法确认');
  }
  const key = computeSessionKey(session);
  const lock = ctx.runs.acquireSessionLock(key, 'manual-' + randomUUID(), action);
  if (lock) return { ok: true, lock, session };
  const owner = ctx.runs.getSessionLockOwner?.(key);
  return conflict('SESSION_LOCKED', owner ? '会话正被任务 ' + owner.label + ' 占用' : '会话正被其他任务占用');
}
