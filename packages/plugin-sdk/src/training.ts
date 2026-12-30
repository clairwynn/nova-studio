import { z } from 'zod';
import { SettingsFieldSchema } from './manifest.js';
import type { NonFiniteTrainingLoss, TrainingDiagnostic, TrainingDiagnosticInput } from './trainingDiagnostics.js';
import type { ModelAssetRole, ModelProfile } from './modelProfile.js';
import type { TrainingEngineV3Extensions } from './trainingV3.js';
import type { TrainTelemetryEventV3 } from './trainProtocol.js';

export const TrainingRecipeSchema = z.object({
  id: z.string().min(1),
  engineId: z.string().min(1),
  name: z.string().min(1),
  modelArch: z.string().min(1),
  description: z.string().default(''),
  recommendedGpu: z.string().default('L4'),
  minVramGb: z.number().min(0).default(22),
  estimatedSecPerStepL4: z.number().positive().default(7.5),
  schemaVersion: z.literal(1).default(1),
  isBuiltin: z.boolean().default(false),
  defaultConfig: z.record(z.unknown()),
  advancedFields: z.array(SettingsFieldSchema).default([]),
  warnings: z.array(z.string()).default([]),
});

export type TrainingRecipe = z.infer<typeof TrainingRecipeSchema>;

export interface TrainJobSpec {
  runId: string;
  jobName: string;
  engineId: string;
  recipeId: string;
  datasetId: string;
  datasetName: string;
  datasetLocalPath?: string;
  datasetRemotePath: string;
  triggerWord: string;
  steps: number;
  learningRate: number;
  loraRank: number;
  batchSize: number;
  gradAccum: number;
  saveEvery: number;
  resolution: number;
  disableSampling: boolean;
  cacheTextEmbeddings: boolean;
  resumeCheckpointPath?: string;
  /** Resolved by the training workload from a registered storage provider. */
  storageFavoriteRole?: ModelAssetRole;
  extraConfig: Record<string, unknown>;
}

export interface RemoteTrainContext {
  sampling?: Partial<Record<'steps' | 'guidanceScale' | 'width' | 'height', number>>;
  runId: string;
  remoteRunDir: string;
  remoteDatasetDir: string;
  remoteOutputDir: string;
  remoteSecretsPath: string;
  hfToken?: string;
  driveOutputDir?: string;
}

export interface RemoteFilePayload {
  remotePath: string;
  content: string;
  mode?: '0600' | '0644' | '0755';
}

export interface TrainProgressEvent {
  step?: number;
  totalSteps?: number;
  loss?: number;
  speedText?: string;
}

export type PreflightCheckId = 'disk' | 'token' | 'dataset' | 'vram' | 'smoke' | 'assets';

export type PreflightCheckSeverity = 'ok' | 'warning' | 'error';

export interface PreflightCheckItem {
  id: PreflightCheckId;
  label: string;
  ok: boolean;
  severity: PreflightCheckSeverity;
  detail: string;
}

export interface PreflightReport {
  ok: boolean;
  estimatedVramGb: number;
  availableVramGb?: number;
  checks: PreflightCheckItem[];
}

export interface SampleImageEvent {
  step: number;
  promptIndex: number;
  remotePath: string;
  localPreviewPath?: string;
  createdAt: number;
}

export interface TrainTelemetryEvent {
  lossIssue?: NonFiniteTrainingLoss;
  validationLoss?: number;
  step?: number;
  totalSteps?: number;
  loss?: number;
  lr?: number;
  vramUsedGb?: number;
  speedText?: string;
  checkpointPath?: string;
  samplePath?: string;
  oomDetected?: boolean;
}

export interface TrainingEngineV2Extensions {
  listModelProfiles?(): Promise<ModelProfile[]>;
  importModelProfile?(profile: ModelProfile): Promise<ModelProfile>;
  deleteModelProfile?(profileId: string): Promise<boolean>;
  estimateVramGb?(profile: ModelProfile, config: Record<string, unknown>): number;
  buildSmokeTestScript?(spec: TrainJobSpec, ctx: RemoteTrainContext): string;
  buildGracefulStopScript?(ctx: RemoteTrainContext): string; // 先触发保存当前步 checkpoint 再退出
  buildOnDemandSampleScript?(ctx: RemoteTrainContext, prompt: string): string;
  parseTelemetryLine?(line: string): TrainTelemetryEvent | null;
  analyzeTrainingDiagnostic?(input: TrainingDiagnosticInput): TrainingDiagnostic | null;
}

export interface TrainingEngine extends TrainingEngineV2Extensions, Partial<Omit<TrainingEngineV3Extensions, 'parseTelemetryLine'>> {
  parseTelemetryLine?(line: string): TrainTelemetryEventV3 | null;
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly supportsStorageFavorite?: true;
  getVersionInfo(): Promise<{ repoUrl?: string; pinnedRef: string; mode: 'pinned' | 'branch' | 'custom' }>;
  setPinnedRef?(ref: string): Promise<void>;
  checkUpstreamUpdate?(): Promise<{ currentRef: string; latestCommit: string | null; hasUpdate: boolean; message: string }>;
  listRecipes(): Promise<TrainingRecipe[]>;
  importRecipe(recipe: TrainingRecipe): Promise<TrainingRecipe>;
  deleteRecipe?(recipeId: string): Promise<boolean>;
  buildInstallScript(ctx: RemoteTrainContext, spec?: TrainJobSpec): string;
  resolveCheckpointRemoteDir?(spec: TrainJobSpec, ctx: RemoteTrainContext): string;
  buildJobFiles(spec: TrainJobSpec, ctx: RemoteTrainContext): RemoteFilePayload[];
  buildLaunchScript(spec: TrainJobSpec, ctx: RemoteTrainContext): string;
  parseLogLine(line: string): TrainProgressEvent | null;
}
