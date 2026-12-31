import type { AcquireGpuRequest, ComputeSession, GpuTier, PortForwardInfo } from '@stelaxis/plugin-sdk';
import type { AccountCooldownTracker, AccountRoutingInput, AccountRoutingResult } from './accountRouter.js';
import type { AccountStore, SavedAccountMeta } from './accountStore.js';
import type { ColabExecRunner } from './execRunner.js';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import { isPendingManagedSentinel } from './pendingAllocStore.js';
import type { AccountUsageSnapshot, RemoteAssignment } from './usageTracker.js';
import { isValidSessionName } from './validators.js';
import { coversAllocation } from './allocationBudget.js';
import type { runPatchScript, WslHostKeepalive } from './wslHost.js';
import type { runWslScript } from './wslTransport.js';

export interface ProvisionerDeps {
  providerId: string;
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  getProxyUrl?: () => string;
  keepalive: WslHostKeepalive;
  accounts: AccountStore;
  ledger: ColabLedgerStore;
  execRunner: ColabExecRunner;
  onStopSession: (target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>, hardware: string) => Promise<void>;
  onChange: () => void;
  getAccountUsage?: (accountId: string) => AccountUsageSnapshot | null;
  refreshUsage?: () => Promise<void>;
  getRemoteAssignments?: (accountId: string) => RemoteAssignment[];
  isSessionHeld?: (session: ComputeSession) => boolean;
  listActiveTunnels?: () => PortForwardInfo[];
  cooldowns?: AccountCooldownTracker;
  selectBestAccount?: ProvisionRouteSelector;
  switchAccount?: (targetId: string) => Promise<SavedAccountMeta>;
  orphanReapGraceMs?: number;
  maxConsecutive503?: number;
  probeRetryDelaysMs?: readonly number[];
  runWslScript?: typeof runWslScript;
  runPatchScript?: typeof runPatchScript;
}

export const HIGH_MEM_ALLOWED = new Set<GpuTier>(['CPU', 'T4', 'A100']);

export interface ColabAcquireRequest extends AcquireGpuRequest {
  autoSwitchAccount?: boolean;
  preferredAccountId?: string;
  idempotencyKey?: string;
}

export interface ActiveProvisionTask {
  id: string;
  sessionName: string;
  hardware: GpuTier;
  accountId: string;
  stage: 'patching' | 'allocating' | 'queued' | 'allocated' | 'probing' | 'ready' | 'retrying' | 'info' | 'warning';
  message: string;
  attempt: number;
  maxAttempts: number;
  startedAt: number;
  accountEmail?: string;
  lastError?: string;
  nextRetryAtMs?: number;
  cooldownUntilMs?: number;
  attemptedAccounts?: string[];
  fallbackFrom?: GpuTier;
  abort: AbortController;
}

export function validateSessionName(name: string): boolean {
  return isValidSessionName(name);
}

export function buildColabNewArgs(req: { sessionName: string; hardware: GpuTier; highMem?: boolean }): string[] {
  const args = ['new', '-s', req.sessionName];
  if (req.hardware === 'V5E1' || req.hardware === 'V6E1') args.push('--tpu', req.hardware);
  else if (req.hardware !== 'CPU') args.push('--gpu', req.hardware);
  if (req.highMem && HIGH_MEM_ALLOWED.has(req.hardware)) args.push('--high-mem');
  return args;
}

export { isG4Tier } from './sessionProtection.js';

export function extractStateEndpoint(stdout: string): string | null {
  return stdout.match(/STELAXIS_STATE_EP:(\S+)/)?.[1] ?? null;
}

