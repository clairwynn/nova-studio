import {hubLocation} from './hubLocation.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import { ModelAssetRoleSchema, type CachedModelEntry, type ModelAssetSource } from '@stelaxis/plugin-sdk';
import { CloudSourceTypeSchema, DEFAULT_REMOTE_CACHE_DIR, type CloudSourceType } from './types.js';
import {
  SourceValidationError,
  validateHttpUrl,
  validateRevision,
  validateSafeRelPath,
} from './urlGuard.js';

export { DEFAULT_REMOTE_CACHE_DIR };
export const CACHE_SCHEMA_VERSION = 1 as const;
export const CACHE_INDEX_FILENAME = 'index.json';
export const CACHE_MODELS_DIRNAME = 'models';
export const CACHE_COMPLETE_FILENAME = '.complete.json';
export const CACHE_KEY_RE = /^[0-9a-f]{64}$/;

export const MODEL_WEIGHT_EXTENSIONS = [
  '.safetensors', '.ckpt', '.pt', '.pth', '.bin', '.gguf', '.ggml', '.onnx', '.onnx_data',
  '.sft', '.msgpack', '.h5', '.hdf5', '.pkl', '.pickle', '.pb', '.model', '.ot', '.npz', '.npy',
] as const;
export const CACHE_SKIP_NAMES = new Set(['metadata.json', 'repo_metadata.json', '.gitattributes', '.gitignore', '.ds_store']);
export const CACHE_SKIP_EXTS = ['.lock', '.tmp', '.part', '.metadata'] as const;

const SAFE_UNIX_CACHE_DIR_RE = /^\/[A-Za-z0-9._@+/-]+$/;
const CIVITAI_ID_RE = /^(?:civitai:)?(\d{1,12})$/i;
const SECRET_PARAM_RE = /^(?:token|api_?key|access_token|secret)$/i;

const nullToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((val) => (val === null ? undefined : val), schema);
const nullishToEmpty = z.preprocess((val) => (val === null || val === undefined ? '' : val), z.string().max(512));

export class CacheValidationError extends SourceValidationError {
  constructor(message: string) { super(message); this.name = 'CacheValidationError'; }
}

export const CacheKeySchema = z.string().regex(CACHE_KEY_RE, '缓存键必须为 64 位小写十六进制 SHA-256');
export const CacheSha256Schema = z.string().regex(CACHE_KEY_RE, 'SHA-256 必须为 64 位小写十六进制');
export const CacheEntryModeSchema = z.enum(['file', 'repo']);
export type CacheEntryMode = z.infer<typeof CacheEntryModeSchema>;

export const CacheFileRecordSchema = z.object({
  relPath: z.string().min(1).max(512),
  bytes: z.number().int().nonnegative(),
  sha256: CacheSha256Schema,
});
export type CacheFileRecord = z.infer<typeof CacheFileRecordSchema>;

const CacheMetaBaseFields = {
  sourceType: CloudSourceTypeSchema,
  repoOrUrl: z.string().trim().min(1).max(1024),
  revision: z.string().trim().min(1).max(128),
  filename: nullishToEmpty,
  mode: CacheEntryModeSchema,
  role:ModelAssetRoleSchema.optional(),targetSubdir:z.string().max(256).optional(),requiresAuth:z.boolean().optional(),
  name: nullToUndefined(z.string().trim().min(1).max(120).optional()),
  sha256: nullToUndefined(CacheSha256Schema.optional()),
  updatedAt: z.number().int().nonnegative(),
  lastHitAt: nullToUndefined(z.number().int().nonnegative().optional()),
};

export const CacheCompleteMarkerSchema = z.object({
  version: z.literal(CACHE_SCHEMA_VERSION),
  cacheKey: CacheKeySchema,
  ...CacheMetaBaseFields,
  bytes: z.number().int().positive(),
  files: z.array(CacheFileRecordSchema).min(1),
  sourceStamp: nullToUndefined(z.string().max(128).optional()),
  ts: z.number().int().nonnegative(),
});
export type CacheCompleteMarker = z.infer<typeof CacheCompleteMarkerSchema>;

