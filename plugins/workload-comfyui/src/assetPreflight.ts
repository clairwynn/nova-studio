import type { ModelAssetSource } from '@stelaxis/plugin-sdk';
import { verifiedShardFiles, type AssetStorage } from './assetShardIndex.js';
import { isExactCivitaiFile, isShardIndex } from './catalogContract.js';

type Metadata = { linkedSize?: unknown; contentLength?: unknown; repoCommit?: unknown };
export interface VerifiedCloudAsset {
  asset: ModelAssetSource;
  label: string;
  approxBytes?: number;
  files?: ModelAssetSource[];
}

const official: Partial<Record<ModelAssetSource['sourceType'], readonly string[]>> = {
  huggingface:['huggingface.co'], modelscope:['modelscope.cn','www.modelscope.cn','modelscope.com','www.modelscope.com'],
  civitai:['civitai.com','www.civitai.com'],
};

export function validateCloudAsset(asset: ModelAssetSource) {
  if(asset.sourceType==='local_path'||asset.sourceType==='direct_url'&&!asset.repoOrUrl.startsWith('https://'))
    throw new Error('云端模型需使用可预检的 HTTPS 来源');
  if (!/^[a-z]+:\/\//i.test(asset.repoOrUrl)) return;
  const uri = new URL(asset.repoOrUrl);
  if(asset.requiresAuth===true&&!official[asset.sourceType]?.includes(uri.hostname))
    throw new Error('受限模型只使用官方来源');
  const civitaiRevision = /^\d+$/.test(asset.revision) ? asset.revision : undefined;
  const allowedQuery = !uri.search || uri.search === '?download=true'
    || asset.sourceType === 'civitai' && isExactCivitaiFile(uri, civitaiRevision);
  if (uri.protocol !== 'https:' || uri.username || uri.password || uri.hash || !allowedQuery) {
    throw new Error('请使用无凭据的 HTTPS 模型源');
  }
}

export async function verifyCloudAsset(
  storage: AssetStorage | undefined | null,
  asset: ModelAssetSource, options: { preferMirror?: boolean; signal?: AbortSignal },
): Promise<VerifiedCloudAsset> {
  validateCloudAsset(asset);
  if (!storage?.checkSourceAccess) throw new Error('模型与存储插件无法执行源预检');
  const result = await storage.checkSourceAccess({
    sourceType: asset.sourceType, repoOrUrl: asset.repoOrUrl, filename: asset.filename, revision: asset.revision,
    role: asset.role, requiresAuth: asset.requiresAuth === true,
    preferMirror: asset.requiresAuth === true ? false : options.preferMirror, signal: options.signal,
  });
  options.signal?.throwIfAborted();
  if (!result.ok) {
    const status = result.statusCode ? '（HTTP ' + result.statusCode + '）' : '';
    const detail = result.detail.replace(/https?:\/\/\S+/gi, '[来源已隐藏]')
      .replace(/(?:token|authorization|cookie|password)\s*[:=][^\r\n]+/gi, '[凭据已隐藏]').slice(0, 240);
    throw new Error('无法访问模型源' + status + (detail ? ' · ' + detail : ''));
  }
  const metadata = (result as { metadata?: Metadata }).metadata;
  const sizes = [metadata?.linkedSize, metadata?.contentLength, asset.approxBytes];
  const approxBytes = sizes.find((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0);
  const commit = asset.sourceType === 'huggingface' && typeof metadata?.repoCommit === 'string'
    && /^[a-f0-9]{40}$/i.test(metadata.repoCommit) ? metadata.repoCommit : undefined;
  if (commit && /^[a-f0-9]{40}$/i.test(asset.revision) && commit.toLowerCase() !== asset.revision.toLowerCase()) {
    throw new Error('源站返回的模型提交与所选版本不一致');
  }
  const verified = { ...asset, ...(approxBytes === undefined ? {} : { approxBytes }), ...(commit ? { revision: commit } : {}) };
  const label = asset.filename ?? asset.role;
  if (asset.filename && isShardIndex(asset.filename)) {
    const shards = await verifiedShardFiles(storage, verified, options.signal);
    return {label, ...shards};
  }
  return {asset: verified, label, approxBytes};
}

export async function verifyLaunchAssets(storage: AssetStorage | null | undefined, assets: ModelAssetSource[],
  options: {preferMirror?: boolean; signal?: AbortSignal}) {
  const checked = [];
  for (const asset of assets) checked.push(await verifyCloudAsset(storage, asset, options));
  return checked.flatMap(item => item.files ?? [item.asset]);
}
