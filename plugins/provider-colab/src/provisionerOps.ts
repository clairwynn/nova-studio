import path from 'node:path';
import { cooldownBlockMessage } from './provisionProgress.js';
import { coversAllocation } from './allocationBudget.js';
import type { ComputeSession, PortForwardInfo, ProvisionEvent } from '@stelaxis/plugin-sdk';
import { selectBestAccount, type AccountCooldownTracker, type AccountRoutingResult } from './accountRouter.js';
import type { AccountStore, SavedAccountMeta } from './accountStore.js';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import {
  findPendingAllocation, formatPendingAllocationBlockError, isPendingManagedSentinel, type PendingAllocationRecord,
} from './pendingAllocStore.js';
import {
  buildColabNewArgs, buildRoutingInputForAccounts, countAccountActiveSessions, evaluateAccountPreAlloc,
  findDuplicateSessionConflict, formatActiveTunnelBlockMessage, isG4Tier,
  resolveEffectiveMinBalanceCu, validateSessionName,
  type ColabAcquireRequest, type ProvisionRouteSelector, type ProvisionTaskSummary,
} from './provisionerGuards.js';
import type { AccountUsageSnapshot, RemoteAssignment } from './usageTracker.js';
import { isValidAccountId, normalizeExpectedAccountId } from './validators.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet } from './wslHost.js';
import { runWslScript, shellQuote, superviseWslCommand, winPathToWsl } from './wslTransport.js';

const BOUND_ASSIGNMENT_REFUSED = '[stelaxis] bound allocation refused';
const BOUND_ASSIGNMENT_REFUSED_EXIT = 77;

export function buildWslAllocationScript(opts: {
  req: ColabAcquireRequest; sessionName: string; accountId: string; pluginRootDir: string;
  colabPath?: string; pythonPath?: string; proxyUrl?: string;
}): string {
  const { req, sessionName, accountId } = opts;
  const args = buildColabNewArgs({ sessionName, hardware: req.hardware, highMem: req.highMem }).map(shellQuote).join(' ');
  const guard = winPathToWsl(path.join(opts.pluginRootDir, 'scripts', 'stelaxis_bound_alloc.py'));
  const invoke = [
        '[ -x "$STELAXIS_PY" ] && [ -r ' + shellQuote(guard) + ' ] || { echo ' + shellQuote(BOUND_ASSIGNMENT_REFUSED) + ' >&2; exit 77; }',
        '"$STELAXIS_PY" -B ' + shellQuote(guard) + ' ' + shellQuote(accountId),
      ].join('\n');
  return superviseWslCommand([
    'set -euo pipefail',
    buildColabResolveSnippet(opts.colabPath, opts.pythonPath, opts.proxyUrl),
    'STATE=' + buildAccountStatePathExpr(accountId),
    'mkdir -p "$(dirname "$STATE")"',
    'export COLAB_CLI_ASSIGN_RETRIES=0',
    invoke + ' --config "$STATE" ' + args,
  ].join('\n'), 150);
}

export {
  fetchAccountAssignments,
  lookupEndpointInAccountStateFile,
  reapProvenOrphanOnAllocFailure,
  type AllocFailureReconcileResult,
} from './pendingReconcile.js';

export type WslAllocDispatchResult =
  | { status: 'cancelled_before_dispatch' }
  | { status: 'account_switched'; error: string }
  | { status: 'dispatched'; ok: boolean; exitCode: number | null; stdout: string; stderr: string };

