import { describe, expect, it } from 'vitest';
import {
  ModelProfileSchema, VRAM_CUDA_BASELINE_GB, estimateModelProfileVram, estimateVramFromRule,
  type ModelProfile, type ModelProfileInput, type VramEstimateBreakdown, type VramEstimateConfig, type VramRule,
} from '../src/index.js';

const BASE_VRAM: VramRule = {
  baseModelGb: 16, quantizedModelGb: 9, teOffloadSavingGb: 2.5,
  perBatch1024Gb: 2.0, rank32OverheadGb: 0.5, minSupportedVramGb: 12, recommendedVramGb: 24,
};

const FULL_UNQUANTIZED: VramEstimateBreakdown = {
  modelGb: 16, teOffloadSavingGb: 0, batchActivationGb: 2, loraOverheadGb: 0.5,
  cudaBaselineGb: VRAM_CUDA_BASELINE_GB, totalGb: 19.7, minSupportedVramGb: 12, recommendedVramGb: 24,
};

const BASE_QUANTIZED: VramEstimateBreakdown = {
  modelGb: 9, teOffloadSavingGb: 0, batchActivationGb: 2, loraOverheadGb: 0.5,
  cudaBaselineGb: VRAM_CUDA_BASELINE_GB, totalGb: 12.7, minSupportedVramGb: 12, recommendedVramGb: 24,
};

interface ProfileOptions {
  vram?: VramRule;
  capabilities: ModelProfileInput['capabilities'];
  defaults: ModelProfileInput['defaults'];
}

function buildProfile(options: ProfileOptions): ModelProfile {
  return ModelProfileSchema.parse({
    id: 'flux.vram-check', name: 'VRAM Check Model', family: 'flux', engineAdapter: 'ai-toolkit',
    assets: [{ role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'org/vram-check' }],
    vram: options.vram ?? BASE_VRAM,
    capabilities: options.capabilities,
    defaults: options.defaults,
  });
}

