import { z } from 'zod';
import {
  ModelAssetRoleSchema,
  ModelAssetSourceSchema,
  ModelAssetSourceTypeSchema,
  StorageFavoriteIdSchema,
  type CloudDownloadStage,
  type ComputeProvider,
  type EnsureAssetsRequest,
  type EnsureAssetsResult,
  type ModelAssetSource,
  type StelaxisEvent,
  type ScopedLogger,
  type SourceAccessCheckOptions,
  type SourceAccessCheckResult,
} from '@stelaxis/plugin-sdk';

export const STORAGE_PLUGIN_ID = 'stelaxis.storage-cloud';
export const STORAGE_DISPLAY_NAME = '模型与存储';
export const DEFAULT_HF_ENDPOINT = 'https://huggingface.co';
export const HF_MIRROR_ENDPOINT = 'https://hf-mirror.com';
export const DEFAULT_REMOTE_CACHE_DIR = '/content/drive/MyDrive/StelaxisCache';
export const DEFAULT_DOWNLOAD_CONCURRENCY = 8;
export const MIN_DOWNLOAD_CONCURRENCY = 1;
export const MAX_DOWNLOAD_CONCURRENCY = 16;
export const PROGRESS_MARKER = '__STELAXIS_DL__';
export const P12_ARCHIVE_UNAVAILABLE_ERROR = '产物多目标归档将在 Phase 12 启用';

const emptyToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((val) => (typeof val === 'string' && val.trim() === '' ? undefined : val), schema);

export const CloudSourceTypeSchema = z.enum(['huggingface', 'modelscope', 'civitai', 'direct_url']);
export type CloudSourceType = z.infer<typeof CloudSourceTypeSchema>;

export const ModelSourceCategorySchema = z.enum(['base_model', 'vae', 'lora', 'text_encoder', 'controlnet', 'other']);
export type ModelSourceCategory = z.infer<typeof ModelSourceCategorySchema>;

export const SourceIdSchema = StorageFavoriteIdSchema;

export const Sha256Schema = z.string().trim().regex(/^[0-9a-f]{64}$/i, 'SHA-256 必须为 64 位十六进制字符');

const modelSummaryFields={
  precision:z.string().trim().min(1).max(40).optional(),
  family:z.string().trim().min(1).max(80).optional(),
  variant:z.string().trim().min(1).max(80).optional(),
  architecture:z.string().trim().min(1).max(80).optional(),
  pairedAssets:z.array(ModelAssetSourceSchema).max(32).optional(),
};

export const ModelSourceEntrySchema = z.object({
  ...modelSummaryFields,
  id: SourceIdSchema,
  name: z.string().trim().min(1, '模型名称不能为空').max(80, '模型名称不能超过 80 字符'),
  category: ModelSourceCategorySchema.default('base_model'),
  role: ModelAssetRoleSchema.default('transformer'),
  sourceType: CloudSourceTypeSchema,
  repoOrUrl: z.string().trim().min(1, '源地址不能为空').max(1024, '源地址过长'),
  revision: z.string().trim().min(1).max(128).default('main'),
  filename: z.string().trim().min(1).max(512).optional(),
  targetSubdir: z.string().trim().max(256).default(''),
  requiresAuth: z.boolean().default(false),
  sha256: Sha256Schema.optional(),
  approxBytes: z.number().nonnegative().finite().optional(),
  fileCount: z.number().int().positive().max(1_000_000).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).default([]),
  note: z.string().trim().max(240).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type ModelSourceEntry = z.infer<typeof ModelSourceEntrySchema>;

export const CreateModelSourceInputSchema = z.object({
  ...modelSummaryFields,
  id: emptyToUndefined(SourceIdSchema.optional()),
  name: z.string().trim().min(1, '请填写模型名称').max(80, '模型名称不能超过 80 字符'),
  category: ModelSourceCategorySchema.default('base_model'),
  role: ModelAssetRoleSchema.default('transformer'),
  sourceType: CloudSourceTypeSchema,
  repoOrUrl: z.string().trim().min(1, '请填写仓库 ID 或下载链接').max(1024, '源地址过长'),
  revision: emptyToUndefined(z.string().trim().min(1).max(128).optional()),
  filename: emptyToUndefined(z.string().trim().min(1).max(512).optional()),
  targetSubdir: z.string().trim().max(256).optional(),
  requiresAuth: z.boolean().optional(),
  sha256: emptyToUndefined(Sha256Schema.optional()),
  approxBytes: z.number().nonnegative().finite().optional(),
  fileCount: z.number().int().positive().max(1_000_000).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).optional(),
  note: emptyToUndefined(z.string().trim().max(240).optional()),
});
export type CreateModelSourceInput = z.input<typeof CreateModelSourceInputSchema>;
export type ParsedCreateModelSourceInput = z.infer<typeof CreateModelSourceInputSchema>;

