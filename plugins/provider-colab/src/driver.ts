import { notifyProvisionObserver } from './provisionObserver.js';
import { switchVerified, switchFailure, type AutomaticSwitch } from './verifiedSwitch.js';
import {
  computeSessionKey, type ComputeConfirmedRelease, type ComputeOverview, type ComputeSession, type ExecOptions,
  type ExecResult, type GpuTier, type InteractiveAuthHooks, type MountStorageRequest, type MountStorageResult,
  type PortForwardInfo, type ProvisionEvent, type TransferOptions,
} from '@stelaxis/plugin-sdk';
import type { AccountCooldownTracker, AccountCooldownEntry, AccountRoutingResult } from './accountRouter.js';
import { AccountStore, type KeyringSlotStatus, type PendingOAuthState, type SavedAccountMeta } from './accountStore.js';
import { ColabCostGuard } from './costGuard.js';
import type { DeadlineClaim } from './sessionOwnership.js';
import { assertActiveCliAccount, buildSwitchImpactPreview, runAutoSelectAccount } from './driverAccountOps.js';
import { CliInstallController, type CliInstallState } from './driverCliInstall.js';
import {
  buildPoolSummary, selectAccountForTierFromPool,
  type AutoSelectAccountOptions, type AutoSelectAccountResult, type PoolSummary, type SelectBestAccountForTierOptions,
} from './driverPool.js';
import {
  runDownloadAndExtractDir, runDownloadFile, runMountStorage, runPackAndUploadDir, runUploadFile, type DriverTransferDeps,
} from './driverTransfer.js';
import type { ColabDriver, SwitchImpactPreview, WslColabDriverOpts } from './driverTypes.js';
import { ColabExecRunner } from './execRunner.js';
import { ColabLedgerStore, type ColabDefaults, type PendingAllocationRecord, type StoppedSessionRecord } from './ledger.js';
import type { PendingResolution } from './pendingResolution.js';
import { reconcilePendingFromLiveSessions } from './pendingLiveReconcile.js';
import { ColabProvisioner, type ColabAcquireRequest, type PendingReconcileReport } from './provisioner.js';
import { ColabTunnelManager } from './tunnelManager.js';
import { UsageTracker } from './usageTracker.js';
import { WslHostKeepalive, type CliInstallMethod, type EnvironmentReport } from './wslHost.js';
import { createDriverCooldowns, DriverOverview, knownEmptyOverview } from './driverOverview.js';
import { DriverEnvironment } from './driverEnvironment.js';
import { WslProxyBridge } from './wslProxyBridge.js';
export type { CliInstallState } from './driverCliInstall.js';
export type { AutoSelectAccountOptions, AutoSelectAccountResult, PoolSummary, SelectBestAccountForTierOptions } from './driverPool.js';
export type { ColabDriver, SwitchImpactPreview, WslColabDriverOpts } from './driverTypes.js';
const SLOT_STATUS_CACHE_MS = 15_000;
export class WslColabDriver implements ColabDriver {
  private readonly keepalive = new WslHostKeepalive();
  private readonly proxyBridge: WslProxyBridge;
  private readonly cooldowns: AccountCooldownTracker;
  private readonly accounts: AccountStore;
  private readonly ledger: ColabLedgerStore;
  private readonly execRunner: ColabExecRunner;
  private readonly tunnels: ColabTunnelManager;
  private readonly usage: UsageTracker;
  private readonly costGuard: ColabCostGuard;
  private readonly provisioner: ColabProvisioner;
  private readonly cliInstall: CliInstallController;
  private readonly environment: DriverEnvironment;
  private readonly overview: DriverOverview;
  private lastSlotStatus: { ts: number; data: KeyringSlotStatus } | null = null;
  constructor(private readonly opts: WslColabDriverOpts) {
    this.proxyBridge = new WslProxyBridge({
      onStateChanged: () => { this.environment.clear(); this.overview.clear(); this.opts.onChanged(); },
    });
    this.environment = new DriverEnvironment(opts, this.proxyBridge);
    const getEffectiveProxyUrl = (): string => this.proxyBridge.getCachedEffectiveProxyUrl(opts.getProxyUrl?.());
    const baseCfg = {
      pluginRootDir: opts.pluginRootDir, getDistro: opts.getDistro, getColabPath: opts.getColabPath,
      getPythonPath: opts.getPythonPath, getProxyUrl: getEffectiveProxyUrl,
    };
    this.accounts = new AccountStore({
      ...baseCfg, dataDir: opts.dataDir, keepalive: this.keepalive,
      onOAuthChanged: () => { this.lastSlotStatus = null; this.overview.clear(); this.opts.onChanged(); },
    });
    this.ledger = new ColabLedgerStore(opts.dataDir);
    this.cooldowns = createDriverCooldowns(this.ledger);
    this.execRunner = new ColabExecRunner({ ...baseCfg, keepalive: this.keepalive, accounts: this.accounts });
    this.tunnels = new ColabTunnelManager({
      ...baseCfg, slotLock: this.accounts.slotLock, keepalive: this.keepalive,
      onChange: () => { this.overview.clear(); this.opts.onChanged(); },
    });
    this.usage = new UsageTracker(this.accounts, this.ledger, opts.providerId, async () => {
      reconcilePendingFromLiveSessions(this.ledger, this.usage.buildAccountsAndSessions().sessions);
      this.overview.clear();
      await this.costGuard.runGuardRound(); this.overview.clear(); this.opts.onChanged();
    });
    this.costGuard = new ColabCostGuard({
      ...baseCfg, providerId: opts.providerId, accounts: this.accounts, ledger: this.ledger, execRunner: this.execRunner,
      getAccountUsage: (id) => this.usage.getAccountUsage(id), onNotify: opts.onNotify,
      closeTunnelsForSession: (name, owner) => this.tunnels.closeForSession(name, owner), onEndpointStopped: (accId, ep) => this.usage.removeEndpoint(accId, ep), getSessionReleaseHold: opts.getSessionReleaseHold, getSessionLockOwner: opts.getSessionLockOwner,
    });
    this.provisioner = new ColabProvisioner({
      ...baseCfg, providerId: opts.providerId, keepalive: this.keepalive, accounts: this.accounts,
      ledger: this.ledger, execRunner: this.execRunner, onStopSession: (t, hardware) => this.costGuard.stopFreshAllocation(t, hardware),
      onChange: () => { this.overview.clear(); this.opts.onChanged(); },
      getAccountUsage: (id) => this.usage.getAccountUsage(id),
      refreshUsage: async () => { await this.usage.refreshAll(); },
      getRemoteAssignments: (id) => this.usage.getAssignments(id),
      isSessionHeld: s => Boolean(opts.getSessionReleaseHold?.(s) || opts.getSessionLockOwner?.(computeSessionKey(s))),
      listActiveTunnels: () => this.tunnels.list(), cooldowns: this.cooldowns,
      selectBestAccount: (o) => this.selectBestAccountForTier(o.tier, o),
      switchAccount: (targetId) => this.switchAccount(targetId, {}),
    });
    this.cliInstall = new CliInstallController({
      pluginRootDir: opts.pluginRootDir, getDistro: opts.getDistro, getProxyUrl: opts.getProxyUrl,
      proxyBridge: this.proxyBridge, onChanged: opts.onChanged,
      onFinished: async (installed) => {
        this.environment.clear(); this.lastSlotStatus = null; this.accounts.stopHelper();
        if (installed) await this.environment.reapplyPatches('apply').catch(() => {});
        else await this.getEnvironment(true).catch(() => {});
        this.opts.onChanged();
      },
    });
    this.overview = new DriverOverview({
      providerId: opts.providerId, getEnvironment: (force) => this.getEnvironment(force),
      getSlotStatus: (force) => this.getSlotStatus(force), listTunnels: () => this.tunnels.list(),
      refreshUsage: () => this.usage.refreshAll(true), buildUsageSnapshot: () => this.usage.buildAccountsAndSessions(),
    }, this.cooldowns);
    this.usage.start();
    if (this.listPendingAllocations().length) void this.reconcilePendingAllocations().catch(() => {});
  }
  private transferDeps(): DriverTransferDeps {
    return {
      pluginRootDir: this.opts.pluginRootDir, getDistro: this.opts.getDistro, getColabPath: this.opts.getColabPath,
      getPythonPath: this.opts.getPythonPath,
      getEffectiveProxyUrl: () => this.proxyBridge.getCachedEffectiveProxyUrl(this.opts.getProxyUrl?.()),
      keepalive: this.keepalive, accounts: this.accounts, ledger: this.ledger, execRunner: this.execRunner,
      onChanged: this.opts.onChanged, execSession: (s, script, o) => this.exec(s, script, o, 'bash'),
    };
  }
  private assertActive(sessionAccountId?: string): string {
    return assertActiveCliAccount(this.accounts.getActiveAccountId(), this.accounts.listSaved(), sessionAccountId);
  }
  async dispose(): Promise<void> {
    this.usage.dispose(); this.cliInstall.dispose(); await this.tunnels.closeAll();
    this.accounts.dispose(); this.proxyBridge.stop(); this.keepalive.stop();
  }
  onSettingsChanged(): void {
    this.environment.clear(); this.overview.clear(); this.lastSlotStatus = null;
    this.proxyBridge.stop(); this.accounts.stopHelper(); this.opts.onChanged();
    void this.getEnvironment(true).then(() => this.usage.refreshAll()).catch(() => {}).finally(() => this.opts.onChanged());
  }
  getEnvironment(force = false): Promise<EnvironmentReport> { return this.environment.get(force); }
  reapplyPatches(action?: 'apply' | 'rollback') { return this.environment.reapplyPatches(action); }
  getCliInstallState(): CliInstallState { return this.cliInstall.getState(); }
  startCliInstall(method: CliInstallMethod): Promise<CliInstallState> { return this.cliInstall.start(method); }
  cancelCliInstall(): void { this.cliInstall.cancel(); }
  async getSlotStatus(force = false): Promise<KeyringSlotStatus> {
    if (!force && this.lastSlotStatus && Date.now() - this.lastSlotStatus.ts < SLOT_STATUS_CACHE_MS) return this.lastSlotStatus.data;
    const st = await this.accounts.syncSlotStatus();
    this.lastSlotStatus = { ts: Date.now(), data: st }; return st;
  }
  getCachedSlotStatus(): KeyringSlotStatus | null { return this.lastSlotStatus?.data ?? null; }
  getPendingOAuth(): PendingOAuthState | null { return this.accounts.getPendingOAuth(); }
  async adoptCliAccount(): Promise<SavedAccountMeta> {
    await this.getEnvironment(false).catch(() => {});
    const acc = await this.accounts.adoptCliAccount();
    this.cooldowns.clearCooldown(acc.id); this.lastSlotStatus = null; this.overview.clear();
    await this.usage.refreshAll().catch(() => {}); this.opts.onChanged(); return acc;
  }
  async clearLegacyToken(): Promise<void> {
    await this.accounts.clearLegacyToken(); this.lastSlotStatus = null; this.overview.clear(); this.opts.onChanged();
  }
  renameAccount(id: string, alias: string | null): void {
    this.accounts.renameAccount(id, alias); this.overview.clear(); this.opts.onChanged();
  }
  async startOAuthLogin(opts?: { forceReplaceUnadopted?: boolean; expectedAccountId?: string }): Promise<PendingOAuthState> {
    const env = await this.getEnvironment(false);
    if (!env.networkOk) throw new Error(env.networkDetail || '云端服务不可达');
    const st = await this.accounts.startOAuthLogin(() => this.tunnels.closeAll(), opts);
    this.lastSlotStatus = null; this.opts.onChanged(); return st;
  }
  async submitOAuthCode(code: string): Promise<SavedAccountMeta> {
    const acc = await this.accounts.submitOAuthCode(code);
    this.cooldowns.clearCooldown(acc.id); this.lastSlotStatus = null; this.overview.clear();
    await this.usage.refreshAll().catch(() => {}); this.opts.onChanged(); return acc;
  }
  async cancelOAuthLogin(): Promise<void> {
    await this.accounts.cancelOAuthLogin(); this.lastSlotStatus = null; this.opts.onChanged();
  }
  previewSwitchImpact(targetId: string): SwitchImpactPreview {
    return buildSwitchImpactPreview(targetId, this.accounts.listSaved(), this.accounts.getActiveAccountId(),
      this.usage.buildAccountsAndSessions().sessions, this.tunnels.list());
  }
  async switchAccount(targetId: string, automatic?: AutomaticSwitch): Promise<SavedAccountMeta> {
    return switchVerified({
      driver: this, accounts: this.accounts, tunnels: this.tunnels, usage: this.usage, opts: this.opts,
      invalidate: () => { this.lastSlotStatus = null; this.overview.clear(); },
    }, targetId, automatic);
  }
  async removeAccount(targetId: string): Promise<void> {
    const live = await this.usage.refreshAll(true);
    if (!live.sessionsFresh || (this.listPendingAllocations().some((rec) => rec.accountId === targetId) || this.listActiveProvisions().some((task) => task.accountId === targetId))) {
      throw new Error('无法确认账号没有远端会话或待核对申请，暂不能移除');
    }
    const hasLive = live.sessions.some((s) => s.accountId === targetId) || this.ledger.listManaged().some((m) => m.accountId === targetId);
    await this.accounts.removeAccount(targetId, hasLive);
    this.usage.purgeAccount(targetId); this.cooldowns.clearCooldown(targetId);
    this.lastSlotStatus = null; this.overview.clear(); this.opts.onChanged();
  }
  getKnownEmptySessionsOverview() { return knownEmptyOverview(this.opts.providerId, this.accounts, this.ledger, this.provisioner, this.tunnels); }
  getOverview(fresh = false): Promise<ComputeOverview> { return this.overview.get(fresh); }
  async getPoolSummary(fresh = false): Promise<PoolSummary> {
    const overview = await this.getOverview(fresh);
    const env = await this.getEnvironment(false);
    return buildPoolSummary({ env, overview, slotStatus: env.cliOk ? this.getCachedSlotStatus() : null });
  }
  selectBestAccountForTier(tier: GpuTier, opts?: SelectBestAccountForTierOptions): AccountRoutingResult {
    return selectAccountForTierFromPool({
      tier, savedAccounts: this.accounts.listSaved(), activeAccountId: this.accounts.getActiveAccountId(),
      defaults: this.ledger.getDefaults(), managed: this.ledger.listManaged(), activeTasks: this.provisioner.listActiveTasks(),
      cooldowns: this.cooldowns, getAccountUsage: (id) => this.usage.getAccountUsage(id),
      getRemoteAssignments: (id) => this.usage.getAssignments(id),
      getMeasuredRate: (k) => this.ledger.getMeasuredRate(k), options: opts,
    });
  }
  async autoSelectAccount(opts?: AutoSelectAccountOptions): Promise<AutoSelectAccountResult> {
    const before = opts?.dryRun ? undefined : await this.getOverview(true);
    if (before && !before.sessionsFresh) {
      return { status: 409, ok: false, reason: '无法核实当前云端会话', accountId: null, switched: false };
    }
    return runAutoSelectAccount({
      savedAccounts: this.accounts.listSaved(), getActiveAccountId: () => this.accounts.getActiveAccountId(),
      getSlotStatus: (f) => this.getSlotStatus(f), getDefaults: () => this.ledger.getDefaults(),
      listTunnels: () => this.tunnels.list(),
      selectBestAccountForTier: (tier, o) => this.selectBestAccountForTier(tier, o),
      switchAccount: (id) => this.switchAccount(id, { before, allowCloseTunnels: opts?.allowCloseTunnels }), opts,
    }).catch(switchFailure);
  }
  getActiveCooldowns(): Record<string, AccountCooldownEntry> { return this.cooldowns.listActiveCooldowns(); }
  validateStartRequest(req: ColabAcquireRequest) { return this.provisioner.validateStartPreconditions(req); }
  acquire(req: ColabAcquireRequest, onEvent: (e: ProvisionEvent) => void, signal?: AbortSignal) { return this.provisioner.acquire(req, onEvent, signal); }
  listActiveProvisions() { return this.provisioner.listActiveTasks(); }
  listPendingAllocations(): PendingAllocationRecord[] { return this.provisioner.listPendingAllocations(); }
  async reconcilePendingAllocations(accountId?: string): Promise<PendingReconcileReport> {
    const report = await this.provisioner.reconcilePendingAllocations(accountId);
    if (report.items.some((item) => item.enrichedFromStateFile)) this.opts.onChanged();
    return report;
  }
  async resolvePendingAllocation(input: PendingResolution) {
    const result = await this.provisioner.resolvePendingAllocation(input);
    this.overview.clear();
    this.opts.onChanged();
    return result;
  }
  cancelProvision(taskId: string): boolean { return this.provisioner.cancelTask(taskId); }
  async completeStartup(session: ComputeSession, key: string) {
    this.assertActive(session.accountId);
    await this.costGuard.completeStartup(session, key);
    this.overview.clear(); notifyProvisionObserver(() => this.opts.onChanged());
  }
  async stopConfirmedSession(request: ComputeConfirmedRelease): Promise<void> {
    await this.costGuard.stopConfirmedSession(request);
    this.overview.clear();
    notifyProvisionObserver(() => this.opts.onChanged());
  }
  async stopSession(target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>, reason: 'user' | 'cli' | 'cost_guard' | 'automatic' = 'user'): Promise<void> {
    await this.costGuard.stopSession(target, reason); this.overview.clear();
    await this.usage.refreshAll().catch(() => {}); notifyProvisionObserver(() => this.opts.onChanged());
  }
  async extendSession(nameOrEp: string, accountId?: string, bySec?: number, mode: 'additive' | 'sliding' = 'additive', claim?: DeadlineClaim) {
    const rec = this.ledger.getManaged(nameOrEp, accountId); if (rec) this.assertActive(rec.accountId);
    const res = await this.costGuard.extendSession(nameOrEp, accountId, bySec, mode, claim);
    this.overview.clear(); this.opts.onChanged(); return res;
  }
  async setAutoStop(nameOrEp: string, accountId: string | undefined, inSec: number, claim?: DeadlineClaim) {
    const rec = this.ledger.getManaged(nameOrEp, accountId); if (rec) this.assertActive(rec.accountId);
    const res = await this.costGuard.setAutoStop(nameOrEp, accountId, inSec, claim);
    this.overview.clear(); this.opts.onChanged(); return res;
  }
  async cancelAutoStop(nameOrEp: string, accountId?: string) {
    const rec = this.ledger.getManaged(nameOrEp, accountId); if (rec) this.assertActive(rec.accountId);
    const res = await this.costGuard.cancelAutoStop(nameOrEp, accountId);
    this.overview.clear(); this.opts.onChanged(); return res;
  }
  openPortForward(session: ComputeSession, remotePort: number, localPort: number, healthPath?: string): Promise<PortForwardInfo> {
    return this.tunnels.open({ sessionName: session.name, accountId: this.assertActive(session.accountId), remotePort, localPort, healthPath });
  }
  closePortForward(localPort: number): Promise<void> { return this.tunnels.close(localPort); }
  exec(session: ComputeSession, script: string, opts?: ExecOptions, language: 'bash' | 'python' = 'bash'): Promise<ExecResult> {
    return this.execRunner.runDetachedScript(session.name, this.assertActive(session.accountId), language, script, opts);
  }
  cancelExec(runId: string): Promise<boolean> { return this.execRunner.cancelTracked(runId); }
  uploadFile(session: ComputeSession, localPath: string, remotePath: string, transfer?: TransferOptions): Promise<void> {
    return runUploadFile(this.transferDeps(), session, this.assertActive(session.accountId), localPath, remotePath, transfer);
  }
  downloadFile(session: ComputeSession, remotePath: string, localPath: string, transfer?: TransferOptions): Promise<void> {
    return runDownloadFile(this.transferDeps(), session, this.assertActive(session.accountId), remotePath, localPath, transfer);
  }
  packAndUploadDir(session: ComputeSession, localDir: string, remoteDir: string, transfer?: TransferOptions) {
    return runPackAndUploadDir(this.transferDeps(), session, this.assertActive(session.accountId), localDir, remoteDir, transfer);
  }
  downloadAndExtractDir(session: ComputeSession, remoteDir: string, localDir: string, transfer?: TransferOptions) {
    return runDownloadAndExtractDir(this.transferDeps(), session, this.assertActive(session.accountId), remoteDir, localDir, transfer);
  }
  mountStorage(session: ComputeSession, req: MountStorageRequest, hooks: InteractiveAuthHooks): Promise<MountStorageResult> {
    return runMountStorage(this.transferDeps(), session, this.assertActive(session.accountId), req, hooks);
  }
  getDefaults(): ColabDefaults { return this.ledger.getDefaults(); }
  updateDefaults(patch: Partial<ColabDefaults>): ColabDefaults {
    const next = this.ledger.updateDefaults(patch); this.usage.reschedule(); this.opts.onChanged(); return next;
  }
  resetDefaults(): ColabDefaults {
    const next = this.ledger.resetDefaults(); this.usage.reschedule(); this.opts.onChanged(); return next;
  }
  listRecentlyEnded(): StoppedSessionRecord[] { return this.ledger.listRecentlyEnded(); }
  checkHealth() { return this.overview.checkHealth(); }
}