describe('estimateModelProfileVram conservative capability guards', () => {
  it('keeps 19.7 GB when supportsQuantize and supportsTeCache are false, ignoring forced overrides', () => {
    const disabled = buildProfile({
      capabilities: { supportsQuantize: false, supportsTeCache: false },
      defaults: {},
    });
    expect(estimateModelProfileVram(disabled)).toEqual(FULL_UNQUANTIZED);

    const forcedOverrides: readonly VramEstimateConfig[] = [
      { quantize: true, cacheTextEmbeddings: true },
      { quantize: true, quantizeMode: 'fp8', cacheTextEmbeddings: true },
      { quantizeMode: 'qfloat8' },
    ];
    for (const cfg of forcedOverrides) {
      const result = estimateModelProfileVram(disabled, cfg);
      expect(result).toEqual(FULL_UNQUANTIZED);
      expect(result.totalGb).not.toBe(10.2);
    }

    const aggressiveDefaults = buildProfile({
      capabilities: { supportsQuantize: false, quantizeModes: ['fp8', 'qfloat8'], supportsTeCache: false },
      defaults: { quantizeMode: 'fp8', cacheTextEmbeddings: true },
    });
    expect(estimateModelProfileVram(aggressiveDefaults)).toEqual(FULL_UNQUANTIZED);
    expect(
      estimateModelProfileVram(aggressiveDefaults, { quantize: true, quantizeMode: 'qfloat8', cacheTextEmbeddings: true }),
    ).toEqual(FULL_UNQUANTIZED);
  });

  it('quantizes only for listed non-none quantizeModes and stays conservative for none, blank, unknown, or empty lists', () => {
    const profile = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['fp8', 'qfloat8', 'none'], supportsTeCache: false },
      defaults: { quantizeMode: 'qfloat8', cacheTextEmbeddings: false },
    });

    for (const validMode of ['fp8', 'qfloat8', ' fp8 ']) {
      expect(estimateModelProfileVram(profile, { quantizeMode: validMode })).toEqual(BASE_QUANTIZED);
    }
    for (const invalidMode of ['none', 'NONE', ' None ', '', '   ', 'int4', 'nf4', 'FP8']) {
      expect(estimateModelProfileVram(profile, { quantizeMode: invalidMode })).toEqual(FULL_UNQUANTIZED);
    }

    for (const quantizeModes of [['none'], []]) {
      const noQuantModes = buildProfile({
        capabilities: { supportsQuantize: true, quantizeModes, supportsTeCache: false },
        defaults: { quantizeMode: 'fp8', cacheTextEmbeddings: false },
      });
      expect(estimateModelProfileVram(noQuantModes)).toEqual(FULL_UNQUANTIZED);
      expect(estimateModelProfileVram(noQuantModes, { quantize: true })).toEqual(FULL_UNQUANTIZED);
      expect(estimateModelProfileVram(noQuantModes, { quantize: true, quantizeMode: 'fp8' })).toEqual(FULL_UNQUANTIZED);
      expect(estimateModelProfileVram(noQuantModes, { quantize: true, quantizeMode: 'none' })).toEqual(FULL_UNQUANTIZED);
    }

    const customMode = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['int4'], supportsTeCache: false },
      defaults: { quantizeMode: 'int4', cacheTextEmbeddings: false },
    });
    expect(estimateModelProfileVram(customMode, { quantizeMode: 'int4' })).toEqual(BASE_QUANTIZED);
    expect(estimateModelProfileVram(customMode, { quantizeMode: 'fp8' })).toEqual(FULL_UNQUANTIZED);
  });

  it('stays conservative on conflicting quantize flags and unlisted or none default quantizeMode', () => {
    const profile = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['fp8', 'qfloat8', 'none'], supportsTeCache: false },
      defaults: { quantizeMode: 'qfloat8', cacheTextEmbeddings: false },
    });

    const conflicts: readonly VramEstimateConfig[] = [
      { quantize: false, quantizeMode: 'fp8' },
      { quantize: false },
      { quantize: true, quantizeMode: 'none' },
      { quantize: true, quantizeMode: 'NONE' },
      { quantize: true, quantizeMode: 'int4' },
      { quantize: true, quantizeMode: '   ' },
    ];
    for (const cfg of conflicts) {
      expect(estimateModelProfileVram(profile, cfg)).toEqual(FULL_UNQUANTIZED);
    }

    const defaultNone = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['fp8', 'qfloat8', 'none'], supportsTeCache: false },
      defaults: { quantizeMode: 'none', cacheTextEmbeddings: false },
    });
    expect(estimateModelProfileVram(defaultNone)).toEqual(FULL_UNQUANTIZED);
    expect(estimateModelProfileVram(defaultNone, {})).toEqual(FULL_UNQUANTIZED);
    expect(estimateModelProfileVram(defaultNone, { quantize: true })).toEqual(FULL_UNQUANTIZED);
    expect(estimateModelProfileVram(defaultNone, { quantize: true, quantizeMode: 'fp8' })).toEqual(BASE_QUANTIZED);

    const defaultUnlisted = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['fp8', 'qfloat8'], supportsTeCache: false },
      defaults: { quantizeMode: 'int4', cacheTextEmbeddings: false },
    });
    expect(estimateModelProfileVram(defaultUnlisted)).toEqual(FULL_UNQUANTIZED);
    expect(estimateModelProfileVram(defaultUnlisted, {})).toEqual(FULL_UNQUANTIZED);
    expect(estimateModelProfileVram(defaultUnlisted, { quantize: true })).toEqual(FULL_UNQUANTIZED);
    expect(estimateModelProfileVram(defaultUnlisted, { quantize: true, quantizeMode: 'qfloat8' })).toEqual(BASE_QUANTIZED);
  });

  it('gates teOffloadSavingGb strictly on supportsTeCache across defaults and config overrides', () => {
    const teOffByDefault = buildProfile({
      capabilities: { supportsQuantize: false, supportsTeCache: true },
      defaults: { cacheTextEmbeddings: false },
    });
    expect(estimateModelProfileVram(teOffByDefault)).toMatchObject({ teOffloadSavingGb: 0, totalGb: 19.7 });
    expect(estimateModelProfileVram(teOffByDefault, { cacheTextEmbeddings: true })).toMatchObject({
      modelGb: 16, teOffloadSavingGb: 2.5, totalGb: 17.2,
    });
    expect(estimateModelProfileVram(teOffByDefault, { cacheTextEmbeddings: false })).toMatchObject({
      teOffloadSavingGb: 0, totalGb: 19.7,
    });

    const teAndQuantOn = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['fp8'], supportsTeCache: true },
      defaults: { quantizeMode: 'fp8', cacheTextEmbeddings: true },
    });
    expect(estimateModelProfileVram(teAndQuantOn)).toMatchObject({ modelGb: 9, teOffloadSavingGb: 2.5, totalGb: 10.2 });
    expect(estimateModelProfileVram(teAndQuantOn, { cacheTextEmbeddings: false })).toMatchObject({
      modelGb: 9, teOffloadSavingGb: 0, totalGb: 12.7,
    });

    const teDisabled = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['fp8'], supportsTeCache: false },
      defaults: { quantizeMode: 'fp8', cacheTextEmbeddings: true },
    });
    expect(estimateModelProfileVram(teDisabled)).toMatchObject({ modelGb: 9, teOffloadSavingGb: 0, totalGb: 12.7 });
    expect(estimateModelProfileVram(teDisabled, { cacheTextEmbeddings: true })).toMatchObject({
      modelGb: 9, teOffloadSavingGb: 0, totalGb: 12.7,
    });
  });
});