export const CheckAccessRequestSchema = z
  .object({
    sourceId: emptyToUndefined(SourceIdSchema.optional()),
    sourceType: ModelAssetSourceTypeSchema.optional(),
    repoOrUrl: emptyToUndefined(z.string().trim().min(1).max(1024).optional()),
    revision: emptyToUndefined(z.string().trim().min(1).max(128).optional()),
    filename: emptyToUndefined(z.string().trim().min(1).max(512).optional()),
    preferMirror: z.boolean().optional(),
    requiresAuth: z.boolean().optional(),
    token: emptyToUndefined(z.string().max(512).optional()),
  })
  .superRefine((data, ctx) => {
    if (!data.sourceId && (!data.sourceType || !data.repoOrUrl)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '请提供 sourceId 或同时提供 sourceType 与 repoOrUrl',
      });
    }
  });
export type CheckAccessRequest = z.infer<typeof CheckAccessRequestSchema>;

export const DownloadToSessionRequestSchema = z
  .object({
    forceRefresh:z.boolean().optional(),
    sessionId: emptyToUndefined(z.string().trim().min(1).max(128).optional()),
    sessionName: emptyToUndefined(z.string().trim().min(1).max(128).optional()),
    providerId: emptyToUndefined(z.string().trim().min(1).max(64).optional()),
    sourceIds: z.array(SourceIdSchema).max(16).optional(),
    assets: z.array(ModelAssetSourceSchema).max(16).optional(),
    remoteTargetDir: z.string().trim().min(1).max(512).default('/content/models'),
    preferMirror: z.boolean().optional(),
    useRemoteCache: z.boolean().optional(),
    concurrency: z.number().int().min(MIN_DOWNLOAD_CONCURRENCY).max(MAX_DOWNLOAD_CONCURRENCY).optional(),
  })
  .superRefine((data, ctx) => {
    if ((data.sourceIds?.length ?? 0) === 0 && (data.assets?.length ?? 0) === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '请至少指定一个模型源（sourceIds 或 assets）' });
    }
  });
export type DownloadToSessionRequest = z.infer<typeof DownloadToSessionRequestSchema>;

export const ArchiveArtifactTargetsSchema = z.object({
  localOutputDir: emptyToUndefined(z.string().trim().min(1).max(1024).optional()),
  comfyLoraDir: emptyToUndefined(z.string().trim().min(1).max(1024).optional()),
  cloudDriveSubdir: emptyToUndefined(z.string().trim().min(1).max(256).optional()),
});
export const ArchiveArtifactRequestSchema = z.object({
  localArtifactDir: z.string().trim().min(1, '请提供本地训练产物目录').max(1024),
  runId: z.string().trim().min(1, '请提供任务 runId').max(128),
  jobName: z.string().trim().min(1, '请提供任务名称 jobName').max(128),
  targets: ArchiveArtifactTargetsSchema,
  useDefaultComfyLoraDir: z.boolean().optional(),
});
export type ArchiveArtifactHttpRequest = z.infer<typeof ArchiveArtifactRequestSchema>;

export interface CacheEntryItem {
  role?:ModelAssetSource['role'];targetSubdir?:string;requiresAuth?:boolean;
  sourceKey?:string;
  key: string; sourceType: CloudSourceType; repoOrUrl: string; revision: string; filename: string;
  mode: 'file' | 'repo'; name: string; sizeBytes: number; location: string; fileCount: number;
  valid: boolean; totalBytes: number; sha256?: string; updatedAt: number; lastHitAt?: number;
}
export interface CacheStatusResponse {
  staleEntries?:CacheEntryItem[];
  warning?:string;
  sessions?:{id:string;name:string;state:'ready'|'drive_unmounted'|'directory_missing'|'unavailable'}[];
  mode?:import('@stelaxis/plugin-sdk').CacheMode; maxMBps?:number;
  ok: true; enabled: boolean; mounted: boolean; cacheDir: string; writeBack: boolean;
  totalBytes: number; entryCount: number; invalidCount?: number; lastHitAt: number | null; entries: CacheEntryItem[];
}
export interface EvictCacheResponse { ok: true; key: string; evicted: boolean; }

