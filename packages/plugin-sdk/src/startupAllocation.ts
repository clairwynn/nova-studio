import { computeSessionKey, type ComputeProvider, type ComputeSession } from './compute.js';
import type { PluginContext } from './plugin.js';

export function sameComputeSession(a: ComputeSession, b: ComputeSession): boolean {
  return !!a.accountId && !!a.startedAt && !!a.endpoint && !!a.id && a.providerId === b.providerId &&
    a.accountId === b.accountId && a.startedAt === b.startedAt && a.endpoint === b.endpoint &&
    a.id === b.id && a.name === b.name && a.hardware === b.hardware;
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
  const owned = (s: ComputeSession) => !s.lockOwner || s.lockOwner.ownerRunId === runId;
  const free = () => {
    const owner = ctx.runs.getSessionLockOwner?.(key);
    return !owner || owner.ownerRunId === runId;
  };
  try {
    if (!provider.releaseConfirmedSession || !owned(session) || !free()) return warn();
    const overview = await provider.getOverview({ bypassCache: true });
    const live = overview.sessions.filter(s => s.endpoint === session.endpoint);
    const current = live[0];
    if (!overview.connected || !overview.canMutate || overview.sessionsFresh !== true ||
        overview.activeAccountId !== accountId || live.length !== 1 || !current || !sameComputeSession(session, current) ||
        current.status !== 'running' || current.reused || current.unmanaged || !owned(current) || !safeTier(current) ||
        !free()) return warn();
    await provider.releaseConfirmedSession({
      session: { ...session, accountId, endpoint: session.endpoint, startedAt: session.startedAt },
      expectedActiveAccountId: accountId, deadlineMs: Date.now() + 30_000, signal: AbortSignal.timeout(30_000),
    });
    ctx.runs.appendLog(runId, 'info', '启动未完成，已回收本次新申请的会话 ' + session.name);
    return true;
  } catch { return warn(); }
}
