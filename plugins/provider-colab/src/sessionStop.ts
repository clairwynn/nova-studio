import { computeSessionKey, type ComputeConfirmedRelease, type ComputeSession } from '@stelaxis/plugin-sdk';
import type { CostGuardDeps } from './costGuard.js';
import { evaluateSessionCostGuard } from './costEvaluation.js';
import { recordPendingAllocation } from './pendingAllocStore.js';
import { ComputeSessionChangedError, currentIdentity, withSessionChange } from './sessionChanges.js';
import { isG4Tier, protectsSession } from './sessionProtection.js';
import { verifiedUnassign } from './verifiedUnassign.js';
import { notifyProvisionObserver } from './provisionObserver.js';
import { parseValidGpuTier } from './validators.js';

export type StopTarget = Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'> & Partial<ComputeSession> & { confirmationSignal?: AbortSignal };
export type StopReason = 'user' | 'cli' | 'cost_guard' | 'automatic';

async function submitConfirmed(
  deps: CostGuardDeps, accountId: string, endpoint: string, hardware: string,
  expectedActiveAccountId: string | undefined, deadlineMs: number, validate: () => boolean,
): Promise<void> {
  const mayDispatch = () => Boolean(Number.isFinite(deadlineMs) && Date.now() < deadlineMs && expectedActiveAccountId
    && !deps.accounts.isOAuthInProgress() && deps.accounts.getActiveAccountId() === expectedActiveAccountId
    && deps.accounts.listSaved().filter((account) => account.id === accountId).length === 1 && validate());
  if (!mayDispatch()) throw new ComputeSessionChangedError();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const pending = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => { expired = true; reject(new ComputeSessionChangedError()); }, Math.max(0, deadlineMs - Date.now()));
  });
  const operation = deps.accounts.slotLock.acquireRead(async () => {
    if (expired || !mayDispatch()) throw new ComputeSessionChangedError();
    // Once dispatched, wait for the result. The helper separately enforces
    // the same deadline and identity before issuing the irreversible call.
    const result = await deps.accounts.callHelper(
      'unassign-confirmed', [accountId, endpoint, hardware.toUpperCase(), expectedActiveAccountId!, String(deadlineMs)],
      undefined, 30_000, { check: () => !expired && mayDispatch(), onDispatch: () => clearTimeout(deadline) },
    );
    if (!result.ok) {
      if (result.error?.kind === 'compute_session_changed') throw new ComputeSessionChangedError();
      throw new Error('停卡结果未能核实');
    }
  });
  try {
    await Promise.race([operation, pending]);
  } finally {
    clearTimeout(deadline);
  }
}

/** Exits and automatic stops share the checked endpoint path. No fallback to a mutable CLI name. */
export async function stopConfirmed(
  deps: CostGuardDeps, request: ComputeConfirmedRelease, reason: StopReason = 'user',
): Promise<void> {
  const { session, expectedActiveAccountId, deadlineMs, signal } = request;
  const { accountId, endpoint, hardware, gpuName, name, startedAt, id } = session;
  return withSessionChange(deps.ledger, endpoint, async () => {
    const validate = () => {
      if (signal.aborted || protectsSession(session) || session.status !== 'running' || id !== name) return false;
      const matches = deps.ledger.listManaged().filter((rec) =>
        rec.endpoint === endpoint || (rec.accountId === accountId && (rec.name === name || rec.name === endpoint)));
      const match = matches[0];
      const hostHeld = reason === 'cost_guard' && Boolean(
        deps.getSessionReleaseHold?.({ ...session, providerId: session.providerId || deps.providerId || 'stelaxis.provider-colab' }) ||
        deps.getSessionLockOwner?.(computeSessionKey({
          providerId: session.providerId || deps.providerId || 'stelaxis.provider-colab',
          endpoint, id,
        })),
      );
      return !hostHeld && matches.length === 1 && match !== undefined && match.accountId === accountId &&
        match.name === name && match.endpoint === endpoint && match.startedAtMs === Date.parse(startedAt) &&
        match.hardware === hardware.toUpperCase() && !protectsSession(match) &&
        (match.gpuName ?? match.hardware).trim().toUpperCase() === (gpuName ?? hardware).trim().toUpperCase() &&
        (reason !== 'cost_guard' || evaluateSessionCostGuard({
          session: match, usage: deps.getAccountUsage(accountId), nowMs: Date.now(),
        }).shouldStop) && !deps.ledger.listPendingAllocations().some((item) =>
          item.endpoint === endpoint || (item.accountId === accountId && item.sessionName === name));
    };
    await submitConfirmed(deps, accountId, endpoint, hardware, expectedActiveAccountId, deadlineMs, validate);
    deps.onEndpointStopped?.(accountId, endpoint);
    const current = deps.ledger.getManaged(endpoint, accountId);
    if (current?.endpoint === endpoint && current.startedAtMs === Date.parse(startedAt)) {
      deps.ledger.markEnded(endpoint, reason, accountId);
    }
  });
}

