import { z } from 'zod';
import { StorageFavoriteIdSchema, StorageFavoriteIdentitySchema } from '@stelaxis/plugin-sdk';
import {
  ComfyLaunchRequestSchema,
  ComfyPresetSchema,
  type ComfyLaunchRequest,
  type ComfyPreset,
} from './comfyPresets.js';
import {
  INVALID_BODY_ERROR,
  INVALID_RUN_ID_ERROR,
  INVALID_STOP_SESSION_ERROR,
  isPlainObject,
  type ParsedTargetRunId,
} from './comfyTargetGuard.js';
import { Choices } from './launchPlan.js';

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const SAFE_DELIVERY_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;

const PlainObjectSchema = z.custom<Record<string, unknown>>(
  (val): val is Record<string, unknown> => isPlainObject(val),
  { message: INVALID_BODY_ERROR },
);

const TargetRunIdSchema = z
  .string({ invalid_type_error: INVALID_RUN_ID_ERROR })
  .min(1, INVALID_RUN_ID_ERROR)
  .refine((val) => val.trim() === val && !CONTROL_CHAR_RE.test(val), INVALID_RUN_ID_ERROR);

export const ControlRequestBodySchema = PlainObjectSchema
  .pipe(z.object({ runId: TargetRunIdSchema.optional() }).passthrough())
  .optional()
  .transform((val): { body: Record<string, unknown>; target: Extract<ParsedTargetRunId, { ok: true }> } => {
    const body = val ?? {};
    const runId = typeof body.runId === 'string' ? body.runId : undefined;
    const target: Extract<ParsedTargetRunId, { ok: true }> = runId !== undefined
      ? { ok: true, kind: 'explicit', runId }
      : { ok: true, kind: 'omitted', runId: undefined };
    return { body, target };
  });

export const StopOptionsBodySchema = PlainObjectSchema
  .pipe(
    z.object({
      runId: TargetRunIdSchema.optional(),
      stopSession: z.boolean({ invalid_type_error: INVALID_STOP_SESSION_ERROR }).optional(),
    }).passthrough(),
  )
  .optional()
  .transform((val): { target: Extract<ParsedTargetRunId, { ok: true }>; stopSession: boolean } => {
    const body = val ?? {};
    const runId = typeof body.runId === 'string' ? body.runId : undefined;
    const target: Extract<ParsedTargetRunId, { ok: true }> = runId !== undefined
      ? { ok: true, kind: 'explicit', runId }
      : { ok: true, kind: 'omitted', runId: undefined };
    return { target, stopSession: body.stopSession === true };
  });

const DeliverySelectionZodSchema = z
  .object(
    {
      runId: z
        .string({ invalid_type_error: '交付权重标识无效' })
        .regex(SAFE_DELIVERY_ID, '交付权重标识无效')
        .refine((s) => !s.includes('..'), '交付权重标识无效'),
      index: z
        .number({ invalid_type_error: '交付权重标识无效' })
        .int('交付权重标识无效')
        .min(0, '交付权重标识无效')
        .max(4095, '交付权重标识无效')
        .optional(),
    },
    { invalid_type_error: '交付权重标识无效' },
  )
  .strict('交付权重标识无效');

const StorageFavoriteIdZod = z.unknown().transform((val, ctx): string => {
  const res = StorageFavoriteIdSchema.safeParse(val);
  if (!res.success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '模型收藏标识无效' });
    return z.NEVER;
  }
  return res.data;
});

const StorageFavoriteIdentityZod = z.unknown().transform((val, ctx): string => {
  const res = StorageFavoriteIdentitySchema.safeParse(val);
  if (!res.success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '模型收藏身份无效' });
    return z.NEVER;
  }
  return res.data;
});

export const ComfyLinkedSelectionBodySchema = z
  .custom<Record<string, unknown>>(
    (val): val is Record<string, unknown> => Boolean(val && typeof val === 'object' && !Array.isArray(val)),
    { message: '选择请求必须为 JSON 对象' },
  )
  .pipe(
    z.object({
      deliverySelection: DeliverySelectionZodSchema.optional(),
      storageFavorite: StorageFavoriteIdZod.optional(),
      storageFavoriteIdentity: StorageFavoriteIdentityZod.optional(),
    }).passthrough(),
  )
  .refine((val) => !val.storageFavoriteIdentity || Boolean(val.storageFavorite), { message: '模型收藏身份无效' });

export const ComfyPresetBodySchema = z
  .custom<Record<string, unknown>>(
    (val): val is Record<string, unknown> => Boolean(val && typeof val === 'object' && !Array.isArray(val)),
    { message: '预设对象格式无效' },
  )
  .transform((val, ctx): ComfyPreset => {
    const parsed = ComfyPresetSchema.safeParse(val);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
      }
      return z.NEVER;
    }
    return parsed.data;
  });

export const FleetLaunchBodySchema = z
  .custom<Record<string, unknown>>(
    (val): val is Record<string, unknown> => Boolean(val && typeof val === 'object' && !Array.isArray(val)),
    { message: '启动请求必须为 JSON 对象' },
  )
  .optional()
  .transform((val, ctx): ComfyLaunchRequest & z.output<typeof Choices> => {
    const input = val ?? {};
    const parsed = ComfyLaunchRequestSchema.safeParse(input);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
      }
      return z.NEVER;
    }
    const flags = Choices.safeParse(input);
    if (!flags.success) {
      for (const issue of flags.error.issues) ctx.addIssue(issue);
      return z.NEVER;
    }
    return { ...parsed.data, ...flags.data };
  });
