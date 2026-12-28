import { VALID_GPU_TIERS, type GpuTier } from '@stelaxis/plugin-sdk';

export interface ColabDefaults {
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

export const DEFAULT_COLAB_SETTINGS: ColabDefaults = {
  maxRuntimeSec: 7200,
  maxSpendCu: null,
  minBalanceCu: null,
  idleTimeoutSec: null,
  maxConcurrentSessions: 2,
  maxAttempts: 3,
  retryDelaySec: 20,
  maxWaitSec: 1800,
  onExhausted: 'stop_and_fail',
  usagePollActiveSec: 30,
  usagePollIdleSec: 300,
  accelerator: 'L4',
  highMem: false,
  minVramMib: 0,
  winddownGraceSec: 300,
};

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' ? Math.round(val) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampNullableNum(
  val: unknown,
  fallback: number | null,
  min: number,
  max: number,
  integer = false,
): number | null {
  if (val === null) return null;
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  const n = integer ? Math.round(val) : val;
  return Math.max(min, Math.min(max, n));
}

export function parseColabDefaults(raw: unknown): ColabDefaults {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const accRaw = typeof obj.accelerator === 'string' ? obj.accelerator : DEFAULT_COLAB_SETTINGS.accelerator;
  const accelerator = (VALID_GPU_TIERS as readonly string[]).includes(accRaw)
    ? (accRaw as GpuTier)
    : DEFAULT_COLAB_SETTINGS.accelerator;
  const onExhausted = obj.onExhausted === 'keep_last' ? 'keep_last' : 'stop_and_fail';

  return {
    maxRuntimeSec: clampNullableNum(obj.maxRuntimeSec, DEFAULT_COLAB_SETTINGS.maxRuntimeSec, 300, 86_400, true),
    maxSpendCu: clampNullableNum(obj.maxSpendCu, DEFAULT_COLAB_SETTINGS.maxSpendCu, 0.1, 10_000, false),
    minBalanceCu: clampNullableNum(obj.minBalanceCu, DEFAULT_COLAB_SETTINGS.minBalanceCu, 0, 10_000, false),
    idleTimeoutSec: clampNullableNum(obj.idleTimeoutSec, DEFAULT_COLAB_SETTINGS.idleTimeoutSec, 300, 43_200, true),
    maxConcurrentSessions: clampInt(obj.maxConcurrentSessions, DEFAULT_COLAB_SETTINGS.maxConcurrentSessions, 1, 8),
    maxAttempts: clampInt(obj.maxAttempts, DEFAULT_COLAB_SETTINGS.maxAttempts, 1, 20),
    retryDelaySec: clampInt(obj.retryDelaySec, DEFAULT_COLAB_SETTINGS.retryDelaySec, 5, 300),
    maxWaitSec: clampInt(obj.maxWaitSec, DEFAULT_COLAB_SETTINGS.maxWaitSec, 60, 7200),
    onExhausted,
    usagePollActiveSec: clampInt(obj.usagePollActiveSec, DEFAULT_COLAB_SETTINGS.usagePollActiveSec, 15, 300),
    usagePollIdleSec: clampInt(obj.usagePollIdleSec, DEFAULT_COLAB_SETTINGS.usagePollIdleSec, 60, 1800),
    accelerator,
    highMem: typeof obj.highMem === 'boolean' ? obj.highMem : DEFAULT_COLAB_SETTINGS.highMem,
    minVramMib: clampInt(obj.minVramMib, DEFAULT_COLAB_SETTINGS.minVramMib, 0, 200_000),
    winddownGraceSec: clampInt(obj.winddownGraceSec, DEFAULT_COLAB_SETTINGS.winddownGraceSec, 30, 1800),
  };
}
