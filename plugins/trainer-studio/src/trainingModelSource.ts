import { z } from 'zod';
import {
  ModelAssetSourceSchema,
  StorageFavoriteIdSchema,
  StorageFavoriteIdentitySchema,
  type ModelAssetRole,
  type ModelProfile,
  type PluginContext,
  type StorageCloudProvider,
  type StorageFavorite,
  type TrainingEngine,
} from '@stelaxis/plugin-sdk';
import { resolveEngineProfile } from './datasetHealth.js';
import { redactSecretText } from './preflightAuth.js';

const PRIMARY_ROLES: readonly ModelAssetRole[] = ['transformer', 'unet', 'repo', 'lora_base'];
export const UNAVAILABLE_TRAINING_FAVORITE = '所选收藏模型不可用，请重新选择模型源或清除收藏选择';
export const CHANGED_TRAINING_FAVORITE = '所选收藏模型的来源已更改，请重新打开模型收藏确认';

export interface TrainingModelSource {
  profile: ModelProfile;
  favorite?: StorageFavorite;
  storageProvider?: StorageCloudProvider;
}

export async function resolveTrainingModelSource(
  ctx: PluginContext, engine: TrainingEngine, profile: ModelProfile, reference: unknown, identity?: unknown,
): Promise<({ ok: true } & TrainingModelSource) | { ok: false; error: string }> {
  if (reference === undefined && identity === undefined) return { ok: true, profile };
  const id = StorageFavoriteIdSchema.safeParse(reference);
  if (!id.success) return { ok: false, error: '收藏模型标识无效' };
  if (identity !== undefined && !StorageFavoriteIdentitySchema.safeParse(identity).success) {
    return { ok: false, error: CHANGED_TRAINING_FAVORITE };
  }
  if (engine.supportsStorageFavorite !== true) return { ok: false, error: '当前训练引擎无法使用收藏模型' };

  const storageProvider = ctx.registry.getStorageProvider();
  if (!storageProvider?.resolveStorageFavorite) return { ok: false, error: UNAVAILABLE_TRAINING_FAVORITE };
  let favorite: StorageFavorite | null;
  try { favorite = await storageProvider.resolveStorageFavorite(id.data); } catch { favorite = null; }
  if (!favorite || favorite.id !== id.data || ctx.registry.getStorageProvider(storageProvider.id) !== storageProvider) {
    return { ok: false, error: UNAVAILABLE_TRAINING_FAVORITE };
  }
  if (!StorageFavoriteIdentitySchema.safeParse(favorite.identity).success || (identity !== undefined && favorite.identity !== identity)) {
    return { ok: false, error: CHANGED_TRAINING_FAVORITE };
  }
  const parsed = ModelAssetSourceSchema.safeParse(favorite.asset);
  if (!parsed.success || parsed.data.sourceType === 'local_path') return { ok: false, error: UNAVAILABLE_TRAINING_FAVORITE };
  const asset = parsed.data;
  if (favorite.category !== 'base_model' || !PRIMARY_ROLES.includes(asset.role)) {
    return { ok: false, error: '训练仅支持可作为训练主底模的收藏' };
  }

  const previousPrimary = PRIMARY_ROLES.map((role) => profile.assets.find((entry) => entry.role === role)).find(Boolean);
  const assets = [asset, ...profile.assets.filter((entry) => entry !== previousPrimary && entry.role !== asset.role)];
  return { ok: true, profile: { ...profile, assets }, favorite: { ...favorite, asset }, storageProvider };
}

export function isTrainingModelSourceActive(ctx: PluginContext, modelSource?: TrainingModelSource): boolean {
  const storage = modelSource?.storageProvider;
  return !modelSource?.favorite || Boolean(storage && ctx.registry.getStorageProvider(storage.id) === storage);
}

export async function isTrainingModelSourceStillBound(ctx: PluginContext, source?: TrainingModelSource): Promise<boolean> {
  if (!source?.favorite) return true;
  if (!isTrainingModelSourceActive(ctx, source)) return false;
  try {
    const current = await source.storageProvider?.resolveStorageFavorite?.(source.favorite.id);
    return current?.id === source.favorite.id && current.identity === source.favorite.identity && isTrainingModelSourceActive(ctx, source);
  } catch { return false; }
}

const StorageFavoriteBodySchema = z.object({
  engineId: z.unknown().optional(),
  profileId: z.unknown().optional(),
  storageFavorite: z.unknown().optional(),
  storageFavoriteIdentity: z.unknown().optional(),
}).passthrough().nullish();

export function registerTrainingFavoritePreview(ctx: PluginContext): void {
  ctx.registerRoute({
    method: 'POST', path: '/storage-favorite',
    handler: async (req) => {
      const parsedBody = StorageFavoriteBodySchema.safeParse(req.body);
      if (!parsedBody.success) return { body: { ok: false, error: '请选择可用的训练引擎与模型画像' } };
      const input = parsedBody.data;
      const engine = typeof input?.engineId === 'string' ? ctx.registry.getTrainingEngine(input.engineId) : null;
      const profile = engine && typeof input?.profileId === 'string' ? await resolveEngineProfile(engine, input.profileId) : null;
      if (!engine || !profile) return { body: { ok: false, error: '请选择可用的训练引擎与模型画像' } };
      const result = await resolveTrainingModelSource(ctx, engine, profile.profile, input?.storageFavorite, input?.storageFavoriteIdentity);
      if (!result.ok) return { body: result };
      if (!result.favorite) return { body: { ok: false, error: UNAVAILABLE_TRAINING_FAVORITE } };
      const { id, name, asset, identity } = result.favorite;
      const secrets = [ctx.settings.getCore<string>('hfToken', ''), ctx.settings.getCore<string>('civitaiToken', '')];
      return { body: { ok: true, favorite: {
        id, identity, name: redactSecretText(name, secrets), revision: redactSecretText(asset.revision, secrets),
        ...(asset.filename ? { filename: redactSecretText(asset.filename, secrets) } : {}), role: asset.role,
      } } };
    },
  });
}
