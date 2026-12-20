import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AcquireGpuRequest,
  ComputeOverview,
  ComputeSession,
  ExecOptions,
  ExecResult,
  InteractiveAuthHooks,
  MountStorageRequest,
  MountStorageResult,
  PortForwardInfo,
  ProvisionEvent,
  TransferOptions,
} from '@nova/plugin-sdk';
import { AccountStore, type KeyringSlotStatus, type PendingOAuthState, type SavedAccountMeta } from './accountStore.js';
import { ColabCostGuard } from './costGuard.js';
import { mountDriveNative } from './driveMount.js';
import { ColabExecRunner } from './execRunner.js';
import { ColabLedgerStore, type ColabDefaults, type StoppedSessionRecord } from './ledger.js';
import { ColabProvisioner, type ActiveProvisionTask } from './provisioner.js';
import { ColabTunnelManager } from './tunnelManager.js';
import { UsageTracker } from './usageTracker.js';
import {
  installColabCliInWsl,
  probeWslEnvironment,
  runPatchScript,
  WslHostKeepalive,
  type CliInstallMethod,
  type EnvironmentReport,
} from './wslHost.js';
import { WslProxyBridge } from './wslProxyBridge.js';
import {
  downloadFileSmart,
  extractPaxTarToDir,
  packDirToPaxTar,
  shellQuote,
  uploadFileSmart,
} from './wslTransport.js';

export interface CliInstallState {
  running: boolean;
  method: CliInstallMethod | null;
  logs: string[];
  logSeq: number;
  ok: boolean | null;
  error?: string;
}

export interface SwitchImpactPreview {
  targetAccount: SavedAccountMeta;
  closingTunnels: PortForwardInfo[];
  runningOnOutgoing: ComputeSession[];
}

export interface ColabDriver {
  getEnvironment(force?: boolean): Promise<EnvironmentReport>;
  reapplyPatches(): Promise<{ ok: boolean; degraded: boolean; summary: string }>;
  onSettingsChanged(): void;
  startCliInstall(method: CliInstallMethod): Promise<CliInstallState>;
  cancelCliInstall(): void;
  getCliInstallState(): CliInstallState;
  getSlotStatus(force?: boolean): Promise<KeyringSlotStatus>;
  getPendingOAuth(): PendingOAuthState | null;
  adoptCliAccount(): Promise<SavedAccountMeta>;
  clearLegacyToken(): Promise<void>;
  startOAuthLogin(opts?: { forceReplaceUnadopted?: boolean }): Promise<PendingOAuthState>;
  submitOAuthCode(code: string): Promise<SavedAccountMeta>;
  cancelOAuthLogin(): Promise<void>;
  previewSwitchImpact(targetId: string): SwitchImpactPreview;
  switchAccount(targetId: string): Promise<SavedAccountMeta>;
  removeAccount(targetId: string): Promise<void>;
  getOverview(bypassCache?: boolean): Promise<ComputeOverview>;
  validateStartRequest(req: AcquireGpuRequest): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
  acquire(req: AcquireGpuRequest, onEvent: (e: ProvisionEvent) => void, signal?: AbortSignal): Promise<ComputeSession>;
  listActiveProvisions(): Omit<ActiveProvisionTask, 'abort'>[];
  cancelProvision(taskId: string): boolean;
  stopSession(target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>, reason?: 'user' | 'cli' | 'cost_guard'): Promise<void>;
  extendSession(
    nameOrEp: string,
    accountId?: string,
    bySec?: number,
    mode?: 'additive' | 'sliding',
  ): Promise<{ ok: boolean; autoStopAtMs: number | null; message?: string }>;
  setAutoStop(
    nameOrEp: string,
    accountId: string | undefined,
    inSec: number,
  ): Promise<{ ok: boolean; autoStopAtMs: number; watchdogArmed: boolean }>;
  cancelAutoStop(nameOrEp: string, accountId?: string): Promise<{ ok: boolean }>;
  openPortForward(session: ComputeSession, remotePort: number, localPort: number, healthPath?: string): Promise<PortForwardInfo>;
  closePortForward(localPort: number): Promise<void>;
  exec(session: ComputeSession, script: string, opts?: ExecOptions, language?: 'bash' | 'python'): Promise<ExecResult>;
  cancelExec(runId: string): Promise<boolean>;
  uploadFile(session: ComputeSession, localPath: string, remotePath: string, opts?: TransferOptions): Promise<void>;
  downloadFile(session: ComputeSession, remotePath: string, localPath: string, opts?: TransferOptions): Promise<void>;
  packAndUploadDir(session: ComputeSession, localDir: string, remoteDir: string, opts?: TransferOptions): Promise<{ fileCount: number; archiveBytes: number }>;
  downloadAndExtractDir(session: ComputeSession, remoteDir: string, localDir: string, opts?: TransferOptions): Promise<{ downloadedBytes: number; fileCount: number }>;
  mountStorage(session: ComputeSession, req: MountStorageRequest, hooks: InteractiveAuthHooks): Promise<MountStorageResult>;
  getDefaults(): ColabDefaults;
  updateDefaults(patch: Partial<ColabDefaults>): ColabDefaults;
  resetDefaults(): ColabDefaults;
  listRecentlyEnded(): StoppedSessionRecord[];
  checkHealth(): Promise<{ ok: boolean; checks: { id: string; label: string; ok: boolean; detail: string }[] }>;
  dispose(): Promise<void>;
}

