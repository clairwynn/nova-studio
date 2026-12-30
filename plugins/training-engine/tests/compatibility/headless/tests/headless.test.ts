import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import {
  estimateModelProfileVram,
  estimateVramFromRule,
  ModelProfileSchema,
  VRAM_CUDA_BASELINE_GB,
  type ModelProfile,
  type PluginContext,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginRouteDefinition,
  type RemoteTrainContext,
  type TrainingEngine,
  type TrainJobSpec,
} from '@stelaxis/plugin-sdk';
import {
  buildGracefulStopScriptText,
  buildLaunchScriptText,
  buildSmokeTestScriptText,
  extractResumeStepHint,
  HEADLESS_ENGINE_ID,
  INTERNAL_SMOKE_PROBE_ID_KEY,
  isMainSecretsPath,
  resolveSmokeProbeId,
  SMOKE_RESULT_PREFIX,
} from '../src/scriptBuilder.js';
import plugin, {
  applyAutoFixSafely,
  buildHeadlessYamlConfig,
  BUILTIN_PROFILES,
  BUILTIN_RECIPES,
  compileProfileConfig,
  createProfileStore,
  evaluateVramAndConflicts,
  parseHeadlessProgressLine,
  parseHeadlessTelemetryLine,
  profileToTrainingRecipe,
  toVramEstimateConfig,
  validateGitRef,
  validateRepoUrl,
} from '../src/server.js';

const MANIFEST_PATH = path.resolve(import.meta.dirname, '..', 'fixture.json');
const MANIFEST = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as PluginManifest;
const TMP_PREFIX = 'stelaxis-p06-test-';

const BASE_RUN_CTX: RemoteTrainContext = {
  runId: 'r1',
  remoteRunDir: '/content/runs/r1',
  remoteDatasetDir: '/content/runs/r1/dataset',
  remoteOutputDir: '/content/runs/r1/output',
  remoteSecretsPath: '/content/runs/r1/secrets.env',
};

function makeSpec(overrides: Partial<TrainJobSpec> = {}): TrainJobSpec {
  return {
    runId: 'r1',
    jobName: 'j1',
    engineId: 'stelaxis.engine-headless-lora',
    recipeId: 'anima',
    datasetId: 'ds1',
    datasetName: 'ds1',
    datasetRemotePath: '/content/ds',
    triggerWord: 'sks_char',
    steps: 1000,
    learningRate: 0.0001,
    loraRank: 32,
    batchSize: 1,
    gradAccum: 4,
    saveEvery: 250,
    resolution: 1024,
    disableSampling: true,
    cacheTextEmbeddings: false,
    extraConfig: {},
    ...overrides,
  };
}

function makeCustomProfile(id = 'custom-hunyuan-dit'): ModelProfile {
  const base = BUILTIN_PROFILES.find((p) => p.id === 'dit_generic')!;
  return ModelProfileSchema.parse({
    ...structuredClone(base),
    id,
    name: 'Custom Hunyuan DiT',
    isBuiltin: false,
    assets: [
      {
        role: 'transformer',
        sourceType: 'huggingface',
        repoOrUrl: 'example-org/hunyuan-dit',
        revision: 'main',
        requiresAuth: false,
      },
      {
        role: 'vae',
        sourceType: 'huggingface',
        repoOrUrl: 'example-org/hunyuan-vae',
        revision: 'main',
        requiresAuth: false,
      },
    ],
  });
}

function createFakeContext(settings: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const store: Record<string, unknown> = { ...settings };
  const routes = new Map<string, PluginRouteDefinition>();
  const diagnosticProviders: (() => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[])[] = [];
  let engine: TrainingEngine | null = null;

  const ctx = {
    pluginId: MANIFEST.id,
    manifest: MANIFEST,
    rootDir: path.resolve(import.meta.dirname, '..'),
    dataDir,
    appDataRoot: root,
    logger: { info() {}, warn() {}, error() {} },
    events: { emit() {}, on: () => ({ dispose() {} }) },
    settings: {
      getAll: () => ({ ...store }),
      get: <T,>(k: string, fb: T): T => (k in store ? (store[k] as T) : fb),
      set: (k: string, v: unknown) => {
        store[k] = v;
      },
      getCore: <T,>(_k: string, fb: T): T => fb,
    },
    registry: {
      registerComputeProvider: () => ({ dispose() {} }),
      getComputeProvider: () => null,
      listComputeProviders: () => [],
      registerTrainingEngine(e: TrainingEngine) {
        engine = e;
        return {
          dispose() {
            engine = null;
          },
        };
      },
      getTrainingEngine: () => engine,
      listTrainingEngines: () => (engine ? [engine] : []),
      registerDatasetProvider: () => ({ dispose() {} }),
      getDatasetProvider: () => null,
      listDatasetProviders: () => [],
      registerStorageProvider: () => ({ dispose() {} }),
      getStorageProvider: () => null,
      listStorageProviders: () => [],
      registerWorkflowPort: () => ({ dispose() {} }),
      getWorkflowPort: () => null,
      listWorkflowPorts: () => [],
    },
    runs: {},
    subscriptions: [],
    registerRoute(route: PluginRouteDefinition) {
      routes.set(`${route.method} ${route.path}`, route);
      return {
        dispose() {
          routes.delete(`${route.method} ${route.path}`);
        },
      };
    },
    registerInterval: () => ({ dispose() {} }),
    registerDiagnostic(fn: () => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[]) {
      diagnosticProviders.push(fn);
      return {
        dispose() {
          const idx = diagnosticProviders.indexOf(fn);
          if (idx >= 0) diagnosticProviders.splice(idx, 1);
        },
      };
    },
  } as unknown as PluginContext;

  const invokeRoute = async (
    method: string,
    routePath: string,
    body?: unknown,
    params: Record<string, string> = {},
  ) => {
    const route = routes.get(`${method} ${routePath}`);
    if (!route) throw new Error(`Route not registered: ${method} ${routePath}`);
    const res = await route.handler({
      method,
      path: routePath,
      query: {},
      params,
      body,
      headers: {},
      rawRequest: {},
      rawReply: {},
      signal: new AbortController().signal,
    });
    return { status: res.status ?? 200, body: res.body as Record<string, unknown> };
  };

  const runDiagnostics = async (): Promise<PluginDiagnosticItem[]> => {
    const items: PluginDiagnosticItem[] = [];
    for (const fn of diagnosticProviders) {
      items.push(...(await fn()));
    }
    return items;
  };

  return {
    root,
    dataDir,
    ctx,
    getEngine: () => engine!,
    invokeRoute,
    runDiagnostics,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

let preTmpDirs = new Set<string>();

beforeAll(() => {
  preTmpDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)));
});

afterAll(() => {
  const leaked = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX) && !preTmpDirs.has(n));
  expect(leaked).toEqual([]);
});

describe('engine-headless-lora invariants (preserved)', () => {
  it('provides Anima & MOSS-Image L4 reference recipes and parses tqdm progress without false positives', () => {
    const anima = BUILTIN_RECIPES.find((r) => r.modelArch === 'anima');
    const moss = BUILTIN_RECIPES.find((r) => r.modelArch === 'moss_image');
    expect(anima).toBeDefined();
    expect(moss?.defaultConfig.cacheTextEmbeddings).toBe(true);

    const parsed = parseHeadlessProgressLine('106/2000 [13:12<3:55:00, 7.47s/it, loss: 0.1425]');
    expect(parsed?.step).toBe(106);
    expect(parsed?.totalSteps).toBe(2000);
    expect(parsed?.loss).toBeCloseTo(0.1425);
    expect(parsed?.speedText).toBe('7.47s/it');

    expect(parseHeadlessProgressLine('2026/12/20 INFO Loading weights...')).toBeNull();
    expect(parseHeadlessProgressLine('Fetching shard 1/4 from HuggingFace')).toBeNull();
  });

  it('validates repoUrl and pinnedRef against protocol, SSRF, credentials & git flag injection', () => {
    expect(validateRepoUrl('https://github.com/ostris/ai-toolkit.git')).toBe(
      'https://github.com/ostris/ai-toolkit.git',
    );
    expect(validateRepoUrl('https://huggingface.co/org/repo.git')).toBe(
      'https://huggingface.co/org/repo.git',
    );
    for (const badUrl of [
      'file:///etc/passwd',
      'http://github.com/a/b.git',
      'ssh://git@github.com/a/b.git',
      'https://github.com/a/b;id',
      'https://github.com/a/$(id).git',
      'https://github.com/a/`id`.git',
      'https://github.com/a/b.git?x=1',
      'https://github.com/a/b.git#frag',
      'https://github.com/a/b%0a.git',
      'https://github.com/',
      'https://user:pass@github.com/a/b.git',
      'https://token@github.com/a/b.git',
      'https://127.0.0.1/internal.git',
      'https://localhost/internal.git',
      'https://0.0.0.0/internal.git',
      'https://10.0.0.5/internal.git',
      'https://172.16.0.5/internal.git',
      'https://192.168.1.1/internal.git',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1/internal.git',
      'https://224.0.0.1/internal.git',
      'https://metadata.google.internal/computeMetadata',
      'https://nas.local/repo.git',
      'https://git.internal/repo.git',
      'https://intranet/repo.git',
      'https://[::1]/internal.git',
      'https://[::]/internal.git',
      'https://[::ffff:127.0.0.1]/internal.git',
      'https://[::ffff:169.254.169.254]/internal.git',
      'https://[fc00::1]/internal.git',
      'https://[fe80::1]/internal.git',
      'https://[64:ff9b::127.0.0.1]/internal.git',
    ]) {
      expect(() => validateRepoUrl(badUrl), `should reject ${badUrl}`).toThrow();
    }

    for (const okRef of ['main', 'v1.0.0', '5124595', 'release/2026.01']) {
      expect(validateGitRef(okRef)).toBe(okRef);
    }
    for (const badRef of [
      '--upload-pack=id',
      'main;id',
      'main|sh',
      '$(id)',
      '`id`',
      'a..b',
      'a//b',
      'bad.lock',
      'main@{0}',
      'branch/',
      'main\nid',
      '',
      'a'.repeat(129),
    ]) {
      expect(() => validateGitRef(badRef), `should reject ${JSON.stringify(badRef)}`).toThrow();
    }
  });

  it('rejects empty modelNameOrPath in buildHeadlessYamlConfig', () => {
    const anima = BUILTIN_RECIPES[0]!;
    expect(() =>
      buildHeadlessYamlConfig(
        makeSpec({ triggerWord: '', steps: 100, loraRank: 16, gradAccum: 1, saveEvery: 50, extraConfig: { modelNameOrPath: '   ' } }),
        anima,
        BASE_RUN_CTX,
      ),
    ).toThrow(/modelNameOrPath/);
  });
});

