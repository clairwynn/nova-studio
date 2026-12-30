import { z } from 'zod';
import type { ModelAssetSource, PluginClientHost } from '@stelaxis/plugin-sdk';

export const catalogSources = { hf: 'Hugging Face', modelscope: 'ModelScope', civitai: 'Civitai' } as const;
export const catalogKinds = { base: '主干', lora: 'LoRA', vae: 'VAE', te: '文本编码器' } as const;
export type CatalogSource = keyof typeof catalogSources;
export type CatalogKind = keyof typeof catalogKinds;

const sourceSchema = z.enum(['hf', 'modelscope', 'civitai']);
const fileSize = z.number().int().nonnegative().safe();
const precision = z.string().regex(/^[A-Za-z0-9_ .-]{1,24}$/);
const commit = z.string().regex(/^[a-f\d]{40}$/i);
const fileId = z.string().regex(/^[1-9]\d{0,11}$/);
const fileSchema = z.object({
  path: z.string().min(1).max(512), requiresAuth: z.boolean(), bytes: fileSize.optional(),
  sha256: z.string().regex(/^[a-f\d]{64}$/i).optional(),
  role: z.enum(['transformer', 'lora', 'vae', 'text_encoder', 'tokenizer', 'scheduler']).optional(),
  precision: precision.optional(), sourceUrl: z.string().max(2048).optional(), fileId: fileId.optional(),
});
const models = z.object({ok: z.literal(true), models: z.array(z.object({
  source: sourceSchema, repo: z.string().min(1).max(200), name: z.string().min(1).max(200),
  revision: z.string().max(128).optional(), requiresAuth: z.boolean(),
})).max(100)});
const files = z.object({
  ok: z.literal(true), source: sourceSchema, repo: z.string().min(1).max(200), revision: z.string().min(1).max(128),
  commit: commit.optional(), requiresAuth: z.boolean(),
  branches: z.array(z.object({name: z.string().min(1).max(128)})).max(500),
  files: z.array(fileSchema).max(20_000),
});
const inspection = z.object({
  ok: z.literal(true), filename: z.string(), header: z.object({
    architecture: z.enum(['weights', 'adapter', 'gguf', 'sharded']), precision: precision.optional(),
    tensors: z.number().int().positive().optional(), layers: z.number().int().positive().optional(),
    precisionBreakdown: z.array(z.object({dtype: precision, bytes: z.number().int().nonnegative().safe(),
      tensors: z.number().int().positive()})).max(100).optional(),
    shards: z.array(z.string().max(512)).max(2_000).optional(),
  }),
});
export type CatalogModel = z.infer<typeof models>['models'][number];
export type CatalogFile = z.infer<typeof fileSchema>;
export type CatalogFiles = z.infer<typeof files>;
export type CatalogHeader = z.infer<typeof inspection>['header'];
export type CatalogHost = Pick<PluginClientHost, 'fetchJson'>;

export function isExactCivitaiFile(uri: URL, revision?: string, id?: string): boolean {
  const version = /^\/api\/download\/models\/([1-9]\d{0,11})$/.exec(uri.pathname)?.[1];
  if (uri.origin !== 'https://civitai.com' || !version || (revision && version !== revision)
    || uri.username || uri.password || uri.hash) return false;
  const selectors = new Map([...uri.searchParams]);
  if (selectors.size !== [...uri.searchParams].length) return false;
  if (id && selectors.get('fileId') !== id) return false;
  return [...selectors].every(([key, value]) => key === 'fileId' ? fileId.safeParse(value).success :
    ['type', 'format', 'size', 'fp'].includes(key) && /^[\w -]{1,40}$/.test(value));
}

export const isShardIndex = (path: string) => path.toLowerCase().endsWith('.safetensors.index.json');

function safePath(value: string): boolean {
  return value.split('/').every(part => /^[\p{L}\p{N}_. +@-]+$/u.test(part)
    && part !== '.' && part !== '..' && !/[. ]$/.test(part));
}

const destinations = {
  base: ['transformer', 'checkpoints'], lora: ['lora_base', 'loras'], vae: ['vae', 'vae'],
  te: ['text_encoder', 'text_encoders'],
} as const;

