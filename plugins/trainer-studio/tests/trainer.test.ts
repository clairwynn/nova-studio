import { describe, expect, it } from 'vitest';
import { parseWithCustomRegex, renderCommandTemplate } from '../../engine-custom-script/src/server.js';
import { BUILTIN_RECIPES, parseHeadlessProgressLine } from '../../engine-headless-lora/src/server.js';
import { estimateTrainingCost, shouldAutoStopAfterFinish } from '../src/policy.js';

describe('trainer-studio & pluggable engines invariants', () => {
  it('enforces zero-data-loss auto-stop guard across all completion/cancel cases', () => {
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

  it('renders custom-script command templates and parses custom regex metrics', () => {
    const cmd = renderCommandTemplate('python train.py --data {{DATASET_DIR}} --steps {{STEPS}}', {
      DATASET_DIR: '/content/runs/r1/dataset',
      STEPS: 1500,
    });
    expect(cmd).toBe('python train.py --data /content/runs/r1/dataset --steps 1500');

    const metric = parseWithCustomRegex('epoch 2 | step 320/1500 | loss=0.0891', '(\\d+)\\s*/\\s*(\\d+)', 'loss[:=]\\s*([0-9.]+)');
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
