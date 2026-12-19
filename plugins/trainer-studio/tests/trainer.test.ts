import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCustomInstallScript,
  parseWithCustomRegex,
  renderCommandTemplate,
} from '../../engine-custom-script/src/server.js';
import { BUILTIN_RECIPES, parseHeadlessProgressLine } from '../../engine-headless-lora/src/server.js';
import {
  estimateTrainingCost,
  isDownloadNonEmpty,
  resolveSafeLocalOutputDir,
  sanitizeJobName,
  shouldAutoStopAfterFinish,
} from '../src/policy.js';

describe('trainer-studio & pluggable engines invariants', () => {
  it('enforces zero-data-loss auto-stop guard across all completion/cancel cases', () => {
    // Empty 10KB PAX tar (fileCount === 0) must NEVER count as downloadedLocal!
    expect(isDownloadNonEmpty({ downloadedBytes: 10240, fileCount: 0 })).toBe(false);
    expect(isDownloadNonEmpty({ downloadedBytes: 10240, fileCount: 2 })).toBe(true);

    // Normal finish: must NOT stop if both local download & Drive sync failed
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
      }),
    ).toBe(false);

    // Normal finish: safe to stop if local download succeeded
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: true,
        syncedDrive: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
      }),
    ).toBe(true);

    // Reused session: never auto-stop on normal finish
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: true,
        downloadedLocal: true,
        syncedDrive: true,
        cancelledByUser: false,
        stopSessionOnCancel: false,
      }),
    ).toBe(false);

    // User cancel with stopSession=false: NEVER destroy kept GPU!
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: true,
        stopSessionOnCancel: false,
      }),
    ).toBe(false);
  });

  it('sanitizes jobName against path traversal and shell single-quote injection', () => {
    const safe = sanitizeJobName("../../evil'; rm -rf /", 'fallback_job');
    expect(safe).not.toContain('..');
    expect(safe).not.toContain('/');
    expect(safe).not.toContain("'");
    expect(safe).not.toContain(';');

    const root = path.resolve('data/output');
    const out = resolveSafeLocalOutputDir(root, safe);
    expect(out.startsWith(root + path.sep)).toBe(true);
  });

  it('provides verified Anima & MOSS-Image L4 recipes and parses tqdm progress', () => {
    const anima = BUILTIN_RECIPES.find((r) => r.modelArch === 'anima');
    const moss = BUILTIN_RECIPES.find((r) => r.modelArch === 'moss_image');
    expect(anima).toBeDefined();
    expect(moss?.defaultConfig.cacheTextEmbeddings).toBe(true);

    const parsed = parseHeadlessProgressLine('106/2000 [13:12<3:55:00, 7.47s/it, loss: 0.1425]');
    expect(parsed?.step).toBe(106);
    expect(parsed?.totalSteps).toBe(2000);
    expect(parsed?.loss).toBeCloseTo(0.1425);
    expect(parsed?.speedText).toBe('7.47s/it');
  });

  it('shell-quotes custom-script string vars, wires customInstallScript, and parses regex metrics', () => {
    const cmd = renderCommandTemplate(
      'python train.py --data {{DATASET_DIR}} --trigger {{TRIGGER}} --steps {{STEPS}}',
      {
        DATASET_DIR: '/content/runs/r1/dataset',
        TRIGGER: "ohwx style'; rm -rf /",
        STEPS: 1500,
      },
    );
    expect(cmd).toBe(
      `python train.py --data '/content/runs/r1/dataset' --trigger 'ohwx style'\\''; rm -rf /' --steps 1500`,
    );

    const script = buildCustomInstallScript('pip install default', {
      runId: 'r1',
      jobName: 'j1',
      engineId: 'nova.engine-custom-script',
      recipeId: 'custom-script-default',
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
      extraConfig: { customInstallScript: 'pip install kohya' },
    });
    expect(script).toContain('pip install kohya');
    expect(script).not.toContain('pip install default');

    const metric = parseWithCustomRegex(
      'epoch 2 | step 320/1500 | loss=0.0891',
      '(\\d+)\\s*/\\s*(\\d+)',
      'loss[:=]\\s*([0-9.]+)',
    );
    expect(metric?.step).toBe(320);
    expect(metric?.totalSteps).toBe(1500);
    expect(metric?.loss).toBeCloseTo(0.0891);
  });

  it('estimates L4 training hours and CU budget accurately', () => {
    const est = estimateTrainingCost({ steps: 1000, secPerStepL4: 7.5, hardware: 'L4' });
    expect(est.estimatedHours).toBeCloseTo(2.1, 1);
    expect(est.estimatedCu).toBeGreaterThan(3.5);
  });
});
