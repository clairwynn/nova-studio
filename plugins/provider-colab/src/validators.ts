import { VALID_GPU_TIERS, type GpuTier } from '@stelaxis/plugin-sdk';

export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export const HEALTH_PATH_RE = /^\/(?!\/)[^\s]*$/;

export function isValidAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_RE.test(value);
}

export function normalizeExpectedAccountId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!isValidAccountId(value)) throw new Error('核准算力账号标识无效，已拒绝开卡');
  return value;
}

export function assertAccountId(value: unknown): string {
  if (!isValidAccountId(value)) {
    throw new Error(`无效的账号 ID：${String(value ?? '')}`);
  }
  return value;
}

export function isValidSessionName(value: unknown): value is string {
  return typeof value === 'string' && SESSION_NAME_RE.test(value);
}

export function isValidHealthPath(value: unknown): value is string {
  return typeof value === 'string' && HEALTH_PATH_RE.test(value);
}

export function assertOptionalHealthPath(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('healthPath 必须是字符串');
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!HEALTH_PATH_RE.test(trimmed)) {
    throw new Error('healthPath 必须以单个 / 开头且不能包含空白字符');
  }
  return trimmed;
}

export function parseValidGpuTier(value: unknown): GpuTier | null {
  if (typeof value !== 'string') return null;
  return (VALID_GPU_TIERS as readonly string[]).includes(value) ? (value as GpuTier) : null;
}

export function parseFiniteNumber(
  value: unknown,
  opts: { min?: number; max?: number; integer?: boolean; label: string },
): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`${opts.label} 必须是有效数字`);
  }
  if (opts.integer && !Number.isInteger(n)) {
    throw new Error(`${opts.label} 必须是整数`);
  }
  if (opts.min !== undefined && n < opts.min) {
    throw new Error(`${opts.label} 不能小于 ${opts.min}`);
  }
  if (opts.max !== undefined && n > opts.max) {
    throw new Error(`${opts.label} 不能大于 ${opts.max}`);
  }
  return n;
}
