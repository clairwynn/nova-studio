import { classifyAllocationError, formatLocalPreHttpError, type AllocationErrorClass } from './allocErrorClassify.js';
import type { ProvisionEvent } from '@stelaxis/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import type { ColabLedgerStore } from './ledger.js';
import {
  findPendingAllocation,
  isPendingManagedSentinel,
  listPendingAllocations,
  recordPendingAllocation,
  type PendingAllocationRecord,
} from './pendingAllocStore.js';
import {
  diffNewEndpoints,
  extractStateEndpoint,
  isCapacityQueueError,
  isDefiniteAllocationRejection,
  isExplicitNonG4Hardware,
  isG4Tier,
  isHttp412LimitError,
  isNonRetryableAllocationError,
  sleepAbortable,
  type ColabAcquireRequest,
} from './provisionerGuards.js';
import { normalizeHardwareName, type RemoteAssignment } from './usageTracker.js';
import { buildAccountStatePathExpr } from './wslHost.js';
import { runWslScript, shellQuote, stripAnsi } from './wslTransport.js';
import { verifiedUnassign } from './verifiedUnassign.js';

export async function fetchAccountAssignments(accounts: AccountStore, accountId: string): Promise<{ ok: boolean; list: RemoteAssignment[] }> {
  const res = await accounts.callHelper<{
    accounts?: { id: string; ok: boolean; assignments?: { endpoint: string; accelerator: string; variant: string; shape: string; proxy_host: string | null }[] }[];
  }>('assignments', [accountId], undefined, 25_000);
  const rows = res.data?.accounts;
  const acc = Array.isArray(rows) && rows.length === 1 && rows[0]?.id === accountId ? rows[0] : undefined;
  if (res.ok !== true || res.error || acc?.ok !== true || !Array.isArray(acc.assignments) ||
      acc.assignments.some((a) => !a || typeof a.endpoint !== 'string' || !a.endpoint.trim() ||
        typeof a.accelerator !== 'string' || typeof a.variant !== 'string' || typeof a.shape !== 'string') ||
      new Set(acc.assignments.map((a) => a.endpoint)).size !== acc.assignments.length) return { ok: false, list: [] };
  return {
    ok: true,
    list: acc.assignments.map((a) => ({ endpoint: a.endpoint, accelerator: a.accelerator, variant: a.variant, shape: a.shape, proxyHost: a.proxy_host })),
  };
}

