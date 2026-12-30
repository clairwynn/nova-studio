import { VALID_GPU_TIERS } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { assertOptionalHealthPath, isValidAccountId, isValidSessionName } from './validators.js';

const text = z.string().trim().min(1);
export const accountId = text.refine(isValidAccountId, '账号标识无效');
export const sessionName = text.refine(isValidSessionName, '会话名无效');
const numeric = z.union([z.number(), z.string().trim().regex(/^[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)$/)]).transform(Number);
function integer(min: number, max: number) {
  return numeric.pipe(z.number().int().min(min).max(max));
}
const port = integer(1, 65535);
const seconds = integer(300, 86_400);

export const emptyWrite = z.object({}).strict();
export const accountWrite = z.object({ accountId }).strict();
export const provisionCancelWrite = z.object({ taskId: text.max(128) }).strict();
export const installWrite = z.object({ method: z.enum(['uv', 'uv_install', 'pip_user']).default('uv') }).strict();
export const oauthOptions = z.object({ forceReplaceUnadopted: z.boolean().optional(), expectedAccountId: accountId.optional() }).strict();
export const accountAlias = z.object({ accountId, alias: z.string().trim().max(50).nullable() }).strict();
export const oauthCode = z.object({ code: text.max(8192) }).strict();

const target = z.object({
  sessionName: text.max(256).optional(),
  endpoint: text.max(256).optional(),
  accountId: accountId.nullish().transform((v) => v ?? undefined),
}).strict();
const identified = (row: { sessionName?: string; endpoint?: string }) => Boolean(row.sessionName || row.endpoint);
export const targetWrite = target.refine(identified, '缺少会话标识');
export const extendWrite = target.extend({ bySec: seconds.nullish().transform((v) => v ?? undefined) }).refine(identified, '缺少会话标识');
export const autoStopWrite = target.extend({ inSec: seconds }).refine(identified, '缺少会话标识');

export const forwardWrite = z.object({
  sessionName, accountId: accountId.nullish().transform((v) => v ?? undefined),
  remotePort: port, localPort: z.union([port, z.literal('')]).nullish().transform((v) => v || undefined),
  healthPath: z.string().nullish().refine((v) => {
    try { assertOptionalHealthPath(v); return true; } catch { return false; }
  }, '探活路径无效').transform(assertOptionalHealthPath),
}).strict();
export const closeForwardWrite = z.object({ localPort: port }).strict();
export const execWrite = z.object({
  sessionName, accountId: accountId.nullish().transform((v) => v ?? undefined),
  requestId: z.string().uuid().optional(),
  language: z.enum(['python', 'bash']).default('bash'), code: z.string().max(256_000).refine((v) => v.trim().length > 0),
  timeoutSec: z.union([integer(15, 600), z.literal('')]).nullish().transform((v) => v || 120),
}).strict();
export const execCancelWrite = z.object({ runId: text.max(128) }).strict();

export const defaultsWrite = z.object({
  maxRuntimeSec: z.number().int().min(300).max(86_400).nullable(),
  idleTimeoutSec: z.number().int().min(300).max(43_200).nullable(),
  maxSpendCu: z.number().finite().min(0.1).max(10_000).nullable(),
  minBalanceCu: z.number().finite().min(0).max(10_000).nullable(),
  maxConcurrentSessions: z.number().int().min(1).max(8),
  maxAttempts: z.number().int().min(1).max(20),
  retryDelaySec: z.number().int().min(5).max(300),
  maxWaitSec: z.number().int().min(60).max(7200),
  onExhausted: z.enum(['stop_and_fail', 'keep_last']),
  usagePollActiveSec: z.number().int().min(15).max(300),
  usagePollIdleSec: z.number().int().min(60).max(1800),
  accelerator: z.enum(VALID_GPU_TIERS),
  highMem: z.boolean(),
  minVramMib: z.number().int().min(0).max(200_000),
  winddownGraceSec: z.number().int().min(30).max(1800),
}).partial().strict();

export function invalidWrite(error = '请求参数无效') {
  return { status: 400, body: { ok: false, error } };
}
