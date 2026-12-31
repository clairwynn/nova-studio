import type { ComputeOverview, GpuTier } from '@stelaxis/plugin-sdk';
import { accountState, poolState, type BalanceState } from './balances.js';
import {
  getTierRecommendedMinBalanceCu,
  selectBestAccount,
  type AccountCooldownTracker,
  type AccountRoutingRejection,
  type AccountRoutingResult,
} from './accountRouter.js';
import type { KeyringSlotStatus, SavedAccountMeta } from './accountStore.js';
import { hardwareRateKey, type ColabDefaults, type ManagedSessionRecord } from './ledger.js';
import { countAccountActiveSessions, type ProvisionTaskSummary } from './provisionerGuards.js';
import type { AccountUsageSnapshot, RemoteAssignment } from './usageTracker.js';
import type { EnvironmentReport, PatchState } from './wslHost.js';
import type { ProxyMode } from './wslProxyBridge.js';

export interface PoolSummary {
  ready: boolean;
  totalBalanceCu: number | null;
  balanceState: BalanceState;
  balanceUpdatedAt: number | null;
  burnRatePerHour: number | null;
  activeSessionsCount: number;
  proxyMode: ProxyMode;
  activeAccountEmail: string | null;
  activeAccountId: string | null;
  activeAccountBalanceCu: number | null;
  accountsCount: number;
  activeTunnelsCount: number;
  patchState?: PatchState;
  issueSummary: string | null;
}

export interface SelectBestAccountForTierOptions {
  minBalanceCu?: number;
  estimatedCu?: number;
  preferredAccountId?: string;
  excludeAccountIds?: readonly string[];
  stickyPreferred?: boolean;
  nowMs?: number;
}

export interface AutoSelectAccountOptions {
  tier?: GpuTier;
  minBalanceCu?: number;
  preferredAccountId?: string;
  stickyPreferred?: boolean;
  dryRun?: boolean;
  allowCloseTunnels?: boolean;
}

export interface AutoSelectAccountResult {
  ok: boolean;
  status: number;
  accountId: string | null;
  switched: boolean;
  reason: string;
  error?: string;
  activeAccountEmail?: string | null;
  conflictTunnels?: number;
  dryRun?: boolean;
  rejected?: AccountRoutingRejection[];
}

export function resolveTierMinBalanceCu(
  tier: GpuTier,
  explicitMinBalanceCu: number | undefined,
  defaultMinBalanceCu: number | null,
  getMeasuredRate: (key: string) => number | null,
): number {
  if (typeof explicitMinBalanceCu === 'number' && Number.isFinite(explicitMinBalanceCu)) {
    return Math.max(0, explicitMinBalanceCu);
  }
  if (typeof defaultMinBalanceCu === 'number' && Number.isFinite(defaultMinBalanceCu)) {
    return Math.max(0, defaultMinBalanceCu);
  }
  return getTierRecommendedMinBalanceCu(tier, getMeasuredRate(hardwareRateKey(tier, false)));
}

export function selectAccountForTierFromPool(opts: {
  tier: GpuTier;
  savedAccounts: readonly SavedAccountMeta[];
  activeAccountId: string | null;
  defaults: ColabDefaults;
  managed: readonly ManagedSessionRecord[];
  activeTasks: readonly ProvisionTaskSummary[];
  cooldowns: AccountCooldownTracker;
  getAccountUsage: (accountId: string) => AccountUsageSnapshot | null;
  getRemoteAssignments: (accountId: string) => RemoteAssignment[];
  getMeasuredRate: (key: string) => number | null;
  options?: SelectBestAccountForTierOptions;
}): AccountRoutingResult {
  const nowMs = opts.options?.nowMs ?? Date.now();
  const minBalanceCu = resolveTierMinBalanceCu(
    opts.tier,
    opts.options?.minBalanceCu,
    opts.defaults.minBalanceCu,
    opts.getMeasuredRate,
  );
  return selectBestAccount({
    accounts: opts.savedAccounts.map((acc) => {
      const snap = opts.getAccountUsage(acc.id);
      return {
        id: acc.id,
        balanceCu: snap ? snap.balanceCu : null,
        usageStale: !snap || snap.accountId !== acc.id || snap.stale,
        activeSessions: countAccountActiveSessions(
          acc.id,
          opts.managed,
          opts.getRemoteAssignments(acc.id),
          opts.activeTasks,
        ),
        cooldownUntilMs: opts.cooldowns.getCooldownUntilMs(acc.id, nowMs, opts.tier),
        authInvalid: opts.cooldowns.getCooldown(acc.id, nowMs)?.kind === 'auth_invalid',
      };
    }),
    minBalanceCu,
    estimatedCu: opts.options?.estimatedCu,
    maxConcurrentPerAccount: opts.defaults.maxConcurrentSessions,
    preferredAccountId: opts.options?.preferredAccountId ?? opts.activeAccountId ?? undefined,
    excludeAccountIds: opts.options?.excludeAccountIds,
    stickyPreferred: opts.options?.stickyPreferred,
    nowMs,
  });
}

