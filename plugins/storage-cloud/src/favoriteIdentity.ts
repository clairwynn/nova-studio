import crypto from 'node:crypto';
import type { ModelAssetSource, StorageFavorite } from '@stelaxis/plugin-sdk';
import { normalizeModelCacheKeyInput } from './cacheTypes.js';
import { resolveModelAssetSource } from './sources.js';
import type { ModelSourceEntry } from './types.js';
import { sanitizeSecretText, SourceValidationError, validateHttpUrl } from './urlGuard.js';

const PUBLIC_DOWNLOAD_QUERY: ReadonlyMap<string, RegExp> = new Map([
  ['download', /^(?:1|true|false)$/i],
]);
const PUBLIC_CIVITAI_QUERY: ReadonlyMap<string, RegExp> = new Map([
  ['fileId', /^[1-9][0-9]{0,11}$/],
  ['type', /^(?:Model|Training Data|Pruned Model|VAE|Config|Negative|Archive)$/i],
  ['format', /^(?:SafeTensor|PickleTensor|GGUF|Diffusers|Other)$/i],
  ['size', /^(?:full|pruned)$/i],
  ['fp', /^(?:fp16|fp32|bf16)$/i],
]);

export function assertPublicFavoriteSource(raw: string): void {
  if (!/^https?:\/\//i.test(raw)) return;
  const url = validateHttpUrl(raw);
  const civitai = url.hostname === 'civitai.com' || url.hostname.endsWith('.civitai.com');
  const msFile=url.hostname==='modelscope.cn'&&/^\/api\/v1\/models\/[^/]+\/[^/]+\/repo$/.test(url.pathname);
  const keys = new Set<string>();
  const safeQuery = Array.from(url.searchParams).every(([key, value]) => {
    if (keys.has(key)) return false;
    keys.add(key);
    if(msFile&&key==='Revision')return /^[A-Za-z0-9._/-]{1,128}$/.test(value);
    if(msFile&&key==='FilePath')return /^[A-Za-z0-9._@+/-]{1,512}$/.test(value);
    return Boolean((PUBLIC_DOWNLOAD_QUERY.get(key) ?? (civitai ? PUBLIC_CIVITAI_QUERY.get(key) : undefined))?.test(value));
  });
  if (url.hash || !safeQuery || sanitizeSecretText(decodeURI(url.pathname)) !== decodeURI(url.pathname)) {
    throw new SourceValidationError('收藏模型只接受公开格式的源地址，凭据请在设置管理');
  }
}

export const modelMetadata=(entry:Pick<ModelSourceEntry,'precision'|'family'|'variant'|'architecture'|'pairedAssets'>)=>({
  precision:entry.precision,family:entry.family,variant:entry.variant,architecture:entry.architecture,pairedAssets:entry.pairedAssets,
});

export function buildStorageFavorite(
  entry: Pick<ModelSourceEntry, 'id' | 'name' | 'category' | 'precision' | 'family' | 'variant' | 'architecture' | 'pairedAssets'>, source: ModelAssetSource, hfEndpoint?: string,
): (StorageFavorite & ReturnType<typeof modelMetadata>) | null {
  try {
    assertPublicFavoriteSource(source.repoOrUrl);
    const { asset } = resolveModelAssetSource(source, { hfEndpoint });
    const canonical = normalizeModelCacheKeyInput(asset);
    const metadata = [
      entry.category, asset.role, canonical.sourceType, canonical.repoOrUrl, canonical.revision, canonical.filename,
      asset.targetSubdir, asset.requiresAuth, asset.sha256?.toLowerCase() ?? '', asset.approxBytes ?? null,
    ];
    return {
      id: entry.id, name: entry.name, category: entry.category, asset,
      ...modelMetadata(entry),
      identity: crypto.createHash('sha256').update(JSON.stringify(metadata)).digest('hex'),
    };
  } catch { return null; }
}
