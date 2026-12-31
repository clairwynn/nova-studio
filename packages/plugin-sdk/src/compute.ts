import { z } from 'zod';

export const VALID_GPU_TIERS = ['T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1', 'CPU'] as const;
export type GpuTier = (typeof VALID_GPU_TIERS)[number];

export interface ComputeAccount {
  id: string;
  label: string;
  email?: string;
  active: boolean;
  balanceCu?: number | null;
  burnRateCuPerHour?: number | null;
  etaHours?: number | null;
  assignmentsCount?: number;
  cooldownUntilMs?: number;
  /** Account-wide limits remain separate. A tier outage must not block another tier or an existing session. */
  cooldownByTier?: Partial<Record<GpuTier, number>>;
  authInvalid?: boolean;
  usageStale?: boolean;
  /** Mirrors usageStale for v3 consumers. Stale and unreported balances are null. */
  stale?: boolean;
  usageUpdatedAt?: number | null;
  tier?: string;
}

export interface ComputeSession {
  id: string;
  name: string;
  providerId: string;
  accountId?: string;
  accountEmail?: string;
  hardware: string;
  gpuName?: string;
  vramMib?: number;
  region?: string;
  highMem?: boolean;
  unmanaged?: boolean;
  driveMounted?: boolean;
  status: 'running' | 'starting' | 'stopping' | 'stopped';
  endpoint?: string;
  reused?: boolean;
  startedAt?: string;
  estimatedRateCuPerHour?: number | null;
  /** A session rate can itself be based on the provider's fallback table. */
  estimatedRateSource?: 'session' | 'reference';
  estimatedSpendCu?: number;
  autoStopAt?: number | null;
  watchdogArmed?: boolean;
  guardWarnings?: string[];
  /** Host-side holds survive a restart even after the live owner has left. */
  releaseHold?: 'busy' | 'paused' | 'unarchived' | 'reused' | 'pending';
  /** Absent when the provider has no ownership information. */
  lockOwner?: { ownerRunId: string; label: string } | null;
}

/** Shared by workloads and providers. Account labels and aliases are not physical session identities. */
export function computeSessionKey(session: Pick<ComputeSession, 'providerId' | 'endpoint' | 'id'>): string {
  const provider = session.providerId.trim();
  const identity = session.endpoint?.trim() || session.id.trim();
  if (!provider || !identity) throw new TypeError('无法确认算力会话标识');
  return JSON.stringify([provider, identity]);
}

export interface PortForwardInfo {
  id?: string;
  localPort: number;
  remotePort: number;
  sessionName: string;
  accountId?: string;
  url: string;
  healthPath?: string;
  health?: 'unknown' | 'healthy' | 'unhealthy';
  state?: 'starting' | 'up' | 'reconnecting' | 'error';
  error?: string;
}

export interface ComputePendingAllocation {
  id: string;
  accountId: string;
  sessionName: string;
  hardware: GpuTier;
  endpoint: string | null;
  status: 'pending_verification';
  reason: string;
  detail: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ComputeOverview {
  pendingAllocations?: readonly ComputePendingAllocation[];
  providerId: string;
  connected: boolean;
  canMutate: boolean;
  /** True only after a complete live read of every account in this overview. */
  sessionsFresh?: boolean;
  activeAccountId?: string;
  activeAccountEmail?: string;
  accounts: ComputeAccount[];
  sessions: ComputeSession[];
  forwards: PortForwardInfo[];
  totalBalanceCu?: number | null;
  totalBurnRateCuPerHour?: number | null;
  error?: { code: string; message: string };
}

export interface AcquireGpuRequest {
  hardware: GpuTier;
  /** Stable for retries of one work attempt, distinct across intentional restarts. */
  idempotencyKey?: string;
  /** Required owner for every allocation attempt; providers must verify it before assigning. */
  expectedAccountId?: string;
  highMem?: boolean;
  minVramMib?: number;
  /** Ordered, explicitly approved lower-cost GPU alternatives. */
  fallbackTiers?: readonly GpuTier[];
  estimatedCu?: number;
  reuseSession?: string;
  sessionName?: string;
  autoRetry?: boolean;
  retryIntervalSec?: number;
  maxAttempts?: number;
  maxWaitSec?: number;
  onExhausted?: 'stop_and_fail' | 'keep_last';
  maxRuntimeSec?: number | null;
  idleTimeoutSec?: number | null;
  maxSpendCu?: number | null;
  minBalanceCu?: number | null;
  labelPrefix?: string;
}

export interface ProvisionEvent {
  stage: 'patching' | 'allocating' | 'queued' | 'allocated' | 'probing' | 'ready' | 'retrying' | 'info' | 'warning';
  message: string;
  attempt?: number;
  nextRetryAtMs?: number;
  cooldownUntilMs?: number;
  maxAttempts?: number;
  gpuName?: string;
  vramMib?: number;
}

export interface ExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  ignoreCancel?: boolean;
  onOutput?: (chunk: string) => void;
}