describe('ModelProfile v2 schema, hot-import & corruption guards', () => {
  it('validates all 5 built-in profiles, backfills defaults, and rejects 21 invalid vectors', () => {
    expect(BUILTIN_PROFILES).toHaveLength(5);
    expect(BUILTIN_PROFILES.map((p) => p.id).sort()).toEqual([
      'anima',
      'dit_generic',
      'flux1_dev',
      'moss_image',
      'sdxl_illustrious',
    ]);
    for (const raw of BUILTIN_PROFILES) {
      const parsed = ModelProfileSchema.safeParse(raw);
      expect(parsed.success, `builtin ${raw.id}`).toBe(true);
      if (parsed.success) {
        expect(parsed.data.schemaVersion).toBe(2);
        expect(parsed.data.isBuiltin).toBe(true);
        expect(parsed.data.assets.length).toBeGreaterThanOrEqual(1);
      }
    }

    const minimal = ModelProfileSchema.parse({
      id: 'minimal-test-profile',
      name: 'Minimal',
      family: 'dit_generic',
      engineAdapter: 'generic',
      assets: [{ role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'org/repo' }],
      vram: { baseModelGb: 10, quantizedModelGb: 6, minSupportedVramGb: 12, recommendedVramGb: 16 },
      capabilities: {},
      defaults: {},
    });
    expect(minimal.schemaVersion).toBe(2);
    expect(minimal.tags).toEqual([]);
    expect(minimal.isBuiltin).toBe(false);
    expect(minimal.outputFormat).toBe('safetensors');
    expect(minimal.defaults.resolution).toBe(1024);

    const makeInvalid = (mutate: (p: Record<string, unknown>) => void) => {
      const copy = structuredClone(BUILTIN_PROFILES[0]!) as unknown as Record<string, unknown>;
      mutate(copy);
      return copy;
    };
    const vectors: [string, Record<string, unknown>][] = [
      ['schemaVersion-1', makeInvalid((p) => { p.schemaVersion = 1; })],
      ['id-uppercase', makeInvalid((p) => { p.id = 'Bad_ID'; })],
      ['id-leading-dash', makeInvalid((p) => { p.id = '-bad-id'; })],
      ['id-too-short', makeInvalid((p) => { p.id = 'a'; })],
      ['id-too-long', makeInvalid((p) => { p.id = 'a'.repeat(65); })],
      ['name-empty', makeInvalid((p) => { p.name = ''; })],
      ['name-too-long', makeInvalid((p) => { p.name = 'x'.repeat(41); })],
      ['empty-assets', makeInvalid((p) => { p.assets = []; })],
      ['invalid-source-type', makeInvalid((p) => { (p.assets as Record<string, unknown>[])[0]!.sourceType = 'ftp'; })],
      ['bad-sha256-short', makeInvalid((p) => { (p.assets as Record<string, unknown>[])[0]!.sha256 = 'abcd'; })],
      ['bad-sha256-nonhex', makeInvalid((p) => { (p.assets as Record<string, unknown>[])[0]!.sha256 = 'z'.repeat(64); })],
      ['negative-base-vram', makeInvalid((p) => { (p.vram as Record<string, unknown>).baseModelGb = -1; })],
      ['zero-quantized-vram', makeInvalid((p) => { (p.vram as Record<string, unknown>).quantizedModelGb = 0; })],
      ['conflict-msg-over-60', makeInvalid((p) => { p.conflictRules = [{ id: 'c1', when: {}, severity: 'warning', message: '字'.repeat(61) }]; })],
      ['invalid-dtype', makeInvalid((p) => { (p.defaults as Record<string, unknown>).dtype = 'fp8'; })],
      ['steps-below-50', makeInvalid((p) => { (p.defaults as Record<string, unknown>).steps = 10; })],
      ['steps-above-50000', makeInvalid((p) => { (p.defaults as Record<string, unknown>).steps = 60000; })],
      ['rank-below-4', makeInvalid((p) => { (p.defaults as Record<string, unknown>).loraRank = 2; })],
      ['rank-above-256', makeInvalid((p) => { (p.defaults as Record<string, unknown>).loraRank = 512; })],
      ['batch-above-16', makeInvalid((p) => { (p.defaults as Record<string, unknown>).batchSize = 32; })],
      ['res-above-2048', makeInvalid((p) => { (p.defaults as Record<string, unknown>).resolution = 4096; })],
    ];
    expect(vectors).toHaveLength(21);
    for (const [label, payload] of vectors) {
      expect(ModelProfileSchema.safeParse(payload).success, `invalid [${label}]`).toBe(false);
    }
  });

  it('hot-imports, reloads, and deletes external profiles while preserving old versions on bad config or builtin collision', async () => {
    const h = createFakeContext();
    try {
      fs.writeFileSync(path.join(h.dataDir, 'custom-recipes.json'), '{broken-json', 'utf8');
      plugin.activate(h.ctx);
      const eng = h.getEngine();

      expect((await eng.listModelProfiles!()).length).toBe(5);
      expect((await eng.listRecipes()).length).toBe(5);

      const custom = makeCustomProfile('custom-hunyuan-dit');
      const importRes = await h.invokeRoute('POST', '/profiles/import', { profile: custom });
      expect(importRes.status).toBe(200);
      expect((await eng.listModelProfiles!()).map((p) => p.id)).toContain('custom-hunyuan-dit');
      expect((await eng.listRecipes()).map((r) => r.id)).toContain('custom-hunyuan-dit');

      const profileFile = path.join(h.dataDir, 'profiles', 'custom-hunyuan-dit.json');
      expect(fs.existsSync(profileFile)).toBe(true);
      expect(createProfileStore(h.dataDir).getProfile('custom-hunyuan-dit')?.name).toBe('Custom Hunyuan DiT');

      // Overwriting on-disk JSON with broken JSON or invalid schema must preserve last valid version
      fs.writeFileSync(profileFile, '{broken-json', 'utf8');
      expect((await eng.listModelProfiles!()).find((p) => p.id === 'custom-hunyuan-dit')?.name).toBe('Custom Hunyuan DiT');
      fs.writeFileSync(profileFile, JSON.stringify({ ...custom, schemaVersion: 1 }), 'utf8');
      expect((await eng.listModelProfiles!()).find((p) => p.id === 'custom-hunyuan-dit')?.name).toBe('Custom Hunyuan DiT');
      fs.writeFileSync(profileFile, JSON.stringify({ ...custom, id: 'wrong-stem' }), 'utf8');
      expect((await eng.listModelProfiles!()).find((p) => p.id === 'custom-hunyuan-dit')?.name).toBe('Custom Hunyuan DiT');

      // Built-in IDs and legacy aliases cannot be overwritten or deleted
      for (const reservedId of ['anima', 'moss_image', 'anima-l4-24g']) {
        const res = await h.invokeRoute('POST', '/profiles/import', { ...custom, id: reservedId });
        expect(res.status).toBe(400);
        const del = await h.invokeRoute('DELETE', '/profiles/:id', undefined, { id: reservedId });
        expect(del.status).toBe(400);
      }
      expect((await eng.listModelProfiles!()).find((p) => p.id === 'anima')?.isBuiltin).toBe(true);

      // Invalid import payload rejected without leaving temp or json files
      expect((await h.invokeRoute('POST', '/profiles/import', { ...custom, id: 'bad-one', assets: [] })).status).toBe(400);
      expect(fs.existsSync(path.join(h.dataDir, 'profiles', 'bad-one.json'))).toBe(false);

      // Delete custom profile and verify 404 on repeat
      const delOk = await h.invokeRoute('DELETE', '/profiles/:id', undefined, { id: 'custom-hunyuan-dit' });
      expect(delOk.status).toBe(200);
      expect(fs.existsSync(profileFile)).toBe(false);
      expect((await h.invokeRoute('DELETE', '/profiles/:id', undefined, { id: 'custom-hunyuan-dit' })).status).toBe(404);
      expect((await eng.listModelProfiles!()).length).toBe(5);

      // Legacy recipe import/delete compatibility (refuse overwrite while custom-recipes.json is corrupt, then recover cleanly)
      await expect(eng.importRecipe({ ...BUILTIN_RECIPES[0]! })).rejects.toThrow(/冲突/);
      const legacyFile = path.join(h.dataDir, 'custom-recipes.json');
      await expect(
        eng.importRecipe({ ...BUILTIN_RECIPES[0]!, id: 'custom-legacy-rec', name: 'Legacy Rec' }),
      ).rejects.toThrow();
      expect(fs.readFileSync(legacyFile, 'utf8')).toBe('{broken-json');
      fs.rmSync(legacyFile, { force: true });
      const importedRec = await eng.importRecipe({ ...BUILTIN_RECIPES[0]!, id: 'custom-legacy-rec', name: 'Legacy Rec' });
      expect(importedRec.isBuiltin).toBe(false);
      expect(await eng.deleteRecipe!('custom-legacy-rec')).toBe(true);
      expect(await eng.deleteRecipe!('nonexistent')).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe('Config compiler & resolvedAssetPaths priority', () => {
  it('prefers storage-cloud resolvedAssetPaths and falls back to HF repo ID when absent or unsafe', () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const sdxl = BUILTIN_PROFILES.find((p) => p.id === 'sdxl_illustrious')!;

    const withStorage = compileProfileConfig(
      anima,
      makeSpec({
        extraConfig: {
          resolvedAssetPaths: {
            transformer: '/content/models/anima/from-extra.safetensors',
            vae: '/content/models/anima/vae.safetensors',
            text_encoder: '/content/models/anima/te.safetensors',
            text_encoder_2: '/content/models/anima/te2.safetensors',
          },
        },
      }),
      BASE_RUN_CTX,
      { transformer: '/content/models/anima/override.safetensors' },
    );
    expect(withStorage.usedPreDownloadedAssets).toBe(true);
    expect(withStorage.modelPath).toBe('/content/models/anima/override.safetensors');
    const docPre = YAML.parse(withStorage.yaml) as { config: { process: { model: Record<string, unknown>; train: Record<string, unknown> }[] } };
    const modelPre = docPre.config.process[0]!.model;
    expect(modelPre.name_or_path).toBe('/content/models/anima/override.safetensors');
    expect(modelPre.vae_path).toBe('/content/models/anima/vae.safetensors');
    expect(modelPre.text_encoder_path).toBe('/content/models/anima/te.safetensors');
    expect(modelPre.text_encoder_2_path).toBe('/content/models/anima/te2.safetensors');
    expect(modelPre.engine_adapter).toBe('ai-toolkit-anima');
    expect(docPre.config.process[0]!.train.noise_scheduler).toBe('flowmatch');

    // No storage-cloud & unsafe paths -> fallback to HF repo ID
    const withoutStorage = compileProfileConfig(
      anima,
      makeSpec({
        extraConfig: {
          resolvedAssetPaths: {
            transformer: '../escape.safetensors',
            vae: 'C:\\Windows\\evil.safetensors',
          },
        },
      }),
      BASE_RUN_CTX,
    );
    expect(withoutStorage.usedPreDownloadedAssets).toBe(false);
    expect(withoutStorage.modelPath).toBe('circlestone-labs/Anima');
    expect(withoutStorage.resolvedAssets.transformer).toBe('circlestone-labs/Anima');
    const docFallback = YAML.parse(withoutStorage.yaml) as { config: { process: { model: Record<string, unknown> }[] } };
    expect(docFallback.config.process[0]!.model.name_or_path).toBe('circlestone-labs/Anima');
    expect(docFallback.config.process[0]!.model.vae_path).toBeUndefined();

    // SDXL capability enforcement (reject unsupported quantize & TE cache requests; valid none/default enforces no quantize, no TE cache, ddpm)
    expect(() =>
      compileProfileConfig(
        sdxl,
        makeSpec({ recipeId: 'sdxl_illustrious', cacheTextEmbeddings: false, extraConfig: { quantize: true, quantizeMode: 'qfloat8' } }),
        BASE_RUN_CTX,
      ),
    ).toThrow(/量化|quantiz/i);
    expect(() =>
      compileProfileConfig(
        sdxl,
        makeSpec({ recipeId: 'sdxl_illustrious', cacheTextEmbeddings: true, extraConfig: {} }),
        BASE_RUN_CTX,
      ),
    ).toThrow(/不支持文本编码器缓存|cacheTextEmbeddings/);
    const sdxlCompiled = compileProfileConfig(
      sdxl,
      makeSpec({ recipeId: 'sdxl_illustrious', cacheTextEmbeddings: false, extraConfig: {} }),
      BASE_RUN_CTX,
    );
    const sdxlDoc = YAML.parse(sdxlCompiled.yaml) as { config: { process: { model: Record<string, unknown>; train: Record<string, unknown> }[] } };
    expect(sdxlDoc.config.process[0]!.model.quantize).toBe(false);
    expect(sdxlDoc.config.process[0]!.model.qtype).toBe('none');
    expect(sdxlDoc.config.process[0]!.train.cache_text_embeddings).toBe(false);
    expect(sdxlDoc.config.process[0]!.train.noise_scheduler).toBe('ddpm');

    // Legacy alias works through engine.buildJobFiles
    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const files = h.getEngine().buildJobFiles(makeSpec({ recipeId: 'moss-image-l4-24g' }), BASE_RUN_CTX);
      expect(files).toHaveLength(1);
      expect(files[0]!.remotePath).toBe('/content/runs/r1/job_config.yaml');
      expect(files[0]!.mode).toBe('0644');
      expect(files[0]!.content).toContain('OpenMOSS-Team/MOSS-Image');
      expect(() => h.getEngine().buildJobFiles(makeSpec({ recipeId: 'does-not-exist' }), BASE_RUN_CTX)).toThrow();
    } finally {
      h.cleanup();
    }
  });
});

describe('VRAM estimation, gpuVramGb - 1.0 conflicts & autoFixPatch', () => {
  it('matches Phase 06 formula, scaling, capability degradation, and NaN/Infinity clamping', () => {
    expect(VRAM_CUDA_BASELINE_GB).toBe(1.2);
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const moss = BUILTIN_PROFILES.find((p) => p.id === 'moss_image')!;
    const sdxl = BUILTIN_PROFILES.find((p) => p.id === 'sdxl_illustrious')!;

    // 10.5 + 2.5*1*1 + 0.6*1 + 1.2 = 14.8
    const est = estimateModelProfileVram(anima, { quantizeMode: 'qfloat8', cacheTextEmbeddings: false, batchSize: 1, resolution: 1024, loraRank: 32 });
    expect(est.totalGb).toBe(14.8);
    expect(evaluateVramAndConflicts(anima, { qtype: 'none' }).estimate.modelGb).toBe(18.0);
    expect(estimateModelProfileVram(sdxl, { quantize: true, quantizeMode: 'qfloat8', cacheTextEmbeddings: true })).toMatchObject({
      modelGb: 9.0,
      teOffloadSavingGb: 0,
    });
    const mossOff = estimateModelProfileVram(moss, { cacheTextEmbeddings: false });
    const mossOn = estimateModelProfileVram(moss, { cacheTextEmbeddings: true });
    expect(Math.round((mossOff.totalGb - mossOn.totalGb) * 1000) / 1000).toBe(5.5);

    expect(estimateModelProfileVram(anima, { resolution: 512 }).batchActivationGb).toBe(0.625);
    expect(estimateModelProfileVram(anima, { resolution: 2048 }).batchActivationGb).toBe(10);
    expect(estimateModelProfileVram(anima, { batchSize: 4 }).batchActivationGb).toBe(10);
    expect(estimateModelProfileVram(anima, { loraRank: 128 }).loraOverheadGb).toBe(2.4);

    const safe = estimateVramFromRule({
      vram: { baseModelGb: 5, quantizedModelGb: 3, teOffloadSavingGb: 99, perBatch1024Gb: 1, rank32OverheadGb: 0.5, minSupportedVramGb: 4, recommendedVramGb: 8 },
      quantize: true,
      cacheTextEmbeddings: true,
      batchSize: Number.NaN,
      resolution: -512,
      loraRank: Number.POSITIVE_INFINITY,
    });
    expect(safe.totalGb).toBe(0);
  });

  it('enforces gpuVramGb - 1.0 margin, converges autoFixPatch idempotently, and blocks cycles & prototype pollution', async () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const moss = BUILTIN_PROFILES.find((p) => p.id === 'moss_image')!;

    // Boundary (>= minSupportedVramGb=16): Anima batchSize=2 totalGb = 17.3
    const animaBatch2 = { ...anima.defaults, batchSize: 2 };
    expect(evaluateVramAndConflicts(anima, animaBatch2, 18.3).conflicts).toHaveLength(0);
    expect(evaluateVramAndConflicts(anima, animaBatch2, 18.0).conflicts.find((c) => c.id === 'vram-budget-exceeded')?.severity).toBe('warning');
    const overErr = evaluateVramAndConflicts(anima, animaBatch2, 16.5).conflicts.find((c) => c.id === 'vram-budget-exceeded');
    expect(overErr?.severity).toBe('error');
    expect(overErr?.autoFixPatch).toEqual({ cacheTextEmbeddings: true });

    // MOSS-Image missing TE cache auto-fix preserves user fields and is idempotent
    const initial = { ...moss.defaults, cacheTextEmbeddings: false, jobName: 'keep-job', triggerWord: 'sks', datasetId: 'ds-1' };
    const before = evaluateVramAndConflicts(moss, initial, 22.5);
    expect(before.conflicts.some((c) => c.id === 'moss-te-cache-required' && c.severity === 'error')).toBe(true);
    const fixed = applyAutoFixSafely(moss, initial, 22.5);
    expect(fixed.converged).toBe(true);
    expect(fixed.config.cacheTextEmbeddings).toBe(true);
    expect(fixed.config.jobName).toBe('keep-job');
    expect(fixed.config.triggerWord).toBe('sks');
    expect(fixed.config.datasetId).toBe('ds-1');
    const rerun = applyAutoFixSafely(moss, fixed.config, 22.5);
    expect(rerun.appliedPasses).toBe(0);

    // Cyclic rules terminate and ignore __proto__/protected keys
    const malicious = ModelProfileSchema.parse({
      ...structuredClone(anima),
      conflictRules: [
        { id: 'flip-a', when: { mode: 'a' }, severity: 'warning', message: 'a to b', autoFixPatch: JSON.parse('{"mode":"b","__proto__":{"polluted":true},"jobName":"hacked","runId":"evil"}') },
        { id: 'flip-b', when: { mode: 'b' }, severity: 'warning', message: 'b to a', autoFixPatch: { mode: 'a' } },
      ],
    });
    const cycleRes = applyAutoFixSafely(malicious, { ...malicious.defaults, mode: 'a', jobName: 'safe-job' }, 48, { maxPasses: 3 });
    expect(cycleRes.appliedPasses).toBe(3);
    expect(cycleRes.hitPassLimit).toBe(true);
    expect(cycleRes.config.jobName).toBe('safe-job');
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

    // REST /vram-estimate + engine.estimateVramGb
    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      expect(h.getEngine().estimateVramGb!(anima, { ...anima.defaults })).toBe(14.8);
      const restOk = await h.invokeRoute('POST', '/vram-estimate', { profileId: 'moss_image', config: initial, gpuVramGb: 22.5, applyAutoFix: true });
      expect(restOk.status).toBe(200);
      expect((restOk.body.autoFix as { converged: boolean }).converged).toBe(true);
      expect((await h.invokeRoute('POST', '/vram-estimate', { profileId: 'missing' })).status).toBe(404);
      expect((await h.invokeRoute('POST', '/vram-estimate', { profile: { bad: true } })).status).toBe(400);
    } finally {
      h.cleanup();
    }
  });
});

describe('Telemetry parser, scripts & lastKnownGoodRef rollback', () => {
  it('extracts loss, lr, vram, checkpoint, sample, OOM and filters noise', () => {
    const rich = parseHeadlessTelemetryLine(
      '\u001b[32m250/2000 [04:10<29:00, 1.00s/it, avr_loss: 1.25e-2, lr=1e-4, VRAM: 18.4GB]\u001b[0m',
    );
    expect(rich).toEqual({ step: 250, totalSteps: 2000, loss: 0.0125, lr: 0.0001, vramUsedGb: 18.4, speedText: '1.00s/it' });
    expect(parseHeadlessTelemetryLine('gpu_mem=10240MiB')?.vramUsedGb).toBe(10);
    expect(parseHeadlessTelemetryLine('vramUsedGb=18.4')?.vramUsedGb).toBe(18.4);
    expect(parseHeadlessTelemetryLine('Saved checkpoint to /content/runs/r1/output/step_250.safetensors')?.checkpointPath).toBe('/content/runs/r1/output/step_250.safetensors');
    expect(parseHeadlessTelemetryLine('Saved sample image /content/runs/r1/output/sample_001.png')?.samplePath).toBe('/content/runs/r1/output/sample_001.png');
    expect(parseHeadlessTelemetryLine('torch.cuda.OutOfMemoryError: CUDA out of memory.')?.oomDetected).toBe(true);
    expect(parseHeadlessTelemetryLine('RuntimeError: CUDNN_STATUS_ALLOC_FAILED')?.oomDetected).toBe(true);
    expect(parseHeadlessTelemetryLine('Process killed by OOM killer')?.oomDetected).toBe(true);

    // Noise filtering and progress-vs-telemetry separation
    expect(parseHeadlessTelemetryLine('2026/12/20 INFO Loading weights...')).toBeNull();
    expect(parseHeadlessTelemetryLine('Fetching shard 1/4 from HuggingFace')).toBeNull();
    expect(parseHeadlessTelemetryLine('Loading checkpoint shards: 1/4')).toBeNull();
    expect(parseHeadlessTelemetryLine('   ')).toBeNull();
    expect(parseHeadlessProgressLine('CUDA OOM detected')).toBeNull();
    expect(parseHeadlessProgressLine('Saved checkpoint /content/out/a.safetensors')).toBeNull();
    expect(parseHeadlessTelemetryLine('x'.repeat(10_000))).toBeNull();
    expect(parseHeadlessTelemetryLine('x'.repeat(300_000))).toBeNull();
    expect(parseHeadlessTelemetryLine(`${'a'.repeat(65_515)} step 10/100 loss=0.31 ${'b'.repeat(70_000)}`)).toEqual({
      step: 10,
      totalSteps: 100,
      loss: 0.31,
    });
    expect(parseHeadlessTelemetryLine(`${'x'.repeat(270_000)} step 20/100 loss=0.22`)).toEqual({
      step: 20,
      totalSteps: 100,
      loss: 0.22,
    });
    expect(parseHeadlessTelemetryLine(`loss=0.99 ${'x'.repeat(270_000)}`)).toBeNull();
  });

  it('builds safe install/launch/smoke/graceful-stop/sample scripts and persists lastKnownGoodRef rollback', async () => {
    const h = createFakeContext({ pinnedRef: '5124595' });
    try {
      plugin.activate(h.ctx);
      const eng = h.getEngine();

      const install = eng.buildInstallScript(BASE_RUN_CTX);
      expect(install).toContain("git remote set-url origin 'https://github.com/ostris/ai-toolkit.git'");
      expect(install).toContain("git fetch --depth 1 origin '5124595'");
      expect(install).toContain('STELAXIS_INSTALL_REF_FAILED');
      expect(install).toMatch(/last_known_good="?['"]?5124595['"]?/);

      const launch = eng.buildLaunchScript(makeSpec(), BASE_RUN_CTX);
      expect(launch).toContain('chmod 600');
      expect(launch).toContain('trap cleanup EXIT');
      expect(launch).toContain('rm -f');
      expect(launch).toContain('/content/.stelaxis_graceful_stop');

      const smoke = eng.buildSmokeTestScript!(makeSpec({ jobName: "job's test" }), BASE_RUN_CTX);
      expect(smoke).toContain('chmod 600');
      expect(smoke).toContain('trap cleanup EXIT INT TERM');
      expect(smoke).toContain('torch.cuda.is_available()');
      expect(smoke).not.toContain("['steps'] = 2");
      expect(smoke).not.toContain("['save_every'] = 2");
      expect(smoke).not.toContain('total_memory');
      expect(smoke).toContain('"steps": 1');
      expect(smoke).not.toContain('else expected_steps');
      expect(smoke).toContain('_stelaxis_install_smoke_hooks');
      expect(smoke).toContain('test -s "$SMOKE_RESULT"');
      expect(smoke).toContain('"disable_sampling": True');
      expect(smoke).toContain('"save_every": 1000000');
      expect(smoke).toContain('"max_step_saves_to_keep": 0');
      expect(smoke).toContain('"save_final": False');
      expect(smoke).toContain('"save_on_exit": False');
      expect(smoke).toContain('__stelaxis_smoke__');
      expect(smoke).toContain('.stelaxis_smoke_');
      expect(smoke).toContain('torch.cuda.reset_peak_memory_stats(0)');
      expect(smoke).toContain('"peakVramSource": "cuda_max_memory"');
      expect(smoke).toContain(SMOKE_RESULT_PREFIX);
      expect(smoke).toContain('STELAXIS_SMOKE_TEST_OK');
      expect(smoke).toContain("'job'\\''s test'");

      const stop = eng.buildGracefulStopScript!({ ...BASE_RUN_CTX, runId: "r1';id" });
      expect(stop).toContain('ignoreCancel: true');
      expect(stop).toContain('/content/.stelaxis_graceful_stop');
      expect(stop).toContain('kill -USR1');
      expect(stop).toContain('seq 1 90');
      expect(stop).toContain('kill -TERM');
      expect(stop).toContain("'r1'\\'';id'");

      const sample = eng.buildOnDemandSampleScript!(BASE_RUN_CTX, "cat'; rm -rf /");
      expect(sample).toContain("STELAXIS_SAMPLE_PROMPT='cat'\\''; rm -rf /'");
      expect(sample).toContain('STELAXIS_SAMPLE_REQUESTED');

      // Pin validation & rollback lifecycle
      expect((await h.invokeRoute('POST', '/pin-ref', { ref: '   ' })).status).toBe(400);
      expect((await h.invokeRoute('POST', '/pin-ref', { ref: 'main; id' })).status).toBe(400);
      expect((await eng.getVersionInfo()).pinnedRef).toBe('5124595');
      expect((await eng.getVersionInfo()).mode).toBe('pinned');

      expect((await h.invokeRoute('POST', '/pin-ref', { ref: 'deadbeef' })).status).toBe(200);
      const failRes = await h.invokeRoute('POST', '/install-result', { ok: false, ref: 'deadbeef', error: 'fetch failed' });
      expect(failRes.status).toBe(200);
      expect(failRes.body.lastKnownGoodRef).toBe('5124595');
      expect(failRes.body.lastInstallFailed).toBe(true);
      expect(fs.existsSync(path.join(h.dataDir, 'version-state.json'))).toBe(true);

      const rb = await h.invokeRoute('POST', '/rollback-ref');
      expect(rb.status).toBe(200);
      expect(rb.body.rolledBack).toBe(true);
      expect(rb.body.activeRef).toBe('5124595');
      expect((await eng.getVersionInfo()).pinnedRef).toBe('5124595');
      expect((await h.invokeRoute('POST', '/rollback-ref')).body.rolledBack).toBe(false);

      const okRes = await h.invokeRoute('POST', '/install-result', { ok: true, ref: 'main' });
      expect(okRes.status).toBe(200);
      expect(okRes.body.lastKnownGoodRef).toBe('main');
      expect((await h.invokeRoute('GET', '/version')).body.lastInstallFailed).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe('0022 regressions: quantize consistency & minSupportedVramGb gate', () => {
  it('keeps qtype and quantizeMode consistent across recipe defaults, VRAM estimate, and compiled YAML', () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const recipe = profileToTrainingRecipe(anima);

    for (const override of [
      { qtype: 'fp8' },
      { quantizeMode: 'fp8' },
    ]) {
      const extraConfig = { ...recipe.defaultConfig, ...override };
      const estimated = toVramEstimateConfig(anima, extraConfig);
      const compiled = compileProfileConfig(
        anima,
        makeSpec({ extraConfig }),
        BASE_RUN_CTX,
      );
      const doc = YAML.parse(compiled.yaml) as {
        config: { process: { model: Record<string, unknown> }[] };
      };
      expect(estimated.quantizeMode).toBe('fp8');
      expect(doc.config.process[0]!.model.quantize).toBe(true);
      expect(doc.config.process[0]!.model.qtype).toBe('fp8');
    }

    for (const override of [
      { qtype: 'none' },
      { quantizeMode: 'none' },
    ]) {
      const extraConfig = { ...recipe.defaultConfig, ...override };
      const estimated = toVramEstimateConfig(anima, extraConfig);
      const evalRes = evaluateVramAndConflicts(anima, extraConfig, 24);
      const compiled = compileProfileConfig(
        anima,
        makeSpec({ extraConfig }),
        BASE_RUN_CTX,
      );
      const doc = YAML.parse(compiled.yaml) as {
        config: { process: { model: Record<string, unknown> }[] };
      };
      expect(estimated.quantizeMode).toBe('none');
      expect(evalRes.estimate.modelGb).toBe(18.0);
      expect(doc.config.process[0]!.model.quantize).toBe(false);
      expect(doc.config.process[0]!.model.qtype).toBe('none');
    }
  });

  it('rejects unsupported or conflicting quantization selections instead of silently falling back', async () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const sdxl = BUILTIN_PROFILES.find((p) => p.id === 'sdxl_illustrious')!;
    const animaRecipe = profileToTrainingRecipe(anima);

    for (const badConfig of [
      { ...animaRecipe.defaultConfig, qtype: 'int4' },
      { ...animaRecipe.defaultConfig, quantizeMode: 'int4' },
      { qtype: 'fp8', quantizeMode: 'none' },
      { ...animaRecipe.defaultConfig, qtype: '' },
    ]) {
      expect(() =>
        compileProfileConfig(anima, makeSpec({ extraConfig: badConfig }), BASE_RUN_CTX),
      ).toThrow();
      expect(() => toVramEstimateConfig(anima, badConfig)).toThrow();
    }

    expect(() =>
      compileProfileConfig(sdxl, makeSpec({ recipeId: 'sdxl_illustrious', extraConfig: { qtype: 'fp8' } }), BASE_RUN_CTX),
    ).toThrow();
    expect(() =>
      toVramEstimateConfig(sdxl, { quantize: true, quantizeMode: 'qfloat8' }),
    ).toThrow();

    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const res = await h.invokeRoute('POST', '/vram-estimate', {
        profileId: 'anima',
        config: { qtype: 'int4' },
        gpuVramGb: 24,
      });
      expect(res.status).toBe(400);
    } finally {
      h.cleanup();
    }
  });

  it('refuses converged=true below minSupportedVramGb (Anima 12GB) and converges normally at 16GB', () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;

    const lowEval = evaluateVramAndConflicts(anima, {}, 12);
    expect(lowEval.conflicts.some((c) => c.severity === 'error')).toBe(true);
    const lowFix = applyAutoFixSafely(anima, {}, 12);
    expect(lowFix.converged).toBe(false);
    expect(lowFix.conflicts.some((c) => c.severity === 'error')).toBe(true);
    expect(lowFix.appliedPasses).toBe(0);

    const ok16 = applyAutoFixSafely(anima, { ...anima.defaults }, 16);
    expect(ok16.converged).toBe(true);
    expect(ok16.conflicts.some((c) => c.severity === 'error')).toBe(false);

    const batch2At16 = applyAutoFixSafely(anima, { ...anima.defaults, batchSize: 2 }, 16);
    expect(batch2At16.converged).toBe(true);
    expect(batch2At16.conflicts.some((c) => c.severity === 'error')).toBe(false);
  });

  it('preserves all 5 built-in recipes and external hot-imported profile consistency', async () => {
    expect(BUILTIN_PROFILES).toHaveLength(5);
    for (const profile of BUILTIN_PROFILES) {
      const recipe = profileToTrainingRecipe(profile);
      const est = toVramEstimateConfig(profile, recipe.defaultConfig);
      const compiled = compileProfileConfig(
        profile,
        makeSpec({ recipeId: profile.id, extraConfig: recipe.defaultConfig }),
        BASE_RUN_CTX,
      );
      const doc = YAML.parse(compiled.yaml) as {
        config: { process: { model: Record<string, unknown> }[] };
      };
      expect(est.quantizeMode).toBe(profile.defaults.quantizeMode);
      expect(doc.config.process[0]!.model.qtype).toBe(profile.defaults.quantizeMode);
    }

    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const custom = makeCustomProfile('custom-fp8-check');
      const imp = await h.invokeRoute('POST', '/profiles/import', { profile: custom });
      expect(imp.status).toBe(200);
      const eng = h.getEngine();
      const loaded = (await eng.listModelProfiles!()).find((p) => p.id === 'custom-fp8-check')!;
      const loadedRecipe = (await eng.listRecipes()).find((r) => r.id === 'custom-fp8-check')!;
      const extraConfig = { ...loadedRecipe.defaultConfig, qtype: 'fp8' };
      expect(toVramEstimateConfig(loaded, extraConfig).quantizeMode).toBe('fp8');
      const files = eng.buildJobFiles(makeSpec({ recipeId: 'custom-fp8-check', extraConfig }), BASE_RUN_CTX);
      const doc = YAML.parse(files[0]!.content) as {
        config: { process: { model: Record<string, unknown> }[] };
      };
      expect(doc.config.process[0]!.model.qtype).toBe('fp8');
      expect((await h.invokeRoute('DELETE', '/profiles/:id', undefined, { id: 'custom-fp8-check' })).status).toBe(200);
    } finally {
      h.cleanup();
    }
  });
});

describe('0023 regressions: atomic import validation & corrupt profile isolation', () => {
  it('rejects invalid same-ID profile import before writing disk or mutating cache and preserves 6 recipes across restart', async () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const good: ModelProfile = { ...structuredClone(anima), id: 'external-model', isBuiltin: false };
    const bad: ModelProfile = structuredClone(good);
    bad.defaults.quantizeMode = 'unsupported';

    // Direct ProfileStore path (mirrors outputs/checks-0023/P06/verify.cjs)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const store = createProfileStore(tmp);
      expect(store.listRecipes()).toHaveLength(5);

      store.importProfile(good);
      expect(store.listRecipes()).toHaveLength(6);

      const profilePath = path.join(tmp, 'profiles', 'external-model.json');
      const beforeDiskRaw = fs.readFileSync(profilePath, 'utf8');

      expect(() => store.importProfile(bad)).toThrow(/quantiz|量化|unsupported/i);
      expect(fs.readFileSync(profilePath, 'utf8')).toBe(beforeDiskRaw);
      expect(fs.readdirSync(path.join(tmp, 'profiles')).filter((n) => n.endsWith('.tmp'))).toEqual([]);

      const afterReject = store.listRecipes();
      expect(afterReject).toHaveLength(6);
      expect(afterReject.find((r) => r.id === 'external-model')?.defaultConfig.quantizeMode).toBe(
        good.defaults.quantizeMode,
      );
      expect(store.getProfile('external-model')?.defaults.quantizeMode).toBe(good.defaults.quantizeMode);

      // Restart store from disk: still lists all 6 recipes intact
      const restarted = createProfileStore(tmp);
      const restartedRecipes = restarted.listRecipes();
      expect(restartedRecipes).toHaveLength(6);
      expect(restartedRecipes.find((r) => r.id === 'external-model')?.defaultConfig.quantizeMode).toBe(
        good.defaults.quantizeMode,
      );

      // Brand-new invalid profile ID must also be rejected without creating a file on disk
      const badNew: ModelProfile = { ...structuredClone(bad), id: 'never-written-bad-quant' };
      expect(() => store.importProfile(badNew)).toThrow(/quantiz|量化|unsupported/i);
      expect(fs.existsSync(path.join(tmp, 'profiles', 'never-written-bad-quant.json'))).toBe(false);
      expect(store.listRecipes()).toHaveLength(6);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // HTTP POST /profiles/import path
    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const eng = h.getEngine();
      expect((await h.invokeRoute('POST', '/profiles/import', { profile: good })).status).toBe(200);
      expect(await eng.listRecipes()).toHaveLength(6);

      const profilePath = path.join(h.dataDir, 'profiles', 'external-model.json');
      const beforeDiskRaw = fs.readFileSync(profilePath, 'utf8');

      const badRes = await h.invokeRoute('POST', '/profiles/import', { profile: bad });
      expect(badRes.status).toBe(400);
      expect(badRes.body.ok).toBe(false);
      expect(fs.readFileSync(profilePath, 'utf8')).toBe(beforeDiskRaw);
      expect(await eng.listRecipes()).toHaveLength(6);
      expect(createProfileStore(h.dataDir).listRecipes()).toHaveLength(6);
    } finally {
      h.cleanup();
    }
  });

  it('isolates corrupted JSON, invalid schema, and invalid default quantizeMode files on hot-reload and cold-start with diagnostics', async () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const validExt: ModelProfile = {
      ...structuredClone(anima),
      id: 'valid-ext',
      name: 'Valid External Anima',
      isBuiltin: false,
    };
    const badQuantProfile: ModelProfile = {
      ...structuredClone(anima),
      id: 'bad-quant',
      name: 'Bad Quant Profile',
      isBuiltin: false,
      defaults: { ...structuredClone(anima.defaults), quantizeMode: 'unsupported' },
    };

    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const eng = h.getEngine();

      expect((await h.invokeRoute('POST', '/profiles/import', { profile: validExt })).status).toBe(200);
      expect(await eng.listRecipes()).toHaveLength(6);

      const profilesDir = path.join(h.dataDir, 'profiles');
      const corruptJsonFile = path.join(profilesDir, 'corrupt-json.json');
      const badSchemaFile = path.join(profilesDir, 'bad-schema.json');
      const badQuantFile = path.join(profilesDir, 'bad-quant.json');

      fs.writeFileSync(corruptJsonFile, '{broken-json', 'utf8');
      fs.writeFileSync(badSchemaFile, JSON.stringify({ schemaVersion: 1, id: 'bad-schema' }), 'utf8');
      fs.writeFileSync(badQuantFile, JSON.stringify(badQuantProfile, null, 2), 'utf8');

      // Hot-reload must isolate bad files while keeping 5 builtins + valid-ext usable
      const hotProfiles = await eng.listModelProfiles!();
      const hotRecipes = await eng.listRecipes();
      expect(hotProfiles).toHaveLength(6);
      expect(hotRecipes).toHaveLength(6);
      expect(hotRecipes.map((r) => r.id)).toContain('valid-ext');
      for (const badId of ['corrupt-json', 'bad-schema', 'bad-quant']) {
        expect(hotProfiles.map((p) => p.id)).not.toContain(badId);
        expect(hotRecipes.map((r) => r.id)).not.toContain(badId);
      }
      expect(eng.buildJobFiles(makeSpec({ recipeId: 'anima' }), BASE_RUN_CTX)).toHaveLength(1);
      expect(eng.buildJobFiles(makeSpec({ recipeId: 'valid-ext' }), BASE_RUN_CTX)).toHaveLength(1);

      // Diagnosable via GET /profiles and plugin diagnostic provider
      const routeRes = await h.invokeRoute('GET', '/profiles');
      expect(routeRes.status).toBe(200);
      expect(Array.isArray(routeRes.body.profiles)).toBe(true);
      expect((routeRes.body.profiles as unknown[]).length).toBe(6);
      expect(Array.isArray(routeRes.body.diagnostics)).toBe(true);
      const routeDiags = routeRes.body.diagnostics as unknown[];
      expect(routeDiags.length).toBeGreaterThanOrEqual(3);
      const routeDiagText = JSON.stringify(routeDiags);
      expect(routeDiagText).toContain('corrupt-json');
      expect(routeDiagText).toContain('bad-schema');
      expect(routeDiagText).toContain('bad-quant');

      const pluginDiags = await h.runDiagnostics();
      expect(pluginDiags.some((d) => !d.ok || d.severity === 'warning' || d.severity === 'error')).toBe(true);
      const pluginDiagText = JSON.stringify(pluginDiags);
      expect(pluginDiagText).toContain('corrupt-json');
      expect(pluginDiagText).toContain('bad-quant');

      // Cold-start store must also isolate all 3 bad files and expose diagnostics
      const coldStore = createProfileStore(h.dataDir);
      expect(coldStore.listProfiles()).toHaveLength(6);
      expect(coldStore.listRecipes()).toHaveLength(6);
      const coldDiags = coldStore.getDiagnostics();
      expect(coldDiags.length).toBeGreaterThanOrEqual(3);
      const coldDiagText = JSON.stringify(coldDiags);
      expect(coldDiagText).toContain('corrupt-json');
      expect(coldDiagText).toContain('bad-schema');
      expect(coldDiagText).toContain('bad-quant');

      // Cleanup bad files -> diagnostics return clean
      fs.rmSync(corruptJsonFile, { force: true });
      fs.rmSync(badSchemaFile, { force: true });
      fs.rmSync(badQuantFile, { force: true });
      expect(await eng.listRecipes()).toHaveLength(6);
      const cleanRoute = await h.invokeRoute('GET', '/profiles');
      expect(cleanRoute.body.diagnostics).toEqual([]);
      expect((await h.runDiagnostics()).every((d) => d.ok)).toBe(true);

      // Tampering an already-loaded external profile on disk with invalid quantizeMode:
      // hot-reload preserves last valid version + records diagnostic; cold-start isolates it & keeps 5 builtins usable
      const validExtFile = path.join(profilesDir, 'valid-ext.json');
      fs.writeFileSync(
        validExtFile,
        JSON.stringify({ ...validExt, defaults: { ...validExt.defaults, quantizeMode: 'unsupported' } }, null, 2),
        'utf8',
      );
      const hotAfterTamper = await eng.listRecipes();
      expect(hotAfterTamper).toHaveLength(6);
      expect(hotAfterTamper.find((r) => r.id === 'valid-ext')?.defaultConfig.quantizeMode).toBe('qfloat8');
      const tamperRoute = await h.invokeRoute('GET', '/profiles');
      expect(JSON.stringify(tamperRoute.body.diagnostics)).toContain('valid-ext');

      const coldAfterTamper = createProfileStore(h.dataDir);
      expect(coldAfterTamper.listProfiles()).toHaveLength(5);
      expect(coldAfterTamper.listRecipes()).toHaveLength(5);
      expect(JSON.stringify(coldAfterTamper.getDiagnostics())).toContain('valid-ext');
    } finally {
      h.cleanup();
    }
  });

  it('preserves fp8 consistency and Anima 12GB reject / 16GB pass threshold on default empty config', () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const recipe = profileToTrainingRecipe(anima);
    const fp8Extra = { ...recipe.defaultConfig, quantizeMode: 'fp8' };
    const compiled = compileProfileConfig(anima, makeSpec({ extraConfig: fp8Extra }), BASE_RUN_CTX);
    const doc = YAML.parse(compiled.yaml) as { config: { process: { model: Record<string, unknown> }[] } };

    expect(toVramEstimateConfig(anima, fp8Extra).quantizeMode).toBe('fp8');
    expect(doc.config.process[0]!.model.qtype).toBe('fp8');
    expect(applyAutoFixSafely(anima, {}, 12).converged).toBe(false);
    expect(applyAutoFixSafely(anima, {}, 16).converged).toBe(true);
  });
});

