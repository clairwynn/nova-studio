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

export interface TrainingEngineV3Extensions {
  listModelPacks(): Promise<ModelPackMeta[]>;
  importModelPack(source: ModelPackSource): Promise<ModelPackMeta>;
  deleteModelPack(packId: string): Promise<boolean>;
  checkModelPackUpdates(): Promise<ModelPackUpdate[]>;
  buildControlCommandScript(ctx: RemoteTrainContext, cmd: TrainControlCommand): string;
  parseTelemetryLine(line: string): TrainTelemetryEventV3 | null;
}