describe('VRAM scaling, custom cudaBaselineGb, and invalid numeric fallbacks', () => {
  it('scales resolution (512/1024/2048), batchSize, loraRank, profile defaults, and custom cudaBaselineGb', () => {
    const profile = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['fp8', 'qfloat8', 'none'], supportsTeCache: false },
      defaults: { quantizeMode: 'qfloat8', batchSize: 1, resolution: 1024, loraRank: 32 },
    });

    expect(estimateModelProfileVram(profile, { resolution: 512 })).toMatchObject({ batchActivationGb: 0.5, totalGb: 11.2 });
    expect(estimateModelProfileVram(profile, { resolution: 1024 })).toMatchObject({ batchActivationGb: 2, totalGb: 12.7 });
    expect(estimateModelProfileVram(profile, { resolution: 2048 })).toMatchObject({ batchActivationGb: 8, totalGb: 18.7 });
    expect(estimateModelProfileVram(profile, { resolution: 512, batchSize: 2, loraRank: 16 })).toMatchObject({
      batchActivationGb: 1, loraOverheadGb: 0.25, totalGb: 11.45,
    });
    expect(estimateModelProfileVram(profile, { resolution: 2048, batchSize: 2, loraRank: 64 })).toMatchObject({
      batchActivationGb: 16, loraOverheadGb: 1, totalGb: 27.2,
    });
    expect(estimateModelProfileVram(profile, { batchSize: 0, loraRank: 0, cudaBaselineGb: 0 })).toMatchObject({
      batchActivationGb: 0, loraOverheadGb: 0, cudaBaselineGb: 0, totalGb: 9,
    });
    expect(estimateModelProfileVram(profile, { cudaBaselineGb: 2.5 })).toMatchObject({ cudaBaselineGb: 2.5, totalGb: 14 });

    const customDefaults = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['fp8'], supportsTeCache: false },
      defaults: { quantizeMode: 'fp8', batchSize: 2, resolution: 512, loraRank: 64 },
    });
    expect(estimateModelProfileVram(customDefaults)).toMatchObject({ batchActivationGb: 1, loraOverheadGb: 1, totalGb: 12.2 });
  });

  it('falls back safely on NaN, negative, and non-finite numeric inputs and clamps totalGb at zero', () => {
    const profile = buildProfile({
      capabilities: { supportsQuantize: true, quantizeModes: ['qfloat8'], supportsTeCache: false },
      defaults: { quantizeMode: 'qfloat8', batchSize: 2, resolution: 2048, loraRank: 64 },
    });

    const invalidInputs: readonly VramEstimateConfig[] = [
      { batchSize: Number.NaN, resolution: Number.NaN, loraRank: Number.NaN, cudaBaselineGb: Number.NaN },
      { batchSize: -1, resolution: -1, loraRank: -1, cudaBaselineGb: -1 },
      {
        batchSize: Number.POSITIVE_INFINITY, resolution: Number.NEGATIVE_INFINITY,
        loraRank: -32, cudaBaselineGb: Number.POSITIVE_INFINITY,
      },
    ];
    for (const invalid of invalidInputs) {
      expect(estimateModelProfileVram(profile, invalid)).toEqual(BASE_QUANTIZED);
      expect(estimateVramFromRule({ vram: BASE_VRAM, quantize: true, ...invalid })).toEqual(BASE_QUANTIZED);
    }

    const clamped = estimateVramFromRule({
      vram: { ...BASE_VRAM, teOffloadSavingGb: 30 },
      quantize: true, cacheTextEmbeddings: true, batchSize: 0, loraRank: 0, cudaBaselineGb: 0,
    });
    expect(clamped.totalGb).toBe(0);
  });
});