export interface WslColabDriverOpts {
  providerId: string;
  pluginRootDir: string;
  dataDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  getProxyUrl?: () => string;
  onChanged: () => void;
  onNotify: (level: 'info' | 'warning' | 'error', title: string, body: string) => void;
}

const SLOT_STATUS_CACHE_MS = 15_000;

export class WslColabDriver implements ColabDriver {
  private readonly keepalive = new WslHostKeepalive();
  private readonly proxyBridge = new WslProxyBridge();
  private readonly accounts: AccountStore;
  private readonly ledger: ColabLedgerStore;
  private readonly execRunner: ColabExecRunner;
  private readonly tunnels: ColabTunnelManager;
  private readonly usage: UsageTracker;
  private readonly costGuard: ColabCostGuard;
  private readonly provisioner: ColabProvisioner;

  private envCache: { ts: number; sig: string; data: EnvironmentReport } | null = null;
  private inflightEnv: Promise<EnvironmentReport> | null = null;
  private overviewCache: { ts: number; data: ComputeOverview } | null = null;
  private inflightOverview: Promise<ComputeOverview> | null = null;
  private lastSlotStatus: { ts: number; data: KeyringSlotStatus } | null = null;
  private cliInstallAbort: AbortController | null = null;
  private cliInstallEmitTimer: ReturnType<typeof setTimeout> | null = null;
  private cliInstallState: CliInstallState = { running: false, method: null, logs: [], logSeq: 0, ok: null };

