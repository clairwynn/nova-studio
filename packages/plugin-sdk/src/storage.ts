import type { ComputeSession } from './compute.js';
import { z } from 'zod';
import type { ModelAssetRole, ModelAssetSource } from './modelProfile.js';

export const StorageFavoriteIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, '源 ID 仅允许小写字母、数字、点、下划线和连字符');

export const StorageFavoriteIdentitySchema = z.string().regex(/^[a-f0-9]{64}$/);

export interface StorageFavorite {
  id: string;
  /** Stable identity of the credential-free source, version, and file resolved by this provider. */
  identity: string;
  name: string;
  category: 'base_model' | 'vae' | 'lora' | 'text_encoder' | 'controlnet' | 'other';
  asset: ModelAssetSource;
}

export type CloudDownloadStage =
  | 'checking_cache'
  | 'downloading'
  | 'verifying'
  | 'linking'
  | 'done'
  | 'failed';

export interface CloudDownloadProgress {
  taskId: string;
  assetRole: string;
  sourceLabel: string;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  cacheHit: boolean;
  stage: CloudDownloadStage;
}

export interface EnsureAssetsRequest {
  session: ComputeSession;
  assets: ModelAssetSource[];
  remoteTargetDir: string; // 例如 /content/models/<profileId>
  preferMirror?: boolean;
  useRemoteCache?: boolean; // 命中 Drive / 持久化卷缓存时直接软链或秒复制
  hfToken?: string;
  civitaiToken?: string;
  signal?: AbortSignal;
  onProgress?: (p: CloudDownloadProgress) => void;
}

export interface EnsureAssetsResult {
  ok: boolean;
  resolvedPaths: Record<string, string>; // role -> 云端真实路径
  cacheHits: number;
  downloadedBytes: number;
  elapsedMs: number;
  error?: string;
}

export interface ArchiveArtifactTargets {
  localOutputDir?: string;
  comfyLoraDir?: string;
  cloudDriveSubdir?: string;
}

export interface ArchiveArtifactRequest {
  localArtifactDir: string;
  runId: string;
  jobName: string;
  targets: ArchiveArtifactTargets;
}

export interface ArchiveArtifactDestination {
  target: string;
  path: string;
}

export interface ArchiveArtifactResult {
  ok: boolean;
  destinations: ArchiveArtifactDestination[];
  error?: string;
}

export interface CachedModelEntry {
  key: string;
  repoOrUrl: string;
  sizeBytes: number;
  location: string;
  updatedAt: number;
}

export interface SourceAccessCheckOptions {
  sourceType: ModelAssetSource['sourceType'];
  repoOrUrl: string;
  token?: string;
  revision?: string;
  filename?: string;
  role?: ModelAssetRole;
  requiresAuth?: boolean;
  preferMirror?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SourceAccessCheckResult {
  ok: boolean;
  detail: string;
  statusCode?: number;
}

export interface StorageCloudProvider {
  readonly id: string;
  readonly displayName: string;
  ensureAssetsOnSession(req: EnsureAssetsRequest): Promise<EnsureAssetsResult>;
  listCachedModels(): Promise<CachedModelEntry[]>;
  resolveStorageFavorite?(id: string): Promise<StorageFavorite | null>;
  evictCacheEntry(key: string): Promise<boolean>;
  archiveArtifacts(req: ArchiveArtifactRequest): Promise<ArchiveArtifactResult>;
  checkSourceAccess(opts: SourceAccessCheckOptions): Promise<SourceAccessCheckResult>;
}
