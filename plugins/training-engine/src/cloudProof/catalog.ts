import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import type { VerifiedCloudModelFile } from '@stelaxis/plugin-sdk';
import { exactAsset, type Origin } from './origins.js';
import { catalogFile, catalogTree, headerReport, type CatalogFile, type CatalogTree, type CloudProofPorts } from './ports.js';
import { baseName, bytes, rejected } from './schema.js';

const configNames = new Set([
  'config.json', 'tokenizer_config.json', 'tokenizer.json', 'special_tokens_map.json', 'scheduler_config.json',
  'generation_config.json', 'added_tokens.json', 'chat_template.jinja', 'merges.txt', 'spiece.model',
  'tokenizer.model', 'vocab.json', 'vocab.txt', 'model_index.json', 'modular_model_index.json',
  'preprocessor_config.json', 'processor_config.json',
]);
const sizeLimit = 32 * 1024 ** 2;
const indexLimit = 16 * 1024 ** 2;
const shardMap = z.object({weight_map:z.record(z.string().min(1), baseName.refine(isWeight))});

export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const basename = (file: CatalogFile) => posix.basename(file.path);
export const isIndex = (name: string) => name.endsWith('.index.json');
export function isWeight(name: string) { return name.endsWith('.safetensors'); }
export const deployable = (name: string) => configNames.has(name) || isWeight(name) || isIndex(name);

type PublishedFile = VerifiedCloudModelFile & { precision?: string; architecture?: string };

export class CatalogReader {
  private readonly trees = new Map<string, CatalogTree>();
  private readonly smallFiles = new Map<string, Uint8Array>();
  private smallBytes = 0;

  constructor(private readonly ports: CloudProofPorts, private readonly signal: AbortSignal,
    private readonly inspectHeaders: boolean) {}

  async tree(origin: Origin) {
    const {source, repo, revision, requiresAuth} = origin;
    const key = JSON.stringify([source,repo,revision,requiresAuth]);
    const existing = this.trees.get(key);
    if (existing) return existing;
    this.signal.throwIfAborted();
    const tree = catalogTree.parse(await this.ports.catalog.list({source,repo,revision,requiresAuth}, this.signal));
    this.signal.throwIfAborted();
    if (tree.source !== source || tree.repo.toLowerCase() !== repo.toLowerCase() || tree.revision !== revision ||
        (source === 'hf' && (!tree.commit || (/^[a-f0-9]{40}$/i.test(revision) && tree.commit.toLowerCase() !== revision.toLowerCase())))) {
      rejected('MODEL_CLOUD_REVISION', '源站无法确认所选仓库和版本');
    }
    const pinned = tree.commit ? {...tree,commit:tree.commit.toLowerCase()} : tree;
    this.trees.set(key,pinned);
    return pinned;
  }

  files(tree: CatalogTree, filter: (path: string) => boolean) {
    return tree.files.flatMap((entry) => {
      const row = z.object({path:z.string()}).safeParse(entry);
      return row.success && filter(row.data.path) ? [catalogFile.parse(entry)] : [];
    });
  }

  async members(origin: Origin, tree: CatalogTree, file: CatalogFile) {
    const text = Buffer.from(await this.small(origin,tree,file,indexLimit)).toString('utf8');
    let decoded: unknown;
    try { decoded = JSON.parse(text); }
    catch { rejected('MODEL_CLOUD_SHARDS', '分片索引不是有效 JSON'); }
    const parsed = shardMap.safeParse(decoded);
    if (!parsed.success || !Object.keys(parsed.data.weight_map).length ||
        Object.keys(parsed.data.weight_map).length > 200_000)
      rejected('MODEL_CLOUD_SHARDS', '分片索引无效，无法确认实际文件');
    return new Set(Object.values(parsed.data.weight_map));
  }