  constructor(private readonly opts: WslColabDriverOpts) {
    const getEffectiveProxyUrl = (): string => this.proxyBridge.getCachedEffectiveProxyUrl(opts.getProxyUrl?.());
    this.accounts = new AccountStore({
      dataDir: opts.dataDir,
      pluginRootDir: opts.pluginRootDir,
      getDistro: opts.getDistro,
      getColabPath: opts.getColabPath,
      getPythonPath: opts.getPythonPath,
      getProxyUrl: getEffectiveProxyUrl,
      keepalive: this.keepalive,
      onOAuthChanged: () => {
        this.lastSlotStatus = null;
        this.overviewCache = null;
        this.opts.onChanged();
      },
    });
    this.ledger = new ColabLedgerStore(opts.dataDir);
    this.execRunner = new ColabExecRunner({
      getDistro: opts.getDistro,
      getColabPath: opts.getColabPath,
      getPythonPath: opts.getPythonPath,
      getProxyUrl: getEffectiveProxyUrl,
      keepalive: this.keepalive,
      accounts: this.accounts,
    });
    this.tunnels = new ColabTunnelManager({
      pluginRootDir: opts.pluginRootDir,
      getDistro: opts.getDistro,
      getColabPath: opts.getColabPath,
      getPythonPath: opts.getPythonPath,
      getProxyUrl: getEffectiveProxyUrl,
      slotLock: this.accounts.slotLock,
      keepalive: this.keepalive,
      onChange: () => {
        this.overviewCache = null;
        this.opts.onChanged();
      },
    });
    this.usage = new UsageTracker(this.accounts, this.ledger, opts.providerId, async () => {
      await this.costGuard.runGuardRound();
      this.overviewCache = null;
      this.opts.onChanged();
    });
    this.costGuard = new ColabCostGuard({
      pluginRootDir: opts.pluginRootDir,
      getDistro: opts.getDistro,
      getColabPath: opts.getColabPath,
      getPythonPath: opts.getPythonPath,
      getProxyUrl: getEffectiveProxyUrl,
      accounts: this.accounts,
      ledger: this.ledger,
      execRunner: this.execRunner,
      getAccountUsage: (id) => this.usage.getAccountUsage(id),
      closeTunnelsForSession: (s) => this.tunnels.closeForSession(s),
      onEndpointStopped: (accId, ep) => this.usage.removeEndpoint(accId, ep),
      onNotify: opts.onNotify,
    });
    this.provisioner = new ColabProvisioner({
      providerId: opts.providerId,
      pluginRootDir: opts.pluginRootDir,
      getDistro: opts.getDistro,
      getColabPath: opts.getColabPath,
      getPythonPath: opts.getPythonPath,
      getProxyUrl: getEffectiveProxyUrl,
      keepalive: this.keepalive,
      accounts: this.accounts,
      ledger: this.ledger,
      execRunner: this.execRunner,
      onStopSession: (t) => this.costGuard.stopSession(t, 'user'),
      onChange: () => {
        this.overviewCache = null;
        this.opts.onChanged();
      },
    });
    this.usage.start();
  }

  async dispose(): Promise<void> {
    this.usage.dispose();
    if (this.cliInstallEmitTimer) {
      clearTimeout(this.cliInstallEmitTimer);
      this.cliInstallEmitTimer = null;
    }
    this.cliInstallAbort?.abort();
    await this.tunnels.closeAll();
    this.accounts.dispose();
    this.proxyBridge.stop();
    this.keepalive.stop();
  }

  onSettingsChanged(): void {
    this.envCache = null;
    this.overviewCache = null;
    this.lastSlotStatus = null;
    this.proxyBridge.stop();
    this.accounts.stopHelper();
    this.opts.onChanged();
    void this.getEnvironment(true)
      .then(() => this.usage.refreshAll())
      .catch(() => {})
      .finally(() => this.opts.onChanged());
  }

  private assertActiveAccountForCli(sessionAccountId?: string): string {
    const activeId = this.accounts.getActiveAccountId();
    if (!activeId) {
      throw new Error('当前未激活 Google 账号，请先在「云端算力 → 账号与额度」登录或激活账号');
    }
    if (sessionAccountId && sessionAccountId !== activeId) {
      const owner = this.accounts.listSaved().find((a) => a.id === sessionAccountId);
      const label = owner ? owner.email : sessionAccountId;
      throw new Error(`该会话属于账号 ${label}，请先切换为活跃账号后再执行此操作`);
    }
    return sessionAccountId || activeId;
  }

  async getEnvironment(force = false): Promise<EnvironmentReport> {
    const sig = `${this.opts.getDistro()}|${this.opts.getColabPath()}|${this.opts.getPythonPath()}|${this.opts.getProxyUrl?.() ?? ''}`;
    if (!force && this.envCache && this.envCache.sig === sig && Date.now() - this.envCache.ts < 30_000) {
      return this.envCache.data;
    }
    if (!force && this.inflightEnv) return this.inflightEnv;

    const task = probeWslEnvironment({
      distro: this.opts.getDistro(),
      pluginRootDir: this.opts.pluginRootDir,
      colabPath: this.opts.getColabPath(),
      pythonPath: this.opts.getPythonPath(),
      configuredProxyUrl: this.opts.getProxyUrl?.(),
      proxyBridge: this.proxyBridge,
      forceNetworkProbe: force,
    })
      .then((data) => {
        this.envCache = { ts: Date.now(), sig, data };
        return data;
      })
      .finally(() => {
        if (this.inflightEnv === task) this.inflightEnv = null;
      });
    this.inflightEnv = task;
    return task;
  }

