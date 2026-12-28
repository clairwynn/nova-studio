import { describe, expect, it } from 'vitest';
import {
  applyFormPatch, applyFullTrainPreset, applyParamGroupPreset, createFullTrainPreset, createParamGroupPreset,
  FullTrainPresetSchema, lockRawConfig, PARAM_GROUPS, ParamGroupPresetSchema, parseRawConfig, parseTrainConfig,
  serializeConfig, serializeScriptFile, unlockRawConfig, validateTrainConfig, type ConfigFormat, type ParamGroup,
} from '../../src/config/index.js';

const formats: ConfigFormat[] = ['json', 'yaml', 'toml'];
const datasets = [{ id: 'train-a', localPath: 'D:\\示例\\参考', resolution: [768, 1024] }];
const header = { id: 'abc', name: '短训练', createdAt: 10, updatedAt: 10 };
const initial = () => parseTrainConfig({
  modelPackId: 'anima', seed: 0, jobName: '风景_1', datasets, triggerWord: 'landscape',
  optimizer: { args: { betas: [0.9, 0.999] }, unetLr: 0.00016 },
  network: { includePatterns: ['blocks\\.\\d+'], blockDims: { 'blocks.1': 4 } },
  saving: { metadata: { 说明: '第一行\n第二行' } },
  hooks: [{ stage: 'on_step', language: 'python', script: 'print("test")\n' }],
});

describe('raw editor', () => {
  it.each(formats)('round-trips the typed engine payload as %s without swallowing a null default', (format) => {
    const before = initial();
    const text = serializeConfig(before, format);
    const data = parseRawConfig(text, format);
    expect(data).not.toHaveProperty('rawOverride');
    expect(parseTrainConfig(data)).toEqual(before);
  });

  it.each(formats)('keeps companion paths in %s and when restoring a model preset', (format) => {
    const roles = ['transformer', 'text_encoder', 'vae', 'tokenizer', 't5_tokenizer', 'llm_adapter', 'scheduler'];
    const assets = roles.map(role => ({ role, sourceType: 'local_path', path: 'D:/模型/' + role }));
    const current = parseTrainConfig({ modelPackId: 'anima', assets, datasets });
    const raw = parseRawConfig(serializeConfig(current, format), format);
    expect(parseTrainConfig(raw)).toMatchObject({ mode: 'engine', assets });
    const target = parseTrainConfig({ modelPackId: 'krea2', datasets: [{ id: 'new' }] });
    expect(applyFullTrainPreset(target, createFullTrainPreset(current, header))).toMatchObject({ assets });
    const group = createParamGroupPreset(current, 'basic', header);
    expect(applyParamGroupPreset(target, group)).toMatchObject({ assets });
  });

  it('rejects null values that TOML would silently drop and leave a different sampling seed', () => {
    const cfg = applyFormPatch(initial(), { sampling: { seed: null } });
    expect(() => serializeConfig(cfg, 'toml')).toThrow(/TOML/);
    expect(parseTrainConfig(parseRawConfig(serializeConfig(cfg, 'json'), 'json'))).toEqual(cfg);
  });

  it('rejects duplicate and unsafe keys, unsupported syntax, aliases and invalid document shapes', () => {
    const invalid: [ConfigFormat, string][] = [
      ['json', '{"name":1,"name":2}'], ['json', '{"name":1,}'], ['json', '{"x": {"constructor":"bad"}}'],
      ['json', 'null'], ['json', '[]'], ['json', 'false'], ['json', '{"n":1e999}'],
      ['yaml', 'x: 1\nx: 2'], ['yaml', 'x: &v [1,2]\ny: *v'], ['yaml', 'x: !!binary c2VjcmV0'],
      ['yaml', 'x: 1\n---\ny: 2'], ['yaml', 'x: .inf'], ['toml', 'n = 1\nn = 2'],
      ['toml', 'constructor = "x"'], ['toml', 'value = 9223372036854775807'], ['toml', 'x = ['],
    ];
    for (const [format, content] of invalid) {
      expect(() => parseRawConfig(content, format), format + ' ' + content).toThrow();
    }
  });

  it('does not expose parser excerpts or accept raw credentials and ambiguous formats', () => {
    const secret = 'MOCK_PRIVATE_VALUE';
    for (const [text, format] of [
      ['{"password":"' + secret + '"}', 'json'], ['accessToken: ' + secret, 'yaml'],
      ['token = "' + secret + '"', 'toml'], ['password = "' + secret, 'toml'],
    ] as const) {
      let message = '';
      try { parseRawConfig(text, format); } catch (e) { message = (e as Error).message; }
      expect(message).not.toBe('');
      expect(message).not.toContain(secret);
    }
    expect(() => parseRawConfig('a: ' + '月'.repeat(350000), 'yaml')).toThrow(/1 MiB/);
  });

  it('treats locked source as authoritative across forms, validation and format changes', () => {
    const current = initial();
    const source = '# hand edited\nmode: engine\nmodelPackId: krea2\nsteps: 23\ndatasets:\n  - id: other\n';
    const locked = lockRawConfig(current, source, 'yaml');
    expect(locked).toMatchObject({ mode: 'engine', modelPackId: 'krea2', steps: 23, datasets: [{ id: 'other' }] });
    expect(serializeConfig(locked, 'yaml')).toBe(source);
    expect(parseRawConfig(serializeConfig(locked, 'json'), 'json').steps).toBe(23);
    expect(validateTrainConfig({ ...locked, steps: 1 }).config?.steps).toBe(23);
    expect(() => applyFormPatch(locked, { steps: 99 })).toThrow(/锁定/);
    expect(() => applyFullTrainPreset(locked, createFullTrainPreset(current, header))).toThrow(/锁定/);
    expect(() => applyParamGroupPreset(locked, createParamGroupPreset(current, 'basic', header))).toThrow(/锁定/);
    const free = unlockRawConfig(locked);
    expect(applyFormPatch(free, { steps: 99 }).steps).toBe(99);
    expect(free.steps).toBe(23);
    expect(locked.rawOverride.locked).toBe(true);
    expect(() => lockRawConfig(current, '{"mode":"script"}', 'json')).toThrow();
    expect(() => lockRawConfig(current, '{"rawOverride":{}}', 'json')).toThrow();
  });

  it('locks a script file separately and never imports engine knobs into its launch envelope', () => {
    const cfg = parseTrainConfig({ mode: 'script', scriptMode: { launchCommand: 'python train.py' }, datasets });
    const raw = 'lr = 0.00015\n[flags]\ngrad = true\n';
    const locked = lockRawConfig(cfg, raw, 'toml');
    if (locked.mode !== 'script') throw new Error('wrong draft');
    expect(locked.scriptMode.configFile).toEqual({ format: 'toml', content: raw, filename: 'user_config.toml' });
    expect(serializeScriptFile(locked, 'toml')).toBe(raw);
    expect(parseRawConfig(serializeScriptFile(locked, 'yaml'), 'yaml')).toEqual({ lr: 0.00015, flags: { grad: true } });
    expect(locked).not.toHaveProperty('runtime');
    expect(locked.scriptMode.launchCommand).toBe('python train.py');
  });
});

