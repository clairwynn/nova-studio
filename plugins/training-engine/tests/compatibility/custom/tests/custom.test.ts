import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  Disposable,
  StelaxisEvent,
  PluginContext,
  PluginManifest,
  PluginRouteDefinition,
  RemoteTrainContext,
  StorageCloudProvider,
  TrainingEngine,
  TrainJobSpec,
  TrainTelemetryEvent,
} from '@stelaxis/plugin-sdk';
import {
  compileSafeRegex,
  createTelemetryLineBuffer,
  detectOomLine,
  isSafeCustomRegexPattern,
  MAX_TELEMETRY_LINE_BYTES,
  parseTelemetryLine,
  REDACTED_PLACEHOLDER,
  redactSecretString,
  sanitizeForRemoteSpec,
  TELEMETRY_PREFIX,
} from '../src/protocol.js';
import {
  BUILTIN_SCRIPT_TEMPLATES,
  BUILTIN_TEMPLATE_IDS,
  createTemplateStore,
  TemplateStoreError,
  validateCustomTemplate,
} from '../src/templates.js';
import pluginDefault, {
  buildCustomGracefulStopScript,
  buildCustomInstallScript,
  buildCustomSmokeTestScript,
  buildRedactedEnvPreview,
  buildStandardEnvVars,
  CUSTOM_SMOKE_ENGINE_ID,
  CUSTOM_SMOKE_RESULT_PREFIX,
  CUSTOM_SMOKE_UNSUPPORTED_REASON,
  extractCustomResumeStepHint,
  INTERNAL_SMOKE_PROBE_ID_KEY,
  parseWithCustomRegex,
  renderCommandTemplate,
  resolveCustomSmokeCapability,
  resolveCustomSmokeProbeId,
  resolveGracefulStopFile,
  resolveModelsDir,
  shQuote,
  STANDARD_ENV_VAR_NAMES,
} from '../src/server.js';

const PLUGIN_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const TEMP_DIRS: string[] = [];

const SHELL_INJECTION_PAYLOADS = [
  "ohwx style'; rm -rf /; echo '",
  '$(whoami)',
  '`id`',
  'line1\nexport EVIL=1',
  '/mnt/d/云端数据/dir with spaces/a$HOME',
  'foo"bar\\baz&qux|cat',
] as const;

const REDOS_REGEX_SAMPLES = [
  '(a+)+$',
  '([a-zA-Z]+)*$',
  '(a|a?)+$',
] as const;

const VALID_TELEMETRY_SAMPLES: readonly {
  id: string;
  line: string;
  expected: TrainTelemetryEvent;
}[] = [
  {
    id: 'full-metric-checkpoint-sample',
    line: '__STELAXIS_TELEMETRY__ {"step":250,"totalSteps":2000,"loss":0.0384,"lr":0.0001,"vramUsedGb":18.4,"speedText":"1.42s/it","checkpointPath":"/content/out/step_250.safetensors","samplePath":"/content/out/sample_250.png"}',
    expected: {
      step: 250,
      totalSteps: 2000,
      loss: 0.0384,
      lr: 0.0001,
      vramUsedGb: 18.4,
      speedText: '1.42s/it',
      checkpointPath: '/content/out/step_250.safetensors',
      samplePath: '/content/out/sample_250.png',
    },
  },
  {
    id: 'total-alias-and-sample-alias',
    line: '__STELAXIS_TELEMETRY__ {"step":100,"total":1000,"loss":0.042,"sample":"/content/out/s100.png"}',
    expected: {
      step: 100,
      totalSteps: 1000,
      loss: 0.042,
      samplePath: '/content/out/s100.png',
    },
  },
  {
    id: 'oom-detected-event',
    line: '__STELAXIS_TELEMETRY__ {"step":120,"totalSteps":1000,"vramUsedGb":23.9,"oomDetected":true}',
    expected: {
      step: 120,
      totalSteps: 1000,
      vramUsedGb: 23.9,
      oomDetected: true,
    },
  },
  {
    id: 'unicode-speed-text-sample',
    line: '__STELAXIS_TELEMETRY__ {"step":500,"totalSteps":1000,"loss":0.0215,"speedText":"2.1秒/步"}',
    expected: {
      step: 500,
      totalSteps: 1000,
      loss: 0.0215,
      speedText: '2.1秒/步',
    },
  },
  {
    id: 'graceful-stop-final-checkpoint',
    line: '__STELAXIS_TELEMETRY__ {"step":612,"totalSteps":1000,"loss":0.0198,"checkpointPath":"/content/out/graceful_step_612.safetensors"}',
    expected: {
      step: 612,
      totalSteps: 1000,
      loss: 0.0198,
      checkpointPath: '/content/out/graceful_step_612.safetensors',
    },
  },
];

const MALFORMED_TELEMETRY_SAMPLES = [
  { id: 'truncated-json', line: '__STELAXIS_TELEMETRY__ {"step":100,"loss":0.0' },
  { id: 'invalid-syntax', line: '__STELAXIS_TELEMETRY__ {step: 100}' },
  { id: 'json-array', line: '__STELAXIS_TELEMETRY__ [1, 2, 3]' },
  { id: 'json-primitive-number', line: '__STELAXIS_TELEMETRY__ 42' },
  { id: 'json-primitive-string', line: '__STELAXIS_TELEMETRY__ "hello"' },
  { id: 'json-null', line: '__STELAXIS_TELEMETRY__ null' },
  { id: 'wrong-step-type', line: '__STELAXIS_TELEMETRY__ {"step":"abc","loss":0.05}' },
  { id: 'negative-step', line: '__STELAXIS_TELEMETRY__ {"step":-5,"totalSteps":100}' },
  { id: 'zero-total-steps', line: '__STELAXIS_TELEMETRY__ {"step":10,"totalSteps":0}' },
  { id: 'string-loss', line: '__STELAXIS_TELEMETRY__ {"step":10,"loss":"0.05"}' },
  { id: 'non-boolean-oom', line: '__STELAXIS_TELEMETRY__ {"step":10,"oomDetected":"yes"}' },
  { id: 'empty-payload', line: '__STELAXIS_TELEMETRY__   ' },
  { id: 'noise-no-prefix', line: 'epoch 1 downloading weights from mirror...' },
  { id: 'proto-pollution', line: '__STELAXIS_TELEMETRY__ {"__proto__":{"polluted":true},"step":1,"loss":0.1}' },
  { id: 'path-traversal-sample', line: '__STELAXIS_TELEMETRY__ {"step":50,"samplePath":"../../etc/passwd"}' },
  { id: 'oversized-line', line: `__STELAXIS_TELEMETRY__ {"step":1,"speedText":"${'x'.repeat(70_000)}"}` },
] as const;

const SECRET_REDACTION_SAMPLES = [
  { id: 'hf-token-env', text: 'HF_TOKEN=hf_FAKE_SECRET_1234567890', secret: 'hf_FAKE_SECRET_1234567890' },
  { id: 'bearer-header', text: 'Authorization: Bearer FAKE_BEARER_TOKEN_XYZ', secret: 'FAKE_BEARER_TOKEN_XYZ' },
  { id: 'query-token', text: 'https://example.invalid/file?token=FAKE_QTOK_999&a=1', secret: 'FAKE_QTOK_999' },
  { id: 'api-key-json', text: '{"apiKey":"FAKE_API_KEY_ABC","step":1}', secret: 'FAKE_API_KEY_ABC' },
  { id: 'password-kv', text: 'password=FAKE_PASS_SECRET_001', secret: 'FAKE_PASS_SECRET_001' },
] as const;

