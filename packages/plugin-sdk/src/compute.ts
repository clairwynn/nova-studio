export const VALID_GPU_TIERS = ['T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1', 'CPU'] as const;
export type GpuTier = (typeof VALID_GPU_TIERS)[number];

export interface ComputeAccount {
  id: string;
  label: string;
  email?: string;
  active: boolean;
  balanceCu?: number | null;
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
  status: 'running' | 'starting' | 'stopping' | 'stopped';
  endpoint?: string;
  reused?: boolean;
  startedAt?: string;
  estimatedRateCuPerHour?: number | null;
}

export interface PortForwardInfo {
  localPort: number;
  remotePort: number;
  sessionName: string;
  url: string;
}

export interface ComputeOverview {
  providerId: string;
  connected: boolean;
  canMutate: boolean;
  activeAccountId?: string;
  activeAccountEmail?: string;
  accounts: ComputeAccount[];
  sessions: ComputeSession[];
  forwards: PortForwardInfo[];
  error?: { code: string; message: string };
}

export interface AcquireGpuRequest {
  hardware: GpuTier;
  minVramMib?: number;
  reuseSession?: string;
  autoRetry?: boolean;
  retryIntervalSec?: number;
  maxAttempts?: number;
  labelPrefix?: string;
}

export interface ProvisionEvent {
  stage: 'patching' | 'allocating' | 'queued' | 'allocated' | 'probing' | 'ready' | 'retrying' | 'info' | 'warning';
  message: string;
  attempt?: number;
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

export interface ComputeProvider {
  readonly id: string;
  readonly displayName: string;
  getOverview(opts?: { bypassCache?: boolean }): Promise<ComputeOverview>;
  switchAccount?(accountId: string): Promise<{ ok: boolean; message: string }>;
  launchClient?(): Promise<{ ok: boolean; message: string }>;
  checkHealth?(): Promise<{ ok: boolean; checks: { id: string; label: string; ok: boolean; detail: string }[] }>;
  acquire(req: AcquireGpuRequest, onEvent: (e: ProvisionEvent) => void, signal: AbortSignal): Promise<ComputeSession>;
  release(session: ComputeSession): Promise<void>;
  extend(session: ComputeSession): Promise<{ ok: boolean; message?: string }>;
  exec(session: ComputeSession, script: string, opts?: ExecOptions): Promise<ExecResult>;
  uploadFile(session: ComputeSession, localPath: string, remotePath: string, opts?: TransferOptions): Promise<void>;
  downloadFile(session: ComputeSession, remotePath: string, localPath: string, opts?: TransferOptions): Promise<void>;
  packAndUploadDir?(session: ComputeSession, localDir: string, remoteDir: string, opts?: TransferOptions): Promise<{ fileCount: number; archiveBytes: number }>;
  downloadAndExtractDir?(session: ComputeSession, remoteDir: string, localDir: string, opts?: TransferOptions): Promise<{ downloadedBytes: number; fileCount: number }>;
  mountStorage?(session: ComputeSession, req: MountStorageRequest, hooks: InteractiveAuthHooks): Promise<MountStorageResult>;
  openPortForward(session: ComputeSession, remotePort: number, localPort: number): Promise<PortForwardInfo>;
  closePortForward(localPort: number): Promise<void>;
}
