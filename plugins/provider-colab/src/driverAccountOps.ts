import type { ComputeOverview, ComputeSession, GpuTier, PortForwardInfo } from '@nova/plugin-sdk';
import type { AccountRoutingResult } from './accountRouter.js';
import type { KeyringSlotStatus, SavedAccountMeta } from './accountStore.js';
import type { AutoSelectAccountOptions, AutoSelectAccountResult, SelectBestAccountForTierOptions } from './driverPool.js';
import type { SwitchImpactPreview } from './driverTypes.js';
import type { ColabDefaults } from './ledger.js';
import type { EnvironmentReport } from './wslHost.js';

export function assertActiveCliAccount(
  activeId: string | null,
  savedAccounts: readonly SavedAccountMeta[],
  sessionAccountId?: string,
): string {
  if (!activeId) throw new Error('当前未激活 Google 账号，请先在「云端算力 → 账号与额度」登录或激活账号');
  if (sessionAccountId && sessionAccountId !== activeId) {
    const owner = savedAccounts.find((a) => a.id === sessionAccountId);
    throw new Error(`该会话属于账号 ${owner ? owner.email : sessionAccountId}，请先切换为活跃账号后再执行此操作`);
  }
  return sessionAccountId || activeId;
}

export function buildSwitchImpactPreview(
  targetId: string,
  savedAccounts: readonly SavedAccountMeta[],
  activeAccountId: string | null,
  sessions: readonly ComputeSession[],
  tunnels: PortForwardInfo[],
): SwitchImpactPreview {
  const target = savedAccounts.find((a) => a.id === targetId || a.email === targetId);
  if (!target) throw new Error(`找不到账号：${targetId}`);
  return {
    targetAccount: target,
    closingTunnels: tunnels,
    runningOnOutgoing: sessions.filter((s) => s.accountId === activeAccountId),
  };
}

export async function buildFreshComputeOverview(deps: {
  providerId: string;
  forceRefresh: boolean;
  getEnvironment: (force: boolean) => Promise<EnvironmentReport>;
  getSlotStatus: (force: boolean) => Promise<KeyringSlotStatus>;
  listTunnels: () => PortForwardInfo[];
  refreshUsage: () => Promise<{ accounts: ComputeOverview['accounts']; sessions: ComputeOverview['sessions']; sessionsFresh?: boolean }>;
  buildUsageSnapshot: () => { accounts: ComputeOverview['accounts']; sessions: ComputeOverview['sessions'] };
}): Promise<ComputeOverview> {
  const env = await deps.getEnvironment(deps.forceRefresh);
  if (!env.wslOk || !env.cliOk) {
    return {
      providerId: deps.providerId,
      connected: false,
      canMutate: false,
      accounts: [],
      sessions: [],
      forwards: deps.listTunnels(),
      error: {
        code: !env.wslOk ? 'wsl_unavailable' : 'cli_not_installed',
        message: !env.wslOk ? env.shellToolsDetail : 'WSL 中尚未安装 google-colab-cli（>= 0.8.1），请在算力中心一键安装',
      },
    };
  }
  const slot = await deps.getSlotStatus(deps.forceRefresh);
  if (!slot.ok || !slot.keyringAvailable) {
    return {
      providerId: deps.providerId,
      connected: false,
      canMutate: false,
      accounts: [],
      sessions: [],
      forwards: deps.listTunnels(),
      error: {
        code: !slot.keyringAvailable ? 'keyring_unavailable' : 'helper_error',
        message: slot.error || 'WSL 系统密钥环不可用或账号助手异常',
      },
    };
  }
  const usage = deps.forceRefresh ? await deps.refreshUsage() : { ...deps.buildUsageSnapshot(), sessionsFresh: false };
  const { accounts, sessions, sessionsFresh } = usage;
  const activeAcc = accounts.find((a) => a.active);
  const knownBalances = accounts.map((a) => a.balanceCu).filter((v): v is number => typeof v === 'number');
  const knownRates = accounts.map((a) => a.burnRateCuPerHour).filter((v): v is number => typeof v === 'number');
  return {
    providerId: deps.providerId,
    connected: true,
    canMutate: Boolean(activeAcc),
    sessionsFresh: sessionsFresh === true,
    activeAccountId: activeAcc?.id,
    activeAccountEmail: activeAcc?.email,
    accounts,
    sessions,
    forwards: deps.listTunnels(),
    totalBalanceCu: knownBalances.length > 0 ? Math.round(knownBalances.reduce((a, b) => a + b, 0) * 10) / 10 : null,
    totalBurnRateCuPerHour: knownRates.length > 0 ? Math.round(knownRates.reduce((a, b) => a + b, 0) * 100) / 100 : null,
  };
}

