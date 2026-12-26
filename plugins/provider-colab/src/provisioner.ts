import crypto from 'node:crypto';
import type { ComputeSession, ProvisionEvent } from '@nova/plugin-sdk';
import type { SavedAccountMeta } from './accountStore.js';
import {
  countAccountActiveSessions, evaluateAccountPreAlloc, extractStateEndpoint,
  findDuplicateSessionConflict, isG4Tier, resolveEffectiveMinBalanceCu, sleepAbortable, validateSessionName,
  verifyAllocatedAssignment, type ActiveProvisionTask, type ColabAcquireRequest, type ProvisionerDeps,
} from './provisionerGuards.js';
import {
  buildWslAllocationScript, dispatchWslAllocScript, fetchAccountAssignments, formatIdempotencyConflictError, lookupEndpointInAccountStateFile,
  readAccountUsageWithOptionalRefresh, resolveActiveAccountOrNull,
  runValidateStartPreconditions, toReusedComputeSession, tryAutoSwitchAccount, type PreconditionIdempotencyState,
} from './provisionerOps.js';
import {
  clearPendingAllocation, findPendingAllocation, formatPendingAllocationBlockError, isPendingManagedSentinel,
  listPendingAllocations, recordPendingAllocation, type PendingAllocationQuery, type PendingAllocationRecord,
} from './pendingAllocStore.js';
import { classifyAndReconcileAllocFailure, reconcilePendingAllocations, type PendingReconcileReport } from './pendingReconcile.js';
import { finalizeAllocatedSession, IdempotencyTracker } from './provisionerPostAlloc.js';
import type { RemoteAssignment } from './usageTracker.js';
import { isValidAccountId, normalizeExpectedAccountId } from './validators.js';
import { runPatchScript } from './wslHost.js';

export {
  buildColabNewArgs, diffNewEndpoints, isCapacityQueueError, isDefiniteAllocationRejection, isHttp412LimitError,
  isIndeterminateTransportError, isNonRetryableAllocationError, validateSessionName,
  type ActiveProvisionTask, type ColabAcquireRequest, type ProvisionerDeps,
} from './provisionerGuards.js';
export type { PendingReconcileItem, PendingReconcileReport } from './pendingReconcile.js';

export class ColabProvisioner {
  private allocationChain: Promise<unknown> = Promise.resolve();
  private readonly activeTasks = new Map<string, ActiveProvisionTask>();
  private readonly idempotency = new IdempotencyTracker();
  private lastPatchSig = '';
  private lastPatchOkAt = 0;

  constructor(private readonly deps: ProvisionerDeps) {}

  listActiveTasks(): Omit<ActiveProvisionTask, 'abort'>[] { return Array.from(this.activeTasks.values()).map(({ abort: _a, ...rest }) => rest); }
  cancelTask(taskId: string): boolean { const t = this.activeTasks.get(taskId); if (!t) return false; t.abort.abort(); return true; }
  listPendingAllocations(): PendingAllocationRecord[] { return listPendingAllocations(this.deps.ledger); }
  clearPendingAllocation(query: PendingAllocationQuery): boolean { return clearPendingAllocation(this.deps.ledger, query); }
  reconcilePendingAllocations(accountId?: string): Promise<PendingReconcileReport> {
    return reconcilePendingAllocations({ accounts: this.deps.accounts, ledger: this.deps.ledger, distro: this.deps.getDistro(), accountId, execWsl: this.deps.runWslScript });
  }

