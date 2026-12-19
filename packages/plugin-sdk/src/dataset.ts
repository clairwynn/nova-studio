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
