import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PluginContext, PluginHttpRequest, PluginRouteDefinition } from '@stelaxis/plugin-sdk';
import { parseTrainConfig } from '../../src/config/index.js';
import { HOOK_STAGE_EXECUTION_MODE } from '../../src/hooks/hookRunner.js';
import { BUILTIN_TEMPLATES, DEBUG_TEMPLATE } from '../../src/scriptMode/builtinTemplates.js';
import { previewEnvironment, scriptEnvironment } from '../../src/scriptMode/envBuilder.js';
import { activate } from '../../src/server.js';
import { readRuntimeDiagnosticLine, trainingDiagnostic } from '../../src/telemetry/diagnostics.js';
import { createTelemetryParser } from '../../src/telemetry/parser.js';
import { DEFAULT_TEMPLATE_REGEXES, MAX_REGEX_LINE_LENGTH } from '../../src/telemetry/safeRegex.js';
import { contents, manifest, writeFixture } from '../packs/fixtures.js';

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) fs.rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function createPluginHarness() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-doc04-route-'));
  cleanup.push(dataDir);
  const rootDir = path.resolve(__dirname, '../..');
  const routes = new Map<string, PluginRouteDefinition['handler']>();
  const subscriptions: Array<{ dispose(): void }> = [];
  const settingsMap = new Map<string, unknown>();
  const ctx = {
    pluginId: 'stelaxis.training-engine',
    rootDir,
    dataDir,
    subscriptions,
    settings: {
      get: <T>(key: string, fallback?: T) => (settingsMap.has(key) ? structuredClone(settingsMap.get(key)) : fallback) as T,
      set: (key: string, value: unknown) => { settingsMap.set(key, structuredClone(value)); },
    },
    events: { emit: () => {} },
    registry: {
      registerTrainingEngine: () => {},
      listResourceRefs: async () => [],
      getStorageProvider: () => null,
    },
    registerDiagnostic: () => {},
    registerRoute: (def: PluginRouteDefinition) => { routes.set(`${def.method} ${def.path}`, def.handler); },
  } as unknown as PluginContext;
  activate(ctx);
  const call = async (method: string, routePath: string, body: unknown = {}, params: Record<string, string> = {}) => {
    const handler = routes.get(`${method} ${routePath}`);
    if (!handler) throw new Error(`missing route ${method} ${routePath}`);
    return handler({
      method, path: routePath, body, params, query: {}, headers: {}, signal: new AbortController().signal,
    } as unknown as PluginHttpRequest);
  };
  return { dataDir, call, dispose: () => { subscriptions.forEach((s) => s.dispose()); } };
}