  private async small(origin: Origin, tree: CatalogTree, file: CatalogFile, limit: number) {
    const asset = exactAsset(origin,tree,file);
    const key = JSON.stringify([asset.sourceType,asset.repoOrUrl,asset.revision,asset.filename,asset.requiresAuth]);
    const cached = this.smallFiles.get(key);
    if (cached) return cached;
    if ((file.bytes !== undefined && file.bytes > limit) || this.smallBytes >= 80 * 1024 ** 2)
      rejected('MODEL_CLOUD_METADATA_LIMIT', '模型配套配置超出本机有界校验大小');
    const data = await this.ports.catalog.readSmall(asset,limit,this.signal);
    this.signal.throwIfAborted();
    if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > limit ||
        this.smallBytes + data.byteLength > 80 * 1024 ** 2 || (file.bytes && data.byteLength !== file.bytes))
      rejected('MODEL_CLOUD_CHANGED', '配套文件大小与源站目录不一致',409);
    this.smallBytes += data.byteLength;
    this.smallFiles.set(key,data);
    return data;
  }

  async publish(origin: Origin, tree: CatalogTree, file: CatalogFile, relative: string): Promise<PublishedFile> {
    const asset = exactAsset(origin,tree,file);
    const storage = this.ports.getStorage();
    if (!storage) rejected('MODEL_CLOUD_STORAGE_UNAVAILABLE', '存储云插件当前不可用',503);
    this.signal.throwIfAborted();
    const access = await storage.checkSourceAccess({
      sourceType:asset.sourceType,repoOrUrl:asset.repoOrUrl,revision:asset.revision,filename:asset.filename,
      requiresAuth:asset.requiresAuth,role:asset.role,signal:this.signal,
    });
    this.signal.throwIfAborted();
    if (!access.ok) {
      const canLogin = access.statusCode === 401 || access.statusCode === 403;
      rejected('MODEL_CLOUD_ACCESS', canLogin ? '所选模型源需要有效的源站授权' : '无法访问所选模型文件',409);
    }
    const actualCommit = access.metadata?.repoCommit?.toLowerCase();
    if (tree.source === 'hf' && actualCommit && actualCommit !== tree.commit)
      rejected('MODEL_CLOUD_CHANGED', '源站返回了不同的模型提交',409);
    if (/^text\/html(?:\s*;|$)/i.test(access.metadata?.contentType ?? ''))
      rejected('MODEL_CLOUD_ACCESS', '源站返回了登录页或网页',409);
    const measured = access.metadata?.linkedSize ?? (access.statusCode === 206 ? undefined : access.metadata?.contentLength);
    const exactSize = bytes.safeParse(measured);
    const size = exactSize.success ? exactSize.data : undefined;
    if (size && file.bytes && size !== file.bytes && tree.source !== 'civitai')
      rejected('MODEL_CLOUD_CHANGED', '源站返回的文件大小发生变化',409);

    const weight = isWeight(basename(file));
    const data = !weight && (!file.sha256 || isIndex(basename(file)))
      ? await this.small(origin,tree,file,isIndex(basename(file)) ? indexLimit : sizeLimit) : undefined;
    const measuredHash = data ? hash(data) : undefined;
    const sha256 = measuredHash ?? file.sha256;
    const length = data?.byteLength ?? size ?? file.bytes;
    if (!sha256 || !length || (measuredHash && file.sha256 && measuredHash !== file.sha256))
      rejected('MODEL_CLOUD_INTEGRITY', '文件缺少可核验的 SHA-256、大小或与目录摘要不符');
    if (origin.sha256 && file.path === origin.filename && origin.sha256 !== sha256)
      rejected('MODEL_CLOUD_CHANGED', '收藏或模型包声明的文件摘要已变化',409);

    const report = weight && this.inspectHeaders ? headerReport.parse(await this.ports.catalog.inspect({
      source:tree.source,repo:tree.repo,revision:asset.revision,filename:file.path,fileId:file.fileId,
      requiresAuth:asset.requiresAuth,
    },this.signal)) : undefined;
    this.signal.throwIfAborted();
    if (report && (report.architecture !== 'weights' || !report.tensors))
      rejected('MODEL_CLOUD_HEADER', '所选权重不是可训练的完整 SafeTensors 组件');
    return {relative,bytes:length,sha256,asset:exactAsset(origin,tree,file,sha256,length),
      ...(origin.favorite ? {favorite:origin.favorite} : {}),
      ...(report ? {architecture:report.architecture,precision:report.precision} : {})};
  }
}
