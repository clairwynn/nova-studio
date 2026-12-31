import {
  computeSessionKey, pendingForSession,
  type ComputeOverview, type ComputePendingAllocation, type ComputeSession, type Disposable,
  type PluginContext, type PluginHttpResponse,
} from '@stelaxis/plugin-sdk';
import { randomUUID } from 'node:crypto';
import type { ColabDriver } from './driverTypes.js';
import { isG4Tier, protectsSession } from './sessionProtection.js';

export type ManualClaimMode = 'lock_only' | 'manual_stop' | 'deadline' | 'disarm';

function mergePending(
  overview: ComputeOverview,
  extra?: readonly ComputePendingAllocation[],
): ComputeOverview {
  const list = [
    ...(overview.pendingAllocations ?? []),
    ...(extra && extra !== overview.pendingAllocations ? extra : []),
  ];
  return list.length ? { ...overview, pendingAllocations: list } : overview;
}

export function withLockOwners(
  ctx: Partial<Pick<PluginContext, 'runs'>>,
  overview: ComputeOverview,
  pendingAllocations?: readonly ComputePendingAllocation[],
): ComputeOverview {
  const withPending = mergePending(overview, pendingAllocations);
  return {
    ...withPending,
    sessions: withPending.sessions.map((session) => {
      const releaseHold = session.releaseHold === 'pending' || pendingForSession(withPending, session)
        ? 'pending' as const
        : ctx.runs?.getSessionReleaseHold?.(session) ?? session.releaseHold;
      const lockOwner = ctx.runs?.getSessionLockOwner
        ? ctx.runs.getSessionLockOwner(computeSessionKey(session))
        : session.lockOwner;
      return { ...session, ...(releaseHold ? { releaseHold } : {}), ...(lockOwner !== undefined ? { lockOwner } : {}) };
    }),
  };
}

export type DeadlineClaim = { ownerRunId: string; session: ComputeSession };
export type ManualClaim =
  | { ok: true; lock?: Disposable; session?: ComputeSession; deadlineClaim?: DeadlineClaim }
  | { ok: false; status: 409; body: { ok: false; code: 'SESSION_LOCKED' | 'SESSION_CHANGED'; fact: string; error: string } };

function conflict(code: 'SESSION_LOCKED' | 'SESSION_CHANGED', fact: string): ManualClaim {
  return { ok: false, status: 409, body: { ok: false, code, fact, error: fact } };
}

function hasPendingForTarget(
  pending: readonly ComputePendingAllocation[] | undefined,
  target: { name: string; endpoint?: string; accountId?: string },
): boolean {
  if (!pending?.length) return false;
  return pending.some((item) =>
    (target.endpoint && item.endpoint === target.endpoint) ||
    ((!item.accountId || !target.accountId || item.accountId === target.accountId) &&
      (item.sessionName === target.name || item.endpoint === target.name)));
}

/** A direct UI action has no training/Comfy run. Hold the same endpoint lock only while dispatching it. */
export async function claimManualSession(
  ctx: Partial<Pick<PluginContext, 'runs'>>,
  driver: ColabDriver,
  target: { name: string; endpoint?: string; accountId?: string },
  action: string,
  modeOrDeadline: ManualClaimMode | boolean = 'lock_only',
): Promise<ManualClaim> {
  const mode: ManualClaimMode = typeof modeOrDeadline === 'boolean'
    ? (modeOrDeadline ? 'deadline' : 'lock_only')
    : modeOrDeadline;
  const driverPending = driver.listPendingAllocations?.();
  if (mode === 'manual_stop' && (!target.accountId || !target.endpoint)) {
    return conflict('SESSION_CHANGED', '请刷新后按账号和会话端点确认停卡');
  }
  if (!ctx.runs) {
    if (mode !== 'lock_only' && hasPendingForTarget(driverPending, target)) {
      return conflict('SESSION_LOCKED', '会话仍在使用、待核对或尚未完成归档');
    }
    return { ok: true };
  }
  const overview = await driver.getOverview(true);
  const accountId = target.accountId || overview.activeAccountId;
  const available = overview.sessions.filter((session) => session.accountId === accountId &&
    (!target.endpoint || session.endpoint === target.endpoint) &&
    (session.name === target.name || session.endpoint === target.name));
  const session = available[0];
  if (!accountId || !overview.sessionsFresh || available.length !== 1 || !session?.endpoint) {
    return conflict('SESSION_CHANGED', '当前会话身份无法确认');
  }
  const hasPending = pendingForSession(mergePending(overview, driver.listPendingAllocations?.()), session);
  const hostHold = ctx.runs.getSessionReleaseHold?.(session);
  if (mode === 'lock_only' && (session.releaseHold === 'pending' || hostHold === 'pending' || hasPending)) {
    return conflict('SESSION_LOCKED', '会话身份待核实，暂不可执行操作');
  }
  if (mode === 'deadline') {
    if (session.status !== 'running' || protectsSession(session) || session.releaseHold || hostHold || hasPending) {
      return conflict('SESSION_LOCKED', '受保护、占用中、待核对或未归档会话不可设置自动停卡');
    }
  } else if (mode === 'manual_stop') {
    if (!overview.connected || !overview.canMutate || session.lockOwner || isG4Tier(session.hardware, session.gpuName) ||
        overview.sessions.filter(item => item.endpoint === session.endpoint).length !== 1) {
      return conflict('SESSION_LOCKED', '受保护会话或无法核实身份的会话保持连接');
    }
    const blocksManualStop = (hold?: ComputeSession['releaseHold']) => Boolean(hold && hold !== 'reused');
    if (session.status !== 'running' || blocksManualStop(session.releaseHold) || blocksManualStop(hostHold) || hasPending) {
      return conflict('SESSION_LOCKED', '会话仍在使用、待核对或尚未完成归档');
    }
  }
  if (!ctx.runs.acquireSessionLock) {
    return mode === 'lock_only'
      ? { ok: true, session }
      : conflict('SESSION_LOCKED', '当前无法核实会话独占状态');
  }
  const key = computeSessionKey(session);
  const ownerRunId = 'manual-' + randomUUID();
  const lock = ctx.runs.acquireSessionLock(key, ownerRunId, action);
  if (!lock) {
    const owner = ctx.runs.getSessionLockOwner?.(key);
    return conflict('SESSION_LOCKED', owner ? '会话正由任务 ' + owner.label + ' 使用' : '会话正被其他任务使用');
  }
  return { ok: true, lock,
    session: mode === 'manual_stop' ? { ...session, lockOwner: { ownerRunId, label: action } } : session,
    deadlineClaim: mode === 'deadline' ? { ownerRunId, session } : undefined };
}

export interface ManualTargetPayload {
  sessionName?: string;
  endpoint?: string;
  accountId?: string;
}

export async function withManualSession(
  ctx: Partial<Pick<PluginContext, 'runs'>>,
  driver: ColabDriver,
  payload: ManualTargetPayload,
  label: string,
  mode: ManualClaimMode,
  operation: (target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>, session?: ComputeSession, claim?: DeadlineClaim) => Promise<unknown>,
): Promise<PluginHttpResponse> {
  const target = { name: payload.sessionName || payload.endpoint || '', endpoint: payload.endpoint, accountId: payload.accountId };
  const claim = await claimManualSession(ctx, driver, target, label, mode);
  if (!claim.ok) return { status: claim.status, body: claim.body };
  try {
    return { body: await operation(claim.session ?? target, claim.session, claim.deadlineClaim) };
  } finally {
    await claim.lock?.dispose();
  }
}