  async reapplyPatches(): Promise<{ ok: boolean; degraded: boolean; summary: string }> {
    const res = await runPatchScript(
      this.opts.getDistro(),
      this.opts.pluginRootDir,
      this.opts.getColabPath(),
      this.opts.getPythonPath(),
    );
    this.envCache = null;
    await this.getEnvironment(true).catch(() => {});
    this.opts.onChanged();
    return res;
  }

  getCliInstallState(): CliInstallState {
    return { ...this.cliInstallState, logs: [...this.cliInstallState.logs] };
  }

  private scheduleCliInstallEmit(): void {
    if (this.cliInstallEmitTimer) return;
    this.cliInstallEmitTimer = setTimeout(() => {
      this.cliInstallEmitTimer = null;
      this.opts.onChanged();
    }, 250);
  }

  async startCliInstall(method: CliInstallMethod): Promise<CliInstallState> {
    if (this.cliInstallState.running) return this.getCliInstallState();
    const abort = new AbortController();
    this.cliInstallAbort = abort;
    this.cliInstallState = {
      running: true,
      method,
      logs: [`[*] 开始通过 ${method} 安装 google-colab-cli...`],
      logSeq: 1,
      ok: null,
    };
    this.opts.onChanged();

    // Warm up proxy bridge before CLI install so uv/pip work transparently in WSL2 NAT mode
    await this.proxyBridge
      .resolveEffectiveProxy({
        distro: this.opts.getDistro(),
        pluginRootDir: this.opts.pluginRootDir,
        configuredProxyUrl: this.opts.getProxyUrl?.(),
      })
      .catch(() => {});

    void installColabCliInWsl({
      distro: this.opts.getDistro(),
      method,
      proxyUrl: this.proxyBridge.getCachedEffectiveProxyUrl(this.opts.getProxyUrl?.()),
      signal: abort.signal,
      onLog: (line) => {
        this.cliInstallState.logs = [...this.cliInstallState.logs.slice(-199), line];
        this.cliInstallState.logSeq++;
        this.scheduleCliInstallEmit();
      },
    }).then(async (res) => {
      if (this.cliInstallEmitTimer) {
        clearTimeout(this.cliInstallEmitTimer);
        this.cliInstallEmitTimer = null;
      }
      this.cliInstallState.running = false;
      this.cliInstallState.ok = res.ok;
      this.cliInstallState.error = res.error;
      this.envCache = null;
      this.lastSlotStatus = null;
      this.accounts.stopHelper();
      await this.getEnvironment(true).catch(() => {});
      this.opts.onChanged();
    });

    return this.getCliInstallState();
  }

  cancelCliInstall(): void {
    this.cliInstallAbort?.abort();
  }

  async getSlotStatus(force = false): Promise<KeyringSlotStatus> {
    if (!force && this.lastSlotStatus && Date.now() - this.lastSlotStatus.ts < SLOT_STATUS_CACHE_MS) {
      return this.lastSlotStatus.data;
    }
    const st = await this.accounts.syncSlotStatus();
    this.lastSlotStatus = { ts: Date.now(), data: st };
    return st;
  }

  getPendingOAuth(): PendingOAuthState | null {
    return this.accounts.getPendingOAuth();
  }

  async adoptCliAccount(): Promise<SavedAccountMeta> {
    await this.getEnvironment(false).catch(() => {});
    const acc = await this.accounts.adoptCliAccount();
    this.lastSlotStatus = null;
    this.overviewCache = null;
    await this.usage.refreshAll().catch(() => {});
    this.opts.onChanged();
    return acc;
  }

  async clearLegacyToken(): Promise<void> {
    await this.accounts.clearLegacyToken();
    this.lastSlotStatus = null;
    this.overviewCache = null;
    this.opts.onChanged();
  }

