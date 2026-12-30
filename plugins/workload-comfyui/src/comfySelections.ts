import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ModelAssetSourceSchema, StorageFavoriteIdSchema, StorageFavoriteIdentitySchema, type ComputeProvider, type ComputeSession,
  type ModelAssetSource, type PluginContext, type RunRecord, type StorageCloudProvider,
} from '@stelaxis/plugin-sdk';
import { resolveLocalLoraFile } from './localDesktopReader.js';
import { buildRemoteLoraPath, validateHttpsRepoUrl } from './helpers.js';
import { parseDeliverySelection, type ComfyLinkedSelection, type ComfySelectionPreview, type DeliverySelection } from './comfySelectionTypes.js';

export const TRAINER_PLUGIN_ID = 'stelaxis.trainer-studio';
const COMFY_MODELS_DIR = '/content/ComfyUI/models';
const SHA = /^[a-f0-9]{64}$/i;
const SAFE_MODEL_FILE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,175}\.(?:safetensors|ckpt|pt|pth|bin|gguf)$/i;

type VerifiedDelivery = {
  selection: DeliverySelection; localPath: string; relPath: string; remotePath: string;
  fileName: string; bytes: number; sha256: string;
};
export type PreparedDelivery = VerifiedDelivery & { dispose: () => void };
export interface ResolvedComfyFavorite {
  id: string; identity: string; label: string; category: string; targetFile: string; asset: ModelAssetSource;
  targetDir: string; provider: StorageCloudProvider;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const valueOf = (input: unknown, key: string): unknown => isRecord(input) ? input[key] : undefined;
const within = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};
const posixRel = (input: string): string => input.replace(/\\/g, '/');
const matchesRelative = (a: string, b: string): boolean => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const sha256 = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

export function getTrainerWorkload(ctx: PluginContext) {
  return ctx.registry.getTrainingWorkload?.(TRAINER_PLUGIN_ID) ?? null;
}

function deliveryState(run: RunRecord) {
  const state = valueOf(run.metrics, 'deliveryState');
  return run.pluginId === TRAINER_PLUGIN_ID && run.kind === 'train' && (run.status === 'completed' || run.status === 'finishing')
    && isRecord(state) && state.deliveryVerified === true && state.archivedAllRequiredTargets === true
    && Array.isArray(state.loraFiles) ? state : null;
}

export function readDeliveryChoices(run: RunRecord, outputRoot: string): { relPath: string; index: number; primary: boolean }[] {
  const state = deliveryState(run);
  if (!state) return [];
  const primary = valueOf(state.primaryWeight, 'file');
  const output = run.metrics.localOutputPath;
  return (state.loraFiles as unknown[]).flatMap((file, index) => {
    if (typeof file !== 'string' || !file.toLowerCase().endsWith('.safetensors')) return [];
    try {
      const relPath = posixRel(file);
      buildRemoteLoraPath(relPath);
      const primaryPath = typeof output === 'string' && typeof primary === 'string'
        ? posixRel(path.join(path.relative(outputRoot, output), primary)) : undefined;
      return [{ relPath, index, primary: primaryPath === relPath || primary === relPath }];
    } catch { return []; }
  });
}

async function existingOwnedFile(root: string, filename: string): Promise<string> {
  const real = await fs.promises.realpath(filename);
  const stat = await fs.promises.lstat(filename);
  if (stat.isSymbolicLink() || !stat.isFile() || !within(root, real)) throw new Error('权重文件不可安全读取');
  return real;
}

