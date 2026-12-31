import { describe, expect, it } from 'vitest';
import {
  parseTrainConfig, StelaxisTrainConfigSchema, validateTrainConfig,
} from '../../src/config/index.js';

const engine = {
  modelPackId: 'moss_image',
  datasets: [{ id: 'letters', resolution: [768, 1024] }, { localPath: 'D:\\正则图', isReg: true }],
};
const script = { mode: 'script', datasets: engine.datasets, scriptMode: { launchCommand: 'python train.py --cfg "$STELAXIS_CONFIG_FILE"' } };
const parse = (fields: Record<string, unknown>) => parseTrainConfig({ ...engine, ...fields });

describe('training configuration domains', () => {
  it('fills v3 defaults without conflating an unknown sampler or a measured speed', () => {
    const cfg = parse({});
    expect(cfg).toMatchObject({
      schemaVersion: 3, mode: 'engine', jobName: 'train_job', seed: null, deterministic: false,
      modelPackId: 'moss_image', assets: [], horizonMode: 'steps', steps: 2000, epochs: 10,
      batchSize: 1, gradAccum: 4, initWeightsPath: '', resumeStatePath: '',
      network: { type: 'lora', trainMain: true, linearDim: 32, linearAlpha: 32, factor: -1, extraArgs: {} },
      bucketing: { enabled: true, minRes: 256, maxRes: 1536, step: 64 },
      caching: { cacheLatents: true, cacheLatentsToDisk: true, cacheTextEmbeddings: false },
      optimizer: { type: 'adamw8bit', lr: 0.0001, textEncoder2Lr: null, args: {} },
      scheduler: { type: 'constant', warmupRatio: null, minLrRatio: 0 },
      diffusion: { lossType: 'l2', huberSchedule: 'snr', discreteFlowShift: 3.1582 },
      runtime: { mixedPrecision: 'bf16', quantizeMode: 'qfloat8', numProcesses: 1 },
      sampling: { seed: 42, width: 1024, height: 1024, enabled: false },
      saving: { saveEverySteps: 250, saveState: true, ema: { enabled: false, decay: 0.99 } },
      hooks: [], rawOverride: { locked: false, content: '' }, extraArgs: [],
    });
    expect(cfg.datasets[0]).toMatchObject({ resolution: [768, 1024], repeats: 1, isReg: false, captionExt: 'txt' });
    if (cfg.mode !== 'engine') throw new Error('wrong mode');
    expect(cfg.sampling.sampler).toBeUndefined();
    expect(cfg.diffusion.noiseScheduler).toBeUndefined();
    expect(engine.datasets[0]).not.toHaveProperty('captionExt');
  });

  it('accepts custom optimizer class names, typed overrides, curves and all documented network families', () => {
    for (const type of ['lora', 'locon', 'loha', 'lokr', 'dora', 'oft', 'boft', 'full']) {
      const cfg = parse({
        modelPackId: 'krea2',
        network: { type, blockWeights: { 'blocks.1': 0.25 }, freezeSchedule: [{ pattern: 'attn.*', unfreezeAtStep: 8 }] },
        optimizer: { type: 'training.optimizers.LocalOptimizer', args: { betas: [0.8, 0.9] } },
        scheduler: { type: 'piecewise', piecewisePoints: [{ step: 0, lrMultiplier: 0.5 }] },
        assets: [{ role: 'text_encoder', sourceType: 'direct_url', repoOrUrl: 'https://example.org/model.bin' }],
        runtime: { quantizeMode: 'custom_8bit' },
      });
      expect(cfg.network).toMatchObject({ type, freezeSchedule: [{ unfreezeAtStep: 8 }] });
    }
  });

  it('validates all six hook stages and the per-step interval', () => {
    const hooks = ['pre_install', 'pre_train', 'on_step', 'on_save', 'on_sample', 'post_train'].map((stage) => ({
      stage, language: 'python', script: 'print("ready")',
    }));
    const cfg = parse({ hooks });
    expect(cfg.hooks[2]).toMatchObject({ everyNSteps: 100, timeoutSec: 120, onError: 'warn' });
    expect(cfg.hooks[0]).not.toHaveProperty('everyNSteps');
    for (const invalid of [{ timeoutSec: 601 }, { everyNSteps: 0 }, { script: ' ' }, { onError: 'continue' }]) {
      expect(() => parse({ hooks: [{ ...hooks[2], ...invalid }] })).toThrow();
    }
  });

  it('keeps script drafts independent of inactive engine fields', () => {
    expect(validateTrainConfig(script).ok).toBe(true);
    expect(parseTrainConfig(script)).not.toHaveProperty('runtime');
    for (const value of [
      { ...engine, scriptMode: script.scriptMode }, { ...script, modelPackId: 'moss_image' },
      { ...script, network: { trainMain: true } }, { ...script, scriptMode: { launchCommand: '' } },
      { ...script, scriptMode: { launchCommand: 'python train.py', env: { STELAXIS_RUN_ID: 'forged' } } },
      { ...script, scriptMode: { launchCommand: 'python train.py', configFile: { filename: 'x.json', format: 'json', content: '{' } } },
    ]) expect(validateTrainConfig(value).ok).toBe(false);
  });

  it('rejects out-of-range values and invalid paths, without silently correcting inputs', () => {
    for (const fields of [
      { schemaVersion: 2 }, { steps: 0 }, { batchSize: 2.5 }, { optimizer: { lr: '1e-4' } },
      { optimizer: { lr: Infinity } }, { optimizer: { lr: 0 } }, { seed: 2147483648 }, { seed: -1 },
      { modelOverridePath: '../dir' }, { initWeightsPath: 'data\\..\\out' }, { resumeStatePath: 'https://example.org/weights' },
      { modelOverridePath: 'https://example.org/%2e%2e/path' }, { modelOverridePath: 'file:///weights' },
      { modelOverridePath: 'https://localhost/x' }, { modelOverridePath: 'https://127.0.0.1/x' },
      { modelOverridePath: 'https://[::1]/x' }, { modelOverridePath: 'https://user:pw@example.org/model' },
      { assets: [{ role: 'vae', repoOrUrl: 'x', path: 'y' }] }, { jobName: 'NUL' }, { jobName: '../run' },
      { extraArgs: ['--foo; exit'] }, { network: { rankDropout: -1 } }, { network: { includePatterns: ['('] } },
      { runtime: { attentionBackend: 'invalid' } }, { modelPackId: '' }, { extraConfig: {} },
    ]) expect(StelaxisTrainConfigSchema.safeParse({ ...engine, ...fields }).success).toBe(false);
  });

  it('never echoes credentials and rejects untrusted object graphs before schema defaults', () => {
    const privateValue = 'private-value-for-validation';
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const fields of [
      { packOptions: { apiKey: privateValue } }, { optimizer: { args: { accessToken: privateValue } } },
      { saving: { metadata: { PASSWORD: privateValue } } },
      { hooks: [{ stage: 'pre_train', language: 'bash', script: 'export HF_TOKEN=' + privateValue }] },
      { packOptions: JSON.parse('{"nested":{"__proto__":{"k":true}}}') },
      { packOptions: cycle }, { packOptions: new Date(0) },
    ]) {
      const report = validateTrainConfig({ ...engine, ...fields });
      expect(report.ok).toBe(false);
      expect(report.config).toBeUndefined();
      expect(JSON.stringify(report)).not.toContain(privateValue);
    }
    expect(validateTrainConfig({ ...script, scriptMode: { ...script.scriptMode, env: { API_KEY: '$MY_KEY' } } }).ok).toBe(true);
  });
});

