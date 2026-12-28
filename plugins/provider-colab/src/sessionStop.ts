import type { ComputeConfirmedRelease, ComputeSession } from '@stelaxis/plugin-sdk';
import type { CostGuardDeps } from './costGuard.js';
import { evaluateSessionCostGuard } from './costEvaluation.js';
import { ComputeSessionChangedError, currentIdentity, withSessionChange } from './sessionChanges.js';
import { protectsSession } from './sessionProtection.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet } from './wslHost.js';
import { runWslScript, shellQuote } from './wslTransport.js';

export type StopTarget = Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'> & Partial<ComputeSession>;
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
      return matches.length === 1 && match !== undefined && match.accountId === accountId &&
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
  await deps.closeTunnelsForSession(name);
}

/** Only the owning provision attempt may clean up its just-allocated, not-yet-managed VM. */
export async function stopFreshAllocation(deps: CostGuardDeps, target: StopTarget, hardware: string): Promise<void> {
  const { name, accountId, endpoint } = target;
  if (!name || !accountId || !endpoint || protectsSession({ ...target, hardware })) throw new ComputeSessionChangedError();
  return withSessionChange(deps.ledger, endpoint, () =>
    submitConfirmed(deps, accountId, endpoint, hardware, accountId, Date.now() + 30_000, () =>
      ![...deps.ledger.listManaged(), ...deps.ledger.listPendingAllocations()].some((r) => r.endpoint === endpoint)));
}

export async function stopManually(deps: CostGuardDeps, target: StopTarget): Promise<void> {
  const managed = deps.ledger.getManaged(target.endpoint || target.name, target.accountId);
  await deps.closeTunnelsForSession(target.name);
  if (managed?.name && managed.name !== target.name) {
    await deps.closeTunnelsForSession(managed.name);
  }

  const accountId = target.accountId || managed?.accountId || deps.accounts.getActiveAccountId();
  const inferredEndpoint = !target.endpoint && !managed?.endpoint && /^m-s-/i.test(target.name) ? target.name : undefined;
  const endpoint = target.endpoint || managed?.endpoint || inferredEndpoint;
  const activeId = deps.accounts.getActiveAccountId();
  const cliSessionName = managed?.name || (!inferredEndpoint ? target.name : undefined);

  let stopped = false;
  // 1. Try `colab stop` when session belongs to active account and has a CLI name
  if (accountId && accountId === activeId && cliSessionName) {
    const stateExpr = buildAccountStatePathExpr(accountId);
    const r = await deps.accounts.slotLock.acquireRead(() =>
      runWslScript(
        deps.getDistro(),
        `${buildColabResolveSnippet(deps.getColabPath(), deps.getPythonPath(), deps.getProxyUrl?.())}
STATE=${stateExpr}
if [ -f "$STATE" ]; then "$STELAXIS_COLAB" --config "$STATE" stop -s ${shellQuote(cliSessionName)}; else "$STELAXIS_COLAB" stop -s ${shellQuote(cliSessionName)}; fi`,
        { timeoutMs: 45_000 },
      ),
    );
    if (r.ok) stopped = true;
  }

  // 2. Fallback / cross-account / unmanaged VM: direct `helper.unassign(accountId, endpoint)`
  if (!stopped && accountId && endpoint) {
    const u = await deps.accounts.callHelper('unassign', [accountId, endpoint], undefined, 30_000);
    if (u.ok || u.error?.kind === 'session_gone') {
      stopped = true;
    } else {
      throw new Error(u.error?.detail || `释放云端实例 ${endpoint} 失败`);
    }
  }

  if (!stopped) {
    throw new Error(`无法定位要停止的云端会话：${target.name}`);
  }

  // 3. Verify endpoint disappeared from assignments (with brief retry for eventual consistency)
  if (accountId && endpoint) {
    let verifiedGone = false;
    let lastVerifyErr = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const verify = await deps.accounts.callHelper<{
        accounts?: { id: string; ok: boolean; assignments?: { endpoint: string }[] }[];
      }>('assignments', [accountId], undefined, 25_000);
      const rows = verify.data?.accounts;
      const acc = Array.isArray(rows) && rows.length === 1 && rows[0]?.id === accountId ? rows[0] : null;
      if (verify.ok !== true || acc?.ok !== true || !Array.isArray(acc.assignments) ||
          acc.assignments.some((item) => !item || typeof item.endpoint !== 'string' || !item.endpoint.trim())) {
        lastVerifyErr = verify.error?.detail || '无法获取 Google Colab 分配列表进行核验';
      } else {
        const stillPresent = (acc.assignments ?? []).some((a) => a.endpoint === endpoint);
        if (!stillPresent) {
          verifiedGone = true;
          break;
        }
        lastVerifyErr = `实例 ${endpoint} 仍在 Google Colab 活跃列表中`;
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (!verifiedGone) {
      throw new Error(`停卡核验失败：${lastVerifyErr}`);
    }
  }

  if (accountId && endpoint) {
    deps.onEndpointStopped?.(accountId, endpoint);
  }
  deps.ledger.markEnded(endpoint || target.name, 'user', accountId || undefined);
}
