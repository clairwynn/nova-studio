import type { ModelAssetSource } from './modelProfile.js';

export type CatalogSource = 'hf' | 'modelscope' | 'civitai';
export type CatalogSelection = {
  source: CatalogSource;
  repo: string;
  revision: string;
  filename?: string;
  fileId?: string;
  requiresAuth?: boolean;
};
export type CatalogProofRequest = {
  location: CatalogSelection | ModelAssetSource;
  role?: ModelAssetSource['role'];
  expectedRevision?: string;
  expectedCommit?: string;
  expectedSnapshotSha256?: string;
} & (
  | { kind: 'file' }
  | { kind: 'json' }
  | { kind: 'directory'; directory: string; include?: string[] }
);
export interface CatalogSafeTensorProof {
  headerBytes: number;
  headerSha256: string;
  dataBytes: number;
  report: {
    architecture: 'weights' | 'adapter' | 'gguf' | 'sharded';
    tensors?: number;
    layers?: number;
    precision?: string;
    precisionBreakdown?: { dtype: string; tensors: number; bytes: number }[];
    shards?: string[];
  };
  tensors: { name: string; dtype: string; shape: number[] }[];
}
export interface CatalogFileProof {
  filename: string;
  bytes: number;
  sha256: string;
  asset: ModelAssetSource;
  safetensors?: CatalogSafeTensorProof;
}
export interface CatalogSourceProof {
  source: CatalogSource;
  repo: string;
  revision: string;
  commit?: string;
  snapshotSha256: string;
  files: CatalogFileProof[];
  indexes: { filename: string; shards: string[] }[];
  json?: Record<string, unknown>;
}
export interface CatalogShardIndexProof {
  revision: string;
  indexSha256: string;
  indexBytes: number;
  shards: { filename: string; approxBytes: number; sha256: string; requiresAuth: boolean }[];
}
export interface CatalogProofOptions { signal?: AbortSignal }

export type CatalogListQuery = Pick<CatalogSelection, 'source' | 'repo' | 'revision' | 'requiresAuth'>;
export type CatalogExactSelection = CatalogSelection & { filename: string };
export interface CatalogVerificationListing {
  source: CatalogSource;
  repo: string;
  revision: string;
  commit?: string;
  snapshotSha256: string;
  requiresAuth: boolean;
  files: Array<{
    path: string;
    bytes?: number;
    sha256?: string;
    sourceUrl?: string;
    fileId?: string;
    requiresAuth: boolean;
  }>;
}
export type CatalogFileReadRequest = {
  selection: CatalogExactSelection;
  expectedSnapshotSha256: string;
} & (
  | { kind: 'access' | 'header' }
  | { kind: 'small'; limit: number }
);
export interface CatalogFileReadResult {
  file: CatalogFileProof;
  commit?: string;
  raw?: Uint8Array;
}
