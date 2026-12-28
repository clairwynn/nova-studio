import type { GpuTier, ModelPackMeta } from '@stelaxis/plugin-sdk';
import { estimateVramFromRule } from '@stelaxis/plugin-sdk';
import type { EngineConfig, StelaxisTrainConfig } from './schema.js';

export interface EstimateContext {
  hardware?: GpuTier;
  availableVramGb?: number;
  cudaAvailable?: boolean;
  batchesPerEpoch?: number;
  measuredSecPerStep?: number;
  /** Optional per-pack measurements. Missing numbers never produce a guessed saving. */
  blockSizeGb?: number;
  cpuOffloadSavingGb?: number;
  layerOffloadSavingGb?: number;
  fullTrainingOverheadGb?: number;
  shardableGb?: number;
  quantizeModes?: readonly string[];
}

export interface TrainingEstimate {
  estimatedGb: number | null;
  headroomGb: number | null;
  estimatedSteps: number | null;
  estimatedSeconds: number | null;
  worldSize: number;
  effectiveBatchSize: number;
  precision: 'estimate' | 'incomplete' | 'unknown' | 'script';
  uncalibrated: string[];
  parts: {
    modelGb: number;
    teOffloadSavingGb: number;
    swapSavingGb: number;
    offloadSavingGb: number;
    shardingSavingGb: number;
    batchActivationGb: number;
    networkOverheadGb: number;
    cudaBaselineGb: number;
  } | null;
}
const positive = (value?: number | null): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;
const round = (n: number) => Math.round(n * 10_000) / 10_000;

function perDeviceEstimate(
  cfg: EngineConfig, pack: ModelPackMeta, ctx: EstimateContext, unknown: Set<string>,
): NonNullable<TrainingEstimate['parts']> {
  const vram = pack.vram;
  const resolution = cfg.datasets.reduce((max, dataset) =>
    dataset.resolution.reduce((n, size) => Math.max(n, size), max), 0) || pack.dominantResolution;
  const rank = Object.values(cfg.network.blockDims).reduce((n, dim) => Math.max(n, dim), cfg.network.linearDim);
  const { runtime } = cfg;
  const quantized = runtime.quantizeMode !== 'none';
  const supported = ctx.quantizeModes ?? ['qfloat8', 'fp8', 'int8', 'nf4'];
  if (quantized && !supported.includes(runtime.quantizeMode)) unknown.add('runtime.quantizeMode');
  const base = estimateVramFromRule({
    vram: { ...vram, minSupportedVramGb: vram.minVramGb, recommendedVramGb: vram.targetVramGb },
    quantize: quantized && supported.includes(runtime.quantizeMode),
    cacheTextEmbeddings: cfg.caching.cacheTextEmbeddings,
    resolution, batchSize: cfg.batchSize, loraRank: rank,
  });
  const modelGb = base.modelGb;
  const teOffloadSavingGb = Math.min(modelGb, base.teOffloadSavingGb);
  const resident = modelGb - teOffloadSavingGb;
  const supplied = (active: boolean, gb: number | undefined, field: string) => {
    if (!active) return 0;
    if (typeof gb === 'number' && Number.isFinite(gb) && gb >= 0) return gb;
    unknown.add(field);
    return 0;
  };
  const swapSavingGb = Math.min(resident, runtime.blocksToSwap *
    supplied(runtime.blocksToSwap > 0, ctx.blockSizeGb, 'runtime.blocksToSwap'));
  const offload = Math.max(
    supplied(runtime.cpuOffload, ctx.cpuOffloadSavingGb, 'runtime.cpuOffload'),
    supplied(runtime.layerOffload, ctx.layerOffloadSavingGb, 'runtime.layerOffload'),
  );
  // CPU/Layer offload, swapped blocks and sharding can cover the same weights.
  // Count only a larger proven total, never subtract all three from the same pool.
  const offloadSavingGb = Math.max(0, Math.min(resident, offload) - swapSavingGb);
  const shards = runtime.distributedMode === 'fsdp' || runtime.distributedMode === 'deepspeed';
  const shardable = supplied(shards && runtime.numProcesses > 1, ctx.shardableGb, 'runtime.distributedMode');
  const shardEstimate = Math.min(resident, shardable) * (1 - 1 / runtime.numProcesses);
  const shardingSavingGb = Math.max(0, shardEstimate - swapSavingGb - offloadSavingGb);
  const networkOverheadGb = cfg.network.type === 'full'
    ? supplied(true, ctx.fullTrainingOverheadGb, 'network.type') : base.loraOverheadGb;
  if (!runtime.gradientCheckpointing) unknown.add('runtime.gradientCheckpointing');
  return {
    modelGb, teOffloadSavingGb, swapSavingGb: round(swapSavingGb),
    offloadSavingGb: round(offloadSavingGb), shardingSavingGb: round(shardingSavingGb),
    batchActivationGb: base.batchActivationGb, networkOverheadGb, cudaBaselineGb: base.cudaBaselineGb,
  };
}

export function estimateVram(
  config: StelaxisTrainConfig, pack?: ModelPackMeta, context: EstimateContext = {},
): TrainingEstimate {
  const worldSize = config.mode === 'engine' && config.runtime.distributedMode !== 'single' ? config.runtime.numProcesses : 1;
  const effectiveBatchSize = worldSize * config.gradAccum * config.batchSize;
  const estimatedSteps = config.horizonMode === 'steps' ? config.steps
    : positive(context.batchesPerEpoch) && Number.isSafeInteger(context.batchesPerEpoch)
      ? Math.ceil(config.epochs * context.batchesPerEpoch / config.gradAccum) : null;
  const result: TrainingEstimate = {
    estimatedGb: null, headroomGb: null, estimatedSteps, estimatedSeconds: null,
    worldSize, effectiveBatchSize, precision: config.mode === 'script' ? 'script' : 'unknown',
    uncalibrated: [], parts: null,
  };
  if (config.mode === 'script') return result;
  if (!pack || pack.id !== config.modelPackId || !pack.vram) return { ...result, uncalibrated: ['modelPack'] };
  const missing = new Set<string>();
  const parts = perDeviceEstimate(config, pack, context, missing);
  const total = round(parts.modelGb - parts.teOffloadSavingGb - parts.swapSavingGb
    - parts.offloadSavingGb - parts.shardingSavingGb + parts.batchActivationGb
    + parts.networkOverheadGb + parts.cudaBaselineGb);
  if (!positive(total)) return { ...result, uncalibrated: ['modelPack.vram'] };
  const perStep = context.measuredSecPerStep ??
    (context.hardware === 'L4' && worldSize === 1 ? pack.estimatedSecPerStepL4 : null);
  const duration = estimatedSteps && positive(perStep) ? estimatedSteps * perStep : null;
  return {
    ...result, parts, estimatedGb: total, precision: missing.size ? 'incomplete' : 'estimate',
    estimatedSeconds: positive(duration) ? Math.ceil(duration) : null, uncalibrated: [...missing],
    headroomGb: positive(context.availableVramGb) ? round(context.availableVramGb - total) : null,
  };
}