  async startOAuthLogin(opts?: { forceReplaceUnadopted?: boolean }): Promise<PendingOAuthState> {
    await this.getEnvironment(false).catch(() => {});
    const st = await this.accounts.startOAuthLogin(() => this.tunnels.closeAll(), opts);
    this.lastSlotStatus = null;
    this.opts.onChanged();
    return st;
  }

  async submitOAuthCode(code: string): Promise<SavedAccountMeta> {
    const acc = await this.accounts.submitOAuthCode(code);
    this.lastSlotStatus = null;
    this.overviewCache = null;
    await this.usage.refreshAll().catch(() => {});
    this.opts.onChanged();
    return acc;
  }

  async cancelOAuthLogin(): Promise<void> {
    await this.accounts.cancelOAuthLogin();
    this.lastSlotStatus = null;
    this.opts.onChanged();
  }

  previewSwitchImpact(targetId: string): SwitchImpactPreview {
    const target = this.accounts.listSaved().find((a) => a.id === targetId || a.email === targetId);
    if (!target) throw new Error(`找不到账号：${targetId}`);
    const built = this.usage.buildAccountsAndSessions();
    const activeId = this.accounts.getActiveAccountId();
    return {
      targetAccount: target,
      closingTunnels: this.tunnels.list(),
      runningOnOutgoing: built.sessions.filter((s) => s.accountId === activeId),
    };
  }

  async switchAccount(targetId: string): Promise<SavedAccountMeta> {
    const acc = await this.accounts.switchAccount(targetId, () => this.tunnels.closeAll());
    this.lastSlotStatus = null;
    this.overviewCache = null;
    await this.usage.refreshAll().catch(() => {});
    this.opts.onChanged();
    return acc;
  }

  async removeAccount(targetId: string): Promise<void> {
    // Refresh live assignments first AND cross-check local managed ledger so offline mode never deletes an account with active VMs
    const live = await this.usage.refreshAll().catch(() => this.usage.buildAccountsAndSessions());
    const hasLive =
      live.sessions.some((s) => s.accountId === targetId) ||
      this.ledger.listManaged().some((m) => m.accountId === targetId);
    await this.accounts.removeAccount(targetId, hasLive);
    this.usage.purgeAccount(targetId);
    this.lastSlotStatus = null;
    this.overviewCache = null;
    this.opts.onChanged();
  }

  async getOverview(bypassCache = false): Promise<ComputeOverview> {
    if (!bypassCache && this.overviewCache && Date.now() - this.overviewCache.ts < 2_000) {
      return this.overviewCache.data;
    }
    if (!bypassCache && this.inflightOverview) return this.inflightOverview;

    const task = this.fetchOverviewFresh(bypassCache)
      .then((data) => {
        this.overviewCache = { ts: Date.now(), data };
        return data;
      })
      .finally(() => {
        if (this.inflightOverview === task) this.inflightOverview = null;
      });
    this.inflightOverview = task;
    return task;
  }

  private async fetchOverviewFresh(forceRefresh: boolean): Promise<ComputeOverview> {
    const env = await this.getEnvironment(forceRefresh);
    if (!env.wslOk || !env.cliOk) {
      return {
        providerId: this.opts.providerId,
        connected: false,
        canMutate: false,
        accounts: [],
        sessions: [],
        forwards: this.tunnels.list(),
        error: {
          code: !env.wslOk ? 'wsl_unavailable' : 'cli_not_installed',
          message: !env.wslOk ? env.shellToolsDetail : 'WSL 中尚未安装 google-colab-cli（>= 0.8.1），请在算力中心一键安装',
        },
      };
    }

    const slot = await this.getSlotStatus(forceRefresh);
    if (!slot.ok || !slot.keyringAvailable) {
      return {
        providerId: this.opts.providerId,
        connected: false,
        canMutate: false,
        accounts: [],
        sessions: [],
        forwards: this.tunnels.list(),
        error: {
          code: !slot.keyringAvailable ? 'keyring_unavailable' : 'helper_error',
          message: slot.error || 'WSL 系统密钥环不可用或账号助手异常',
        },
      };
    }

    const { accounts, sessions } = forceRefresh
      ? await this.usage.refreshAll()
      : this.usage.buildAccountsAndSessions();
    const activeAcc = accounts.find((a) => a.active);
    const knownBalances = accounts.map((a) => a.balanceCu).filter((v): v is number => typeof v === 'number');
    const knownRates = accounts.map((a) => a.burnRateCuPerHour).filter((v): v is number => typeof v === 'number');

    return {
      providerId: this.opts.providerId,
      connected: true,
      canMutate: Boolean(activeAcc),
      activeAccountId: activeAcc?.id,
      activeAccountEmail: activeAcc?.email,
      accounts,
      sessions,
      forwards: this.tunnels.list(),
      totalBalanceCu: knownBalances.length > 0 ? Math.round(knownBalances.reduce((a, b) => a + b, 0) * 10) / 10 : null,
      totalBurnRateCuPerHour:
        knownRates.length > 0 ? Math.round(knownRates.reduce((a, b) => a + b, 0) * 100) / 100 : null,
    };
  }