export interface ExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface TransferOptions {
  /** Transfer only visible dataset media and annotations. */
  datasetOnly?: boolean;
  captionExt?: string;
  maxMBps?: number;
  signal?: AbortSignal;
  onProgress?: (info: { transferredBytes: number; totalBytes: number; chunkIndex?: number; totalChunks?: number }) => void;
}

export interface MountStorageRequest {
  subdir?: string;
  maxAttempts?: number;
}

export interface InteractiveAuthHooks {
  onAuthUrl: (url: string, accountEmail?: string) => void;
  waitForConfirm: () => Promise<void>;
  onLog: (line: string) => void;
  signal?: AbortSignal;
}

export interface MountStorageResult {
  ok: boolean;
  mountPath: string;
  error?: string;
}

export interface ComputeConfirmedRelease {
  session: ComputeSession & Required<Pick<ComputeSession, 'accountId' | 'endpoint' | 'startedAt'>>;
  expectedActiveAccountId?: string;
  deadlineMs: number;
  signal: AbortSignal;
}

export const ComputeStopRequestSchema = z.object({
  providerId: z.string().min(1),
  session: z.unknown().refine((v) => v !== undefined),
});

export interface LocalComputeTools {
  wsl2: boolean | null;
  colabCli: boolean | null;
}

export interface ComputeProvider {
  /** Read-only local checks. No sign-in, remote traffic, allocation or installation. */
  inspectLocalTools?(signal: AbortSignal): Promise<LocalComputeTools>;
  readonly id: string;
  /** This provider enforces AcquireGpuRequest.expectedAccountId at its assignment boundary. */
  readonly supportsAccountBoundAcquire?: true;
  /** Offline capacity bounds in MiB for explicitly selected fallback tiers.
   * If provided, absent tiers cannot be used as fallbacks. Always verify the assigned session separately. */
  readonly fallbackVramMib?: Readonly<Partial<Record<GpuTier, number>>>;
  /** Provider's current local minimum for new GPU sessions when the caller omits a limit. */
  readonly defaultMinVramMib?: number;
  /** Larger primary variants that can be requested via minVramMib. Not a fallback guarantee. */
  readonly largerTierVramMib?: Readonly<Partial<Record<GpuTier, number>>>;
  /** Optional offline reference price in CU/hour. Missing quotes must stay unknown. */
  getReferenceRateCuPerHour?(hardware: GpuTier, highMem?: boolean, vramMib?: number): number | null;
  readonly displayName: string;
  listPendingAllocations?(): readonly ComputePendingAllocation[];
  getOverview(opts?: { bypassCache?: boolean }): Promise<ComputeOverview>;
  switchAccount?(accountId: string): Promise<{ ok: boolean; message: string }>;
  launchClient?(): Promise<{ ok: boolean; message: string }>;
  checkHealth?(): Promise<{ ok: boolean; checks: { id: string; label: string; ok: boolean; detail: string }[] }>;
  acquire(req: AcquireGpuRequest, onEvent: (e: ProvisionEvent) => void, signal: AbortSignal): Promise<ComputeSession>;
  /** Disarm only the temporary startup deadline for this newly allocated session. */
  completeStartup?(session: ComputeSession, idempotencyKey: string): Promise<void>;
  release(session: ComputeSession): Promise<void>;
  /** Recheck the concrete session under the provider mutation boundary, then release only that identity. */
  releaseConfirmedSession?(request: ComputeConfirmedRelease): Promise<void>;
  extend(session: ComputeSession): Promise<{ ok: boolean; message?: string }>;
  exec(session: ComputeSession, script: string, opts?: ExecOptions): Promise<ExecResult>;
  uploadFile(session: ComputeSession, localPath: string, remotePath: string, opts?: TransferOptions): Promise<void>;
  downloadFile(session: ComputeSession, remotePath: string, localPath: string, opts?: TransferOptions): Promise<void>;
  packAndUploadDir?(session: ComputeSession, localDir: string, remoteDir: string, opts?: TransferOptions): Promise<{ fileCount: number; archiveBytes: number }>;
  downloadAndExtractDir?(session: ComputeSession, remoteDir: string, localDir: string, opts?: TransferOptions): Promise<{ downloadedBytes: number; fileCount: number }>;
  mountStorage?(session: ComputeSession, req: MountStorageRequest, hooks: InteractiveAuthHooks): Promise<MountStorageResult>;
  openPortForward(session: ComputeSession, remotePort: number, localPort: number, healthPath?: string): Promise<PortForwardInfo>;
  closePortForward(localPort: number): Promise<void>;
}