describe('full and group presets', () => {
  it('never exports previous dataset paths or overwrites the new selection', () => {
    const preset = createFullTrainPreset(initial(), header, 'L4');
    expect(JSON.stringify(preset)).not.toContain('参考');
    const target = parseTrainConfig({ modelPackId: 'krea2', datasets: [{ id: 'new' }] });
    const applied = applyFullTrainPreset(target, JSON.parse(JSON.stringify(preset)));
    expect(applied.datasets).toEqual(target.datasets);
    expect(applied.datasets).not.toBe(target.datasets);
    expect(applied.jobName).toBe('风景_1');
    expect(target.jobName).toBe('train_job');
    expect(FullTrainPresetSchema.safeParse({ ...preset, config: { datasets } }).success).toBe(false);
    expect(FullTrainPresetSchema.safeParse({ ...preset, mode: 'script' }).success).toBe(false);
  });

  it('round-trips all six groups without storing dataset selections or a mode switch', () => {
    const cfg = initial();
    for (const group of Object.keys(PARAM_GROUPS) as ParamGroup[]) {
      const preset = createParamGroupPreset(cfg, group, header);
      expect(preset.patch).not.toHaveProperty('mode');
      expect(preset.patch).not.toHaveProperty('datasets');
      expect(applyParamGroupPreset(cfg, preset)).toEqual(cfg);
    }
  });

  it('merges nested fields without overwriting unrelated settings or silently accepting a cross-group key', () => {
    const preset = { ...header, group: 'optim_loss', patch: { optimizer: { lr: 0.0002 } } };
    const applied = applyParamGroupPreset(initial(), preset);
    expect(applied.optimizer).toMatchObject({ lr: 0.0002, unetLr: 0.00016, args: { betas: [0.9, 0.999] } });
    for (const patch of [{}, { datasets }, { mode: 'script' }, { network: { linearDim: 8 } },
      { optimizer: { lr: -1 } }, { optimizer: { type: 'missing' } }]) {
      expect(ParamGroupPresetSchema.safeParse({ ...preset, patch }).success).toBe(false);
    }
  });
});