  validateStartRequest(req: AcquireGpuRequest) {
    return this.provisioner.validateStartPreconditions(req);
  }

  acquire(req: AcquireGpuRequest, onEvent: (e: ProvisionEvent) => void, signal?: AbortSignal): Promise<ComputeSession> {
    return this.provisioner.acquire(req, onEvent, signal);
  }

  listActiveProvisions(): Omit<ActiveProvisionTask, 'abort'>[] {
    return this.provisioner.listActiveTasks();
  }

  cancelProvision(taskId: string): boolean {
    return this.provisioner.cancelTask(taskId);
  }

  async stopSession(
    target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>,
    reason: 'user' | 'cli' | 'cost_guard' = 'user',
  ): Promise<void> {
    await this.costGuard.stopSession(target, reason);
    this.overviewCache = null;
    await this.usage.refreshAll().catch(() => {});
    this.opts.onChanged();
  }

  async extendSession(nameOrEp: string, accountId?: string, bySec?: number, mode: 'additive' | 'sliding' = 'additive') {
    const rec = this.ledger.getManaged(nameOrEp, accountId);
    if (rec) this.assertActiveAccountForCli(rec.accountId);
    const res = await this.costGuard.extendSession(nameOrEp, accountId, bySec, mode);
    this.overviewCache = null;
    this.opts.onChanged();
    return res;
  }

  async setAutoStop(nameOrEp: string, accountId: string | undefined, inSec: number) {
    const rec = this.ledger.getManaged(nameOrEp, accountId);
    if (rec) this.assertActiveAccountForCli(rec.accountId);
    const res = await this.costGuard.setAutoStop(nameOrEp, accountId, inSec);
    this.overviewCache = null;
    this.opts.onChanged();
    return res;
  }

  async cancelAutoStop(nameOrEp: string, accountId?: string) {
    const rec = this.ledger.getManaged(nameOrEp, accountId);
    if (rec) this.assertActiveAccountForCli(rec.accountId);
    const res = await this.costGuard.cancelAutoStop(nameOrEp, accountId);
    this.overviewCache = null;
    this.opts.onChanged();
    return res;
  }

  openPortForward(session: ComputeSession, remotePort: number, localPort: number, healthPath?: string): Promise<PortForwardInfo> {
    const accId = this.assertActiveAccountForCli(session.accountId);
    return this.tunnels.open({ sessionName: session.name, accountId: accId, remotePort, localPort, healthPath });
  }

  closePortForward(localPort: number): Promise<void> {
    return this.tunnels.close(localPort);
  }

  exec(session: ComputeSession, script: string, opts?: ExecOptions, language: 'bash' | 'python' = 'bash'): Promise<ExecResult> {
    const accId = this.assertActiveAccountForCli(session.accountId);
    return this.execRunner.runDetachedScript(session.name, accId, language, script, opts);
  }

  cancelExec(runId: string): Promise<boolean> {
    return this.execRunner.cancelTracked(runId);
  }

