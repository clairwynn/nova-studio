import { z } from 'zod';
import type { ModelAssetSource, StorageCloudProvider } from '@stelaxis/plugin-sdk';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/i);
const bytes = z.number().int().positive().safe();
const resultShape = z.object({
  revision: z.string().min(1),
  indexSha256: sha256,
  indexBytes: bytes,
  shards: z.array(z.object({
    filename: z.string().min(1).max(512),
    approxBytes: bytes.optional(),
    sha256: sha256.optional(),
    requiresAuth: z.boolean(),
  })).min(1).max(2_000),
});

// Storage owns the listing, official-source access and exact weight_map checks.
export type AssetStorage = Pick<StorageCloudProvider, 'checkSourceAccess'> & {
  inspectCatalogShardIndex?(asset: ModelAssetSource, options: {signal?: AbortSignal}): Promise<unknown>;
};

export function canInspectCatalogShards(storage: AssetStorage | null | undefined): boolean {
  return typeof storage?.inspectCatalogShardIndex === 'function';
}

export async function verifiedShardFiles(storage: AssetStorage, asset: ModelAssetSource, signal?: AbortSignal) {
  if (!storage.inspectCatalogShardIndex || !asset.filename ||
      (asset.sourceType !== 'huggingface' && asset.sourceType !== 'modelscope')) {
    throw new Error('存储插件暂无法在开卡前复核所选索引的全部分片');
  }
  const result = resultShape.parse(await storage.inspectCatalogShardIndex(asset, {signal}));
  signal?.throwIfAborted();
  const frozenHf = asset.sourceType === 'huggingface';
  const shaCommit = /^[a-f\d]{40}$/i;
  if (frozenHf ? !shaCommit.test(result.revision) ||
    shaCommit.test(asset.revision) && asset.revision.toLowerCase() !== result.revision.toLowerCase()
    : asset.revision !== result.revision) throw new Error('分片索引的源版本已变化');
  if (asset.sha256 && asset.sha256.toLowerCase() !== result.indexSha256.toLowerCase()) {
    throw new Error('分片索引与所选文件的校验值不一致');
  }
  const prefix = asset.filename.slice(0, asset.filename.lastIndexOf('/') + 1);
  const visited = new Set<string>();
  const shards = result.shards.map(shard => {
    const filename = shard.filename;
    const suffix = filename.startsWith(prefix) ? filename.slice(prefix.length) : '';
    if (!/\.safetensors$/i.test(suffix) || !suffix.split('/').every(segment =>
      /^[\p{L}\p{N}_@.+ -]+$/u.test(segment) && !segment.startsWith('.') && !/[. ]$/.test(segment))
      || visited.has(filename.toLowerCase()) || shard.requiresAuth && !asset.requiresAuth) {
      throw new Error('分片索引包含无效路径、重复文件或未经授权的文件');
    }
    visited.add(filename.toLowerCase());
    return {...asset, filename, revision: result.revision, sha256: shard.sha256,
      approxBytes: shard.approxBytes, requiresAuth: asset.requiresAuth && shard.requiresAuth};
  });
  const index = {...asset, revision: result.revision, sha256: result.indexSha256, approxBytes: result.indexBytes};
  const total = [index, ...shards].reduce((sum, file) => sum + (file.approxBytes ?? 0), 0);
  return {asset: index, files: [...shards, index], approxBytes: Number.isSafeInteger(total) &&
    shards.every(file => file.approxBytes !== undefined) ? total : undefined};
}
