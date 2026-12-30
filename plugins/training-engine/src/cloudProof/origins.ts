import type { ModelAssetSource, ModelPackAsset, ModelPackMeta, StorageFavorite } from '@stelaxis/plugin-sdk';
import type { CatalogFile, CatalogTree } from './ports.js';
import { bytes, canonical, componentRole, filePath, rejected, repo, revision, sha } from './schema.js';
import type { CatalogQuery, FavoriteRef, Role } from './schema.js';

export type Origin = CatalogQuery & { filename?: string; fileId?: string; sha256?: string; favorite?: FavoriteRef };
type DeclaredAsset = ModelPackAsset & { componentRole?: string };

export function manifestRole(asset: DeclaredAsset): string {
  const role = asset.componentRole ?? asset.role;
  if (role === 'unet' || role === 'llm_adapter') return canonical(role);
  return role;
}

export function declared(meta: ModelPackMeta, role: ReturnType<typeof canonical>): ModelPackAsset | undefined {
  const matches = meta.assets.filter((asset) => manifestRole(asset) === role);
  if (matches.length > 1) rejected('MODEL_CLOUD_AMBIGUOUS', '模型包声明了多个同角色组件，请选择准确文件');
  return matches[0];
}

const civitai = /^https:\/\/civitai\.com\/api\/download\/models\/(\d{1,24})(?:\?[^#]*)?$/;
const selectors: ReadonlyMap<string,RegExp> = new Map([
  ['fileId',/^\d{1,24}$/],
  ['type',/^(?:Model|Training Data|Pruned Model|VAE|Config|Negative|Archive)$/i],
  ['format',/^(?:SafeTensor|PickleTensor|GGUF|Diffusers|Other)$/i],
  ['size',/^(?:full|pruned)$/i],
  ['fp',/^(?:fp16|fp32|bf16)$/i],
]);
function civitaiUrl(value: string, expectedVersion?: string, expectedFile?: string): URL {
  const match = civitai.exec(value);
  if (!match || (expectedVersion && match[1] !== expectedVersion)) {
    rejected('MODEL_CLOUD_SOURCE', 'Civitai 文件链接无法确定版本');
  }
  const link = new URL(value);
  const seen = new Set<string>();
  for (const [key, entry] of link.searchParams) {
    if (seen.has(key) || !selectors.get(key)?.test(entry)) {
      rejected('MODEL_CLOUD_SOURCE', 'Civitai 文件链接含无效选择参数');
    }
    seen.add(key);
  }
  if (expectedFile && link.searchParams.get('fileId') !== expectedFile) {
    rejected('MODEL_CLOUD_SOURCE', 'Civitai 文件链接与目录记录不匹配');
  }
  link.searchParams.sort();
  return link;
}

export function originOf(asset: ModelPackAsset | ModelAssetSource, civitaiModel?: string): Origin {
  const {sourceType, repoOrUrl, requiresAuth} = asset;
  const fingerprint = asset.sha256 === undefined ? undefined : sha.parse(asset.sha256.toLowerCase());
  const filename = asset.filename === undefined ? undefined : filePath.parse(asset.filename);
  if (sourceType === 'huggingface' || sourceType === 'modelscope') {
    const ownedRepo = repo.safeParse(repoOrUrl);
    if (!ownedRepo.success) rejected('MODEL_CLOUD_SOURCE', '模型源应使用目录中的仓库 ID');
    return {source:sourceType === 'huggingface' ? 'hf' : 'modelscope', repo:ownedRepo.data,
      revision:revision.parse(asset.revision ?? (sourceType === 'modelscope' ? 'master' : 'main')), requiresAuth, filename, sha256:fingerprint};
  }
  if (sourceType === 'civitai') {
    const numeric = /^(?:civitai:)?(\d{1,24})$/.exec(repoOrUrl)?.[1];
    const stored = civitaiUrl(numeric ? 'https://civitai.com/api/download/models/'+numeric : repoOrUrl);
    const model = civitaiModel;
    if (!model || !/^\d{1,24}$/.test(model)) {
      rejected('MODEL_CLOUD_SOURCE', '此 Civitai 收藏缺少目录模型 ID，请从在线目录重新选择');
    }
    return {source:'civitai', repo:model, revision:stored.pathname.split('/').pop()!, requiresAuth,
      filename, fileId:stored.searchParams.get('fileId') ?? undefined, sha256:fingerprint};
  }
  return rejected('MODEL_CLOUD_SOURCE', '此来源无法通过云端模型目录核验');
}

export function chooseFavorite(favorite: StorageFavorite | null, ref: FavoriteRef, role: Role,
  modelFamily: string, inspectionFamily: string, variant: string): { saved: StorageFavorite; asset: ModelAssetSource } {
  if (!favorite || favorite.id !== ref.id || favorite.identity !== ref.identity)
    rejected('MODEL_CLOUD_FAVORITE_CHANGED', '原收藏已删除或来源发生变化，请重新选择', 409);
  if ((role === 'repo' || role === 'transformer') &&
      ((favorite.family && ![modelFamily, inspectionFamily].includes(favorite.family)) ||
      (favorite.variant && favorite.variant !== variant))) {
    rejected('MODEL_CLOUD_FAVORITE_MISMATCH', '收藏的模型家族或版本与当前确认不符');
  }
  if (favorite.category === 'lora' || favorite.category === 'controlnet') {
    rejected('MODEL_CLOUD_FAVORITE_MISMATCH', '该收藏不能作为训练底模或组件');
  }
  const primary = manifestRole(favorite.asset);
  const paired = (favorite.pairedAssets ?? []).filter((asset) => manifestRole(asset) === role);
  if (paired.length > 1 || (paired.length && primary === role))
    rejected('MODEL_CLOUD_AMBIGUOUS', '该收藏含多个同角色组件，请明确选择');
  if (paired[0]) return {saved:favorite,asset:paired[0]};
  const categoryMatches = (role === 'vae' && favorite.category === 'vae') ||
    (role === 'text_encoder' && favorite.category === 'text_encoder') ||
    (role === 'transformer' && favorite.category === 'base_model');
  if (primary === role || (primary === 'repo' && !favorite.asset.filename && role !== 'repo') ||
      (!componentRole.safeParse(primary).success && categoryMatches)) {
    return {saved:favorite,asset:favorite.asset};
  }
  return rejected('MODEL_CLOUD_FAVORITE_MISMATCH', '收藏的用途与所选模型组件不符');
}

export function exactAsset(query: Origin, tree: CatalogTree, file: CatalogFile, sha256?: string,
  length?: number): ModelAssetSource {
  const requiresAuth = query.requiresAuth || tree.requiresAuth || file.requiresAuth;
  const sourceType = tree.source === 'hf' ? 'huggingface' : tree.source;
  const repoOrUrl = tree.source === 'civitai'
    ? civitaiUrl(file.sourceUrl ?? '', tree.revision, file.fileId).href : tree.repo;
  const v = tree.source === 'hf' ? tree.commit! : tree.revision;
  return {role:'auxiliary', sourceType, repoOrUrl, revision:v, targetSubdir:'', filename:file.path,
    requiresAuth, ...(sha256 ? {sha256} : {}), ...(length ? {approxBytes:bytes.parse(length)} : {})};
}