export const CacheIndexRecordSchema = z.object({
  key: CacheKeySchema,
  ...CacheMetaBaseFields,
  sizeBytes: z.number().int().nonnegative(),
  location: z.string().trim().min(1).max(1024),
  fileCount: z.number().int().nonnegative(),
});
export type CacheIndexRecord = z.infer<typeof CacheIndexRecordSchema>;

export const CacheIndexFileSchema = z.object({
  version: z.literal(CACHE_SCHEMA_VERSION),
  updatedAt: z.number().int().nonnegative(),
  entries: z.record(CacheKeySchema, CacheIndexRecordSchema),
});
export type CacheIndexFile = z.infer<typeof CacheIndexFileSchema>;

export interface ModelCacheKeyInput {
  sourceType: ModelAssetSource['sourceType']; repoOrUrl: string; revision?: string; filename?: string;
}
export interface NormalizedModelCacheKeyInput {
  sourceType: CloudSourceType; repoOrUrl: string; revision: string; filename: string; canonical: string;
}
export interface CachedModelDetail extends CachedModelEntry {
  sourceType: CloudSourceType; revision: string; filename: string; mode: CacheEntryMode;
  role?:ModelAssetSource['role']; targetSubdir?:string; requiresAuth?:boolean;
  name: string; fileCount: number; valid: boolean; totalBytes: number;
  sha256?: string; lastHitAt?: number; error?: string;
}
export interface CacheVolumeSummary {
  cacheRoot: string; mounted: boolean; entries: CachedModelDetail[];
  totalBytes: number; entryCount: number; invalidCount: number; lastHitAt?: number;
}
export interface VerifyCacheEntryOptions { expectedSha256?: string; verifySha256?: boolean; }
export interface CacheVerificationResult {
  valid: boolean; cacheKey: string; entryDir: string; marker?: CacheCompleteMarker;
  totalBytes: number; fileCount: number; reason?: string;
}
export interface WriteCacheEntryInput {
  cacheRoot: string; keyInput: ModelCacheKeyInput; cacheKey?: string; mode: CacheEntryMode;
  sourcePath: string; entryFileRelPath?: string; name?: string; expectedSha256?: string; nowMs?: number; replaceExisting?: boolean;
  metadata?:Pick<ModelAssetSource,'role'|'targetSubdir'|'requiresAuth'>;
}
export interface WriteCacheEntryResult {
  written: boolean; preservedExisting: boolean; cacheKey: string; entryDir: string; marker: CacheCompleteMarker;
}
export interface ListCachedModelsOptions { includeInvalid?: boolean; verifySha256?: boolean; }

export const isValidCacheKey = (key: string): boolean => typeof key === 'string' && CACHE_KEY_RE.test(key);

export function assertValidCacheKey(key: string): string {
  if (!isValidCacheKey(key)) throw new CacheValidationError('无效的缓存键：必须为 64 位小写十六进制 SHA-256');
  return key;
}

export function isModelWeightFile(relPath: string): boolean {
  const base = relPath.trim().toLowerCase().split('/').pop() ?? '';
  if (!base || base.startsWith('.') || CACHE_SKIP_NAMES.has(base) || CACHE_SKIP_EXTS.some((ext) => base.endsWith(ext))) return false;
  return MODEL_WEIGHT_EXTENSIONS.some((ext) => base.endsWith(ext));
}
export function shouldSkipCacheMetaFile(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase();
  return !lower || lower.startsWith('.') || CACHE_SKIP_NAMES.has(lower) || CACHE_SKIP_EXTS.some((e) => lower.endsWith(e));
}
export function validateSafeCacheRelPath(relPath: string, label = '缓存文件路径'): string {
  const clean = validateSafeRelPath(relPath, label);
  if (!clean) throw new CacheValidationError(`${label}不能为空`);
  if (clean.split('/').some((seg) => seg.startsWith('.'))) throw new CacheValidationError(`${label}禁止包含隐藏文件或以点开头的路径片段`);
  return clean;
}
export function validateRemoteCacheDir(rawDir: string): string {
  const trimmed = rawDir.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '/' || !SAFE_UNIX_CACHE_DIR_RE.test(trimmed)) {
    throw new CacheValidationError(`云端缓存目录必须为合法的绝对路径（如 ${DEFAULT_REMOTE_CACHE_DIR}）`);
  }
  if (trimmed.split('/').some((seg) => seg === '..' || seg === '.' || seg.includes('..'))) {
    throw new CacheValidationError('云端缓存目录禁止包含路径穿越片段');
  }
  return trimmed.replace(/\/{2,}/g, '/');
}
const normalizeHttpCanonical = (rawUrl: string, label: string): URL => {
  const u = validateHttpUrl(rawUrl, label);
  u.hash = '';
  if (!u.search || u.search === '?') u.search = '';
  return u;
};

