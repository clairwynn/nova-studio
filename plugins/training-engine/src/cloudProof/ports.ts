import type { StorageCloudProvider, ModelAssetSource } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { bytes, filePath, host, repo, revision, sha } from './schema.js';
import type { CatalogQuery } from './schema.js';

const description = z.string().regex(/^[A-Za-z0-9_ -]{1,32}$/);
export const catalogFile = z.object({
  path: filePath,
  bytes: bytes.optional(),
  sha256: z.string().toLowerCase().pipe(sha).optional(),
  sourceUrl: z.string().max(1200).optional(),
  requiresAuth: z.boolean(),
  fileId: z.string().regex(/^\d{1,24}$/).optional(),
});
export const catalogTree = z.object({
  source: host, repo, revision, commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).optional(),
  requiresAuth: z.boolean(),
  // Other remote files are filtered by path before the file parser is used.
  files: z.array(z.unknown()).max(12_000),
});
export const headerReport = z.object({
  architecture: z.enum(['weights', 'adapter', 'gguf', 'sharded']),
  precision: description.optional(),
  tensors: z.number().int().positive().optional(),
});
export type CatalogFile = z.infer<typeof catalogFile>;
export type CatalogTree = z.infer<typeof catalogTree>;
export type Selection = CatalogQuery & { filename: string; fileId?: string };

type Storage = Pick<StorageCloudProvider, 'resolveStorageFavorite' | 'checkSourceAccess'>;

/** Storage owns source authentication, mirrors, bounded reads and guarded transport. */
export interface CloudModelCatalog {
  civitaiModelForVersion?(version: string, requiresAuth: boolean, signal: AbortSignal): Promise<string>;
  list(query: CatalogQuery, signal: AbortSignal): Promise<unknown>;
  inspect(selection: Selection, signal: AbortSignal): Promise<unknown>;
  readSmall(asset: ModelAssetSource, limit: number, signal: AbortSignal): Promise<Uint8Array>;
}
export interface CloudProofPorts {
  catalog: CloudModelCatalog;
  getStorage(): Storage | undefined;
}
