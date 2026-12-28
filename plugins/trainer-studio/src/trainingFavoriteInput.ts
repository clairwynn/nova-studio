import { StorageFavoriteIdSchema, StorageFavoriteIdentitySchema } from '@stelaxis/plugin-sdk';
import type { ParseResult } from './requestSchemas.js';

export interface TrainingFavoriteInput {
  storageFavorite?: string;
  storageFavoriteIdentity?: string;
}

export function parseTrainingFavoriteInput(input: Record<string, unknown>): ParseResult<TrainingFavoriteInput> {
  if (input.storageFavorite === undefined && input.storageFavoriteIdentity === undefined) return { success: true, data: {} };
  const id = StorageFavoriteIdSchema.safeParse(input.storageFavorite);
  const identity = StorageFavoriteIdentitySchema.safeParse(input.storageFavoriteIdentity);
  if (!id.success || !identity.success) return { success: false, error: '请在模型收藏中重新选择并确认模型源' };
  return { success: true, data: { storageFavorite: id.data, storageFavoriteIdentity: identity.data } };
}
