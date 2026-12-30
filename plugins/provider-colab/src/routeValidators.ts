import { VALID_GPU_TIERS } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import type { AutoSelectAccountOptions } from './driverPool.js';
import type { ColabAcquireRequest } from './provisionerGuards.js';
import {
  assertAccountId,
  isValidAccountId,
  normalizeExpectedAccountId,
  parseFiniteNumber,
  parseValidGpuTier,
} from './validators.js';

const startFields = z.object({
  sessionName: z.string().optional(), reuseSession: z.string().optional(), labelPrefix: z.string().optional(),
  highMem: z.boolean().optional(), autoRetry: z.boolean().optional(), autoSwitchAccount: z.boolean().optional(),
  onExhausted: z.enum(['keep_last', 'stop_and_fail']).optional(),
}).passthrough();
const numericInput = z.union([z.number().finite(), z.string().trim().regex(/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/)]);

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function optionalAccountId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  return assertAccountId(raw);
}

function asPlainObject(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  const result = z.record(z.unknown()).safeParse(raw);
  if (!result.success) throw new Error('请求体必须是 JSON 对象');
  return result.data;
}

function optionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') {
    throw new Error(`${key} 必须是布尔值`);
  }
  return val;
}

export function parseAutoSelectPayload(raw: unknown): AutoSelectAccountOptions {
  const obj = asPlainObject(raw);
  let tier: AutoSelectAccountOptions['tier'];
  if (obj.tier !== undefined && obj.tier !== null && obj.tier !== '') {
    const parsedTier = parseValidGpuTier(obj.tier);
    if (!parsedTier) throw new Error('无效的目标显卡档位 tier');
    tier = parsedTier;
  }

  let minBalanceCu: number | undefined;
  if (obj.minBalanceCu !== undefined && obj.minBalanceCu !== null) {
    if (typeof obj.minBalanceCu !== 'number') {
      throw new Error('minBalanceCu 必须是有效数字');
    }
    minBalanceCu = parseFiniteNumber(obj.minBalanceCu, { min: 0, max: 10_000, label: '保底余额(CU)' });
  }

  let preferredAccountId: string | undefined;
  if (obj.preferredAccountId !== undefined && obj.preferredAccountId !== null && obj.preferredAccountId !== '') {
    if (!isValidAccountId(obj.preferredAccountId)) {
      throw new Error('无效的 preferredAccountId');
    }
    preferredAccountId = obj.preferredAccountId;
  }

  return {
    tier,
    minBalanceCu,
    preferredAccountId,
    stickyPreferred: optionalBoolean(obj, 'stickyPreferred'),
    dryRun: optionalBoolean(obj, 'dryRun'),
    allowCloseTunnels: optionalBoolean(obj, 'allowCloseTunnels'),
  };
}

export function parseStartSessionPayload(rawInput: unknown): ColabAcquireRequest {
  const raw = startFields.parse(asPlainObject(rawInput));
  const hardware = parseValidGpuTier(raw.hardware);
  if (!hardware) {
    throw new Error('无效的目标显卡档位');
  }

  const optNum = (key: string, min: number, max: number, integer: boolean, label: string): number | null | undefined => {
    const v = raw[key];
    if (v === undefined) return undefined;
    if (v === null) return null;
    return parseFiniteNumber(numericInput.parse(v), { min, max, integer, label });
  };
  const optInt = (key: string, min: number, max: number, label: string): number | undefined => {
    const v = raw[key];
    if (v === undefined || v === null) return undefined;
    return parseFiniteNumber(numericInput.parse(v), { min, max, integer: true, label });
  };

  const sessionName = typeof raw.sessionName === 'string' && raw.sessionName.trim() ? raw.sessionName.trim() : undefined;
  const reuseSession = typeof raw.reuseSession === 'string' && raw.reuseSession.trim() ? raw.reuseSession.trim() : undefined;
  const labelPrefix = typeof raw.labelPrefix === 'string' && raw.labelPrefix.trim() ? raw.labelPrefix.trim().slice(0, 24) : undefined;
  const onExhausted =
    raw.onExhausted === 'keep_last' ? 'keep_last' : raw.onExhausted === 'stop_and_fail' ? 'stop_and_fail' : undefined;

  let preferredAccountId: string | undefined;
  if (raw.preferredAccountId !== undefined && raw.preferredAccountId !== null && raw.preferredAccountId !== '') {
    if (!isValidAccountId(raw.preferredAccountId)) {
      throw new Error('无效的 preferredAccountId');
    }
    preferredAccountId = raw.preferredAccountId;
  }

  let idempotencyKey: string | undefined;
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null && raw.idempotencyKey !== '') {
    if (typeof raw.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(raw.idempotencyKey.trim())) {
      throw new Error('无效的 idempotencyKey（仅允许 1-64 位字母、数字、._:-）');
    }
    idempotencyKey = raw.idempotencyKey.trim();
  }

  return {
    hardware,
    sessionName,
    reuseSession,
    labelPrefix,
    highMem: optionalBoolean(raw, 'highMem'),
    autoRetry: optionalBoolean(raw, 'autoRetry'),
    fallbackTiers: z.array(z.enum(VALID_GPU_TIERS)).max(4).optional().parse(raw.fallbackTiers),
    estimatedCu: z.number().finite().min(0).max(10_000).optional().parse(raw.estimatedCu),
    autoSwitchAccount: optionalBoolean(raw, 'autoSwitchAccount'),
    expectedAccountId: normalizeExpectedAccountId(raw.expectedAccountId),
    preferredAccountId,
    idempotencyKey,
    minVramMib: optInt('minVramMib', 0, 200_000, '最小显存门槛(MiB)'),
    maxRuntimeSec: optNum('maxRuntimeSec', 300, 86_400, true, '最大运行时长(秒)'),
    idleTimeoutSec: optNum('idleTimeoutSec', 300, 43_200, true, '空闲自停时长(秒)'),
    maxSpendCu: optNum('maxSpendCu', 0.1, 10_000, false, '单次 CU 上限'),
    minBalanceCu: optNum('minBalanceCu', 0, 10_000, false, '账号保底余额'),
    maxAttempts: optInt('maxAttempts', 1, 20, '最大重试次数'),
    retryIntervalSec: optInt('retryIntervalSec', 5, 300, '排队重试间隔(秒)'),
    maxWaitSec: optInt('maxWaitSec', 60, 7200, '最长等待时长(秒)'),
    onExhausted,
  };
}