async function resolveDelivery(ctx: PluginContext, outputRoot: string, selection: DeliverySelection): Promise<VerifiedDelivery> {
  if (!getTrainerWorkload(ctx)) throw new Error('训练插件未启用，请清除原交付选择');
  const run = ctx.runs.getRun(selection.runId);
  const state = run && deliveryState(run);
  if (!run || !state || typeof state.manifestSha256 !== 'string' || !SHA.test(state.manifestSha256)
    || typeof run.metrics.localOutputPath !== 'string') throw new Error('这次训练交付未通过核验或已不可用');
  const choices = readDeliveryChoices(run, outputRoot);
  const selected = selection.index !== undefined
    ? choices.find((item) => item.index === selection.index)
    : choices.find((item) => item.primary) ?? (choices.length === 1 ? choices[0] : undefined);
  if (!selected) throw new Error('未找到指定的交付权重，请返回训练重新选择');
  try {
    const root = await fs.promises.realpath(outputRoot);
    const out = await fs.promises.realpath(run.metrics.localOutputPath);
    if (!within(root, out) || (await fs.promises.lstat(run.metrics.localOutputPath)).isSymbolicLink()) throw new Error();
    const lexical = path.resolve(root, ...selected.relPath.split('/'));
    if (!within(out, lexical)) throw new Error();
    const localPath = await existingOwnedFile(out, lexical);
    const manifestPath = await existingOwnedFile(out, path.join(out, 'run_manifest.json'));
    if ((await fs.promises.stat(manifestPath)).size > 16 * 1024 * 1024) throw new Error();
    const manifestBytes = await fs.promises.readFile(manifestPath);
    if (sha256(manifestBytes) !== state.manifestSha256.toLowerCase()) throw new Error();
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as unknown;
    if (!isRecord(manifest) || (manifest.schemaVersion !== 2 &&
        !(manifest.schemaVersion===3&&manifest.engineId==='stelaxis.training-engine'&&run.engineId===manifest.engineId))
        || manifest.runId !== run.id || !Array.isArray(manifest.artifacts)) throw new Error();
    const expectedFile = posixRel(path.relative(out, lexical));
    const matching = manifest.artifacts.filter((item) => {
      const file = valueOf(item, 'file');
      return typeof file === 'string' && matchesRelative(file, expectedFile);
    });
    const record = matching[0];
    const bytes = valueOf(record, 'bytes'), digest = valueOf(record, 'sha256');
    if (matching.length !== 1 || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0 || typeof digest !== 'string' || !SHA.test(digest)) throw new Error();
    return {
      selection, localPath, relPath: selected.relPath, fileName: path.posix.basename(expectedFile),
      remotePath: buildRemoteLoraPath(selected.relPath), bytes, sha256: digest.toLowerCase(),
    };
  } catch {
    throw new Error('交付权重或冻结清单已移动、变更或不可读取，请恢复原件');
  }
}

async function verifyBytes(filename: string, delivery: VerifiedDelivery, signal?: AbortSignal): Promise<void> {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filename, { signal })) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > delivery.bytes) throw new Error('交付权重与原清单不符');
    hash.update(chunk);
  }
  if (bytes !== delivery.bytes || hash.digest('hex') !== delivery.sha256) throw new Error('交付权重与原清单不符');
}

export async function prepareDeliveredLora(ctx: PluginContext, outputRoot: string, selection: DeliverySelection, signal?: AbortSignal): Promise<PreparedDelivery> {
  const delivery = await resolveDelivery(ctx, outputRoot, selection);
  const temp = await fs.promises.realpath(os.tmpdir());
  const scratch = await fs.promises.mkdtemp(path.join(temp, 'stelaxis-comfy-handoff-'));
  const dispose = () => {
    if (path.dirname(scratch) === temp && path.basename(scratch).startsWith('stelaxis-comfy-handoff-')) {
      try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 2 }); } catch { /* owned cache cleanup */ }
    }
  };
  try {
    const localPath = path.join(scratch, 'verified.safetensors');
    await fs.promises.copyFile(delivery.localPath, localPath, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    await verifyBytes(localPath, delivery, signal);
    if (!getTrainerWorkload(ctx) || signal?.aborted) throw new Error();
    return { ...delivery, localPath, dispose };
  } catch {
    dispose();
    throw new Error('交付权重不可用或与冻结清单不符');
  }
}

export async function uploadDeliveredLora(provider: ComputeProvider, session: ComputeSession, file: PreparedDelivery, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('操作已取消');
  await provider.uploadFile(session, file.localPath, file.remotePath, { signal });
}