export async function stopManaged(deps: CostGuardDeps, target: StopTarget, reason: StopReason): Promise<void> {
  const { name, endpoint, accountId } = target;
  if (!endpoint || !accountId || target.reused || target.unmanaged) throw new ComputeSessionChangedError();
  const rec = deps.ledger.getManaged(endpoint, accountId);
  if (!rec || rec.name !== name || rec.endpoint !== endpoint || protectsSession(rec) ||
      (target.hardware && (protectsSession(target) || target.hardware.toUpperCase() !== rec.hardware)) ||
      (target.startedAt && Date.parse(target.startedAt) !== rec.startedAtMs)) throw new ComputeSessionChangedError();
  currentIdentity(deps.ledger, rec);
  await stopConfirmed(deps, {
    session: {
      id: name, name, endpoint, accountId, hardware: rec.hardware, gpuName: rec.gpuName, status: 'running',
      providerId: target.providerId ?? '', startedAt: new Date(rec.startedAtMs).toISOString(),
    },
    expectedActiveAccountId: deps.accounts.getActiveAccountId() ?? undefined,
    deadlineMs: Date.now() + 30_000, signal: new AbortController().signal,
  }, reason);
  await deps.closeTunnelsForSession(name, accountId);
}

/** Only the owning provision attempt may clean up its just-allocated, not-yet-managed VM. */
export async function stopFreshAllocation(deps: CostGuardDeps, target: StopTarget, hardware: string): Promise<void> {
  const { name, accountId, endpoint } = target;
  if (!name || !accountId || !endpoint || target.releaseHold || target.lockOwner ||
      (target.hardware && target.hardware !== hardware) || protectsSession({ ...target, hardware })) throw new ComputeSessionChangedError();
  const session: ComputeSession = {
    id: name, name, endpoint, accountId, hardware, status: 'running',
    providerId: deps.providerId || 'stelaxis.provider-colab',
  };
  return withSessionChange(deps.ledger, endpoint, () =>
    submitConfirmed(deps, accountId, endpoint, hardware, accountId, Date.now() + 30_000, () =>
      !deps.getSessionReleaseHold?.(session) && !deps.getSessionLockOwner?.(computeSessionKey(session)) &&
      !deps.ledger.listManaged().some(r => r.endpoint === endpoint || (r.accountId === accountId && r.name === name)) &&
      !deps.ledger.listPendingAllocations().some(r => r.endpoint === endpoint || (r.accountId === accountId && r.sessionName === name))));
}