  async uploadFile(session: ComputeSession, localPath: string, remotePath: string, transfer?: TransferOptions): Promise<void> {
    const accId = this.assertActiveAccountForCli(session.accountId);
    await this.keepalive.ensure(this.opts.getDistro());
    return uploadFileSmart({
      distro: this.opts.getDistro(),
      sessionName: session.name,
      accountId: accId,
      colabPath: this.opts.getColabPath(),
      proxyUrl: this.proxyBridge.getCachedEffectiveProxyUrl(this.opts.getProxyUrl?.()),
      localPath,
      remotePath,
      transfer,
      withSlotRead: (fn) => this.accounts.slotLock.acquireRead(fn),
      runRemoteBash: (s, t, ignoreCancel) =>
        this.exec(session, s, { timeoutMs: t, signal: ignoreCancel ? undefined : transfer?.signal, ignoreCancel }),
    });
  }

  async downloadFile(session: ComputeSession, remotePath: string, localPath: string, transfer?: TransferOptions): Promise<void> {
    const accId = this.assertActiveAccountForCli(session.accountId);
    await this.keepalive.ensure(this.opts.getDistro());
    return downloadFileSmart({
      distro: this.opts.getDistro(),
      sessionName: session.name,
      accountId: accId,
      colabPath: this.opts.getColabPath(),
      proxyUrl: this.proxyBridge.getCachedEffectiveProxyUrl(this.opts.getProxyUrl?.()),
      remotePath,
      localPath,
      transfer,
      withSlotRead: (fn) => this.accounts.slotLock.acquireRead(fn),
      runRemoteBash: (s, t, ignoreCancel) =>
        this.exec(session, s, { timeoutMs: t, signal: ignoreCancel ? undefined : transfer?.signal, ignoreCancel }),
    });
  }

  async packAndUploadDir(
    session: ComputeSession,
    localDir: string,
    remoteDir: string,
    transfer?: TransferOptions,
  ): Promise<{ fileCount: number; archiveBytes: number }> {
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tmpTar = path.join(os.tmpdir(), `nova-dir-${id}.tar`);
    const remoteTar = `/content/_dir_${id}.tar`;
    let uploaded = false;
    try {
      await packDirToPaxTar(this.opts.getDistro(), localDir, tmpTar, transfer?.signal);
      const archiveBytes = fs.statSync(tmpTar).size;
      await this.uploadFile(session, tmpTar, remoteTar, transfer);
      uploaded = true;
      const unpack = await this.exec(
        session,
        `set -euo pipefail\nmkdir -p ${shellQuote(remoteDir)}\ntar -xf ${shellQuote(remoteTar)} -C ${shellQuote(remoteDir)}\nrm -f ${shellQuote(remoteTar)}\nfind ${shellQuote(remoteDir)} -type f | wc -l`,
        { timeoutMs: 180_000, signal: transfer?.signal },
      );
      if (!unpack.ok) throw new Error(unpack.error || unpack.stderr || '远端解压数据集失败');
      uploaded = false;
      const fileCount = Number(unpack.stdout.trim().split(/\s+/).pop() || 0);
      return { fileCount, archiveBytes };
    } finally {
      fs.rmSync(tmpTar, { force: true });
      if (uploaded) {
        await this.exec(session, `rm -f ${shellQuote(remoteTar)}`, { timeoutMs: 30_000, ignoreCancel: true }).catch(() => {});
      }
    }
  }

  async downloadAndExtractDir(
    session: ComputeSession,
    remoteDir: string,
    localDir: string,
    transfer?: TransferOptions,
  ): Promise<{ downloadedBytes: number; fileCount: number }> {
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const remoteTar = `/content/_out_${id}.tar`;
    const tmpTar = path.join(os.tmpdir(), `nova-out-${id}.tar`);
    let createdRemote = false;
    try {
      const pack = await this.exec(
        session,
        `set -euo pipefail\ntar --format=pax -cf ${shellQuote(remoteTar)} -C ${shellQuote(remoteDir)} .`,
        { timeoutMs: 300_000, signal: transfer?.signal },
      );
      if (!pack.ok) throw new Error(pack.error || '远端打包产物失败');
      createdRemote = true;
      await this.downloadFile(session, remoteTar, tmpTar, transfer);
      const downloadedBytes = fs.statSync(tmpTar).size;
      const { fileCount } = await extractPaxTarToDir(this.opts.getDistro(), tmpTar, localDir, transfer?.signal);
      return { downloadedBytes, fileCount };
    } finally {
      fs.rmSync(tmpTar, { force: true });
      if (createdRemote) {
        await this.exec(session, `rm -f ${shellQuote(remoteTar)}`, { timeoutMs: 30_000, ignoreCancel: true }).catch(() => {});
      }
    }
  }