export interface StorageCloudSettings {
  cacheMode?: import('@stelaxis/plugin-sdk').CacheMode;
  maxMBps?: number;
  hfEndpoint: string; civitaiToken: string; modelscopeToken: string; downloadConcurrency: number;
  remoteCacheEnabled: boolean; remoteCacheDir: string; remoteCacheWriteBack: boolean;
  localCacheVolumeDir: string; cloudArchiveRootDir: string; comfyLoraDir: string;
}
export interface ActiveSessionBrief { id: string; name: string; providerId: string; hardware: string; status: string; }
export interface SourceProviderStatus {
  hfEndpoint: string; usingMirror: boolean; hfTokenConfigured: boolean; modelscopeTokenConfigured: boolean;
  civitaiTokenConfigured: boolean; downloadConcurrency: number; computeAvailable: boolean; activeSessions: ActiveSessionBrief[];
  trainFavoritesAvailable?: boolean;
  remoteCacheEnabled?: boolean; remoteCacheWriteBack?: boolean;
}
export type ListedModelSource = ModelSourceEntry & { identity?: string; place?: '仅云端链接' | '本机缓存' | '云盘缓存' | '会话临时盘' };
export interface ListSourcesResponse { ok: true; sources: ListedModelSource[]; status: SourceProviderStatus; }
export interface CreateSourceResponse { ok: true; source: ModelSourceEntry; }
export interface DeleteSourceResponse { ok: true; id: string; }
export interface ProbeMetadata {
  contentLength?:number; linkedSize?:number; repoCommit?:string; etag?:string; contentType?:string; contentDisposition?:string;
}
export interface CheckAccessResponse extends SourceAccessCheckResult { endpoint?: string;metadata?:ProbeMetadata; }
export interface DownloadToSessionResponse extends EnsureAssetsResult { sessionId?: string; sessionName?: string; }
export interface ModelLibraryOptions { dataDir: string; fileName?: string; logger?: Pick<ScopedLogger, 'info' | 'warn' | 'error'>; }
export interface ModelLibraryFilter { category?: ModelSourceCategory; sourceType?: CloudSourceType; query?: string; }
export interface ModelLibrary {
  readonly filePath: string;
  list(filter?: ModelLibraryFilter): ModelSourceEntry[];
  get(id: string): ModelSourceEntry | null;
  add(input: CreateModelSourceInput): ModelSourceEntry;
  remove(id: string): boolean;
}
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export interface SourceCredentials { hfToken?: string; modelscopeToken?: string; civitaiToken?: string; }
export interface SourceResolveOptions { hfEndpoint?: string; preferMirror?: boolean; }
export type SourceDownloadMode = 'file' | 'repo';

export interface ResolvedSourcePlan {
  asset: ModelAssetSource;
  sourceType: CloudSourceType;
  downloadMode: SourceDownloadMode;
  sourceLabel: string;
  probeUrl: string;
  downloadUrl?: string;
  hfEndpoint?: string;
  hfRepoId?: string;
  msRepoId?: string;
  civitaiModelVersionId?: string;
  targetRelPath: string;
  authKind: 'hf' | 'modelscope' | 'civitai' | 'none';
}

export interface SourceCheckOptions extends SourceAccessCheckOptions {
  hfEndpoint?: string;
  followRedirects?: boolean;
  fetchImpl?: FetchLike;
}

export interface ParsedDownloadProgressEvent {
  transferMode?: 'segments' | 'stream';
  role: string;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  stage: CloudDownloadStage;
  cacheHit: boolean;
}

export interface RemoteDownloadScriptResult {
  taskId: string;
  secretFilePath: string;
  script: string;
  resolvedPaths: Record<string, string>;
  partPaths: string[];
  plans: ResolvedSourcePlan[];
  concurrency: number;
}

export interface RemoteDownloadOptions {
  maxMBps?: number;
  computeProvider: ComputeProvider | null;
  request: EnsureAssetsRequest;
  hfEndpoint?: string;
  modelscopeToken?: string;
  concurrency?: number;
  remoteCacheEnabled?: boolean;
  remoteCacheDir?: string;
  remoteCacheWriteBack?: boolean;
  runId?: string;
  onEmitEvent?: (event: Extract<StelaxisEvent, { type: 'storage.download.progress' }>) => void;
  logger?: Pick<ScopedLogger, 'info' | 'warn' | 'error'>;
  taskId?: string;
}
