import type {
  ComputeConfirmedRelease, ComputeOverview, ComputeSession, ExecOptions, ExecResult, GpuTier, InteractiveAuthHooks,
  MountStorageRequest, MountStorageResult, PortForwardInfo, ProvisionEvent, TransferOptions,
} from '@nova/plugin-sdk';
import { AccountCooldownTracker, type AccountCooldownEntry, type AccountRoutingResult } from './accountRouter.js';
import { AccountStore, type KeyringSlotStatus, type PendingOAuthState, type SavedAccountMeta } from './accountStore.js';
import { ColabCostGuard } from './costGuard.js';
import {
  assertActiveCliAccount, buildFreshComputeOverview, buildSwitchImpactPreview, runAutoSelectAccount,
} from './driverAccountOps.js';
import { CliInstallController, type CliInstallState } from './driverCliInstall.js';
import {
  buildPoolSummary, formatHealthChecks, selectAccountForTierFromPool,
  type AutoSelectAccountOptions, type AutoSelectAccountResult, type PoolSummary, type SelectBestAccountForTierOptions,
} from './driverPool.js';
import {
  runDownloadAndExtractDir, runDownloadFile, runMountStorage, runPackAndUploadDir, runUploadFile, type DriverTransferDeps,
} from './driverTransfer.js';
import type { ColabDriver, SwitchImpactPreview, WslColabDriverOpts } from './driverTypes.js';
import { ColabExecRunner } from './execRunner.js';
import { ColabLedgerStore, type ColabDefaults, type PendingAllocationRecord, type StoppedSessionRecord } from './ledger.js';
import { reconcilePendingFromLiveSessions } from './pendingReconcile.js';
import { ColabProvisioner, type ColabAcquireRequest, type PendingReconcileReport } from './provisioner.js';
import { ColabTunnelManager } from './tunnelManager.js';
import { UsageTracker } from './usageTracker.js';
import {
  probeWslEnvironment, runPatchScript, WslHostKeepalive, type CliInstallMethod, type EnvironmentReport,
} from './wslHost.js';
import { WslProxyBridge } from './wslProxyBridge.js';

export type { CliInstallState } from './driverCliInstall.js';
export type { AutoSelectAccountOptions, AutoSelectAccountResult, PoolSummary, SelectBestAccountForTierOptions } from './driverPool.js';
export type { ColabDriver, SwitchImpactPreview, WslColabDriverOpts } from './driverTypes.js';

const SLOT_STATUS_CACHE_MS = 15_000;

export class WslColabDriver implements ColabDriver {
  private readonly keepalive = new WslHostKeepalive();
  private readonly proxyBridge: WslProxyBridge;
  private readonly cooldowns = new AccountCooldownTracker();
  private readonly accounts: AccountStore;
  private readonly ledger: ColabLedgerStore;
  private readonly execRunner: ColabExecRunner;
  private readonly tunnels: ColabTunnelManager;
  private readonly usage: UsageTracker;
  private readonly costGuard: ColabCostGuard;
  private readonly provisioner: ColabProvisioner;
  private readonly cliInstall: CliInstallController;

  private envCache: { ts: number; sig: string; data: EnvironmentReport } | null = null;
  private inflightEnv: Promise<EnvironmentReport> | null = null;
  private overviewCache: { ts: number; data: ComputeOverview } | null = null;
  private inflightOverview: Promise<ComputeOverview> | null = null;
  private lastSlotStatus: { ts: number; data: KeyringSlotStatus } | null = null;