describe('Doc 04 script environment, telemetry, diagnostics, and routes', () => {
  it('builds all STELAXIS_* env vars for steps/epochs and previews session paths with secret redaction', () => {
    const ctx = {
      runId: 'run-42', remoteRunDir: '/content/runs/run-42', remoteOutputDir: '/content/runs/run-42/output',
      remoteDatasetDir: '/content/runs/run-42/dataset', remoteSecretsPath: '/content/runs/run-42/secrets.env',
    };
    const kohya = parseTrainConfig({
      mode: 'script', horizonMode: 'epochs', epochs: 5, steps: 200, batchSize: 2, gradAccum: 4, seed: 7,
      outputFormat: 'kohya', deterministic: true, triggerWord: 'sks', datasets: [{ id: 'a', resolution: [512, 768] }],
      scriptMode: {
        templateId: 'kohya-entrypoint', launchCommand: 'python train.py',
        env: { TRAIN_ENTRYPOINT: 'train.py', BASE_MODEL: '/m', API_TOKEN: '$REAL_TOKEN' },
        configFile: { filename: 'my_kohya.toml', format: 'toml', content: 'epochs = 5' },
      },
    });
    if (kohya.mode !== 'script') throw new Error('expected script mode');
    expect(scriptEnvironment(ctx, kohya)).toMatchObject({
      STELAXIS_RUN_ID: 'run-42', STELAXIS_JOB_NAME: 'train_job', STELAXIS_RUN_DIR: '/content/runs/run-42',
      STELAXIS_DATASET_DIR: '/content/runs/run-42/dataset', STELAXIS_OUTPUT_DIR: '/content/runs/run-42/output',
      STELAXIS_MODELS_DIR: '/content/runs/run-42/models', STELAXIS_TRIGGER_WORD: 'sks',
      STELAXIS_STEPS: '0', STELAXIS_EPOCHS: '5', STELAXIS_HORIZON_MODE: 'epochs',
      STELAXIS_LIMIT_FLAG: '--max_train_epochs', STELAXIS_LIMIT_VALUE: '5',
      STELAXIS_BATCH_SIZE: '2', STELAXIS_GRAD_ACCUM: '4', STELAXIS_SEED: '7', STELAXIS_OUTPUT_FORMAT: 'kohya',
      STELAXIS_DETERMINISTIC: '1',
      STELAXIS_RESOLUTION: '512', STELAXIS_RESOLUTIONS: '512,768',
      STELAXIS_CONFIG_FILE: '/content/runs/run-42/my_kohya.toml',
      STELAXIS_CONTROL_DIR: '/content/runs/run-42/control',
      STELAXIS_GRACEFUL_STOP_FILE: '/content/runs/run-42/.stelaxis_graceful_stop',
    });
    const previewDefault = previewEnvironment(kohya);
    expect(previewDefault.STELAXIS_RUN_DIR).toBe('/content/runs/<id>');
    expect(previewDefault.API_TOKEN).toBe('__REDACTED__');
    const previewLive = previewEnvironment(kohya, ctx);
    expect(previewLive.STELAXIS_RUN_DIR).toBe('/content/runs/run-42');
    expect(previewLive.API_TOKEN).toBe('__REDACTED__');
    const debugCfg = parseTrainConfig({
      mode: 'script', datasets: [{ id: 'a' }],
      scriptMode: { templateId: DEBUG_TEMPLATE, launchCommand: 'python -V' },
    });
    if (debugCfg.mode !== 'script') throw new Error('expected script mode');
    expect(scriptEnvironment(ctx, debugCfg).STELAXIS_OUTPUT_DIR).toBe('/content/runs/run-42/.stelaxis-debug-sim');
    expect(scriptEnvironment(ctx, debugCfg).STELAXIS_DETERMINISTIC).toBe('0');
  });

  it('extracts extended metrics up to 2048 chars and maps all runtime diagnostic markers objectively', () => {
    expect(MAX_REGEX_LINE_LENGTH).toBe(2048);
    const parser = createTelemetryParser(DEFAULT_TEMPLATE_REGEXES);
    const padded = 'a'.repeat(1800) + ' step=12/100 loss=0.125 lr=1e-4 epoch 2 eta_sec=90 grad_norm=0.8 vram=14.2 2.5 steps/s';
    expect(parser(padded)).toMatchObject({
      step: 12, totalSteps: 100, loss: 0.125, lr: 1e-4, epoch: 2, etaSec: 90,
      gradNorm: 0.8, vramUsedGb: 14.2, speedText: '2.5 steps/s',
    });
    const markers = [
      ['STELAXIS_ENV_ISSUE:bf16', 'BF16_UNSUPPORTED'],
      ['STELAXIS_ENV_ISSUE:device_count', 'UNKNOWN'],
      ['STELAXIS_ENV_ISSUE:flash', 'UNKNOWN'],
      ['STELAXIS_ENV_ISSUE:environment_changed', 'UNKNOWN'],
      ['STELAXIS_ENV_ISSUE:diffusers', 'UNKNOWN'],
      ['huggingface_hub 401 Unauthorized', 'HF_UNAUTHORIZED'],
      ['OSError: [Errno 28] No space left on device', 'DISK_FULL'],
      ['ConnectionError: Connection reset by peer', 'NETWORK_DROP'],
      ['torch.OutOfMemoryError: CUDA out of memory', 'CUDA_OOM'],
    ] as const;
    for (const [line, expectedCode] of markers) {
      const event = readRuntimeDiagnosticLine(line);
      expect(event, line).not.toBeNull();
      const diag = trainingDiagnostic(event!);
      expect(diag?.code, line).toBe(expectedCode);
      expect(diag?.fact).not.toMatch(/建议|推荐|试试|请先尝试/);
    }
    expect(HOOK_STAGE_EXECUTION_MODE).toEqual({
      pre_install: 'sync', pre_train: 'sync', on_step: 'async_bounded',
      on_save: 'sync', on_sample: 'sync', post_train: 'sync',
    });
    const debugTpl = BUILTIN_TEMPLATES.find((t) => t.id === DEBUG_TEMPLATE);
    expect(debugTpl?.description).toContain('跳过安装脚本和全部钩子');
  });

  it('serves /script-env-preview with session context, /hooks/test 4xx errors, and /model-packs/:id/upgrade', async () => {
    const harness = createPluginHarness();
    try {
      const scriptCfg = parseTrainConfig({
        mode: 'script', datasets: [{ id: 'a' }],
        hooks: [{ stage: 'pre_train', language: 'python', script: 'print(1)' }],
        scriptMode: { launchCommand: 'python train.py', env: { MY_KEY: '$SECRET_VAL' } },
      });
      const preview = await harness.call('POST', '/script-env-preview', {
        config: scriptCfg,
        context: {
          runId: 'live-1', remoteRunDir: '/runs/live-1', remoteOutputDir: '/runs/live-1/output',
          remoteDatasetDir: '/runs/live-1/dataset', remoteSecretsPath: '/runs/live-1/secrets.env',
        },
      }) as { body: { env: Record<string, string> } };
      expect(preview.body.env.STELAXIS_RUN_DIR).toBe('/runs/live-1');
      expect(preview.body.env.MY_KEY).toBe('__REDACTED__');

      const badHash = await harness.call('POST', '/hooks/test', {
        config: scriptCfg, sha256: '0'.repeat(64), hookIndex: 0, mode: 'syntax',
      }) as { status?: number; body: { code?: string } };
      expect(badHash.status).toBe(409);
      expect(badHash.body.code).toBe('HOOK_TEST_CHANGED');

      const srcV1 = path.join(harness.dataDir, 'src-v1');
      const srcV2 = path.join(harness.dataDir, 'src-v2');
      writeFixture(srcV1, contents(manifest('ext_pack', 'moss_image')));
      writeFixture(srcV2, contents({ ...manifest('ext_pack', 'moss_image'), version: '2.0.0' }));
      await harness.call('POST', '/model-packs/import', { kind: 'local_dir', pathOrUrl: srcV1 });
      const staged = await harness.call('POST', '/model-packs/:id/upgrade', {
        action: 'stage', source: { kind: 'local_dir', pathOrUrl: srcV2 },
      }, { id: 'ext_pack' }) as { body: { candidateId: string; review: { installationId: string; sha256: string } } };
      expect(staged.body.candidateId).toBeTruthy();
      const committed = await harness.call('POST', '/model-packs/:id/upgrade', {
        action: 'commit', candidateId: staged.body.candidateId,
        approval: {
          packId: 'ext_pack', installationId: staged.body.review.installationId,
          sha256: staged.body.review.sha256, accepted: true,
        },
      }, { id: 'ext_pack' }) as { body: { review: { approved: boolean; meta: { version: string } } } };
      expect(committed.body.review).toMatchObject({ approved: true, meta: { version: '2.0.0' } });
    } finally {
      harness.dispose();
    }
  });
});
