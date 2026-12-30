import type { ComputeOverview, ComputePendingAllocation, ComputeSession, GpuTier, PortForwardInfo } from '@stelaxis/plugin-sdk';

export interface EnvironmentReport {
  wslOk: boolean;
  wslDistro: string;
  distros: string[];
  shellToolsOk: boolean;
  shellToolsDetail: string;
  cliOk: boolean;
  cliVersion: string | null;
  cliPath: string | null;
  pythonPath: string | null;
  cliVersionSupported: boolean;
  patchOk: boolean;
  patchDegraded?: boolean;
  patchSummary: string;
  patchState?: 'active' | 'legacy_active' | 'degraded';
  patchVersions?: { cli: string | null; kernel: string | null; requiredKernel: string | null };
  networkOk?: boolean;
  proxyMode?: 'direct' | 'custom_proxy' | 'windows_bridge' | 'unreachable';
  networkDetail?: string;
  uvAvailable: boolean;
  pipAvailable: boolean;
}

export interface KeyringSlotStatus {
  ok: boolean;
  keyringAvailable: boolean;
  hasToken: boolean;
  activeAccountId: string | null;
  slotEmail: string | null;
  unadoptedEmail: string | null;
  emailError?: string | null;
  emailErrorDetail?: string | null;
  recoveredPendingAdd: boolean;
  legacyTokenPresent: boolean;
  error?: string;
}

export interface PendingOAuthState {
  phase: 'starting' | 'awaiting_code' | 'verifying' | 'failed';
  authUrl: string | null;
  error?: string;
}

export interface CliInstallState {
  running: boolean;
  method: 'uv' | 'uv_install' | 'pip_user' | null;
  logs: string[];
  logSeq?: number;
  ok: boolean | null;
  error?: string;
}

export interface ActiveProvisionView {
  id: string;
  sessionName: string;
  hardware: GpuTier;
  accountId: string;
  stage: string;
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
}

export interface StoppedSessionView {
  name: string;
  accountId: string;
  endpoint: string;
  hardware: string;
  gpuName?: string;
  startedAtMs: number;
  stoppedAtMs: number;
  reason: 'user' | 'cli' | 'cost_guard' | 'automatic' | 'vanished';
  estimatedSpendCu: number;
}

export interface ColabDefaultsView {
  maxRuntimeSec: number | null;
  maxSpendCu: number | null;
  minBalanceCu: number | null;
  idleTimeoutSec: number | null;
  maxConcurrentSessions: number;
  maxAttempts: number;
  retryDelaySec: number;
  maxWaitSec: number;
  onExhausted: 'stop_and_fail' | 'keep_last';
  usagePollActiveSec: number;
  usagePollIdleSec: number;
  accelerator: GpuTier;
  highMem: boolean;
  minVramMib: number;
  winddownGraceSec: number;
}

export interface SwitchImpactView {
  targetAccount: { id: string; email: string };
  closingTunnels: PortForwardInfo[];
  runningOnOutgoing: ComputeSession[];
}

export interface ColabWorkspaceState {
  environment: EnvironmentReport;
  overview: ComputeOverview;
  slotStatus: KeyringSlotStatus | null;
  pendingOAuth: PendingOAuthState | null;
  cliInstall: CliInstallState;
  activeProvisions: ActiveProvisionView[];
  pendingAllocations?: readonly ComputePendingAllocation[];
  recentlyEnded: StoppedSessionView[];
  defaults: ColabDefaultsView;
}

export const HARDWARE_CHOICES: { value: GpuTier; label: string; rate: string; supportsHighMem: boolean }[] = [
  { value: 'L4', label: 'NVIDIA L4 · 22.5 GB（24 GB 档）', rate: '≈ 1.54 CU/h', supportsHighMem: false },
  { value: 'T4', label: 'NVIDIA T4 · 15 GB（轻量）', rate: '≈ 1.07 CU/h', supportsHighMem: true },
  { value: 'A100', label: 'NVIDIA A100 · 40 / 80 GB（高速）', rate: '≈ 9.59–13.10 CU/h', supportsHighMem: true },
  { value: 'H100', label: 'NVIDIA H100 · 80 GB（旗舰）', rate: '≈ 18.05 CU/h', supportsHighMem: false },
  { value: 'G4', label: 'NVIDIA G4 · 96 GB（超大显存）', rate: '≈ 11.20 CU/h', supportsHighMem: false },
  { value: 'V5E1', label: 'TPU v5e-1', rate: '≈ 2.92 CU/h', supportsHighMem: false },
  { value: 'V6E1', label: 'TPU v6e-1', rate: '≈ 4.08 CU/h', supportsHighMem: false },
  { value: 'CPU', label: '仅 CPU（无 GPU）', rate: '≈ 0.08 CU/h', supportsHighMem: true },
];