export async function runAutoSelectAccount(deps: {
  savedAccounts: SavedAccountMeta[];
  getActiveAccountId: () => string | null;
  getSlotStatus: (force: boolean) => Promise<KeyringSlotStatus>;
  getDefaults: () => ColabDefaults;
  listTunnels: () => PortForwardInfo[];
  selectBestAccountForTier: (tier: GpuTier, opts?: SelectBestAccountForTierOptions) => AccountRoutingResult;
  switchAccount: (targetId: string) => Promise<SavedAccountMeta>;
  opts?: AutoSelectAccountOptions;
}): Promise<AutoSelectAccountResult> {
  if (deps.savedAccounts.length === 0) {
    return {
      ok: false,
      status: 400,
      accountId: null,
      switched: false,
      reason: '未配置任何可用 Google 账号',
      error: '未配置任何可用 Google 账号',
    };
  }
  if (!deps.getActiveAccountId()) {
    const slot = await deps.getSlotStatus(false).catch(() => null);
    if (slot && (!slot.ok || !slot.keyringAvailable)) {
      const msg = slot.error || 'WSL 系统密钥环不可用';
      return { ok: false, status: 400, accountId: null, switched: false, reason: msg, error: msg };
    }
    if (slot?.unadoptedEmail) {
      const msg = `检测到未认领的 CLI 账号（${slot.unadoptedEmail}），请先认领或清理后再自动切号`;
      return { ok: false, status: 400, accountId: null, switched: false, reason: msg, error: msg };
    }
  }
  const defaults = deps.getDefaults();
  const currentId = deps.getActiveAccountId();
  const routed = deps.selectBestAccountForTier(deps.opts?.tier ?? defaults.accelerator, {
    minBalanceCu: deps.opts?.minBalanceCu,
    preferredAccountId: deps.opts?.preferredAccountId ?? currentId ?? undefined,
    stickyPreferred: deps.opts?.stickyPreferred ?? false,
  });
  if (!routed.accountId) {
    return {
      ok: false,
      status: 200,
      accountId: null,
      switched: false,
      reason: routed.reason,
      dryRun: Boolean(deps.opts?.dryRun),
      rejected: routed.rejected,
    };
  }
  const targetMeta = deps.savedAccounts.find((a) => a.id === routed.accountId);
  const needsSwitch = routed.accountId !== currentId;
  const activeTunnels = deps.listTunnels();
  if (deps.opts?.dryRun) {
    return {
      ok: true,
      status: 200,
      accountId: routed.accountId,
      switched: false,
      reason: routed.reason,
      activeAccountEmail: targetMeta?.email ?? null,
      conflictTunnels: needsSwitch ? activeTunnels.length : 0,
      dryRun: true,
      rejected: routed.rejected,
    };
  }
  if (needsSwitch) {
    if (activeTunnels.length > 0 && deps.opts?.allowCloseTunnels !== true) {
      const reason = '当前存在活跃端口转发隧道，自动切号已拦截以避免中断连接';
      return {
        ok: false,
        status: 409,
        accountId: routed.accountId,
        switched: false,
        conflictTunnels: activeTunnels.length,
        reason,
        error: reason,
        rejected: routed.rejected,
      };
    }
    const switched = await deps.switchAccount(routed.accountId);
    return {
      ok: true,
      status: 200,
      accountId: switched.id,
      switched: true,
      reason: routed.reason,
      activeAccountEmail: switched.email,
      dryRun: false,
      rejected: routed.rejected,
    };
  }
  return {
    ok: true,
    status: 200,
    accountId: routed.accountId,
    switched: false,
    reason: routed.reason,
    activeAccountEmail: targetMeta?.email ?? null,
    dryRun: false,
    rejected: routed.rejected,
  };
}