  constructor(private readonly opts: WslColabDriverOpts) {
    this.proxyBridge = new WslProxyBridge({
      onStateChanged: () => { this.envCache = null; this.overviewCache = null; this.opts.onChanged(); },
    });
    const getEffectiveProxyUrl = (): string => this.proxyBridge.getCachedEffectiveProxyUrl(opts.getProxyUrl?.());
    const baseCfg = {
      pluginRootDir: opts.pluginRootDir, getDistro: opts.getDistro, getColabPath: opts.getColabPath,
      getPythonPath: opts.getPythonPath, getProxyUrl: getEffectiveProxyUrl,
    };
    this.accounts = new AccountStore({
      ...baseCfg, dataDir: opts.dataDir, keepalive: this.keepalive,
      onOAuthChanged: () => { this.lastSlotStatus = null; this.overviewCache = null; this.opts.onChanged(); },
    });
    this.ledger = new ColabLedgerStore(opts.dataDir);
    this.execRunner = new ColabExecRunner({ ...baseCfg, keepalive: this.keepalive, accounts: this.accounts });
    this.tunnels = new ColabTunnelManager({
      ...baseCfg, slotLock: this.accounts.slotLock, keepalive: this.keepalive,
      onChange: () => { this.overviewCache = null; this.opts.onChanged(); },
    });
    this.usage = new UsageTracker(this.accounts, this.ledger, opts.providerId, async () => {
      reconcilePendingFromLiveSessions(this.ledger, this.usage.buildAccountsAndSessions().sessions);
      await this.costGuard.runGuardRound(); this.overviewCache = null; this.opts.onChanged();
    });
    this.costGuard = new ColabCostGuard({
      ...baseCfg, accounts: this.accounts, ledger: this.ledger, execRunner: this.execRunner,
      getAccountUsage: (id) => this.usage.getAccountUsage(id),
      closeTunnelsForSession: (s) => this.tunnels.closeForSession(s),
      onEndpointStopped: (accId, ep) => this.usage.removeEndpoint(accId, ep), onNotify: opts.onNotify,
    });
    this.provisioner = new ColabProvisioner({
      ...baseCfg, providerId: opts.providerId, keepalive: this.keepalive, accounts: this.accounts,
      ledger: this.ledger, execRunner: this.execRunner, onStopSession: (t) => this.costGuard.stopSession(t, 'user'),
      onChange: () => { this.overviewCache = null; this.opts.onChanged(); },
      getAccountUsage: (id) => this.usage.getAccountUsage(id),
      refreshUsage: async () => { await this.usage.refreshAll(); },
      getRemoteAssignments: (id) => this.usage.getAssignments(id),
      listActiveTunnels: () => this.tunnels.list(), cooldowns: this.cooldowns,
      selectBestAccount: (o) => this.selectBestAccountForTier(o.tier, o),
      switchAccount: (targetId) => this.switchAccount(targetId),
    });
    this.cliInstall = new CliInstallController({
      pluginRootDir: opts.pluginRootDir, getDistro: opts.getDistro, getProxyUrl: opts.getProxyUrl,
      proxyBridge: this.proxyBridge, onChanged: opts.onChanged,
      onFinished: async () => {
        this.envCache = null; this.lastSlotStatus = null; this.accounts.stopHelper();
        await this.getEnvironment(true).catch(() => {}); this.opts.onChanged();
      },
    });
    this.usage.start();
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
    this.envCache = null; this.overviewCache = null; this.lastSlotStatus = null;
    this.proxyBridge.stop(); this.accounts.stopHelper(); this.opts.onChanged();
    void this.getEnvironment(true).then(() => this.usage.refreshAll()).catch(() => {}).finally(() => this.opts.onChanged());
  }
  async getEnvironment(force = false): Promise<EnvironmentReport> {
    const sig = `${this.opts.getDistro()}|${this.opts.getColabPath()}|${this.opts.getPythonPath()}|${this.opts.getProxyUrl?.() ?? ''}`;
    if (!force && this.envCache && this.envCache.sig === sig && Date.now() - this.envCache.ts < 30_000) return this.envCache.data;
    if (!force && this.inflightEnv) return this.inflightEnv;
    const task = probeWslEnvironment({
      distro: this.opts.getDistro(), pluginRootDir: this.opts.pluginRootDir, colabPath: this.opts.getColabPath(),
      pythonPath: this.opts.getPythonPath(), configuredProxyUrl: this.opts.getProxyUrl?.(),
      proxyBridge: this.proxyBridge, forceNetworkProbe: force,
    }).then((data) => { this.envCache = { ts: Date.now(), sig, data }; return data; })
      .finally(() => { if (this.inflightEnv === task) this.inflightEnv = null; });
    this.inflightEnv = task;
    return task;
  }
  async reapplyPatches() {
    const res = await runPatchScript(this.opts.getDistro(), this.opts.pluginRootDir, this.opts.getColabPath(), this.opts.getPythonPath());
    this.envCache = null; await this.getEnvironment(true).catch(() => {}); this.opts.onChanged(); return res;
  }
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
    this.cooldowns.clearCooldown(acc.id); this.lastSlotStatus = null; this.overviewCache = null;
    await this.usage.refreshAll().catch(() => {}); this.opts.onChanged(); return acc;
  }
  async clearLegacyToken(): Promise<void> {
    await this.accounts.clearLegacyToken(); this.lastSlotStatus = null; this.overviewCache = null; this.opts.onChanged();
  }
  async startOAuthLogin(opts?: { forceReplaceUnadopted?: boolean }): Promise<PendingOAuthState> {
    await this.getEnvironment(false).catch(() => {});
    const st = await this.accounts.startOAuthLogin(() => this.tunnels.closeAll(), opts);
    this.lastSlotStatus = null; this.opts.onChanged(); return st;
  }
  async submitOAuthCode(code: string): Promise<SavedAccountMeta> {
    const acc = await this.accounts.submitOAuthCode(code);
    this.cooldowns.clearCooldown(acc.id); this.lastSlotStatus = null; this.overviewCache = null;
    await this.usage.refreshAll().catch(() => {}); this.opts.onChanged(); return acc;
  }
  async cancelOAuthLogin(): Promise<void> {
    await this.accounts.cancelOAuthLogin(); this.lastSlotStatus = null; this.opts.onChanged();
  }
  previewSwitchImpact(targetId: string): SwitchImpactPreview {
    return buildSwitchImpactPreview(
      targetId, this.accounts.listSaved(), this.accounts.getActiveAccountId(),
      this.usage.buildAccountsAndSessions().sessions, this.tunnels.list(),
    );
  }
  async switchAccount(targetId: string): Promise<SavedAccountMeta> {
    const acc = await this.accounts.switchAccount(targetId, () => this.tunnels.closeAll());
    this.lastSlotStatus = null; this.overviewCache = null;
    await this.usage.refreshAll().catch(() => {}); this.opts.onChanged(); return acc;
  }
  async removeAccount(targetId: string): Promise<void> {
    const live = await this.usage.refreshAll().catch(() => this.usage.buildAccountsAndSessions());
    const hasLive = live.sessions.some((s) => s.accountId === targetId) || this.ledger.listManaged().some((m) => m.accountId === targetId);
    await this.accounts.removeAccount(targetId, hasLive);
    this.usage.purgeAccount(targetId); this.cooldowns.clearCooldown(targetId);
    this.lastSlotStatus = null; this.overviewCache = null; this.opts.onChanged();
  }
  getKnownEmptySessionsOverview(): ComputeOverview | null {
    if (!this.accounts.hasConfirmedNoSavedAccounts() || !this.ledger.hasConfirmedNoBillableRecords() ||
        this.provisioner.listActiveTasks().length > 0 || this.tunnels.list().length > 0) return null;
    return {
      providerId: this.opts.providerId, connected: false, canMutate: false, sessionsFresh: true,
      accounts: [], sessions: [], forwards: [],
    };
  }

  async getOverview(bypassCache = false): Promise<ComputeOverview> {
    if (!bypassCache && this.overviewCache && Date.now() - this.overviewCache.ts < 2_000) return this.overviewCache.data;
    if (!bypassCache && this.inflightOverview) return this.inflightOverview;
    const task = buildFreshComputeOverview({
      providerId: this.opts.providerId, forceRefresh: bypassCache,
      getEnvironment: (f) => this.getEnvironment(f), getSlotStatus: (f) => this.getSlotStatus(f),
      listTunnels: () => this.tunnels.list(), refreshUsage: () => this.usage.refreshAll(true),
      buildUsageSnapshot: () => this.usage.buildAccountsAndSessions(),
    }).then((data) => { this.overviewCache = { ts: Date.now(), data }; return data; })
      .finally(() => { if (this.inflightOverview === task) this.inflightOverview = null; });
    this.inflightOverview = task;
    return task;
  }
  async getPoolSummary(fresh = false): Promise<PoolSummary> {
    const env = await this.getEnvironment(fresh);
    const overview = await this.getOverview(fresh);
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
  autoSelectAccount(opts?: AutoSelectAccountOptions): Promise<AutoSelectAccountResult> {
    return runAutoSelectAccount({
      savedAccounts: this.accounts.listSaved(), getActiveAccountId: () => this.accounts.getActiveAccountId(),
      getSlotStatus: (f) => this.getSlotStatus(f), getDefaults: () => this.ledger.getDefaults(),
      listTunnels: () => this.tunnels.list(),
      selectBestAccountForTier: (tier, o) => this.selectBestAccountForTier(tier, o),
      switchAccount: (id) => this.switchAccount(id), opts,
    });
  }

  getActiveCooldowns(): Record<string, AccountCooldownEntry> { return this.cooldowns.listActiveCooldowns(); }
  validateStartRequest(req: ColabAcquireRequest) { return this.provisioner.validateStartPreconditions(req); }
  acquire(req: ColabAcquireRequest, onEvent: (e: ProvisionEvent) => void, signal?: AbortSignal) { return this.provisioner.acquire(req, onEvent, signal); }
  listActiveProvisions() { return this.provisioner.listActiveTasks(); }
  listPendingAllocations(): PendingAllocationRecord[] { return this.provisioner.listPendingAllocations(); }
  reconcilePendingAllocations(accountId?: string): Promise<PendingReconcileReport> { return this.provisioner.reconcilePendingAllocations(accountId); }
  cancelProvision(taskId: string): boolean { return this.provisioner.cancelTask(taskId); }

  async stopConfirmedSession(request: ComputeConfirmedRelease): Promise<void> {
    await this.costGuard.stopConfirmedSession(request);
    this.overviewCache = null;
    this.opts.onChanged();
  }

  async stopSession(target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>, reason: 'user' | 'cli' | 'cost_guard' = 'user'): Promise<void> {
    await this.costGuard.stopSession(target, reason); this.overviewCache = null;
    await this.usage.refreshAll().catch(() => {}); this.opts.onChanged();
  }
  async extendSession(nameOrEp: string, accountId?: string, bySec?: number, mode: 'additive' | 'sliding' = 'additive') {
    const rec = this.ledger.getManaged(nameOrEp, accountId); if (rec) this.assertActive(rec.accountId);
    const res = await this.costGuard.extendSession(nameOrEp, accountId, bySec, mode);
    this.overviewCache = null; this.opts.onChanged(); return res;
  }
  async setAutoStop(nameOrEp: string, accountId: string | undefined, inSec: number) {
    const rec = this.ledger.getManaged(nameOrEp, accountId); if (rec) this.assertActive(rec.accountId);
    const res = await this.costGuard.setAutoStop(nameOrEp, accountId, inSec);
    this.overviewCache = null; this.opts.onChanged(); return res;
  }
  async cancelAutoStop(nameOrEp: string, accountId?: string) {
    const rec = this.ledger.getManaged(nameOrEp, accountId); if (rec) this.assertActive(rec.accountId);
    const res = await this.costGuard.cancelAutoStop(nameOrEp, accountId);
    this.overviewCache = null; this.opts.onChanged(); return res;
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
  async checkHealth() {
    const env = await this.getEnvironment(true);
    return formatHealthChecks(env, env.cliOk ? await this.getSlotStatus(true) : null);
  }
}
