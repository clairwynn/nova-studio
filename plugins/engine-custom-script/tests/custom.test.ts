import { describe, expect, it } from 'vitest';
import {
  buildCustomInstallScript,
  parseWithCustomRegex,
  renderCommandTemplate,
} from '../src/server.js';

describe('engine-custom-script invariants', () => {
  it('shell-quotes string vars, wires customInstallScript, and parses regex metrics', () => {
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

  it('tolerates invalid user regexes without throwing', () => {
    expect(parseWithCustomRegex('step 10/100', '[unclosed', '(bad')).toBeNull();
  });
});