function withSimulatedFileReadError<T>(targetPath: string, code: string, fn: () => T): T {
  const original = fs.readFileSync;
  const resolvedTarget = path.resolve(targetPath);
  const patched = ((file: fs.PathOrFileDescriptor, options?: Parameters<typeof fs.readFileSync>[1]) => {
    if (typeof file === 'string' && path.resolve(file) === resolvedTarget) {
      throw Object.assign(new Error(`simulated ${code} read error`), { code });
    }
    return options === undefined ? original(file) : original(file, options);
  }) as unknown as typeof fs.readFileSync;
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(patched);
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}

async function withSimulatedFileReadErrorAsync<T>(
  targetPath: string,
  code: string,
  fn: () => Promise<T>,
): Promise<T> {
  const original = fs.readFileSync;
  const resolvedTarget = path.resolve(targetPath);
  const patched = ((file: fs.PathOrFileDescriptor, options?: Parameters<typeof fs.readFileSync>[1]) => {
    if (typeof file === 'string' && path.resolve(file) === resolvedTarget) {
      throw Object.assign(new Error(`simulated ${code} read error`), { code });
    }
    return options === undefined ? original(file) : original(file, options);
  }) as unknown as typeof fs.readFileSync;
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(patched);
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

function withSimulatedLstat<T>(targetPath: string, handler: () => fs.Stats, fn: () => T): T {
  const original = fs.lstatSync;
  const resolvedTarget = path.resolve(targetPath);
  const patched = ((file: fs.PathLike, options?: Parameters<typeof fs.lstatSync>[1]) => {
    if (typeof file === 'string' && path.resolve(file) === resolvedTarget) {
      return handler();
    }
    return options === undefined ? original(file) : original(file, options);
  }) as unknown as typeof fs.lstatSync;
  const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(patched);
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}

describe('0024 regressions: custom-recipes.json read-failure write-protection & recovery', () => {
  it('preserves legacy-valid byte-for-byte on EIO/EACCES across cold-start & hot-reload, degrades listRecipes to 5 builtins, and retains both recipes after recovery', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const legacyPath = path.join(tmp, 'custom-recipes.json');
      const warmStore = createProfileStore(tmp);

      // Normal ENOENT first-time bootstrap
      expect(fs.existsSync(legacyPath)).toBe(false);
      expect(warmStore.listRecipes()).toHaveLength(5);
      expect(warmStore.getDiagnostics()).toEqual([]);
      expect(warmStore.deleteRecipe('missing-legacy')).toBe(false);
      expect(fs.existsSync(legacyPath)).toBe(false);

      warmStore.importRecipe({ ...BUILTIN_RECIPES[0]!, id: 'legacy-valid', name: 'Legacy Valid' });
      expect(fs.existsSync(legacyPath)).toBe(true);
      expect(warmStore.listRecipes()).toHaveLength(6);

      const untouched = fs.readFileSync(legacyPath);

      // Cold-start store under EIO: degrades to 5 builtins, refuses import/delete overwrite
      const coldStore = createProfileStore(tmp);
      withSimulatedFileReadError(legacyPath, 'EIO', () => {
        const degraded = coldStore.listRecipes();
        expect(degraded).toHaveLength(5);
        expect(degraded.map((r) => r.id).sort()).toEqual(BUILTIN_PROFILES.map((p) => p.id).sort());
        expect(coldStore.listProfiles()).toHaveLength(5);
        expect(
          coldStore.getDiagnostics().some((d) => d.source === 'custom_recipes' && d.code === 'read_error'),
        ).toBe(true);
        expect(() =>
          coldStore.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second', name: 'Legacy Second' }),
        ).toThrow();
        expect(() => coldStore.deleteRecipe('legacy-valid')).toThrow();
      });

      expect(untouched.equals(fs.readFileSync(legacyPath))).toBe(true);
      expect((JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as { id: string }[]).map((r) => r.id)).toEqual([
        'legacy-valid',
      ]);
      expect(fs.readdirSync(tmp).filter((n) => n.includes('.tmp'))).toEqual([]);

      // Hot-reload (warm store holding lastGoodRecipes) under EIO & EACCES: degrades without flushing stale cache to disk
      for (const errCode of ['EIO', 'EACCES']) {
        withSimulatedFileReadError(legacyPath, errCode, () => {
          const hotList = warmStore.listRecipes();
          for (const b of BUILTIN_PROFILES) {
            expect(hotList.map((r) => r.id)).toContain(b.id);
          }
          expect(
            warmStore.getDiagnostics().some((d) => d.source === 'custom_recipes' && d.code === 'read_error'),
          ).toBe(true);
          expect(() =>
            warmStore.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second', name: 'Legacy Second' }),
          ).toThrow();
          expect(() => warmStore.deleteRecipe('legacy-valid')).toThrow();
        });
        expect(untouched.equals(fs.readFileSync(legacyPath))).toBe(true);
      }

      // After disk becomes readable again: importing legacy-second keeps both legacy-valid and legacy-second
      coldStore.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second', name: 'Legacy Second' });
      expect((JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as { id: string }[]).map((r) => r.id)).toEqual([
        'legacy-valid',
        'legacy-second',
      ]);
      expect(coldStore.listRecipes()).toHaveLength(7);
      expect(coldStore.getDiagnostics()).toEqual([]);

      const restarted = createProfileStore(tmp);
      expect(restarted.listRecipes()).toHaveLength(7);
      expect(restarted.listRecipes().map((r) => r.id)).toContain('legacy-valid');
      expect(restarted.listRecipes().map((r) => r.id)).toContain('legacy-second');

      // Normal delete works after recovery while protecting built-ins
      expect(restarted.deleteRecipe('anima')).toBe(false);
      expect(restarted.deleteRecipe('legacy-second')).toBe(true);
      expect((JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as { id: string }[]).map((r) => r.id)).toEqual([
        'legacy-valid',
      ]);
      expect(restarted.deleteRecipe('legacy-valid')).toBe(true);
      expect(JSON.parse(fs.readFileSync(legacyPath, 'utf8'))).toEqual([]);
      expect(restarted.listRecipes()).toHaveLength(5);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses importRecipe and deleteRecipe without overwriting corrupted JSON, non-array root, partial bad entries, or non-regular files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const legacyPath = path.join(tmp, 'custom-recipes.json');
      const warmStore = createProfileStore(tmp);
      warmStore.importRecipe({ ...BUILTIN_RECIPES[0]!, id: 'legacy-valid', name: 'Legacy Valid' });
      const validEntry = (JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as Record<string, unknown>[])[0]!;

      // 1. Corrupted JSON
      fs.writeFileSync(legacyPath, '[{"id":"legacy-valid"},{broken', 'utf8');
      const corruptRaw = fs.readFileSync(legacyPath);
      const coldCorrupt = createProfileStore(tmp);
      expect(coldCorrupt.listRecipes()).toHaveLength(5);
      expect(
        coldCorrupt.getDiagnostics().some((d) => d.source === 'custom_recipes' && d.code === 'invalid_json'),
      ).toBe(true);
      expect(() => coldCorrupt.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second' })).toThrow();
      expect(() => coldCorrupt.deleteRecipe('legacy-valid')).toThrow();
      expect(warmStore.listRecipes().length).toBeGreaterThanOrEqual(5);
      expect(() => warmStore.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second' })).toThrow();
      expect(() => warmStore.deleteRecipe('legacy-valid')).toThrow();
      expect(corruptRaw.equals(fs.readFileSync(legacyPath))).toBe(true);

      // 2. Non-array JSON root
      fs.writeFileSync(legacyPath, JSON.stringify({ id: 'legacy-valid', wrapped: true }), 'utf8');
      const nonArrayRaw = fs.readFileSync(legacyPath);
      const coldNonArray = createProfileStore(tmp);
      expect(coldNonArray.listRecipes()).toHaveLength(5);
      expect(
        coldNonArray
          .getDiagnostics()
          .some((d) => d.source === 'custom_recipes' && d.code === 'invalid_custom_recipes'),
      ).toBe(true);
      expect(() => coldNonArray.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second' })).toThrow();
      expect(() => coldNonArray.deleteRecipe('legacy-valid')).toThrow();
      expect(() => warmStore.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second' })).toThrow();
      expect(() => warmStore.deleteRecipe('legacy-valid')).toThrow();
      expect(nonArrayRaw.equals(fs.readFileSync(legacyPath))).toBe(true);

      // 3. Partial bad entries: listRecipes degrades keeping builtins + valid item, mutations throw & preserve raw bytes
      fs.writeFileSync(
        legacyPath,
        JSON.stringify([validEntry, { id: 'broken-partial', invalid: true }], null, 2),
        'utf8',
      );
      const partialRaw = fs.readFileSync(legacyPath);
      const coldPartial = createProfileStore(tmp);
      const partialRecipes = coldPartial.listRecipes();
      expect(partialRecipes).toHaveLength(6);
      expect(partialRecipes.map((r) => r.id)).toContain('legacy-valid');
      expect(partialRecipes.map((r) => r.id)).not.toContain('broken-partial');
      expect(coldPartial.getDiagnostics().some((d) => d.source === 'custom_recipes')).toBe(true);
      expect(() => coldPartial.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second' })).toThrow();
      expect(() => coldPartial.deleteRecipe('legacy-valid')).toThrow();
      expect(() => warmStore.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second' })).toThrow();
      expect(() => warmStore.deleteRecipe('legacy-valid')).toThrow();
      expect(partialRaw.equals(fs.readFileSync(legacyPath))).toBe(true);

      // 4. Partial built-in ID collision entry: listRecipes isolates it, mutations refuse overwrite
      fs.writeFileSync(
        legacyPath,
        JSON.stringify([validEntry, { ...BUILTIN_RECIPES[0]!, id: 'anima', isBuiltin: false }], null, 2),
        'utf8',
      );
      const collisionRaw = fs.readFileSync(legacyPath);
      const coldCollision = createProfileStore(tmp);
      expect(coldCollision.listRecipes()).toHaveLength(6);
      expect(
        coldCollision
          .getDiagnostics()
          .some((d) => d.source === 'custom_recipes' && d.code === 'builtin_id_collision'),
      ).toBe(true);
      expect(() => coldCollision.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second' })).toThrow();
      expect(() => coldCollision.deleteRecipe('legacy-valid')).toThrow();
      expect(collisionRaw.equals(fs.readFileSync(legacyPath))).toBe(true);

      // 5. After repairing custom-recipes.json back to valid array, diagnostics clear & import preserves both
      fs.writeFileSync(legacyPath, `${JSON.stringify([validEntry], null, 2)}\n`, 'utf8');
      expect(coldPartial.getDiagnostics()).toEqual([]);
      coldPartial.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second', name: 'Legacy Second' });
      expect((JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as { id: string }[]).map((r) => r.id)).toEqual([
        'legacy-valid',
        'legacy-second',
      ]);
      expect(coldPartial.listRecipes()).toHaveLength(7);

      // 6. Truncated 0-byte file, simulated symlink, and simulated lstat EACCES degrade read & block write
      fs.writeFileSync(legacyPath, '', 'utf8');
      const coldEmpty = createProfileStore(tmp);
      expect(coldEmpty.listRecipes()).toHaveLength(5);
      expect(
        coldEmpty.getDiagnostics().some((d) => d.source === 'custom_recipes' && d.code === 'invalid_json'),
      ).toBe(true);
      expect(() => coldEmpty.importRecipe({ ...BUILTIN_RECIPES[0]!, id: 'legacy-empty-test' })).toThrow();
      expect(() => coldEmpty.deleteRecipe('legacy-valid')).toThrow();
      expect(fs.readFileSync(legacyPath).length).toBe(0);

      fs.writeFileSync(legacyPath, `${JSON.stringify([validEntry], null, 2)}\n`, 'utf8');
      const protectedBytes = fs.readFileSync(legacyPath);
      const coldSym = createProfileStore(tmp);
      withSimulatedLstat(
        legacyPath,
        () => ({ isSymbolicLink: () => true, isFile: () => false }) as unknown as fs.Stats,
        () => {
          expect(coldSym.listRecipes()).toHaveLength(5);
          expect(
            coldSym.getDiagnostics().some((d) => d.source === 'custom_recipes' && d.code === 'symlink_rejected'),
          ).toBe(true);
          expect(coldSym.getDiagnostics({ refresh: false })).toHaveLength(1);
          expect(() => coldSym.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-sym-test' })).toThrow();
          expect(() => coldSym.deleteRecipe('legacy-valid')).toThrow();
        },
      );
      expect(protectedBytes.equals(fs.readFileSync(legacyPath))).toBe(true);

      const coldStatEacces = createProfileStore(tmp);
      withSimulatedLstat(
        legacyPath,
        () => {
          throw Object.assign(new Error('simulated EACCES lstat'), { code: 'EACCES' });
        },
        () => {
          expect(coldStatEacces.listRecipes()).toHaveLength(5);
          expect(
            coldStatEacces.getDiagnostics().some((d) => d.source === 'custom_recipes' && d.code === 'read_error'),
          ).toBe(true);
          expect(coldStatEacces.getDiagnostics({ refresh: false })).toHaveLength(1);
          expect(() => coldStatEacces.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-eacces-stat' })).toThrow();
          expect(() => coldStatEacces.deleteRecipe('legacy-valid')).toThrow();
        },
      );
      expect(protectedBytes.equals(fs.readFileSync(legacyPath))).toBe(true);

      // 7. Non-regular file (directory at custom-recipes.json) degrades read & blocks write
      fs.rmSync(legacyPath, { force: true });
      fs.mkdirSync(legacyPath);
      const coldDir = createProfileStore(tmp);
      expect(coldDir.listRecipes()).toHaveLength(5);
      expect(
        coldDir.getDiagnostics().some((d) => d.source === 'custom_recipes' && d.code === 'read_error'),
      ).toBe(true);
      expect(() => coldDir.importRecipe({ ...BUILTIN_RECIPES[0]!, id: 'legacy-dir-test' })).toThrow();
      expect(fs.lstatSync(legacyPath).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('protects custom-recipes.json via plugin engine API on EIO and preserves normal ENOENT creation and diagnostics', async () => {
    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const eng = h.getEngine();
      const legacyPath = path.join(h.dataDir, 'custom-recipes.json');

      // Normal ENOENT startup and first-time creation
      expect(fs.existsSync(legacyPath)).toBe(false);
      expect(await eng.listRecipes()).toHaveLength(5);
      expect(await eng.deleteRecipe!('nonexistent')).toBe(false);
      expect(fs.existsSync(legacyPath)).toBe(false);
      expect((await h.runDiagnostics()).every((d) => d.ok)).toBe(true);

      await eng.importRecipe({ ...BUILTIN_RECIPES[0]!, id: 'legacy-valid', name: 'Legacy Valid' });
      expect(await eng.listRecipes()).toHaveLength(6);
      expect(eng.buildJobFiles(makeSpec({ recipeId: 'legacy-valid' }), BASE_RUN_CTX)).toHaveLength(1);
      const untouched = fs.readFileSync(legacyPath);

      // Simulated EIO via plugin engine facade
      await withSimulatedFileReadErrorAsync(legacyPath, 'EIO', async () => {
        const listed = await eng.listRecipes();
        for (const b of BUILTIN_PROFILES) {
          expect(listed.map((r) => r.id)).toContain(b.id);
        }
        const diags = await h.runDiagnostics();
        expect(diags.some((d) => !d.ok && JSON.stringify(d).includes('custom-recipes.json'))).toBe(true);
        await expect(
          eng.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second', name: 'Legacy Second' }),
        ).rejects.toThrow();
        await expect(eng.deleteRecipe!('legacy-valid')).rejects.toThrow();
      });
      expect(untouched.equals(fs.readFileSync(legacyPath))).toBe(true);

      // Recovery: importing legacy-second preserves legacy-valid and clears diagnostics
      await eng.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-second', name: 'Legacy Second' });
      expect((JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as { id: string }[]).map((r) => r.id)).toEqual([
        'legacy-valid',
        'legacy-second',
      ]);
      expect(await eng.listRecipes()).toHaveLength(7);
      expect((await h.runDiagnostics()).every((d) => d.ok)).toBe(true);

      // Normal delete works after recovery
      expect(await eng.deleteRecipe!('legacy-valid')).toBe(true);
      expect((JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as { id: string }[]).map((r) => r.id)).toEqual([
        'legacy-second',
      ]);
      expect(await eng.listRecipes()).toHaveLength(6);
    } finally {
      h.cleanup();
    }
  });
});

function spliceBytes(buf: Buffer, marker: string, replacement: readonly number[]): Buffer {
  const idx = buf.indexOf(marker, 0, 'utf8');
  if (idx < 0) throw new Error(`Marker not found in buffer: ${marker}`);
  return Buffer.concat([
    buf.subarray(0, idx),
    Buffer.from(replacement),
    buf.subarray(idx + Buffer.byteLength(marker, 'utf8')),
  ]);
}

describe('0025 regressions: strict UTF-8 decoding for custom-recipes.json & external profiles', () => {
  it('blocks invalid 0xff and malformed UTF-8 sequences in custom-recipes.json, preserves lastGood & raw bytes, and recovers cleanly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const legacyPath = path.join(tmp, 'custom-recipes.json');
      const warmStore = createProfileStore(tmp);
      const one = { ...BUILTIN_RECIPES[0]!, id: 'legacy-a', name: 'CAPTURE' };
      const two = { ...BUILTIN_RECIPES[1]!, id: 'legacy-b', name: 'Second Recipe' };

      warmStore.importRecipe(one);
      expect(warmStore.listRecipes()).toHaveLength(6);
      expect(warmStore.getDiagnostics()).toEqual([]);

      const cleanBytes = fs.readFileSync(legacyPath);
      const singleByte0xff = Buffer.from(cleanBytes);
      singleByte0xff[singleByte0xff.indexOf('CAPTURE')] = 0xff;

      // Chinese 3-byte UTF-8 sequence for '中' is [0xe4, 0xb8, 0xad]; drop final byte -> [0xe4, 0xb8]
      const truncatedZh = spliceBytes(cleanBytes, 'CAPTURE', [0xe4, 0xb8, 0x41, 0x42]);
      // 4-byte Emoji '🎨' is [0xf0, 0x9f, 0x8e, 0xa8]; drop final byte -> [0xf0, 0x9f, 0x8e]
      const truncatedEmoji = spliceBytes(cleanBytes, 'CAPTURE', [0xf0, 0x9f, 0x8e, 0x41]);
      // Isolated continuation byte 0x80
      const loneContinuation = spliceBytes(cleanBytes, 'CAPTURE', [0x80, 0x41]);
      // UTF-8 encoded surrogate U+D800 (0xed 0xa0 0x80)
      const encodedSurrogate = spliceBytes(cleanBytes, 'CAPTURE', [0xed, 0xa0, 0x80]);
      // Overlong 2-byte encoding of '/' (0xc0 0xaf)
      const overlongEncoding = spliceBytes(cleanBytes, 'CAPTURE', [0xc0, 0xaf]);
      // UTF-8 BOM followed by invalid 0xff byte
      const bomThenInvalid = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), singleByte0xff]);

      const invalidCases: readonly [string, Buffer][] = [
        ['single-byte-0xff', singleByte0xff],
        ['truncated-3byte-zh', truncatedZh],
        ['truncated-4byte-emoji', truncatedEmoji],
        ['lone-continuation-0x80', loneContinuation],
        ['utf8-surrogate-ed-a0-80', encodedSurrogate],
        ['overlong-c0-af', overlongEncoding],
        ['bom-followed-by-0xff', bomThenInvalid],
      ];

      for (const [label, corruptBuf] of invalidCases) {
        fs.writeFileSync(legacyPath, corruptBuf);

        // Hot-reload (warm store): read-only degrade keeping 5 builtins + lastGood ('CAPTURE'), emit invalid_utf8 diag
        const hotList = warmStore.listRecipes();
        expect(hotList, `hot list [${label}]`).toHaveLength(6);
        expect(hotList.find((r) => r.id === 'legacy-a')?.name, `hot lastGood name [${label}]`).toBe('CAPTURE');
        const hotDiags = warmStore.getDiagnostics({ refresh: false });
        expect(
          hotDiags.some((d) => d.source === 'custom_recipes' && d.code === 'invalid_utf8' && d.preservedLastGood),
          `hot diag [${label}]`,
        ).toBe(true);
        expect(() => warmStore.importRecipe(two), `hot import blocked [${label}]`).toThrow();
        expect(() => warmStore.deleteRecipe(one.id), `hot delete blocked [${label}]`).toThrow();
        expect(corruptBuf.equals(fs.readFileSync(legacyPath)), `hot raw bytes retained [${label}]`).toBe(true);

        // Cold-start store: read-only degrade to 5 builtins, emit invalid_utf8 diag, block writes preserving raw bytes
        const coldStore = createProfileStore(tmp);
        const coldList = coldStore.listRecipes();
        expect(coldList, `cold list [${label}]`).toHaveLength(5);
        expect(coldList.map((r) => r.id).sort()).toEqual(BUILTIN_PROFILES.map((p) => p.id).sort());
        expect(
          coldStore
            .getDiagnostics({ refresh: false })
            .some((d) => d.source === 'custom_recipes' && d.code === 'invalid_utf8' && !d.preservedLastGood),
          `cold diag [${label}]`,
        ).toBe(true);
        expect(() => coldStore.importRecipe(two), `cold import blocked [${label}]`).toThrow();
        expect(() => coldStore.deleteRecipe(one.id), `cold delete blocked [${label}]`).toThrow();
        expect(corruptBuf.equals(fs.readFileSync(legacyPath)), `cold raw bytes retained [${label}]`).toBe(true);
        expect(fs.readdirSync(tmp).filter((n) => n.includes('.tmp')), `no tmp files [${label}]`).toEqual([]);
      }

      // Restore valid custom-recipes.json -> diagnostics auto-clear & import/delete succeed
      fs.writeFileSync(legacyPath, cleanBytes);
      expect(warmStore.getDiagnostics({ refresh: true })).toEqual([]);
      expect(warmStore.listRecipes()).toHaveLength(6);
      warmStore.importRecipe(two);
      expect(warmStore.listRecipes()).toHaveLength(7);
      expect(warmStore.getDiagnostics()).toEqual([]);
      expect(warmStore.deleteRecipe(two.id)).toBe(true);
      expect(warmStore.listRecipes()).toHaveLength(6);

      // Corrupt again, then delete file (ENOENT recovery): diagnostics clear & no ghost lastGood remains
      fs.writeFileSync(legacyPath, singleByte0xff);
      expect(warmStore.listRecipes()).toHaveLength(6);
      expect(warmStore.getDiagnostics({ refresh: false }).some((d) => d.code === 'invalid_utf8')).toBe(true);
      fs.rmSync(legacyPath, { force: true });
      expect(warmStore.getDiagnostics({ refresh: false })).toEqual([]);
      expect(warmStore.listRecipes()).toHaveLength(5);
      warmStore.importRecipe(two);
      expect(warmStore.listRecipes()).toHaveLength(6);
      expect(warmStore.listRecipes().map((r) => r.id)).toContain('legacy-b');
      expect(warmStore.listRecipes().map((r) => r.id)).not.toContain('legacy-a');

      // Duplicate custom ID in custom-recipes.json degrades read-only and blocks writes preserving bytes
      const dupRaw = Buffer.from(JSON.stringify([one, { ...one, name: 'Duplicate A' }], null, 2), 'utf8');
      fs.writeFileSync(legacyPath, dupRaw);
      const dupStore = createProfileStore(tmp);
      expect(dupStore.listRecipes()).toHaveLength(6);
      expect(
        dupStore.getDiagnostics({ refresh: false }).some((d) => d.source === 'custom_recipes' && d.code === 'invalid_custom_recipes'),
      ).toBe(true);
      expect(() => dupStore.importRecipe(two)).toThrow();
      expect(() => dupStore.deleteRecipe(one.id)).toThrow();
      expect(dupRaw.equals(fs.readFileSync(legacyPath))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('accepts valid UTF-8 U+FFFD literal (ef bf bd), escaped \\uFFFD, Chinese/Emoji names, and UTF-8 BOM for read/import/delete', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const legacyPath = path.join(tmp, 'custom-recipes.json');
      const literalFffdName = '星枢中文\uFFFD配方🎨';
      const literalRec = { ...BUILTIN_RECIPES[0]!, id: 'valid-fffd-literal', name: literalFffdName, isBuiltin: false };
      const escapedRec = { ...BUILTIN_RECIPES[1]!, id: 'valid-fffd-escaped', name: 'PLACEHOLDER_ESC', isBuiltin: false };

      const jsonText = JSON.stringify([literalRec, escapedRec], null, 2).replace('PLACEHOLDER_ESC', '转义\\uFFFD名称');
      const validBuf = Buffer.from(jsonText, 'utf8');
      // Verify file truly contains raw UTF-8 EF BF BD bytes AND JSON \uFFFD escape
      expect(validBuf.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(true);
      expect(validBuf.includes(Buffer.from('\\uFFFD', 'utf8'))).toBe(true);
      fs.writeFileSync(legacyPath, validBuf);

      const store = createProfileStore(tmp);
      const listed = store.listRecipes();
      expect(listed).toHaveLength(7);
      expect(listed.find((r) => r.id === 'valid-fffd-literal')?.name).toBe(literalFffdName);
      expect(listed.find((r) => r.id === 'valid-fffd-escaped')?.name).toBe('转义\uFFFD名称');
      expect(store.getDiagnostics()).toEqual([]);

      // Import and delete succeed on valid U+FFFD / Chinese / Emoji file
      const added = { ...BUILTIN_RECIPES[0]!, id: 'added-zh-ok', name: '新增中文配方' };
      store.importRecipe(added);
      expect(store.listRecipes()).toHaveLength(8);
      expect(store.getDiagnostics()).toEqual([]);
      expect(store.deleteRecipe('added-zh-ok')).toBe(true);
      expect(store.listRecipes()).toHaveLength(7);
      expect(store.deleteRecipe('valid-fffd-escaped')).toBe(true);
      expect(store.listRecipes()).toHaveLength(6);

      // UTF-8 BOM (ef bb bf) prefix + valid Chinese & literal EF BF BD -> full read, import & delete support
      const bomPayload = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify([literalRec], null, 2), 'utf8'),
      ]);
      expect(bomPayload.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
      expect(bomPayload.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(true);
      fs.writeFileSync(legacyPath, bomPayload);

      const bomCold = createProfileStore(tmp);
      expect(bomCold.listRecipes()).toHaveLength(6);
      expect(bomCold.listRecipes().find((r) => r.id === 'valid-fffd-literal')?.name).toBe(literalFffdName);
      expect(bomCold.getDiagnostics()).toEqual([]);

      bomCold.importRecipe(added);
      expect(bomCold.listRecipes()).toHaveLength(7);
      expect(bomCold.listRecipes().find((r) => r.id === 'valid-fffd-literal')?.name).toBe(literalFffdName);
      expect(bomCold.deleteRecipe('valid-fffd-literal')).toBe(true);
      expect(bomCold.listRecipes()).toHaveLength(6);
      expect(bomCold.getDiagnostics()).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('isolates invalid UTF-8 bytes in external profiles/*.json with lastGood preservation and diagnostics without blocking valid stores', async () => {
    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const eng = h.getEngine();
      const profilesDir = path.join(h.dataDir, 'profiles');

      const zhProfile = ModelProfileSchema.parse({
        ...structuredClone(makeCustomProfile('ext-utf8-zh')),
        name: '星枢中文画像\uFFFD',
      });
      expect((await h.invokeRoute('POST', '/profiles/import', { profile: zhProfile })).status).toBe(200);
      expect(await eng.listModelProfiles!()).toHaveLength(6);
      expect((await h.runDiagnostics()).every((d) => d.ok)).toBe(true);

      // Valid external profile with UTF-8 BOM + literal EF BF BD + Chinese loads cleanly on hot-reload & cold-start
      const bomProfile = ModelProfileSchema.parse({
        ...structuredClone(makeCustomProfile('ext-bom-valid')),
        name: '星枢BOM\uFFFD画像',
      });
      const bomProfilePath = path.join(profilesDir, 'ext-bom-valid.json');
      const bomProfileBytes = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify(bomProfile, null, 2), 'utf8'),
      ]);
      expect(bomProfileBytes.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(true);
      fs.writeFileSync(bomProfilePath, bomProfileBytes);
      expect(await eng.listModelProfiles!()).toHaveLength(7);
      expect((await eng.listModelProfiles!()).find((p) => p.id === 'ext-bom-valid')?.name).toBe('星枢BOM\uFFFD画像');
      expect((await h.invokeRoute('GET', '/profiles/diagnostics')).body.diagnostics).toEqual([]);
      expect(createProfileStore(h.dataDir).listProfiles()).toHaveLength(7);
      fs.rmSync(bomProfilePath, { force: true });

      // Corrupt warm external profile with 0xff + add cold truncated-Chinese & surrogate external profiles
      const zhProfilePath = path.join(profilesDir, 'ext-utf8-zh.json');
      const cleanZhProfileBytes = fs.readFileSync(zhProfilePath);
      const corruptWarmProfile = Buffer.concat([
        cleanZhProfileBytes.subarray(0, cleanZhProfileBytes.indexOf('ext-utf8-zh') + 11),
        Buffer.from([0xff]),
        cleanZhProfileBytes.subarray(cleanZhProfileBytes.indexOf('ext-utf8-zh') + 12),
      ]);
      fs.writeFileSync(zhProfilePath, corruptWarmProfile);

      const coldTruncPath = path.join(profilesDir, 'cold-trunc-zh.json');
      fs.writeFileSync(
        coldTruncPath,
        Buffer.concat([Buffer.from('{"id":"cold-trunc-zh","name":"', 'utf8'), Buffer.from([0xe4, 0xb8]), Buffer.from('"}', 'utf8')]),
      );
      const coldSurrogatePath = path.join(profilesDir, 'cold-surrogate.json');
      fs.writeFileSync(
        coldSurrogatePath,
        Buffer.concat([Buffer.from('{"id":"cold-surrogate","name":"', 'utf8'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('"}', 'utf8')]),
      );

      // Hot-reload isolates corrupt profiles while retaining lastGood for ext-utf8-zh and all 5 builtins
      const hotProfiles = await eng.listModelProfiles!();
      expect(hotProfiles).toHaveLength(6);
      expect(hotProfiles.find((p) => p.id === 'ext-utf8-zh')?.name).toBe('星枢中文画像\uFFFD');
      expect(hotProfiles.map((p) => p.id)).not.toContain('cold-trunc-zh');
      expect(hotProfiles.map((p) => p.id)).not.toContain('cold-surrogate');

      const diagRoute = await h.invokeRoute('GET', '/profiles/diagnostics');
      expect(diagRoute.status).toBe(200);
      expect(diagRoute.body.ok).toBe(false);
      const diagList = diagRoute.body.diagnostics as {
        source: string;
        fileName: string;
        code: string;
        preservedLastGood: boolean;
      }[];
      expect(
        diagList.some((d) => d.source === 'profile' && d.fileName === 'ext-utf8-zh.json' && d.code === 'invalid_utf8' && d.preservedLastGood),
      ).toBe(true);
      expect(
        diagList.some((d) => d.source === 'profile' && d.fileName === 'cold-trunc-zh.json' && d.code === 'invalid_utf8' && !d.preservedLastGood),
      ).toBe(true);
      expect(
        diagList.some((d) => d.source === 'profile' && d.fileName === 'cold-surrogate.json' && d.code === 'invalid_utf8' && !d.preservedLastGood),
      ).toBe(true);

      const pluginDiags = await h.runDiagnostics();
      expect(pluginDiags.some((d) => !d.ok && d.detail.includes('[invalid_utf8]') && d.label.includes('ext-utf8-zh.json'))).toBe(true);
      expect(pluginDiags.some((d) => !d.ok && d.detail.includes('[invalid_utf8]') && d.label.includes('cold-trunc-zh.json'))).toBe(true);

      // Cold-start store isolates all 3 invalid UTF-8 external profiles, keeps 5 builtins usable
      const coldStore = createProfileStore(h.dataDir);
      expect(coldStore.listProfiles()).toHaveLength(5);
      expect(coldStore.listRecipes()).toHaveLength(5);
      expect(coldStore.getDiagnostics().filter((d) => d.source === 'profile' && d.code === 'invalid_utf8')).toHaveLength(3);

      // Corrupt external profiles must NOT block normal import/delete on valid custom-recipes.json
      await eng.importRecipe({ ...BUILTIN_RECIPES[0]!, id: 'legacy-unaffected', name: '不受影响' });
      expect((await eng.listRecipes()).map((r) => r.id)).toContain('legacy-unaffected');

      // Invalid UTF-8 in custom-recipes.json via plugin engine facade: blocked & raw bytes preserved
      const legacyPath = path.join(h.dataDir, 'custom-recipes.json');
      const legacyClean = fs.readFileSync(legacyPath);
      const legacyCorrupt = Buffer.from(legacyClean);
      legacyCorrupt[legacyCorrupt.indexOf('legacy-unaffected')] = 0xff;
      fs.writeFileSync(legacyPath, legacyCorrupt);
      await expect(eng.importRecipe({ ...BUILTIN_RECIPES[1]!, id: 'legacy-blocked' })).rejects.toThrow(/UTF-8|保护原文件/);
      await expect(eng.deleteRecipe!('legacy-unaffected')).rejects.toThrow(/UTF-8|保护原文件/);
      expect(legacyCorrupt.equals(fs.readFileSync(legacyPath))).toBe(true);
      const diagsWithLegacy = await h.runDiagnostics();
      expect(diagsWithLegacy.some((d) => !d.ok && d.detail.includes('[invalid_utf8]') && d.label.includes('custom-recipes.json'))).toBe(true);

      // Recover all files -> diagnostics auto-clear to 0 and writes resume cleanly
      fs.writeFileSync(zhProfilePath, cleanZhProfileBytes);
      fs.rmSync(coldTruncPath, { force: true });
      fs.rmSync(coldSurrogatePath, { force: true });
      fs.writeFileSync(legacyPath, legacyClean);
      expect((await h.invokeRoute('GET', '/profiles/diagnostics')).body).toEqual({ ok: true, diagnostics: [] });
      expect((await h.runDiagnostics()).every((d) => d.ok)).toBe(true);
      expect(await eng.deleteRecipe!('legacy-unaffected')).toBe(true);
      expect(await eng.listModelProfiles!()).toHaveLength(6);
    } finally {
      h.cleanup();
    }
  });
});

describe('0027 regressions: gradientCheckpointing, seed (including 0), capability errors & advanced fields', () => {
  type CompiledDoc = {
    config: {
      process: Array<{
        train: Record<string, unknown>;
        model: Record<string, unknown>;
        sample: Record<string, unknown>;
      }>;
    };
  };

  it('distinguishes capability, default, and explicit gradientCheckpointing across profiles, legacy recipes, and VRAM estimation', () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const noGcProfile: ModelProfile = {
      ...structuredClone(anima),
      id: 'no-gc-profile',
      name: 'No GC Model',
      isBuiltin: false,
      capabilities: {
        ...structuredClone(anima.capabilities),
        supportsGradientCheckpointing: false,
      },
    };

    // Supported: omitted -> true, explicit true -> true, explicit false -> false
    const defaultGc = YAML.parse(compileProfileConfig(anima, makeSpec({ extraConfig: {} }), BASE_RUN_CTX).yaml) as CompiledDoc;
    const explicitTrue = YAML.parse(
      compileProfileConfig(anima, makeSpec({ extraConfig: { gradientCheckpointing: true } }), BASE_RUN_CTX).yaml,
    ) as CompiledDoc;
    const explicitFalse = YAML.parse(
      compileProfileConfig(anima, makeSpec({ extraConfig: { gradientCheckpointing: false } }), BASE_RUN_CTX).yaml,
    ) as CompiledDoc;
    expect(defaultGc.config.process[0]!.train.gradient_checkpointing).toBe(true);
    expect(explicitTrue.config.process[0]!.train.gradient_checkpointing).toBe(true);
    expect(explicitFalse.config.process[0]!.train.gradient_checkpointing).toBe(false);

    // Unsupported: omitted or false -> false; explicit true -> throw (never silently coerced!)
    const noGcDefault = YAML.parse(compileProfileConfig(noGcProfile, makeSpec({ extraConfig: {} }), BASE_RUN_CTX).yaml) as CompiledDoc;
    const noGcFalse = YAML.parse(
      compileProfileConfig(noGcProfile, makeSpec({ extraConfig: { gradientCheckpointing: false } }), BASE_RUN_CTX).yaml,
    ) as CompiledDoc;
    expect(noGcDefault.config.process[0]!.train.gradient_checkpointing).toBe(false);
    expect(noGcFalse.config.process[0]!.train.gradient_checkpointing).toBe(false);
    expect(() =>
      compileProfileConfig(noGcProfile, makeSpec({ extraConfig: { gradientCheckpointing: true } }), BASE_RUN_CTX),
    ).toThrow(/不支持梯度检查点|gradientCheckpointing/);
    expect(() =>
      compileProfileConfig(anima, makeSpec({ extraConfig: { gradientCheckpointing: 'false' } }), BASE_RUN_CTX),
    ).toThrow(/布尔值|gradientCheckpointing/);

    // Legacy buildHeadlessYamlConfig respects explicit boolean instead of hardcoding true
    const animaRecipe = BUILTIN_RECIPES.find((r) => r.id === 'anima')!;
    const legacyFalse = YAML.parse(
      buildHeadlessYamlConfig(makeSpec({ extraConfig: { gradientCheckpointing: false } }), animaRecipe, BASE_RUN_CTX),
    ) as CompiledDoc;
    const legacyTrue = YAML.parse(
      buildHeadlessYamlConfig(makeSpec({ extraConfig: { gradientCheckpointing: true } }), animaRecipe, BASE_RUN_CTX),
    ) as CompiledDoc;
    expect(legacyFalse.config.process[0]!.train.gradient_checkpointing).toBe(false);
    expect(legacyTrue.config.process[0]!.train.gradient_checkpointing).toBe(true);

    // VRAM estimation parity: disabling GC doubles activation VRAM (+2.5 GB on Anima: 14.8 -> 17.3 GB)
    const gcOnEval = evaluateVramAndConflicts(anima, { gradientCheckpointing: true }, 22.5);
    const gcOffEval = evaluateVramAndConflicts(anima, { gradientCheckpointing: false }, 22.5);
    expect(gcOnEval.estimatedGb).toBe(14.8);
    expect(gcOffEval.estimate.batchActivationGb).toBe(5.0);
    expect(gcOffEval.estimatedGb).toBe(17.3);
    expect(gcOffEval.conflicts.filter((c) => c.severity === 'error')).toEqual([]);
    expect(evaluateVramAndConflicts(anima, { gradientCheckpointing: false }, 16).conflicts.some((c) => c.id === 'vram-budget-exceeded')).toBe(true);

    // Unsupported GC profile: 1.0x baseline VRAM, explicit true emits error conflict + valid autoFixPatch: { gradientCheckpointing: false }
    expect(evaluateVramAndConflicts(noGcProfile, { gradientCheckpointing: false }, 22.5).estimatedGb).toBe(14.8);
    const noGcConflict = evaluateVramAndConflicts(noGcProfile, { gradientCheckpointing: true }, 22.5);
    expect(noGcConflict.conflicts.some((c) => c.id === 'unsupported-gradient-checkpointing' && c.severity === 'error')).toBe(true);
    expect(noGcConflict.autoFixPatch).toMatchObject({ gradientCheckpointing: false });
    const noGcFixed = applyAutoFixSafely(noGcProfile, { gradientCheckpointing: true }, 22.5);
    expect(noGcFixed.converged).toBe(true);
    expect(noGcFixed.config.gradientCheckpointing).toBe(false);

    // Overflow on unsupported GC profile must NEVER suggest { gradientCheckpointing: true }
    const noGcNoTe: ModelProfile = {
      ...structuredClone(noGcProfile),
      capabilities: { ...structuredClone(noGcProfile.capabilities), supportsTeCache: false },
    };
    const overflowNoGc = evaluateVramAndConflicts(noGcNoTe, { batchSize: 2, gradientCheckpointing: false }, 16);
    expect(overflowNoGc.autoFixPatch?.gradientCheckpointing).toBeUndefined();
  });

  it('consumes seed (including 0) into YAML and PYTHONHASHSEED, omits when unset, and rejects invalid seeds', () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const animaRecipe = BUILTIN_RECIPES.find((r) => r.id === 'anima')!;

    // Omitted / null / empty string -> no fabricated seed in YAML or launch script
    for (const emptySeed of [undefined, null, '']) {
      const spec = makeSpec({ disableSampling: false, extraConfig: emptySeed === undefined ? {} : { seed: emptySeed } });
      const doc = YAML.parse(compileProfileConfig(anima, spec, BASE_RUN_CTX).yaml) as CompiledDoc;
      expect('seed' in doc.config.process[0]!.train).toBe(false);
      expect('seed' in doc.config.process[0]!.sample).toBe(false);
      const launch = buildLaunchScriptText(BASE_RUN_CTX, spec);
      expect(launch).not.toContain('PYTHONHASHSEED');
    }
    expect(buildLaunchScriptText(BASE_RUN_CTX)).not.toContain('PYTHONHASHSEED');

    // Explicit seed: 0 (must not be swallowed as falsy!), with sampling disabled vs enabled
    const specZeroNoSample = makeSpec({ disableSampling: true, extraConfig: { seed: 0 } });
    const docZeroNoSample = YAML.parse(compileProfileConfig(anima, specZeroNoSample, BASE_RUN_CTX).yaml) as CompiledDoc;
    expect(docZeroNoSample.config.process[0]!.train.seed).toBe(0);
    expect('seed' in docZeroNoSample.config.process[0]!.sample).toBe(false);
    expect(buildLaunchScriptText(BASE_RUN_CTX, specZeroNoSample)).toContain('export PYTHONHASHSEED=0');

    const specZeroSample = makeSpec({ disableSampling: false, extraConfig: { seed: 0 } });
    const docZeroSample = YAML.parse(compileProfileConfig(anima, specZeroSample, BASE_RUN_CTX).yaml) as CompiledDoc;
    expect(docZeroSample.config.process[0]!.train.seed).toBe(0);
    expect(docZeroSample.config.process[0]!.sample.seed).toBe(0);
    expect(buildLaunchScriptText(BASE_RUN_CTX, specZeroSample)).toContain('export PYTHONHASHSEED=0');

    // Positive integers up to MAX_INT32 (7357311 & 2147483647) + legacy path
    for (const validSeed of [7357311, 2_147_483_647]) {
      const spec = makeSpec({ disableSampling: false, extraConfig: { seed: validSeed } });
      const doc = YAML.parse(compileProfileConfig(anima, spec, BASE_RUN_CTX).yaml) as CompiledDoc;
      expect(doc.config.process[0]!.train.seed).toBe(validSeed);
      expect(doc.config.process[0]!.sample.seed).toBe(validSeed);
      expect(buildLaunchScriptText(BASE_RUN_CTX, spec)).toContain(`export PYTHONHASHSEED=${validSeed}`);

      const legacyDoc = YAML.parse(buildHeadlessYamlConfig(spec, animaRecipe, BASE_RUN_CTX)) as CompiledDoc;
      expect(legacyDoc.config.process[0]!.train.seed).toBe(validSeed);
      expect(legacyDoc.config.process[0]!.sample.seed).toBe(validSeed);
    }
    const legacyZero = YAML.parse(
      buildHeadlessYamlConfig(makeSpec({ disableSampling: false, extraConfig: { seed: 0 } }), animaRecipe, BASE_RUN_CTX),
    ) as CompiledDoc;
    expect(legacyZero.config.process[0]!.train.seed).toBe(0);
    expect(legacyZero.config.process[0]!.sample.seed).toBe(0);

    // Invalid seeds must throw explicitly in profile compiler, legacy compiler, and launch script builder
    for (const badSeed of [-1, 1.5, 2_147_483_648, Number.NaN, Number.POSITIVE_INFINITY, '   ', '-1', '1.5', 'abc', true, {}, []]) {
      const badSpec = makeSpec({ extraConfig: { seed: badSeed } });
      expect(() => compileProfileConfig(anima, badSpec, BASE_RUN_CTX), `profile seed=${String(badSeed)}`).toThrow(/seed|随机种子/);
      expect(() => buildHeadlessYamlConfig(badSpec, animaRecipe, BASE_RUN_CTX), `legacy seed=${String(badSeed)}`).toThrow(/seed|随机种子/);
      expect(() => buildLaunchScriptText(BASE_RUN_CTX, badSpec), `script seed=${String(badSeed)}`).toThrow(/seed|随机种子/);
    }
  });

  it('rejects unsupported capabilities without silent ignore and consumes all advanced fields across profile & legacy compilers', () => {
    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const restricted: ModelProfile = {
      ...structuredClone(anima),
      id: 'restricted-cap-profile',
      name: 'Restricted Capabilities',
      isBuiltin: false,
      capabilities: {
        supportsQuantize: false,
        quantizeModes: ['none'],
        supportsTeCache: false,
        supportsGradientCheckpointing: false,
        supportsMidSampling: false,
        supportsResume: false,
        supportedResolutions: [768, 1024],
      },
      defaults: {
        ...structuredClone(anima.defaults),
        quantizeMode: 'none',
        cacheTextEmbeddings: false,
        disableSampling: true,
      },
    };

    // Every unsupported capability must throw explicitly in compileProfileConfig
    expect(() =>
      compileProfileConfig(restricted, makeSpec({ cacheTextEmbeddings: true, extraConfig: {} }), BASE_RUN_CTX),
    ).toThrow(/不支持文本编码器缓存|cacheTextEmbeddings/);
    expect(() =>
      compileProfileConfig(restricted, makeSpec({ disableSampling: false, extraConfig: {} }), BASE_RUN_CTX),
    ).toThrow(/不支持训练中途采样|supportsMidSampling/);
    expect(() =>
      compileProfileConfig(
        restricted,
        makeSpec({ resumeCheckpointPath: '/tmp/ckpt.safetensors', extraConfig: {} }),
        BASE_RUN_CTX,
      ),
    ).toThrow(/不支持断点续训|supportsResume/);
    expect(() =>
      compileProfileConfig(restricted, makeSpec({ extraConfig: { gradientCheckpointing: true } }), BASE_RUN_CTX),
    ).toThrow(/不支持梯度检查点|gradientCheckpointing/);
    expect(() =>
      compileProfileConfig(restricted, makeSpec({ extraConfig: { quantizeTe: true } }), BASE_RUN_CTX),
    ).toThrow(/不支持.*量化|quantizeTe/);
    expect(() =>
      compileProfileConfig(restricted, makeSpec({ resolution: 512, extraConfig: {} }), BASE_RUN_CTX),
    ).toThrow(/不支持分辨率/);

    // evaluateVramAndConflicts surfaces error conflicts for all unsupported capabilities
    const capEval = evaluateVramAndConflicts(
      restricted,
      {
        gradientCheckpointing: true,
        cacheTextEmbeddings: true,
        disableSampling: false,
        resumeCheckpointPath: '/tmp/ckpt.safetensors',
        quantizeTe: true,
      },
      24,
    );
    const ids = capEval.conflicts.filter((c) => c.severity === 'error').map((c) => c.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'unsupported-gradient-checkpointing',
        'unsupported-te-cache',
        'unsupported-mid-sampling',
        'unsupported-resume',
        'unsupported-quantize-te',
      ]),
    );

    // Profile & legacy compilers faithfully consume scheduler, noiseScheduler, quantizeTe, sampleEvery, samplePrompts, dtype, optimizer
    const richSpec = makeSpec({
      disableSampling: false,
      saveEvery: 250,
      extraConfig: {
        dtype: 'fp16',
        optimizer: 'prodigy',
        scheduler: 'cosine',
        noiseScheduler: 'ddpm',
        quantizeMode: 'fp8',
        quantizeTe: false,
        sampleEvery: 125,
        samplePrompts: ['sks portrait', 'sks full body'],
        seed: 42,
        gradientCheckpointing: false,
      },
    });
    const richProfileDoc = YAML.parse(compileProfileConfig(anima, richSpec, BASE_RUN_CTX).yaml) as CompiledDoc;
    const p0 = richProfileDoc.config.process[0]!;
    expect(p0.train.dtype).toBe('fp16');
    expect(p0.train.optimizer).toBe('prodigy');
    expect(p0.train.lr_scheduler).toBe('cosine');
    expect(p0.train.noise_scheduler).toBe('ddpm');
    expect(p0.train.seed).toBe(42);
    expect(p0.train.gradient_checkpointing).toBe(false);
    expect(p0.model.qtype).toBe('fp8');
    expect(p0.model.quantize_te).toBe(false);
    expect(p0.sample.sample_every).toBe(125);
    expect(p0.sample.seed).toBe(42);
    expect(p0.sample.prompts).toEqual(['sks portrait', 'sks full body']);

    const animaRecipe = BUILTIN_RECIPES.find((r) => r.id === 'anima')!;
    const richLegacyDoc = YAML.parse(buildHeadlessYamlConfig(richSpec, animaRecipe, BASE_RUN_CTX)) as CompiledDoc;
    const l0 = richLegacyDoc.config.process[0]!;
    expect(l0.train.lr_scheduler).toBe('cosine');
    expect(l0.train.noise_scheduler).toBe('ddpm');
    expect(l0.train.seed).toBe(42);
    expect(l0.train.gradient_checkpointing).toBe(false);
    expect(l0.model.quantize_te).toBe(false);
    expect(l0.sample.sample_every).toBe(125);
    expect(l0.sample.seed).toBe(42);
    expect(l0.sample.prompts).toEqual(['sks portrait', 'sks full body']);

    // Invalid dtype / sampleEvery / non-string modelNameOrPath throw explicitly
    expect(() => compileProfileConfig(anima, makeSpec({ extraConfig: { dtype: 'int8' } }), BASE_RUN_CTX)).toThrow(/dtype/);
    expect(() => compileProfileConfig(anima, makeSpec({ extraConfig: { sampleEvery: 0 } }), BASE_RUN_CTX)).toThrow(/sampleEvery/);
    expect(() => compileProfileConfig(anima, makeSpec({ extraConfig: { modelNameOrPath: 123 } }), BASE_RUN_CTX)).toThrow(/modelNameOrPath/);

    // Every declared built-in field must reach the corresponding YAML value.
    const yamlFields: Partial<Record<string, readonly ['model' | 'train', string]>> = {
      modelNameOrPath: ['model', 'name_or_path'],
      optimizer: ['train', 'optimizer'],
      quantizeMode: ['model', 'qtype'],
      scheduler: ['train', 'lr_scheduler'],
      dtype: ['train', 'dtype'],
    };
    for (const profile of BUILTIN_PROFILES) {
      for (const field of profile.advancedFields) {
        const label = `builtin ${profile.id} advancedField ${field.key}`;
        const target = yamlFields[field.key];
        if (!target) throw new Error(`${label} has no YAML assertion`);
        const [section, key] = target;
        const value = field.key === 'modelNameOrPath'
          ? 'example-org/override-model'
          : field.options?.find((option) => option.value !== field.defaultValue)?.value ?? field.defaultValue;
        expect(value, label).toBeDefined();
        const spec = makeSpec({
          recipeId: profile.id,
          resolution: profile.defaults.resolution,
          extraConfig: { [field.key]: value },
        });
        const doc = YAML.parse(compileProfileConfig(profile, spec, BASE_RUN_CTX).yaml) as CompiledDoc;
        expect(doc.config.process[0]?.[section][key], label).toBe(value);
      }
    }
  });
});

describe('0029 P09 regression: graceful stop script status markers and exit codes', () => {
  const resolveBashExe = (): string => {
    if (process.platform === 'win32') {
      for (const candidate of [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      ]) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return 'bash';
  };
  const toSlash = (p: string): string => p.replace(/\\/g, '/');

  it('emits explicit status markers and non-zero exit codes (0/124/2) without letting cleanup mask failures', () => {
    const script = buildGracefulStopScriptText(BASE_RUN_CTX, 15);
    expect(script).toContain('STELAXIS_GRACEFUL_STOP_STATUS=not_running');
    expect(script).toContain('exit 2');
    expect(script).toContain('STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully');
    expect(script).toContain('exit 0');
    expect(script).toContain('STELAXIS_GRACEFUL_STOP_STATUS=forced_kill');
    expect(script).toContain('exit 124');
    expect(script).toContain('trap cleanup EXIT');
    expect(script).toContain('seq 1 15');
    expect(script).toContain('kill -USR1');
    expect(script).toContain('kill -TERM');
    expect(script).toContain('kill -KILL');
    expect(script.indexOf('STELAXIS_GRACEFUL_STOP_STATUS=forced_kill')).toBeLessThan(script.lastIndexOf('exit 124'));
    expect(buildGracefulStopScriptText(BASE_RUN_CTX, 999)).toContain('seq 1 300');
  });

  const spawnAsync = (
    command: string,
    args: readonly string[],
    options: { timeout?: number } = {},
  ): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(command, [...args], {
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

  it('executes graceful stop script in real bash across not_running (exit 2), exited_gracefully (exit 0), and forced_kill (exit 124)', async () => {
    const bashExe = resolveBashExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const makeCtx = (sub: string): { dir: string; ctx: RemoteTrainContext } => {
        const dir = path.join(tmpRoot, sub);
        fs.mkdirSync(dir, { recursive: true });
        return {
          dir,
          ctx: {
            runId: `run-${sub}`,
            remoteRunDir: toSlash(dir),
            remoteDatasetDir: toSlash(path.join(dir, 'dataset')),
            remoteOutputDir: toSlash(path.join(dir, 'output')),
            remoteSecretsPath: toSlash(path.join(dir, 'secrets.env')),
          },
        };
      };

      // 1. not_running: missing train.pid, non-numeric pid, pid=1, and dead pid -> exit 2 + STELAXIS_GRACEFUL_STOP_STATUS=not_running
      for (const [label, pidContent] of [
        ['missing-pid', null],
        ['non-numeric-pid', 'not-a-pid\n'],
        ['init-pid', '1\n'],
        ['dead-pid', '999999\n'],
      ] as const) {
        const { dir, ctx } = makeCtx(`headless-${label}`);
        if (pidContent !== null) fs.writeFileSync(path.join(dir, 'train.pid'), pidContent, 'utf8');
        const stopFile = path.join(dir, 'stop.sh');
        fs.writeFileSync(stopFile, buildGracefulStopScriptText(ctx, 1), 'utf8');
        const res = await spawnAsync(bashExe, [toSlash(stopFile)], { timeout: 10_000 });
        expect(res.status, label).toBe(2);
        expect(res.stdout, label).toContain('STELAXIS_GRACEFUL_STOP_STATUS=not_running');
        expect(fs.existsSync(path.join(dir, '.stelaxis_graceful_stop')), label).toBe(false);
      }

      // 2. exited_gracefully: live process responds to USR1 / run stop flag and exits within window -> exit 0
      {
        const { dir, ctx } = makeCtx('headless-graceful-ok');
        const stopFile = path.join(dir, 'stop.sh');
        fs.writeFileSync(stopFile, buildGracefulStopScriptText(ctx, 5), 'utf8');
        const dirPosix = toSlash(dir);
        const driver = [
          `bash -c 'trap "exit 0" USR1; echo $$ > "${dirPosix}/train.pid"; for _ in $(seq 1 100); do [ -f "${dirPosix}/.stelaxis_graceful_stop" ] && exit 0; sleep 0.05; done' >/dev/null 2>&1 &`,
          'DPID=$!',
          `for _ in $(seq 1 60); do [ -s "${dirPosix}/train.pid" ] && break; sleep 0.05; done`,
          `bash "${toSlash(stopFile)}"`,
          'RC=$?',
          'wait "$DPID" 2>/dev/null || true',
          'exit "$RC"',
        ].join('\n');
        const res = await spawnAsync(bashExe, ['-c', driver], { timeout: 15_000 });
        expect(res.status, res.stderr).toBe(0);
        expect(res.stdout).toContain('STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully');
        expect(fs.existsSync(path.join(dir, '.stelaxis_graceful_stop'))).toBe(false);
      }

      // 3. forced_kill: live process ignores USR1 and outlives graceSec=1 -> kill -TERM/-KILL, exit 124 + forced_kill
      {
        const { dir, ctx } = makeCtx('headless-forced-kill');
        const stopFile = path.join(dir, 'stop.sh');
        fs.writeFileSync(stopFile, buildGracefulStopScriptText(ctx, 1), 'utf8');
        const dirPosix = toSlash(dir);
        const driver = [
          `bash -c 'trap "" USR1; echo $$ > "${dirPosix}/train.pid"; sleep 30' >/dev/null 2>&1 &`,
          'DPID=$!',
          `for _ in $(seq 1 60); do [ -s "${dirPosix}/train.pid" ] && break; sleep 0.05; done`,
          `bash "${toSlash(stopFile)}"`,
          'RC=$?',
          'kill -KILL "$DPID" 2>/dev/null || true',
          'wait "$DPID" 2>/dev/null || true',
          'exit "$RC"',
        ].join('\n');
        const res = await spawnAsync(bashExe, ['-c', driver], { timeout: 15_000 });
        expect(res.status, res.stderr).toBe(124);
        expect(res.stdout).toContain('STELAXIS_GRACEFUL_STOP_STATUS=forced_kill');
        expect(fs.existsSync(path.join(dir, '.stelaxis_graceful_stop'))).toBe(false);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('0030 P09 regression: resume checkpoint remote dir ownership isolation', () => {
  it('sanitizes jobName for ai-toolkit resume and isolates non-resume paths outside remoteOutputDir', () => {
    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const eng = h.getEngine();
      expect(typeof eng.resolveCheckpointRemoteDir).toBe('function');

      const withResume = eng.resolveCheckpointRemoteDir!(
        makeSpec({ jobName: 'my_lora_job', resumeCheckpointPath: 'C:\\weights\\case_100.safetensors' }),
        BASE_RUN_CTX,
      );
      expect(withResume).toBe('/content/runs/r1/output/my_lora_job');

      const traversalResume = eng.resolveCheckpointRemoteDir!(
        makeSpec({ jobName: '../../evil\\job', resumeCheckpointPath: 'C:\\weights\\case_100.pt' }),
        BASE_RUN_CTX,
      );
      expect(traversalResume.startsWith('/content/runs/r1/output/')).toBe(true);
      expect(traversalResume).not.toContain('..');
      expect(traversalResume).not.toContain('\\');

      const withoutResume = eng.resolveCheckpointRemoteDir!(
        makeSpec({ jobName: 'my_lora_job', resumeCheckpointPath: undefined }),
        BASE_RUN_CTX,
      );
      expect(withoutResume).toBe('/content/runs/r1/resume');
      expect(withoutResume.startsWith(BASE_RUN_CTX.remoteOutputDir)).toBe(false);

      const blankResume = eng.resolveCheckpointRemoteDir!(
        makeSpec({ jobName: 'my_lora_job', resumeCheckpointPath: '   ' }),
        BASE_RUN_CTX,
      );
      expect(blankResume).toBe('/content/runs/r1/resume');
    } finally {
      h.cleanup();
    }
  });
});

interface SmokeCompletionPayload {
  version: number;
  kind: string;
  status: string;
  engine: string;
  runId: string;
  probeId: string;
  cuda: boolean;
  executedSteps: number;
  startStep?: number;
  endStep?: number;
  totalSteps?: number;
  forwardSteps?: number;
  backwardSteps?: number;
  optimizerSteps?: number;
  stepEvidenceSource?: string;
  peakVramGb?: number;
  peakVramSource?: string;
  stepDurationSec?: number;
  isolatedOutputDir?: string;
  savedCheckpoints?: number;
  reason?: string;
}

interface FakeRunInspection {
  argv: string[];
  smokeMode: string;
  smokeId: string;
  hfToken: string;
  resetPeakCalled: boolean;
  actualForwardCalls: number;
  actualBackwardCalls: number;
  actualOptimizerUpdates: number;
  actualExecutedSteps: number;
  step2Attempted: boolean;
  step2UpdateExecuted: boolean;
  kernelLiveTargetSteps?: number;
  kernelLiveSaveEvery?: number;
  kernelFinalStepNum?: number;
  config: {
    config: {
      name: string;
      process: Array<{
        training_folder: string;
        auto_resume?: unknown;
        resume_from_checkpoint?: unknown;
        drive_output_dir?: unknown;
        push_to_hub?: unknown;
        train: Record<string, unknown>;
        sample: Record<string, unknown>;
        save: Record<string, unknown>;
      }>;
    };
  };
}

describe('0034 P14 regression: real PyTorch/ai-toolkit 1-step evidence, resume counting, fail-closed guards & cleanup trap', () => {
  const GIB = 1024 ** 3;
  const FORMAL_SENTINEL = 'FORMAL_CHECKPOINT_BYTES_V1';
  const RESUME_SENTINEL = 'RESUME_INPUT_CHECKPOINT_BYTES_V1';
  const DRIVE_SENTINEL = 'DRIVE_OUTPUT_BYTES_V1';
  const MAIN_SECRETS_CONTENT = 'HF_TOKEN=hf_main_secret_must_survive\n';
  const SMOKE_SECRETS_CONTENT = 'HF_TOKEN=hf_smoke_ephemeral_secret\n';

  const toSlash = (p: string): string => p.replace(/\\/g, '/');

  const resolveBashExe = (): string => {
    if (process.platform === 'win32') {
      for (const candidate of [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      ]) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return 'bash';
  };

  const safeRmSync = (targetPath: string) => {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    } catch {
      // retry once more after brief sync pause handled by maxRetries above
    }
  };

  let cachedPythonExe: string | null = null;
  const resolvePythonExe = (): string => {
    if (cachedPythonExe) return cachedPythonExe;
    const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    for (const cand of candidates) {
      const probe = spawnSync(cand, ['-S', '-c', 'import sys; print(sys.executable)'], {
        encoding: 'utf8',
        timeout: 20_000,
      });
      const resolved = (probe.stdout ?? '').trim().split(/\r?\n/)[0]?.trim() ?? '';
      if (probe.status === 0 && resolved && fs.existsSync(resolved)) {
        cachedPythonExe = resolved;
        return resolved;
      }
    }
    throw new Error('Unable to locate a working offline Python interpreter');
  };

  const runProcessAsync = (
    command: string,
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
  ): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(command, [...args], {
        env: options.env,
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timeoutMs = options.timeoutMs ?? 120_000;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Process timed out after ${timeoutMs}ms: ${command}`));
      }, timeoutMs);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: code, stdout, stderr });
      });
    });

  const extractPyBlocks = (script: string): [string, string] => {
    const marker = "<<'PY'\n";
    const blocks: string[] = [];
    let cursor = 0;
    while (blocks.length < 2) {
      const start = script.indexOf(marker, cursor);
      if (start < 0) throw new Error(`Smoke script missing python heredoc #${blocks.length + 1}`);
      const bodyStart = start + marker.length;
      const end = script.indexOf('\nPY', bodyStart);
      if (end < 0) throw new Error(`Smoke script missing python heredoc terminator #${blocks.length + 1}`);
      blocks.push(script.slice(bodyStart, end));
      cursor = end + 3;
    }
    return [blocks[0]!, blocks[1]!];
  };

  const extractFirstPyBlock = (script: string): string => extractPyBlocks(script)[0];

  const parseSmokeResultLines = (stdout: string): SmokeCompletionPayload[] => {
    const out: SmokeCompletionPayload[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith(`${SMOKE_RESULT_PREFIX} `)) continue;
      out.push(JSON.parse(line.slice(SMOKE_RESULT_PREFIX.length + 1)) as SmokeCompletionPayload);
    }
    return out;
  };

  const createSmokeSandbox = (
    tmpRoot: string,
    subName: string,
    spec: TrainJobSpec,
    opts: { useMainSecretsPath?: boolean } = {},
  ) => {
    const base = path.join(tmpRoot, subName);
    const runDir = path.join(base, 'run');
    const datasetDir = path.join(runDir, 'dataset');
    const formalOutputDir = path.join(runDir, 'output');
    const resumeDir = path.join(runDir, 'resume');
    const driveOutputDir = path.join(base, 'drive_output');
    const kernelDir = path.join(base, 'kernel');
    const jobsProcessDir = path.join(kernelDir, 'jobs', 'process');
    const venvBinDir = path.join(kernelDir, '.venv', 'bin');
    const fakeSiteTorch = path.join(base, 'fake_site_torch');
    const fakeSiteNoTorch = path.join(base, 'fake_site_no_torch');
    const fakeSiteMinimalTorch = path.join(base, 'fake_site_minimal_torch');

    for (const dir of [
      runDir,
      datasetDir,
      formalOutputDir,
      resumeDir,
      driveOutputDir,
      jobsProcessDir,
      venvBinDir,
      fakeSiteTorch,
      fakeSiteNoTorch,
      fakeSiteMinimalTorch,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const formalSentinelPath = path.join(formalOutputDir, 'formal_model.safetensors');
    const resumeSentinelPath = path.join(resumeDir, 'char_step_0500.safetensors');
    const driveSentinelPath = path.join(driveOutputDir, 'drive_model.safetensors');
    const mainSecretsPath = path.join(runDir, 'secrets.env');
    const smokeSecretsPath = path.join(runDir, 'smoke_secrets.env');

    fs.writeFileSync(formalSentinelPath, FORMAL_SENTINEL, 'utf8');
    fs.writeFileSync(resumeSentinelPath, RESUME_SENTINEL, 'utf8');
    fs.writeFileSync(driveSentinelPath, DRIVE_SENTINEL, 'utf8');
    fs.writeFileSync(mainSecretsPath, MAIN_SECRETS_CONTENT, 'utf8');
    fs.writeFileSync(smokeSecretsPath, SMOKE_SECRETS_CONTENT, 'utf8');

    const runCtx: RemoteTrainContext = {
      runId: spec.runId,
      remoteRunDir: toSlash(runDir),
      remoteDatasetDir: toSlash(datasetDir),
      remoteOutputDir: toSlash(formalOutputDir),
      remoteSecretsPath: toSlash(opts.useMainSecretsPath ? mainSecretsPath : smokeSecretsPath),
      driveOutputDir: toSlash(driveOutputDir),
    };

    const anima = BUILTIN_PROFILES.find((p) => p.id === 'anima')!;
    const compiled = compileProfileConfig(anima, spec, runCtx);
    const parsedDoc = YAML.parse(compiled.yaml) as {
      config: Record<string, unknown> & { process: Array<Record<string, unknown>> };
    };
    parsedDoc.config.drive_output_dir = toSlash(driveOutputDir);
    parsedDoc.config.push_to_hub = true;
    parsedDoc.config.auto_resume = true;
    parsedDoc.config.resume_from_checkpoint = toSlash(resumeSentinelPath);
    const proc0 = parsedDoc.config.process[0]!;
    proc0.auto_resume = true;
    proc0.resume_from_checkpoint = toSlash(resumeSentinelPath);
    proc0.drive_output_dir = toSlash(driveOutputDir);
    proc0.sync_to_drive = true;
    proc0.output_dir = toSlash(formalOutputDir);
    const train0 = (proc0.train ?? {}) as Record<string, unknown>;
    train0.auto_resume = true;
    train0.resume_from_checkpoint = toSlash(resumeSentinelPath);
    train0.drive_output_dir = toSlash(driveOutputDir);
    proc0.train = train0;
    proc0.sample = {
      sample_every: 50,
      sample_at_first: true,
      prompts: ['sks_char portrait'],
    };
    proc0.save = {
      save_every: 100,
      max_step_saves_to_keep: 4,
      save_final: true,
      save_on_exit: true,
      drive_folder: toSlash(driveOutputDir),
    };

    const jobConfigPath = path.join(runDir, 'job_config.yaml');
    fs.writeFileSync(jobConfigPath, JSON.stringify(parsedDoc, null, 2), 'utf8');

    const fakeYamlPy = [
      'import json',
      'def safe_load(stream):',
      '    return json.load(stream) if hasattr(stream, "read") else json.loads(stream)',
      'def safe_dump(data, stream=None, **kwargs):',
      '    text = json.dumps(data, ensure_ascii=False, indent=2)',
      '    if stream is not None:',
      '        stream.write(text)',
      '        return None',
      '    return text',
    ].join('\n');
    for (const siteDir of [fakeSiteTorch, fakeSiteNoTorch, fakeSiteMinimalTorch]) {
      fs.writeFileSync(path.join(siteDir, 'yaml.py'), fakeYamlPy, 'utf8');
    }

    const cudaSnippet = [
      'import os, types',
      'class OutOfMemoryError(RuntimeError):',
      '    pass',
      'class _DeviceProps:',
      '    def __init__(self, name, total_memory):',
      '        self.name = name',
      '        self.total_memory = total_memory',
      'class _Cuda:',
      '    OutOfMemoryError = OutOfMemoryError',
      '    def __init__(self):',
      '        self._reset_called = False',
      '        init_peak = int(os.environ.get("FAKE_INITIAL_PEAK_BYTES", "0"))',
      '        self._max_alloc = init_peak',
      '        self._max_reserved = init_peak',
      '    def is_available(self):',
      '        return os.environ.get("FAKE_CUDA_AVAILABLE", "1") == "1"',
      '    def get_device_properties(self, idx=0):',
      '        total = int(os.environ.get("FAKE_TOTAL_MEM_BYTES", str(24 * (1024 ** 3))))',
      '        return _DeviceProps("NVIDIA L4 (offline double)", total)',
      '    def reset_peak_memory_stats(self, idx=0):',
      '        self._reset_called = True',
      '        self._max_alloc = 0',
      '        self._max_reserved = 0',
      '    def _record_step_memory(self, alloc_bytes, reserved_bytes):',
      '        if alloc_bytes > self._max_alloc: self._max_alloc = alloc_bytes',
      '        if reserved_bytes > self._max_reserved: self._max_reserved = reserved_bytes',
      '    def max_memory_allocated(self, idx=0):',
      '        return self._max_alloc',
      '    def max_memory_reserved(self, idx=0):',
      '        return self._max_reserved',
      '    def synchronize(self):',
      '        return None',
      'cuda = _Cuda()',
    ];

    fs.writeFileSync(path.join(fakeSiteMinimalTorch, 'torch.py'), cudaSnippet.join('\n'), 'utf8');

    const fakeTorchPy = [
      ...cudaSnippet,
      '_stelaxis_test_counters = {"forward": 0, "backward": 0, "optimizer": 0}',
      '_grad_enabled = [True]',
      '_fwd_hooks = []',
      '_opt_pre_hooks = []',
      '_opt_post_hooks = []',
      'class _HookHandle:',
      '    def __init__(self, bucket, fn):',
      '        self._bucket = bucket',
      '        self._fn = fn',
      '    def remove(self):',
      '        if self._fn in self._bucket:',
      '            self._bucket.remove(self._fn)',
      'def is_grad_enabled():',
      '    return _grad_enabled[0]',
      'class no_grad:',
      '    def __enter__(self):',
      '        self._prev = _grad_enabled[0]',
      '        _grad_enabled[0] = False',
      '        return self',
      '    def __exit__(self, exc_type, exc, tb):',
      '        _grad_enabled[0] = self._prev',
      '        return False',
      'def _autograd_backward(tensors, *args, **kwargs):',
      '    _stelaxis_test_counters["backward"] += 1',
      '    return None',
      'autograd = types.SimpleNamespace(backward=_autograd_backward)',
      'class Tensor:',
      '    def __init__(self, value=1.0, requires_grad=True):',
      '        self.value = value',
      '        self.requires_grad = requires_grad',
      '    def backward(self, *args, **kwargs):',
      '        return autograd.backward(self, *args, **kwargs)',
      'class Module:',
      '    def forward(self, *args, **kwargs):',
      '        raise NotImplementedError("Module.forward must be overridden")',
      '    def __call__(self, *args, **kwargs):',
      '        _stelaxis_test_counters["forward"] += 1',
      '        out = self.forward(*args, **kwargs)',
      '        for hook in list(_fwd_hooks):',
      '            hook(self, args, out)',
      '        return out',
      'class Optimizer:',
      '    def __init__(self, params=None):',
      '        self.params = list(params or [])',
      '        self.update_count = 0',
      '    def step(self, closure=None):',
      '        for hook in list(_opt_pre_hooks):',
      '            hook(self, (), {})',
      '        self.update_count += 1',
      '        _stelaxis_test_counters["optimizer"] += 1',
      '        for hook in list(_opt_post_hooks):',
      '            hook(self, (), {})',
      '        return None',
      'class AdamW(Optimizer):',
      '    def step(self, closure=None):',
      '        return super().step(closure)',
      'class CustomNoSuperOptimizer(Optimizer):',
      '    def step(self, closure=None):',
      '        for hook in list(_opt_pre_hooks):',
      '            hook(self, (), {})',
      '        self.update_count += 1',
      '        _stelaxis_test_counters["optimizer"] += 1',
      '        for hook in list(_opt_post_hooks):',
      '            hook(self, (), {})',
      '        return None',
      'def _reg_fwd(fn):',
      '    _fwd_hooks.append(fn)',
      '    return _HookHandle(_fwd_hooks, fn)',
      'def _reg_pre(fn):',
      '    _opt_pre_hooks.append(fn)',
      '    return _HookHandle(_opt_pre_hooks, fn)',
      'def _reg_post(fn):',
      '    _opt_post_hooks.append(fn)',
      '    return _HookHandle(_opt_post_hooks, fn)',
      '_use_global_hooks = os.environ.get("FAKE_TORCH_HOOK_MODE", "global") != "fallback"',
      'nn = types.SimpleNamespace(',
      '    Module=Module,',
      '    modules=types.SimpleNamespace(module=types.SimpleNamespace(register_module_forward_hook=_reg_fwd) if _use_global_hooks else types.SimpleNamespace()),',
      ')',
      'optim = types.SimpleNamespace(',
      '    Optimizer=Optimizer,',
      '    AdamW=AdamW,',
      '    CustomNoSuperOptimizer=CustomNoSuperOptimizer,',
      '    optimizer=types.SimpleNamespace(register_optimizer_step_pre_hook=_reg_pre, register_optimizer_step_post_hook=_reg_post) if _use_global_hooks else types.SimpleNamespace(),',
      ')',
    ].join('\n');
    fs.writeFileSync(path.join(fakeSiteTorch, 'torch.py'), fakeTorchPy, 'utf8');

    fs.writeFileSync(path.join(kernelDir, 'jobs', '__init__.py'), '', 'utf8');
    fs.writeFileSync(path.join(jobsProcessDir, '__init__.py'), '', 'utf8');
    const fakeBaseSdTrainProcessPy = [
      'import os, time, torch',
      'from types import SimpleNamespace',
      'class _KernelTinyModel(torch.nn.Module):',
      '    def forward(self, x):',
      '        return torch.Tensor(value=getattr(x, "value", 1.0) * 0.5, requires_grad=True)',
      'class BaseSDTrainProcess:',
      '    def __init__(self, process_id, job, config):',
      '        self.process_id = process_id',
      '        self.job = job',
      '        self.config = config',
      '        self.step_num = 0',
      '        self.train_config = SimpleNamespace(**dict(config.get("train", {})))',
      '        self.save_config = SimpleNamespace(**dict(config.get("save", {})))',
      '        self.sample_config = SimpleNamespace(**dict(config.get("sample", {})))',
      '        self.executed_steps = 0',
      '        self.step2_attempted = False',
      '        self.step2_update_executed = False',
      '        self.model = _KernelTinyModel()',
      '        self.optimizer = torch.optim.AdamW([])',
      '    def load_model(self):',
      '        self.step_num = int(os.environ.get("FAKE_KERNEL_STEP_NUM", "0"))',
      '    def hook_train_loop(self, grad_accum=1):',
      '        for _ in range(grad_accum):',
      '            loss = self.model(torch.Tensor(1.0))',
      '            loss.backward()',
      '        self.optimizer.step()',
      '        alloc = int(os.environ.get("FAKE_ALLOC_BYTES", str(int(11.5 * (1024 ** 3)))))',
      '        resv = int(os.environ.get("FAKE_RESERVED_BYTES", str(int(13.25 * (1024 ** 3)))))',
      '        torch.cuda._record_step_memory(alloc, resv)',
      '        self.step_num += 1',
      '        self.executed_steps += 1',
      '    def run(self):',
      '        self.load_model()',
      '        grad_accum = int(os.environ.get("FAKE_GRAD_ACCUM", "1"))',
      '        force_extra = os.environ.get("FAKE_KERNEL_FORCE_EXTRA", "0") == "1"',
      '        time.sleep(0.002)',
      '        while self.step_num < int(self.train_config.steps):',
      '            self.hook_train_loop(grad_accum=grad_accum)',
      '        if force_extra:',
      '            self.step2_attempted = True',
      '            self.hook_train_loop(grad_accum=1)',
      '            self.step2_update_executed = True',
    ].join('\n');
    fs.writeFileSync(
      path.join(jobsProcessDir, 'base_sd_train_process.py'),
      fakeBaseSdTrainProcessPy,
      'utf8',
    );

    const fakeRunPy = [
      'import copy, json, os, sys, time, torch, yaml',
      'executed_marker = os.environ.get("FAKE_RUN_EXECUTED_FILE", "")',
      'if executed_marker:',
      '    with open(executed_marker, "w", encoding="utf-8") as mf:',
      '        mf.write("executed\\n")',
      'cfg_path = sys.argv[1]',
      'with open(cfg_path, "r", encoding="utf-8") as f:',
      '    doc = yaml.safe_load(f)',
      'inspect_path = os.environ.get("FAKE_INSPECT_FILE", "")',
      'mode = os.environ.get("FAKE_RUN_MODE", "ok")',
      'grad_accum = int(os.environ.get("FAKE_GRAD_ACCUM", "1"))',
      'use_custom_opt = os.environ.get("FAKE_USE_CUSTOM_OPT", "0") == "1"',
      'state = {',
      '    "argv": sys.argv[:],',
      '    "smokeMode": os.environ.get("STELAXIS_SMOKE_MODE", ""),',
      '    "smokeId": os.environ.get("STELAXIS_SMOKE_ID", ""),',
      '    "hfToken": os.environ.get("HF_TOKEN", ""),',
      '    "resetPeakCalled": bool(getattr(torch.cuda, "_reset_called", False)),',
      '    "actualForwardCalls": 0,',
      '    "actualBackwardCalls": 0,',
      '    "actualOptimizerUpdates": 0,',
      '    "actualExecutedSteps": 0,',
      '    "step2Attempted": False,',
      '    "step2UpdateExecuted": False,',
      '    "config": copy.deepcopy(doc),',
      '}',
      'def _record_vram(alloc_override=None, resv_override=None):',
      '    alloc = alloc_override if alloc_override is not None else int(os.environ.get("FAKE_ALLOC_BYTES", str(int(11.5 * (1024 ** 3)))))',
      '    resv = resv_override if resv_override is not None else int(os.environ.get("FAKE_RESERVED_BYTES", str(int(13.25 * (1024 ** 3)))))',
      '    torch.cuda._record_step_memory(alloc, resv)',
      'class _TinyTrainModel(torch.nn.Module):',
      '    def forward(self, x):',
      '        return torch.Tensor(value=getattr(x, "value", 1.0) * 0.5, requires_grad=True)',
      'def _make_opt():',
      '    return torch.optim.CustomNoSuperOptimizer([]) if use_custom_opt else torch.optim.AdamW([])',
      'def _run_one_real_step(model, opt, accum=1, record_vram=True):',
      '    for _ in range(accum):',
      '        loss = model(torch.Tensor(1.0))',
      '        loss.backward()',
      '    opt.step()',
      '    if record_vram:',
      '        _record_vram()',
      '    state["actualExecutedSteps"] += 1',
      'try:',
      '    if mode == "sleep_cancel":',
      '        ready_file = os.environ.get("FAKE_READY_FILE", "")',
      '        if ready_file:',
      '            with open(ready_file, "w", encoding="utf-8") as f: f.write("ready\\n")',
      '        for _ in range(400):',
      '            time.sleep(0.05)',
      '    elif mode == "oom":',
      '        raise torch.cuda.OutOfMemoryError("CUDA out of memory. Tried to allocate 2.00 GiB")',
      '    elif mode == "pass":',
      '        pass',
      '    elif mode == "system_exit_0":',
      '        raise SystemExit(0)',
      '    elif mode == "alloc_only":',
      '        time.sleep(0.002)',
      '        _record_vram(1 * (1024 ** 3), 1 * (1024 ** 3))',
      '    elif mode == "no_grad_cache":',
      '        time.sleep(0.002)',
      '        model = _TinyTrainModel()',
      '        with torch.no_grad():',
      '            model(torch.Tensor(1.0))',
      '        _record_vram()',
      '    elif mode == "fwd_only":',
      '        time.sleep(0.002)',
      '        model = _TinyTrainModel()',
      '        model(torch.Tensor(1.0))',
      '        _record_vram()',
      '    elif mode == "fwd_bwd_only":',
      '        time.sleep(0.002)',
      '        model = _TinyTrainModel()',
      '        loss = model(torch.Tensor(1.0))',
      '        loss.backward()',
      '        _record_vram()',
      '    elif mode == "bare_opt":',
      '        time.sleep(0.002)',
      '        opt = _make_opt()',
      '        opt.step()',
      '        _record_vram()',
      '    elif mode == "forged_var":',
      '        time.sleep(0.002)',
      '        _record_vram()',
      '        __stelaxis_smoke_executed_steps__ = 1',
      '    elif mode == "explicit_zero":',
      '        time.sleep(0.002)',
      '        _record_vram()',
      '        __stelaxis_smoke_executed_steps__ = 0',
      '    elif mode == "explicit_zero_conflict":',
      '        time.sleep(0.002)',
      '        _run_one_real_step(_TinyTrainModel(), _make_opt(), accum=1, record_vram=True)',
      '        __stelaxis_smoke_executed_steps__ = 0',
      '    elif mode == "conflict_var_two":',
      '        time.sleep(0.002)',
      '        _run_one_real_step(_TinyTrainModel(), _make_opt(), accum=1, record_vram=True)',
      '        __stelaxis_smoke_executed_steps__ = 2',
      '    elif mode == "two_steps":',
      '        time.sleep(0.002)',
      '        model, opt = _TinyTrainModel(), _make_opt()',
      '        _run_one_real_step(model, opt, accum=1, record_vram=True)',
      '        state["step2Attempted"] = True',
      '        loss2 = model(torch.Tensor(2.0))',
      '        loss2.backward()',
      '        opt.step()',
      '        state["step2UpdateExecuted"] = True',
      '        state["actualExecutedSteps"] += 1',
      '    elif mode == "two_opt_steps":',
      '        time.sleep(0.002)',
      '        model, opt = _TinyTrainModel(), _make_opt()',
      '        _run_one_real_step(model, opt, accum=1, record_vram=True)',
      '        state["step2Attempted"] = True',
      '        opt.step()',
      '        state["step2UpdateExecuted"] = True',
      '        state["actualExecutedSteps"] += 1',
      '    elif mode == "zero_peak":',
      '        time.sleep(0.002)',
      '        _run_one_real_step(_TinyTrainModel(), _make_opt(), accum=1, record_vram=False)',
      '    elif mode == "leak_ckpt":',
      '        time.sleep(0.002)',
      '        _run_one_real_step(_TinyTrainModel(), _make_opt(), accum=1, record_vram=True)',
      '        out_dir = doc["config"]["process"][0]["training_folder"]',
      '        os.makedirs(out_dir, exist_ok=True)',
      '        with open(os.path.join(out_dir, "leaked_step_1.safetensors"), "wb") as lf: lf.write(b"BAD")',
      '    elif mode == "kernel_resume":',
      '        from jobs.process.base_sd_train_process import BaseSDTrainProcess',
      '        proc = BaseSDTrainProcess(0, None, doc["config"]["process"][0])',
      '        try:',
      '            proc.run()',
      '        finally:',
      '            state["kernelLiveTargetSteps"] = int(proc.train_config.steps)',
      '            state["kernelLiveSaveEvery"] = int(proc.save_config.save_every)',
      '            state["kernelFinalStepNum"] = int(proc.step_num)',
      '            state["actualExecutedSteps"] = int(proc.executed_steps)',
      '            state["step2Attempted"] = bool(proc.step2_attempted)',
      '            state["step2UpdateExecuted"] = bool(proc.step2_update_executed)',
      '    else:',
      '        time.sleep(0.002)',
      '        planned = int(doc["config"]["process"][0]["train"]["steps"])',
      '        model, opt = _TinyTrainModel(), _make_opt()',
      '        for _ in range(planned):',
      '            _run_one_real_step(model, opt, accum=grad_accum, record_vram=True)',
      'finally:',
      '    counters = getattr(torch, "_stelaxis_test_counters", {})',
      '    state["actualForwardCalls"] = int(counters.get("forward", 0))',
      '    state["actualBackwardCalls"] = int(counters.get("backward", 0))',
      '    state["actualOptimizerUpdates"] = int(counters.get("optimizer", 0))',
      '    if inspect_path:',
      '        with open(inspect_path, "w", encoding="utf-8") as inf:',
      '            json.dump(state, inf, ensure_ascii=False)',
    ].join('\n');
    fs.writeFileSync(path.join(kernelDir, 'run.py'), fakeRunPy, 'utf8');

    const pyExePosix = toSlash(resolvePythonExe());
    const pyShimPath = path.join(venvBinDir, 'python');
    const escapedPy = pyExePosix.replace(/'/g, "'\\''");
    fs.writeFileSync(pyShimPath, `#!/usr/bin/env bash\nexec '${escapedPy}' -S "$@"\n`, { encoding: 'utf8', mode: 0o755 });

    const inspectPath = path.join(base, 'inspect.json');
    const readyPath = path.join(base, 'ready.flag');
    const runExecutedPath = path.join(base, 'run_executed.flag');
    const scriptPath = path.join(base, 'smoke.sh');

    const assertPreserved = (expectSmokeSecretsDeleted: boolean) => {
      expect(fs.readFileSync(formalSentinelPath, 'utf8')).toBe(FORMAL_SENTINEL);
      expect(fs.readdirSync(formalOutputDir)).toEqual(['formal_model.safetensors']);
      expect(fs.readFileSync(resumeSentinelPath, 'utf8')).toBe(RESUME_SENTINEL);
      expect(fs.readdirSync(resumeDir)).toEqual(['char_step_0500.safetensors']);
      expect(fs.readFileSync(driveSentinelPath, 'utf8')).toBe(DRIVE_SENTINEL);
      expect(fs.readdirSync(driveOutputDir)).toEqual(['drive_model.safetensors']);
      expect(fs.existsSync(mainSecretsPath)).toBe(true);
      expect(fs.readFileSync(mainSecretsPath, 'utf8')).toBe(MAIN_SECRETS_CONTENT);
      const leftoverSmokeDirs = fs.readdirSync(runDir).filter((n) => n.startsWith('.stelaxis_smoke_'));
      expect(leftoverSmokeDirs).toEqual([]);
      if (expectSmokeSecretsDeleted) {
        expect(fs.existsSync(smokeSecretsPath)).toBe(false);
      }
    };

    return {
      base,
      runDir,
      jobConfigPath,
      formalOutputDir,
      driveOutputDir,
      kernelDir,
      pyShimPath,
      fakeSiteTorch,
      fakeSiteNoTorch,
      fakeSiteMinimalTorch,
      inspectPath,
      readyPath,
      runExecutedPath,
      scriptPath,
      runCtx,
      assertPreserved,
    };
  };

  /** Runs verbatim Block 1 + Block 2 extracted from buildSmokeTestScriptText via offline python -S (zero bash startup overhead). */
  const runGeneratedPyBlocks = async (
    script: string,
    sb: ReturnType<typeof createSmokeSandbox>,
    spec: TrainJobSpec,
    probeId: string,
    extraEnv: Record<string, string>,
  ) => {
    const pyExe = resolvePythonExe();
    const [block1, block2] = extractPyBlocks(script);
    const smokeDir = path.join(sb.runDir, `.stelaxis_smoke_${probeId}`);
    const smokeOut = path.join(smokeDir, 'output');
    const smokeCfg = path.join(smokeDir, 'smoke_config.yaml');
    const smokeResult = path.join(smokeDir, 'smoke_result.json');
    fs.mkdirSync(smokeOut, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      STELAXIS_RUN_ID: spec.runId,
      STELAXIS_SMOKE_ID: probeId,
      STELAXIS_ENGINE_ID: HEADLESS_ENGINE_ID,
      STELAXIS_SMOKE_MODE: '1',
      STELAXIS_CFG: toSlash(sb.jobConfigPath),
      STELAXIS_JOB: spec.jobName,
      STELAXIS_FORMAL_OUT: sb.runCtx.remoteOutputDir,
      STELAXIS_DRIVE_OUT: sb.runCtx.driveOutputDir ?? '',
      STELAXIS_SMOKE_OUT: toSlash(smokeOut),
      STELAXIS_SMOKE_CFG: toSlash(smokeCfg),
      STELAXIS_SMOKE_RESULT: toSlash(smokeResult),
      PYTHONPATH: sb.fakeSiteTorch,
      FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
      FAKE_CUDA_AVAILABLE: '1',
      FAKE_TOTAL_MEM_BYTES: String(24 * GIB),
      FAKE_INITIAL_PEAK_BYTES: String(19 * GIB),
      FAKE_ALLOC_BYTES: String(Math.round(14.0 * GIB)),
      FAKE_RESERVED_BYTES: String(Math.round(15.5 * GIB)),
      ...extraEnv,
    };
    try {
      const r1 = await runProcessAsync(pyExe, ['-S', '-c', block1], { env, cwd: sb.kernelDir, timeoutMs: 45_000 });
      if (r1.status !== 0) return r1;
      return await runProcessAsync(pyExe, ['-S', '-c', block2], { env, cwd: sb.kernelDir, timeoutMs: 45_000 });
    } finally {
      safeRmSync(smokeDir);
    }
  };

  it('parses resume step hints, sanitizes probe IDs, guards main secrets.env, and exposes supportsOneStepSmoke capability', () => {
    expect(extractResumeStepHint(makeSpec({ resumeCheckpointPath: undefined }))).toBe(0);
    expect(extractResumeStepHint(makeSpec({ resumeCheckpointPath: '   ' }))).toBe(0);
    expect(extractResumeStepHint(makeSpec({ resumeCheckpointPath: '/content/weights/char_step_0500.safetensors' }))).toBe(500);
    expect(extractResumeStepHint(makeSpec({ resumeCheckpointPath: 'C:\\weights\\lora_steps-001200.safetensors' }))).toBe(1200);
    expect(extractResumeStepHint(makeSpec({ resumeCheckpointPath: '/content/runs/r1/step_00250/model.safetensors' }))).toBe(250);
    expect(extractResumeStepHint(makeSpec({ resumeCheckpointPath: '/content/weights/char_000750.safetensors' }))).toBe(750);
    expect(extractResumeStepHint(makeSpec({ resumeCheckpointPath: '/content/weights/char_rank32.safetensors' }))).toBe(0);
    expect(
      extractResumeStepHint(
        makeSpec({ resumeCheckpointPath: '/content/weights/plain_lora.safetensors', extraConfig: { resumeStep: 320 } }),
      ),
    ).toBe(320);

    expect(
      resolveSmokeProbeId(makeSpec({ extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-valid-9a8b' } }), BASE_RUN_CTX),
    ).toBe('smoke-valid-9a8b');
    for (const unsafeProbe of ['../escape', 'smoke;id', 'a/b', 'has space', '']) {
      const sanitized = resolveSmokeProbeId(
        makeSpec({ extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: unsafeProbe } }),
        BASE_RUN_CTX,
      );
      expect(sanitized).toMatch(/^smoke-[A-Za-z0-9_-]+-[0-9a-f]{8}$/);
      expect(sanitized).not.toContain('..');
      expect(sanitized).not.toContain('/');
      expect(sanitized).not.toContain(';');
    }

    expect(isMainSecretsPath('/content/runs/r1/secrets.env', '/content/runs/r1')).toBe(true);
    expect(isMainSecretsPath('/content/runs/r1/smoke_secrets.env', '/content/runs/r1')).toBe(false);

    const h = createFakeContext();
    try {
      plugin.activate(h.ctx);
      const eng = h.getEngine() as TrainingEngine & {
        supportsOneStepSmoke?: boolean;
        smokeCapability?: string;
        supportsOneStepSmokeForSpec?: () => boolean;
      };
      expect(eng.supportsOneStepSmoke).toBe(true);
      expect(eng.smokeCapability).toBe('one_step_train');
      expect(eng.supportsOneStepSmokeForSpec?.()).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("rewrites smoke_config.yaml cleanly via standalone first <<'PY' block with constant steps=1 and save_every=1000000 regardless of resumeCheckpointPath", async () => {
    const pyExe = resolvePythonExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const runStandalonePy = async (script: string, cfgIn: Record<string, unknown>, jobName: string) => {
        const cfgFile = path.join(tmpRoot, `in-${jobName}.json`);
        const smokeFile = path.join(tmpRoot, `out-${jobName}.json`);
        fs.writeFileSync(cfgFile, JSON.stringify(cfgIn), 'utf8');
        const header = [
          'import sys, types, json',
          'N = types.SimpleNamespace',
          'sys.modules["torch"] = N(cuda=N(is_available=lambda: True, get_device_properties=lambda i: N(name="L4")))',
          'sys.modules["yaml"] = N(safe_load=json.load, safe_dump=lambda d, f, **kw: json.dump(d, f))',
        ].join('\n');
        const pyRes = await runProcessAsync(pyExe, ['-I', '-S', '-c', `${header}\n${extractFirstPyBlock(script)}`], {
          timeoutMs: 45_000,
          env: {
            SystemRoot: process.env.SystemRoot ?? '',
            PATH: process.env.PATH ?? '',
            PYTHONUTF8: '1',
            STELAXIS_CFG: cfgFile,
            STELAXIS_SMOKE_CFG: smokeFile,
            STELAXIS_JOB: jobName,
          },
        });
        expect(pyRes.status, pyRes.stderr).toBe(0);
        return JSON.parse(fs.readFileSync(smokeFile, 'utf8')) as {
          config: Record<string, unknown> & {
            name: string;
            process: Array<
              Record<string, unknown> & {
                training_folder: string;
                auto_resume?: unknown;
                resume_from_checkpoint?: unknown;
                train: Record<string, unknown>;
                sample: Record<string, unknown>;
                save: Record<string, unknown>;
              }
            >;
          };
        };
      };

      const baseCfg = {
        config: {
          name: 'formal_job',
          drive_output_dir: '/content/drive/MyDrive/Stelaxis/formal_job',
          push_to_hub: true,
          auto_resume: true,
          resume_from_checkpoint: '/content/runs/r1/output/formal_job/step_0500.safetensors',
          process: [
            {
              training_folder: BASE_RUN_CTX.remoteOutputDir,
              auto_resume: true,
              resume_from_checkpoint: '/content/runs/r1/output/formal_job/step_0500.safetensors',
              drive_output_dir: '/content/drive/MyDrive/Stelaxis/formal_job',
              sync_to_drive: true,
              train: { steps: 1000, disable_sampling: false, auto_resume: true, resume_from_checkpoint: '/old' },
              sample: { sample_every: 50, sample_at_first: true, prompts: ['sks portrait'] },
              save: { save_every: 100, max_step_saves_to_keep: 4, save_final: true, save_on_exit: true },
            },
          ],
        },
      };

      const matrix: ReadonlyArray<{
        jobName: string;
        probeId: string;
        resumeCheckpointPath?: string;
      }> = [
        { jobName: 'formal_job', probeId: 'smoke-py-noresume' },
        { jobName: 'formal_job_r8', probeId: 'smoke-py-r8', resumeCheckpointPath: '/content/weights/char_step_0008.safetensors' },
        { jobName: 'formal_job_r500', probeId: 'smoke-py-r500', resumeCheckpointPath: '/content/weights/char_step_0500.safetensors' },
        { jobName: 'formal_job_r50k', probeId: 'smoke-py-r50k', resumeCheckpointPath: '/content/weights/char_step_50000.safetensors' },
        { jobName: 'formal_job_v2', probeId: 'smoke-py-v2', resumeCheckpointPath: '/content/weights/final_v2.safetensors' },
        { jobName: 'formal_job_fake99k', probeId: 'smoke-py-fake99k', resumeCheckpointPath: '/content/weights/fake_step_99999.safetensors' },
      ];

      for (const tc of matrix) {
        const script = buildSmokeTestScriptText(
          makeSpec({
            jobName: tc.jobName,
            resumeCheckpointPath: tc.resumeCheckpointPath,
            extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: tc.probeId },
          }),
          BASE_RUN_CTX,
        );
        const doc = await runStandalonePy(script, structuredClone(baseCfg), tc.jobName);
        const proc = doc.config.process[0]!;
        expect(doc.config.name, tc.jobName).toBe(`__stelaxis_smoke__${tc.jobName}__${tc.probeId}`);
        expect(doc.config.name, tc.jobName).not.toBe(tc.jobName);
        expect(doc.config.drive_output_dir, tc.jobName).toBeUndefined();
        expect(doc.config.push_to_hub, tc.jobName).toBeUndefined();
        expect(proc.training_folder, tc.jobName).toBe(`/content/runs/r1/.stelaxis_smoke_${tc.probeId}/output`);
        expect(proc.training_folder, tc.jobName).not.toBe(BASE_RUN_CTX.remoteOutputDir);
        expect(proc.training_folder.startsWith(BASE_RUN_CTX.remoteOutputDir), tc.jobName).toBe(false);
        expect(proc.auto_resume, tc.jobName).toBe(false);
        expect(proc.resume_from_checkpoint, tc.jobName).toBeNull();
        expect(proc.drive_output_dir, tc.jobName).toBeUndefined();
        expect(proc.sync_to_drive, tc.jobName).toBeUndefined();
        expect(proc.train.steps, tc.jobName).toBe(1);
        expect(proc.train.disable_sampling, tc.jobName).toBe(true);
        expect(proc.train.auto_resume, tc.jobName).toBe(false);
        expect(proc.train.resume_from_checkpoint, tc.jobName).toBeNull();
        expect(proc.sample.sample_every, tc.jobName).toBe(999999999);
        expect(proc.sample.prompts, tc.jobName).toEqual([]);
        expect(proc.sample.sample_at_first, tc.jobName).toBeUndefined();
        expect(proc.save.save_every, tc.jobName).toBe(1_000_000);
        expect(proc.save.max_step_saves_to_keep, tc.jobName).toBe(0);
        expect(proc.save.save_final, tc.jobName).toBe(false);
        expect(proc.save.save_on_exit, tc.jobName).toBe(false);
      }
    } finally {
      safeRmSync(tmpRoot);
    }
  }, 60_000);

  it('executes real 1-step PyTorch training (full bash 0->1, grad_accum=4 single update, and fallback optimizer hooks) without fake variables or pre-written JSON', async () => {
    const bashExe = resolveBashExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const cases: ReadonlyArray<{
        label: string;
        probeId: string;
        gradAccum: number;
        hookMode: 'global' | 'fallback';
        useCustomOpt: boolean;
        allocGb: number;
        reservedGb: number;
        viaBash: boolean;
      }> = [
        { label: 'real-1step-0to1', probeId: 'smoke-e2e-01', gradAccum: 1, hookMode: 'global', useCustomOpt: false, allocGb: 11.5, reservedGb: 13.25, viaBash: true },
        { label: 'real-1step-grad-accum-4', probeId: 'smoke-e2e-ga4', gradAccum: 4, hookMode: 'global', useCustomOpt: false, allocGb: 12.25, reservedGb: 14.5, viaBash: true },
        { label: 'real-1step-fallback-custom-opt', probeId: 'smoke-e2e-fb', gradAccum: 1, hookMode: 'fallback', useCustomOpt: true, allocGb: 10.5, reservedGb: 12.0, viaBash: false },
      ];

      for (const tc of cases) {
        const spec = makeSpec({
          runId: `run-${tc.label}`,
          jobName: 'formal_job',
          gradAccum: tc.gradAccum,
          extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: tc.probeId },
        });
        const sb = createSmokeSandbox(tmpRoot, tc.label, spec);
        const script = buildSmokeTestScriptText(spec, sb.runCtx);
        fs.writeFileSync(sb.scriptPath, script, 'utf8');

        const extraEnv: Record<string, string> = {
          FAKE_ALLOC_BYTES: String(Math.round(tc.allocGb * GIB)),
          FAKE_RESERVED_BYTES: String(Math.round(tc.reservedGb * GIB)),
          FAKE_GRAD_ACCUM: String(tc.gradAccum),
          FAKE_TORCH_HOOK_MODE: tc.hookMode,
          FAKE_USE_CUSTOM_OPT: tc.useCustomOpt ? '1' : '0',
          FAKE_RUN_MODE: 'ok',
        };

        const res = tc.viaBash
          ? await runProcessAsync(bashExe, [toSlash(sb.scriptPath)], {
              timeoutMs: 120_000,
              env: {
                ...process.env,
                PYTHONUTF8: '1',
                PYTHONIOENCODING: 'utf-8',
                STELAXIS_KERNEL_DIR: toSlash(sb.kernelDir),
                STELAXIS_PYTHON_BIN: toSlash(sb.pyShimPath),
                PYTHONPATH: sb.fakeSiteTorch,
                FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
                FAKE_CUDA_AVAILABLE: '1',
                FAKE_TOTAL_MEM_BYTES: String(24 * GIB),
                FAKE_INITIAL_PEAK_BYTES: String(20 * GIB),
                ...extraEnv,
              },
            })
          : await runGeneratedPyBlocks(script, sb, spec, tc.probeId, extraEnv);

        expect(res.status, `${tc.label}: stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(0);
        if (tc.viaBash) {
          expect(res.stdout, tc.label).toContain('[+] STELAXIS_SMOKE_TEST_OK');
        }
        expect(res.stdout, tc.label).not.toContain('\uFFFD');

        const records = parseSmokeResultLines(res.stdout);
        expect(records, tc.label).toHaveLength(1);
        const rec = records[0]!;
        expect(rec, tc.label).toMatchObject({
          version: 1,
          kind: 'one_step_train',
          status: 'ok',
          engine: HEADLESS_ENGINE_ID,
          runId: `run-${tc.label}`,
          probeId: tc.probeId,
          cuda: true,
          executedSteps: 1,
          startStep: 0,
          endStep: 1,
          totalSteps: 1,
          forwardSteps: tc.gradAccum,
          backwardSteps: tc.gradAccum,
          optimizerSteps: 1,
          stepEvidenceSource: 'pytorch_hooks',
          peakVramSource: 'cuda_max_memory',
          savedCheckpoints: 0,
        });
        expect(rec.peakVramGb, tc.label).toBeCloseTo(tc.reservedGb, 2);
        expect(rec.peakVramGb, tc.label).not.toBe(24);
        expect(typeof rec.stepDurationSec, tc.label).toBe('number');
        expect(rec.stepDurationSec!, tc.label).toBeGreaterThan(0);
        expect(rec.isolatedOutputDir, tc.label).toBe(`${toSlash(sb.runDir)}/.stelaxis_smoke_${tc.probeId}/output`);
        expect(rec.isolatedOutputDir?.startsWith(sb.runCtx.remoteOutputDir), tc.label).toBe(false);
        expect(rec.isolatedOutputDir?.startsWith(sb.runCtx.driveOutputDir!), tc.label).toBe(false);

        const inspected = JSON.parse(fs.readFileSync(sb.inspectPath, 'utf8')) as FakeRunInspection;
        expect(inspected.resetPeakCalled, tc.label).toBe(true);
        expect(inspected.smokeMode, tc.label).toBe('1');
        expect(inspected.smokeId, tc.label).toBe(tc.probeId);
        if (tc.viaBash) {
          expect(inspected.hfToken, tc.label).toBe('hf_smoke_ephemeral_secret');
        }
        expect(inspected.actualForwardCalls, tc.label).toBe(tc.gradAccum);
        expect(inspected.actualBackwardCalls, tc.label).toBe(tc.gradAccum);
        expect(inspected.actualOptimizerUpdates, tc.label).toBe(1);
        expect(inspected.actualExecutedSteps, tc.label).toBe(1);
        const proc0 = inspected.config.config.process[0]!;
        expect(proc0.train.steps, tc.label).toBe(1);
        expect(proc0.save.save_every, tc.label).toBe(1_000_000);
        expect(proc0.train.disable_sampling, tc.label).toBe(true);
        expect(proc0.train.auto_resume, tc.label).toBe(false);
        expect(proc0.train.resume_from_checkpoint, tc.label).toBeNull();

        sb.assertPreserved(tc.viaBash);
      }
    } finally {
      safeRmSync(tmpRoot);
    }
  }, 180_000);

  it('rejects all fake-step and incomplete-training patterns with non-zero exit and zero STELAXIS_SMOKE_TEST_OK', async () => {
    const bashExe = resolveBashExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const cases: ReadonlyArray<{
        label: string;
        runMode: string;
        expectedExit: number;
        expectedForward: number;
        expectedBackward: number;
        expectedOptimizer: number;
        expectedExecutedSteps: number;
        viaBash?: boolean;
      }> = [
        { label: 'noop-pass', runMode: 'pass', expectedExit: 2, expectedForward: 0, expectedBackward: 0, expectedOptimizer: 0, expectedExecutedSteps: 0, viaBash: true },
        { label: 'early-system-exit-0', runMode: 'system_exit_0', expectedExit: 2, expectedForward: 0, expectedBackward: 0, expectedOptimizer: 0, expectedExecutedSteps: 0 },
        { label: 'alloc-only-1gib', runMode: 'alloc_only', expectedExit: 2, expectedForward: 0, expectedBackward: 0, expectedOptimizer: 0, expectedExecutedSteps: 0 },
        { label: 'no-grad-cache-only', runMode: 'no_grad_cache', expectedExit: 2, expectedForward: 0, expectedBackward: 0, expectedOptimizer: 0, expectedExecutedSteps: 0 },
        { label: 'forward-only', runMode: 'fwd_only', expectedExit: 2, expectedForward: 1, expectedBackward: 0, expectedOptimizer: 0, expectedExecutedSteps: 0 },
        { label: 'fwd-bwd-no-opt', runMode: 'fwd_bwd_only', expectedExit: 2, expectedForward: 1, expectedBackward: 1, expectedOptimizer: 0, expectedExecutedSteps: 0 },
        { label: 'bare-opt-no-fwd-bwd', runMode: 'bare_opt', expectedExit: 2, expectedForward: 0, expectedBackward: 0, expectedOptimizer: 1, expectedExecutedSteps: 0 },
        { label: 'forged-var-1-no-train', runMode: 'forged_var', expectedExit: 2, expectedForward: 0, expectedBackward: 0, expectedOptimizer: 0, expectedExecutedSteps: 0, viaBash: true },
        { label: 'explicit-zero-no-train', runMode: 'explicit_zero', expectedExit: 2, expectedForward: 0, expectedBackward: 0, expectedOptimizer: 0, expectedExecutedSteps: 0 },
        { label: 'explicit-zero-conflict', runMode: 'explicit_zero_conflict', expectedExit: 2, expectedForward: 1, expectedBackward: 1, expectedOptimizer: 1, expectedExecutedSteps: 0 },
        { label: 'conflict-var-2', runMode: 'conflict_var_two', expectedExit: 4, expectedForward: 1, expectedBackward: 1, expectedOptimizer: 1, expectedExecutedSteps: 2 },
      ];

      for (const tc of cases) {
        const probeId = `smoke-${tc.label}`;
        const spec = makeSpec({
          runId: `run-${tc.label}`,
          jobName: 'formal_job',
          extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: probeId },
        });
        const sb = createSmokeSandbox(tmpRoot, tc.label, spec);
        const script = buildSmokeTestScriptText(spec, sb.runCtx);
        fs.writeFileSync(sb.scriptPath, script, 'utf8');

        const res = tc.viaBash
          ? await runProcessAsync(bashExe, [toSlash(sb.scriptPath)], {
              timeoutMs: 120_000,
              env: {
                ...process.env,
                PYTHONUTF8: '1',
                PYTHONIOENCODING: 'utf-8',
                STELAXIS_KERNEL_DIR: toSlash(sb.kernelDir),
                STELAXIS_PYTHON_BIN: toSlash(sb.pyShimPath),
                PYTHONPATH: sb.fakeSiteTorch,
                FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
                FAKE_CUDA_AVAILABLE: '1',
                FAKE_TOTAL_MEM_BYTES: String(24 * GIB),
                FAKE_ALLOC_BYTES: String(Math.round(10 * GIB)),
                FAKE_RESERVED_BYTES: String(Math.round(12 * GIB)),
                FAKE_RUN_MODE: tc.runMode,
              },
            })
          : await runGeneratedPyBlocks(script, sb, spec, probeId, {
              FAKE_ALLOC_BYTES: String(Math.round(10 * GIB)),
              FAKE_RESERVED_BYTES: String(Math.round(12 * GIB)),
              FAKE_RUN_MODE: tc.runMode,
            });

        expect(res.status, `${tc.label}: stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(tc.expectedExit);
        expect(res.stdout, tc.label).not.toContain('STELAXIS_SMOKE_TEST_OK');

        const records = parseSmokeResultLines(res.stdout);
        expect(records, tc.label).toHaveLength(1);
        expect(records[0], tc.label).toMatchObject({
          version: 1,
          kind: 'one_step_train',
          status: 'error',
          engine: HEADLESS_ENGINE_ID,
          cuda: true,
          executedSteps: tc.expectedExecutedSteps,
          forwardSteps: tc.expectedForward,
          backwardSteps: tc.expectedBackward,
          optimizerSteps: tc.expectedOptimizer,
        });
        expect(typeof records[0]!.reason, tc.label).toBe('string');
        expect(records[0]!.reason!.length, tc.label).toBeGreaterThan(0);

        if (tc.runMode === 'no_grad_cache') {
          const inspected = JSON.parse(fs.readFileSync(sb.inspectPath, 'utf8')) as FakeRunInspection;
          expect(inspected.actualForwardCalls).toBe(1);
          expect(inspected.actualBackwardCalls).toBe(0);
          expect(inspected.actualOptimizerUpdates).toBe(0);
        }

        sb.assertPreserved(Boolean(tc.viaBash));
      }
    } finally {
      safeRmSync(tmpRoot);
    }
  }, 180_000);

  it('blocks attempted 2nd training step before execution (exit 4) with zero 2nd parameter update across PyTorch & BaseSDTrainProcess', async () => {
    const bashExe = resolveBashExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const cases: ReadonlyArray<{
        label: string;
        runMode: string;
        viaBash?: boolean;
        extraEnv?: Record<string, string>;
      }> = [
        { label: 'two-steps-bwd-block', runMode: 'two_steps', viaBash: true },
        { label: 'two-steps-opt-block', runMode: 'two_opt_steps' },
        {
          label: 'two-steps-kernel-block',
          runMode: 'kernel_resume',
          extraEnv: { FAKE_KERNEL_STEP_NUM: '8', FAKE_KERNEL_FORCE_EXTRA: '1' },
        },
      ];

      for (const tc of cases) {
        const probeId = `smoke-${tc.label}`;
        const spec = makeSpec({
          runId: `run-${tc.label}`,
          jobName: 'formal_job',
          resumeCheckpointPath: tc.runMode === 'kernel_resume' ? '/content/weights/char_step_0008.safetensors' : undefined,
          extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: probeId },
        });
        const sb = createSmokeSandbox(tmpRoot, tc.label, spec);
        const script = buildSmokeTestScriptText(spec, sb.runCtx);
        fs.writeFileSync(sb.scriptPath, script, 'utf8');

        const res = tc.viaBash
          ? await runProcessAsync(bashExe, [toSlash(sb.scriptPath)], {
              timeoutMs: 120_000,
              env: {
                ...process.env,
                PYTHONUTF8: '1',
                PYTHONIOENCODING: 'utf-8',
                STELAXIS_KERNEL_DIR: toSlash(sb.kernelDir),
                STELAXIS_PYTHON_BIN: toSlash(sb.pyShimPath),
                PYTHONPATH: sb.fakeSiteTorch,
                FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
                FAKE_CUDA_AVAILABLE: '1',
                FAKE_TOTAL_MEM_BYTES: String(24 * GIB),
                FAKE_ALLOC_BYTES: String(Math.round(11 * GIB)),
                FAKE_RESERVED_BYTES: String(Math.round(13 * GIB)),
                FAKE_RUN_MODE: tc.runMode,
                ...(tc.extraEnv ?? {}),
              },
            })
          : await runGeneratedPyBlocks(script, sb, spec, probeId, {
              FAKE_ALLOC_BYTES: String(Math.round(11 * GIB)),
              FAKE_RESERVED_BYTES: String(Math.round(13 * GIB)),
              FAKE_RUN_MODE: tc.runMode,
              ...(tc.extraEnv ?? {}),
            });

        expect(res.status, `${tc.label}: stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(4);
        expect(res.stdout, tc.label).not.toContain('STELAXIS_SMOKE_TEST_OK');

        const records = parseSmokeResultLines(res.stdout);
        expect(records, tc.label).toHaveLength(1);
        expect(records[0], tc.label).toMatchObject({
          version: 1,
          kind: 'one_step_train',
          status: 'error',
          engine: HEADLESS_ENGINE_ID,
          cuda: true,
          optimizerSteps: 1,
        });
        expect(records[0]!.executedSteps, tc.label).toBeGreaterThanOrEqual(2);

        const inspected = JSON.parse(fs.readFileSync(sb.inspectPath, 'utf8')) as FakeRunInspection;
        expect(inspected.step2Attempted, tc.label).toBe(true);
        expect(inspected.step2UpdateExecuted, tc.label).toBe(false);
        expect(inspected.actualOptimizerUpdates, tc.label).toBe(1);
        expect(inspected.actualExecutedSteps, tc.label).toBe(1);
        if (tc.runMode === 'kernel_resume') {
          expect(inspected.kernelFinalStepNum, tc.label).toBe(9);
        }

        sb.assertPreserved(Boolean(tc.viaBash));
      }
    } finally {
      safeRmSync(tmpRoot);
    }
  }, 180_000);

  it('verifies 4 resume step-counting groups (start 0, start 8, large 50000, unreliable filenames) from-zero vs kernel-confirmed and protects main secrets.env', async () => {
    const bashExe = resolveBashExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const cases: ReadonlyArray<{
        label: string;
        resumeCheckpointPath?: string;
        runMode: 'ok' | 'kernel_resume';
        kernelStepNum?: number;
        useMainSecretsPath?: boolean;
        viaBash?: boolean;
        expectedStartStep: number;
        expectedEndStep: number;
        expectedEvidenceSource: string;
      }> = [
        // Group 1: Start 0 (no resume)
        {
          label: 'resume-g1-start0-plain',
          runMode: 'ok',
          expectedStartStep: 0,
          expectedEndStep: 1,
          expectedEvidenceSource: 'pytorch_hooks',
        },
        {
          label: 'resume-g1-start0-kernel',
          runMode: 'kernel_resume',
          kernelStepNum: 0,
          expectedStartStep: 0,
          expectedEndStep: 1,
          expectedEvidenceSource: 'ai_toolkit_and_pytorch_hooks',
        },
        // Group 2: Start 8 (from-zero runs 1 step not 9 vs kernel-confirmed 8->9 in full bash with main secrets.env protection)
        {
          label: 'resume-g2-start8-fromzero',
          resumeCheckpointPath: '/content/weights/char_step_0008.safetensors',
          runMode: 'ok',
          expectedStartStep: 0,
          expectedEndStep: 1,
          expectedEvidenceSource: 'pytorch_hooks',
        },
        {
          label: 'resume-g2-start8-kernel',
          resumeCheckpointPath: '/content/weights/char_step_0008.safetensors',
          runMode: 'kernel_resume',
          kernelStepNum: 8,
          useMainSecretsPath: true,
          viaBash: true,
          expectedStartStep: 8,
          expectedEndStep: 9,
          expectedEvidenceSource: 'ai_toolkit_and_pytorch_hooks',
        },
        // Group 3: Large step 50000 (from-zero runs 1 step not 50001 vs kernel-confirmed 50000->50001)
        {
          label: 'resume-g3-50000-fromzero',
          resumeCheckpointPath: '/content/weights/char_step_50000.safetensors',
          runMode: 'ok',
          expectedStartStep: 0,
          expectedEndStep: 1,
          expectedEvidenceSource: 'pytorch_hooks',
        },
        {
          label: 'resume-g3-50000-kernel',
          resumeCheckpointPath: '/content/weights/char_step_50000.safetensors',
          runMode: 'kernel_resume',
          kernelStepNum: 50000,
          expectedStartStep: 50000,
          expectedEndStep: 50001,
          expectedEvidenceSource: 'ai_toolkit_and_pytorch_hooks',
        },
        // Group 4: Unreliable filenames (final_v2 & fake_step_99999 from-zero runs 1 step vs kernel real state 12->13)
        {
          label: 'resume-g4-finalv2-fromzero',
          resumeCheckpointPath: '/content/weights/final_v2.safetensors',
          runMode: 'ok',
          expectedStartStep: 0,
          expectedEndStep: 1,
          expectedEvidenceSource: 'pytorch_hooks',
        },
        {
          label: 'resume-g4-fake99999-fromzero',
          resumeCheckpointPath: '/content/weights/fake_step_99999.safetensors',
          runMode: 'ok',
          expectedStartStep: 0,
          expectedEndStep: 1,
          expectedEvidenceSource: 'pytorch_hooks',
        },
        {
          label: 'resume-g4-fake99999-kernel12',
          resumeCheckpointPath: '/content/weights/fake_step_99999.safetensors',
          runMode: 'kernel_resume',
          kernelStepNum: 12,
          expectedStartStep: 12,
          expectedEndStep: 13,
          expectedEvidenceSource: 'ai_toolkit_and_pytorch_hooks',
        },
      ];

      for (const tc of cases) {
        const probeId = `smoke-${tc.label}`;
        const spec = makeSpec({
          runId: `run-${tc.label}`,
          jobName: 'formal_job',
          resumeCheckpointPath: tc.resumeCheckpointPath,
          extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: probeId },
        });
        const sb = createSmokeSandbox(tmpRoot, tc.label, spec, { useMainSecretsPath: tc.useMainSecretsPath });
        const script = buildSmokeTestScriptText(spec, sb.runCtx);
        fs.writeFileSync(sb.scriptPath, script, 'utf8');

        const res = tc.viaBash
          ? await runProcessAsync(bashExe, [toSlash(sb.scriptPath)], {
              timeoutMs: 120_000,
              env: {
                ...process.env,
                PYTHONUTF8: '1',
                PYTHONIOENCODING: 'utf-8',
                STELAXIS_KERNEL_DIR: toSlash(sb.kernelDir),
                STELAXIS_PYTHON_BIN: toSlash(sb.pyShimPath),
                PYTHONPATH: sb.fakeSiteTorch,
                FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
                FAKE_CUDA_AVAILABLE: '1',
                FAKE_TOTAL_MEM_BYTES: String(24 * GIB),
                FAKE_INITIAL_PEAK_BYTES: String(19 * GIB),
                FAKE_ALLOC_BYTES: String(Math.round(14.0 * GIB)),
                FAKE_RESERVED_BYTES: String(Math.round(15.5 * GIB)),
                FAKE_RUN_MODE: tc.runMode,
                ...(tc.kernelStepNum !== undefined ? { FAKE_KERNEL_STEP_NUM: String(tc.kernelStepNum) } : {}),
              },
            })
          : await runGeneratedPyBlocks(script, sb, spec, probeId, {
              FAKE_RUN_MODE: tc.runMode,
              ...(tc.kernelStepNum !== undefined ? { FAKE_KERNEL_STEP_NUM: String(tc.kernelStepNum) } : {}),
            });

        expect(res.status, `${tc.label}: stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(0);
        if (tc.viaBash) {
          expect(res.stdout, tc.label).toContain('[+] STELAXIS_SMOKE_TEST_OK');
        }

        const records = parseSmokeResultLines(res.stdout);
        expect(records, tc.label).toHaveLength(1);
        expect(records[0], tc.label).toMatchObject({
          version: 1,
          kind: 'one_step_train',
          status: 'ok',
          engine: HEADLESS_ENGINE_ID,
          runId: `run-${tc.label}`,
          probeId,
          cuda: true,
          executedSteps: 1,
          startStep: tc.expectedStartStep,
          endStep: tc.expectedEndStep,
          totalSteps: tc.expectedEndStep,
          forwardSteps: 1,
          backwardSteps: 1,
          optimizerSteps: 1,
          stepEvidenceSource: tc.expectedEvidenceSource,
          peakVramSource: 'cuda_max_memory',
          savedCheckpoints: 0,
        });
        expect(records[0]!.peakVramGb, tc.label).toBeCloseTo(15.5, 2);

        const inspected = JSON.parse(fs.readFileSync(sb.inspectPath, 'utf8')) as FakeRunInspection;
        // smoke_config.yaml must ALWAYS be steps=1 & save_every=1_000_000 before run.py starts
        expect(inspected.config.config.process[0]!.train.steps, tc.label).toBe(1);
        expect(inspected.config.config.process[0]!.save.save_every, tc.label).toBe(1_000_000);
        // Real executed step count is strictly 1 across every single group
        expect(inspected.actualExecutedSteps, tc.label).toBe(1);
        expect(inspected.actualForwardCalls, tc.label).toBe(1);
        expect(inspected.actualBackwardCalls, tc.label).toBe(1);
        expect(inspected.actualOptimizerUpdates, tc.label).toBe(1);
        if (tc.runMode === 'kernel_resume') {
          expect(inspected.kernelLiveTargetSteps, tc.label).toBe(tc.expectedEndStep);
          expect(inspected.kernelLiveSaveEvery, tc.label).toBe(tc.expectedEndStep + 999_999);
          expect(inspected.kernelFinalStepNum, tc.label).toBe(tc.expectedEndStep);
        }
        if (tc.useMainSecretsPath) {
          expect(inspected.hfToken, tc.label).toBe('hf_main_secret_must_survive');
        }

        sb.assertPreserved(Boolean(tc.viaBash) && !tc.useMainSecretsPath);
      }
    } finally {
      safeRmSync(tmpRoot);
    }
  }, 180_000);

  it('returns kind="unsupported", status="unsupported" (exit 3) without running run.py when PyTorch hook APIs are missing', async () => {
    const bashExe = resolveBashExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const spec = makeSpec({
        runId: 'run-unsupported-hooks',
        jobName: 'formal_job',
        extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-unsupported-01' },
      });
      const sb = createSmokeSandbox(tmpRoot, 'e2e-unsupported', spec);
      fs.writeFileSync(sb.scriptPath, buildSmokeTestScriptText(spec, sb.runCtx), 'utf8');

      const res = await runProcessAsync(bashExe, [toSlash(sb.scriptPath)], {
        timeoutMs: 120_000,
        env: {
          ...process.env,
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
          STELAXIS_KERNEL_DIR: toSlash(sb.kernelDir),
          STELAXIS_PYTHON_BIN: toSlash(sb.pyShimPath),
          PYTHONPATH: sb.fakeSiteMinimalTorch,
          FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
          FAKE_RUN_EXECUTED_FILE: toSlash(sb.runExecutedPath),
          FAKE_CUDA_AVAILABLE: '1',
          FAKE_TOTAL_MEM_BYTES: String(24 * GIB),
          FAKE_RUN_MODE: 'ok',
        },
      });

      expect(res.status, `stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(3);
      expect(res.stdout).not.toContain('STELAXIS_SMOKE_TEST_OK');
      expect(fs.existsSync(sb.runExecutedPath)).toBe(false);
      expect(fs.existsSync(sb.inspectPath)).toBe(false);

      const records = parseSmokeResultLines(res.stdout);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        version: 1,
        kind: 'unsupported',
        status: 'unsupported',
        engine: HEADLESS_ENGINE_ID,
        runId: 'run-unsupported-hooks',
        probeId: 'smoke-unsupported-01',
        cuda: true,
        executedSteps: 0,
      });
      expect(typeof records[0]!.reason).toBe('string');
      expect(records[0]!.reason!.length).toBeGreaterThan(0);

      sb.assertPreserved(true);
    } finally {
      safeRmSync(tmpRoot);
    }
  }, 150_000);

  const runFailureBatch = async (
    cases: ReadonlyArray<{
      label: string;
      useTorchSite: boolean;
      cudaAvailable: string;
      runMode: string;
      expectedOutput: RegExp;
    }>,
  ) => {
    const bashExe = resolveBashExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      for (const tc of cases) {
        const spec = makeSpec({
          runId: `run-${tc.label}`,
          jobName: 'formal_job',
          extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: `smoke-${tc.label}` },
        });
        const sb = createSmokeSandbox(tmpRoot, tc.label, spec);
        fs.writeFileSync(sb.scriptPath, buildSmokeTestScriptText(spec, sb.runCtx), 'utf8');

        const res = await runProcessAsync(bashExe, [toSlash(sb.scriptPath)], {
          timeoutMs: 120_000,
          env: {
            ...process.env,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
            STELAXIS_KERNEL_DIR: toSlash(sb.kernelDir),
            STELAXIS_PYTHON_BIN: toSlash(sb.pyShimPath),
            PYTHONPATH: tc.useTorchSite ? sb.fakeSiteTorch : sb.fakeSiteNoTorch,
            FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
            FAKE_CUDA_AVAILABLE: tc.cudaAvailable,
            FAKE_TOTAL_MEM_BYTES: String(24 * GIB),
            FAKE_ALLOC_BYTES: String(Math.round(10 * GIB)),
            FAKE_RESERVED_BYTES: String(Math.round(12 * GIB)),
            FAKE_RUN_MODE: tc.runMode,
          },
        });

        const combined = `${res.stdout}\n${res.stderr}`;
        expect(res.status, `${tc.label}: ${combined}`).not.toBe(0);
        expect(combined, tc.label).toMatch(tc.expectedOutput);
        expect(res.stdout, tc.label).not.toContain('STELAXIS_SMOKE_TEST_OK');
        expect(parseSmokeResultLines(res.stdout).some((r) => r.status === 'ok'), tc.label).toBe(false);
        sb.assertPreserved(true);
      }
    } finally {
      safeRmSync(tmpRoot);
    }
  };

  it('exits non-zero without fake success and preserves formal assets on CUDA unavailable, missing torch, and CUDA OOM', async () => {
    await runFailureBatch([
      {
        label: 'cuda-unavailable',
        useTorchSite: true,
        cudaAvailable: '0',
        runMode: 'ok',
        expectedOutput: /CUDA GPU unavailable/i,
      },
      {
        label: 'missing-torch',
        useTorchSite: false,
        cudaAvailable: '1',
        runMode: 'ok',
        expectedOutput: /ModuleNotFoundError.*torch/i,
      },
      {
        label: 'cuda-oom',
        useTorchSite: true,
        cudaAvailable: '1',
        runMode: 'oom',
        expectedOutput: /OutOfMemoryError|CUDA out of memory/i,
      },
    ]);
  }, 180_000);

  it('exits non-zero without fake success and preserves formal assets on zero peak VRAM and leaked checkpoint', async () => {
    await runFailureBatch([
      {
        label: 'zero-peak-vram',
        useTorchSite: true,
        cudaAvailable: '1',
        runMode: 'zero_peak',
        expectedOutput: /"status":"error"/i,
      },
      {
        label: 'leaked-checkpoint',
        useTorchSite: true,
        cudaAvailable: '1',
        runMode: 'leak_ckpt',
        expectedOutput: /"savedCheckpoints":1/i,
      },
    ]);
  }, 180_000);

  it('cleans up smoke dir and preserves formal assets on SIGTERM cancellation and blocks shell/path injection', async () => {
    const bashExe = resolveBashExe();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      // 1. Real POSIX SIGTERM cancellation inside Git Bash triggers trap cleanup
      {
        const spec = makeSpec({
          runId: 'run-smoke-cancel',
          jobName: 'formal_job',
          extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: 'smoke-cancel-01' },
        });
        const sb = createSmokeSandbox(tmpRoot, 'e2e-cancel', spec);
        fs.writeFileSync(sb.scriptPath, buildSmokeTestScriptText(spec, sb.runCtx), 'utf8');

        const outLog = path.join(sb.base, 'cancel.out');
        const driver = [
          `bash "${toSlash(sb.scriptPath)}" > "${toSlash(outLog)}" 2>&1 &`,
          'SPID=$!',
          `for _ in $(seq 1 300); do [ -f "${toSlash(sb.readyPath)}" ] && break; sleep 0.05; done`,
          `test -f "${toSlash(sb.readyPath)}"`,
          'kill -TERM "$SPID"',
          'wait "$SPID"',
          'RC=$?',
          'exit "$RC"',
        ].join('\n');

        const res = await runProcessAsync(bashExe, ['-c', driver], {
          timeoutMs: 120_000,
          env: {
            ...process.env,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
            STELAXIS_KERNEL_DIR: toSlash(sb.kernelDir),
            STELAXIS_PYTHON_BIN: toSlash(sb.pyShimPath),
            PYTHONPATH: sb.fakeSiteTorch,
            FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
            FAKE_READY_FILE: toSlash(sb.readyPath),
            FAKE_CUDA_AVAILABLE: '1',
            FAKE_RUN_MODE: 'sleep_cancel',
          },
        });

        const capturedOut = fs.existsSync(outLog) ? fs.readFileSync(outLog, 'utf8') : '';
        expect(res.status, `cancel stderr=${res.stderr}\nout=${capturedOut}`).not.toBe(0);
        expect(capturedOut).not.toContain('STELAXIS_SMOKE_TEST_OK');
        expect(parseSmokeResultLines(capturedOut).some((r) => r.status === 'ok')).toBe(false);
        sb.assertPreserved(true);
      }

      // 2. Shell & path-traversal injection in jobName and __stelaxisSmokeProbeId cannot execute commands or escape runDir
      {
        const pwnJob = path.join(tmpRoot, 'pwn_job');
        const pwnProbe = path.join(tmpRoot, 'pwn_probe');
        const spec = makeSpec({
          runId: 'run-smoke-inject',
          jobName: `job's $(touch "${toSlash(pwnJob)}"); echo pwn`,
          extraConfig: {
            [INTERNAL_SMOKE_PROBE_ID_KEY]: `../../escape; touch "${toSlash(pwnProbe)}"`,
          },
        });
        const sb = createSmokeSandbox(tmpRoot, 'e2e-inject', spec);
        fs.writeFileSync(sb.scriptPath, buildSmokeTestScriptText(spec, sb.runCtx), 'utf8');

        const res = await runProcessAsync(bashExe, [toSlash(sb.scriptPath)], {
          timeoutMs: 120_000,
          env: {
            ...process.env,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
            STELAXIS_KERNEL_DIR: toSlash(sb.kernelDir),
            STELAXIS_PYTHON_BIN: toSlash(sb.pyShimPath),
            PYTHONPATH: sb.fakeSiteTorch,
            FAKE_INSPECT_FILE: toSlash(sb.inspectPath),
            FAKE_CUDA_AVAILABLE: '1',
            FAKE_TOTAL_MEM_BYTES: String(24 * GIB),
            FAKE_ALLOC_BYTES: String(Math.round(9.0 * GIB)),
            FAKE_RESERVED_BYTES: String(Math.round(10.5 * GIB)),
            FAKE_RUN_MODE: 'ok',
          },
        });

        expect(res.status, `stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(0);
        expect(fs.existsSync(pwnJob)).toBe(false);
        expect(fs.existsSync(pwnProbe)).toBe(false);
        const records = parseSmokeResultLines(res.stdout);
        expect(records).toHaveLength(1);
        expect(records[0]!.probeId).toMatch(/^smoke-run-smoke-inject-[0-9a-f]{8}$/);
        expect(records[0]!.isolatedOutputDir).toContain(`${toSlash(sb.runDir)}/.stelaxis_smoke_smoke-run-smoke-inject-`);
        expect(records[0]!.isolatedOutputDir).not.toContain('..');
        sb.assertPreserved(true);
      }
    } finally {
      safeRmSync(tmpRoot);
    }
  }, 180_000);
});

describe('P16 registered reference profile matrix', () => {
  const refs = [
    { id: 'anima', estimate: 14.8, onT4: 'blocked' },
    { id: 'moss_image', estimate: 13.5, onT4: 'blocked' },
    { id: 'flux1_dev', estimate: 15.7, onT4: 'blocked' },
    { id: 'sdxl_illustrious', estimate: 12.4, onT4: 'ready' },
    { id: 'dit_generic', estimate: 9.075, onT4: 'warning' },
  ] as const;
  const cards = [
    { hardware: 'T4', gpuVramGb: 15 },
    { hardware: 'L4', gpuVramGb: 22.5 },
    { hardware: 'A100', gpuVramGb: 40 },
    { hardware: 'H100', gpuVramGb: 80 },
  ] as const;

  it.each(refs.flatMap((ref) => cards.map((card) => ({ ...ref, ...card }))))(
    'estimates and compiles $id / $hardware through the registered engine', async ({ id, estimate, onT4, hardware, gpuVramGb }) => {
      const h = createFakeContext();
      try {
        await plugin.activate(h.ctx);
        const engine = h.getEngine();
        const profiles = await engine.listModelProfiles!();
        const profile = profiles.find((item) => item.id === id)!;
        expect(profiles).toHaveLength(5);
        expect(profile).toBeDefined();
        expect(profile.tags).not.toContain('l4-verified');
        expect(profile.capabilities.supportedResolutions).toContain(profile.defaults.resolution);

        const config = { ...profile.defaults, hardware };
        const report = await h.invokeRoute('POST', '/vram-estimate', { profileId: profile.id, gpuVramGb, config });
        expect(report.status).toBe(200);
        expect(report.body.estimatedGb).toBeCloseTo(estimate, 4);
        expect(engine.estimateVramGb!(profile, config)).toBeCloseTo(estimate, 4);
        const conflicts = report.body.conflicts as { id: string; severity: string; autoFixPatch?: Record<string, unknown> }[];
        const expected = hardware === 'T4' ? onT4 : 'ready';
        if (expected === 'blocked') {
          expect(conflicts).toContainEqual(expect.objectContaining({ id: 'vram-below-min-supported', severity: 'error' }));
          expect(report.body.autoFixPatch).toBeUndefined();
        } else if (expected === 'warning') {
          expect(conflicts).toEqual([expect.objectContaining({
            id: 't4-bf16-unsupported', severity: 'warning', autoFixPatch: { dtype: 'fp16' },
          })]);
        } else {
          expect(conflicts).toEqual([]);
        }

        const compiledParams = { ...profile.defaults, ...(expected === 'warning' ? { dtype: 'fp16' as const } : {}) };
        if (expected === 'warning') {
          const corrected = await h.invokeRoute('POST', '/vram-estimate', {
            profileId: id, gpuVramGb, config: { ...compiledParams, hardware },
          });
          expect(corrected.body.conflicts).toEqual([]);
        }
        const payload = engine.buildJobFiles(makeSpec({
          recipeId: id, ...compiledParams, extraConfig: { ...compiledParams },
        }), BASE_RUN_CTX)[0]!;
        expect(payload.remotePath).toBe(BASE_RUN_CTX.remoteRunDir + '/job_config.yaml');
        const process = YAML.parse(payload.content).config.process[0];
        expect(process).toMatchObject({
          network: { linear: compiledParams.loraRank },
          save: { dtype: compiledParams.dtype, save_every: compiledParams.saveEvery },
          datasets: [expect.objectContaining({ resolution: [compiledParams.resolution] })],
          train: {
            batch_size: compiledParams.batchSize, gradient_accumulation_steps: compiledParams.gradAccum,
            lr: compiledParams.learningRate, optimizer: compiledParams.optimizer, lr_scheduler: compiledParams.scheduler,
            cache_text_embeddings: compiledParams.cacheTextEmbeddings, dtype: compiledParams.dtype, steps: compiledParams.steps,
          },
          model: { quantize: compiledParams.quantizeMode !== 'none' },
          sample: { sample_every: 999999, width: compiledParams.resolution, height: compiledParams.resolution },
        });
        const enabled = engine.buildJobFiles(makeSpec({
          recipeId: id, ...compiledParams, disableSampling: false,
          extraConfig: { ...compiledParams, samplePrompts: ['synthetic test sample'] },
        }), BASE_RUN_CTX)[0]!;
        expect(YAML.parse(enabled.content).config.process[0].sample).toMatchObject({
          sample_every: compiledParams.sampleEvery, prompts: ['synthetic test sample'],
        });
      } finally {
        h.cleanup();
      }
    },
  );

  it('uses explicit GPU tier for precision and keeps profile-specific cache and resolution gates', async () => {
    const h = createFakeContext();
    try {
      await plugin.activate(h.ctx);
      const estimate = (profileId: string, gpuVramGb: number, config: Record<string, unknown>) =>
        h.invokeRoute('POST', '/vram-estimate', { profileId, gpuVramGb, config });
      const t4 = await estimate('dit_generic', 18, { hardware: 'T4' });
      expect(t4.body.conflicts).toContainEqual(expect.objectContaining({ id: 't4-bf16-unsupported' }));
      const l4 = await estimate('dit_generic', 15, { hardware: 'L4' });
      expect(l4.body.conflicts).not.toContainEqual(expect.objectContaining({ id: 't4-bf16-unsupported' }));
      const moss = await estimate('moss_image', 22.5, { hardware: 'L4', cacheTextEmbeddings: false });
      expect(moss.body.conflicts).toContainEqual(expect.objectContaining({
        id: 'moss-te-cache-required', severity: 'error', autoFixPatch: { cacheTextEmbeddings: true },
      }));
      const sdxl = await estimate('sdxl_illustrious', 15, { hardware: 'T4', resolution: 768, batchSize: 8, loraRank: 32 });
      expect(sdxl.body.conflicts).toContainEqual(expect.objectContaining({
        id: 'vram-budget-exceeded', autoFixPatch: { batchSize: 1 },
      }));
      const unsupported = await estimate('sdxl_illustrious', 22.5, { hardware: 'L4', resolution: 512 });
      expect(unsupported.body.conflicts).toContainEqual(expect.objectContaining({
        id: 'unsupported-resolution', severity: 'error', autoFixPatch: { resolution: 768 },
      }));

      const eng = h.getEngine();
      const lowResolutionOnly = ModelProfileSchema.parse({
        ...(await eng.listModelProfiles!()).find((profile) => profile.id === 'sdxl_illustrious'),
        id: 'reference-resolution-floor',
        vram: { baseModelGb: 12, quantizedModelGb: 12, perBatch1024Gb: 4, rank32OverheadGb: 2, minSupportedVramGb: 12, recommendedVramGb: 24 },
      });
      const atMinimum = evaluateVramAndConflicts(lowResolutionOnly, { resolution: 768, cacheTextEmbeddings: false, batchSize: 1, loraRank: 32 }, 16);
      expect(atMinimum.conflicts).toContainEqual(expect.objectContaining({
        id: 'vram-budget-exceeded', autoFixPatch: { loraRank: 16 },
      }));
    } finally {
      h.cleanup();
    }
  });
});

describe('P16 diagnostics through the registered headless analyzer', () => {
  const cases = [
    { code: 'CUDA_OOM', text: 'torch.cuda.OutOfMemoryError: CUDA out of memory', profile: 'anima',
      hardware: 'L4', config: { quantize: false, quantizeMode: 'none' }, patch: { quantize: true, quantizeMode: 'qfloat8' } },
    { code: 'NAN_LOSS', text: 'step 120/2000 [loss: nan]', profile: 'anima', hardware: 'L4',
      config: { dtype: 'fp16', learningRate: 0.0001 }, patch: { learningRate: 0.00005, dtype: 'bf16' } },
    { code: 'BF16_UNSUPPORTED', text: 'ValueError: BFloat16 is not supported on GPUs with compute capability < 8.0',
      profile: 'dit_generic', hardware: 'T4', config: { dtype: 'bf16' }, patch: { dtype: 'fp16' } },
    { code: 'HF_UNAUTHORIZED', text: 'GatedRepoError: 403 from huggingface.co', profile: 'flux1_dev', hardware: 'L4', action: 'model_sources' },
    { code: 'DISK_FULL', text: 'OSError: [Errno 28] No space left on device', profile: 'anima', hardware: 'L4', action: 'storage' },
    { code: 'NETWORK_DROP', text: 'Connection reset (ECONNRESET)', profile: 'anima', hardware: 'L4', action: 'compute' },
    { code: 'UNKNOWN', text: 'SyntaxError: invalid syntax', profile: 'anima', hardware: 'L4', action: 'logs' },
  ] as const;

  it.each(cases)('diagnoses $code and offers supported next steps', async (testCase) => {
    const h = createFakeContext();
    try {
      await plugin.activate(h.ctx);
      const engine = h.getEngine();
      const profile = (await engine.listModelProfiles!()).find((item) => item.id === testCase.profile)!;
      const config = { ...profile.defaults, ...('config' in testCase ? testCase.config : {}) };
      const report = engine.analyzeTrainingDiagnostic!({
        profile, config, terminal: true, session: { hardware: testCase.hardware },
        recentLogs: [testCase.text + ' Authorization: Bearer FAKE_DIAGNOSTIC_TOKEN'],
      });
      expect(report).toMatchObject({ code: testCase.code });
      expect(report!.title.length).toBeLessThanOrEqual(12);
      expect(report!.suggestion.length).toBeLessThanOrEqual(36);
      expect(JSON.stringify(report)).not.toContain('FAKE_DIAGNOSTIC_TOKEN');
      if ('patch' in testCase) {
        expect(report!.autoFixPatch).toEqual(testCase.patch);
        const fixed = { ...config, ...report!.autoFixPatch };
        const estimate = await h.invokeRoute('POST', '/vram-estimate', {
          profileId: profile.id, gpuVramGb: testCase.hardware === 'T4' ? 15 : 22.5,
          config: { ...fixed, hardware: testCase.hardware },
        });
        expect(estimate.status).toBe(200);
        expect(estimate.body.conflicts).not.toContainEqual(expect.objectContaining({ severity: 'error' }));
        const payload = engine.buildJobFiles(makeSpec({
          recipeId: profile.id, ...fixed, extraConfig: fixed,
        }), BASE_RUN_CTX)[0]!;
        expect(YAML.parse(payload.content).config.process[0].train).toMatchObject({
          dtype: fixed.dtype, lr: fixed.learningRate,
        });
      } else {
        expect(report!.autoFixPatch).toBeUndefined();
        expect(report!.action).toBe(testCase.action);
      }
    } finally {
      h.cleanup();
    }
  });
});


describe('P16 diagnostic evidence priority across log lines', () => {
  const cases = [
    {
      name: 'model permissions followed by connection cleanup',
      logs: ['GatedRepoError: 403 from huggingface.co', 'Connection reset during cleanup'], code: 'HF_UNAUTHORIZED',
    },
    {
      name: 'full disk followed by a memory wrapper and connection cleanup',
      logs: ['OSError: [Errno 28] No space left on device', 'OutOfMemoryError in subprocess', 'ECONNRESET closing worker'],
      code: 'DISK_FULL',
    },
    {
      name: 'unsupported BF16 followed by unqualified memory failure',
      logs: ['ValueError: BFloat16 is not supported on this GPU', 'OutOfMemoryError in subprocess'],
      code: 'BF16_UNSUPPORTED',
    },
    {
      name: 'explicit CUDA failure followed by connection cleanup',
      logs: ['torch.cuda.OutOfMemoryError: CUDA out of memory', 'Connection reset during cleanup'], code: 'CUDA_OOM',
    },
    {
      name: 'network failure beside vague memory text',
      logs: ['ConnectionResetError: ECONNRESET', 'oom-killer exited'], code: 'NETWORK_DROP',
    },
    {
      name: 'live OOM flag beside earlier explicit access denial',
      logs: ['GatedRepoError: 403 from huggingface.co', 'OutOfMemoryError in subprocess'],
      code: 'HF_UNAUTHORIZED', oomDetected: true,
    },
    {
      name: 'monitor connection failure with only an unqualified memory message',
      logs: ['OutOfMemoryError in subprocess'],
      failureMessage: '连续 20 次无法连接云端训练会话', code: 'NETWORK_DROP',
    },
    {
      name: 'generic terminal monitor message with explicit disk evidence',
      logs: ['OSError: [Errno 28] No space left on device'],
      failureMessage: '连续 20 次无法连接云端训练会话', code: 'DISK_FULL',
    },
  ] as const;

  it.each(cases)('selects $code for $name', async (fixture) => {
    const h = createFakeContext();
    try {
      await plugin.activate(h.ctx);
      const engine = h.getEngine();
      const profile = (await engine.listModelProfiles!()).find((item) => item.id === 'anima')!;
      const result = engine.analyzeTrainingDiagnostic!({
        profile, session: { hardware: 'L4' }, recentLogs: fixture.logs,
        ...('oomDetected' in fixture ? { oomDetected: fixture.oomDetected } : { terminal: true }),
        ...('failureMessage' in fixture ? { failureMessage: fixture.failureMessage } : {}),
      });
      expect(result?.code).toBe(fixture.code);
      if (fixture.code === 'HF_UNAUTHORIZED' || fixture.code === 'DISK_FULL' || fixture.code === 'NETWORK_DROP') {
        expect(result?.autoFixPatch).toBeUndefined();
      }
    } finally {
      h.cleanup();
    }
  });
});