export function buildPoolSummary(opts: {
  env: EnvironmentReport;
  overview: ComputeOverview;
  slotStatus: KeyringSlotStatus | null;
}): PoolSummary {
  const { env, overview, slotStatus } = opts;
  const activeAcc = overview.accounts.find((a) => a.active);
  const activeAccountId = overview.activeAccountId ?? activeAcc?.id ?? null;
  const activeAccountEmail = overview.activeAccountEmail ?? activeAcc?.email ?? null;
  const patchState: PatchState = env.patchState ?? (env.patchOk ? 'active' : 'degraded');
  const patchAcceptable = Boolean(env.patchOk || patchState === 'legacy_active') && !env.patchDependencyMismatch;
  const ready = Boolean(env.wslOk && env.shellToolsOk && env.cliOk && patchAcceptable && activeAccountId);

  let issueSummary: string | null = null;
  if (!env.wslOk) {
    issueSummary = env.shellToolsDetail || 'WSL2 发行版不可用';
  } else if (!env.shellToolsOk) {
    issueSummary = env.shellToolsDetail;
  } else if (!env.cliOk) {
    issueSummary = env.cliVersion
      ? `google-colab-cli 版本过低（${env.cliVersion}）`
      : env.cliPath
        ? '已检测到 google-colab-cli，但无法解析版本'
        : '尚未安装 google-colab-cli';
  } else if (!patchAcceptable) {
    issueSummary = env.patchSummary || 'CLI 补丁或依赖处于降级状态';
  } else if (!env.networkOk) {
    issueSummary = env.networkDetail;
  } else if (slotStatus && (!slotStatus.ok || !slotStatus.keyringAvailable)) {
    issueSummary = slotStatus.error || 'WSL 系统密钥环不可用';
  } else if (!activeAccountId) {
    issueSummary = slotStatus?.unadoptedEmail
      ? `检测到未认领的 CLI 账号（${slotStatus.unadoptedEmail}）`
      : '尚未登录 Google 账号';
  } else if (patchState === 'legacy_active') {
    issueSummary = env.patchSummary || '旧版补丁生效中，可执行迁移更新';
  }

  const balanceState = poolState(overview.accounts);
  const updated = overview.accounts.map((a) => a.usageUpdatedAt).filter((v): v is number => typeof v === 'number');
  return {
    ready,
    balanceState,
    balanceUpdatedAt: updated.length ? Math.min(...updated) : null,
    totalBalanceCu: balanceState === 'known' ? overview.totalBalanceCu ?? null : null,
    burnRatePerHour: overview.totalBurnRateCuPerHour ?? null,
    activeSessionsCount: overview.sessions.length,
    proxyMode: env.proxyMode,
    activeAccountEmail,
    activeAccountId,
    activeAccountBalanceCu: activeAcc && accountState(activeAcc) === 'known' ? activeAcc.balanceCu ?? null : null,
    accountsCount: overview.accounts.length,
    activeTunnelsCount: overview.forwards.length,
    patchState,
    issueSummary,
  };
}

export function formatHealthChecks(
  env: EnvironmentReport,
  slot: KeyringSlotStatus | null,
): { ok: boolean; checks: { id: string; label: string; ok: boolean; detail: string }[] } {
  const verNote = env.patchVersions?.cli || env.patchVersions?.kernel
    ? `（CLI ${env.patchVersions?.cli ?? '未知'} / kernel-client ${env.patchVersions?.kernel ?? '缺失'}${env.patchVersions?.requiredKernel ? `，要求 ${env.patchVersions.requiredKernel}` : ''}）`
    : '';
  const stateTag = env.patchState === 'legacy_active' ? '[旧补丁] ' : env.patchState === 'degraded' || env.patchDependencyMismatch ? '[降级] ' : '';
  const checks = [
    {
      id: 'wsl',
      label: `WSL2 (${env.wslDistro})`,
      ok: env.wslOk,
      detail: env.wslOk ? `可用发行版：${env.distros.join(', ')}` : env.shellToolsDetail,
    },
    { id: 'tools', label: 'SSH / Bash 基础工具', ok: env.shellToolsOk, detail: env.shellToolsDetail },
    { id: 'network', label: 'Google 网络与代理桥接', ok: env.networkOk, detail: env.networkDetail },
    {
      id: 'cli',
      label: 'google-colab-cli (>= 0.8.1)',
      ok: env.cliOk,
      detail: env.cliOk
        ? `${env.cliVersion} (${env.cliPath})`
        : env.cliVersion
          ? `版本过低：${env.cliVersion}`
          : env.cliPath
            ? `已安装（${env.cliPath}），无法解析版本号`
            : '未安装，可在云端算力页一键安装',
    },
    { id: 'patch', label: 'WSL 3 项热修复补丁', ok: env.patchOk && !env.patchDependencyMismatch, detail: `${stateTag}${env.patchSummary}${verNote}` },
    {
      id: 'auth',
      label: 'Google 账号与 Keyring',
      ok: Boolean(slot?.ok && slot.activeAccountId),
      detail: slot?.activeAccountId
        ? `已登录（${slot.slotEmail || slot.activeAccountId}）`
        : slot?.unadoptedEmail
          ? `检测到未认领的 CLI 账号（${slot.unadoptedEmail}），可一键认领`
          : slot?.error || '尚未登录 Google 账号',
    },
  ];
  return { ok: checks.every((c) => c.ok), checks };
}
