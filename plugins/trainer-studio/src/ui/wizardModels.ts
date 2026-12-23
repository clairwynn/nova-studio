import type { DatasetRecord, GpuTier, ModelProfile, ModelProfileDtype, TrainingRecipe } from '@nova/plugin-sdk';
import type { VramBudgetSegment } from '@nova/ui';

export interface DatasetHealthSummary {
  totalImages: number;
  captionedCount: number;
  missingCaptionCount: number;
  emptyCaptionCount: number;
  captionReadErrorCount: number;
  corruptedCount: number;
  smallImageCount: number;
  suggestedResolution: number;
  readyForTraining: boolean;
  captionCoverage: number;
  status: 'ready' | 'warning' | 'error' | 'empty';
}

export type DatasetCatalogItem = DatasetRecord & { providerId: string; health: DatasetHealthSummary | null };
export type ProfileCatalogItem = ModelProfile & { engineId: string };

export interface EngineCatalogItem {
  id: string;
  displayName: string;
  description: string;
  versionInfo: { repoUrl?: string; pinnedRef: string; mode: 'pinned' | 'branch' | 'custom' };
  profiles: ModelProfile[];
  recipes: TrainingRecipe[];
  supportsProfileImport: boolean;
  supportsUpdateCheck: boolean;
}

export interface ProviderCatalogItem {
  id: string;
  displayName: string;
  supportsStorageMount: boolean;
  supportsDirTransfer: boolean;
}

export interface GpuTierOption {
  tier: GpuTier;
  vramGb: number;
  label: string;
  isProtected?: boolean;
}

export interface UserTrainingPreset {
  id: string;
  name: string;
  engineId: string;
  profileId: string;
  hardware?: GpuTier;
  config: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface CatalogResponse {
  engines: EngineCatalogItem[];
  profiles: ProfileCatalogItem[];
  datasets: DatasetCatalogItem[];
  providers: ProviderCatalogItem[];
  presets: UserTrainingPreset[];
  hasDatasetProvider: boolean;
  hasStorageCloud: boolean;
  hasWorkflowAutomation: boolean;
  datasetManagePath: string | null;
  gpuTiers: GpuTierOption[];
}

export interface EstimateConflict {
  id: string;
  severity: 'error' | 'warning';
  message: string;
  autoFixPatch?: Record<string, unknown>;
}

export interface EstimateResponse {
  estimatedVramGb: number;
  gpuVramGb: number;
  estimatedDurationMin: number;
  estimatedCu: number;
  vramSegments: VramBudgetSegment[];
  conflicts: EstimateConflict[];
  autoFixPatch?: Record<string, unknown>;
  resolvedConfig: Record<string, unknown>;
}

export interface WizardFormState {
  datasetId: string;
  datasetProviderId: string;
  engineId: string;
  profileId: string;
  recipeId: string;
  jobName: string;
  triggerWord: string;
  steps: number;
  loraRank: number;
  learningRate: number;
  resolution: number;
  batchSize: number;
  gradAccum: number;
  optimizer: string;
  scheduler: string;
  dtype: ModelProfileDtype;
  seed: number | null;
  quantizeMode: string;
  cacheTextEmbeddings: boolean;
  gradientCheckpointing: boolean;
  saveEvery: number;
  disableSampling: boolean;
  sampleEvery: number;
  samplePrompts: string[];
  resumeCheckpointPath: string;
  modelNameOrPath: string;
  extraConfig: Record<string, unknown>;
  providerId: string;
  hardware: GpuTier;
  highMem: boolean;
  minVramGb: number;
  reuseSession: string;
  retryIntervalSec: number;
  maxAttempts: number;
  useCloudCache: boolean;
  preferMirror: boolean;
  useDrive: boolean;
  driveSubdir: string;
  autoStopOnFinish: boolean;
}

export interface EstimateTrainRequest {
  engineId: string;
  profileId?: string;
  recipeId?: string;
  hardware: GpuTier;
  highMem?: boolean;
  config: Record<string, unknown>;
}

export interface BuildStartTrainOptions {
  supportsStorageMount?: boolean;
  hasStorageCloud?: boolean;
}

export interface StartTrainRequest {
  jobName: string;
  engineId: string;
  profileId?: string;
  recipeId: string;
  datasetId: string;
  datasetProviderId?: string;
  providerId?: string;
  hardware: GpuTier;
  highMem?: boolean;
  minVramMib: number;
  reuseSession?: string;
  autoRetry: boolean;
  retryIntervalSec: number;
  maxAttempts: number;
  useDrive: boolean;
  driveSubdir: string;
  autoStopOnFinish: boolean;
  useCloudCache?: boolean;
  preferMirror?: boolean;
  triggerWord: string;
  steps: number;
  loraRank: number;
  learningRate: number;
  resolution: number;
  batchSize: number;
  gradAccum: number;
  optimizer: string;
  scheduler: string;
  dtype: ModelProfileDtype;
  seed?: number;
  quantizeMode: string;
  quantize: boolean;
  cacheTextEmbeddings: boolean;
  gradientCheckpointing: boolean;
  saveEvery: number;
  disableSampling: boolean;
  sampleEvery: number;
  samplePrompts: string[];
  resumeCheckpointPath?: string;
  modelNameOrPath?: string;
  extraConfig: Record<string, unknown>;
}

export const DEFAULT_GPU_TIERS: readonly GpuTierOption[] = [
  { tier: 'T4', vramGb: 15, label: 'T4 · 15 GB' },
  { tier: 'L4', vramGb: 22.5, label: 'L4 · 22.5 GB' },
  { tier: 'A100', vramGb: 40, label: 'A100 · 40 GB' },
  { tier: 'H100', vramGb: 80, label: 'H100 · 80 GB' },
  { tier: 'G4', vramGb: 96, label: 'G4 · 96 GB', isProtected: true },
];

export const MANAGED_ADVANCED_FIELD_KEYS: ReadonlySet<string> = new Set([
  'modelNameOrPath', 'optimizer', 'scheduler', 'dtype', 'seed', 'quantizeMode', 'quantize', 'qtype',
  'cacheTextEmbeddings', 'gradientCheckpointing', 'saveEvery', 'disableSampling', 'sampleEvery',
  'samplePrompts', 'resumeCheckpointPath', 'batchSize', 'gradAccum', 'steps', 'loraRank', 'learningRate', 'resolution',
]);
