import { describe, expect, it } from 'vitest';
import type { ModelPackMeta } from '@stelaxis/plugin-sdk';
import { estimateVram, parseTrainConfig, validateTrainConfig } from '../../src/config/index.js';

const pack: ModelPackMeta = {
  id: 'synthetic', family: 'test', name: '离线估算样本', version: '1.0.0',
  defaultHardware: 'L4', modality: 'image', dominantResolution: 1024,
  vram: {
    baseModelGb: 16, quantizedModelGb: 9, minVramGb: 10, targetVramGb: 22,
    teOffloadSavingGb: 2, perBatch1024Gb: 2, rank32OverheadGb: 0.5,
  },
  estimatedSecPerStepL4: 1.5, entryModule: 'adapter.py', assets: [],
  optionsSchema: {}, defaults: {},
};
const data = { modelPackId: 'synthetic', datasets: [{ id: 'source', resolution: [512, 1024] }], steps: 12 };
const config = (patch: Record<string, unknown> = {}) => parseTrainConfig({ ...data, ...patch });

describe('per-device VRAM and duration estimates', () => {
  it('uses the largest resolution, actual microbatch and requested rank, never the accumulated batch', () => {
    const cfg = config({ batchSize: 2, gradAccum: 4, network: { linearDim: 64 } });
    const result = estimateVram(cfg, pack, { hardware: 'L4', availableVramGb: 13 });
    expect(result).toMatchObject({
      estimatedGb: 15.2, headroomGb: -2.2, estimatedSteps: 12, estimatedSeconds: 18,
      worldSize: 1, effectiveBatchSize: 8,
      parts: { modelGb: 9, batchActivationGb: 4, networkOverheadGb: 1, cudaBaselineGb: 1.2 },
    });
    const report = validateTrainConfig(cfg, { modelPack: pack, hardware: 'L4', availableVramGb: 13 });
    expect(report.ok).toBe(true);
    expect(report.risks.map((r) => r.code)).toEqual(['RESOLUTION', 'VRAM']);
  });

  it('does not apply an unverified precision saving or DDP sharding, while scaling duration across GPUs and multi-GPU', () => {
    const cfg = config({ runtime: { distributedMode: 'ddp', numProcesses: 4, quantizeMode: 'custom_q' } });
    const result = estimateVram(cfg, pack, { hardware: 'G4' });
    expect(result).toMatchObject({
      worldSize: 4, effectiveBatchSize: 16, precision: 'incomplete', durationSource: 'theoretical',
      parts: { modelGb: 16, shardingSavingGb: 0 }, uncalibrated: ['runtime.quantizeMode'],
    });
    expect(result.estimatedSeconds).toBe(3);
    expect(estimateVram(cfg, pack, { hardware: 'G4', gpuName: 'NVIDIA RTX PRO 6000' }).estimatedSeconds).toBe(3);

    const t4 = estimateVram(config(), pack, { hardware: 'T4' });
    const l4 = estimateVram(config(), pack, { hardware: 'L4' });
    const a100 = estimateVram(config(), pack, { hardware: 'A100' });
    const h100 = estimateVram(config(), pack, { hardware: 'H100' });
    const rtx = estimateVram(config(), pack, { hardware: 'G4', gpuName: 'NVIDIA RTX 4090' });
    expect(t4.estimatedSeconds).toBe(33);
    expect(l4.estimatedSeconds).toBe(18);
    expect(a100.estimatedSeconds).toBe(9);
    expect(h100.estimatedSeconds).toBe(5);
    expect(rtx.estimatedSeconds).toBe(10);
    expect(t4.estimatedSeconds!).toBeGreaterThan(l4.estimatedSeconds!);
    expect(l4.estimatedSeconds!).toBeGreaterThan(a100.estimatedSeconds!);
    expect(a100.estimatedSeconds!).toBeGreaterThan(h100.estimatedSeconds!);

    const measured = estimateVram(config(), pack, { hardware: 'H100', measuredSecPerStep: 2 });
    expect(measured).toMatchObject({ estimatedSeconds: 24, durationSource: 'measured' });
  });

  it('does not double count offloaded blocks already removed by another path', () => {
    const cfg = config({
      runtime: { blocksToSwap: 4, cpuOffload: true, layerOffload: true, distributedMode: 'fsdp', numProcesses: 2 },
      caching: { cacheTextEmbeddings: true },
    });
    const fallback = estimateVram(cfg, pack);
    expect(fallback).toMatchObject({
      estimatedGb: 10.7, precision: 'incomplete',
      parts: { modelGb: 9, teOffloadSavingGb: 2, offloadSavingGb: 0, swapSavingGb: 0 },
    });
    const calibrated = estimateVram(cfg, pack, {
      blockSizeGb: 0.5, cpuOffloadSavingGb: 3, layerOffloadSavingGb: 1, shardableGb: 10,
    });
    expect(calibrated).toMatchObject({
      estimatedGb: 7.2, precision: 'estimate',
      parts: { teOffloadSavingGb: 2, swapSavingGb: 2, offloadSavingGb: 1, shardingSavingGb: 0.5 },
    });
  });

  it('only budgets text encoder offload for cacheable training captions', () => {
    const caching = {cacheTextEmbeddings:true, cacheTextEmbeddingsToDisk:false, ramCacheMb:0};
    expect(estimateVram(config({caching}),pack).parts?.teOffloadSavingGb).toBe(0);
    const toDisk = {...caching,cacheTextEmbeddingsToDisk:true};
    expect(estimateVram(config({caching:toDisk}),pack).parts?.teOffloadSavingGb).toBe(2);
    for (const augmentation of [{shuffleTokens:true},{tokenDropout:0.1},{captionDropout:0.1}]) {
      const datasets = [{id:'fixed'},{id:'dynamic',...augmentation}];
      expect(estimateVram(config({caching:toDisk,datasets}),pack).parts?.teOffloadSavingGb).toBe(0);
      expect(estimateVram(config({caching:toDisk,datasets,validationDataset:'dynamic'}),pack).parts?.teOffloadSavingGb).toBe(2);
    }
  });

  it('does not infer epochs, unavailable pack statistics or an arbitrary script workload', () => {
    const cfg = config({ horizonMode: 'epochs', epochs: 3, gradAccum: 4 });
    expect(estimateVram(cfg, pack, { hardware: 'L4' }).estimatedSeconds).toBeNull();
    expect(estimateVram(cfg, pack, { hardware: 'L4', batchesPerEpoch: 11 })).toMatchObject({
      estimatedSteps: 9, estimatedSeconds: 14,
    });
    expect(estimateVram(config(), { ...pack, estimatedSecPerStepL4: null }, { hardware: 'L4' }).estimatedSeconds).toBeNull();
    expect(estimateVram(config(), { ...pack, id: 'different' })).toMatchObject({ estimatedGb: null, precision: 'unknown' });
    const script = parseTrainConfig({ mode: 'script', scriptMode: { launchCommand: 'python script.py' } });
    expect(estimateVram(script, pack, { hardware: 'L4' })).toMatchObject({
      estimatedGb: null, headroomGb: null, estimatedSeconds: null, precision: 'script',
    });
  });
});
