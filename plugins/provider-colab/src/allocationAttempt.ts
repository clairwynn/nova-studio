import type { ProvisionEvent } from '@stelaxis/plugin-sdk';
import { classifyAndReconcileAllocFailure, type AllocAttemptFailureResult } from './pendingReconcile.js';
import { isPendingManagedSentinel, listPendingAllocations, type PendingAllocationReason } from './pendingAllocStore.js';
import { extractStateEndpoint, verifyAllocatedAssignment, type ColabAcquireRequest, type ProvisionerDeps } from './provisionerGuards.js';
import { buildWslAllocationScript, dispatchWslAllocScript, fetchAccountAssignments, lookupEndpointInAccountStateFile } from './provisionerOps.js';
import type { RemoteAssignment } from './usageTracker.js';

export async function runAllocationAttempt(deps: ProvisionerDeps, opts: {
  activeId: string;
  req: ColabAcquireRequest;
  sessionName: string;
  effectiveMinBalanceCu: number;
  checkCapacity?: () => void;
  signal: AbortSignal;
  emit: (event: ProvisionEvent) => void;
  attempt: number;
  maxAttempts: number;
  recordPending: (sessionName: string, endpoint: string | null, reason: Extract<PendingAllocationReason, 'unknown_outcome' | 'unverified_ownership'>, detail: string) => unknown;
}): Promise<AllocAttemptFailureResult | { ok: true; assignment: RemoteAssignment; ownershipVerified: true }> {
  const { activeId, req, sessionName, effectiveMinBalanceCu, signal, emit, attempt, maxAttempts, recordPending } = opts;
  if (signal.aborted) throw new Error('开卡已取消');
  const before = await fetchAccountAssignments(deps.accounts, activeId).catch(() => ({ ok: false, list: [] as RemoteAssignment[] }));
  if (signal.aborted) throw new Error('开卡已取消');
  const cmd = buildWslAllocationScript({
    req, sessionName, accountId: activeId, pluginRootDir: deps.pluginRootDir,
    colabPath: deps.getColabPath(), pythonPath: deps.getPythonPath(), proxyUrl: deps.getProxyUrl?.(),
  });
  const res = await dispatchWslAllocScript({
    accounts: deps.accounts, activeId, expectedAccountId: req.expectedAccountId,
    refreshBalance: deps.refreshUsage, checkCapacity: opts.checkCapacity, estimatedCu: req.estimatedCu,
    readBalance: () => deps.getAccountUsage?.(activeId) ?? null, effectiveMinBalanceCu,
    distro: deps.getDistro(), cmd, signal, execWsl: deps.runWslScript,
  });
  if (res.status === 'cancelled_before_dispatch') throw new Error('开卡已取消');
  if (res.status === 'account_switched') {
    return { ok: false as const, is503: false, is412: false, fatalNoRetry: true as const, suspendedPending: false as const, canRetryAfterFailure: false as const, error: res.error };
  }
  const managedSet = new Set(deps.ledger.listManaged().filter((m) => m.accountId === activeId && !isPendingManagedSentinel(m)).map((m) => m.endpoint));
  if (!res.ok) {
    return classifyAndReconcileAllocFailure({
      accounts: deps.accounts, distro: deps.getDistro(), accountId: activeId, sessionName, hardware: req.hardware,
      before, managedEndpoints: managedSet, stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode, graceMs: deps.orphanReapGraceMs ?? 10_000,
      signal, emit, attempt, maxAttempts, execWsl: deps.runWslScript,
      canReap: endpoint => !deps.ledger.listManaged().some(row => row.endpoint === endpoint ||
        (row.accountId === activeId && row.name === sessionName)) &&
        !listPendingAllocations(deps.ledger).some(row => row.endpoint === endpoint ||
          (row.accountId === activeId && row.sessionName === sessionName)) &&
        !deps.isSessionHeld?.({ id: sessionName, name: sessionName, endpoint, accountId: activeId,
          hardware: req.hardware, providerId: deps.providerId, status: 'running' }),
      onRecordPending: (ep, reason, detail) => { recordPending(sessionName, ep, reason, detail); },
    });
  }
  const after = await fetchAccountAssignments(deps.accounts, activeId).catch(() => ({ ok: false, list: [] as RemoteAssignment[] }));
  const stateEp = extractStateEndpoint(res.stdout) ?? await lookupEndpointInAccountStateFile(deps.getDistro(), activeId, sessionName, deps.runWslScript).catch(() => null);
  const verified = verifyAllocatedAssignment({ stateEp, before, after, managedEndpoints: managedSet });
  if (!verified.ok) {
    recordPending(sessionName, verified.knownEndpoint, verified.reason, verified.error);
    return { ok: false as const, is503: false, is412: false, fatalNoRetry: true as const, suspendedPending: true as const, canRetryAfterFailure: false as const, error: verified.error };
  }
  return { ok: true as const, assignment: verified.assignment, ownershipVerified: true as const };
}
