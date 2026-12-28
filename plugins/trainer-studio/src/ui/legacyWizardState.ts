import { DEFAULT_GPU_TIERS, type CatalogResponse, type DatasetCatalogItem } from './wizardTypes.js';

export const EMPTY_CATALOG: CatalogResponse = {
  engines: [], profiles: [], datasets: [], providers: [], presets: [],
  hasDatasetProvider: true, hasStorageCloud: false, hasWorkflowAutomation: false,
  datasetManagePath: null, gpuTiers: [...DEFAULT_GPU_TIERS], smokeSeenProfileIds: [],
};
export const RESTORED_DIRTY_KEYS: readonly string[] = [
  'jobName', 'triggerWord', 'steps', 'loraRank', 'learningRate', 'resolution',
  'batchSize', 'gradAccum', 'optimizer', 'scheduler', 'dtype', 'seed',
  'quantizeMode', 'cacheTextEmbeddings', 'gradientCheckpointing', 'saveEvery',
  'disableSampling', 'sampleEvery', 'samplePrompts', 'resumeCheckpointPath', 'modelNameOrPath',
];
export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const findUniqueDataset = (datasets: DatasetCatalogItem[], id: string): DatasetCatalogItem | undefined => {
  if (!id) return undefined;
  const matches = datasets.filter((dataset) => dataset.id === id);
  return matches.length === 1 ? matches[0] : undefined;
};