export function normalizeModelCacheKeyInput(input: ModelCacheKeyInput): NormalizedModelCacheKeyInput {
  const stParsed = CloudSourceTypeSchema.safeParse(typeof input.sourceType === 'string' ? input.sourceType.trim().toLowerCase() : '');
  if (!stParsed.success) throw new CacheValidationError('云端缓存仅支持 huggingface、modelscope、civitai 或 direct_url 模型源');
  const sourceType = stParsed.data;
  const rawRepo = typeof input.repoOrUrl === 'string' ? input.repoOrUrl.trim() : '';
  if (!rawRepo) throw new CacheValidationError('缓存键计算失败：repoOrUrl 不能为空');

  let repoOrUrl: string;
  if (sourceType === 'huggingface' || sourceType === 'modelscope') {
    const hub = hubLocation(input, sourceType);
    const filename = hub.filename ?? '';
    return {sourceType, ...hub, filename, canonical:[sourceType, hub.repoOrUrl, hub.revision, filename].join('|')};
  } else if (sourceType === 'civitai') {
    const idMatch = CIVITAI_ID_RE.exec(rawRepo);
    if (idMatch) {
      repoOrUrl = `https://civitai.com/api/download/models/${idMatch[1]!}`;
    } else {
      const url = normalizeHttpCanonical(rawRepo, 'Civitai 地址');
      const host = url.hostname.toLowerCase();
      if (url.protocol !== 'https:' || (host !== 'civitai.com' && !host.endsWith('.civitai.com'))) {
        throw new CacheValidationError('Civitai 地址必须为 https://civitai.com 域名');
      }
      if (Array.from(url.searchParams.keys()).some((k) => SECRET_PARAM_RE.test(k))) {
        throw new CacheValidationError('禁止在 Civitai URL 查询参数中明文携带 token 或密钥');
      }
      repoOrUrl = url.toString();
    }
  } else {
    repoOrUrl = normalizeHttpCanonical(rawRepo, '直链 URL').toString();
  }

  const revision = validateRevision(input.revision);
  const rawFilename = typeof input.filename === 'string' ? input.filename.trim() : '';
  const filename = rawFilename ? validateSafeRelPath(rawFilename, 'filename') : '';
  return { sourceType, repoOrUrl, revision, filename, canonical: `${sourceType}|${repoOrUrl}|${revision}|${filename}` };
}

export const computeModelCacheKey = (input: ModelCacheKeyInput): string =>
  crypto.createHash('sha256').update(normalizeModelCacheKeyInput(input).canonical, 'utf8').digest('hex');

export function deriveCacheDisplayName(
  input: Pick<NormalizedModelCacheKeyInput, 'sourceType' | 'repoOrUrl' | 'filename'>,
): string {
  if (input.filename) {
    const base = input.filename.split('/').pop() ?? input.filename;
    if (base) return `${input.repoOrUrl}/${base}`.slice(0, 120);
  }
  if (input.sourceType === 'direct_url' || input.sourceType === 'civitai') {
    try {
      const url = new URL(input.repoOrUrl);
      const leaf = url.pathname.split('/').filter(Boolean).pop();
      return (leaf ? `${url.hostname}/${leaf}` : url.hostname).slice(0, 120);
    } catch { return input.repoOrUrl.slice(0, 120); }
  }
  return input.repoOrUrl.slice(0, 120);
}

