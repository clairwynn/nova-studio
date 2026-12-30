import type { GpuTier } from '@stelaxis/plugin-sdk';
import type { ColabDefaultsView } from './types.js';

export interface FormTextState {
  maxRuntimeMin: string;
  idleTimeoutMin: string;
  maxSpendCu: string;
  minBalanceCu: string;
  maxConcurrentSessions: string;
  winddownGraceSec: string;
  accelerator: GpuTier;
  minVramMib: string;
  onExhausted: 'stop_and_fail' | 'keep_last';
  maxAttempts: string;
  retryDelaySec: string;
  maxWaitMin: string;
  usagePollActiveSec: string;
  usagePollIdleSec: string;
  highMem: boolean;
}

export function defaultsToForm(d: ColabDefaultsView): FormTextState {
  return {
    maxRuntimeMin: d.maxRuntimeSec !== null ? String(d.maxRuntimeSec / 60) : '',
    idleTimeoutMin: d.idleTimeoutSec !== null ? String(d.idleTimeoutSec / 60) : '',
    maxSpendCu: d.maxSpendCu !== null ? String(d.maxSpendCu) : '',
    minBalanceCu: d.minBalanceCu !== null ? String(d.minBalanceCu) : '',
    maxConcurrentSessions: String(d.maxConcurrentSessions),
    winddownGraceSec: String(d.winddownGraceSec),
    accelerator: d.accelerator,
    minVramMib: String(d.minVramMib),
    onExhausted: d.onExhausted,
    maxAttempts: String(d.maxAttempts),
    retryDelaySec: String(d.retryDelaySec),
    maxWaitMin: String(d.maxWaitSec / 60),
    usagePollActiveSec: String(d.usagePollActiveSec),
    usagePollIdleSec: String(d.usagePollIdleSec),
    highMem: d.highMem,
  };
}

export const limitFields = ['maxRuntimeMin', 'idleTimeoutMin', 'maxSpendCu', 'minBalanceCu'] as const;
export type LimitField = (typeof limitFields)[number];
export type EnabledLimits = Record<LimitField, boolean>;
export type FieldErrors = Partial<Record<keyof FormTextState, string>>;
export function enabledLimits(d: ColabDefaultsView): EnabledLimits {
  return {
    maxRuntimeMin: d.maxRuntimeSec !== null, idleTimeoutMin: d.idleTimeoutSec !== null,
    maxSpendCu: d.maxSpendCu !== null, minBalanceCu: d.minBalanceCu !== null,
  };
}

export function validateGuardForm(form: FormTextState, enabled: EnabledLimits): { errors: FieldErrors; payload: ColabDefaultsView } {
  const errors: FieldErrors = {};
  function parse(key: keyof FormTextState, min: number, max: number, factor = 1, integer = true) {
    const raw = String(form[key]).trim();
    const n = Number(raw);
    const scaled = n * factor;
    const integerSeconds = Math.round(scaled);
    if (!raw || !Number.isFinite(n) || n < min || n > max || (integer && Math.abs(scaled - integerSeconds) > 1e-8)) {
      errors[key] = '请输入 ' + min + '–' + max + ' 之间的有效数值';
    }
    return integer ? integerSeconds : scaled;
  }
  function limit(key: LimitField, min: number, max: number, factor = 1) {
    return enabled[key] ? parse(key, min, max, factor, factor === 60) : null;
  }
  const payload: ColabDefaultsView = {
    maxRuntimeSec: limit('maxRuntimeMin', 5, 1440, 60),
    idleTimeoutSec: limit('idleTimeoutMin', 5, 720, 60),
    maxSpendCu: limit('maxSpendCu', 0.1, 10_000),
    minBalanceCu: limit('minBalanceCu', 0, 10_000),
    maxConcurrentSessions: parse('maxConcurrentSessions', 1, 8),
    winddownGraceSec: parse('winddownGraceSec', 30, 1800),
    accelerator: form.accelerator,
    minVramMib: parse('minVramMib', 0, 200_000),
    onExhausted: form.onExhausted,
    maxAttempts: parse('maxAttempts', 1, 20),
    retryDelaySec: parse('retryDelaySec', 5, 300),
    maxWaitSec: parse('maxWaitMin', 1, 120, 60),
    usagePollActiveSec: parse('usagePollActiveSec', 15, 300),
    usagePollIdleSec: parse('usagePollIdleSec', 60, 1800),
    highMem: form.highMem,
  };
  return { errors, payload };
}