describe('launch validation', () => {
  it('uses album names for datasets only and keeps paths and devices out of identifiers', () => {
    for (const id of ['离线示例', '星轨_日景（组 2）', 'Portrait_01', '景色🌙']) {
      const result = validateTrainConfig({ ...engine, datasets: [{ id }] });
      expect(result.ok).toBe(true);
      expect(result.config?.datasets[0]?.id).toBe(id);
    }
    for (const id of ['../a', 'a/b', 'a\\b', 'a:b', 'CON.jpg', '..', 'name.', 'ab\ncd', ' 尾空格 ']) {
      expect(validateTrainConfig({ ...engine, datasets: [{ id }] }).ok).toBe(false);
    }
    expect(validateTrainConfig({ ...engine, modelPackId: '离线示例' }).ok).toBe(false);
  });

  it('rejects incompatible feature caching and live preview settings before allocation', () => {
    const stochastic = {...engine,packOptions:{vaeLatentMode:'sample'}};
    expect(validateTrainConfig(stochastic).errors[0]?.field).toBe('caching.cacheLatents');
    expect(validateTrainConfig({...stochastic,caching:{cacheLatents:false}}).ok).toBe(true);
    const preview = {...engine,sampling:{enabled:false,useEma:true}};
    expect(validateTrainConfig(preview).errors[0]?.field).toBe('sampling.useEma');
    expect(validateTrainConfig({...preview,saving:{ema:{enabled:true}}}).ok).toBe(true);
  });

  it('rejects incompatible denoising and sampler options before allocation', () => {
    const report=validateTrainConfig({ ...engine, sampling:{enabled:true, sampler:'other',width:1025},
      diffusion:{noiseScheduler:'ddpm',timestepSampling:'shift',weightingScheme:'logit_normal'} });
    expect(report.errors.map(e=>e.code)).toEqual(expect.arrayContaining([
      'FLOW_MATCHING','WEIGHTING','SAMPLER','EMPTY_PROMPT','SAMPLE_SIZE',
    ]));
    expect(validateTrainConfig({ ...engine, sampling:{enabled:true,sampler:'euler',prompts:['flowers']},
      diffusion:{noiseScheduler:'flowmatch',weightingScheme:'cosmap'} }).ok).toBe(true);
  });
  it('validates built-in family, hardware and storage limits before launch', () => {
    const invalid = validateTrainConfig({ ...engine, runtime: { mixedPrecision: 'fp16', attentionBackend: 'flash' },
      network: { trainTextEncoder: true, trainTextEncoder2: true, type: 'full' },
      packOptions: { maxTextLength: 4097, unmatched: true } }, { hardware: 'CPU' });
    expect(invalid.errors.map((x) => x.code)).toEqual(expect.arrayContaining([
      'MOSS_TE', 'MOSS_PRECISION', 'NO_TE2', 'FULL_STORAGE', 'TEXT_LENGTH', 'PACK_OPTIONS', 'CPU_OPTIMIZER', 'CPU_ATTN', 'CPU_FP16',
    ]));
    for (const modelPackId of ['anima','krea2']) {
      expect(validateTrainConfig({ ...engine, modelPackId, packOptions: { maxTextLength: 513 } }).ok).toBe(false);
      expect(validateTrainConfig({ ...engine, modelPackId, packOptions: { maxTextLength: 512 },
        runtime: { quantizeMode: 'none' }, optimizer: { type: 'automagic' } }, { hardware: 'CPU' }).ok).toBe(true);
    }
    expect(validateTrainConfig({ ...engine, packOptions: { maxTextLength: 4096 } }).ok).toBe(true);
    expect(validateTrainConfig({ ...engine, modelPackId: 'custom_pack', packOptions: { novel: 1 } }).ok).toBe(true);
  });

  it('keeps fatal source, checkpoint and configuration errors separate', () => {
    const report = validateTrainConfig({
      ...engine, resumeStatePath: 'state', initWeightsPath: 'weights.safetensors',
      network: { trainTextEncoder: true }, caching: { cacheTextEmbeddings: true },
      scheduler: { type: 'piecewise', piecewisePoints: [{ step: 9, lrMultiplier: 1 }, { step: 9, lrMultiplier: 0 }] },
      sampling: { enabled: true, useEma: true },
    }, { installedPackIds: [], datasetStatus: { letters: { exists: false } } });
    expect(report.ok).toBe(false);
    expect(report.errors.map((x) => x.code)).toEqual(expect.arrayContaining([
      'AMBIGUOUS_RESUME', 'SOURCE_MISSING', 'PACK_NOT_FOUND', 'TRAINED_TE_CACHE', 'STEP_ORDER', 'EMA_OFF',
    ]));
    expect(report.risks).toEqual([]);
    expect(validateTrainConfig({ ...engine, datasets: [{ id: 'd', isReg: true }] }).errors[0]?.code).toBe('NO_PRIMARY_DATASET');
    const dynamicCrop = validateTrainConfig({ ...engine, datasets: [{ id: 'd', randomCrop: true }] });
    expect(dynamicCrop.ok).toBe(true);
    expect(dynamicCrop.risks.map((r) => r.code)).toContain('LATENT_CACHE_AUGMENTATION');
  });

  it('validates pack-declared sampling alignment, postTrainOn hook constraints, and script config filenames', () => {
    const customPack = {
      id: 'moss_image', name: 'MOSS', family: 'moss_image', version: '3.0.0', modality: 'image' as const,
      alignment: 32, defaultHardware: 'A100' as const, dominantResolution: 1024, estimatedSecPerStepL4: 8.5,
      entryModule: 'adapter.py', assets: [], defaults: {}, optionsSchema: {},
      vram: { baseModelGb: 20, quantizedModelGb: 12, teOffloadSavingGb: 4, perBatch1024Gb: 2, rank32OverheadGb: 1, minVramGb: 16, targetVramGb: 24 },
    };
    expect(validateTrainConfig({
      ...engine, sampling: { enabled: true, prompts: ['sunset'], width: 1040, height: 1024 },
    }, { modelPack: customPack }).errors.map((e) => e.code)).toContain('SAMPLE_SIZE');
    expect(validateTrainConfig({
      ...engine, sampling: { enabled: true, prompts: ['sunset'], width: 1056, height: 1024 },
    }, { modelPack: customPack }).ok).toBe(true);
    expect(validateTrainConfig({
      ...engine, hooks: [{ stage: 'post_train', language: 'powershell', script: 'Write-Output 1', postTrainOn: ['completed', 'failed'] }],
    }).ok).toBe(true);
    expect(validateTrainConfig({
      ...engine, hooks: [{ stage: 'pre_train', language: 'python', script: 'print(1)', postTrainOn: ['completed'] }],
    }).ok).toBe(false);
    expect(validateTrainConfig({
      ...script, scriptMode: { ...script.scriptMode, configFile: { filename: '_host_config.json', format: 'json', content: '{}' } },
    }).ok).toBe(false);
    expect(validateTrainConfig({
      ...script, scriptMode: {
        ...script.scriptMode,
        configFile: { filename: 'train.json', format: 'json', content: '{}' },
        auxiliaryConfigFiles: [{ filename: 'TRAIN.json', content: '{}' }],
      },
    }).ok).toBe(false);
  });

  it('does not block a launch merely because risks require explicit confirmation', () => {
    const report = validateTrainConfig({
      ...engine, saving: { saveState: false },
      hooks: [{ stage: 'on_save', language: 'bash', script: 'echo done', timeoutSec: 300 }],
    }, { hardware: 'T4', supportedResolutions: [768], quantizeModes: ['none'], relayEnabled: true });
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.risks.map((r) => r.code)).toEqual(expect.arrayContaining([
      'T4_BF16', 'RESOLUTION', 'QUANTIZATION', 'STATE_DISABLED', 'HOOK_TIMEOUT',
    ]));
    expect(report.estimate).toMatchObject({ precision: 'unknown', estimatedGb: null, estimatedSeconds: null });
  });
});