export function validateCacheMarkerData(
  marker: CacheCompleteMarker, cacheKey: string, expectedSha256?: string,
): string | null {
  if (marker.cacheKey !== cacheKey) return '缓存完成标记 cacheKey 与目录键不匹配';
  if (marker.mode === 'file' && marker.files.length !== 1) return '单文件缓存条目的 files 数量必须为 1';
  const seen = new Set<string>();
  let declaredBytes = 0;
  let weightFiles = 0;
  for (const f of marker.files) {
    if (seen.has(f.relPath)) return `缓存清单存在重复文件路径：${f.relPath}`;
    seen.add(f.relPath);
    try {
      if (validateSafeCacheRelPath(f.relPath, '缓存文件路径') !== f.relPath) return `缓存文件路径未规范化：${f.relPath}`;
    } catch (err) { return err instanceof Error ? err.message : '缓存文件路径非法'; }
    if (isModelWeightFile(f.relPath)) {
      if (f.bytes <= 0) return `缓存包含 0 字节权重文件：${f.relPath}`;
      weightFiles += 1;
    } else if (marker.mode === 'file' && f.bytes <= 0) return `缓存单文件为空（0 字节）：${f.relPath}`;
    declaredBytes += f.bytes;
  }
  if (weightFiles < 1 || declaredBytes <= 0) return '缓存缺少有效非空模型权重文件';
  if (declaredBytes !== marker.bytes) return '缓存总字节数与 .complete.json 声明不一致';
  if (marker.mode === 'file' && marker.sha256 !== undefined && marker.sha256 !== marker.files[0]!.sha256) {
    return '单文件缓存顶层 sha256 与文件校验值不一致';
  }
  if (expectedSha256 !== undefined) {
    const exp = expectedSha256.trim().toLowerCase();
    if (!isValidCacheKey(exp) || marker.mode !== 'file' || marker.files[0]!.sha256 !== exp) {
      return '缓存文件 SHA-256 与请求的期望校验值不匹配';
    }
  }
  return null;
}

export function toCacheIndexRecord(marker: CacheCompleteMarker, entryDir: string): CacheIndexRecord {
  return {
    key: marker.cacheKey, sourceType: marker.sourceType, repoOrUrl: marker.repoOrUrl,
    revision: marker.revision, filename: marker.filename, mode: marker.mode,
    role:marker.role,targetSubdir:marker.targetSubdir,requiresAuth:marker.requiresAuth,
    ...(marker.name ? { name: marker.name } : {}), sizeBytes: marker.bytes, location: entryDir,
    fileCount: marker.files.length, ...(marker.sha256 ? { sha256: marker.sha256 } : {}),
    updatedAt: marker.updatedAt, ...(marker.lastHitAt !== undefined ? { lastHitAt: marker.lastHitAt } : {}),
  };
}

export function buildCachedModelDetail(
  marker: CacheCompleteMarker, entryDir: string, totalBytes: number, fileCount: number, idxRec?: CacheIndexRecord,
): CachedModelDetail {
  const hitAt = Math.max(marker.lastHitAt ?? 0, idxRec?.lastHitAt ?? 0);
  const name = marker.name ?? idxRec?.name ?? deriveCacheDisplayName(marker);
  return {
    key: marker.cacheKey, repoOrUrl: marker.repoOrUrl, sizeBytes: totalBytes, location: entryDir,
    updatedAt: Math.max(marker.updatedAt, idxRec?.updatedAt ?? 0), sourceType: marker.sourceType,
    revision: marker.revision, filename: marker.filename, mode: marker.mode,
    role:marker.role,targetSubdir:marker.targetSubdir,requiresAuth:marker.requiresAuth, name, fileCount,
    valid: true, totalBytes, ...(marker.sha256 ? { sha256: marker.sha256 } : {}), ...(hitAt > 0 ? { lastHitAt: hitAt } : {}),
  };
}

export function buildInvalidCachedModelDetail(
  key: string, entryDir: string, reason: string, idxRec?: CacheIndexRecord,
): CachedModelDetail {
  return {
    key, repoOrUrl: idxRec?.repoOrUrl ?? key, sizeBytes: 0, location: entryDir, updatedAt: idxRec?.updatedAt ?? 0,
    sourceType: idxRec?.sourceType ?? 'direct_url', revision: idxRec?.revision ?? 'main',
    filename: idxRec?.filename ?? '', mode: idxRec?.mode ?? 'file', name: idxRec?.name ?? key.slice(0, 12),
    fileCount: 0, valid: false, totalBytes: 0,
    ...(idxRec?.lastHitAt !== undefined ? { lastHitAt: idxRec.lastHitAt } : {}), error: reason,
  };
}