  async mountStorage(
    session: ComputeSession,
    req: MountStorageRequest,
    hooks: InteractiveAuthHooks,
  ): Promise<MountStorageResult> {
    const accountId = this.assertActiveAccountForCli(session.accountId);
    const maxAttempts = req.maxAttempts ?? 3;
    let lastErr = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (hooks.signal?.aborted) {
        return { ok: false, mountPath: '/content/drive', error: 'Drive 挂载已取消' };
      }
      hooks.onLog(attempt === 1 ? '[*] 正在挂载 Google Drive...' : `[*] 第 ${attempt}/${maxAttempts} 次重试挂载 Drive...`);
      const res = await mountDriveNative({
        distro: this.opts.getDistro(),
        pluginRootDir: this.opts.pluginRootDir,
        sessionName: session.name,
        accountId,
        accountEmail: session.accountEmail,
        colabPath: this.opts.getColabPath(),
        pythonPath: this.opts.getPythonPath(),
        proxyUrl: this.proxyBridge.getCachedEffectiveProxyUrl(this.opts.getProxyUrl?.()),
        slotLock: this.accounts.slotLock,
        keepalive: this.keepalive,
        execRunner: this.execRunner,
        hooks,
      });
      if (res.ok) {
        this.ledger.patchManaged(session.endpoint || session.name, { driveMounted: true }, accountId);
        this.opts.onChanged();
        return res;
      }
      lastErr = res.error || 'Drive 挂载失败';
      if (res.cancelled || hooks.signal?.aborted) break;
      hooks.onLog(`[!] 第 ${attempt}/${maxAttempts} 次挂载失败：${lastErr}`);
    }
    return { ok: false, mountPath: '/content/drive', error: lastErr || 'Drive 挂载已取消' };
  }

  getDefaults(): ColabDefaults {
    return this.ledger.getDefaults();
  }

  updateDefaults(patch: Partial<ColabDefaults>): ColabDefaults {
    const next = this.ledger.updateDefaults(patch);
    this.usage.reschedule();
    this.opts.onChanged();
    return next;
  }

  resetDefaults(): ColabDefaults {
    const next = this.ledger.resetDefaults();
    this.usage.reschedule();
    this.opts.onChanged();
    return next;
  }

  listRecentlyEnded(): StoppedSessionRecord[] {
    return this.ledger.listRecentlyEnded();
  }

  getCachedSlotStatus(): KeyringSlotStatus | null {
    return this.lastSlotStatus?.data ?? null;
  }

  async checkHealth(): Promise<{ ok: boolean; checks: { id: string; label: string; ok: boolean; detail: string }[] }> {
    const env = await this.getEnvironment(true);
    const slot = env.cliOk ? await this.getSlotStatus(true) : null;
    const checks = [
      { id: 'wsl', label: `WSL2 (${env.wslDistro})`, ok: env.wslOk, detail: env.wslOk ? `可用发行版：${env.distros.join(', ')}` : env.shellToolsDetail },
      { id: 'tools', label: 'SSH / Bash 基础工具', ok: env.shellToolsOk, detail: env.shellToolsDetail },
      { id: 'network', label: 'Google 网络与代理桥接', ok: env.networkOk, detail: env.networkDetail },
      {
        id: 'cli',
        label: 'google-colab-cli (>= 0.8.1)',
        ok: env.cliOk,
        detail: env.cliOk ? `${env.cliVersion} (${env.cliPath})` : env.cliVersion ? `版本过低：${env.cliVersion}` : '未安装，可在云端算力页一键安装',
      },
      { id: 'patch', label: 'WSL 3 项热修复补丁', ok: env.patchOk || env.patchDegraded, detail: env.patchSummary },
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
}