export async function dispatchWslAllocScript(opts: {
  accounts: AccountStore; activeId: string; readBalance: () => AccountUsageSnapshot | null;
  effectiveMinBalanceCu: number; refreshBalance?: () => Promise<void>; expectedAccountId?: string;
  checkCapacity?: () => void;
  estimatedCu?: number;
  distro: string; cmd: string; signal: AbortSignal; execWsl?: typeof runWslScript;
}): Promise<WslAllocDispatchResult> {
  return opts.accounts.slotLock.acquireRead<WslAllocDispatchResult>(async () => {
    if (opts.signal.aborted) return { status: 'cancelled_before_dispatch' };
    if ((opts.expectedAccountId && opts.activeId !== opts.expectedAccountId) || opts.accounts.getActiveAccountId() !== opts.activeId) {
      return { status: 'account_switched', error: '开卡期间活跃 Google 账号已切换，已安全中止本次申请' };
    }
    // An allocation can sit in the queue long past the initial fresh reading.
    let latest = opts.readBalance();
    if ((!latest || latest.stale || latest.balanceCu === null) && opts.refreshBalance) {
      await opts.refreshBalance().catch(() => {});
      if (opts.signal.aborted) return { status: 'cancelled_before_dispatch' };
      latest = opts.readBalance();
    }
    if (!latest || latest.accountId !== opts.activeId || latest.stale !== false ||
        latest.balanceCu === null || !coversAllocation(latest.balanceCu, opts.effectiveMinBalanceCu, opts.estimatedCu)) {
      throw new Error('派发前余额已过期、未知或触及保底下限，本次申请已中止');
    }
    // The slot queue and the forced balance refresh can outlive the initial decision.
    opts.checkCapacity?.();
    if (opts.accounts.getActiveAccountId() !== opts.activeId) return { status: 'account_switched', error: '派发前账号已变更' };
    try {
      const raw = await (opts.execWsl ?? runWslScript)(opts.distro, opts.cmd, { timeoutMs: 161_000, signal: opts.signal, supervise: true });
      if (raw.exitCode === BOUND_ASSIGNMENT_REFUSED_EXIT) {
        return { status: 'account_switched', error: '无法在云卡分配前确认核准账号，已中止本次申请' };
      }
      return {
        status: 'dispatched',
        ok: Boolean(raw?.ok),
        exitCode: typeof raw?.exitCode === 'number' ? raw.exitCode : raw?.ok ? 0 : -1,
        stdout: typeof raw?.stdout === 'string' ? raw.stdout : '',
        stderr: typeof raw?.stderr === 'string' ? raw.stderr : '',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : err == null ? '' : String(err);
      return { status: 'dispatched', ok: false, exitCode: -1, stdout: '', stderr: msg };
    }
  });
}

export function toReusedComputeSession(providerId: string, m: ManagedSessionRecord, ownerAcc: SavedAccountMeta): ComputeSession {
  if (m.accountId !== ownerAcc.id) {
    throw new Error(`复用会话账号不一致：会话归属 ${m.accountId}，与核准账号 ${ownerAcc.id} 不匹配`);
  }
  return {
    id: m.name, name: m.name, providerId, accountId: m.accountId, accountEmail: ownerAcc.email,
    hardware: m.hardware, gpuName: m.gpuName, vramMib: m.vramMib, region: m.region, highMem: m.highMem,
    status: 'running', endpoint: m.endpoint, reused: true,
    startedAt: new Date(m.startedAtMs).toISOString(), autoStopAt: m.autoStopAtMs, watchdogArmed: m.watchdogArmed,
  };
}

export function formatIdempotencyConflictError(opts: {
  key: string; ownerAccountId: string; activeAcc: SavedAccountMeta;
  savedAccounts: readonly SavedAccountMeta[]; session?: Pick<ManagedSessionRecord, 'name' | 'endpoint'>;
}): string {
  const owner = opts.savedAccounts.find((a) => a.id === opts.ownerAccountId);
  const ownerLabel = owner ? `${owner.email}（${owner.id}）` : opts.ownerAccountId;
  const target = opts.session ? `活跃会话 ${opts.session.name}（${opts.session.endpoint}）` : '正在进行的开卡任务';
  return `幂等键 ${opts.key} 已绑定账号 ${ownerLabel} 的${target}，与当前活跃账号 ${opts.activeAcc.email}（${opts.activeAcc.id}）不一致；未核准归属账号前已拒绝复用与新开卡，请先切换并核准正确账号后重试`;
}

export async function resolveActiveAccountOrNull(accounts: AccountStore): Promise<{ activeId: string; activeAcc: SavedAccountMeta } | null> {
  if (!accounts.getActiveAccountId() && accounts.listSaved().length > 0) await accounts.syncSlotStatus().catch(() => {});
  const activeId = accounts.getActiveAccountId();
  const activeAcc = accounts.listSaved().find((a) => a.id === activeId);
  return activeId && activeAcc ? { activeId, activeAcc } : null;
}

export async function readAccountUsageWithOptionalRefresh(
  accountId: string, getAccountUsage?: (accountId: string) => AccountUsageSnapshot | null,
  refreshUsage?: () => Promise<void>, signal?: AbortSignal,
): Promise<AccountUsageSnapshot | null> {
  let usage = getAccountUsage?.(accountId) ?? null;
  const stale = !usage || usage.balanceCu === null || !Number.isFinite(usage.balanceCu) || usage.balanceCu < 0 || usage.stale;
  if (stale && refreshUsage && !signal?.aborted) {
    await refreshUsage().catch(() => {});
    usage = getAccountUsage?.(accountId) ?? null;
  }
  return usage;
}

export interface RouteHelperDeps {
  accounts: AccountStore; ledger: ColabLedgerStore;
  getAccountUsage?: (accountId: string) => AccountUsageSnapshot | null; refreshUsage?: () => Promise<void>;
  getRemoteAssignments?: (accountId: string) => RemoteAssignment[]; listActiveTunnels?: () => PortForwardInfo[];
  cooldowns?: AccountCooldownTracker; selectBestAccount?: ProvisionRouteSelector;
  switchAccount?: (targetId: string) => Promise<SavedAccountMeta>;
}

export function routeCandidateAccount(
  deps: RouteHelperDeps,
  activeTasks: readonly ProvisionTaskSummary[],
  opts: {
    tier: ColabAcquireRequest['hardware']; minBalanceCu: number; estimatedCu?: number; preferredAccountId?: string;
    excludeAccountIds?: readonly string[]; stickyPreferred?: boolean; excludeTaskId?: string;
  },
): AccountRoutingResult {
  if (deps.selectBestAccount) return deps.selectBestAccount(opts);
  return selectBestAccount(buildRoutingInputForAccounts({
    tier: opts.tier, savedAccountIds: deps.accounts.listSaved().map((a) => a.id),
    getAccountUsage: deps.getAccountUsage, getRemoteAssignments: deps.getRemoteAssignments,
    managed: deps.ledger.listManaged(), activeTasks, excludeTaskId: opts.excludeTaskId, cooldowns: deps.cooldowns,
    minBalanceCu: opts.minBalanceCu, estimatedCu: opts.estimatedCu, maxConcurrentPerAccount: deps.ledger.getDefaults().maxConcurrentSessions,
    preferredAccountId: opts.preferredAccountId, excludeAccountIds: opts.excludeAccountIds, stickyPreferred: opts.stickyPreferred,
  }));
}

function conflictingAccountIds(
  deps: RouteHelperDeps, activeTasks: readonly ProvisionTaskSummary[],
  baseExcluded: ReadonlySet<string>, sessionName?: string, excludeTaskId?: string,
): string[] {
  const name = sessionName?.trim();
  const managed = name ? deps.ledger.listManaged() : [];
  return deps.accounts.listSaved().filter((account) => baseExcluded.has(account.id) || Boolean(
    name && (findPendingAllocation(deps.ledger, { accountId: account.id, sessionName: name }) ||
      findDuplicateSessionConflict(account.id, name, managed, activeTasks, excludeTaskId)),
  )).map((account) => account.id);
}

export async function tryAutoSwitchAccount(
  deps: RouteHelperDeps,
  activeTasks: readonly ProvisionTaskSummary[],
  opts: {
    req: ColabAcquireRequest; minBalanceCu: number; currentId: string; attempted: Set<string>;
    signal: AbortSignal; emit: (ev: ProvisionEvent) => void; reasonPrefix: string; excludeTaskId?: string;
  },
): Promise<SavedAccountMeta | null> {
  if (opts.signal.aborted) throw new Error('开卡已取消');
  if (opts.req.expectedAccountId) return null;
  const tunnels = deps.listActiveTunnels?.() ?? [];
  if (tunnels.length > 0) throw new Error(formatActiveTunnelBlockMessage(tunnels));
  if (!deps.switchAccount) throw new Error('当前未配置自动切号能力，无法切换账号');
  const routed = routeCandidateAccount(deps, activeTasks, {
    tier: opts.req.hardware, minBalanceCu: opts.minBalanceCu, estimatedCu: opts.req.estimatedCu,
    preferredAccountId: opts.req.preferredAccountId ?? opts.currentId,
    excludeAccountIds: conflictingAccountIds(deps, activeTasks, opts.attempted, opts.req.sessionName, opts.excludeTaskId),
    stickyPreferred: false, excludeTaskId: opts.excludeTaskId,
  });
  if (!routed.accountId || routed.accountId === opts.currentId) return null;
  if (opts.signal.aborted) throw new Error('开卡已取消');
  opts.emit({ stage: 'info', message: `${opts.reasonPrefix}，正在切换至健康账号 ${routed.accountId}...` });
  const switched = await deps.switchAccount(routed.accountId);
  if (opts.signal.aborted) throw new Error('开卡已取消');
  opts.emit({ stage: 'info', message: `已切换至账号 ${switched.email}` });
  return switched;
}

export type PreconditionIdempotencyState =
  | { status: 'none' }
  | { status: 'pending'; record: PendingAllocationRecord }
  | { status: 'match'; ownerAccountId: string }
  | { status: 'account_mismatch'; ownerAccountId: string; session?: Pick<ManagedSessionRecord, 'name' | 'endpoint'> };

export async function runValidateStartPreconditions(
  deps: RouteHelperDeps,
  activeTasks: readonly ProvisionTaskSummary[],
  req: ColabAcquireRequest,
  inspectIdempotency: (accountId: string, key?: string) => PreconditionIdempotencyState,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  let expectedAccountId: string | undefined;
  try { expectedAccountId = normalizeExpectedAccountId(req.expectedAccountId); }
  catch { return { ok: false, status: 400, error: '核准算力账号标识无效，已拒绝开卡' }; }
  const resolved = await resolveActiveAccountOrNull(deps.accounts);
  if (!resolved) return { ok: false, status: 400, error: '当前未登录或未激活 Google 账号，请先前往「云端算力 → 账号与额度」登录' };
  const { activeId, activeAcc } = resolved;
  if (expectedAccountId && activeId !== expectedAccountId) return { ok: false, status: 409, error: '当前活跃账号与核准账号不一致，已拒绝开卡' };
  const allowSwitch = req.autoSwitchAccount && !expectedAccountId;
  if (req.preferredAccountId && !isValidAccountId(req.preferredAccountId)) return { ok: false, status: 400, error: '无效的 preferredAccountId' };
  if (req.reuseSession?.trim()) {
    const reuseKey = req.reuseSession.trim();
    const pendingReuse = findPendingAllocation(deps.ledger, { accountId: activeId, sessionName: reuseKey })
      ?? findPendingAllocation(deps.ledger, { accountId: activeId, endpoint: reuseKey });
    if (pendingReuse) return { ok: false, status: 409, error: formatPendingAllocationBlockError(pendingReuse, activeId) };
    const m = deps.ledger.getManaged(reuseKey, activeId);
    if (m && isPendingManagedSentinel(m)) return { ok: false, status: 409, error: `会话 ${reuseKey} 尚处于待核清状态，未核清前不可复用；请点击「刷新」核对` };
    return m && m.accountId === activeId ? { ok: true } : { ok: false, status: 404, error: `当前活跃账号下找不到可复用的会话：${reuseKey}` };
  }
  const idemKey = req.idempotencyKey?.trim();
  if (idemKey) {
    const idem = inspectIdempotency(activeId, idemKey);
    if (idem.status === 'pending') return { ok: false, status: 409, error: formatPendingAllocationBlockError(idem.record, activeId) };
    if (idem.status === 'account_mismatch' || (idem.status === 'match' && idem.ownerAccountId !== activeId)) {
      return { ok: false, status: 409, error: formatIdempotencyConflictError({
        key: idemKey, ownerAccountId: idem.ownerAccountId, activeAcc, savedAccounts: deps.accounts.listSaved(),
        session: idem.status === 'account_mismatch' ? idem.session : undefined,
      }) };
    }
    if (idem.status === 'match') return { ok: true };
  }
  const requestedName = req.sessionName?.trim();
  if (requestedName && !validateSessionName(requestedName)) return { ok: false, status: 400, error: '会话名仅允许 1-63 位字母、数字、点、下划线或连字符，且须以字母或数字开头' };
  const defaults = deps.ledger.getDefaults();
  const managed = deps.ledger.listManaged();
  const checkNameConflict = (accId: string): { ok: false; status: number; error: string } | null => {
    if (!requestedName) return null;
    const pending = findPendingAllocation(deps.ledger, { accountId: accId, sessionName: requestedName });
    if (pending) return { ok: false, status: 409, error: formatPendingAllocationBlockError(pending, accId) };
    const dupErr = findDuplicateSessionConflict(accId, requestedName, managed, activeTasks);
    return dupErr ? { ok: false, status: 409, error: dupErr } : null;
  };
  if (!allowSwitch) {
    const err = checkNameConflict(activeId);
    if (err) return err;
  }
  const minBalanceCu = resolveEffectiveMinBalanceCu(req.minBalanceCu, defaults.minBalanceCu);
  const estimatedCu = req.estimatedCu ?? 0;
  if (!Number.isFinite(estimatedCu) || estimatedCu < 0) return { ok: false, status: 400, error: '预计用量无效' };
  const usage = await readAccountUsageWithOptionalRefresh(activeId, deps.getAccountUsage, deps.refreshUsage);
  const canRotate = Boolean(allowSwitch && !isG4Tier(req.hardware));
  const cooldown = deps.cooldowns?.getCooldown(activeId, Date.now(), req.hardware);
  if (cooldown && !canRotate) {
    return { ok: false, status: 409, error: cooldownBlockMessage(cooldown.kind) };
  }
  const check = evaluateAccountPreAlloc({
    accountId: activeId, usage, effectiveMinBalanceCu: minBalanceCu, estimatedCu,
    activeSessionsCount: countAccountActiveSessions(activeId, managed, deps.getRemoteAssignments?.(activeId) ?? [], activeTasks),
    maxConcurrentSessions: defaults.maxConcurrentSessions,
    cooldownActive: Boolean(canRotate && cooldown),
  });
  let targetAccountId = activeId;
  if (!check.ok) {
    if (!canRotate || !check.switchable) return { ok: false, status: check.status, error: check.error || '当前账号暂不满足开卡条件' };
    const tunnels = deps.listActiveTunnels?.() ?? [];
    if (tunnels.length > 0) return { ok: false, status: 409, error: formatActiveTunnelBlockMessage(tunnels) };
    const routed = routeCandidateAccount(deps, activeTasks, {
      tier: req.hardware, minBalanceCu, estimatedCu, preferredAccountId: req.preferredAccountId ?? activeId,
      excludeAccountIds: conflictingAccountIds(deps, activeTasks, new Set([activeId]), requestedName), stickyPreferred: false,
    });
    if (!routed.accountId) return { ok: false, status: check.status, error: cooldown ? cooldownBlockMessage(cooldown.kind) : routed.reason };
    targetAccountId = routed.accountId;
  }
  return checkNameConflict(targetAccountId) ?? { ok: true };
}