function modelDirectory(category: string, role: ModelAssetSource['role']): string {
  if (category === 'base_model' && (role === 'unet' || role === 'transformer')) return 'diffusion_models';
  if (category === 'base_model' && role === 'repo') return 'checkpoints';
  if (category === 'lora' && role === 'lora_base') return 'loras';
  if (category === 'vae' && role === 'vae') return 'vae';
  if (category === 'text_encoder' && (role === 'text_encoder' || role === 'text_encoder_2')) return 'text_encoders';
  if (category === 'controlnet' && role === 'auxiliary') return 'controlnet';
  throw new Error('收藏分类与模型角色不匹配，请在存储中核对');
}

export async function resolveComfyFavorite(ctx: PluginContext, id: string, expectedIdentity?: string): Promise<ResolvedComfyFavorite> {
  const current = ctx.registry.listStorageProviders().find((provider) => provider.resolveStorageFavorite);
  if (!current?.resolveStorageFavorite) throw new Error('存储插件未启用，请清除收藏后使用默认环境');
  const favorite = await current.resolveStorageFavorite(id).catch(() => null);
  if (!favorite || favorite.id !== id || !ctx.registry.listStorageProviders().includes(current)) throw new Error('收藏已移除或存储已停用，请重新选择');
  const identity = StorageFavoriteIdentitySchema.safeParse(favorite.identity);
  if (!identity.success || (expectedIdentity !== undefined && expectedIdentity !== identity.data)) throw new Error('收藏内容已变化，请返回存储重新选择');
  const parsed = ModelAssetSourceSchema.safeParse(favorite.asset);
  if (!parsed.success) throw new Error('收藏来源不完整，请在存储中核对');
  const asset = parsed.data;
  let selectedFile = asset.filename;
  if (!selectedFile && asset.sourceType === 'direct_url') {
    try { selectedFile = decodeURIComponent(new URL(asset.repoOrUrl).pathname).split('/').at(-1); }
    catch { throw new Error('收藏链接不可安全使用'); }
  }
  const targetFile = selectedFile ?? '';
  const parts = targetFile.split('/');
  if (parts.some((segment) => !/^[A-Za-z0-9._@+-]{1,176}$/.test(segment) || segment === '.' || segment.includes('..'))
    || !SAFE_MODEL_FILE.test(parts.at(-1) ?? '') || asset.sourceType === 'local_path') throw new Error('请选择指向单个模型文件的云端收藏');
  if (asset.sourceType === 'direct_url') {
    try { validateHttpsRepoUrl(asset.repoOrUrl, { allowQuery: true }); }
    catch { throw new Error('收藏链接不可安全使用'); }
  }
  const group = modelDirectory(favorite.category, asset.role);
  const secrets = ['hfToken', 'civitaiToken', 'modelscopeToken'].map((key) => ctx.settings.getCore<string>(key, '')).filter(Boolean);
  const name = favorite.name;
  const label = typeof name === 'string' && /^[\p{L}\p{N} ._()/-]{1,80}$/u.test(name)
    && !/\b(?:hf|ghp|sk)_[\w-]{8,}\b/i.test(name) && !secrets.some((secret) => name.includes(secret)) ? name : '已选模型收藏';
  return {
    id, identity: identity.data, label, category: favorite.category, targetFile,
    asset: { ...asset, filename: targetFile, targetSubdir: '' },
    targetDir: COMFY_MODELS_DIR + '/' + group, provider: current,
  };
}

export interface PreparedComfyLinks {
  delivery?: PreparedDelivery;
  favorite?: ResolvedComfyFavorite;
}
export async function prepareComfyLinks(ctx: PluginContext, outputRoot: string, selection: ComfyLinkedSelection, signal?: AbortSignal): Promise<PreparedComfyLinks> {
  if (selection.storageFavorite && !selection.storageFavoriteIdentity) throw new Error('收藏缺少原选择标识，请返回存储重新选择');
  const favorite = selection.storageFavorite
    ? await resolveComfyFavorite(ctx, selection.storageFavorite, selection.storageFavoriteIdentity) : undefined;
  const delivery = selection.deliverySelection ? await prepareDeliveredLora(ctx, outputRoot, selection.deliverySelection, signal) : undefined;
  return { favorite, delivery };
}

