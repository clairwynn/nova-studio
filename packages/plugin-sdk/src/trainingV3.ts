import type { TrainingDiagnosticV3 } from './trainingDiagnostics.js';
import type { GpuTier } from './compute.js';
import type { ModelAssetRole, ModelAssetSourceType } from './modelProfile.js';
import type { RemoteTrainContext } from './training.js';
import type { TrainControlCommand, TrainTelemetryEventV3 } from './trainProtocol.js';

export interface ModelPackVram {
  baseModelGb: number;
  quantizedModelGb: number;
  teOffloadSavingGb: number;
  perBatch1024Gb: number;
  rank32OverheadGb: number;
  minVramGb: number;
  targetVramGb: number;
}

export interface ModelPackAsset {
  role: ModelAssetRole;
  sourceType: ModelAssetSourceType;
  repoOrUrl: string;
  requiresAuth: boolean;
  approxBytes?: number;
  revision?: string;
  filename?: string;
  targetSubdir?: string;
  sha256?: string;
}

/** A pack describes a family. A file's training compatibility needs a separate inspection. */
export interface ModelPackMeta {
  id: string;
  name: string;
  family: string;
  version: string;
  modality: 'image' | 'video' | 'edit';
  defaultHardware: GpuTier;
  dominantResolution: number;
  vram: ModelPackVram;
  assets: ModelPackAsset[];
  defaults: Record<string, unknown>;
  optionsSchema: Record<string, unknown>;
  /** Null until the adapter has been measured on an L4. */
  estimatedSecPerStepL4: number | null;
  entryModule: string;
  isBuiltin?: boolean;
}

export interface ModelPackSource {
  kind: 'local_dir' | 'zip' | 'git';
  pathOrUrl: string;
  ref?: string;
}

export interface ModelPackUpdate {
  packId: string;
  currentVersion: string;
  latestRef: string | null;
  hasUpdate: boolean;
}

export interface VerifiedModelInventory {
  modelPackId:string;
  family:string;
  variant:string;
  derivative:'original'|'finetune'|'merge';
  artifactSha256:string;
  packSha256:string;
  roots:Record<string,string>;
  files:Array<{localPath:string;relative:string;bytes:number;sha256:string}>;
}

export interface TrainingPlanOptions {
  hardware?: GpuTier;
  availableVramGb?: number;
  batchesPerEpoch?: number;
  pauseEnabled?: boolean;
  relayEnabled?: boolean;
}

/** The engine owns interpretation of locked documents, defaults and execution approvals. */
export interface TrainingPlanV3 {
  config: Record<string, unknown>;
  mode: 'engine' | 'script';
  jobName: string;
  modelPackId: string;
  datasets: Array<{
    id?: string; localPath?: string; repeats: number; resolution: number[]; isReg: boolean; captionExt: string;
  }>;
  triggerWord: string;
  steps: number;
  epochs: number;
  horizonMode: 'steps' | 'epochs';
  learningRate: number;
  loraRank: number;
  batchSize: number;
  gradAccum: number;
  saveEvery: number;
  saveState: boolean;
  disableSampling: boolean;
  cacheTextEmbeddings: boolean;
  initWeightsPath: string;
  resumeStatePath: string;
  risks: Array<{field: string; code: string; fact: string}>;
  estimate: {
    estimatedGb: number | null; headroomGb: number | null; estimatedSteps: number | null;
    estimatedSeconds: number | null; worldSize: number; effectiveBatchSize: number;
    precision: string; uncalibrated: string[];
  };
}

export interface TrainingEngineV3Extensions {
  createTelemetryParser?(patterns?: { stepRegex?: string; lossRegex?: string }): (line: string) => TrainTelemetryEventV3 | null;
  trainingDiagnostic?(event: TrainTelemetryEventV3): TrainingDiagnosticV3 | null;
  prepareTraining?(config: unknown, options?: TrainingPlanOptions): TrainingPlanV3;
  verifiedModel?(proofId:string,modelPackId:string,signal:AbortSignal):Promise<VerifiedModelInventory>;
  listModelPacks(): Promise<ModelPackMeta[]>;
  importModelPack(source: ModelPackSource): Promise<ModelPackMeta>;
  deleteModelPack(packId: string): Promise<boolean>;
  checkModelPackUpdates(): Promise<ModelPackUpdate[]>;
  buildControlCommandScript(ctx: RemoteTrainContext, cmd: TrainControlCommand): string;
  parseTelemetryLine(line: string): TrainTelemetryEventV3 | null;
}