export function verifyAllocatedAssignment(opts: {
  stateEp: string | null;
  before: { ok: boolean; list: RemoteAssignment[] };
  after: { ok: boolean; list: RemoteAssignment[] };
  managedEndpoints: ReadonlySet<string>;
}):
  | { ok: true; assignment: RemoteAssignment }
  | { ok: false; error: string; knownEndpoint: string | null; reason: 'unknown_outcome' | 'unverified_ownership' } {
  const { stateEp, before, after, managedEndpoints } = opts;
  const newEps = before.ok && after.ok ? diffNewEndpoints(before.list, after.list) : [];
  if (!stateEp) {
    const detail = newEps.length > 1
      ? `，检测到 ${newEps.length} 个新增端点但缺少本会话归属证明`
      : newEps.length === 1 ? '，检测到新增端点但仅凭前后差集无法证明归属' : '但无法确认新分配的实例端点';
    return { ok: false, knownEndpoint: null, reason: 'unverified_ownership', error: `开卡返回成功${detail}，未认领或释放任何端点并已停止重试以防重复开卡；请点击「刷新」核对` };
  }
  if (!before.ok || !after.ok) {
    const knownEndpoint = !managedEndpoints.has(stateEp) ? stateEp : null;
    return { ok: false, knownEndpoint, reason: 'unknown_outcome', error: `开卡返回端点 ${stateEp} 但无法核实远端前后分配列表，未认领并已停止重试以防重复开卡；请点击「刷新」核对` };
  }
  if (before.list.some((a) => a.endpoint === stateEp) || managedEndpoints.has(stateEp)) {
    return { ok: false, knownEndpoint: null, reason: 'unverified_ownership', error: `端点 ${stateEp} 在开卡前已存在或已归属其他受管会话，未认领并已停止重试以防重复开卡；请点击「刷新」核对` };
  }
  const matched = after.list.find((a) => a.endpoint === stateEp);
  if (!matched) {
    return { ok: false, knownEndpoint: stateEp, reason: 'unknown_outcome', error: `账号状态文件记录的端点 ${stateEp} 未出现在远端活跃分配列表中，未认领并已停止重试以防重复开卡；请点击「刷新」核对` };
  }
  return { ok: true, assignment: matched };
}

export function diffNewEndpoints(before: RemoteAssignment[], after: RemoteAssignment[]): RemoteAssignment[] {
  const oldSet = new Set(before.map((a) => a.endpoint));
  return after.filter((a) => !oldSet.has(a.endpoint));
}

export {
  isCapacityQueueError,
  isDefiniteAllocationRejection,
  isExplicitNonG4Hardware,
  isHttp412LimitError,
  isIndeterminateTransportError,
  isNonRetryableAllocationError,
} from './allocErrorClassify.js';

export function resolveEffectiveMinBalanceCu(reqMinBalanceCu: number | null | undefined, defaultMinBalanceCu: number | null): number {
  if (typeof reqMinBalanceCu === 'number' && Number.isFinite(reqMinBalanceCu)) return Math.max(0, reqMinBalanceCu);
  if (reqMinBalanceCu === null) return 0;
  if (typeof defaultMinBalanceCu === 'number' && Number.isFinite(defaultMinBalanceCu)) return Math.max(0, defaultMinBalanceCu);
  return 0;
}

export type ProvisionTaskSummary = Pick<ActiveProvisionTask, 'id' | 'sessionName' | 'accountId'>;

export function countAccountActiveSessions(
  accountId: string,
  managed: readonly ManagedSessionRecord[],
  remoteAssignments: readonly RemoteAssignment[],
  activeTasks: readonly ProvisionTaskSummary[],
  excludeTaskId?: string,
): number {
  const endpoints = new Set<string>();
  for (const m of managed) {
    if (m.accountId === accountId && !isPendingManagedSentinel(m)) endpoints.add(m.endpoint || m.name);
  }
  for (const a of remoteAssignments) {
    if (a.endpoint) endpoints.add(a.endpoint);
  }
  let inflight = 0;
  for (const t of activeTasks) {
    if (t.accountId === accountId && t.id !== excludeTaskId) inflight += 1;
  }
  return endpoints.size + inflight;
}

export function findDuplicateSessionConflict(
  accountId: string,
  sessionName: string,
  managed: readonly ManagedSessionRecord[],
  activeTasks: readonly ProvisionTaskSummary[],
  excludeTaskId?: string,
): string | null {
  const live = managed.find((m) => m.accountId === accountId && m.name === sessionName && !isPendingManagedSentinel(m));
  if (live) {
    return `当前账号已存在同名活跃会话 ${sessionName}（${live.endpoint}），请改用 reuseSession 复用或更换会话名`;
  }
  const inflight = activeTasks.find(
    (t) => t.accountId === accountId && t.sessionName === sessionName && t.id !== excludeTaskId,
  );
  if (inflight) {
    return `当前账号已有同名会话 ${sessionName} 正在开卡中，请勿重复提交`;
  }
  return null;
}

