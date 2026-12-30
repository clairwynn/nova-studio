import type { CatalogFileReadRequest, CatalogFileReadResult, CatalogListQuery, CatalogProofOptions,
  CatalogProofRequest, CatalogShardIndexProof, CatalogSourceProof, CatalogVerificationListing } from './catalogProof.js';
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
  precision?:string;
  family?:string;
  variant?:string;
  architecture?:string;
  pairedAssets?:ModelAssetSource[];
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
  metadata?: {
    contentLength?:number;
    linkedSize?:number;
    repoCommit?:string;
    etag?:string;
    contentType?:string;
    contentDisposition?:string;
  };
}

export type CacheMode = 'ephemeral' | 'local' | 'remote_drive';
export type DownloadTaskAction = 'pause' | 'resume' | 'cancel' | 'retry';

export interface UploadLocalToSessionRequest {
  useVerifiedCache?: boolean;
  session: ComputeSession;
  localPath: string;
  remoteTargetPath: string;
  expectedSha256?: string;
  signal?: AbortSignal;
}

export interface UploadLocalToSessionResult {
  ok: boolean;
  remotePath: string;
  bytes: number;
  sha256: string;
  error?: string;
}

export interface ArtifactEntry {
  id: string;
  kind: 'weight' | 'comfy_output';
  filename: string;
  localPath: string;
  bytes: number;
  sha256: string;
  createdAt: number;
  starred: boolean;
  note?: string;
  previewUrl?: string;
  runId?: string;
  modelPackId?: string;
}

export interface ArtifactFilter {
  kind?: ArtifactEntry['kind'];
  starred?: boolean;
  query?: string;
}

export interface ReturnFileRequest {
  session: ComputeSession;
  remotePath: string;
  localPath: string;
  expected: {bytes:number;sha256:string};
  signal?: AbortSignal;
}
export interface ReturnedFile { path:string;bytes:number;sha256:string; }
export interface StorageCloudV3Extensions {
  listCatalogFiles(query: CatalogListQuery, options?: CatalogProofOptions): Promise<CatalogVerificationListing>;
  readCatalogFile(request: CatalogFileReadRequest, options?: CatalogProofOptions): Promise<CatalogFileReadResult>;
  resolveCivitaiModelForVersion(version: string, requiresAuth: boolean, options?: CatalogProofOptions): Promise<string>;
  inspectCatalogShardIndex(asset: ModelAssetSource, options?: CatalogProofOptions): Promise<CatalogShardIndexProof>;
  verifyCatalogSource(request: CatalogProofRequest, options?: CatalogProofOptions): Promise<CatalogSourceProof>;
  listModelSources():Promise<StorageFavorite[]>;
  returnFile(req:ReturnFileRequest):Promise<ReturnedFile>;
  uploadLocalToSession(req: UploadLocalToSessionRequest): Promise<UploadLocalToSessionResult>;
  enqueueDownloads(req: EnsureAssetsRequest): Promise<{ taskIds: string[] }>;
  controlDownloadTask(taskId: string, action: DownloadTaskAction): Promise<boolean>;
  listArtifacts(filter?: ArtifactFilter): Promise<ArtifactEntry[]>;
  readArtifactManifest(artifactId: string): Promise<Record<string, unknown> | null>;
  deleteArtifact(artifactId: string): Promise<boolean>;
  getCacheMode(): CacheMode;
  listSessionCache(session:ComputeSession,signal?:AbortSignal):Promise<CachedModelEntry[]>;
  evictSessionCache(session:ComputeSession,key:string,signal?:AbortSignal):Promise<boolean>;
  getLocalCacheDirectory():string|undefined;
  getRemoteCacheDirectory():string|undefined;
}

export interface StorageCloudProvider extends Partial<StorageCloudV3Extensions> {
  readonly id: string;
  readonly displayName: string;
  ensureAssetsOnSession(req: EnsureAssetsRequest): Promise<EnsureAssetsResult>;
  listCachedModels(): Promise<CachedModelEntry[]>;
  resolveStorageFavorite?(id: string): Promise<StorageFavorite | null>;
  evictCacheEntry(key: string): Promise<boolean>;
  archiveArtifacts(req: ArchiveArtifactRequest): Promise<ArchiveArtifactResult>;
  checkSourceAccess(opts: SourceAccessCheckOptions): Promise<SourceAccessCheckResult>;
}
