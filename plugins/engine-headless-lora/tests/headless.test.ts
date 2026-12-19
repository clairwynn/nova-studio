import { describe, expect, it } from 'vitest';
import {
  buildHeadlessYamlConfig,
  BUILTIN_RECIPES,
  parseHeadlessProgressLine,
  validateGitRef,
  validateRepoUrl,
} from '../src/server.js';

describe('engine-headless-lora invariants', () => {
  it('provides verified Anima & MOSS-Image L4 recipes and parses tqdm progress without false positives', () => {
    const anima = BUILTIN_RECIPES.find((r) => r.modelArch === 'anima');
    const moss = BUILTIN_RECIPES.find((r) => r.modelArch === 'moss_image');
    expect(anima).toBeDefined();
    expect(moss?.defaultConfig.cacheTextEmbeddings).toBe(true);

    const parsed = parseHeadlessProgressLine('106/2000 [13:12<3:55:00, 7.47s/it, loss: 0.1425]');
    expect(parsed?.step).toBe(106);
    expect(parsed?.totalSteps).toBe(2000);
    expect(parsed?.loss).toBeCloseTo(0.1425);
    expect(parsed?.speedText).toBe('7.47s/it');

    // Dates and shard downloads without progress context must NOT be misclassified as step progress
    expect(parseHeadlessProgressLine('2026/12/20 INFO Loading weights...')).toBeNull();
    expect(parseHeadlessProgressLine('Fetching shard 1/4 from HuggingFace')).toBeNull();
  });

  it('validates repoUrl and pinnedRef against protocol & git flag injection', () => {
    expect(validateRepoUrl('https://github.com/ostris/ai-toolkit.git')).toBe(
      'https://github.com/ostris/ai-toolkit.git',
    );
    expect(() => validateRepoUrl('file:///etc/passwd')).toThrow();
    expect(() => validateRepoUrl('https://github.com/a/b;id')).toThrow();

    expect(validateGitRef('main')).toBe('main');
    expect(validateGitRef('a1b2c3d')).toBe('a1b2c3d');
    expect(() => validateGitRef('--upload-pack=id')).toThrow();
    expect(() => validateGitRef('a..b')).toThrow();
  });

  it('rejects empty modelNameOrPath in buildHeadlessYamlConfig', () => {
    const anima = BUILTIN_RECIPES[0]!;
    expect(() =>
      buildHeadlessYamlConfig(
        {
          runId: 'r1',
          jobName: 'j1',
          engineId: 'nova.engine-headless-lora',
          recipeId: anima.id,
          datasetId: 'ds1',
          datasetName: 'ds1',
          datasetRemotePath: '/content/ds',
          triggerWord: '',
          steps: 100,
          learningRate: 0.0001,
          loraRank: 16,
          batchSize: 1,
          gradAccum: 1,
          saveEvery: 50,
          resolution: 1024,
          disableSampling: true,
          cacheTextEmbeddings: false,
          extraConfig: { modelNameOrPath: '   ' },
        },
        anima,
        {
          runId: 'r1',
          remoteRunDir: '/content/runs/r1',
          remoteDatasetDir: '/content/runs/r1/dataset',
          remoteOutputDir: '/content/runs/r1/output',
          remoteSecretsPath: '/content/runs/r1/secrets.env',
        },
      ),
    ).toThrow(/modelNameOrPath/);
  });
});
