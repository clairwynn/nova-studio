import type {ModelAssetSource} from '@stelaxis/plugin-sdk';
import type {TensorLayout} from './modelHeaderProbe.js';
import type {CatalogSource,HeaderReport} from './catalogTypes.js';

export interface CatalogSelection {
  source:CatalogSource;
  repo:string;
  revision:string;
  filename?:string;
  fileId?:string;
  requiresAuth?:boolean;
}

export type CatalogProofRequest = {
  location:CatalogSelection | ModelAssetSource;
  role?:ModelAssetSource['role'];
  expectedRevision?:string;
  expectedCommit?:string;
  expectedSnapshotSha256?:string;
} & (
  {kind:'file' | 'json'} |
  {kind:'directory'; directory:string; include?:string[]}
);

export interface CatalogFileProof {
  filename:string;
  bytes:number;
  sha256:string;
  asset:ModelAssetSource;
  safetensors?:{
    headerBytes:number;
    headerSha256:string;
    dataBytes:number;
    report:HeaderReport;
    tensors:TensorLayout[];
  };
}

export interface CatalogSourceProof {
  source:CatalogSource;
  repo:string;
  revision:string;
  commit?:string;
  snapshotSha256:string;
  files:CatalogFileProof[];
  indexes:{filename:string; shards:string[]}[];
  json?:Record<string,unknown>;
}

export interface CatalogShardIndexProof {
  revision:string;
  indexSha256:string;
  indexBytes:number;
  shards:{filename:string;approxBytes:number;sha256:string;requiresAuth:boolean}[];
}

export interface CatalogProofOptions {signal?:AbortSignal;}


export type CatalogListQuery=Pick<CatalogSelection,'source'|'repo'|'revision'|'requiresAuth'>;
export type CatalogExactSelection=CatalogSelection & {filename:string;};
export interface CatalogListedFile {
  path:string;
  bytes?:number;
  sha256?:string;
  sourceUrl?:string;
  fileId?:string;
  requiresAuth:boolean;
}
export interface CatalogVerificationListing {
  source:CatalogSource;
  repo:string;
  revision:string;
  commit?:string;
  snapshotSha256:string;
  requiresAuth:boolean;
  files:CatalogListedFile[];
}
export type CatalogFileReadRequest = {
  selection:CatalogExactSelection;
  expectedSnapshotSha256:string;
} & (
  {kind:'access' | 'header'} |
  {kind:'small'; limit:number}
);
export interface CatalogFileReadResult {
  file:CatalogFileProof;
  commit?:string;
  raw?:Uint8Array;
}
