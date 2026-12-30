import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ModelAssetSource } from '@stelaxis/plugin-sdk';
import { SourceValidationError, resolveModelAssetSource } from './sources.js';
import { assertPublicFavoriteSource, modelMetadata } from './favoriteIdentity.js';
import {
  CreateModelSourceInputSchema,
  ModelSourceEntrySchema,
  SourceIdSchema,
  type CreateModelSourceInput,
  type ModelLibrary,
  type ModelLibraryFilter,
  type ModelLibraryOptions,
  type ModelSourceEntry,
} from './types.js';

const DEFAULT_FILE_NAME = 'sources.json';

export class ModelLibraryError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ModelLibraryError';
    this.status = status;
  }
}

function deriveSlug(name: string, repoOrUrl: string): string {
  const norm = (name || repoOrUrl)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 56);
  if (norm && /^[a-z0-9]/.test(norm)) return norm;
  const digest = crypto.createHash('sha1').update(`${name}:${repoOrUrl}`).digest('hex').slice(0, 10);
  return `src-${digest}`;
}

function pickUniqueId(baseSlug: string, existingIds: ReadonlySet<string>): string {
  if (!existingIds.has(baseSlug)) return baseSlug;
  for (let i = 2; i < 10_000; i++) {
    const suffix = `-${i}`;
    const candidate = `${baseSlug.slice(0, 64 - suffix.length)}${suffix}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `src-${crypto.randomBytes(6).toString('hex')}`;
}

function writeJsonAtomic(filePath: string, payload: { version: 1; sources: ModelSourceEntry[] }): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload,null,2)+'\n', {encoding:'utf8',flag:'wx',mode:0o600,flush:true});
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function toModelAssetSource(entry: ModelSourceEntry): ModelAssetSource {
  const asset: ModelAssetSource = {
    role: entry.role,
    sourceType: entry.sourceType,
    repoOrUrl: entry.repoOrUrl,
    revision: entry.revision,
    targetSubdir: entry.targetSubdir,
    requiresAuth: entry.requiresAuth,
  };
  if (entry.filename !== undefined) asset.filename = entry.filename;
  if (entry.sha256 !== undefined) asset.sha256 = entry.sha256;
  if (entry.approxBytes !== undefined) asset.approxBytes = entry.approxBytes;
  return asset;
}

export function createModelLibrary(opts: ModelLibraryOptions): ModelLibrary {
  const filePath = path.join(opts.dataDir, opts.fileName ?? DEFAULT_FILE_NAME);
  const logger = opts.logger;

  const loadEntries = (): ModelSourceEntry[] => {
    let rawText: string;
    try {
      rawText = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return [];
      logger?.warn('读取模型源清单失败，已回退为空列表', {
        errorName: err instanceof Error ? err.name : 'UnknownError',
      });
      return [];
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      logger?.warn('模型源清单 JSON 已损坏，已安全回退为空列表', { filePath });
      return [];
    }
    const rawList = Array.isArray(parsedJson)
      ? parsedJson
      : parsedJson && typeof parsedJson === 'object' && Array.isArray((parsedJson as { sources?: unknown }).sources)
        ? (parsedJson as { sources: unknown[] }).sources
        : null;
    if (!rawList) {
      logger?.warn('模型源清单顶层结构无效，已安全回退为空列表', { filePath });
      return [];
    }
    const seen = new Set<string>();
    const valid: ModelSourceEntry[] = [];
    let skipped = 0;
    for (const item of rawList) {
      const res = ModelSourceEntrySchema.safeParse(item);
      if (!res.success || seen.has(res.data.id)) {
        skipped += 1;
        continue;
      }
      seen.add(res.data.id);
      valid.push(res.data);
    }
    if (skipped > 0) logger?.warn('模型源清单含损坏或重复条目，已跳过', { skipped });
    return valid;
  };

  const list = (filter?: ModelLibraryFilter): ModelSourceEntry[] => {
    const q = filter?.query?.trim().toLowerCase() ?? '';
    return loadEntries()
      .filter((e) => {
        if (filter?.category && e.category !== filter.category) return false;
        if (filter?.sourceType && e.sourceType !== filter.sourceType) return false;
        if (!q) return true;
        return [e.id, e.name, e.repoOrUrl, e.filename ?? '', e.note ?? '', ...e.tags].join(' ').toLowerCase().includes(q);
      })
      .sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id));
  };

  const get = (id: string): ModelSourceEntry | null => {
    const parsedId = SourceIdSchema.safeParse(id);
    return parsedId.success ? (loadEntries().find((e) => e.id === parsedId.data) ?? null) : null;
  };

  const add = (input: CreateModelSourceInput): ModelSourceEntry => {
    const parsed = CreateModelSourceInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ModelLibraryError(parsed.error.issues[0]?.message ?? '模型源输入校验失败', 400);
    }
    const data = parsed.data;
    let resolvedAsset: ModelAssetSource;
    let pairedAssets: ModelAssetSource[]|undefined;
    try {
      assertPublicFavoriteSource(data.repoOrUrl);
      pairedAssets=data.pairedAssets?.map(item=>{
        if(item.sourceType==='local_path')throw new SourceValidationError('收藏的关联资产需使用远端模型源');
        assertPublicFavoriteSource(item.repoOrUrl);
        return resolveModelAssetSource(item).asset;
      });
      resolvedAsset = resolveModelAssetSource({
        role: data.role,
        sourceType: data.sourceType,
        repoOrUrl: data.repoOrUrl,
        revision: data.revision ?? 'main',
        filename: data.filename,
        targetSubdir: data.targetSubdir ?? '',
        requiresAuth: data.requiresAuth ?? false,
        sha256: data.sha256,
        approxBytes: data.approxBytes,
      }).asset;
    } catch (err) {
      if (err instanceof SourceValidationError) {
        throw new ModelLibraryError(err.message, 400);
      }
      throw err;
    }

    const entries = loadEntries();
    const existingIds = new Set(entries.map((e) => e.id));
    if (data.id !== undefined && existingIds.has(data.id)) {
      throw new ModelLibraryError(`模型源 ID「${data.id}」已存在`, 409);
    }
    const id = data.id ?? pickUniqueId(deriveSlug(data.name, data.repoOrUrl), existingIds);
    const now = Date.now();
    const entry = ModelSourceEntrySchema.parse({
      ...modelMetadata(data),pairedAssets,
      id,
      name: data.name,
      category: data.category,
      role: resolvedAsset.role,
      sourceType: data.sourceType,
      repoOrUrl: resolvedAsset.repoOrUrl,
      revision: resolvedAsset.revision,
      filename: resolvedAsset.filename,
      targetSubdir: resolvedAsset.targetSubdir,
      requiresAuth: resolvedAsset.requiresAuth,
      sha256: resolvedAsset.sha256,
      approxBytes: resolvedAsset.approxBytes,
      fileCount: data.fileCount,
      tags: Array.from(new Set(data.tags ?? [])),
      note: data.note,
      createdAt: now,
      updatedAt: now,
    });
    entries.push(entry);
    writeJsonAtomic(filePath, { version: 1, sources: entries });
    return entry;
  };

  const remove = (id: string): boolean => {
    const parsedId = SourceIdSchema.safeParse(id);
    if (!parsedId.success) return false;
    const entries = loadEntries();
    const next = entries.filter((e) => e.id !== parsedId.data);
    if (next.length === entries.length) return false;
    writeJsonAtomic(filePath, { version: 1, sources: next });
    return true;
  };

  return { filePath, list, get, add, remove };
}