export function catalogAsset(tree: CatalogFiles, file: CatalogFile, kind: CatalogKind, auth: boolean): ModelAssetSource {
  const selected = tree.files.find(row => row.path === file.path && row.fileId === file.fileId && row.sourceUrl === file.sourceUrl);
  if (!selected || selected.bytes === 0 || !safePath(selected.path) || (!/\.(safetensors|gguf)$/i.test(selected.path) && !isShardIndex(selected.path))) {
    throw new Error('请选择已列出的 ComfyUI 权重文件');
  }
  const requiresAuth = selected.requiresAuth || tree.requiresAuth;
  if (requiresAuth && !auth) throw new Error('请明确选择使用该官方源的已配置凭据');
  const sourceType = tree.source === 'hf' ? 'huggingface' : tree.source;
  let repoOrUrl = tree.repo;
  if (tree.source === 'civitai') {
    if (!selected.sourceUrl || !isExactCivitaiFile(new URL(selected.sourceUrl), tree.revision, selected.fileId)) {
      throw new Error('Civitai 目录缺少精确的文件下载地址');
    }
    repoOrUrl = selected.sourceUrl;
  }
  const [role, category] = destinations[kind];
  const fileTop = selected.path.split('/')[0];
  const targetSubdir = fileTop === category || kind === 'base' && (fileTop === 'diffusion_models' || fileTop === 'unet')
    || kind === 'te' && fileTop === 'clip' ? '' : category;
  return {role, sourceType, repoOrUrl, targetSubdir, filename: selected.path,
    revision: tree.source === 'hf' ? tree.commit ?? tree.revision : tree.revision,
    requiresAuth, sha256: selected.sha256, approxBytes: selected.bytes};
}

export const assetTargetKey = (asset: ModelAssetSource) =>
  asset.filename && [asset.targetSubdir, asset.filename].filter(Boolean).join('/').toLowerCase();

export function createCatalogClient(host: CatalogHost) {
  const get = (route: string, values: Record<string, string | undefined>, signal: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) if (value) params.set(key, value);
    return host.fetchJson('/api/plugins/stelaxis.storage-cloud/catalog/' + route + '?' + params, {signal});
  };
  async function inspect(tree: CatalogFiles, file: CatalogFile, auth: boolean, signal: AbortSignal) {
    const revision = tree.source === 'hf' ? tree.commit ?? tree.revision : tree.revision;
    const result = inspection.parse(await get('inspect', {source: tree.source, repo: tree.repo, revision,
      filename: file.path, fileId: file.fileId, auth: auth ? '1' : undefined}, signal));
    if (result.filename !== file.path) throw new Error('返回的文件校验与选择不一致');
    return result.header;
  }
  return {
    async search(source: CatalogSource, q: string, kind: CatalogKind, auth: boolean, signal: AbortSignal) {
      const response = models.parse(await get('search', {source, q, kind, auth: auth ? '1' : undefined}, signal));
      return response.models.filter(item => item.source === source);
    },
    async files(model: CatalogModel, revision: string | undefined, auth: boolean, signal: AbortSignal) {
      const {source, repo} = model;
      const tree = files.parse(await get('files', {source, repo, revision, auth: auth ? '1' : undefined}, signal));
      if (tree.source !== source || tree.repo.toLowerCase() !== repo.toLowerCase()) throw new Error('返回的模型目录与选择不一致');
      return tree;
    },
    inspect,
    async shardPrecision(tree: CatalogFiles, index: CatalogHeader, auth: boolean, signal: AbortSignal): Promise<CatalogHeader> {
      const filesByPath = new Map(tree.files.map(file => [file.path, file]));
      const counts = new Map<string, {dtype: string; bytes: number; tensors: number}>();
      let tensors = 0, layers = 0;
      for (const name of index.shards ?? []) {
        signal.throwIfAborted();
        const file = filesByPath.get(name);
        if (!file || (file.requiresAuth || tree.requiresAuth) && !auth) throw new Error('分片缺失或需要授权');
        const part = await inspect(tree, file, auth, signal);
        if (!part.precisionBreakdown?.length || !part.tensors) throw new Error('分片无法确认真实精度');
        tensors += part.tensors;
        layers = Math.max(layers, part.layers ?? 0);
        for (const row of part.precisionBreakdown) {
          const total = counts.get(row.dtype) ?? {dtype: row.dtype, bytes: 0, tensors: 0};
          counts.set(row.dtype, {dtype: row.dtype, bytes: total.bytes + row.bytes, tensors: total.tensors + row.tensors});
        }
      }
      if (!tensors || index.tensors !== undefined && index.tensors !== tensors) throw new Error('分片张量数与索引不一致');
      const precisionBreakdown = [...counts.values()].sort((a, b) => b.bytes - a.bytes || b.tensors - a.tensors);
      return {...index, tensors, layers: layers || undefined, precision: precisionBreakdown[0]?.dtype, precisionBreakdown};
    },
  };
}