export interface PreAllocAccountCheck {
  ok: boolean;
  status: number;
  error?: string;
  switchable: boolean;
}

export function evaluateAccountPreAlloc(opts: {
  accountId: string;
  usage: AccountUsageSnapshot | null;
  effectiveMinBalanceCu: number;
  estimatedCu?: number;
  activeSessionsCount: number;
  maxConcurrentSessions: number;
  cooldownActive: boolean;
}): PreAllocAccountCheck {
  if (!opts.usage || opts.usage.accountId !== opts.accountId || opts.usage.balanceCu === null ||
      !Number.isFinite(opts.usage.balanceCu) || opts.usage.balanceCu < 0 || opts.usage.stale !== false) {
    return { ok: false, status: 400, error: '当前账号 CU 余额未知或已过期，已拦截开卡（请先刷新额度后再试）', switchable: true };
  }
  if (!coversAllocation(opts.usage.balanceCu, opts.effectiveMinBalanceCu, opts.estimatedCu)) {
    return { ok: false, status: 400, error: `当前账号余额（${opts.usage.balanceCu.toFixed(1)} CU）不足或触及保底下限（${opts.effectiveMinBalanceCu} CU），已拦截开卡`, switchable: true };
  }
  if (opts.activeSessionsCount >= opts.maxConcurrentSessions) {
    return { ok: false, status: 409, error: `已达最大并发会话上限（${opts.maxConcurrentSessions}），请先停卡或调整「计费守卫策略」中的上限`, switchable: true };
  }
  if (opts.cooldownActive) {
    return { ok: false, status: 409, error: '当前账号正处于 412/503 冷却期，已跳过自动开卡', switchable: true };
  }
  return { ok: true, status: 200, switchable: false };
}

export function buildRoutingInputForAccounts(opts: {
  tier?: GpuTier;
  savedAccountIds: readonly string[];
  getAccountUsage?: (accountId: string) => AccountUsageSnapshot | null;
  getRemoteAssignments?: (accountId: string) => RemoteAssignment[];
  managed: readonly ManagedSessionRecord[];
  activeTasks: readonly ProvisionTaskSummary[];
  excludeTaskId?: string;
  cooldowns?: AccountCooldownTracker;
  minBalanceCu: number;
  estimatedCu?: number;
  maxConcurrentPerAccount: number;
  preferredAccountId?: string;
  excludeAccountIds?: readonly string[];
  stickyPreferred?: boolean;
}): AccountRoutingInput {
  return {
    accounts: opts.savedAccountIds.map((id) => {
      const snap = opts.getAccountUsage?.(id) ?? null;
      const cooldown = opts.cooldowns?.getCooldown(id, undefined, opts.tier);
      return {
        id,
        balanceCu: snap ? snap.balanceCu : null,
        usageStale: !snap || snap.accountId !== id || snap.stale,
        activeSessions: countAccountActiveSessions(
          id,
          opts.managed,
          opts.getRemoteAssignments?.(id) ?? [],
          opts.activeTasks,
          opts.excludeTaskId,
        ),
        cooldownUntilMs: cooldown?.untilMs,
        authInvalid: cooldown?.kind === 'auth_invalid',
      };
    }),
    minBalanceCu: opts.minBalanceCu,
    estimatedCu: opts.estimatedCu,
    maxConcurrentPerAccount: opts.maxConcurrentPerAccount,
    preferredAccountId: opts.preferredAccountId,
    excludeAccountIds: opts.excludeAccountIds,
    stickyPreferred: opts.stickyPreferred,
  };
}

export function formatActiveTunnelBlockMessage(tunnels: readonly PortForwardInfo[]): string {
  return `当前存在 ${tunnels.length} 条活跃端口转发隧道，已拦截自动切号以避免中断连接`;
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('操作已取消'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('操作已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export type ProvisionRouteSelector = (opts: {
  tier: GpuTier;
  minBalanceCu: number;
  estimatedCu?: number;
  preferredAccountId?: string;
  excludeAccountIds?: readonly string[];
  stickyPreferred?: boolean;
}) => AccountRoutingResult;