  private throwPending(rec: PendingAllocationRecord, accountId: string, onEvent?: (e: ProvisionEvent) => void): never {
    const msg = formatPendingAllocationBlockError(rec, accountId);
    onEvent?.({ stage: 'warning', message: msg });
    throw new Error(msg);
  }
  private inspectIdempotency(accountId: string, key?: string): PreconditionIdempotencyState {
    const k = key?.trim();
    if (!k) return { status: 'none' };
    const live = this.idempotency.lookup(this.deps.ledger, accountId, k);
    if (live.status === 'pending') return { status: 'pending', record: live.record };
    if (live.status === 'account_mismatch') return { status: 'account_mismatch', ownerAccountId: live.session.accountId, session: live.session };
    if (live.status === 'match') return { status: 'match', ownerAccountId: live.session.accountId };
    const inflight = this.idempotency.lookupInflight(accountId, k);
    if (inflight.status === 'account_mismatch') return { status: 'account_mismatch', ownerAccountId: inflight.accountId };
    return inflight.status === 'match' ? { status: 'match', ownerAccountId: accountId } : { status: 'none' };
  }
  validateStartPreconditions(req: ColabAcquireRequest) {
    return runValidateStartPreconditions(this.deps, Array.from(this.activeTasks.values()), req, (accId, k) => this.inspectIdempotency(accId, k));
  }
  private runInAllocationGate<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.allocationChain.then(fn, fn);
    this.allocationChain = next.catch(() => {});
    return next;
  }
  private async ensurePatched(): Promise<{ ok: boolean; summary: string }> {
    const sig = `${this.deps.getDistro()}|${this.deps.getColabPath()}|${this.deps.getPythonPath()}`;
    if (this.lastPatchSig === sig && Date.now() - this.lastPatchOkAt < 120_000) return { ok: true, summary: 'WSL 3 项热修复补丁已验证' };
    const res = await (this.deps.runPatchScript ?? runPatchScript)(this.deps.getDistro(), this.deps.pluginRootDir, this.deps.getColabPath(), this.deps.getPythonPath());
    if (res.ok) { this.lastPatchSig = sig; this.lastPatchOkAt = Date.now(); }
    return res;
  }

  async acquire(req: ColabAcquireRequest, onEvent: (e: ProvisionEvent) => void, externalSignal?: AbortSignal): Promise<ComputeSession> {
    if (externalSignal?.aborted) throw new Error('开卡已取消');
    const expectedAccountId = normalizeExpectedAccountId(req.expectedAccountId);
    req = { ...req, ...(expectedAccountId ? { expectedAccountId, autoSwitchAccount: false } : {}) };
    const resolved = await resolveActiveAccountOrNull(this.deps.accounts);
    if (externalSignal?.aborted) throw new Error('开卡已取消');
    if (!resolved) throw new Error('当前未登录或未激活 Google 账号，请先前往「云端算力 → 账号与额度」登录');
    const { activeId: initialId, activeAcc: initialAcc } = resolved;
    if (expectedAccountId && initialId !== expectedAccountId) throw new Error('当前活跃账号与核准账号不一致，已拒绝开卡');
    if (req.preferredAccountId && !isValidAccountId(req.preferredAccountId)) throw new Error('无效的 preferredAccountId');
    if (req.reuseSession?.trim()) {
      const reuseKey = req.reuseSession.trim();
      const pendingReuse = findPendingAllocation(this.deps.ledger, { accountId: initialId, sessionName: reuseKey })
        ?? findPendingAllocation(this.deps.ledger, { accountId: initialId, endpoint: reuseKey });
      if (pendingReuse) this.throwPending(pendingReuse, initialId, onEvent);
      const m = this.deps.ledger.getManaged(reuseKey, initialId);
      if (!m || m.accountId !== initialId || isPendingManagedSentinel(m)) throw new Error(`当前活跃账号下找不到可复用的会话：${reuseKey}`);
      onEvent({ stage: 'ready', gpuName: m.gpuName, vramMib: m.vramMib, message: `已复用云端会话 ${m.name}（${m.gpuName || m.hardware}）` });
      return toReusedComputeSession(this.deps.providerId, m, initialAcc);
    }
    const idemKey = req.idempotencyKey?.trim();
    if (idemKey) {
      const saved = this.deps.accounts.listSaved();
      const failIdem = (ownerAccountId: string, session?: { name: string; endpoint: string }): never => {
        throw new Error(formatIdempotencyConflictError({ key: idemKey, ownerAccountId, activeAcc: initialAcc, savedAccounts: saved, session }));
      };
      const hit = this.idempotency.lookup(this.deps.ledger, initialId, idemKey);
      if (hit.status === 'pending') this.throwPending(hit.record, initialId, onEvent);
      if (hit.status === 'account_mismatch') failIdem(hit.session.accountId, hit.session);
      if (hit.status === 'match') {
        const ownerAcc = saved.find((a) => a.id === hit.session.accountId);
        if (!ownerAcc || ownerAcc.id !== initialId) failIdem(hit.session.accountId, hit.session);
        onEvent({ stage: 'ready', gpuName: hit.session.gpuName, vramMib: hit.session.vramMib, message: `幂等复用云端会话 ${hit.session.name}` });
        return toReusedComputeSession(this.deps.providerId, hit.session, ownerAcc!);
      }
      const inflight = this.idempotency.lookupInflight(initialId, idemKey);
      if (inflight.status === 'account_mismatch') failIdem(inflight.accountId);
      if (inflight.status === 'match') {
        if (expectedAccountId && inflight.expectedAccountId !== expectedAccountId) throw new Error('原开卡请求未绑定核准账号，请等待原请求结束后重试');
        return inflight.promise;
      }
    }
    const promise = this.acquireFresh(req, initialId, initialAcc, onEvent, externalSignal);
    return idemKey ? this.idempotency.track(initialId, idemKey, promise, expectedAccountId) : promise;
  }

  private async acquireFresh(
    req: ColabAcquireRequest, initialId: string, initialAcc: SavedAccountMeta,
    onEvent: (e: ProvisionEvent) => void, externalSignal?: AbortSignal,
  ): Promise<ComputeSession> {
    const defaults = this.deps.ledger.getDefaults();
    const baseName = req.sessionName?.trim() || `${req.labelPrefix || 'nova'}-${req.hardware.toLowerCase()}-${crypto.randomBytes(2).toString('hex')}`;
    if (!validateSessionName(baseName)) throw new Error('会话名仅允许 1-63 位字母、数字、点、下划线或连字符，且须以字母或数字开头');
    const taskAbort = new AbortController();
    const onExtAbort = () => taskAbort.abort();
    if (externalSignal?.aborted) taskAbort.abort();
    else externalSignal?.addEventListener('abort', onExtAbort, { once: true });

    const maxAttempts = req.autoRetry === false ? 1 : Math.max(1, Math.min(20, req.maxAttempts ?? defaults.maxAttempts ?? 3));
    const retryDelaySec = Math.max(5, Math.min(300, req.retryIntervalSec ?? defaults.retryDelaySec));
    const maxWaitMs = Math.max(60, req.maxWaitSec ?? defaults.maxWaitSec) * 1000;
    const effectiveMinBalanceCu = resolveEffectiveMinBalanceCu(req.minBalanceCu, defaults.minBalanceCu);
    const maxConsecutive503 = Math.max(1, this.deps.maxConsecutive503 ?? 3);
    const attempted = new Set<string>();
    let activeId = initialId, activeAcc = initialAcc;
    const assertNoDup = (targetAccId: string, excludeId?: string) => {
      if (!req.sessionName?.trim()) return;
      const pending = findPendingAllocation(this.deps.ledger, { accountId: targetAccId, sessionName: baseName });
      if (pending) throw new Error(formatPendingAllocationBlockError(pending, targetAccId));
      const dup = findDuplicateSessionConflict(targetAccId, baseName, this.deps.ledger.listManaged(), Array.from(this.activeTasks.values()), excludeId);
      if (dup) throw new Error(dup);
    };
    const switchForReason = (reasonPrefix: string, emitFn: (ev: ProvisionEvent) => void, excludeTaskId?: string) =>
      tryAutoSwitchAccount(this.deps, Array.from(this.activeTasks.values()), {
        req, minBalanceCu: effectiveMinBalanceCu, currentId: activeId, attempted, signal: taskAbort.signal, emit: emitFn, reasonPrefix, excludeTaskId,
      });

    try {
      if (taskAbort.signal.aborted) throw new Error('开卡已取消');
      if (!req.autoSwitchAccount) assertNoDup(activeId);
      const usage = await readAccountUsageWithOptionalRefresh(activeId, this.deps.getAccountUsage, this.deps.refreshUsage, taskAbort.signal);
      if (taskAbort.signal.aborted) throw new Error('开卡已取消');
      const check = evaluateAccountPreAlloc({
        accountId: activeId, usage, effectiveMinBalanceCu, maxConcurrentSessions: defaults.maxConcurrentSessions,
        activeSessionsCount: countAccountActiveSessions(activeId, this.deps.ledger.listManaged(), this.deps.getRemoteAssignments?.(activeId) ?? [], Array.from(this.activeTasks.values())),
        cooldownActive: Boolean(req.autoSwitchAccount && this.deps.cooldowns?.getCooldown(activeId)),
      });
      if (!check.ok) {
        if (!req.autoSwitchAccount || !check.switchable) throw new Error(check.error || '当前账号暂不满足开卡条件');
        attempted.add(activeId);
        const sw = await switchForReason(check.error || '当前账号不可用', onEvent);
        if (!sw) throw new Error(check.error || '暂无可用健康账号');
        activeId = sw.id; activeAcc = sw;
      }
      if (taskAbort.signal.aborted) throw new Error('开卡已取消');
      assertNoDup(activeId);
    } catch (err) {
      externalSignal?.removeEventListener('abort', onExtAbort);
      throw err;
    }

    const taskId = `prov-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const task: ActiveProvisionTask = {
      id: taskId, sessionName: baseName, hardware: req.hardware, accountId: activeId, stage: 'patching',
      message: '正在核验 WSL google-colab-cli 环境与补丁...', attempt: 1, maxAttempts, startedAt: Date.now(), abort: taskAbort,
    };
    this.activeTasks.set(taskId, task);
    this.deps.onChange();
    const emit = (ev: ProvisionEvent) => { task.stage = ev.stage; task.message = ev.message; if (ev.attempt) task.attempt = ev.attempt; onEvent(ev); this.deps.onChange(); };
    const recordPending = (sessionName: string, endpoint: string | null, reason: 'unknown_outcome' | 'unverified_ownership', detail: string) =>
      recordPendingAllocation(this.deps.ledger, { accountId: activeId, idempotencyKey: req.idempotencyKey?.trim() || undefined, sessionName, hardware: req.hardware, endpoint, reason, detail });

    try {
      if (taskAbort.signal.aborted) throw new Error('开卡已取消');
      emit({ stage: 'patching', message: '正在核验 WSL google-colab-cli 3 项热修复补丁...' });
      const patchRes = await this.ensurePatched();
      if (taskAbort.signal.aborted) throw new Error('开卡已取消');
      emit({ stage: patchRes.ok ? 'info' : 'warning', message: patchRes.summary });
      const deadline = Date.now() + maxWaitMs;
      let attempt = 1, consecutive503 = 0;

      while (attempt <= maxAttempts) {
        if (taskAbort.signal.aborted) throw new Error('开卡已取消');
        const sessionName = attempt === 1 ? baseName : `${baseName.slice(0, 56)}-r${attempt}`;
        task.sessionName = sessionName; task.accountId = activeId;
        emit({ stage: 'allocating', attempt, maxAttempts, message: `第 ${attempt}/${maxAttempts} 次申请 ${req.hardware}${req.highMem ? ' (High-RAM)' : ''} 云卡（${sessionName}）...` });

        const allocRes = await this.runInAllocationGate(async () => {
          if (taskAbort.signal.aborted) throw new Error('开卡已取消');
          const before = await fetchAccountAssignments(this.deps.accounts, activeId).catch(() => ({ ok: false, list: [] as RemoteAssignment[] }));
          if (taskAbort.signal.aborted) throw new Error('开卡已取消');
          const cmd = buildWslAllocationScript({
            req, sessionName, accountId: activeId, pluginRootDir: this.deps.pluginRootDir,
            colabPath: this.deps.getColabPath(), pythonPath: this.deps.getPythonPath(), proxyUrl: this.deps.getProxyUrl?.(),
          });
          const res = await dispatchWslAllocScript({
            accounts: this.deps.accounts, activeId, expectedAccountId: req.expectedAccountId,
            distro: this.deps.getDistro(), cmd, signal: taskAbort.signal, execWsl: this.deps.runWslScript,
          });
          if (res.status === 'cancelled_before_dispatch') throw new Error('开卡已取消');
          if (res.status === 'account_switched') {
            return { ok: false as const, is503: false, is412: false, fatalNoRetry: true as const, suspendedPending: false as const, canRetryAfterFailure: false as const, error: res.error };
          }
          const managedSet = new Set(this.deps.ledger.listManaged().filter((m) => m.accountId === activeId && !isPendingManagedSentinel(m)).map((m) => m.endpoint));
          if (!res.ok) {
            return classifyAndReconcileAllocFailure({
              accounts: this.deps.accounts, distro: this.deps.getDistro(), accountId: activeId, sessionName, hardware: req.hardware,
              before, managedEndpoints: managedSet, stdout: res.stdout, stderr: res.stderr, graceMs: this.deps.orphanReapGraceMs ?? 10_000,
              signal: taskAbort.signal, emit, attempt, maxAttempts, execWsl: this.deps.runWslScript,
              onRecordPending: (ep, reason, detail) => { recordPending(sessionName, ep, reason, detail); },
            });
          }
          const after = await fetchAccountAssignments(this.deps.accounts, activeId).catch(() => ({ ok: false, list: [] as RemoteAssignment[] }));
          const stateEp = extractStateEndpoint(res.stdout) ?? (await lookupEndpointInAccountStateFile(this.deps.getDistro(), activeId, sessionName, this.deps.runWslScript, taskAbort.signal.aborted ? 1_000 : 10_000).catch(() => null));
          const verified = verifyAllocatedAssignment({ stateEp, before, after, managedEndpoints: managedSet });
          if (!verified.ok) {
            recordPending(sessionName, verified.knownEndpoint, verified.reason, verified.error);
            return { ok: false as const, is503: false, is412: false, fatalNoRetry: true as const, suspendedPending: true as const, canRetryAfterFailure: false as const, error: verified.error };
          }
          return { ok: true as const, assignment: verified.assignment, ownershipVerified: true as const };
        });

        if (!allocRes.ok) {
          if (allocRes.suspendedPending) throw new Error(allocRes.error);
          if (taskAbort.signal.aborted) throw new Error('开卡已取消');
          if (allocRes.is412) {
            this.deps.cooldowns?.markCooldown(activeId, '412_limit', Date.now(), 'HTTP 412 限额或并发冲突');
            attempted.add(activeId);
            if (req.autoSwitchAccount) {
              const sw = await switchForReason(`账号 ${activeAcc.email} 触发 HTTP 412 限额`, emit, taskId);
              if (sw) { assertNoDup(sw.id, taskId); activeId = sw.id; activeAcc = sw; attempt = 1; consecutive503 = 0; continue; }
            }
            throw new Error(allocRes.error);
          }
          if (allocRes.fatalNoRetry) throw new Error(allocRes.error);
          if (allocRes.is503) {
            consecutive503 += 1;
            if (req.autoRetry === false) { if (consecutive503 >= maxConsecutive503) this.deps.cooldowns?.markCooldown(activeId, '503_exhausted', Date.now(), '503 暂无空闲算力'); throw new Error(allocRes.error); }
            if (Date.now() >= deadline) { this.deps.cooldowns?.markCooldown(activeId, '503_exhausted', Date.now(), '503 排队超时'); throw new Error(`排队等待 ${req.hardware} 算力超过最大等待时间（${Math.round(maxWaitMs / 60_000)} 分钟）`); }
            if (consecutive503 >= maxConsecutive503) {
              this.deps.cooldowns?.markCooldown(activeId, '503_exhausted', Date.now(), '连续 503 暂无空闲算力');
              if (req.autoSwitchAccount) {
                attempted.add(activeId);
                const sw = await switchForReason(`账号 ${activeAcc.email} 连续 503 暂无空闲`, emit, taskId);
                if (sw) { assertNoDup(sw.id, taskId); activeId = sw.id; activeAcc = sw; attempt = 1; consecutive503 = 0; continue; }
              }
            }
            emit({ stage: 'queued', attempt, maxAttempts, message: `Google Colab ${req.hardware} 暂无空闲，${retryDelaySec}s 后自动重排队...` });
            await sleepAbortable(retryDelaySec * 1000, taskAbort.signal); continue;
          }
          consecutive503 = 0;
          if (allocRes.canRetryAfterFailure && attempt < maxAttempts) { emit({ stage: 'retrying', attempt, maxAttempts, message: `开卡失败，${retryDelaySec}s 后重试：${allocRes.error}` }); attempt += 1; await sleepAbortable(retryDelaySec * 1000, taskAbort.signal); continue; }
          throw new Error(allocRes.error);
        }

        consecutive503 = 0;
        const post = await finalizeAllocatedSession({
          providerId: this.deps.providerId, pluginRootDir: this.deps.pluginRootDir, execRunner: this.deps.execRunner,
          ledger: this.deps.ledger, onStopSession: this.deps.onStopSession, emit, signal: taskAbort.signal, req, defaults,
          accountId: activeId, accountEmail: activeAcc.email, sessionName, assignment: allocRes.assignment,
          ownershipVerified: allocRes.ownershipVerified, attempt, maxAttempts,
          minVramMib: req.minVramMib ?? defaults.minVramMib, onExhausted: req.onExhausted ?? defaults.onExhausted,
        });
        if (post.status === 'retry_vram') {
          if (isG4Tier(req.hardware, allocRes.assignment.accelerator) || req.autoRetry === false) throw new Error('已分配的云端实例不允许自动重开，请点击「刷新」核对当前会话状态');
          attempt += 1; await sleepAbortable(retryDelaySec * 1000, taskAbort.signal); continue;
        }
        return post.session;
      }
      throw new Error('开卡流程意外结束');
    } finally {
      externalSignal?.removeEventListener('abort', onExtAbort);
      this.activeTasks.delete(taskId);
      this.deps.onChange();
    }
  }
}
