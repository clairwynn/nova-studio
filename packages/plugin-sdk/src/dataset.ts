export interface DatasetRecord {
  id: string;
  name: string;
  localPath: string;
  importMode: 'folder' | 'junction' | 'archive';
  sourcePath?: string | null;
  fileCount: number;
  totalBytes: number;
  createdAt: number;
}

export interface DatasetProvider {
  readonly id: string;
  listDatasets(): Promise<DatasetRecord[]>;
  getDataset(idOrName: string): Promise<DatasetRecord | null>;
}

export interface TaggerBackend {
  id: string;
  kind: 'local' | 'api';
  name: string;
  ready: boolean;
  detail: string;
}

export interface TagJobRequest {
  datasetId: string;
  backendId: string;
  mode: 'tags' | 'natural' | 'hybrid' | 'video_frames';
  scope: 'missing' | 'selected' | 'all';
  selectedFiles?: string[];
  overwriteMode: 'skip' | 'append' | 'overwrite';
  triggerPrefix?: string;
}

export interface RewriteCaptionRequest {
  backendId: string;
  text: string;
  maxLength?: number;
  stylePrompt?: string;
}

export interface DatasetTaggerProvider {
  readonly id: string;
  listBackends(): Promise<TaggerBackend[]>;
  startTagJob(req: TagJobRequest): Promise<{ jobId: string }>;
  cancelTagJob(jobId: string): Promise<boolean>;
  rewriteCaption(req: RewriteCaptionRequest): Promise<{ text: string }>;
}

export interface CollectJobRequest {
  targetDatasetDir: string;
  tags: string[];
  preset: 'character' | 'style' | 'denoise' | 'none';
  sort: 'score' | 'favcount' | 'new';
  minResolution?: number;
  rating?: string[];
  maxCount: number;
}

export interface DictionaryEntry {
  tag: string;
  zh: string;
  aliases: string[];
  count: number;
}

export interface DatasetCollectorProvider {
  readonly id: string;
  searchDictionary(query: string, limit?: number): Promise<DictionaryEntry[]>;
  startCollectJob(req: CollectJobRequest): Promise<{ jobId: string }>;
  cancelCollectJob(jobId: string): Promise<boolean>;
}
