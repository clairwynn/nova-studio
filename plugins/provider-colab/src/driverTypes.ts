import type {
  ComputeConfirmedRelease,
  ComputeOverview,
  ComputeSession,
  ExecOptions,
  ExecResult,
  GpuTier,
  InteractiveAuthHooks,
  MountStorageRequest,
  MountStorageResult,
  PortForwardInfo,
  ProvisionEvent,
  TransferOptions,
} from '@stelaxis/plugin-sdk';
import type { AccountCooldownEntry, AccountRoutingResult } from './accountRouter.js';
import type { DeadlineClaim } from './sessionOwnership.js';
import type { KeyringSlotStatus, PendingOAuthState, SavedAccountMeta } from './accountStore.js';
import type { CliInstallState } from './driverCliInstall.js';
import type {
  AutoSelectAccountOptions,
  AutoSelectAccountResult,
  PoolSummary,
  SelectBestAccountForTierOptions,
} from './driverPool.js';
import type { ColabDefaults, PendingAllocationRecord, StoppedSessionRecord } from './ledger.js';
import type { ActiveProvisionTask, ColabAcquireRequest, PendingReconcileReport } from './provisioner.js';
import type { PendingResolution } from './pendingResolution.js';
import type { CliInstallMethod, EnvironmentReport } from './wslHost.js';

export interface SwitchImpactPreview {
  targetAccount: SavedAccountMeta;
  closingTunnels: PortForwardInfo[];
  runningOnOutgoing: ComputeSession[];
}

export interface ColabDriver {
  getEnvironment(force?: boolean): Promise<EnvironmentReport>;
  reapplyPatches(action?: 'apply' | 'rollback'): Promise<{ ok: boolean; degraded: boolean; summary: string }>;
  onSettingsChanged(): void;
  startCliInstall(method: CliInstallMethod): Promise<CliInstallState>;
  cancelCliInstall(): void;
  getCliInstallState(): CliInstallState;
  getSlotStatus(force?: boolean): Promise<KeyringSlotStatus>;
  getCachedSlotStatus(): KeyringSlotStatus | null;
  getPendingOAuth(): PendingOAuthState | null;
  adoptCliAccount(): Promise<SavedAccountMeta>;
  clearLegacyToken(): Promise<void>;
  renameAccount?(id: string, alias: string | null): void;
  startOAuthLogin(opts?: { forceReplaceUnadopted?: boolean; expectedAccountId?: string }): Promise<PendingOAuthState>;
  submitOAuthCode(code: string): Promise<SavedAccountMeta>;
  cancelOAuthLogin(): Promise<void>;
  previewSwitchImpact(targetId: string): SwitchImpactPreview;
  switchAccount(targetId: string): Promise<SavedAccountMeta>;
  removeAccount(targetId: string): Promise<void>;
  getOverview(bypassCache?: boolean): Promise<ComputeOverview>;
  getKnownEmptySessionsOverview?(): ComputeOverview | null;
  getPoolSummary(fresh?: boolean): Promise<PoolSummary>;
  selectBestAccountForTier(tier: GpuTier, opts?: SelectBestAccountForTierOptions): AccountRoutingResult;
  autoSelectAccount(opts?: AutoSelectAccountOptions): Promise<AutoSelectAccountResult>;
  getActiveCooldowns(): Record<string, AccountCooldownEntry>;
  validateStartRequest(req: ColabAcquireRequest): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
  acquire(req: ColabAcquireRequest, onEvent: (e: ProvisionEvent) => void, signal?: AbortSignal): Promise<ComputeSession>;
  listActiveProvisions(): Omit<ActiveProvisionTask, 'abort'>[];
  listPendingAllocations?(): PendingAllocationRecord[];
  reconcilePendingAllocations?(accountId?: string): Promise<PendingReconcileReport>;
  resolvePendingAllocation?(input: PendingResolution): Promise<{ ok: true } | { ok: false; error: string }>;
  cancelProvision(taskId: string): boolean;
  stopConfirmedSession?(request: ComputeConfirmedRelease): Promise<void>;
  completeStartup?(session: ComputeSession, idempotencyKey: string): Promise<void>;
  stopSession(
    target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>,
    reason?: 'user' | 'cli' | 'cost_guard' | 'automatic',
  ): Promise<void>;
  extendSession(
    nameOrEp: string,
    accountId?: string,
    bySec?: number,
    mode?: 'additive' | 'sliding',
    claim?: DeadlineClaim,
  ): Promise<{ ok: boolean; autoStopAtMs: number | null; message?: string }>;
  setAutoStop(
    nameOrEp: string,
    accountId: string | undefined,
    inSec: number,
    claim?: DeadlineClaim,
  ): Promise<{ ok: boolean; autoStopAtMs: number; watchdogArmed: boolean }>;
  cancelAutoStop(nameOrEp: string, accountId?: string): Promise<{ ok: boolean }>;
  openPortForward(session: ComputeSession, remotePort: number, localPort: number, healthPath?: string): Promise<PortForwardInfo>;
  closePortForward(localPort: number): Promise<void>;
  exec(session: ComputeSession, script: string, opts?: ExecOptions, language?: 'bash' | 'python'): Promise<ExecResult>;
  cancelExec(runId: string): Promise<boolean>;
  uploadFile(session: ComputeSession, localPath: string, remotePath: string, opts?: TransferOptions): Promise<void>;
  downloadFile(session: ComputeSession, remotePath: string, localPath: string, opts?: TransferOptions): Promise<void>;
  packAndUploadDir(
    session: ComputeSession,
    localDir: string,
    remoteDir: string,
    opts?: TransferOptions,
  ): Promise<{ fileCount: number; archiveBytes: number }>;
  downloadAndExtractDir(
    session: ComputeSession,
    remoteDir: string,
    localDir: string,
    opts?: TransferOptions,
  ): Promise<{ downloadedBytes: number; fileCount: number }>;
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
  getSessionReleaseHold?: (session: ComputeSession) => ComputeSession['releaseHold'];
  getSessionLockOwner?: (sessionKey: string) => { ownerRunId: string; label: string } | null;
}