const CHUNKED_STREAM_FIXTURE = {
  fullText: [
    'loading model...',
    '__STELAXIS_TELEMETRY__ {"step":10,"totalSteps":100,"loss":0.125,"speedText":"1.5秒/步"}',
    'noise mid line\r',
    '__STELAXIS_TELEMETRY__ {"step":20,"totalSteps":100,"loss":0.091,"samplePath":"/content/out/s20.png"}\r',
    '__STELAXIS_TELEMETRY__ {bad_json',
    '__STELAXIS_TELEMETRY__ {"step":30,"totalSteps":100,"loss":0.072}',
  ].join('\n'),
  splitSizesBytes: [7, 13, 19, 31] as const,
};

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stelaxis-p07-test-${label}-`));
  TEMP_DIRS.push(dir);
  return dir;
}

function makeSpec(overrides: Partial<TrainJobSpec> = {}): TrainJobSpec {
  return {
    runId: 'run-p07-demo-01',
    jobName: 'demo-lora-p07',
    engineId: 'stelaxis.engine-custom-script',
    recipeId: 'custom-script-default',
    datasetId: 'ds-fake-01',
    datasetName: 'fake-dataset',
    datasetLocalPath: 'C:\\fake-local\\datasets\\fake-dataset',
    datasetRemotePath: '/content/runs/run-p07-demo-01/dataset',
    triggerWord: 'ohwx_style',
    steps: 1000,
    learningRate: 0.0001,
    loraRank: 16,
    batchSize: 1,
    gradAccum: 2,
    saveEvery: 250,
    resolution: 1024,
    disableSampling: false,
    cacheTextEmbeddings: true,
    resumeCheckpointPath: '/content/runs/prev/step_250.safetensors',
    extraConfig: {},
    ...overrides,
  };
}

function makeRunCtx(overrides: Partial<RemoteTrainContext> = {}): RemoteTrainContext {
  return {
    runId: 'run-p07-demo-01',
    remoteRunDir: '/content/runs/run-p07-demo-01',
    remoteDatasetDir: '/content/runs/run-p07-demo-01/dataset',
    remoteOutputDir: '/content/runs/run-p07-demo-01/output',
    remoteSecretsPath: '/content/runs/run-p07-demo-01/.secrets.env',
    ...overrides,
  };
}

function makeFakeStorageProvider(): StorageCloudProvider {
  return {
    id: 'stelaxis.storage-cloud',
    displayName: 'Mock Storage',
    ensureAssetsOnSession: async () => ({
      ok: true,
      resolvedPaths: {},
      cacheHits: 0,
      downloadedBytes: 0,
      elapsedMs: 1,
    }),
    listCachedModels: async () => [],
    evictCacheEntry: async () => false,
    archiveArtifacts: async () => ({ ok: true, destinations: [] }),
    checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
  };
}

function createHarness(
  dataDir: string,
  initialSettings: Record<string, unknown> = {},
  coreSettings: Record<string, unknown> = {},
) {
  const settings = new Map<string, unknown>(Object.entries(initialSettings));
  const core = new Map<string, unknown>(Object.entries(coreSettings));
  const listeners = new Map<string, Set<(ev: StelaxisEvent) => void>>();
  const routes: PluginRouteDefinition[] = [];
  const subscriptions: Disposable[] = [];
  let storageProviders: StorageCloudProvider[] = [];
  let registeredEngine: TrainingEngine | null = null;

  const manifest: PluginManifest = {
    id: 'stelaxis.engine-custom-script',
    name: '万能自定义脚本引擎',
    version: '2.0.0',
    apiVersion: '1',
    category: 'training-engine',
    description: 'test',
    entry: { server: './dist/server.mjs' },
    contributes: { group: 'training', navItems: [], topbarWidget: false, settings: [] },
    permissions: ['network.remote'],
  };

  const noopDisposable: Disposable = { dispose: () => {} };
  const ctx: PluginContext = {
    pluginId: manifest.id,
    manifest,
    rootDir: dataDir,
    dataDir,
    appDataRoot: dataDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    events: {
      emit: (ev) => {
        for (const handler of listeners.get(ev.type) ?? []) handler(ev);
      },
      on: (type, handler) => {
        const castHandler = handler as unknown as (ev: StelaxisEvent) => void;
        let bucket = listeners.get(type);
        if (!bucket) {
          bucket = new Set();
          listeners.set(type, bucket);
        }
        bucket.add(castHandler);
        return { dispose: () => { bucket?.delete(castHandler); } };
      },
    },
    settings: {
      getAll: () => Object.fromEntries(settings.entries()),
      get: <T = unknown>(key: string, fallback?: T): T =>
        (settings.has(key) ? settings.get(key) : fallback) as T,
      set: (key, value) => {
        settings.set(key, value);
      },
      getCore: <T = unknown>(key: string, fallback?: T): T =>
        (core.has(key) ? core.get(key) : fallback) as T,
    },
    registry: {
      registerComputeProvider: () => noopDisposable,
      getComputeProvider: () => null,
      listComputeProviders: () => [],
      registerTrainingEngine: (engine) => {
        registeredEngine = engine;
        return noopDisposable;
      },
      getTrainingEngine: (id) => (registeredEngine?.id === id ? registeredEngine : null),
      listTrainingEngines: () => (registeredEngine ? [registeredEngine] : []),
      registerDatasetProvider: () => noopDisposable,
      getDatasetProvider: () => null,
      listDatasetProviders: () => [],
      registerStorageProvider: (p) => {
        storageProviders.push(p);
        return { dispose: () => { storageProviders = storageProviders.filter((x) => x !== p); } };
      },
      getStorageProvider: (id) => (id ? storageProviders.find((p) => p.id === id) ?? null : storageProviders[0] ?? null),
      listStorageProviders: () => [...storageProviders],
      registerWorkflowPort: () => noopDisposable,
      getWorkflowPort: () => null,
      listWorkflowPorts: () => [],
    },
    runs: {
      createRun: () => { throw new Error('unused'); },
      getRun: () => null,
      listRuns: () => [],
      updateRun: () => null,
      appendLog: () => { throw new Error('unused'); },
      listLogs: () => [],
      acquireGlobalGrabLock: () => noopDisposable,
      registerReattachHandler: () => noopDisposable,
    },
    subscriptions,
    registerRoute: (route) => {
      routes.push(route);
      return noopDisposable;
    },
    registerInterval: () => noopDisposable,
    registerDiagnostic: () => noopDisposable,
  };

  pluginDefault.activate(ctx);

  const callRoute = async (
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts: { body?: unknown; params?: Record<string, string> } = {},
  ) => {
    const matched = routes.find((r) => r.method === method && r.path === routePath);
    if (!matched) throw new Error(`Route not registered: ${method} ${routePath}`);
    return matched.handler({
      method,
      path: routePath,
      query: {},
      params: opts.params ?? {},
      body: opts.body,
      headers: {},
      signal: new AbortController().signal,
    });
  };

  return {
    ctx,
    getEngine: (): TrainingEngine => {
      if (!registeredEngine) throw new Error('engine was not registered');
      return registeredEngine;
    },
    setSetting: (k: string, v: unknown) => { settings.set(k, v); },
    setStorageProviders: (list: StorageCloudProvider[]) => { storageProviders = [...list]; },
    callRoute,
    dispose: () => {
      for (const s of subscriptions) s.dispose();
    },
  };
}

describe('engine-custom-script invariants (legacy regression)', () => {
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
    expect(renderCommandTemplate('--lr {{LR}} --bad {{MISSING}}', { LR: Number.NaN })).toBe('--lr 0 --bad ');
    expect(renderCommandTemplate('--lr {{LR}}', { LR: Number.POSITIVE_INFINITY })).toBe('--lr 0');

    const script = buildCustomInstallScript('pip install default', makeSpec({
      extraConfig: { customInstallScript: 'pip install kohya' },
    }));
    expect(script).toBe('set -euo pipefail\npip install kohya');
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

  it('tolerates invalid user regexes, clips lines at 512 chars, and hot-reloads via settings.changed', () => {
    expect(parseWithCustomRegex('step 10/100', '[unclosed', '(bad')).toBeNull();
    expect(parseWithCustomRegex('10/100', '(\\d+)'.repeat(60), '')).toBeNull();

    const longLine = `${'noise '.repeat(90)} step 50/100 loss=0.05`;
    expect(longLine.length).toBeGreaterThan(512);
    expect(parseWithCustomRegex(longLine, '(\\d+)\\s*/\\s*(\\d+)', 'loss=([0-9.]+)')).toBeNull();

    const h = createHarness(createTempDir('reload'), {
      stepRegex: '(\\d+)/(\\d+)',
      lossRegex: 'loss=([0-9.]+)',
    });
    const engine = h.getEngine();
    expect(engine.parseLogLine('12/100 loss=0.5')).toEqual({ step: 12, totalSteps: 100, loss: 0.5 });

    h.setSetting('stepRegex', '[broken');
    h.setSetting('lossRegex', 'l:([0-9.]+)');
    h.ctx.events.emit({ type: 'settings.changed', scope: 'stelaxis.engine-custom-script' });
    expect(engine.parseLogLine('12/100 l:0.25')).toEqual({ step: undefined, totalSteps: undefined, loss: 0.25 });
    h.dispose();
  });

  it('keeps recipe CRUD protecting builtin ID custom-script-default', async () => {
    const h = createHarness(createTempDir('recipes'));
    const engine = h.getEngine();
    const initial = await engine.listRecipes();
    expect(initial).toHaveLength(1);
    expect(initial[0]?.id).toBe('custom-script-default');

    await expect(
      engine.importRecipe({
        id: 'custom-script-default',
        engineId: 'other',
        name: 'evil',
        modelArch: 'custom',
        description: '',
        recommendedGpu: 'L4',
        minVramGb: 16,
        estimatedSecPerStepL4: 4,
        schemaVersion: 1,
        isBuiltin: false,
        defaultConfig: {},
        advancedFields: [],
        warnings: [],
      }),
    ).rejects.toThrow(/与内置模板冲突/);

    const saved = await engine.importRecipe({
      id: 'my-kohya-tpl',
      engineId: 'other',
      name: 'Kohya Demo',
      modelArch: 'sdxl',
      description: 'demo',
      recommendedGpu: 'L4',
      minVramGb: 16,
      estimatedSecPerStepL4: 4,
      schemaVersion: 1,
      isBuiltin: false,
      defaultConfig: {},
      advancedFields: [],
      warnings: [],
    });
    expect(saved.engineId).toBe('stelaxis.engine-custom-script');
    expect(saved.isBuiltin).toBe(false);
    expect(await engine.listRecipes()).toHaveLength(2);
    expect(await engine.deleteRecipe?.('my-kohya-tpl')).toBe(true);
    expect(await engine.deleteRecipe?.('my-kohya-tpl')).toBe(false);
    h.dispose();
  });
});

describe('P07 __STELAXIS_TELEMETRY__ JSONL protocol, chunk buffering & malformed tolerance', () => {
  it('parses all 5 valid JSONL samples including total/sample aliases and unicode speedText', () => {
    for (const sample of VALID_TELEMETRY_SAMPLES) {
      expect(sample.line.startsWith(TELEMETRY_PREFIX)).toBe(true);
      expect(parseTelemetryLine(sample.line)).toEqual(sample.expected);
    }
    expect(parseTelemetryLine('__STELAXIS_TELEMETRY__ {"step":5,"checkpoint":"/content/out/c5.safetensors"}')).toEqual({
      step: 5,
      checkpointPath: '/content/out/c5.safetensors',
    });
    expect(detectOomLine('CUDA out of memory. Tried to allocate 2.00 GiB')).toBe(true);
    expect(parseTelemetryLine('RuntimeError: OutOfMemoryError during backward')).toEqual({ oomDetected: true });
    expect(parseTelemetryLine('epoch 1 step 5 loss=0.3')).toBeNull();
  });

  it('rejects all 16 malformed/adversarial lines without throwing or polluting Object.prototype', () => {
    expect(MALFORMED_TELEMETRY_SAMPLES).toHaveLength(16);
    for (const sample of MALFORMED_TELEMETRY_SAMPLES) {
      expect(parseTelemetryLine(sample.line), sample.id).toBeNull();
    }
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    expect(parseTelemetryLine('__STELAXIS_TELEMETRY__ {"constructor":{"x":1},"step":1}')).toBeNull();
    expect(parseTelemetryLine('__STELAXIS_TELEMETRY__ {"prototype":{"x":1},"step":1}')).toBeNull();
    expect(parseTelemetryLine('__STELAXIS_TELEMETRY__ {"step":1,"checkpointPath":"/content/../secret"}')).toBeNull();
    expect(parseTelemetryLine('__STELAXIS_TELEMETRY__ {"step":1,"samplePath":"relative/sample.png"}')).toBeNull();
  });

  it('reassembles UTF-8 chunks across multi-byte Chinese, CRLF, half-lines, bad JSON & oversized drops', () => {
    const rawBytes = Buffer.from(CHUNKED_STREAM_FIXTURE.fullText, 'utf8');
    for (const chunkSize of CHUNKED_STREAM_FIXTURE.splitSizesBytes) {
      const buf = createTelemetryLineBuffer();
      const events: TrainTelemetryEvent[] = [];
      for (let i = 0; i < rawBytes.length; i += chunkSize) {
        events.push(...buf.push(rawBytes.subarray(i, i + chunkSize)));
      }
      events.push(...buf.flush());
      expect(events).toEqual([
        { step: 10, totalSteps: 100, loss: 0.125, speedText: '1.5秒/步' },
        { step: 20, totalSteps: 100, loss: 0.091, samplePath: '/content/out/s20.png' },
        { step: 30, totalSteps: 100, loss: 0.072 },
      ]);
    }

    const buf = createTelemetryLineBuffer();
    const oversized = `__STELAXIS_TELEMETRY__ {"step":1,"speedText":"${'z'.repeat(MAX_TELEMETRY_LINE_BYTES + 200)}"}\n`;
    const valid = '__STELAXIS_TELEMETRY__ {"step":99,"loss":0.01}';
    const combined = Buffer.from(oversized + valid, 'utf8');
    const out: TrainTelemetryEvent[] = [];
    for (let i = 0; i < combined.length; i += 4096) {
      out.push(...buf.push(combined.subarray(i, i + 4096)));
    }
    out.push(...buf.flush());
    expect(out).toEqual([{ step: 99, loss: 0.01 }]);

    buf.push('__STELAXIS_TELEMETRY__ {"step":1');
    buf.reset();
    expect(buf.flush()).toEqual([]);
  });

  it('ensures prefixed lines strictly use JSONL and never fall back to regex on malformed payloads', () => {
    const h = createHarness(createTempDir('prefixed'), {
      stepRegex: '(\\d+)/(\\d+)',
      lossRegex: 'loss=([0-9.]+)',
    });
    const engine = h.getEngine();
    expect(engine.parseTelemetryLine?.('__STELAXIS_TELEMETRY__ {bad 10/100 loss=0.5}')).toBeNull();
    expect(engine.parseLogLine('__STELAXIS_TELEMETRY__ {bad 10/100 loss=0.5}')).toBeNull();
    expect(engine.parseTelemetryLine?.('__STELAXIS_TELEMETRY__ {"step":10,"total":100,"loss":0.5,"sample":"/content/out/s.png"}')).toEqual({
      step: 10,
      totalSteps: 100,
      loss: 0.5,
      samplePath: '/content/out/s.png',
    });
    expect(engine.parseTelemetryLine?.('20/100 loss=0.25 CUDA out of memory')).toEqual({
      step: 20,
      totalSteps: 100,
      loss: 0.25,
      oomDetected: true,
    });
    expect(engine.parseLogLine('__STELAXIS_TELEMETRY__ {"step":42,"totalSteps":100,"loss":0.12,"speedText":"1.1s/it"}')).toEqual({
      step: 42,
      totalSteps: 100,
      loss: 0.12,
      speedText: '1.1s/it',
    });
    h.dispose();
  });
});

describe('P07 builtin templates, CRUD routes & builtin ID protection', () => {
  it('ships 3 builtin templates with __STELAXIS_TELEMETRY__, $STELAXIS_GRACEFUL_STOP_FILE & $STELAXIS_MODELS_DIR fallback', () => {
    expect(BUILTIN_SCRIPT_TEMPLATES).toHaveLength(3);
    expect(Array.from(BUILTIN_TEMPLATE_IDS).sort()).toEqual([
      'diffusers-lora-standard',
      'kohya-sd-scripts-lora',
      'python-debug-benchmark',
    ]);
    for (const tpl of BUILTIN_SCRIPT_TEMPLATES) {
      expect(tpl.isBuiltin).toBe(true);
      expect(tpl.installScript.trim().length).toBeGreaterThan(0);
      expect(tpl.launchCommand).toContain('__STELAXIS_TELEMETRY__');
      expect(tpl.launchCommand).toContain('STELAXIS_GRACEFUL_STOP_FILE');
      expect(tpl.launchCommand).toContain('STELAXIS_MODELS_DIR');
      expect(validateCustomTemplate({ ...tpl, isBuiltin: false }).ok).toBe(true);
    }
  });

  it('supports template CRUD with atomic persistence, blocks builtin overwrite/delete & unsafe regex', async () => {
    const dataDir = createTempDir('tpl-store');
    const store = createTemplateStore(dataDir);
    expect(store.list()).toHaveLength(3);

    const saved = store.save({
      id: 'my-simpletuner',
      name: 'SimpleTuner Demo',
      framework: 'simpletuner',
      description: 'custom template',
      installScript: 'pip install simpletuner',
      launchCommand: 'python3 run.py --steps {{STEPS}}',
      stepRegex: 'step\\s+(\\d+)/(\\d+)',
      lossRegex: 'loss=([0-9.]+)',
    });
    expect(saved.isBuiltin).toBe(false);
    expect(store.get('my-simpletuner')?.name).toBe('SimpleTuner Demo');
    expect(createTemplateStore(dataDir).get('my-simpletuner')?.framework).toBe('simpletuner');

    const overwriteBuiltin = () =>
      store.save({
        id: 'diffusers-lora-standard',
        name: 'Hijack',
        framework: 'diffusers',
        installScript: 'echo hijack',
        launchCommand: 'echo hijack',
      });
    expect(overwriteBuiltin).toThrowError(TemplateStoreError);
    try {
      overwriteBuiltin();
    } catch (err) {
      expect((err as TemplateStoreError).code).toBe('BUILTIN_CONFLICT');
      expect((err as TemplateStoreError).status).toBe(409);
    }

    expect(() => store.remove('kohya-sd-scripts-lora')).toThrowError(TemplateStoreError);
    expect(() =>
      store.save({
        id: 'bad-redos-tpl',
        name: 'Evil Regex',
        framework: 'custom',
        installScript: 'echo ok',
        launchCommand: 'echo ok',
        stepRegex: '(a+)+$',
      }),
    ).toThrowError(TemplateStoreError);

    expect(store.remove('my-simpletuner')).toBe(true);
    expect(store.remove('my-simpletuner')).toBe(false);

    const h = createHarness(dataDir);
    const listRes = await h.callRoute('GET', '/templates');
    expect(listRes.status).toBe(200);
    expect((listRes.body as { ok: boolean; templates: unknown[] }).templates).toHaveLength(3);

    const conflictRes = await h.callRoute('POST', '/templates', {
      body: {
        id: 'python-debug-benchmark',
        name: 'Hijack',
        framework: 'python',
        installScript: 'echo x',
        launchCommand: 'echo x',
      },
    });
    expect(conflictRes.status).toBe(409);

    const unsafeRes = await h.callRoute('POST', '/templates', {
      body: {
        id: 'unsafe-tpl',
        name: 'Bad',
        framework: 'python',
        installScript: 'echo x',
        launchCommand: 'echo x',
        lossRegex: '([a-zA-Z]+)*$',
      },
    });
    expect(unsafeRes.status).toBe(400);

    const badPayloadRes = await h.callRoute('POST', '/templates', { body: { id: 'INVALID!' } });
    expect(badPayloadRes.status).toBe(400);

    const createRes = await h.callRoute('POST', '/templates', {
      body: {
        id: 'route-tpl-01',
        name: 'Route Template',
        framework: 'pytorch',
        installScript: 'pip install torch',
        launchCommand: 'python3 train.py --out {{OUTPUT_DIR}}',
      },
    });
    expect(createRes.status).toBe(200);

    const forbidDelRes = await h.callRoute('DELETE', '/templates/:id', { params: { id: 'diffusers-lora-standard' } });
    expect(forbidDelRes.status).toBe(403);

    const missingDelRes = await h.callRoute('DELETE', '/templates/:id', { params: { id: 'nonexistent-id' } });
    expect(missingDelRes.status).toBe(404);

    const okDelRes = await h.callRoute('DELETE', '/templates/:id', { params: { id: 'route-tpl-01' } });
    expect(okDelRes.status).toBe(200);
    h.dispose();
  });
});

describe('P07 12 standard env vars, shQuote injection safety & v2 lifecycle scripts', () => {
  it('exports all 12 standard env vars safely quoted for all shell injection payloads', () => {
    expect(STANDARD_ENV_VAR_NAMES).toHaveLength(12);
    const h = createHarness(createTempDir('env-launch'), {
      launchTemplate: 'python3 train.py --data {{DATASET_DIR}} --out {{OUTPUT_DIR}} --trigger {{TRIGGER_WORD}}',
    });
    const engine = h.getEngine();

    for (const payload of SHELL_INJECTION_PAYLOADS) {
      const quoted = shQuote(payload);
      expect(quoted.startsWith("'")).toBe(true);
      expect(quoted.endsWith("'")).toBe(true);
      expect(quoted.slice(1, -1).replace(/'\\''/g, "'")).toBe(payload);

      const spec = makeSpec({
        runId: `run-${payload}`,
        jobName: `job-${payload}`,
        triggerWord: payload,
      });
      const runCtx = makeRunCtx({ remoteSecretsPath: "/content/runs/r1/.sec'ret.env" });
      const vars = buildStandardEnvVars(spec, runCtx, { hasStorageProvider: false });
      expect(vars.STELAXIS_MODELS_DIR).toBe('');
      expect(vars.STELAXIS_TRIGGER_WORD).toBe(payload);
      expect(vars.STELAXIS_TRIGGER).toBe(payload);
      expect(vars.STELAXIS_GRACEFUL_STOP_FILE).toBe(resolveGracefulStopFile(runCtx));

      const script = engine.buildLaunchScript(spec, runCtx);
      expect(script.startsWith('#!/usr/bin/env bash\nset -euo pipefail')).toBe(true);
      expect(script).toContain('trap cleanup EXIT');
      expect(script).toContain(`chmod 600 ${shQuote(runCtx.remoteSecretsPath)}`);
      expect(script).toContain(`source ${shQuote(runCtx.remoteSecretsPath)}`);
      expect(script).toContain(`rm -f ${shQuote(runCtx.remoteSecretsPath)}`);
      for (const name of STANDARD_ENV_VAR_NAMES) {
        const expectedVal = vars[name] ?? '';
        expect(script).toContain(`export ${name}=${shQuote(expectedVal)}`);
      }
      expect(script).toContain(`export STELAXIS_TRIGGER=${quoted}`);
      expect(script).toContain(`--trigger ${quoted}`);
    }

    h.setStorageProviders([makeFakeStorageProvider()]);
    expect(resolveModelsDir(makeSpec({ extraConfig: {} }), true)).toBe('/content/models');
    expect(resolveModelsDir(makeSpec({ extraConfig: { modelsDir: '/content/models/custom' } }), false)).toBe('/content/models/custom');
    expect(resolveModelsDir(makeSpec({ extraConfig: { modelsDir: '../../etc' } }), false)).toBe('');
    const withStorageScript = engine.buildLaunchScript(makeSpec(), makeRunCtx());
    expect(withStorageScript).toContain(`export STELAXIS_MODELS_DIR=${shQuote('/content/models')}`);
    h.dispose();
  });

  it('builds safe buildSmokeTestScript and buildGracefulStopScript with quoted paths', async () => {
    const h = createHarness(createTempDir('v2-scripts'));
    const engine = h.getEngine();
    const spec = makeSpec({ jobName: "smoke'$(id)" });
    const runCtx = makeRunCtx({ remoteRunDir: "/content/runs/r '1" });

    // Default / undeclared custom script emits structured unsupported protocol with safe shell quoting
    const smoke = engine.buildSmokeTestScript?.(spec, runCtx) ?? '';
    expect(smoke).toBe(buildCustomSmokeTestScript(spec, runCtx, { hasStorageProvider: false }));
    expect(smoke).toContain('set -euo pipefail');
    expect(smoke).toContain(`export STELAXIS_JOB_NAME=${shQuote(spec.jobName)}`);
    expect(smoke).toContain(`export STELAXIS_RUN_DIR=${shQuote(runCtx.remoteRunDir)}`);
    expect(smoke).toContain(CUSTOM_SMOKE_RESULT_PREFIX);
    expect(smoke).toContain('"kind": "unsupported"');
    expect(smoke).toContain('sys.exit(3)');
    expect(smoke).not.toMatch(/except[\s\S]*?:\s*pass/);
    expect(smoke).not.toContain('"step": 0');

    // Controlled 1-step template also safely quotes adversarial paths and isolates smoke output
    const createRes = await h.callRoute('POST', '/templates', {
      body: {
        id: 'quoted-controlled-smoke',
        name: 'Quoted Controlled Smoke',
        framework: 'pytorch',
        installScript: 'echo ready',
        launchCommand: 'python3 train.py --out {{OUTPUT_DIR}}',
        supportsOneStepSmoke: true,
        smokeCommand: 'python3 smoke.py --job {{JOB_NAME}} --out {{OUTPUT_DIR}}',
      },
    });
    expect(createRes.status).toBe(200);
    const controlledSpec = makeSpec({
      jobName: "smoke'$(id)",
      extraConfig: { templateId: 'quoted-controlled-smoke', [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-quote-01' },
    });
    const controlledSmoke = engine.buildSmokeTestScript?.(controlledSpec, runCtx) ?? '';
    expect(controlledSmoke).toContain('set -euo pipefail');
    expect(controlledSmoke).toContain('trap cleanup EXIT INT TERM');
    expect(controlledSmoke).toContain(`export STELAXIS_JOB_NAME=${shQuote(spec.jobName)}`);
    expect(controlledSmoke).toContain(`export STELAXIS_RUN_DIR=${shQuote(runCtx.remoteRunDir)}`);
    expect(controlledSmoke).toContain(`export STELAXIS_SMOKE_MODE='1'`);
    expect(controlledSmoke).toContain(`export STELAXIS_DISABLE_SAMPLING='1'`);
    expect(controlledSmoke).toContain(`export STELAXIS_SAVE_EVERY='999999'`);
    expect(controlledSmoke).toContain('.stelaxis_smoke_smoke-quote-01');
    expect(controlledSmoke).not.toContain('export STELAXIS_GRACEFUL_STOP_FILE=');
    expect(controlledSmoke).toContain('unset STELAXIS_GRACEFUL_STOP_FILE');
    expect(controlledSmoke).toContain('torch.cuda.is_available()');
    expect(controlledSmoke).toContain(CUSTOM_SMOKE_RESULT_PREFIX);
    expect(controlledSmoke).toContain(`--job ${shQuote(spec.jobName)}`);
    expect(controlledSmoke).not.toMatch(/except[\s\S]*?:\s*pass/);

    const stop = engine.buildGracefulStopScript?.(runCtx) ?? '';
    expect(stop).toBe(buildCustomGracefulStopScript(runCtx));
    const expectedStopFile = resolveGracefulStopFile(runCtx);
    expect(stop).toContain(`export STELAXIS_GRACEFUL_STOP_FILE=${shQuote(expectedStopFile)}`);
    expect(stop).toContain(`printf 'stop\\n' > ${shQuote(expectedStopFile)}`);
    expect(stop).toContain('kill -TERM');
    expect(stop).toContain('kill -KILL');
    h.dispose();
  });
});

describe('P07 secret redaction (job_spec.json & /env-preview)', () => {
  it('redacts all secret keys and embedded token patterns in job_spec.json with zero plaintext', () => {
    const h = createHarness(createTempDir('job-spec-secret'));
    const engine = h.getEngine();
    const secrets = SECRET_REDACTION_SAMPLES.map((s) => s.secret);
    const extraSecrets = ['hf_FAKE_TOP_LEVEL_TOKEN_99', 'FAKE_URL_PASSWORD_88', 'FAKE_NESTED_API_KEY_77'];

    const files = engine.buildJobFiles(
      makeSpec({
        extraConfig: {
          hfToken: 'hf_FAKE_TOP_LEVEL_TOKEN_99',
          apiKey: 'FAKE_API_KEY_ABC',
          token: 'FAKE_QTOK_999',
          secret: 'FAKE_PASS_SECRET_001',
          password: 'FAKE_PASS_SECRET_001',
          authorization: 'Bearer FAKE_BEARER_TOKEN_XYZ',
          nested: {
            note: 'https://user:FAKE_URL_PASSWORD_88@example.invalid/m?token=FAKE_QTOK_999',
            apiKey: 'FAKE_NESTED_API_KEY_77',
            headers: SECRET_REDACTION_SAMPLES.map((s) => s.text),
          },
          benignNote: 'keep-me-visible',
        },
      }),
      makeRunCtx(),
    );

    expect(files).toHaveLength(1);
    const jobSpecFile = files[0];
    expect(jobSpecFile).toBeDefined();
    if (!jobSpecFile) return;
    expect(jobSpecFile.mode).toBe('0644');
    for (const s of [...secrets, ...extraSecrets]) {
      expect(jobSpecFile.content).not.toContain(s);
    }
    const parsed = JSON.parse(jobSpecFile.content) as Record<string, unknown>;
    expect('datasetLocalPath' in parsed).toBe(false);
    expect('resumeCheckpointPath' in parsed).toBe(false);
    const extra = parsed.extraConfig as Record<string, unknown>;
    expect(extra.hfToken).toBe(REDACTED_PLACEHOLDER);
    expect(extra.apiKey).toBe(REDACTED_PLACEHOLDER);
    expect(extra.authorization).toBe(REDACTED_PLACEHOLDER);
    expect(extra.benignNote).toBe('keep-me-visible');

    for (const sample of SECRET_REDACTION_SAMPLES) {
      const once = redactSecretString(sample.text);
      expect(once).not.toContain(sample.secret);
      expect(redactSecretString(once)).toBe(once);
    }
    expect(sanitizeForRemoteSpec(JSON.parse('{"__proto__":{"bad":1},"ok":true}') as Record<string, unknown>)).toEqual({
      ok: true,
    });
    expect((Object.prototype as Record<string, unknown>).bad).toBeUndefined();
    h.dispose();
  });

  it('redacts all sensitive keys and embedded secrets in POST /env-preview', async () => {
    const h = createHarness(createTempDir('env-preview'), {}, { hfToken: 'hf_FAKE_CORE_TOKEN_01' });
    const purePreview = buildRedactedEnvPreview(
      {
        jobName: 'preview-job',
        hfToken: 'hf_FAKE_DIRECT_TOKEN_02',
        extraConfig: { apiKey: 'FAKE_EXTRA_API_KEY_03' },
        extraEnv: {
          MY_SECRET_TOKEN: 'FAKE_CUSTOM_TOKEN_04',
          SAFE_FLAG: '1',
          DEBUG_URL: 'https://u:FAKE_EMBED_PW_05@example.invalid/a?token=FAKE_EMBED_QT_06',
        },
      },
      { hasStorageProvider: false, hasCoreHfToken: true },
    );
    const pureJson = JSON.stringify(purePreview);
    for (const s of [
      'hf_FAKE_DIRECT_TOKEN_02',
      'FAKE_EXTRA_API_KEY_03',
      'FAKE_CUSTOM_TOKEN_04',
      'FAKE_EMBED_PW_05',
      'FAKE_EMBED_QT_06',
    ]) {
      expect(pureJson).not.toContain(s);
    }
    expect(purePreview.env.HF_TOKEN).toBe(REDACTED_PLACEHOLDER);
    expect(purePreview.env.MY_SECRET_TOKEN).toBe(REDACTED_PLACEHOLDER);
    expect(purePreview.env.SAFE_FLAG).toBe('1');
    expect(purePreview.maskedKeys).toEqual(expect.arrayContaining(['HF_TOKEN', 'MY_SECRET_TOKEN', 'DEBUG_URL']));
    expect(purePreview.storageAvailable).toBe(false);

    h.setStorageProviders([makeFakeStorageProvider()]);
    const res = await h.callRoute('POST', '/env-preview', {
      body: {
        jobName: 'route-preview',
        extraEnv: { PASSWORD: 'FAKE_ROUTE_PASSWORD_07' },
        extraConfig: { hfToken: 'hf_FAKE_ROUTE_HF_08' },
      },
    });
    expect(res.status).toBe(200);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('FAKE_ROUTE_PASSWORD_07');
    expect(serialized).not.toContain('hf_FAKE_ROUTE_HF_08');
    expect(serialized).not.toContain('hf_FAKE_CORE_TOKEN_01');
    const body = res.body as { ok: boolean; storageAvailable: boolean; maskedKeys: string[] };
    expect(body.ok).toBe(true);
    expect(body.storageAvailable).toBe(true);
    expect(body.maskedKeys).toEqual(expect.arrayContaining(['HF_TOKEN', 'PASSWORD']));
    h.dispose();
  });
});

describe('P07 ReDoS protection & zero local execution guarantee', () => {
  it('blocks ReDoS nested quantifier probes and completes 512-char adversarial inputs in < 50ms', () => {
    const adversarialInput = `${'a'.repeat(512)}!`;
    const extraUnsafe = ['((a+))+', '(a|aa)+$', '(?<=a)b', '(a)\\1', 'a{1,1000}', '(\\d+)'.repeat(60)];
    for (const pat of [...REDOS_REGEX_SAMPLES, ...extraUnsafe]) {
      expect(isSafeCustomRegexPattern(pat), pat).toBe(false);
      expect(compileSafeRegex(pat), pat).toBeNull();
      const start = performance.now();
      const result = parseWithCustomRegex(adversarialInput, pat, pat);
      const elapsedMs = performance.now() - start;
      expect(result, pat).toBeNull();
      expect(elapsedMs, `${pat} took ${elapsedMs}ms`).toBeLessThan(50);
    }

    expect(isSafeCustomRegexPattern('(\\d+)\\s*/\\s*(\\d+)')).toBe(true);
    expect(isSafeCustomRegexPattern('loss[:=]\\s*([0-9]+(?:\\.[0-9]+)?)')).toBe(true);
  });

  it('never imports child_process and never executes untrusted user script payloads', async () => {
    const srcFiles = fs.readdirSync(PLUGIN_SRC_DIR).filter((f) => /\.(ts|tsx|js|mjs|cjs)$/.test(f));
    expect(srcFiles.length).toBeGreaterThan(0);
    const childProcImportRe =
      /(?:from\s+['"](?:node:)?child_process['"]|import\s*\(\s*['"](?:node:)?child_process['"]\)|require\s*\(\s*['"](?:node:)?child_process['"]\))/;
    for (const file of srcFiles) {
      const code = fs.readFileSync(path.join(PLUGIN_SRC_DIR, file), 'utf8');
      expect(childProcImportRe.test(code), `child_process import found in ${file}`).toBe(false);
    }

    const dir = createTempDir('no-exec');
    const markerFile = path.join(dir, 'MUST_NOT_EXIST.txt');
    const malicious = `echo pwned > ${shQuote(markerFile)}`;
    const h = createHarness(dir, { installScript: malicious, launchTemplate: malicious });
    const engine = h.getEngine();
    const spec = makeSpec({ extraConfig: { customInstallScript: malicious, customLaunchTemplate: malicious } });
    const runCtx = makeRunCtx();
    engine.buildInstallScript(runCtx, spec);
    engine.buildLaunchScript(spec, runCtx);
    engine.buildSmokeTestScript?.(spec, runCtx);
    engine.buildGracefulStopScript?.(runCtx);
    engine.buildJobFiles(spec, runCtx);
    await h.callRoute('POST', '/templates', {
      body: {
        id: 'malicious-check-tpl',
        name: 'No Exec',
        framework: 'bash',
        installScript: malicious,
        launchCommand: malicious,
      },
    });
    await h.callRoute('POST', '/env-preview', { body: { jobName: malicious } });
    expect(fs.existsSync(markerFile)).toBe(false);
    h.dispose();
  });
});

const toSlashPath = (p: string): string => p.replace(/\\/g, '/');

function resolveBashExecutable(): string {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return 'bash';
}

function resolveRealPythonExecutable(): string {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim().split(/\r?\n/)[0]!;
    }
  }
  throw new Error('No working Python interpreter found for offline P07 stub tests');
}

const BASH_EXE = resolveBashExecutable();
const REAL_PYTHON = resolveRealPythonExecutable();

function spawnAsync(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = options.timeout
      ? setTimeout(() => {
          if (settled) return;
          if (process.platform === 'win32' && child.pid) {
            const killer = spawn(
              path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'taskkill.exe'),
              ['/PID', String(child.pid), '/T', '/F'],
              { stdio: 'ignore', windowsHide: true },
            );
            killer.once('error', () => child.kill());
          } else {
            child.kill('SIGKILL');
          }
        }, options.timeout)
      : undefined;
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        status: code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

function createOfflineRuntime(label: string) {
  const root = createTempDir(label);
  const binDir = path.join(root, 'bin');
  const runDir = path.join(root, 'run');
  const datasetDir = path.join(root, 'dataset');
  const outputDir = path.join(root, 'output');
  const stubDir = path.join(root, 'stubs');
  const pyPathDir = path.join(root, 'pylib');
  for (const d of [binDir, runDir, datasetDir, outputDir, stubDir, pyPathDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const pyShimPath = path.join(binDir, 'python3');
  fs.writeFileSync(
    pyShimPath,
    `#!/usr/bin/env bash\nexec ${shQuote(toSlashPath(REAL_PYTHON))} "$@"\n`,
    { encoding: 'utf8', mode: 0o755 },
  );
  const runCtx = makeRunCtx({
    runId: `run-${label}`,
    remoteRunDir: toSlashPath(runDir),
    remoteDatasetDir: toSlashPath(datasetDir),
    remoteOutputDir: toSlashPath(outputDir),
    remoteSecretsPath: toSlashPath(path.join(runDir, '.secrets.env')),
  });
  const baseEnv = (): NodeJS.ProcessEnv => {
    const mergedPath = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`;
    return {
      ...process.env,
      PATH: mergedPath,
      PYTHONPATH: toSlashPath(pyPathDir),
      STELAXIS_PYTHON_BIN: toSlashPath(REAL_PYTHON),
    };
  };
  const writeFakeDiffusers = (mode: 'ok' | 'missing') => {
    const target = path.join(pyPathDir, 'diffusers.py');
    fs.writeFileSync(
      target,
      mode === 'ok'
        ? '# offline stub diffusers module\n__version__ = "0.0.0-offline-stub"\n'
        : 'raise ImportError("offline test: diffusers not installed")\n',
      'utf8',
    );
  };
  const writeFakeAccelerateLauncher = () => {
    const launcher = path.join(stubDir, 'fake_accelerate.py');
    fs.writeFileSync(
      launcher,
      [
        'import os, subprocess, sys',
        'args = sys.argv[1:]',
        'if not args or args[0] != "launch":',
        '    sys.stderr.write(f"expected launch subcommand, got {args!r}\\n")',
        '    sys.exit(90)',
        'idx = 1',
        'while idx < len(args) and args[idx].startswith("--"):',
        '    idx += 1',
        'if idx >= len(args):',
        '    sys.stderr.write("missing target script\\n")',
        '    sys.exit(91)',
        'script = args[idx]',
        'rest = args[idx + 1:]',
        'proc = subprocess.run([sys.executable, script, *rest])',
        'sys.exit(proc.returncode)',
        '',
      ].join('\n'),
      'utf8',
    );
    return toSlashPath(launcher);
  };
  const writeTrainStub = (name: string) => {
    const stub = path.join(stubDir, name);
    fs.writeFileSync(
      stub,
      [
        'import json, os, pathlib, signal, sys, time',
        'record_path = os.environ.get("STUB_RECORD_PATH", "")',
        'mode = os.environ.get("STUB_MODE", "success")',
        'payload = {',
        '    "argv": sys.argv[1:],',
        '    "mode": mode,',
        '    "env": {k: v for k, v in os.environ.items() if k.startswith("STELAXIS_")},',
        '}',
        'if record_path:',
        '    pathlib.Path(record_path).write_text(json.dumps(payload, indent=2), encoding="utf-8")',
        'def handle_sig(signum, _frame):',
        '    marker = os.environ.get("STUB_SIGNAL_PATH", "")',
        '    if marker:',
        '        pathlib.Path(marker).write_text(json.dumps({"signal": signum}), encoding="utf-8")',
        '    if os.environ.get("STUB_WRITE_ON_STOP") == "1":',
        '        out = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"]) / f"{os.environ[\'STELAXIS_JOB_NAME\']}_stopped.safetensors"',
        '        out.write_bytes(b"REAL_STOP_CKPT_BYTES")',
        '    sys.exit(0)',
        'signal.signal(signal.SIGTERM, handle_sig)',
        'if mode == "fail":',
        '    sys.stderr.write("offline stub deliberate failure\\n")',
        '    sys.exit(int(os.environ.get("STUB_EXIT_CODE", "42")))',
        'if mode == "wait":',
        '    ready = os.environ.get("STUB_READY_PATH", "")',
        '    if ready:',
        '        pathlib.Path(ready).write_text("ready", encoding="utf-8")',
        '    stop_file = os.environ.get("STELAXIS_GRACEFUL_STOP_FILE", "")',
        '    heartbeat = os.environ.get("STUB_HEARTBEAT_PATH", "")',
        '    tick = 0',
        '    for _ in range(200):',
        '        tick += 1',
        '        if heartbeat:',
        '            pathlib.Path(heartbeat).write_text(str(tick), encoding="utf-8")',
        '        if stop_file and os.path.exists(stop_file):',
        '            marker = os.environ.get("STUB_SIGNAL_PATH", "")',
        '            if marker:',
        '                pathlib.Path(marker).write_text(json.dumps({"stopFile": True}), encoding="utf-8")',
        '            out = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"]) / f"{os.environ[\'STELAXIS_JOB_NAME\']}_graceful.safetensors"',
        '            out.write_bytes(b"REAL_GRACEFUL_CKPT_BYTES")',
        '            sys.exit(0)',
        '        time.sleep(0.05)',
        '    sys.exit(124)',
        'if mode == "write_zero":',
        '    out = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"]) / f"{os.environ[\'STELAXIS_JOB_NAME\']}.safetensors"',
        '    out.write_bytes(b"")',
        '    sys.exit(0)',
        'if mode == "no_artifact":',
        '    sys.exit(0)',
        'out = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"]) / f"{os.environ[\'STELAXIS_JOB_NAME\']}.safetensors"',
        'out.write_bytes(b"REAL_OFFLINE_STUB_WEIGHTS_2026")',
        'sys.exit(0)',
        '',
      ].join('\n'),
      'utf8',
    );
    return toSlashPath(stub);
  };
  const runLaunchScript = async (scriptContent: string, extraEnv: Record<string, string> = {}) => {
    const scriptPath = path.join(runDir, `launch-${Date.now()}-${Math.random().toString(16).slice(2)}.sh`);
    fs.writeFileSync(scriptPath, scriptContent, 'utf8');
    const res = await spawnAsync(BASH_EXE, [toSlashPath(scriptPath)], {
      env: { ...baseEnv(), ...extraEnv },
      timeout: 15_000,
    });
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      exitFile: fs.existsSync(path.join(runDir, 'train.exit'))
        ? fs.readFileSync(path.join(runDir, 'train.exit'), 'utf8').trim()
        : null,
    };
  };
  const parseTelemetryEvents = (stdout: string): TrainTelemetryEvent[] =>
    stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith(TELEMETRY_PREFIX))
      .map((line) => parseTelemetryLine(line))
      .filter((ev): ev is TrainTelemetryEvent => ev !== null);

  return {
    root,
    runDir,
    datasetDir,
    outputDir,
    stubDir,
    runCtx,
    baseEnv,
    writeFakeDiffusers,
    writeFakeAccelerateLauncher,
    writeTrainStub,
    runLaunchScript,
    parseTelemetryEvents,
  };
}

describe('P07 0022 regression: real entrypoint templates, offline stubs & simulation isolation', () => {
  it('removes hardcoded 0.042, write_bytes fakes, and print-only command stubs from training templates', () => {
    const byId = new Map(BUILTIN_SCRIPT_TEMPLATES.map((t) => [t.id, t]));
    const diffusers = byId.get('diffusers-lora-standard');
    const kohya = byId.get('kohya-sd-scripts-lora');
    const debugTpl = byId.get('python-debug-benchmark');
    expect(diffusers).toBeDefined();
    expect(kohya).toBeDefined();
    expect(debugTpl).toBeDefined();

    for (const tpl of [diffusers!, kohya!]) {
      expect(tpl.launchCommand, tpl.id).not.toContain('0.042');
      expect(tpl.launchCommand, tpl.id).not.toContain('write_bytes');
      expect(tpl.launchCommand, tpl.id).not.toContain('STELAXIS_DIFFUSERS_CKPT');
      expect(tpl.launchCommand, tpl.id).not.toContain('STELAXIS_KOHYA_CKPT');
      expect(tpl.launchCommand, tpl.id).not.toContain('join(cmd)');
      expect(tpl.launchCommand, tpl.id).not.toMatch(/loss\s*=\s*max\(/);
      expect(tpl.launchCommand, tpl.id).toMatch(/subprocess\.(?:Popen|run)/);
      expect((tpl as { isSimulation?: boolean }).isSimulation).not.toBe(true);
    }

    expect((debugTpl as { isSimulation?: boolean }).isSimulation).toBe(true);
    expect(debugTpl!.launchCommand).not.toContain('write_bytes');
    expect(debugTpl!.launchCommand).not.toContain('STELAXIS_DEBUG_CKPT');
    expect(debugTpl!.launchCommand).not.toContain('PNG_PLACEHOLDER');
    expect(debugTpl!.launchCommand).not.toContain('.safetensors');
    expect(`${debugTpl!.name} ${debugTpl!.description} ${debugTpl!.launchCommand}`).toMatch(/模拟|simulation/i);
  });

  it('blocks Kohya and Diffusers templates with non-zero exit when entrypoint or dependency is missing', async () => {
    const rt = createOfflineRuntime('missing-deps');
    const h = createHarness(rt.root);
    const engine = h.getEngine();

    // Unconfigured entrypoints
    for (const templateId of ['diffusers-lora-standard', 'kohya-sd-scripts-lora'] as const) {
      const script = engine.buildLaunchScript(makeSpec({ extraConfig: { templateId } }), rt.runCtx);
      const res = await rt.runLaunchScript(script);
      expect(res.status, `${templateId} unconfigured`).not.toBe(0);
      expect(fs.readdirSync(rt.outputDir), `${templateId} output empty`).toEqual([]);
      expect(rt.parseTelemetryEvents(res.stdout).some((e) => e.checkpointPath)).toBe(false);
    }

    // Missing script file
    const missingDiffusersScript = engine.buildLaunchScript(
      makeSpec({ extraConfig: { templateId: 'diffusers-lora-standard', diffusersScript: toSlashPath(path.join(rt.stubDir, 'nope.py')) } }),
      rt.runCtx,
    );
    const mdRes = await rt.runLaunchScript(missingDiffusersScript);
    expect(mdRes.status).not.toBe(0);
    expect(rt.parseTelemetryEvents(mdRes.stdout).some((e) => e.checkpointPath)).toBe(false);

    // Missing diffusers dependency (ImportError)
    const dStub = rt.writeTrainStub('diffusers_stub.py');
    const dRecord = path.join(rt.root, 'diffusers_should_not_run.json');
    rt.writeFakeDiffusers('missing');
    const depMissScript = engine.buildLaunchScript(
      makeSpec({ extraConfig: { templateId: 'diffusers-lora-standard', diffusersScript: dStub } }),
      rt.runCtx,
    );
    const depRes = await rt.runLaunchScript(depMissScript, { STUB_RECORD_PATH: dRecord });
    expect(depRes.status).not.toBe(0);
    expect(fs.existsSync(dRecord)).toBe(false);
    expect(rt.parseTelemetryEvents(depRes.stdout).some((e) => e.checkpointPath)).toBe(false);

    // Missing Kohya launcher binary
    const kStub = rt.writeTrainStub('kohya_stub.py');
    const kRecord = path.join(rt.root, 'kohya_should_not_run.json');
    const missingLauncherScript = engine.buildLaunchScript(
      makeSpec({
        extraConfig: {
          templateId: 'kohya-sd-scripts-lora',
          kohyaScript: kStub,
          launcherBin: toSlashPath(path.join(rt.stubDir, 'missing_accelerate')),
        },
      }),
      rt.runCtx,
    );
    const mlRes = await rt.runLaunchScript(missingLauncherScript, { STUB_RECORD_PATH: kRecord });
    expect(mlRes.status).not.toBe(0);
    expect(fs.existsSync(kRecord)).toBe(false);
    expect(fs.readdirSync(rt.outputDir)).toEqual([]);
    expect(rt.parseTelemetryEvents(mlRes.stdout).some((e) => e.checkpointPath)).toBe(false);
    h.dispose();
  }, 20_000);

  it('forwards real args, propagates stub failures, verifies written artifacts & omits phantom paths', async () => {
    const rt = createOfflineRuntime('stub-exec');
    const h = createHarness(rt.root);
    const engine = h.getEngine();
    rt.writeFakeDiffusers('ok');
    const launcherBin = rt.writeFakeAccelerateLauncher();
    const dStub = rt.writeTrainStub('diffusers_train.py');
    const kStub = rt.writeTrainStub('kohya_train.py');

    // Diffusers: real args + verified real artifact
    const dRecord = path.join(rt.root, 'd_record.json');
    const dSpec = makeSpec({
      jobName: 'diffusers-real-job',
      steps: 12,
      learningRate: 0.0002,
      loraRank: 8,
      resolution: 768,
      triggerWord: 'my_trigger',
      extraConfig: {
        templateId: 'diffusers-lora-standard',
        diffusersScript: dStub,
        baseModel: 'local/offline-base',
      },
    });
    const dOk = await rt.runLaunchScript(engine.buildLaunchScript(dSpec, rt.runCtx), {
      STUB_RECORD_PATH: dRecord,
      STUB_MODE: 'success',
    });
    expect(dOk.status, dOk.stderr).toBe(0);
    expect(dOk.exitFile).toBe('0');
    const dCaptured = JSON.parse(fs.readFileSync(dRecord, 'utf8')) as { argv: string[] };
    expect(dCaptured.argv).toEqual(
      expect.arrayContaining(['--max_train_steps', '12', '--learning_rate', '0.0002', '--rank', '8', '--resolution', '768', '--instance_prompt', 'my_trigger', '--pretrained_model_name_or_path', 'local/offline-base']),
    );
    const dCkpts = rt.parseTelemetryEvents(dOk.stdout).map((e) => e.checkpointPath).filter((p): p is string => Boolean(p));
    expect(dCkpts.length).toBeGreaterThan(0);
    expect(fs.existsSync(dCkpts[0]!)).toBe(true);
    expect(fs.readFileSync(dCkpts[0]!, 'utf8')).toBe('REAL_OFFLINE_STUB_WEIGHTS_2026');

    // Kohya: real args + verified real artifact
    const kRecord = path.join(rt.root, 'k_record.json');
    const kSpec = makeSpec({
      jobName: 'kohya-real-job',
      steps: 15,
      learningRate: 0.0003,
      loraRank: 32,
      resolution: 1024,
      extraConfig: {
        templateId: 'kohya-sd-scripts-lora',
        kohyaScript: kStub,
        launcherBin,
        baseModel: 'local/sdxl-offline',
      },
    });
    const kOk = await rt.runLaunchScript(engine.buildLaunchScript(kSpec, rt.runCtx), {
      STUB_RECORD_PATH: kRecord,
      STUB_MODE: 'success',
    });
    expect(kOk.status, kOk.stderr).toBe(0);
    const kCaptured = JSON.parse(fs.readFileSync(kRecord, 'utf8')) as { argv: string[] };
    expect(kCaptured.argv).toEqual(
      expect.arrayContaining(['--max_train_steps', '15', '--learning_rate', '0.0003', '--network_dim', '32', '--resolution', '1024,1024', '--output_name', 'kohya-real-job', '--pretrained_model_name_or_path', 'local/sdxl-offline']),
    );
    const kCkpts = rt.parseTelemetryEvents(kOk.stdout).map((e) => e.checkpointPath).filter((p): p is string => Boolean(p));
    expect(kCkpts.length).toBeGreaterThan(0);
    expect(fs.existsSync(kCkpts[0]!)).toBe(true);
    expect(fs.readFileSync(kCkpts[0]!, 'utf8')).toBe('REAL_OFFLINE_STUB_WEIGHTS_2026');

    // Stub non-zero exit propagation (42) without fake checkpoint telemetry
    const kFail = await rt.runLaunchScript(engine.buildLaunchScript(makeSpec({ jobName: 'kohya-fail-job', extraConfig: { templateId: 'kohya-sd-scripts-lora', kohyaScript: kStub, launcherBin } }), rt.runCtx), {
      STUB_MODE: 'fail',
      STUB_EXIT_CODE: '42',
    });
    expect(kFail.status).toBe(42);
    expect(kFail.exitFile).toBe('42');
    expect(rt.parseTelemetryEvents(kFail.stdout).some((e) => e.checkpointPath)).toBe(false);

    // No artifact & zero-byte artifact: never report phantom checkpointPath
    for (const mode of ['no_artifact', 'write_zero'] as const) {
      const noArtSpec = makeSpec({
        jobName: `kohya-${mode}`,
        extraConfig: { templateId: 'kohya-sd-scripts-lora', kohyaScript: kStub, launcherBin },
      });
      const res = await rt.runLaunchScript(engine.buildLaunchScript(noArtSpec, rt.runCtx), { STUB_MODE: mode });
      expect(res.status, mode).toBe(0);
      expect(rt.parseTelemetryEvents(res.stdout).some((e) => e.checkpointPath), mode).toBe(false);
    }
    h.dispose();
  }, 20_000);

  it('forwards graceful stop signals to real stub child process and writes train.pid', async () => {
    const rt = createOfflineRuntime('stop-fwd');
    const h = createHarness(rt.root);
    const engine = h.getEngine();
    rt.writeFakeDiffusers('ok');
    const dStub = rt.writeTrainStub('diffusers_wait.py');
    const readyPath = path.join(rt.root, 'stub.ready');
    const signalPath = path.join(rt.root, 'stub.signal.json');
    const stopFile = resolveGracefulStopFile(rt.runCtx);

    const scriptPath = path.join(rt.runDir, 'wait-launch.sh');
    fs.writeFileSync(
      scriptPath,
      engine.buildLaunchScript(
        makeSpec({
          jobName: 'stop-job',
          extraConfig: { templateId: 'diffusers-lora-standard', diffusersScript: dStub, stopGraceSec: 5 },
        }),
        rt.runCtx,
      ),
      'utf8',
    );

    const child = spawn(BASH_EXE, [toSlashPath(scriptPath)], {
      env: {
        ...rt.baseEnv(),
        STUB_MODE: 'wait',
        STUB_READY_PATH: toSlashPath(readyPath),
        STUB_SIGNAL_PATH: toSlashPath(signalPath),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    const exitPromise = new Promise<number | null>((resolve) => {
      child.once('close', (code) => resolve(code));
    });

    const deadline = Date.now() + 8_000;
    while (!fs.existsSync(readyPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fs.existsSync(readyPath)).toBe(true);
    const pidFile = path.join(rt.runDir, 'train.pid');
    expect(fs.existsSync(pidFile)).toBe(true);
    expect(fs.readFileSync(pidFile, 'utf8').trim()).toMatch(/^\d+$/);

    fs.writeFileSync(stopFile, 'stop\n', 'utf8');
    const code = await exitPromise;
    expect(code).toBe(0);
    expect(fs.existsSync(signalPath)).toBe(true);
    const ckpts = rt.parseTelemetryEvents(stdout).map((e) => e.checkpointPath).filter((p): p is string => Boolean(p));
    expect(ckpts.length).toBeGreaterThan(0);
    expect(fs.existsSync(ckpts[0]!)).toBe(true);
    expect(fs.readFileSync(ckpts[0]!, 'utf8')).toBe('REAL_GRACEFUL_CKPT_BYTES');

    // Verify SIGTERM forwarding terminates the live child promptly without fake weights
    const termReady = path.join(rt.root, 'term.ready');
    const termSignal = path.join(rt.root, 'term.signal.json');
    const termHeartbeat = path.join(rt.root, 'term.hb');
    const termRunDir = path.join(rt.root, 'term-run');
    const termOutDir = path.join(rt.root, 'term-out');
    fs.mkdirSync(termRunDir, { recursive: true });
    fs.mkdirSync(termOutDir, { recursive: true });
    const termCtx = makeRunCtx({
      runId: 'run-term',
      remoteRunDir: toSlashPath(termRunDir),
      remoteDatasetDir: toSlashPath(rt.datasetDir),
      remoteOutputDir: toSlashPath(termOutDir),
      remoteSecretsPath: toSlashPath(path.join(termRunDir, '.secrets.env')),
    });
    const termScript = path.join(termRunDir, 'term-launch.sh');
    fs.writeFileSync(
      termScript,
      engine.buildLaunchScript(
        makeSpec({ jobName: 'term-job', extraConfig: { templateId: 'diffusers-lora-standard', diffusersScript: dStub, stopGraceSec: 5 } }),
        termCtx,
      ),
      'utf8',
    );
    const driver = `bash ${shQuote(toSlashPath(termScript))} &\nBPID=$!\nfor _ in $(seq 1 160); do [ -f ${shQuote(toSlashPath(termReady))} ] && break; sleep 0.05; done\n[ -f ${shQuote(toSlashPath(path.join(termRunDir, 'train.pid')))} ]\nkill -TERM "$(cat ${shQuote(toSlashPath(path.join(termRunDir, 'train.pid')))})"\nwait "$BPID"\n`;
    const termRes = await spawnAsync(BASH_EXE, ['-c', driver], {
      env: {
        ...rt.baseEnv(),
        STUB_MODE: 'wait',
        STUB_READY_PATH: toSlashPath(termReady),
        STUB_SIGNAL_PATH: toSlashPath(termSignal),
        STUB_HEARTBEAT_PATH: toSlashPath(termHeartbeat),
      },
      timeout: 10_000,
    });
    expect(fs.existsSync(path.join(termRunDir, 'train.exit'))).toBe(true);
    expect(fs.readdirSync(termOutDir)).toEqual([]);
    if (process.platform !== 'win32') {
      expect(fs.existsSync(termSignal)).toBe(true);
    } else {
      expect(termRes.status).not.toBeNull();
    }
    const hbAfter = fs.readFileSync(termHeartbeat, 'utf8');
    await new Promise((r) => setTimeout(r, 150));
    expect(fs.readFileSync(termHeartbeat, 'utf8')).toBe(hbAfter);
    h.dispose();
  }, 25_000);

  it('isolates python-debug-benchmark simulation output away from formal STELAXIS_OUTPUT_DIR', async () => {
    const rt = createOfflineRuntime('debug-sim');
    const h = createHarness(rt.root);
    const engine = h.getEngine();

    const script = engine.buildLaunchScript(
      makeSpec({ steps: 3, extraConfig: { templateId: 'python-debug-benchmark' } }),
      rt.runCtx,
    );
    const res = await rt.runLaunchScript(script);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/simulation|模拟/i);
    expect(fs.readdirSync(rt.outputDir)).toEqual([]);
    const events = rt.parseTelemetryEvents(res.stdout);
    expect(events.length).toBeGreaterThanOrEqual(3);
    for (const ev of events) {
      expect(ev.checkpointPath).toBeUndefined();
      expect(ev.samplePath).toBeUndefined();
    }
    const simDir = path.join(rt.runDir, '.stelaxis-debug-sim');
    expect(fs.existsSync(path.join(simDir, 'simulation_telemetry.jsonl'))).toBe(true);

    const badDebugScript = engine.buildLaunchScript(
      makeSpec({
        steps: 2,
        extraConfig: {
          templateId: 'python-debug-benchmark',
          debugDir: toSlashPath(path.join(rt.outputDir, 'nested-bad')),
        },
      }),
      rt.runCtx,
    );
    const badRes = await rt.runLaunchScript(badDebugScript);
    expect(badRes.status).not.toBe(0);
    expect(fs.readdirSync(rt.outputDir)).toEqual([]);
    h.dispose();
  }, 20_000);
});

describe('P07 0023 regression: template-aware weight detection & trainer state exclusion', () => {
  type TemplateKind = 'kohya-sd-scripts-lora' | 'diffusers-lora-standard';
  const REAL_TEMPLATES: readonly TemplateKind[] = ['kohya-sd-scripts-lora', 'diffusers-lora-standard'];

  function write0023Stub(stubDir: string): string {
    const stubPath = path.join(stubDir, 'p07_0023_stub.py');
    fs.writeFileSync(
      stubPath,
      [
        'import os, pathlib, sys, time',
        'out = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"])',
        'out.mkdir(parents=True, exist_ok=True)',
        'kind = os.environ.get("STUB_KIND", "")',
        'ran_marker = os.environ.get("STUB_RAN_MARKER", "")',
        'if ran_marker:',
        '    pathlib.Path(ran_marker).write_text("ran", encoding="utf-8")',
        'def touch_file(rel_path, content=b"stub-content", mtime_offset_ns=0):',
        '    p = out / rel_path',
        '    p.parent.mkdir(parents=True, exist_ok=True)',
        '    p.write_bytes(content)',
        '    if mtime_offset_ns:',
        '        ns = p.stat().st_mtime_ns + mtime_offset_ns',
        '        os.utime(p, ns=(ns, ns))',
        '    return p',
        'if kind == "failure":',
        '    sys.exit(42)',
        'if kind == "empty":',
        '    sys.exit(0)',
        'if kind == "prestop":',
        '    sys.exit(97)',
        'if kind == "stop":',
        '    pathlib.Path(os.environ["STELAXIS_GRACEFUL_STOP_FILE"]).touch()',
        '    time.sleep(0.2)',
        '    touch_file("saved_on_stop.safetensors", b"STOP_REAL_WEIGHTS")',
        '    sys.exit(0)',
        'if kind == "model.safetensors":',
        '    touch_file("model.safetensors", b"NORMAL_REAL_WEIGHTS")',
        '    sys.exit(0)',
        'if kind == "optimizer.bin":',
        '    touch_file("optimizer.bin", b"OPT_STATE_BYTES")',
        '    sys.exit(0)',
        'if kind == "random_states_0.pt":',
        '    touch_file("random_states_0.pt", b"RNG_STATE_BYTES")',
        '    sys.exit(0)',
        'if kind == "extra_states":',
        '    touch_file("scheduler.bin", b"SCHED_BYTES")',
        '    touch_file("scaler.pt", b"SCALER_BYTES")',
        '    touch_file("training_args.bin", b"ARGS_BYTES")',
        '    touch_file("rng_state_0.pth", b"RNG_PTH_BYTES")',
        '    sys.exit(0)',
        'if kind == "nested_states":',
        '    touch_file("checkpoint-100/optimizer.bin", b"NESTED_OPT")',
        '    touch_file("checkpoint-100/scheduler.bin", b"NESTED_SCHED")',
        '    touch_file("checkpoint-100/random_states_0.pt", b"NESTED_RNG")',
        '    touch_file("step-100-state/optimizer.bin", b"STATE_DIR_OPT")',
        '    touch_file("step-100-state/random_states_0.pt", b"STATE_DIR_RNG")',
        '    touch_file("step-100-state/scaler.pt", b"STATE_DIR_SCALER")',
        '    touch_file("optimizer_states/zero_pp_rank_0_mp_rank_00_optim_states.pt", b"DS_OPT_STATE")',
        '    sys.exit(0)',
        'if kind == "mix":',
        '    touch_file("model.safetensors", b"MIX_REAL_WEIGHTS")',
        '    time.sleep(0.06)',
        '    touch_file("optimizer.bin", b"MIX_OPT_NEWER", mtime_offset_ns=2_000_000_000)',
        '    touch_file("random_states_0.pt", b"MIX_RNG_NEWER", mtime_offset_ns=3_000_000_000)',
        '    touch_file("checkpoint-100/optimizer.bin", b"MIX_NESTED_OPT", mtime_offset_ns=4_000_000_000)',
        '    sys.exit(0)',
        'if kind == "diffusers_nested_mix":',
        '    touch_file("checkpoint-50/pytorch_lora_weights.safetensors", b"DIFFUSERS_LORA_WEIGHTS")',
        '    time.sleep(0.06)',
        '    touch_file("checkpoint-50/optimizer.bin", b"DIFFUSERS_OPT_NEWER", mtime_offset_ns=2_000_000_000)',
        '    touch_file("checkpoint-50/random_states_0.pt", b"DIFFUSERS_RNG_NEWER", mtime_offset_ns=3_000_000_000)',
        '    sys.exit(0)',
        'if kind == "fresh_model":',
        '    touch_file("fresh_model.safetensors", b"FRESH_REAL_WEIGHTS")',
        '    sys.exit(0)',
        'sys.exit(99)',
        '',
      ].join('\n'),
      'utf8',
    );
    return toSlashPath(stubPath);
  }

  async function runTemplateScenario(
    rt: ReturnType<typeof createOfflineRuntime>,
    engine: TrainingEngine,
    stubPath: string,
    templateId: TemplateKind,
    caseName: string,
    kind: string,
    opts: { prestop?: boolean; historicalModel?: string } = {},
  ) {
    const subRoot = path.join(rt.root, `${templateId}-${caseName}`);
    const subRunDir = path.join(subRoot, 'run');
    const subOutDir = path.join(subRoot, 'output');
    fs.mkdirSync(subRunDir, { recursive: true });
    fs.mkdirSync(subOutDir, { recursive: true });

    const subCtx = makeRunCtx({
      runId: `run-0023-${caseName}`,
      remoteRunDir: toSlashPath(subRunDir),
      remoteDatasetDir: toSlashPath(rt.datasetDir),
      remoteOutputDir: toSlashPath(subOutDir),
      remoteSecretsPath: toSlashPath(path.join(subRunDir, '.secrets.env')),
    });
    if (opts.prestop) {
      fs.writeFileSync(resolveGracefulStopFile(subCtx), 'stop\n', 'utf8');
    }
    if (opts.historicalModel) {
      const oldPath = path.join(subOutDir, opts.historicalModel);
      fs.writeFileSync(oldPath, 'OLD_HISTORICAL_WEIGHTS', 'utf8');
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(oldPath, past, past);
    }

    const extraConfig: Record<string, unknown> =
      templateId === 'kohya-sd-scripts-lora'
        ? { templateId, kohyaScript: stubPath, launcherBin: toSlashPath(REAL_PYTHON) }
        : { templateId, diffusersScript: stubPath };
    const script = engine.buildLaunchScript(
      makeSpec({ jobName: `job-${caseName}`, extraConfig }),
      subCtx,
    );
    const ranMarker = path.join(subRoot, 'stub.ran');
    const res = await rt.runLaunchScript(script, {
      STUB_KIND: kind,
      STUB_RAN_MARKER: toSlashPath(ranMarker),
    });
    const checkpoints = rt
      .parseTelemetryEvents(res.stdout)
      .map((ev) => ev.checkpointPath)
      .filter((p): p is string => Boolean(p));
    const exitFilePath = path.join(subRunDir, 'train.exit');
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      exitFile: fs.existsSync(exitFilePath) ? fs.readFileSync(exitFilePath, 'utf8').trim() : null,
      checkpoints,
      subOutDir,
      stubRan: fs.existsSync(ranMarker),
    };
  }

  it('never reports checkpointPath for optimizer, RNG, scheduler/scaler, or nested state-only outputs on both Kohya and Diffusers', async () => {
    const rt = createOfflineRuntime('0023-states');
    const h = createHarness(rt.root);
    const engine = h.getEngine();
    rt.writeFakeDiffusers('ok');
    const stubPath = write0023Stub(rt.stubDir);

    for (const templateId of REAL_TEMPLATES) {
      for (const kind of ['optimizer.bin', 'random_states_0.pt', 'extra_states', 'nested_states'] as const) {
        const res = await runTemplateScenario(rt, engine, stubPath, templateId, kind.replace(/\./g, '_'), kind);
        expect(res.status, `${templateId}/${kind} stderr=${res.stderr}`).toBe(0);
        expect(res.checkpoints, `${templateId}/${kind} must not report trainer state as checkpoint`).toEqual([]);
      }
    }
    h.dispose();
  }, 40_000);

  it('reports real weights in mixed state+weight runs, normal runs & Diffusers nested checkpoints while excluding historical models', async () => {
    const rt = createOfflineRuntime('0023-weights');
    const h = createHarness(rt.root);
    const engine = h.getEngine();
    rt.writeFakeDiffusers('ok');
    const stubPath = write0023Stub(rt.stubDir);

    for (const templateId of REAL_TEMPLATES) {
      // Normal real model weight
      const normal = await runTemplateScenario(rt, engine, stubPath, templateId, 'normal', 'model.safetensors');
      expect(normal.status, `${templateId}/normal`).toBe(0);
      expect(normal.checkpoints.map((p) => path.basename(p)), `${templateId}/normal`).toEqual(['model.safetensors']);

      // Mixed scenario: model.safetensors written before newer optimizer.bin / random_states_0.pt / nested state
      const mix = await runTemplateScenario(rt, engine, stubPath, templateId, 'mix', 'mix');
      expect(mix.status, `${templateId}/mix`).toBe(0);
      expect(mix.checkpoints.map((p) => path.basename(p)), `${templateId}/mix`).toEqual(['model.safetensors']);

      // Pre-existing historical model must not be reported when run produces nothing or only optimizer.bin
      const histEmpty = await runTemplateScenario(rt, engine, stubPath, templateId, 'hist-empty', 'empty', {
        historicalModel: 'historical_old_model.safetensors',
      });
      expect(histEmpty.status, `${templateId}/hist-empty`).toBe(0);
      expect(histEmpty.checkpoints, `${templateId}/hist-empty`).toEqual([]);

      const histOpt = await runTemplateScenario(rt, engine, stubPath, templateId, 'hist-opt', 'optimizer.bin', {
        historicalModel: 'historical_old_model.safetensors',
      });
      expect(histOpt.status, `${templateId}/hist-opt`).toBe(0);
      expect(histOpt.checkpoints, `${templateId}/hist-opt`).toEqual([]);

      // Fresh model written alongside pre-existing historical model reports only the new weight
      const histFresh = await runTemplateScenario(rt, engine, stubPath, templateId, 'hist-fresh', 'fresh_model', {
        historicalModel: 'historical_old_model.safetensors',
      });
      expect(histFresh.status, `${templateId}/hist-fresh`).toBe(0);
      expect(histFresh.checkpoints.map((p) => path.basename(p)), `${templateId}/hist-fresh`).toEqual(['fresh_model.safetensors']);
    }

    // Diffusers standard nested checkpoint-50/pytorch_lora_weights.safetensors alongside newer optimizer/RNG state
    const diffusersNested = await runTemplateScenario(
      rt,
      engine,
      stubPath,
      'diffusers-lora-standard',
      'nested-lora-mix',
      'diffusers_nested_mix',
    );
    expect(diffusersNested.status, 'diffusers/nested-lora-mix').toBe(0);
    expect(diffusersNested.checkpoints.map((p) => path.basename(p)), 'diffusers/nested-lora-mix').toEqual([
      'pytorch_lora_weights.safetensors',
    ]);
    h.dispose();
  }, 40_000);

  it('preserves exit code 42, empty, prestop, graceful stop saved_on_stop.safetensors & debug simulation isolation across templates', async () => {
    const rt = createOfflineRuntime('0023-lifecycle');
    const h = createHarness(rt.root);
    const engine = h.getEngine();
    rt.writeFakeDiffusers('ok');
    const stubPath = write0023Stub(rt.stubDir);

    for (const templateId of REAL_TEMPLATES) {
      const fail = await runTemplateScenario(rt, engine, stubPath, templateId, 'failure', 'failure');
      expect(fail.status, `${templateId}/failure`).toBe(42);
      expect(fail.exitFile, `${templateId}/failure exitFile`).toBe('42');
      expect(fail.checkpoints, `${templateId}/failure`).toEqual([]);

      const empty = await runTemplateScenario(rt, engine, stubPath, templateId, 'empty', 'empty');
      expect(empty.status, `${templateId}/empty`).toBe(0);
      expect(empty.checkpoints, `${templateId}/empty`).toEqual([]);

      const prestop = await runTemplateScenario(rt, engine, stubPath, templateId, 'prestop', 'prestop', { prestop: true });
      expect(prestop.status, `${templateId}/prestop`).toBe(0);
      expect(prestop.stubRan, `${templateId}/prestop must not launch stub`).toBe(false);
      expect(prestop.checkpoints, `${templateId}/prestop`).toEqual([]);

      const stop = await runTemplateScenario(rt, engine, stubPath, templateId, 'stop', 'stop');
      expect(stop.status, `${templateId}/stop`).toBe(0);
      expect(stop.checkpoints.map((p) => path.basename(p)), `${templateId}/stop`).toEqual(['saved_on_stop.safetensors']);
      expect(fs.readFileSync(path.join(stop.subOutDir, 'saved_on_stop.safetensors'), 'utf8')).toBe('STOP_REAL_WEIGHTS');
    }

    // Debug simulation template stays isolated from STELAXIS_OUTPUT_DIR even with pre-existing files
    const simRunDir = path.join(rt.root, 'sim-check-run');
    const simOutDir = path.join(rt.root, 'sim-check-out');
    fs.mkdirSync(simRunDir, { recursive: true });
    fs.mkdirSync(simOutDir, { recursive: true });
    fs.writeFileSync(path.join(simOutDir, 'existing_model.safetensors'), 'KEEP_UNTOUCHED', 'utf8');
    const simCtx = makeRunCtx({
      runId: 'run-0023-sim',
      remoteRunDir: toSlashPath(simRunDir),
      remoteDatasetDir: toSlashPath(rt.datasetDir),
      remoteOutputDir: toSlashPath(simOutDir),
      remoteSecretsPath: toSlashPath(path.join(simRunDir, '.secrets.env')),
    });
    const simRes = await rt.runLaunchScript(
      engine.buildLaunchScript(makeSpec({ steps: 2, extraConfig: { templateId: 'python-debug-benchmark' } }), simCtx),
    );
    expect(simRes.status, simRes.stderr).toBe(0);
    expect(fs.readdirSync(simOutDir)).toEqual(['existing_model.safetensors']);
    expect(rt.parseTelemetryEvents(simRes.stdout).some((ev) => ev.checkpointPath)).toBe(false);
    expect(fs.existsSync(path.join(simRunDir, '.stelaxis-debug-sim', 'simulation_telemetry.jsonl'))).toBe(true);
    h.dispose();
  }, 40_000);
});

describe('0029 P09 regression: graceful stop script status markers and exit codes', () => {
  it('emits explicit status markers and exit codes (0/124/2) while keeping stop file cleanup and kill fallbacks', () => {
    const runCtx = makeRunCtx({ remoteRunDir: "/content/runs/r '0029" });
    const script = buildCustomGracefulStopScript(runCtx, 12);
    expect(script).toContain('STELAXIS_GRACEFUL_STOP_STATUS=not_running');
    expect(script).toContain('exit 2');
    expect(script).toContain('STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully');
    expect(script).toContain('exit 0');
    expect(script).toContain('STELAXIS_GRACEFUL_STOP_STATUS=forced_kill');
    expect(script).toContain('exit 124');
    expect(script).toContain('trap cleanup EXIT');
    expect(script).toContain('-lt 12');
    expect(script).toContain('kill -TERM');
    expect(script).toContain('kill -KILL');
    expect(script.indexOf('STELAXIS_GRACEFUL_STOP_STATUS=forced_kill')).toBeLessThan(script.lastIndexOf('exit 124'));
    expect(buildCustomGracefulStopScript(runCtx, 999)).toContain('-lt 300');
  });

  it('executes custom graceful stop script in real bash across not_running (exit 2), exited_gracefully (exit 0), and forced_kill (exit 124)', async () => {
    const root = createTempDir('0029-gstop');
    const makeCase = (label: string): { dir: string; ctx: RemoteTrainContext } => {
      const dir = path.join(root, label);
      fs.mkdirSync(dir, { recursive: true });
      return {
        dir,
        ctx: makeRunCtx({
          runId: `run-${label}`,
          remoteRunDir: toSlashPath(dir),
          remoteDatasetDir: toSlashPath(path.join(dir, 'dataset')),
          remoteOutputDir: toSlashPath(path.join(dir, 'output')),
          remoteSecretsPath: toSlashPath(path.join(dir, '.secrets.env')),
        }),
      };
    };

    // 1. not_running: missing train.pid, non-numeric pid, pid=1, and dead pid -> exit 2 + not_running
    for (const [label, pidContent] of [
      ['missing-pid', null],
      ['bad-pid', 'xyz\n'],
      ['pid-one', '1\n'],
      ['dead-pid', '999999\n'],
    ] as const) {
      const { dir, ctx } = makeCase(label);
      if (pidContent !== null) fs.writeFileSync(path.join(dir, 'train.pid'), pidContent, 'utf8');
      const stopScript = path.join(dir, 'stop.sh');
      fs.writeFileSync(stopScript, buildCustomGracefulStopScript(ctx, 1), 'utf8');
      const res = await spawnAsync(BASH_EXE, [toSlashPath(stopScript)], { timeout: 10_000 });
      expect(res.status, label).toBe(2);
      expect(res.stdout, label).toContain('STELAXIS_GRACEFUL_STOP_STATUS=not_running');
      expect(fs.existsSync(path.join(dir, '.stelaxis_graceful_stop')), label).toBe(false);
    }

    // 2. exited_gracefully: process observes .stelaxis_graceful_stop and exits cleanly -> exit 0 + exited_gracefully
    {
      const { dir, ctx } = makeCase('graceful-ok');
      const stopScript = path.join(dir, 'stop.sh');
      fs.writeFileSync(stopScript, buildCustomGracefulStopScript(ctx, 5), 'utf8');
      const dirPosix = toSlashPath(dir);
      const driver = [
        `bash -c 'echo $$ > "${dirPosix}/train.pid"; for _ in $(seq 1 100); do [ -f "${dirPosix}/.stelaxis_graceful_stop" ] && exit 0; sleep 0.05; done' >/dev/null 2>&1 &`,
        'DPID=$!',
        `for _ in $(seq 1 60); do [ -s "${dirPosix}/train.pid" ] && break; sleep 0.05; done`,
        `bash "${toSlashPath(stopScript)}"`,
        'RC=$?',
        'wait "$DPID" 2>/dev/null || true',
        'exit "$RC"',
      ].join('\n');
      const res = await spawnAsync(BASH_EXE, ['-c', driver], { timeout: 15_000 });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully');
      expect(fs.existsSync(path.join(dir, '.stelaxis_graceful_stop'))).toBe(false);
    }

    // 3. forced_kill: process ignores stop file past graceSec=1 -> forced kill, exit 124 + forced_kill
    {
      const { dir, ctx } = makeCase('forced-kill');
      const stopScript = path.join(dir, 'stop.sh');
      fs.writeFileSync(stopScript, buildCustomGracefulStopScript(ctx, 1), 'utf8');
      const dirPosix = toSlashPath(dir);
      const driver = [
        `bash -c 'echo $$ > "${dirPosix}/train.pid"; sleep 30' >/dev/null 2>&1 &`,
        'DPID=$!',
        `for _ in $(seq 1 60); do [ -s "${dirPosix}/train.pid" ] && break; sleep 0.05; done`,
        `bash "${toSlashPath(stopScript)}"`,
        'RC=$?',
        'kill -KILL "$DPID" 2>/dev/null || true',
        'wait "$DPID" 2>/dev/null || true',
        'exit "$RC"',
      ].join('\n');
      const res = await spawnAsync(BASH_EXE, ['-c', driver], { timeout: 15_000 });
      expect(res.status, res.stderr).toBe(124);
      expect(res.stdout).toContain('STELAXIS_GRACEFUL_STOP_STATUS=forced_kill');
      expect(fs.existsSync(path.join(dir, '.stelaxis_graceful_stop'))).toBe(false);
    }
  }, 30_000);
});

describe('0030 P09 regression: custom-script resume input isolation outside remoteOutputDir', () => {
  it('isolates resume checkpoint uploads and STELAXIS_RESUME_PATH to remoteRunDir/resume away from remoteOutputDir', async () => {
    const { resolveRemoteResumePath, resolveResumeInputRemoteDir } = await import('../src/envBuilder.js');
    const h = createHarness(createTempDir('0030-resume-iso'), {
      launchTemplate: 'python3 train.py --out {{OUTPUT_DIR}} --resume {{RESUME_PATH}}',
    });
    try {
      const engine = h.getEngine();
      const runCtx = makeRunCtx();
      expect(resolveResumeInputRemoteDir(runCtx)).toBe('/content/runs/run-p07-demo-01/resume');
      expect(engine.resolveCheckpointRemoteDir?.(makeSpec(), runCtx)).toBe('/content/runs/run-p07-demo-01/resume');
      expect(engine.resolveCheckpointRemoteDir?.(makeSpec(), runCtx)?.startsWith(runCtx.remoteOutputDir)).toBe(false);

      // Local Windows path & relative filename map to isolated remoteRunDir/resume/<base>, never remoteOutputDir
      const winLocalSpec = makeSpec({ resumeCheckpointPath: 'C:\\local\\weights\\case_100.pt' });
      expect(resolveRemoteResumePath(winLocalSpec, runCtx)).toBe('/content/runs/run-p07-demo-01/resume/case_100.pt');
      const vars = buildStandardEnvVars(winLocalSpec, runCtx, { hasStorageProvider: false });
      expect(vars.STELAXIS_RESUME_PATH).toBe('/content/runs/run-p07-demo-01/resume/case_100.pt');
      expect(vars.STELAXIS_RESUME_PATH?.startsWith(runCtx.remoteOutputDir)).toBe(false);

      const script = engine.buildLaunchScript(winLocalSpec, runCtx);
      expect(script).toContain(`export STELAXIS_RESUME_PATH=${shQuote('/content/runs/run-p07-demo-01/resume/case_100.pt')}`);
      expect(script).toContain(`--resume ${shQuote('/content/runs/run-p07-demo-01/resume/case_100.pt')}`);

      // Explicit safe remote POSIX absolute path preserved; unsafe traversal or newline rejected
      expect(resolveRemoteResumePath(makeSpec({ resumeCheckpointPath: '/content/runs/prev/step_250.safetensors' }), runCtx)).toBe(
        '/content/runs/prev/step_250.safetensors',
      );
      expect(resolveRemoteResumePath(makeSpec({ resumeCheckpointPath: 'bad\npath.pt' }), runCtx)).toBe('');
      expect(resolveRemoteResumePath(makeSpec({ resumeCheckpointPath: 'bad\0path.pt' }), runCtx)).toBe('');

      // job_spec.json continues omitting local resumeCheckpointPath
      const jobFiles = engine.buildJobFiles(winLocalSpec, runCtx);
      expect(jobFiles).toHaveLength(1);
      const parsedSpec = JSON.parse(jobFiles[0]!.content) as Record<string, unknown>;
      expect('resumeCheckpointPath' in parsedSpec).toBe(false);
    } finally {
      h.dispose();
    }
  });
});

describe('0033 P14 custom-script smoke capability, isolated python -I -S & Git Bash verification', () => {
  type TorchShimMode = 'no-torch' | 'cuda-false' | 'cuda-ok';

  function parseSmokeResultLines(stdout: string): Record<string, unknown>[] {
    const records: Record<string, unknown>[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith(CUSTOM_SMOKE_RESULT_PREFIX)) continue;
      const jsonPart = trimmed.slice(CUSTOM_SMOKE_RESULT_PREFIX.length).trim();
      const parsed: unknown = JSON.parse(jsonPart);
      expect(parsed && typeof parsed === 'object' && !Array.isArray(parsed)).toBe(true);
      records.push(parsed as Record<string, unknown>);
    }
    return records;
  }

  function extractPythonHeredocs(script: string): string[] {
    const blocks: string[] = [];
    const re = /<<'PY'\r?\n([\s\S]*?)\r?\nPY(?=\r?\n|$)/g;
    let match = re.exec(script);
    while (match !== null) {
      blocks.push(match[1]!);
      match = re.exec(script);
    }
    return blocks;
  }

  function createIsolatedSmokeRuntime(label: string) {
    const root = createTempDir(`0033-smoke-${label}`);
    const runDir = path.join(root, 'run');
    const datasetDir = path.join(root, 'dataset');
    const outputDir = path.join(root, 'output');
    const resumeDir = path.join(runDir, 'resume');
    const driveDir = path.join(root, 'drive');
    const stubDir = path.join(root, 'stubs');
    const binNoTorch = path.join(root, 'bin-no-torch');
    const binCudaFalse = path.join(root, 'bin-cuda-false');
    const binCudaOk = path.join(root, 'bin-cuda-ok');
    const pyStubCudaFalse = path.join(root, 'py-cuda-false');
    const pyStubCudaOk = path.join(root, 'py-cuda-ok');

    for (const dir of [
      runDir,
      datasetDir,
      outputDir,
      resumeDir,
      driveDir,
      stubDir,
      binNoTorch,
      binCudaFalse,
      binCudaOk,
      pyStubCudaFalse,
      pyStubCudaOk,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const formalCkpt = path.join(outputDir, 'formal_existing_step_200.safetensors');
    const resumeFile = path.join(resumeDir, 'step_0300.safetensors');
    const mainSecrets = path.join(runDir, 'secrets.env');
    const smokeSecrets = path.join(runDir, 'smoke_secrets.env');
    const driveCkpt = path.join(driveDir, 'drive_existing.safetensors');
    fs.writeFileSync(formalCkpt, 'FORMAL_CHECKPOINT_DO_NOT_TOUCH', 'utf8');
    fs.writeFileSync(resumeFile, 'RESUME_INPUT_DO_NOT_TOUCH', 'utf8');
    fs.writeFileSync(mainSecrets, 'HF_TOKEN=hf_MAIN_SECRET_KEEP\n', 'utf8');
    fs.writeFileSync(smokeSecrets, 'HF_TOKEN=hf_SMOKE_TEMP_SECRET\n', 'utf8');
    fs.writeFileSync(driveCkpt, 'DRIVE_DO_NOT_TOUCH', 'utf8');

    fs.writeFileSync(
      path.join(pyStubCudaFalse, 'torch.py'),
      [
        'class _Cuda:',
        '    @staticmethod',
        '    def is_available():',
        '        return False',
        '    @staticmethod',
        '    def reset_peak_memory_stats(_device=0):',
        '        pass',
        '    @staticmethod',
        '    def max_memory_allocated(_device=0):',
        '        return 0',
        '    @staticmethod',
        '    def max_memory_reserved(_device=0):',
        '        return 0',
        'cuda = _Cuda()',
        '',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      path.join(pyStubCudaOk, 'torch.py'),
      [
        'import types',
        'class _Cuda:',
        '    _alloc = int(6.5 * (1024 ** 3))',
        '    _reserved = int(7.25 * (1024 ** 3))',
        '    @classmethod',
        '    def is_available(cls):',
        '        return True',
        '    @classmethod',
        '    def reset_peak_memory_stats(cls, _device=0):',
        '        pass',
        '    @classmethod',
        '    def max_memory_allocated(cls, _device=0):',
        '        return cls._alloc',
        '    @classmethod',
        '    def max_memory_reserved(cls, _device=0):',
        '        return cls._reserved',
        '    @classmethod',
        '    def get_device_properties(cls, _device=0):',
        '        return types.SimpleNamespace(name="Fake-L4-Stub", total_memory=24 * (1024 ** 3))',
        'cuda = _Cuda()',
        '',
      ].join('\n'),
      'utf8',
    );

    const writeShim = (dir: string, flags: string): string => {
      const shimPath = path.join(dir, 'python3');
      fs.writeFileSync(
        shimPath,
        `#!/usr/bin/env bash\nexec ${shQuote(toSlashPath(REAL_PYTHON))} ${flags} "$@"\n`,
        { encoding: 'utf8', mode: 0o755 },
      );
      return shimPath;
    };

    const shims: Record<TorchShimMode, { binDir: string; shimPath: string; pyPath?: string }> = {
      'no-torch': { binDir: binNoTorch, shimPath: writeShim(binNoTorch, '-I -S') },
      'cuda-false': { binDir: binCudaFalse, shimPath: writeShim(binCudaFalse, '-S'), pyPath: pyStubCudaFalse },
      'cuda-ok': { binDir: binCudaOk, shimPath: writeShim(binCudaOk, '-S'), pyPath: pyStubCudaOk },
    };

    const makeCtx = (overrides: Partial<RemoteTrainContext> = {}): RemoteTrainContext =>
      makeRunCtx({
        runId: `run-0033-${label}`,
        remoteRunDir: toSlashPath(runDir),
        remoteDatasetDir: toSlashPath(datasetDir),
        remoteOutputDir: toSlashPath(outputDir),
        remoteSecretsPath: toSlashPath(mainSecrets),
        driveOutputDir: toSlashPath(driveDir),
        ...overrides,
      });

    const runSmokeBash = async (
      scriptContent: string,
      mode: TorchShimMode,
      extraEnv: Record<string, string> = {},
    ): Promise<{
      status: number | null;
      stdout: string;
      stderr: string;
      records: Record<string, unknown>[];
    }> => {
      const target = shims[mode];
      const scriptPath = path.join(root, `smoke-${mode}-${Date.now()}-${Math.random().toString(16).slice(2)}.sh`);
      fs.writeFileSync(scriptPath, scriptContent, 'utf8');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${target.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        STELAXIS_PYTHON_BIN: toSlashPath(target.shimPath),
        PYTHONNOUSERSITE: '1',
        PYTHONUTF8: '1',
        ...extraEnv,
      };
      if (target.pyPath) {
        env.PYTHONPATH = toSlashPath(target.pyPath);
      } else {
        delete env.PYTHONPATH;
      }
      return new Promise((resolve, reject) => {
        const child = spawn(BASH_EXE, [toSlashPath(scriptPath)], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, 60_000);
        child.stdout.on('data', (chunk: Buffer | string) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk: Buffer | string) => {
          stderr += String(chunk);
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          resolve({
            status: timedOut ? null : code,
            stdout,
            stderr,
            records: parseSmokeResultLines(stdout),
          });
        });
      });
    };

    const assertFormalPreserved = (tag: string) => {
      expect(fs.readdirSync(outputDir), `${tag}: formal output files unchanged`).toEqual([
        'formal_existing_step_200.safetensors',
      ]);
      expect(fs.readFileSync(formalCkpt, 'utf8'), `${tag}: formal checkpoint intact`).toBe(
        'FORMAL_CHECKPOINT_DO_NOT_TOUCH',
      );
      expect(fs.readFileSync(resumeFile, 'utf8'), `${tag}: resume checkpoint intact`).toBe(
        'RESUME_INPUT_DO_NOT_TOUCH',
      );
      expect(fs.readFileSync(mainSecrets, 'utf8'), `${tag}: primary secrets.env intact`).toBe(
        'HF_TOKEN=hf_MAIN_SECRET_KEEP\n',
      );
      expect(fs.readFileSync(driveCkpt, 'utf8'), `${tag}: drive output intact`).toBe(
        'DRIVE_DO_NOT_TOUCH',
      );
      const leftoverSmokeDirs = fs
        .readdirSync(runDir)
        .filter((name) => name.startsWith('.stelaxis_smoke_'));
      expect(leftoverSmokeDirs, `${tag}: smoke temp dir cleaned up`).toEqual([]);
    };

    return {
      root,
      runDir,
      datasetDir,
      outputDir,
      resumeDir,
      driveDir,
      stubDir,
      formalCkpt,
      resumeFile,
      mainSecrets,
      smokeSecrets,
      driveCkpt,
      makeCtx,
      runSmokeBash,
      assertFormalPreserved,
    };
  }

  it('distinguishes controlled 1-step templates from default/builtin/override scripts and enforces zero error-swallowing', async () => {
    const h = createHarness(createTempDir('0033-capability'));
    try {
      const engine = h.getEngine() as TrainingEngine & {
        supportsOneStepSmoke?: boolean;
        smokeCapability?: string;
        smokeUnsupportedReason?: string;
        supportsOneStepSmokeForSpec?: (spec?: TrainJobSpec) => boolean;
      };
      expect(engine.supportsOneStepSmoke).toBe(false);
      expect(engine.smokeCapability).toBe('unsupported');
      expect(engine.smokeUnsupportedReason).toBe(CUSTOM_SMOKE_UNSUPPORTED_REASON);

      const recipes = await engine.listRecipes();
      expect(recipes[0]?.defaultConfig.supportsOneStepSmoke).toBe(false);
      expect(recipes[0]?.warnings.join('\n')).toContain('1 步冒烟');

      // Builtin templates explicitly do not claim controlled 1-step smoke
      for (const tpl of BUILTIN_SCRIPT_TEMPLATES) {
        expect(tpl.supportsOneStepSmoke, tpl.id).toBe(false);
        const cap = resolveCustomSmokeCapability(makeSpec({ extraConfig: { templateId: tpl.id } }), tpl);
        expect(cap.supportsOneStepSmoke, tpl.id).toBe(false);
        expect(cap.capability, tpl.id).toBe('unsupported');
      }

      // Default undeclared spec is unsupported
      expect(resolveCustomSmokeCapability(makeSpec()).supportsOneStepSmoke).toBe(false);
      expect(resolveCustomSmokeCapability(makeSpec()).code).toBe('UNDECLARED_TEMPLATE');
      expect(engine.supportsOneStepSmokeForSpec?.(makeSpec())).toBe(false);

      // Validation rejects supportsOneStepSmoke: true without smokeCommand, simulation + smoke, or NUL bytes
      expect(
        validateCustomTemplate({
          id: 'bad-no-smoke-cmd',
          name: 'Missing Smoke Cmd',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'echo train',
          supportsOneStepSmoke: true,
        }).ok,
      ).toBe(false);
      expect(
        validateCustomTemplate({
          id: 'bad-sim-smoke',
          name: 'Sim Smoke',
          framework: 'python',
          isSimulation: true,
          installScript: 'echo ok',
          launchCommand: 'echo sim',
          supportsOneStepSmoke: true,
          smokeCommand: 'echo smoke',
        }).ok,
      ).toBe(false);
      expect(
        validateCustomTemplate({
          id: 'bad-nul-smoke',
          name: 'Nul Smoke',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'echo train',
          supportsOneStepSmoke: true,
          smokeCommand: 'echo bad\0cmd',
        }).ok,
      ).toBe(false);

      const missingCmdRes = await h.callRoute('POST', '/templates', {
        body: {
          id: 'route-bad-smoke',
          name: 'Missing Smoke Cmd',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'echo train',
          supportsOneStepSmoke: true,
        },
      });
      expect(missingCmdRes.status).toBe(400);

      // Valid uncontrolled custom template defaults supportsOneStepSmoke to false
      const plainRes = await h.callRoute('POST', '/templates', {
        body: {
          id: 'plain-custom-tpl',
          name: 'Plain Custom',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'python3 train.py',
        },
      });
      expect(plainRes.status).toBe(200);
      expect((plainRes.body as { template: { supportsOneStepSmoke?: boolean } }).template.supportsOneStepSmoke).toBe(false);
      expect(engine.supportsOneStepSmokeForSpec?.(makeSpec({ extraConfig: { templateId: 'plain-custom-tpl' } }))).toBe(false);

      // Valid controlled template supports 1-step smoke ONLY when not overridden by arbitrary customLaunchTemplate
      const ctrlRes = await h.callRoute('POST', '/templates', {
        body: {
          id: 'ctrl-1step-tpl',
          name: 'Controlled 1-Step Template',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'python3 train.py --steps {{STEPS}}',
          supportsOneStepSmoke: true,
          smokeCommand: 'python3 smoke_1step.py --out {{OUTPUT_DIR}}',
        },
      });
      expect(ctrlRes.status).toBe(200);
      const ctrlSpec = makeSpec({ extraConfig: { templateId: 'ctrl-1step-tpl' } });
      expect(engine.supportsOneStepSmokeForSpec?.(ctrlSpec)).toBe(true);

      const overrideSpec = makeSpec({
        extraConfig: { templateId: 'ctrl-1step-tpl', customLaunchTemplate: 'echo arbitrary-script' },
      });
      expect(engine.supportsOneStepSmokeForSpec?.(overrideSpec)).toBe(false);
      const overrideCap = resolveCustomSmokeCapability(overrideSpec, {
        id: 'ctrl-1step-tpl',
        supportsOneStepSmoke: true,
        smokeCommand: 'python3 smoke_1step.py',
      });
      expect(overrideCap.supportsOneStepSmoke).toBe(false);
      expect(overrideCap.code).toBe('CUSTOM_LAUNCH_OVERRIDE');

      // Resume step hint & probeId helpers
      expect(extractCustomResumeStepHint(makeSpec({ resumeCheckpointPath: undefined }))).toBe(0);
      expect(extractCustomResumeStepHint(makeSpec({ resumeCheckpointPath: '/content/resume/step_0300.safetensors' }))).toBe(300);
      expect(extractCustomResumeStepHint(makeSpec({ extraConfig: { resumeStep: 500 } }))).toBe(500);
      expect(
        resolveCustomSmokeProbeId(
          makeSpec({ extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-valid-01' } }),
          makeRunCtx(),
        ),
      ).toBe('smoke-valid-01');
      expect(
        resolveCustomSmokeProbeId(
          makeSpec({ extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: '../escape' } }),
          makeRunCtx(),
        ),
      ).toMatch(/^smoke-/);

      // Static red-line guard: zero except..pass swallowing and zero total_memory masquerade
      for (const fileName of ['customSmokeBuilder.ts', 'envBuilder.ts']) {
        const src = fs.readFileSync(path.join(PLUGIN_SRC_DIR, fileName), 'utf8');
        expect(src, `${fileName} must not swallow exceptions via except..pass`).not.toMatch(/except[^\n]*:\s*(?:\r?\n\s*)?pass\b/);
        expect(src, `${fileName} must not reference total_memory`).not.toContain('total_memory');
      }
    } finally {
      h.dispose();
    }
  });

  it('emits kind=unsupported (exit 3) in isolated python -I -S & Git Bash without executing default or arbitrary customLaunchTemplate', async () => {
    const rt = createIsolatedSmokeRuntime('unsupported');
    const h = createHarness(rt.root);
    try {
      const engine = h.getEngine();
      const ctrlRes = await h.callRoute('POST', '/templates', {
        body: {
          id: 'ctrl-override-target',
          name: 'Controlled Target',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'echo full-train',
          supportsOneStepSmoke: true,
          smokeCommand: 'echo controlled-smoke',
        },
      });
      expect(ctrlRes.status).toBe(200);

      const userMarker = path.join(rt.root, 'ARBITRARY_USER_CMD_RAN.txt');
      const injectionMarker = path.join(rt.root, 'SHELL_INJECTION_RAN.txt');
      const arbitraryCmd = `echo PWNED > ${shQuote(toSlashPath(userMarker))} && exit 0`;

      const cases: readonly { label: string; spec: TrainJobSpec }[] = [
        {
          label: 'default-template',
          spec: makeSpec({
            runId: 'run-0033-unsupported',
            extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-unsup-default' },
          }),
        },
        {
          label: 'builtin-diffusers',
          spec: makeSpec({
            runId: 'run-0033-unsupported',
            extraConfig: { templateId: 'diffusers-lora-standard', [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-unsup-diff' },
          }),
        },
        {
          label: 'arbitrary-customLaunchTemplate',
          spec: makeSpec({
            runId: 'run-0033-unsupported',
            jobName: `evil'$(touch ${toSlashPath(injectionMarker)})`,
            extraConfig: {
              customLaunchTemplate: arbitraryCmd,
              [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-unsup-arbitrary',
            },
          }),
        },
        {
          label: 'controlled-overridden-by-customLaunchTemplate',
          spec: makeSpec({
            runId: 'run-0033-unsupported',
            extraConfig: {
              templateId: 'ctrl-override-target',
              customLaunchTemplate: arbitraryCmd,
              [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-unsup-override',
            },
          }),
        },
      ];

      for (const c of cases) {
        const ctx = rt.makeCtx({ runId: c.spec.runId });
        const script = engine.buildSmokeTestScript?.(c.spec, ctx) ?? '';
        const expectedProbeId = String(c.spec.extraConfig[INTERNAL_SMOKE_PROBE_ID_KEY]);

        // 1. Direct isolated python -I -S execution of embedded Python block (review-0032/smoke-check.cjs vector)
        const pyBlocks = extractPythonHeredocs(script);
        expect(pyBlocks.length, `${c.label}: has python block`).toBe(1);
        const pyRes = await spawnAsync(REAL_PYTHON, ['-I', '-S', '-c', pyBlocks[0]!], {
          env: {
            SystemRoot: process.env.SystemRoot ?? '',
            PATH: process.env.PATH ?? '',
            PYTHONUTF8: '1',
            STELAXIS_RUN_ID: c.spec.runId,
            STELAXIS_SMOKE_ID: expectedProbeId,
          },
          timeout: 10_000,
        });
        expect(pyRes.status, `${c.label}: python -I -S exit code`).toBe(3);
        expect(pyRes.stdout ?? '', `${c.label}: python -I -S emits pure ASCII JSON without mojibake`).not.toContain('\uFFFD');
        const pyRecords = parseSmokeResultLines(pyRes.stdout ?? '');
        expect(pyRecords, `${c.label}: python -I -S emits 1 record`).toHaveLength(1);
        expect(pyRecords[0]).toMatchObject({
          version: 1,
          kind: 'unsupported',
          status: 'unsupported',
          engine: CUSTOM_SMOKE_ENGINE_ID,
          runId: c.spec.runId,
          probeId: expectedProbeId,
          cuda: false,
          executedSteps: 0,
        });
        expect(String(pyRecords[0]?.reason ?? '')).not.toContain('\uFFFD');

        // 2. Full real Git Bash execution with isolated python -I -S shim
        const bashRes = await rt.runSmokeBash(script, 'no-torch');
        expect(bashRes.status, `${c.label}: bash exit non-zero (3), stderr=${bashRes.stderr}`).toBe(3);
        expect(bashRes.stdout, `${c.label}: must not print STELAXIS_SMOKE_TEST_OK`).not.toContain('STELAXIS_SMOKE_TEST_OK');
        expect(bashRes.stdout, `${c.label}: must not emit fake step 0 telemetry`).not.toContain('__STELAXIS_TELEMETRY__');
        expect(bashRes.records, `${c.label}: bash emits 1 record`).toHaveLength(1);
        expect(bashRes.records[0]).toMatchObject({
          version: 1,
          kind: 'unsupported',
          status: 'unsupported',
          engine: CUSTOM_SMOKE_ENGINE_ID,
          runId: c.spec.runId,
          probeId: expectedProbeId,
          cuda: false,
          executedSteps: 0,
        });
        expect(String(bashRes.records[0]?.reason ?? '').trim().length).toBeGreaterThan(0);
      }

      expect(fs.existsSync(userMarker), 'arbitrary customLaunchTemplate must never execute during smoke').toBe(false);
      expect(fs.existsSync(injectionMarker), 'shell injection payload must never execute').toBe(false);
      rt.assertFormalPreserved('unsupported');
    } finally {
      h.dispose();
    }
  }, 90_000);

  it('fails non-zero in isolated python -I -S & Git Bash when torch is missing or CUDA is unavailable without running smokeCommand', async () => {
    const rt = createIsolatedSmokeRuntime('env-fail');
    const h = createHarness(rt.root);
    try {
      const engine = h.getEngine();
      const smokeRanMarker = path.join(rt.root, 'SMOKE_CMD_SHOULD_NOT_RUN.txt');
      const createRes = await h.callRoute('POST', '/templates', {
        body: {
          id: 'ctrl-env-check-tpl',
          name: 'Controlled Env Check',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'echo full-train',
          supportsOneStepSmoke: true,
          smokeCommand: `echo RAN > ${shQuote(toSlashPath(smokeRanMarker))}`,
        },
      });
      expect(createRes.status).toBe(200);

      const spec = makeSpec({
        runId: 'run-0033-env-fail',
        extraConfig: {
          templateId: 'ctrl-env-check-tpl',
          [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-env-fail-01',
        },
      });
      const ctx = rt.makeCtx({ runId: spec.runId });
      const script = engine.buildSmokeTestScript?.(spec, ctx) ?? '';

      // 1. Direct isolated python -I -S on first python block: missing torch -> exit 2, ModuleNotFoundError
      const pyBlocks = extractPythonHeredocs(script);
      expect(pyBlocks.length).toBeGreaterThanOrEqual(2);
      const directPy = await spawnAsync(REAL_PYTHON, ['-I', '-S', '-c', pyBlocks[0]!], {
        env: {
          SystemRoot: process.env.SystemRoot ?? '',
          PATH: process.env.PATH ?? '',
          PYTHONUTF8: '1',
          STELAXIS_RUN_ID: spec.runId,
          STELAXIS_SMOKE_ID: 'smoke-env-fail-01',
        },
        timeout: 10_000,
      });
      expect(directPy.status).toBe(2);
      expect(directPy.stderr).toContain("ModuleNotFoundError: No module named 'torch'");
      expect(directPy.stdout ?? '').not.toContain('\uFFFD');
      const directRecords = parseSmokeResultLines(directPy.stdout ?? '');
      expect(directRecords).toHaveLength(1);
      expect(directRecords[0]).toMatchObject({
        version: 1,
        kind: 'env_check',
        status: 'error',
        engine: CUSTOM_SMOKE_ENGINE_ID,
        runId: spec.runId,
        probeId: 'smoke-env-fail-01',
        cuda: false,
        executedSteps: 0,
        missingModule: 'torch',
      });
      expect(String(directRecords[0]?.reason ?? '')).not.toContain('\uFFFD');

      // 2. Full Git Bash with isolated python -I -S (no torch): non-zero exit 2, smokeCommand never runs
      const noTorchRes = await rt.runSmokeBash(script, 'no-torch');
      expect(noTorchRes.status).toBe(2);
      expect(noTorchRes.stderr).toContain("ModuleNotFoundError: No module named 'torch'");
      expect(noTorchRes.stdout).not.toContain('STELAXIS_SMOKE_TEST_OK');
      expect(noTorchRes.records).toHaveLength(1);
      expect(noTorchRes.records[0]).toMatchObject({
        version: 1,
        kind: 'env_check',
        status: 'error',
        cuda: false,
        executedSteps: 0,
        missingModule: 'torch',
      });
      expect(fs.existsSync(smokeRanMarker)).toBe(false);
      rt.assertFormalPreserved('no-torch');

      // 3. Full Git Bash with isolated stub torch where cuda.is_available() === False: non-zero exit 2, smokeCommand never runs
      const cudaFalseRes = await rt.runSmokeBash(script, 'cuda-false');
      expect(cudaFalseRes.status).toBe(2);
      expect(cudaFalseRes.stdout).not.toContain('STELAXIS_SMOKE_TEST_OK');
      expect(cudaFalseRes.records).toHaveLength(1);
      expect(cudaFalseRes.records[0]).toMatchObject({
        version: 1,
        kind: 'env_check',
        status: 'error',
        engine: CUSTOM_SMOKE_ENGINE_ID,
        runId: spec.runId,
        probeId: 'smoke-env-fail-01',
        cuda: false,
        executedSteps: 0,
      });
      expect(fs.existsSync(smokeRanMarker)).toBe(false);
      rt.assertFormalPreserved('cuda-false');
    } finally {
      h.dispose();
    }
  }, 90_000);

  it('rejects 0-step, total_memory spoof, checkpoint writes, and failing controlled smokeCommand with non-zero exit', async () => {
    const rt = createIsolatedSmokeRuntime('neg-guard');
    const h = createHarness(rt.root);
    try {
      const engine = h.getEngine();
      const stubPath = path.join(rt.stubDir, 'neg_smoke_stub.py');
      fs.writeFileSync(
        stubPath,
        [
          'import json, os, pathlib, sys',
          'mode = os.environ["NEG_MODE"]',
          'rid = os.environ["STELAXIS_RUN_ID"]',
          'pid = os.environ["STELAXIS_SMOKE_ID"]',
          'out_dir = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"])',
          'if mode == "zero-step-silent":',
          '    print("__STELAXIS_TELEMETRY__ " + json.dumps({"step": 0, "totalSteps": 1}), flush=True)',
          '    sys.exit(0)',
          'if mode == "zero-step-record":',
          '    rec = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": "stelaxis.engine-custom-script", "runId": rid, "probeId": pid, "cuda": True, "executedSteps": 0, "peakVramGb": 6.5, "peakVramSource": "cuda_max_memory", "stepDurationSec": 0.4, "savedCheckpoints": 0}',
          '    print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(rec), flush=True)',
          '    sys.exit(0)',
          'if mode == "total-memory-spoof":',
          '    rec = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": "stelaxis.engine-custom-script", "runId": rid, "probeId": pid, "cuda": True, "executedSteps": 1, "peakVramGb": 24.0, "peakVramSource": "total_memory", "stepDurationSec": 0.4, "savedCheckpoints": 0}',
          '    print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(rec), flush=True)',
          '    sys.exit(0)',
          'if mode == "ckpt-leaked":',
          '    (out_dir / "leaked_smoke.safetensors").write_bytes(b"LEAKED_SMOKE_WEIGHTS")',
          '    rec = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": "stelaxis.engine-custom-script", "runId": rid, "probeId": pid, "cuda": True, "executedSteps": 1, "peakVramGb": 6.5, "peakVramSource": "cuda_max_memory", "stepDurationSec": 0.4, "savedCheckpoints": 0}',
          '    print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(rec), flush=True)',
          '    sys.exit(0)',
          'if mode == "cmd-oom":',
          '    sys.stderr.write("RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB\\n")',
          '    sys.exit(17)',
          'if mode == "isolated-dir-overlap":',
          '    rec = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": "stelaxis.engine-custom-script", "runId": rid, "probeId": pid, "cuda": True, "executedSteps": 1, "peakVramGb": 6.5, "peakVramSource": "cuda_max_memory", "stepDurationSec": 0.4, "isolatedOutputDir": os.environ["FORMAL_OUT_DIR"], "savedCheckpoints": 0}',
          '    print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(rec), flush=True)',
          '    sys.exit(0)',
          'if mode == "zero-step-duration":',
          '    rec = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": "stelaxis.engine-custom-script", "runId": rid, "probeId": pid, "cuda": True, "executedSteps": 1, "peakVramGb": 6.5, "peakVramSource": "cuda_max_memory", "stepDurationSec": 0, "savedCheckpoints": 0}',
          '    print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(rec), flush=True)',
          '    sys.exit(0)',
          'if mode == "contradictory-records":',
          '    r1 = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": "stelaxis.engine-custom-script", "runId": rid, "probeId": pid, "cuda": True, "executedSteps": 1, "peakVramGb": 4.0, "peakVramSource": "cuda_max_memory", "stepDurationSec": 0.3, "savedCheckpoints": 0}',
          '    r2 = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": "stelaxis.engine-custom-script", "runId": rid, "probeId": pid, "cuda": True, "executedSteps": 5, "peakVramGb": 22.0, "peakVramSource": "cuda_max_memory", "stepDurationSec": 0.3, "savedCheckpoints": 0}',
          '    print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(r1), flush=True)',
          '    print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(r2), flush=True)',
          '    sys.exit(0)',
          'if mode == "bad-saved-ckpts":',
          '    rec = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": "stelaxis.engine-custom-script", "runId": rid, "probeId": pid, "cuda": True, "executedSteps": 1, "peakVramGb": 6.5, "peakVramSource": "cuda_max_memory", "stepDurationSec": 0.4, "savedCheckpoints": "1"}',
          '    print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(rec), flush=True)',
          '    sys.exit(0)',
          'sys.exit(99)',
          '',
        ].join('\n'),
        'utf8',
      );

      const createRes = await h.callRoute('POST', '/templates', {
        body: {
          id: 'ctrl-neg-guard-tpl',
          name: 'Controlled Negative Guard',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'echo full-train',
          supportsOneStepSmoke: true,
          smokeCommand: `"$PYTHON_BIN" ${shQuote(toSlashPath(stubPath))}`,
        },
      });
      expect(createRes.status).toBe(200);

      for (const mode of [
        'zero-step-silent',
        'zero-step-record',
        'total-memory-spoof',
        'ckpt-leaked',
        'cmd-oom',
        'isolated-dir-overlap',
        'zero-step-duration',
        'contradictory-records',
        'bad-saved-ckpts',
      ] as const) {
        const probeId = `smoke-neg-${mode}`;
        const spec = makeSpec({
          runId: 'run-0033-neg-guard',
          extraConfig: { templateId: 'ctrl-neg-guard-tpl', [INTERNAL_SMOKE_PROBE_ID_KEY]: probeId },
        });
        const ctx = rt.makeCtx({ runId: spec.runId });
        const script = engine.buildSmokeTestScript?.(spec, ctx) ?? '';
        const res = await rt.runSmokeBash(script, 'cuda-ok', {
          NEG_MODE: mode,
          FORMAL_OUT_DIR: ctx.remoteOutputDir,
        });
        expect(res.status, `${mode}: must exit non-zero`).not.toBe(0);
        if (mode === 'cmd-oom') expect(res.status).toBe(17);
        expect(res.stdout, `${mode}: must not print STELAXIS_SMOKE_TEST_OK`).not.toContain('STELAXIS_SMOKE_TEST_OK');
        expect(res.records, `${mode}: emits structured error record`).toHaveLength(1);
        expect(res.records[0]?.status, `${mode}: status must not be ok`).toBe('error');
        expect(res.records[0]?.executedSteps, `${mode}: executedSteps must be 0`).toBe(0);
        if (mode === 'ckpt-leaked') {
          expect(Number(res.records[0]?.savedCheckpoints ?? 0)).toBeGreaterThanOrEqual(1);
        }
        rt.assertFormalPreserved(mode);
      }
    } finally {
      h.dispose();
    }
  }, 120_000);

  it('executes controlled 1-step smoke template in isolated temp dir, emits valid __STELAXIS_SMOKE_RESULT__, handles resume steps & preserves formal artifacts', async () => {
    const rt = createIsolatedSmokeRuntime('positive');
    const h = createHarness(rt.root);
    try {
      const engine = h.getEngine();
      const smokeStubPath = path.join(rt.stubDir, 'positive_1step_smoke.py');
      fs.writeFileSync(
        smokeStubPath,
        [
          'import json, os, pathlib, sys, time',
          'import torch',
          'assert torch.cuda.is_available(), "CUDA must be available"',
          'torch.cuda.reset_peak_memory_stats(0)',
          't0 = time.monotonic()',
          'time.sleep(0.02)',
          'rstep = int(os.environ.get("STELAXIS_SMOKE_RESUME_STEP", "0"))',
          'target_steps = int(os.environ.get("STELAXIS_STEPS", "1"))',
          'assert target_steps == rstep + 1, f"expected steps={rstep + 1}, got {target_steps}"',
          'peak_bytes = max(torch.cuda.max_memory_allocated(0), torch.cuda.max_memory_reserved(0))',
          'peak_gb = round(peak_bytes / (1024 ** 3), 3)',
          'elapsed = round(max(0.001, time.monotonic() - t0), 4)',
          'capture_path = os.environ.get("SMOKE_CAPTURE_JSON", "")',
          'if capture_path:',
          '    pathlib.Path(capture_path).write_text(json.dumps({',
          '        "argv": sys.argv[1:],',
          '        "env": {k: v for k, v in os.environ.items() if k.startswith("STELAXIS_")},',
          '        "outDirExists": pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"]).is_dir(),',
          '    }, indent=2), encoding="utf-8")',
          'rec = {',
          '    "version": 1,',
          '    "kind": "one_step_train",',
          '    "status": "ok",',
          '    "engine": "stelaxis.engine-custom-script",',
          '    "runId": os.environ["STELAXIS_RUN_ID"],',
          '    "probeId": os.environ["STELAXIS_SMOKE_ID"],',
          '    "cuda": True,',
          '    "executedSteps": 1,',
          '    "startStep": rstep,',
          '    "endStep": target_steps,',
          '    "peakVramGb": peak_gb,',
          '    "peakVramSource": "cuda_max_memory",',
          '    "stepDurationSec": elapsed,',
          '    "savedCheckpoints": 0,',
          '}',
          'print("__STELAXIS_SMOKE_RESULT__ " + json.dumps(rec), flush=True)',
          '',
        ].join('\n'),
        'utf8',
      );

      const createRes = await h.callRoute('POST', '/templates', {
        body: {
          id: 'ctrl-positive-1step',
          name: 'Controlled Positive 1-Step',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: 'echo FULL_TRAIN_NOT_SMOKE',
          supportsOneStepSmoke: true,
          smokeCommand: `"$PYTHON_BIN" ${shQuote(toSlashPath(smokeStubPath))} --out {{OUTPUT_DIR}} --steps {{STEPS}} --resume-step {{RESUME_STEP}}`,
        },
      });
      expect(createRes.status).toBe(200);

      // Case 1: Fresh run (no resume) with primary secrets.env preserved
      const freshCapture = path.join(rt.root, 'fresh-capture.json');
      const freshSpec = makeSpec({
        runId: 'run-0033-positive',
        steps: 1000,
        saveEvery: 250,
        resumeCheckpointPath: undefined,
        extraConfig: {
          templateId: 'ctrl-positive-1step',
          [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-pos-fresh-01',
        },
      });
      const freshCtx = rt.makeCtx({ runId: freshSpec.runId, remoteSecretsPath: toSlashPath(rt.mainSecrets) });
      const freshScript = engine.buildSmokeTestScript?.(freshSpec, freshCtx) ?? '';
      const freshRes = await rt.runSmokeBash(freshScript, 'cuda-ok', {
        SMOKE_CAPTURE_JSON: toSlashPath(freshCapture),
        STELAXIS_GRACEFUL_STOP_FILE: '/inherited/parent/stop_file',
      });
      expect(freshRes.status, freshRes.stderr).toBe(0);
      expect(freshRes.stdout).toContain('[+] STELAXIS_SMOKE_TEST_OK');
      expect(freshRes.records).toHaveLength(1);
      const freshRec = freshRes.records[0]!;
      expect(freshRec).toMatchObject({
        version: 1,
        kind: 'one_step_train',
        status: 'ok',
        engine: CUSTOM_SMOKE_ENGINE_ID,
        runId: freshSpec.runId,
        probeId: 'smoke-pos-fresh-01',
        cuda: true,
        executedSteps: 1,
        startStep: 0,
        endStep: 1,
        peakVramGb: 7.25,
        peakVramSource: 'cuda_max_memory',
        savedCheckpoints: 0,
      });
      expect(Number(freshRec.stepDurationSec)).toBeGreaterThan(0);
      expect(String(freshRec.isolatedOutputDir)).toContain('.stelaxis_smoke_smoke-pos-fresh-01/output');
      expect(String(freshRec.isolatedOutputDir)).not.toBe(freshCtx.remoteOutputDir);
      expect(String(freshRec.isolatedOutputDir).startsWith(`${freshCtx.remoteOutputDir}/`)).toBe(false);

      const capturedFresh = JSON.parse(fs.readFileSync(freshCapture, 'utf8')) as {
        env: Record<string, string>;
        outDirExists: boolean;
      };
      expect(capturedFresh.outDirExists).toBe(true);
      expect(capturedFresh.env.STELAXIS_SMOKE_MODE).toBe('1');
      expect(capturedFresh.env.STELAXIS_SMOKE_ID).toBe('smoke-pos-fresh-01');
      expect(capturedFresh.env.STELAXIS_STEPS).toBe('1');
      expect(capturedFresh.env.STELAXIS_SAVE_EVERY).toBe('999999');
      expect(capturedFresh.env.STELAXIS_DISABLE_SAMPLING).toBe('1');
      expect(capturedFresh.env.STELAXIS_OUTPUT_DIR).toContain('.stelaxis_smoke_smoke-pos-fresh-01/output');
      expect(capturedFresh.env.STELAXIS_GRACEFUL_STOP_FILE).toBeUndefined();
      rt.assertFormalPreserved('positive-fresh');

      // Case 2: Resume run (step_0300 -> target steps=301) with separate smoke_secrets.env cleaned up while primary secrets.env preserved
      const resumeCapture = path.join(rt.root, 'resume-capture.json');
      const resumeSpec = makeSpec({
        runId: 'run-0033-positive',
        steps: 1000,
        resumeCheckpointPath: toSlashPath(rt.resumeFile),
        extraConfig: {
          templateId: 'ctrl-positive-1step',
          [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-pos-resume-02',
        },
      });
      const resumeCtx = rt.makeCtx({ runId: resumeSpec.runId, remoteSecretsPath: toSlashPath(rt.smokeSecrets) });
      const resumeScript = engine.buildSmokeTestScript?.(resumeSpec, resumeCtx) ?? '';
      const resumeRes = await rt.runSmokeBash(resumeScript, 'cuda-ok', {
        SMOKE_CAPTURE_JSON: toSlashPath(resumeCapture),
      });
      expect(resumeRes.status, resumeRes.stderr).toBe(0);
      expect(resumeRes.stdout).toContain('[+] STELAXIS_SMOKE_TEST_OK');
      expect(resumeRes.records).toHaveLength(1);
      expect(resumeRes.records[0]).toMatchObject({
        version: 1,
        kind: 'one_step_train',
        status: 'ok',
        runId: resumeSpec.runId,
        probeId: 'smoke-pos-resume-02',
        cuda: true,
        executedSteps: 1,
        startStep: 300,
        endStep: 301,
        peakVramGb: 7.25,
        peakVramSource: 'cuda_max_memory',
        savedCheckpoints: 0,
      });
      const capturedResume = JSON.parse(fs.readFileSync(resumeCapture, 'utf8')) as {
        env: Record<string, string>;
      };
      expect(capturedResume.env.STELAXIS_STEPS).toBe('301');
      expect(capturedResume.env.STELAXIS_SMOKE_RESUME_STEP).toBe('300');
      expect(fs.existsSync(rt.smokeSecrets), 'separate smoke_secrets.env cleaned up').toBe(false);
      rt.assertFormalPreserved('positive-resume');
    } finally {
      h.dispose();
    }
  }, 90_000);

  it('keeps buildLaunchScript original training path completely intact for arbitrary customLaunchTemplate and controlled-smoke templates', async () => {
    const rt = createOfflineRuntime('0033-launch-intact');
    const h = createHarness(rt.root);
    try {
      const engine = h.getEngine();
      const smokeMarker = path.join(rt.root, 'SMOKE_CMD_MUST_NOT_RUN_ON_LAUNCH.txt');
      const launchCapture = path.join(rt.root, 'launch-capture.json');
      const trainStub = path.join(rt.stubDir, 'launch_intact_stub.py');
      fs.writeFileSync(
        trainStub,
        [
          'import json, os, pathlib, sys',
          'out = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"])',
          'out.mkdir(parents=True, exist_ok=True)',
          'ckpt = out / f"{os.environ[\'STELAXIS_JOB_NAME\']}_final.safetensors"',
          'ckpt.write_bytes(b"FORMAL_LAUNCH_WEIGHTS_0033")',
          'capture = os.environ.get("LAUNCH_CAPTURE_JSON", "")',
          'if capture:',
          '    pathlib.Path(capture).write_text(json.dumps({',
          '        "argv": sys.argv[1:],',
          '        "env": {k: v for k, v in os.environ.items() if k.startswith("STELAXIS_")},',
          '    }, indent=2), encoding="utf-8")',
          'print("__STELAXIS_TELEMETRY__ " + json.dumps({"step": int(os.environ["STELAXIS_STEPS"]), "totalSteps": int(os.environ["STELAXIS_STEPS"]), "loss": 0.05, "checkpointPath": str(ckpt).replace("\\\\", "/")}), flush=True)',
          '',
        ].join('\n'),
        'utf8',
      );

      // 1. Arbitrary customLaunchTemplate (which returns unsupported on smoke) runs original launch path losslessly
      const arbSpec = makeSpec({
        runId: rt.runCtx.runId,
        jobName: 'arbitrary-launch-job',
        steps: 500,
        saveEvery: 125,
        extraConfig: {
          customLaunchTemplate: `python3 ${shQuote(toSlashPath(trainStub))} --steps {{STEPS}} --out {{OUTPUT_DIR}}`,
        },
      });
      const arbLaunch = engine.buildLaunchScript(arbSpec, rt.runCtx);
      expect(arbLaunch).not.toContain('STELAXIS_SMOKE_MODE');
      expect(arbLaunch).not.toContain('.stelaxis_smoke_');
      const arbRes = await rt.runLaunchScript(arbLaunch, { LAUNCH_CAPTURE_JSON: toSlashPath(launchCapture) });
      expect(arbRes.status, arbRes.stderr).toBe(0);
      expect(arbRes.exitFile).toBe('0');
      const arbCaptured = JSON.parse(fs.readFileSync(launchCapture, 'utf8')) as {
        env: Record<string, string>;
        argv: string[];
      };
      expect(arbCaptured.env.STELAXIS_OUTPUT_DIR).toBe(rt.runCtx.remoteOutputDir);
      expect(arbCaptured.env.STELAXIS_STEPS).toBe('500');
      expect(arbCaptured.env.STELAXIS_SAVE_EVERY).toBe('125');
      expect(arbCaptured.env.STELAXIS_SMOKE_MODE).toBeUndefined();
      expect(arbCaptured.env.STELAXIS_GRACEFUL_STOP_FILE).toBe(resolveGracefulStopFile(rt.runCtx));
      expect(fs.readFileSync(path.join(rt.outputDir, 'arbitrary-launch-job_final.safetensors'), 'utf8')).toBe(
        'FORMAL_LAUNCH_WEIGHTS_0033',
      );
      const arbEvents = rt.parseTelemetryEvents(arbRes.stdout);
      expect(arbEvents.some((ev) => ev.step === 500 && Boolean(ev.checkpointPath))).toBe(true);

      // 2. Controlled-smoke template executes launchCommand (NOT smokeCommand) on buildLaunchScript
      const createRes = await h.callRoute('POST', '/templates', {
        body: {
          id: 'ctrl-launch-intact-tpl',
          name: 'Controlled Launch Intact',
          framework: 'pytorch',
          installScript: 'echo ok',
          launchCommand: `python3 ${shQuote(toSlashPath(trainStub))} --mode full --steps {{STEPS}}`,
          supportsOneStepSmoke: true,
          smokeCommand: `echo WRONG_SMOKE_RAN > ${shQuote(toSlashPath(smokeMarker))}`,
        },
      });
      expect(createRes.status).toBe(200);

      const ctrlLaunchCapture = path.join(rt.root, 'ctrl-launch-capture.json');
      const ctrlSpec = makeSpec({
        runId: rt.runCtx.runId,
        jobName: 'ctrl-full-job',
        steps: 800,
        saveEvery: 200,
        extraConfig: { templateId: 'ctrl-launch-intact-tpl' },
      });
      const ctrlLaunch = engine.buildLaunchScript(ctrlSpec, rt.runCtx);
      const ctrlRes = await rt.runLaunchScript(ctrlLaunch, { LAUNCH_CAPTURE_JSON: toSlashPath(ctrlLaunchCapture) });
      expect(ctrlRes.status, ctrlRes.stderr).toBe(0);
      expect(fs.existsSync(smokeMarker), 'smokeCommand must not run during buildLaunchScript').toBe(false);
      const ctrlCaptured = JSON.parse(fs.readFileSync(ctrlLaunchCapture, 'utf8')) as {
        env: Record<string, string>;
        argv: string[];
      };
      expect(ctrlCaptured.argv).toEqual(['--mode', 'full', '--steps', '800']);
      expect(ctrlCaptured.env.STELAXIS_OUTPUT_DIR).toBe(rt.runCtx.remoteOutputDir);
      expect(ctrlCaptured.env.STELAXIS_STEPS).toBe('800');
      expect(ctrlCaptured.env.STELAXIS_SMOKE_MODE).toBeUndefined();
      expect(fs.readFileSync(path.join(rt.outputDir, 'ctrl-full-job_final.safetensors'), 'utf8')).toBe(
        'FORMAL_LAUNCH_WEIGHTS_0033',
      );
    } finally {
      h.dispose();
    }
  }, 60_000);
});
