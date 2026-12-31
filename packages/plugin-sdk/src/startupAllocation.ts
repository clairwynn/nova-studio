import { computeSessionKey, type ComputeOverview, type ComputeProvider, type ComputeSession } from './compute.js';
import type { PluginContext } from './plugin.js';

const rollingBack = new WeakMap<PluginContext['runs'], Set<string>>();

export function sameComputeSession(a: ComputeSession, b: ComputeSession): boolean {
  return !!a.accountId && !!a.startedAt && !!a.endpoint && !!a.id && a.providerId === b.providerId &&
    a.accountId === b.accountId && a.startedAt === b.startedAt && a.endpoint === b.endpoint &&
    a.id === b.id && a.name === b.name && a.hardware === b.hardware;
}

/** A receipt still under reconciliation cannot authorize an automatic release. */
export function pendingForSession(overview: ComputeOverview, session: ComputeSession): boolean {
  return overview.pendingAllocations?.some(item => item.endpoint === session.endpoint ||
    ((!item.accountId || item.accountId === session.accountId) && item.sessionName === session.name)) ?? false;
}

const safeTier = (s: ComputeSession) => /^(?:T4|L4|A100|H100|CPU)$/.test(s.hardware)
  && !/(?:^|[^a-z0-9])g4(?:$|[^a-z0-9])|rtx[\s_-]*pro[\s_-]*6000/i.test(s.gpuName ?? '');

export interface StartupAllocation {
  provider: ComputeProvider;
  session: ComputeSession;
  runId: string;
  accountId: string;
  hardware: string;
  requestedReuse: boolean;
}

/** Called before any workload may have started. Never fall back to name-based release. */
export async function rollbackStartup(ctx: Pick<PluginContext, 'runs' | 'events'>, input: StartupAllocation) {
  const { provider, session, runId, accountId, hardware, requestedReuse } = input;
  if (requestedReuse || session.reused !== false || !safeTier(session) || session.unmanaged ||
      session.status !== 'running' || session.hardware !== hardware || session.providerId !== provider.id ||
      !accountId || session.accountId !== accountId || !session.endpoint || !session.startedAt) return false;
  const warn = () => {
    const message = '无法安全回收新会话 ' + session.name + '，请到算力页核对运行状态与费用';
    ctx.runs.appendLog(runId, 'warn', message);
    ctx.events.emit({ type: 'notification', level: 'error', title: '需要核对算力', body: message });
    return false;
  };
  const key = computeSessionKey(session);
  const eligible = (s: ComputeSession) => {
    const owner = ctx.runs.getSessionLockOwner?.(key);
    if ((owner && owner.ownerRunId !== runId) || (s.lockOwner && s.lockOwner.ownerRunId !== runId)) return false;
    // A local rollout can report our own startup lock as busy. No other hold is ours to waive.
    return [s.releaseHold, ctx.runs.getSessionReleaseHold?.(s)].every(hold =>
      !hold || (hold === 'busy' && owner?.ownerRunId === runId));
  };
  const active = rollingBack.get(ctx.runs) ?? new Set<string>();
  if (active.has(key)) return false;
  rollingBack.set(ctx.runs, active);
  active.add(key);
  let temporary: { dispose(): void | Promise<void> } | null = null;
  try {
    if (!provider.releaseConfirmedSession || !eligible(session)) return warn();
    if (!ctx.runs.getSessionLockOwner?.(key) && ctx.runs.acquireSessionLock) {
      temporary = ctx.runs.acquireSessionLock(key, runId, '核对启动回收');
      if (!temporary) return warn();
    }
    const overview = await provider.getOverview({ bypassCache: true });
    const live = overview.sessions.filter(s => s.endpoint === session.endpoint);
    const current = live[0];
    const hasPending = pendingForSession(overview, session) ||
      pendingForSession({ ...overview, pendingAllocations: provider.listPendingAllocations?.() }, session);
    if (!overview.connected || !overview.canMutate || overview.sessionsFresh !== true ||
        overview.activeAccountId !== accountId || hasPending || live.length !== 1 || !current || !sameComputeSession(session, current) ||
        current.status !== 'running' || current.reused || current.unmanaged || !safeTier(current) ||
        !eligible(current) || !eligible(session) ||
        (ctx.runs.acquireSessionLock && ctx.runs.getSessionLockOwner?.(key)?.ownerRunId !== runId)) return warn();
    await provider.releaseConfirmedSession({
      session: { ...session, accountId, endpoint: session.endpoint, startedAt: session.startedAt },
      expectedActiveAccountId: accountId, deadlineMs: Date.now() + 30_000, signal: AbortSignal.timeout(30_000),
    });
    ctx.runs.appendLog(runId, 'info', '启动未完成，已回收本次新申请的会话 ' + session.name);
    return true;
  } catch { return warn(); }
  finally {
    try { await temporary?.dispose(); } finally { active.delete(key); }
  }
}
