import {
  ModelAssetRoleSchema, ModelAssetSourceTypeSchema, VALID_GPU_TIERS,
  type ModelPackAsset, type ModelPackMeta,
} from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { configTree, count, nonnegative, positive, safeSource } from '../config/fields.js';
import { parseRawConfig } from '../config/rawCodec.js';
import {
  BUILTIN_IDS, checkedText, isSafeRelative, MAX_MANIFEST_BYTES, PackError, PackIdSchema, verifyGitRef,
} from './packSecurity.js';

const assetSchema = z.object({
  role: ModelAssetRoleSchema,
  sourceType: ModelAssetSourceTypeSchema,
  repoOrUrl: z.string().min(1).max(2048),
  requiresAuth: z.boolean(),
  approxBytes: count.optional(),
  revision: z.string().refine(verifyGitRef).optional(),
  filename: z.string().refine(isSafeRelative).optional(),
  targetSubdir: z.union([z.literal(''), z.string().refine(isSafeRelative)]).optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
}).strict().refine((asset: ModelPackAsset) => {
  const text = asset.repoOrUrl;
  if (asset.sourceType === 'local_path') return isSafeRelative(text);
  if (/^https:\/\//i.test(text)) return safeSource(text) && !/[?#\s]/.test(text);
  if (asset.sourceType === 'civitai') return /^\d+$/.test(text);
  return asset.sourceType !== 'direct_url' && /^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(text) && isSafeRelative(text);
}, '模型资产来源无效');

const vramSchema = z.object({
  baseModelGb: positive,
  quantizedModelGb: positive,
  teOffloadSavingGb: nonnegative,
  perBatch1024Gb: nonnegative,
  rank32OverheadGb: nonnegative,
  minVramGb: positive,
  targetVramGb: positive,
}).strict().refine((vram) => vram.minVramGb <= vram.targetVramGb, '显存范围无效');

const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\w-]+(?:\.[\w-]+)*)?(?:\+[\w-]+(?:\.[\w-]+)*)?$/u;

// A manifest cannot attest that it is built in or previously approved.
export const ModelPackManifestSchema = configTree.pipe(z.object({
  id: PackIdSchema,
  name: z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/),
  family: z.enum(BUILTIN_IDS),
  version: z.string().max(100).regex(version),
  modality: z.literal('image'),
  defaultHardware: z.enum(VALID_GPU_TIERS),
  dominantResolution: z.number().int().positive().safe(),
  vram: vramSchema,
  assets: z.array(assetSchema).min(1).max(256),
  defaults: z.record(z.unknown()),
  optionsSchema: z.record(z.unknown()),
  estimatedSecPerStepL4: positive.nullable(),
  entryModule: z.enum(['adapter', 'adapter.py']),
}).strict());

export function parsePackManifest(raw: unknown): ModelPackMeta {
  try {
    const value = raw instanceof Uint8Array ? checkedText(raw) : raw;
    const parsed = typeof value === 'string' ? parseRawConfig(value, 'json') : value;
    const result = ModelPackManifestSchema.parse(parsed);
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_MANIFEST_BYTES) throw new Error('size');
    return result;
  } catch {
    throw new PackError('PACK_MANIFEST_INVALID', 'pack.json 格式、模型家族或必要字段无效');
  }
}
