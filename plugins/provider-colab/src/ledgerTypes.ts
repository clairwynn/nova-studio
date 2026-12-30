import type { GpuTier } from '@stelaxis/plugin-sdk';
import type { PendingAllocationRecord } from './pendingAllocStore.js';

export interface SessionPolicy {
  maxRuntimeSec: number | null;
  idleTimeoutSec: number | null;
  maxSpendCu: number | null;
  minBalanceCu: number | null;
  winddownGraceSec: number;
}

export interface ManagedSessionRecord {
  name: string;
  accountId: string;
  endpoint: string;
  hardware: GpuTier;
  gpuName?: string;
  vramMib?: number;
  region?: string;
  highMem: boolean;
  startedAtMs: number;
  policy: SessionPolicy;
  autoStopAtMs: number | null;
  watchdogArmed: boolean;
  /** Set durably before handing this session to a second workload. */
  reused?: boolean;
  driveMounted: boolean;
  estimatedSpendCu: number;
  lastSpendTickMs: number;
  guardWarnings: string[];
  guardStopError?: string;
  idempotencyKey?: string;
  /** Only populated by minimal-mock fallback sentinels; never stored inside real ColabLedgerStore.managed. */
  pendingAllocation?: PendingAllocationRecord;
}

export interface StoppedSessionRecord {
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

export interface MeasuredHardwareRate {
  key: string;
  rateCuPerHour: number;
  measuredAtMs: number;
}

export interface LedgerDiskShape {
  version: 1;
  managed: ManagedSessionRecord[];
  recentlyEnded: StoppedSessionRecord[];
  measuredRates: MeasuredHardwareRate[];
  pendingAllocations: PendingAllocationRecord[];
  accountCooldowns?: unknown;
}
