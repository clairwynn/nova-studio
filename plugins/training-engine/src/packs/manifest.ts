import {
  ModelAssetRoleSchema, ModelAssetSourceTypeSchema, VALID_GPU_TIERS,
  type ModelPackAsset, type ModelPackMeta,
} from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { configTree, count, nonnegative, positive, safeSource } from '../config/fields.js';
import { validatePackOptions } from './manifestOptions.js';
import { parseRawConfig } from '../config/rawCodec.js';
import {
  BUILTIN_IDS, checkedText, isSafeRelative, MAX_MANIFEST_BYTES, PackError, PackIdSchema, verifyGitRef,
} from './packSecurity.js';

const component = z.enum(['tokenizer','t5_tokenizer','scheduler','text_conditioner','llm_adapter']);
export const PackAssetSpecSchema = z.object({
  role: z.union([ModelAssetRoleSchema,component]),
  label: z.string().trim().min(1).max(120).optional(),
  expectedFilename: z.string().refine(isSafeRelative).optional(),
  architecture: z.string().trim().min(1).max(120).regex(/^[^\p{Cc}]+$/u).optional(),
  precision: z.enum(['bf16','fp16','fp8','fp32','gguf','mixed','unknown']).default('unknown'),
  required: z.boolean().default(true),
  mirrorUrl: z.string().max(2048).url().refine(value=>value.startsWith('https://')&&safeSource(value)&&!/[?#]/.test(value)).optional(),
  sourceType: ModelAssetSourceTypeSchema,
  repoOrUrl: z.string().min(1).max(2048),
  requiresAuth: z.boolean().default(false),
  approxBytes: count.optional(),
  revision: z.string().refine(verifyGitRef).optional(),
  filename: z.string().refine(isSafeRelative).optional(),
  targetSubdir: z.union([z.literal(''), z.string().refine(isSafeRelative)]).optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
}).strict().refine((asset) => {
  const text = asset.repoOrUrl;
  if (asset.sourceType === 'local_path') return isSafeRelative(text);
  if (/^https:\/\//i.test(text)) return safeSource(text) && !/[?#\s]/.test(text);
  if (asset.sourceType === 'civitai') return /^\d+$/.test(text);
  return asset.sourceType !== 'direct_url' && /^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(text) && isSafeRelative(text);
}, '模型资产来源无效').transform((asset):ModelPackAsset=>{
  const detail=component.safeParse(asset.role);
  return {...asset,role:detail.success?'auxiliary':ModelAssetRoleSchema.parse(asset.role),
    ...(detail.success?{componentRole:detail.data}:{}),
    expectedFilename:asset.expectedFilename??asset.filename,precision:asset.precision??'unknown',required:asset.required??true};
});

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
  family: z.string().regex(/^[a-z][a-z0-9_]{1,47}$/).refine(name=>!['constructor','prototype'].includes(name)),
  execution: z.enum(['catalog','declarative','adapter']).optional(),
  adapterFamily: z.enum(BUILTIN_IDS).optional(),
  version: z.string().max(100).regex(version),
  modality: z.enum(['image','video','edit']),
  datasetAdapter: z.literal('media-v1').optional(),
  alignment: z.number().int().min(1).max(1024).optional(),
  variants: z.array(z.object({id:PackIdSchema,label:z.string().max(100).optional(),
    description:z.string().max(600).optional()}).strict()).max(64)
    .refine(rows=>new Set(rows.map(row=>row.id)).size===rows.length).optional(),
  templateFile: z.string().refine(file=>isSafeRelative(file)&&file.endsWith('.json')&&file!=='pack.json').optional(),
  defaultHardware: z.enum(VALID_GPU_TIERS),
  dominantResolution: z.number().int().positive().safe(),
  vram: vramSchema,
  assets: z.array(PackAssetSpecSchema).min(1).max(256),
  defaults: z.record(z.unknown()),
  optionsSchema: z.record(z.unknown()),
  estimatedSecPerStepL4: positive.nullable(),
  entryModule: z.enum(['adapter', 'adapter.py']).default('adapter.py'),
}).strict());

export function parsePackManifest(raw: unknown): ModelPackMeta {
  try {
    const value = raw instanceof Uint8Array ? checkedText(raw) : raw;
    const parsed = typeof value === 'string' ? parseRawConfig(value, 'json') : value;
    const result = ModelPackManifestSchema.parse(parsed);
    if (result.datasetAdapter && (result.execution !== 'adapter' || result.modality === 'image' ||
        result.adapterFamily || BUILTIN_IDS.some(id => id === result.id || id === result.family))) {
      throw new Error('media-v1 requires an independent adapter');
    }
    validatePackOptions(result.optionsSchema,result.defaults);
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_MANIFEST_BYTES) throw new Error('size');
    return result;
  } catch {
    throw new PackError('PACK_MANIFEST_INVALID', 'pack.json 模型元数据或选项默认值无效');
  }
}