export function createManualAssetGuard(ctx: PluginContext, paths: string[], hasCloudModels: boolean,
  getRoots: () => Parameters<typeof resolveLocalLoraFile>[1]) {
  const storage = hasCloudModels ? ctx.registry.getStorageProvider() : null;
  return () => {
    if (hasCloudModels && (!storage || ctx.registry.getStorageProvider() !== storage)) {
      throw new Error('已选云端模型不可用，请返回并重新选择');
    }
    if (paths.length && paths.some((file) => !resolveLocalLoraFile(file, getRoots()))) {
      throw new Error('已选本机 LoRA 不可用，请恢复文件或重新选择');
    }
  };
}

export async function refreshFavoriteSelection(ctx: PluginContext, favorite: ResolvedComfyFavorite): Promise<ResolvedComfyFavorite> {
  const latest = await resolveComfyFavorite(ctx, favorite.id, favorite.identity);
  if (latest.provider !== favorite.provider) throw new Error('存储插件已切换，请重新选择收藏');
  return latest;
}

export function ensureLinksActive(ctx: PluginContext, links: PreparedComfyLinks): void {
  if (links.delivery && !getTrainerWorkload(ctx)) throw new Error('训练插件已停用，请重新选择');
  if (links.favorite && !ctx.registry.listStorageProviders().includes(links.favorite.provider)) throw new Error('存储插件已切换，请重新选择收藏');
}

export function parseComfyLinkedSelection(raw: unknown): { ok: true; selection: ComfyLinkedSelection } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: '选择请求必须为 JSON 对象' };
  const delivery = raw.deliverySelection === undefined ? undefined : parseDeliverySelection(raw.deliverySelection);
  if (delivery === null) return { ok: false, error: '交付权重标识无效' };
  const storage = raw.storageFavorite === undefined ? undefined : StorageFavoriteIdSchema.safeParse(raw.storageFavorite);
  if (storage && !storage.success) return { ok: false, error: '模型收藏标识无效' };
  const identity = raw.storageFavoriteIdentity === undefined ? undefined : StorageFavoriteIdentitySchema.safeParse(raw.storageFavoriteIdentity);
  if (identity && (!identity.success || !storage?.success)) return { ok: false, error: '模型收藏身份无效' };
  return { ok: true, selection: {
    ...(delivery ? { deliverySelection: delivery } : {}),
    ...(storage?.success ? { storageFavorite: storage.data } : {}),
    ...(identity?.success ? { storageFavoriteIdentity: identity.data } : {}),
  } };
}

export async function previewComfyLinkedSelection(ctx: PluginContext, output: string, raw: unknown, signal?: AbortSignal): Promise<ComfySelectionPreview> {
  const parsed = parseComfyLinkedSelection(raw);
  if (!parsed.ok) return parsed;
  const { deliverySelection, storageFavorite, storageFavoriteIdentity } = parsed.selection;
  try {
    const delivery = deliverySelection ? await resolveDelivery(ctx, output, deliverySelection) : undefined;
    if (delivery) await verifyBytes(delivery.localPath, delivery, signal);
    const storage = storageFavorite ? await resolveComfyFavorite(ctx, storageFavorite, storageFavoriteIdentity) : undefined;
    if (delivery && !getTrainerWorkload(ctx)) throw new Error('训练插件已停用，请清除原交付选择');
    if (signal?.aborted) return { ok: false, error: '已取消核对' };
    return {
      ok: true,
      ...(delivery ? { delivery: { label: '训练交付', fileName: delivery.fileName } } : {}),
      ...(storage ? { storage: { label: storage.label, category: storage.category, identity: storage.identity } } : {}),
    };
  } catch (e) {
    const reason = e instanceof Error && /^[\p{Script=Han} ，、]+$/u.test(e.message) ? e.message : '关联模型不可用，请重新选择';
    return { ok: false, error: reason };
  }
}

