import { z } from 'zod';
import { StorageFavoriteIdSchema, StorageFavoriteIdentitySchema } from '@stelaxis/plugin-sdk';
import { PackIdSchema, PackError } from '../packs/packSecurity.js';

const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const segment = z.string().min(1).max(240).refine((value) =>
  !value.startsWith('.') && !/[ .]$/.test(value) && !/[\\/:*?"<>|\p{Cc}\p{Cs}\x60%#]/u.test(value) &&
  !reserved.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value));
export const filePath = z.string().max(512).refine((value) =>
  value.split('/').every((part) => segment.safeParse(part).success));
export const baseName = segment;
export const revision = z.string().min(1).max(160).regex(/^[a-z0-9_][a-z0-9/_.-]*$/i)
  .refine((value) => !value.includes('..') && value.split('/').every((part) => segment.safeParse(part).success));
export const repo = z.string().min(1).max(180).regex(/^[a-z0-9_][a-z0-9_.-]*(?:\/[a-z0-9_][a-z0-9_.-]*)*$/i);
export const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const bytes = z.number().int().safe().positive();
export const proofId = z.string().uuid();
export const family = z.string().regex(/^[a-z][a-z0-9_]{1,47}$/)
  .refine((name) => !['constructor', 'prototype'].includes(name));
export const variant = PackIdSchema;
export const derivative = z.enum(['original', 'finetune', 'merge']);
export const host = z.enum(['hf', 'modelscope', 'civitai']);
export const componentRole = z.enum([
  'transformer', 'text_encoder', 'vae', 'text_conditioner', 'tokenizer', 't5_tokenizer', 'scheduler',
]);
const roles = z.enum([...componentRole.options, 'repo', 'unet', 'llm_adapter']);
export type ComponentRole = z.infer<typeof componentRole>;
export type Role = z.infer<typeof roles>;
export type Family = z.infer<typeof family>;
export type Host = z.infer<typeof host>;

export function canonical(role: Role): ComponentRole | 'repo' {
  if (role === 'unet') return 'transformer';
  if (role === 'llm_adapter') return 'text_conditioner';
  return role;
}

const identifiers = z.object({
  source: host, repo, revision, requiresAuth: z.boolean(),
});
export const favoriteRef = z.object({
  id: StorageFavoriteIdSchema, identity: StorageFavoriteIdentitySchema,
}).strict();
export const catalogChoice = identifiers.extend({
  kind: z.literal('catalog_file'), filename: filePath,
  fileId: z.string().regex(/^\d{1,24}$/).optional(),
  requiresAuth: z.boolean().optional(),
}).strict();
const choice = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('declared_repo') }).strict(),
  favoriteRef.extend({ kind: z.literal('storage_favorite') }).strict(),
  catalogChoice,
]);
const sources = z.record(z.string(), choice).superRefine((value, context) => {
  const parsed = Object.keys(value).map((key) => roles.safeParse(key));
  if (parsed.some((role) => !role.success)) {
    context.addIssue({ code: 'custom', message: '云端模型组件角色无效' });
    return;
  }
  const unique = new Set(parsed.flatMap((role) => role.success ? [canonical(role.data)] : []));
  if (unique.size !== parsed.length || Number(unique.has('repo')) + Number(unique.has('transformer')) !== 1) {
    context.addIssue({ code: 'custom', message: '请选择唯一的云端底模，组件角色不可重复' });
  }
  if (value.repo?.kind === 'catalog_file') {
    context.addIssue({ code: 'custom', message: '单文件请选择主干组件' });
  }
});
export const confirmation = z.object({
  modelPackId: PackIdSchema, accepted: z.literal(true), variant, derivative, sources,
}).strict();
export const proofLookup = z.object({ proofId, modelPackId: PackIdSchema }).strict();
export type CloudConfirmation = z.infer<typeof confirmation>;
export type Choice = z.infer<typeof choice>;
export type FavoriteRef = z.infer<typeof favoriteRef>;
export type CatalogQuery = z.infer<typeof identifiers>;

export function rejected(code: string, message: string, status = 422): never {
  throw new PackError(code, message, status);
}