export async function lookupEndpointInAccountStateFile(
  distro: string,
  accountId: string,
  sessionName: string,
  execWsl: typeof runWslScript = runWslScript,
  timeoutMs = 10_000,
): Promise<string | null> {
  const stateExpr = buildAccountStatePathExpr(accountId);
  const script = `STATE=${stateExpr}
if [ ! -f "$STATE" ]; then exit 0; fi
python3 -c 'import json,sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    if isinstance(d, dict):
        s = d.get(sys.argv[2])
        if not isinstance(s, dict) and isinstance(d.get("sessions"), dict):
            s = d["sessions"].get(sys.argv[2])
        ep = s.get("endpoint") if isinstance(s, dict) else ""
        if isinstance(ep, str) and ep:
            print("STELAXIS_STATE_EP:" + ep)
except Exception:
    pass' "$STATE" ${shellQuote(sessionName)}`;
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = new Promise<{ ok: false; exitCode: number; stdout: string; stderr: string }>((resolve) => {
    timer = setTimeout(() => {
      ctrl.abort();
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: 'state lookup timed out' });
    }, timeoutMs);
  });
  try {
    const r = await Promise.race([
      Promise.resolve().then(() => execWsl(distro, script, { timeoutMs, signal: ctrl.signal })),
      timedOut,
    ]);
    return extractStateEndpoint(typeof r?.stdout === 'string' ? r.stdout : '');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface AllocFailureReconcileResult {
  unverifiedNewFound: boolean;
  verificationFailed: boolean;
  knownEndpoint: string | null;
  provenNonG4Reaped?: boolean;
  reasonDetail?: string;
}

export interface AllocAttemptFailureResult {
  ok: false;
  classification?: AllocationErrorClass;
  is503: boolean;
  is412: boolean;
  fatalNoRetry: boolean;
  suspendedPending: boolean;
  canRetryAfterFailure: boolean;
  error: string;
}

export async function reapProvenOrphanOnAllocFailure(opts: {
  accounts: AccountStore; distro: string; accountId: string; sessionName: string;
  hardware: ColabAcquireRequest['hardware']; before: { ok: boolean; list: RemoteAssignment[] };
  managedEndpoints: ReadonlySet<string>; stdout: string; graceMs: number; signal: AbortSignal;
  emit: (ev: ProvisionEvent) => void; attempt: number; maxAttempts: number;
  execWsl?: typeof runWslScript; isDefinitelyRejected?: boolean;
  canReap?: (endpoint: string) => boolean;
}): Promise<AllocFailureReconcileResult> {
  const lookupTimeoutMs = 10_000;
  const readStateEp = async (allowWslLookup = true): Promise<string | null> =>
    extractStateEndpoint(opts.stdout) ??
    (allowWslLookup
      ? await lookupEndpointInAccountStateFile(opts.distro, opts.accountId, opts.sessionName, opts.execWsl, lookupTimeoutMs).catch(() => null)
      : null);
  const isFreshEp = (ep: string | null): ep is string =>
    Boolean(ep && !opts.before.list.some((a) => a.endpoint === ep) && !opts.managedEndpoints.has(ep));

  if (!opts.before.ok) {
    const stateEp = await readStateEp(true);
    const knownEndpoint = stateEp && !opts.managedEndpoints.has(stateEp) ? stateEp : null;
    const reasonDetail = opts.signal.aborted ? '开卡已取消，但开卡前无法查询远端分配列表（受理状态不明）' : '开卡前无法查询远端分配列表';
    opts.emit({ stage: 'warning', attempt: opts.attempt, maxAttempts: opts.maxAttempts, message: `${reasonDetail}，已挂起并保留待核对记录，停止重试以防重复开卡；请点击「刷新」核对` });
    return { unverifiedNewFound: false, verificationFailed: true, knownEndpoint, reasonDetail };
  }
  opts.emit({ stage: 'warning', attempt: opts.attempt, maxAttempts: opts.maxAttempts, message: '开卡未完成，正在核查云端实例归属...' });
  if (opts.graceMs > 0 && !opts.signal.aborted) await sleepAbortable(opts.graceMs, opts.signal).catch(() => {});
  const after = await fetchAccountAssignments(opts.accounts, opts.accountId).catch(() => ({ ok: false, list: [] as RemoteAssignment[] }));
  if (!after.ok) {
    const stateEp = await readStateEp(true);
    const knownEndpoint = isFreshEp(stateEp) ? stateEp : null;
    const reasonDetail = opts.signal.aborted ? '开卡已取消，但提交后无法查询远端分配列表（受理状态不明）' : '无法查询远端分配列表';
    opts.emit({ stage: 'warning', attempt: opts.attempt, maxAttempts: opts.maxAttempts, message: `${reasonDetail}，已挂起并保留待核对记录，未释放或停卡且停止重试以防重复开卡` });
    return { unverifiedNewFound: false, verificationFailed: true, knownEndpoint, reasonDetail };
  }
  const newEps = diffNewEndpoints(opts.before.list, after.list);
  if (newEps.length === 0) {
    if (opts.isDefinitelyRejected) return { unverifiedNewFound: false, verificationFailed: false, knownEndpoint: null };
    const stateEp = await readStateEp(true);
    if (isFreshEp(stateEp)) {
      const reasonDetail = opts.signal.aborted ? '开卡已取消，但本地状态文件已记录端点且远端列表暂未同步' : '本地状态文件已记录端点但远端列表暂未同步';
      opts.emit({ stage: 'warning', attempt: opts.attempt, maxAttempts: opts.maxAttempts, message: `${reasonDetail}，已挂起并保留待核对记录，停止重试以防重复开卡；请点击「刷新」核对` });
      return { unverifiedNewFound: false, verificationFailed: true, knownEndpoint: stateEp, reasonDetail };
    }
    const reasonDetail = opts.signal.aborted
      ? '开卡已取消，但开卡请求已提交且远端列表暂空（受理状态不明，可能延迟出现）'
      : '开卡返回非明确拒绝错误且远端列表暂空（受理状态不明，可能延迟出现）';
    opts.emit({ stage: 'warning', attempt: opts.attempt, maxAttempts: opts.maxAttempts, message: `${reasonDetail}；已挂起并保留待核对记录，未释放、重启或停卡且停止重试以防重复开卡，请点击「刷新」核对` });
    return { unverifiedNewFound: false, verificationFailed: true, knownEndpoint: null, reasonDetail };
  }
  const stateEp = await readStateEp(true);
  const proven = isFreshEp(stateEp) ? newEps.find((a) => a.endpoint === stateEp) : undefined;
  const provenIsG4 = Boolean(proven && isG4Tier(proven.variant, proven.accelerator));
  if (isG4Tier(opts.hardware) || provenIsG4) {
    const cancelPrefix = opts.signal.aborted ? '开卡已取消，' : '';
    opts.emit({ stage: 'warning', attempt: opts.attempt, maxAttempts: opts.maxAttempts, message: '检测到新增云端端点，但 G4 与未核实归属实例严禁自动释放；请点击「刷新」核对' });
    return { unverifiedNewFound: true, verificationFailed: false, knownEndpoint: proven?.endpoint ?? null, reasonDetail: proven ? `${cancelPrefix}已保留新增 G4 端点 ${proven.endpoint}` : `${cancelPrefix}检测到新增云端端点但无法核实归属` };
  }
  let provenNonG4Reaped = false;
  if (proven && !isExplicitNonG4Hardware(proven.accelerator, proven.variant)) {
    return { unverifiedNewFound: true, verificationFailed: false, knownEndpoint: proven.endpoint, reasonDetail: '硬件型号未核实，已阻止自动停卡' };
  }
  if (proven) {
    const u = await verifiedUnassign(opts.accounts, opts.accountId, proven.endpoint, opts.hardware,
      () => opts.accounts.getActiveAccountId() === opts.accountId &&
        normalizeHardwareName(proven.accelerator, proven.variant) === opts.hardware &&
        (opts.canReap?.(proven.endpoint) ?? true))
      .catch(() => ({ ok: false as const, error: { kind: 'other', detail: 'unassign failed' } }));
    if (u.ok || u.error?.kind === 'session_gone') provenNonG4Reaped = true;
    else {
      opts.emit({ stage: 'warning', attempt: opts.attempt, maxAttempts: opts.maxAttempts, message: '释放已核实非 G4 孤儿实例失败，已挂起并停止重试以防重复开卡；请点击「刷新」核对' });
      return { unverifiedNewFound: false, verificationFailed: true, knownEndpoint: proven.endpoint, reasonDetail: `释放孤儿端点 ${proven.endpoint} 失败` };
    }
  }
  const hasUnverified = newEps.some((a) => !proven || a.endpoint !== proven.endpoint);
  if (hasUnverified) opts.emit({ stage: 'warning', attempt: opts.attempt, maxAttempts: opts.maxAttempts, message: '检测到未核实归属的新增云端端点，已保留原状未释放；请点击「刷新」核对' });
  return { unverifiedNewFound: hasUnverified, verificationFailed: false, knownEndpoint: null, provenNonG4Reaped, reasonDetail: hasUnverified ? '检测到未核实归属的新增云端端点' : undefined };
}

export async function classifyAndReconcileAllocFailure(opts: {
  accounts: AccountStore; distro: string; accountId: string; sessionName: string;
  hardware: ColabAcquireRequest['hardware']; before: { ok: boolean; list: RemoteAssignment[] };
  managedEndpoints: ReadonlySet<string>; stdout: string; stderr: string; exitCode?: number | null; graceMs: number;
  signal: AbortSignal; emit: (ev: ProvisionEvent) => void; attempt: number; maxAttempts: number;
  execWsl?: typeof runWslScript;
  onRecordPending: (endpoint: string | null, reason: 'unknown_outcome' | 'unverified_ownership', detail: string) => void;
  canReap?: (endpoint: string) => boolean;
}): Promise<AllocAttemptFailureResult> {
  const combined = stripAnsi(`${opts.stdout}\n${opts.stderr}`);
  const baseErr = combined.slice(-300) || (opts.signal.aborted ? '开卡已取消' : 'colab new 执行失败');
  if (opts.exitCode === 77 || (opts.signal.aborted && /(?:^|\n)STELAXIS_COMMAND_(?:TERMINATED|CANCELLED_BEFORE_START)(?:\n|$)/.test(opts.stderr)
      && !opts.stderr.includes('STELAXIS_ASSIGNMENT_STARTED'))) {
    return { ok: false, classification: 'local_pre_http', is503: false, is412: false, fatalNoRetry: true, suspendedPending: false, canRetryAfterFailure: false, error: baseErr };
  }
  if (opts.exitCode === 78 || ((opts.signal.aborted || opts.exitCode === 124 || opts.exitCode === 130) && opts.stderr.includes('STELAXIS_ASSIGNMENT_STARTED'))) {
    const error = '分配请求已进入云端受理阶段，结果待核对';
    opts.onRecordPending(extractStateEndpoint(opts.stdout), 'unknown_outcome', error);
    return { ok: false, classification: 'ambiguous_in_flight', is503: false, is412: false, fatalNoRetry: true, suspendedPending: true, canRetryAfterFailure: false, error };
  }
  const classification = classifyAllocationError(combined, opts.exitCode);
  if (classification === 'local_pre_http' && !opts.signal.aborted && !extractStateEndpoint(opts.stdout)) {
    return { ok: false, classification, is503: false, is412: false, fatalNoRetry: true, suspendedPending: false, canRetryAfterFailure: false, error: formatLocalPreHttpError(combined, baseErr) };
  }
  const is503 = isCapacityQueueError(combined), is412 = isHttp412LimitError(combined), nonRetryable = isNonRetryableAllocationError(combined);
  const definitelyRejected = is503 || is412 || nonRetryable || isDefiniteAllocationRejection(combined);
  const reap: AllocFailureReconcileResult = is503
    ? { unverifiedNewFound: false, verificationFailed: false, knownEndpoint: null, provenNonG4Reaped: false }
    : await reapProvenOrphanOnAllocFailure({
        accounts: opts.accounts, distro: opts.distro, accountId: opts.accountId, sessionName: opts.sessionName,
        hardware: opts.hardware, before: opts.before, managedEndpoints: opts.managedEndpoints, canReap: opts.canReap,
        stdout: opts.stdout, graceMs: opts.graceMs, signal: opts.signal, emit: opts.emit,
        attempt: opts.attempt, maxAttempts: opts.maxAttempts, execWsl: opts.execWsl, isDefinitelyRejected: definitelyRejected,
      });
  const mustSuspend = reap.verificationFailed || reap.unverifiedNewFound;
  if (mustSuspend) opts.onRecordPending(reap.knownEndpoint, reap.verificationFailed ? 'unknown_outcome' : 'unverified_ownership', reap.reasonDetail || baseErr);
  const err = reap.verificationFailed
    ? `${baseErr}（${reap.reasonDetail || '受理状态不明'}，已挂起并保留待核对记录，未释放、重启或停卡且停止重试以防重复开卡；请点击「刷新」核对）`
    : reap.unverifiedNewFound ? `${baseErr}（${reap.reasonDetail || '检测到新增云端端点但无法核实归属'}，未释放无关实例并已停止重试以防重复开卡；请点击「刷新」核对）` : baseErr;
  const canRetryAfterFailure = !mustSuspend && !nonRetryable && !isG4Tier(opts.hardware) && Boolean(reap.provenNonG4Reaped);
  return { ok: false, classification, is503, is412, fatalNoRetry: mustSuspend || nonRetryable, suspendedPending: mustSuspend, canRetryAfterFailure, error: err };
}

export interface PendingReconcileItem {
  record: PendingAllocationRecord;
  state: 'matched_remote' | 'candidate_remote_found' | 'not_seen_remote' | 'query_failed';
  matchedEndpoint: string | null;
  candidateEndpoints: string[];
  enrichedFromStateFile: boolean;
}

export interface PendingReconcileReport {
  ok: boolean;
  items: PendingReconcileItem[];
}

function matchesPendingHardware(pendingHw: string, remoteAcc: string, remoteVar?: string): boolean {
  return isG4Tier(pendingHw) ? isG4Tier(remoteAcc, remoteVar ?? remoteAcc) : normalizeHardwareName(pendingHw) === normalizeHardwareName(remoteAcc, remoteVar);
}

/** Non-destructive refresh reconciliation for persisted pending allocations (never releases/stops/auto-clears). */
export async function reconcilePendingAllocations(opts: {
  accounts: AccountStore; ledger: ColabLedgerStore; distro: string;
  accountId?: string; execWsl?: typeof runWslScript;
}): Promise<PendingReconcileReport> {
  const pending = listPendingAllocations(opts.ledger).filter((p) => !opts.accountId || p.accountId === opts.accountId);
  if (pending.length === 0) return { ok: true, items: [] };
  const remoteByAccount = new Map<string, { ok: boolean; list: RemoteAssignment[] }>();
  for (const accId of new Set(pending.map((p) => p.accountId))) {
    remoteByAccount.set(accId, await fetchAccountAssignments(opts.accounts, accId).catch(() => ({ ok: false, list: [] as RemoteAssignment[] })));
  }

  const items: PendingReconcileItem[] = [];
  let allQueriesOk = true;
  for (const rec of pending) {
    const remote = remoteByAccount.get(rec.accountId);
    if (!remote || !remote.ok) {
      allQueriesOk = false;
      items.push({ record: rec, state: 'query_failed', matchedEndpoint: rec.endpoint, candidateEndpoints: [], enrichedFromStateFile: false });
      continue;
    }
    let current = findPendingAllocation(opts.ledger, { id: rec.id });
    if (!current) continue;
    let enrichedFromStateFile = false;
    if (!current.endpoint) {
      const stateEp = await lookupEndpointInAccountStateFile(opts.distro, current.accountId, current.sessionName, opts.execWsl).catch(() => null);
      const liveRec = findPendingAllocation(opts.ledger, { id: current.id });
      if (!liveRec) continue;
      current = liveRec;
      if (!current.endpoint && stateEp && remote.list.some((a) => a.endpoint === stateEp)) {
        const liveManagedHasEp = opts.ledger.listManaged().some((m) => !isPendingManagedSentinel(m) && m.accountId === current!.accountId && m.endpoint === stateEp);
        const otherPendingOwnsEp = listPendingAllocations(opts.ledger).some((p) => p.id !== current!.id && p.accountId === current!.accountId && p.endpoint === stateEp);
        if (!liveManagedHasEp && !otherPendingOwnsEp) {
          current = recordPendingAllocation(opts.ledger, {
            accountId: current.accountId, idempotencyKey: current.idempotencyKey, sessionName: current.sessionName,
            hardware: current.hardware, endpoint: stateEp, reason: current.reason, detail: current.detail,
          });
          enrichedFromStateFile = true;
        }
      }
    }
    if (current.endpoint && remote.list.some((a) => a.endpoint === current!.endpoint)) {
      items.push({ record: current, state: 'matched_remote', matchedEndpoint: current.endpoint, candidateEndpoints: [current.endpoint], enrichedFromStateFile });
      continue;
    }
    const managedEps = new Set(opts.ledger.listManaged().filter((m) => !isPendingManagedSentinel(m) && m.accountId === current!.accountId && Boolean(m.endpoint)).map((m) => m.endpoint));
    const candidates = remote.list.filter((a) => !managedEps.has(a.endpoint) && matchesPendingHardware(current!.hardware, a.accelerator, a.variant)).map((a) => a.endpoint);
    items.push({ record: current, state: candidates.length > 0 ? 'candidate_remote_found' : 'not_seen_remote', matchedEndpoint: null, candidateEndpoints: candidates, enrichedFromStateFile });
  }
  return { ok: allQueriesOk, items };
}


export { reconcilePendingFromLiveSessions } from './pendingLiveReconcile.js';