export async function stopManually(deps: CostGuardDeps, target: StopTarget): Promise<void> {
  const { accountId, endpoint } = target;
  if (!accountId || !endpoint || !target.name || (target.status && target.status !== 'running') ||
      (target.providerId && deps.providerId && target.providerId !== deps.providerId) ||
      isG4Tier(target.hardware, target.gpuName) || (target.releaseHold && target.releaseHold !== 'reused') ||
      !deps.accounts.listSaved().some(account => account.id === accountId)) {
    throw new ComputeSessionChangedError();
  }
  const matches = deps.ledger.listManaged().filter(row => row.accountId === accountId &&
    (row.name === target.name || row.endpoint === target.name || row.endpoint === target.endpoint));
  if (matches.length > 1) throw new ComputeSessionChangedError();
  const managed = matches[0];
  if (managed && ((target.endpoint && managed.endpoint !== target.endpoint) ||
      (target.name !== managed.name && target.name !== managed.endpoint) || (target.id && target.id !== managed.name) ||
      (target.startedAt && Date.parse(target.startedAt) !== managed.startedAtMs))) {
    throw new ComputeSessionChangedError();
  }
  const hardware = parseValidGpuTier(target.hardware ?? managed?.hardware);
  if (!hardware || isG4Tier(hardware, managed?.gpuName) || (managed && hardware !== managed.hardware) ||
      (!managed && (!target.unmanaged || target.status !== 'running'))) throw new ComputeSessionChangedError();
  const session: ComputeSession = {
    providerId: deps.providerId || target.providerId || 'stelaxis.provider-colab', accountId, endpoint,
    id: managed?.name ?? target.id ?? target.name, name: managed?.name ?? target.name, hardware, status: 'running',
    startedAt: target.startedAt, gpuName: target.gpuName, reused: target.reused,
  };
  const validate = () => {
    if (target.confirmationSignal?.aborted || deps.ledger.listPendingAllocations().some(item =>
      item.endpoint === endpoint || (item.accountId === accountId && item.sessionName === session.name))) return false;
    const rows = deps.ledger.listManaged().filter(item => item.endpoint === endpoint ||
      (item.accountId === accountId && item.name === session.name));
    const latest = rows[0];
    if (managed ? rows.length !== 1 || !latest || latest.accountId !== accountId || latest.endpoint !== endpoint ||
      latest.name !== session.name || latest.hardware !== hardware || latest.gpuName !== managed.gpuName ||
      latest.startedAtMs !== managed.startedAtMs || latest.reused !== managed.reused : rows.length !== 0) return false;
    const owner = deps.getSessionLockOwner?.(computeSessionKey(session));
    const lockedHere = !!owner && owner.ownerRunId.startsWith('manual-') && owner.ownerRunId === target.lockOwner?.ownerRunId;
    if ((owner || target.lockOwner) && !lockedHere) return false;
    const hold = deps.getSessionReleaseHold?.(session);
    return !hold || hold === 'reused' || (hold === 'busy' && lockedHere);
  };

  await withSessionChange(deps.ledger, endpoint, async () => {
    // A CLI name can be rebound while a confirmation is displayed. Submit only the chosen account and endpoint.
    const stopped = await verifiedUnassign(deps.accounts, accountId, endpoint, hardware, validate);
    if (!stopped.ok && stopped.error?.kind !== 'session_gone') {
      if (stopped.error?.kind === 'compute_session_changed') throw new ComputeSessionChangedError();
      recordPendingAllocation(deps.ledger, {
        accountId, sessionName: session.name, hardware, endpoint, reason: 'unknown_outcome', detail: '停卡请求的回执未能确认',
      });
      throw new Error(stopped.error?.detail || '停卡结果未能核实');
    }

    let verifiedGone = false;
    let lastVerifyError = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await deps.accounts.callHelper<{
        accounts?: { id: string; ok: boolean; assignments?: { endpoint: string }[] }[];
      }>('assignments', [accountId], undefined, 25_000);
      const rows = result.data?.accounts;
      const owner = Array.isArray(rows) && rows.length === 1 && rows[0]?.id === accountId ? rows[0] : null;
      if (result.ok && owner?.ok === true && Array.isArray(owner.assignments) &&
          owner.assignments.every(item => item && typeof item.endpoint === 'string' && item.endpoint.trim())) {
        if (!owner.assignments.some(item => item.endpoint === endpoint)) {
          verifiedGone = true;
          break;
        }
        lastVerifyError = '实例仍在 Google Colab 活跃列表中';
      } else {
        lastVerifyError = result.error?.detail || '无法获取 Google Colab 分配列表进行核验';
      }
      if (attempt < 3) await new Promise<void>(resolve => setTimeout(resolve, 1500));
    }
    if (!verifiedGone) {
      const detail = '停卡核验失败：' + lastVerifyError;
      if (managed) deps.ledger.patchManaged(endpoint, { guardStopError: detail }, accountId);
      const hw = managed?.hardware ?? parseValidGpuTier(target.hardware);
      if (hw) {
        recordPendingAllocation(deps.ledger, {
          accountId, sessionName: managed?.name || endpoint, hardware: hw,
          endpoint, reason: 'unknown_outcome', detail,
        });
      }
      throw new Error(detail);
    }

    const latest = deps.ledger.getManaged(endpoint, accountId);
    if (latest && (!managed || latest.startedAtMs !== managed.startedAtMs || latest.name !== managed.name ||
      latest.hardware !== managed.hardware || latest.gpuName !== managed.gpuName)) throw new ComputeSessionChangedError();
    deps.ledger.markEnded(endpoint, 'user', accountId);
    notifyProvisionObserver(deps.onEndpointStopped, accountId, endpoint);
    const names = new Set([target.name, managed?.name].filter((name): name is string => Boolean(name)));
    for (const name of names) {
      try { await deps.closeTunnelsForSession(name, accountId); }
      catch {
        notifyProvisionObserver(() => deps.onNotify('warning', '本地转发未关闭', '所选云端会话已结束，可重试关闭对应本地转发。'));
      }
    }
  });
}
