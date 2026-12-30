import type { TrainingDiagnosticV3 } from './trainingDiagnostics.js';
import type { GpuTier } from './compute.js';
import type { ModelAssetRole, ModelAssetSource, ModelAssetSourceType } from './modelProfile.js';
import type { RemoteFilePayload, RemoteTrainContext, TrainJobSpec } from './training.js';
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
  componentRole?: 'tokenizer' | 't5_tokenizer' | 'scheduler' | 'text_conditioner' | 'llm_adapter';
  label?: string;
  expectedFilename?: string;
  architecture?: string;
  precision?: 'bf16' | 'fp16' | 'fp8' | 'fp32' | 'gguf' | 'mixed' | 'unknown';
  required?: boolean;
  mirrorUrl?: string;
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
  execution?: 'catalog' | 'declarative' | 'adapter';
  adapterFamily?: 'krea2' | 'moss_image' | 'anima';
  inspectionFamily?: 'krea2' | 'moss_image' | 'anima';
  trust?: 'builtin' | 'approved' | 'pending';
  alignment?: number;
  variants?: Array<{ id: string; label?: string; description?: string }>;
  templateFile?: string;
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
  commitUrl?: string;
  error?: {code: string; message: string};
}

export interface VerifiedCloudModelFile {
  relative:string;
  bytes:number;
  sha256:string;
  asset:ModelAssetSource;
  favorite?:{id:string;identity:string};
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
  cloudFiles?:VerifiedCloudModelFile[];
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

export interface TrainingLaunchBundle {
  files:RemoteFilePayload[];
  install:string;
  probe?:string;
  start:string;
  revalidate():void | Promise<void>;
}
export interface TrainingEngineV3Extensions {
  buildLaunchBundle?(spec:TrainJobSpec,ctx:RemoteTrainContext):TrainingLaunchBundle | Promise<TrainingLaunchBundle>;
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
