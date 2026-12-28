import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as sdk from '../src/index.js';
import {
  ModelProfileSchema, PARAM_CONFLICT_MESSAGE_MAX_LENGTH, ParamConflictRuleSchema,
  PluginGroupSchema, PluginManifestSchema, RESERVED_PLUGIN_IDS, TrainingRecipeSchema,
  VRAM_CUDA_BASELINE_GB, estimateModelProfileVram, estimateVramFromRule,
  type ArchiveArtifactRequest, type ArchiveArtifactResult, type AutomationJobEnqueueRequest,
  type AutomationQueueItem, type CachedModelEntry, type CloudDownloadProgress, type ComputeSession,
  type EnsureAssetsRequest, type EnsureAssetsResult, type ModelProfile, type ModelProfileInput,
  type PluginGroup, type PluginManifestInput, type PreflightCheckId, type PreflightReport,
  type RemoteTrainContext, type SampleImageEvent, type SourceAccessCheckOptions,
  type SourceAccessCheckResult, type StorageCloudProvider, type TrainJobSpec,
  type TrainTelemetryEvent, type TrainingEngine, type TrainingEngineV2Extensions,
  type TrainingRecipe, type TrainingWorkloadCancelOptions, type TrainingWorkloadCancelResult,
  type TrainingWorkloadPort, type TrainingWorkloadStartOptions, type TrainingWorkloadStartResult,
  type VramRule, type WorkflowAutomationPort,
} from '../src/index.js';

const SDK_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_ROOT = path.resolve(SDK_ROOT, '../../plugins');
const VALID_SHA256 = `${'A'.repeat(32)}${'0123456789abcdef'.repeat(2)}`;
const BASE_VRAM: VramRule = {
  baseModelGb: 16, quantizedModelGb: 9, teOffloadSavingGb: 2.5,
  perBatch1024Gb: 2.0, rank32OverheadGb: 0.5, minSupportedVramGb: 12, recommendedVramGb: 24,
};

const minimalProfile = (): ModelProfileInput => ({
  id: 'anima.v2_lora-1', name: 'Anima v2', family: 'anima', engineAdapter: 'ai-toolkit',
  assets: [{ role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'org/anima-v2' }],
  vram: { baseModelGb: 16, quantizedModelGb: 9, minSupportedVramGb: 12, recommendedVramGb: 24 },
  capabilities: {}, defaults: {},
});

const manifestInput = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const base: PluginManifestInput = { id: 'ext.sample', name: 'Sample Plugin', version: '1.0.0', category: 'utility', entry: { server: './dist/server.mjs' } };
  return { ...base, ...overrides };
};

describe('ModelProfileSchema & ParamConflictRuleSchema', () => {
  it('parses a full profile with explicit capabilities, defaults, assets, and conflictRules', () => {
    const full = ModelProfileSchema.parse({
      schemaVersion: 2, id: 'flux.dev-v2', name: 'FLUX.1 Dev', family: 'flux', engineAdapter: 'headless-lora',
      tags: ['dit', 'fp8'], isBuiltin: true, estimatedSecPerStepL4: 4.5, outputFormat: 'diffusers', vram: BASE_VRAM,
      assets: [{
        role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'black-forest-labs/FLUX.1-dev',
        revision: 'v1.0', filename: 'flux1-dev.safetensors', targetSubdir: 'dit', requiresAuth: true,
        sha256: VALID_SHA256, approxBytes: 12_000_000_000,
      }],
      capabilities: {
        supportsQuantize: true, quantizeModes: ['fp8', 'none'], supportsTeCache: false,
        supportsGradientCheckpointing: true, supportsMidSampling: false, supportsResume: true, supportedResolutions: [512, 1024],
      },
      defaults: {
        steps: 1500, learningRate: 2e-4, loraRank: 16, batchSize: 2, gradAccum: 2, resolution: 768, saveEvery: 300,
        optimizer: 'prodigy', scheduler: 'cosine', dtype: 'fp16', quantizeMode: 'fp8',
        cacheTextEmbeddings: true, disableSampling: false, sampleEvery: 250,
      },
      advancedFields: [{ key: 'cfgScale', label: 'CFG', type: 'number', defaultValue: 3.5 }],
      conflictRules: [{ id: 'oom', when: { batchSize: 4 }, severity: 'warning', message: 'x'.repeat(60), autoFixPatch: { batchSize: 1 } }],
    });
    expect([full.assets[0]?.sha256, full.outputFormat, full.conflictRules[0]?.autoFixPatch]).toEqual([VALID_SHA256, 'diffusers', { batchSize: 1 }]);
  });

  it('requires capabilities and defaults objects and backfills empty objects with fresh array instances', () => {
    const { capabilities: _c, defaults: _d, ...withoutBoth } = minimalProfile();
    const missingCaps = ModelProfileSchema.safeParse({ ...withoutBoth, defaults: {} });
    const missingDefaults = ModelProfileSchema.safeParse({ ...withoutBoth, capabilities: {} });
    const missingBoth = ModelProfileSchema.safeParse(withoutBoth);
    expect([missingCaps.success, missingDefaults.success, missingBoth.success]).toEqual([false, false, false]);
    if (!missingCaps.success) expect(missingCaps.error.issues.some((i) => i.path[0] === 'capabilities')).toBe(true);
    if (!missingDefaults.success) expect(missingDefaults.error.issues.some((i) => i.path[0] === 'defaults')).toBe(true);
    if (!missingBoth.success) expect(missingBoth.error.issues.map((i) => i.path[0])).toEqual(expect.arrayContaining(['capabilities', 'defaults']));

    const resA = ModelProfileSchema.safeParse(minimalProfile());
    const resB = ModelProfileSchema.safeParse({ ...withoutBoth, capabilities: {}, defaults: {} });
    expect([resA.success, resB.success]).toEqual([true, true]);
    if (!resA.success || !resB.success) return;
    const [a, b] = [resA.data, resB.data];
    for (const [x, y] of [
      [a.tags, b.tags], [a.capabilities.quantizeModes, b.capabilities.quantizeModes], [a.capabilities.supportedResolutions, b.capabilities.supportedResolutions], [a.advancedFields, b.advancedFields], [a.conflictRules, b.conflictRules],
    ] as const) expect(x).not.toBe(y);
    expect(a).toMatchObject({ schemaVersion: 2, tags: [], isBuiltin: false, advancedFields: [], conflictRules: [], estimatedSecPerStepL4: 6.0, outputFormat: 'safetensors' });
    expect(a.assets[0]).toMatchObject({ revision: 'main', targetSubdir: '', requiresAuth: false });
    expect(a.vram).toMatchObject({ teOffloadSavingGb: 0, perBatch1024Gb: 2.0, rank32OverheadGb: 0.5 });
    expect(a.capabilities).toEqual({
      supportsQuantize: true, quantizeModes: ['qfloat8', 'fp8', 'none'], supportsTeCache: true,
      supportsGradientCheckpointing: true, supportsMidSampling: true, supportsResume: true, supportedResolutions: [512, 768, 1024],
    });
    expect(a.defaults).toEqual({
      steps: 2000, learningRate: 1e-4, loraRank: 32, batchSize: 1, gradAccum: 4, resolution: 1024, saveEvery: 250,
      optimizer: 'adamw8bit', scheduler: 'constant', dtype: 'bf16', quantizeMode: 'qfloat8',
      cacheTextEmbeddings: false, disableSampling: true, sampleEvery: 500,
    });
  });

  it('rejects invalid id, name, empty assets, malformed sha256, and non-positive/negative vram', () => {
    const base = minimalProfile();
    for (const id of ['a', 'Upper.Id', '-leading', 'bad/slash', 'a'.repeat(65)]) expect(ModelProfileSchema.safeParse({ ...base, id }).success).toBe(false);
    expect(ModelProfileSchema.safeParse({ ...base, name: '' }).success).toBe(false);
    expect(ModelProfileSchema.safeParse({ ...base, name: 'n'.repeat(40) }).success).toBe(true);
    expect(ModelProfileSchema.safeParse({ ...base, name: 'n'.repeat(41) }).success).toBe(false);
    expect(ModelProfileSchema.safeParse({ ...base, assets: [] }).success).toBe(false);
    for (const sha256 of ['a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(63)}g`]) expect(ModelProfileSchema.safeParse({ ...base, assets: [{ ...base.assets[0], sha256 }] }).success).toBe(false);
    for (const patch of [{ baseModelGb: 0 }, { quantizedModelGb: -1 }, { minSupportedVramGb: 0 }, { recommendedVramGb: -4 }, { teOffloadSavingGb: -0.1 }, { perBatch1024Gb: -1 }, { rank32OverheadGb: -0.5 }]) {
      expect(ModelProfileSchema.safeParse({ ...base, vram: { ...BASE_VRAM, ...patch } }).success).toBe(false);
    }
  });

  it('enforces ParamConflictRuleSchema.message max length boundary (60 pass vs 61 fail)', () => {
    expect(PARAM_CONFLICT_MESSAGE_MAX_LENGTH).toBe(60);
    const rule60 = { id: 'r60', when: { dtype: 'fp32' }, severity: 'error', message: '冲'.repeat(60) };
    const rule61 = { id: 'r61', when: { dtype: 'fp32' }, severity: 'warning', message: 'x'.repeat(61) };
    expect(ParamConflictRuleSchema.safeParse(rule60).success).toBe(true);
    expect(ParamConflictRuleSchema.safeParse(rule61).success).toBe(false);
    expect(ModelProfileSchema.safeParse({ ...minimalProfile(), conflictRules: [rule60] }).success).toBe(true);
    expect(ModelProfileSchema.safeParse({ ...minimalProfile(), conflictRules: [rule61] }).success).toBe(false);
  });
});

describe('VRAM estimation smoke checks', () => {
  it('computes rule scaling and basic profile degradation (deep bounds live in model-profile-vram.test.ts)', () => {
    expect(estimateVramFromRule({ vram: BASE_VRAM })).toEqual({
      modelGb: 9, teOffloadSavingGb: 0, batchActivationGb: 2, loraOverheadGb: 0.5,
      cudaBaselineGb: VRAM_CUDA_BASELINE_GB, totalGb: 12.7, minSupportedVramGb: 12, recommendedVramGb: 24,
    });
    expect(estimateVramFromRule({ vram: BASE_VRAM, quantize: false })).toMatchObject({ modelGb: 16, totalGb: 19.7 });
    expect(estimateVramFromRule({ vram: BASE_VRAM, cacheTextEmbeddings: true })).toMatchObject({ teOffloadSavingGb: 2.5, totalGb: 10.2 });
    expect(estimateVramFromRule({ vram: BASE_VRAM, resolution: 512, batchSize: 2, loraRank: 16 })).toMatchObject({ batchActivationGb: 1, loraOverheadGb: 0.25 });
    expect(estimateVramFromRule({ vram: BASE_VRAM, resolution: 2048, batchSize: 2, loraRank: 64 })).toMatchObject({ batchActivationGb: 16, loraOverheadGb: 1 });
    const profile = ModelProfileSchema.parse({ ...minimalProfile(), vram: BASE_VRAM });
    expect([estimateModelProfileVram(profile).totalGb, estimateModelProfileVram(profile, { quantizeMode: 'none' }).modelGb, estimateModelProfileVram(profile, { quantize: false }).modelGb]).toEqual([12.7, 16, 16]);
    const noQuant = ModelProfileSchema.parse({ ...minimalProfile(), vram: BASE_VRAM, capabilities: { supportsQuantize: false }, defaults: { quantizeMode: 'qfloat8', cacheTextEmbeddings: true } });
    expect(estimateModelProfileVram(noQuant)).toMatchObject({ modelGb: 16, teOffloadSavingGb: 2.5, totalGb: 17.2 });
  });
});

describe('PluginManifestSchema v1/v2/v3 compatibility & superRefine invariants', () => {
  it('validates apiVersion, new categories, contributes.group, hiddenInSidebar, and settingsSchemaVersion', () => {
    expect(PluginManifestSchema.parse(manifestInput()).apiVersion).toBe('1');
    expect(PluginManifestSchema.parse(manifestInput({ apiVersion: '1' })).apiVersion).toBe('1');
    expect(PluginManifestSchema.parse(manifestInput({ apiVersion: '2' })).apiVersion).toBe('2');
    expect(PluginManifestSchema.parse(manifestInput({ apiVersion: '3' })).apiVersion).toBe('3');
    for (const apiVersion of ['4', '0', 2, 3]) expect(PluginManifestSchema.safeParse(manifestInput({ apiVersion })).success).toBe(false);

    expect(PluginManifestSchema.parse(manifestInput({ category: 'storage' })).category).toBe('storage');
    expect(PluginManifestSchema.parse(manifestInput({ category: 'automation' })).category).toBe('automation');
    expect(PluginManifestSchema.safeParse(manifestInput({ category: 'unknown' })).success).toBe(false);

    const groups: readonly PluginGroup[] = ['compute', 'storage', 'training', 'comfyui', 'automation', 'system'];
    expect(PluginGroupSchema.options).toEqual(groups);
    for (const group of groups) {
      const parsed = PluginManifestSchema.parse(manifestInput({
        apiVersion: '2', settingsSchemaVersion: 2, entry: { server: './dist/server.mjs', client: './dist/client.mjs' },
        contributes: { group, navItems: [{ id: 'main', label: 'Main', path: '/p/ext.sample', icon: 'Box', hiddenInSidebar: true }] },
      }));
      expect(parsed.contributes.group).toBe(group);
      expect(parsed.contributes.navItems[0]?.hiddenInSidebar).toBe(true);
      expect(parsed.settingsSchemaVersion).toBe(2);
    }
    expect(PluginManifestSchema.safeParse(manifestInput({ contributes: { group: 'invalid' } })).success).toBe(false);
    for (const settingsSchemaVersion of [0, -1, 1.5]) expect(PluginManifestSchema.safeParse(manifestInput({ settingsSchemaVersion })).success).toBe(false);
  });

  it('preserves superRefine and entry path traversal guards without regression', () => {
    for (const id of RESERVED_PLUGIN_IDS) expect(PluginManifestSchema.safeParse(manifestInput({ id })).success).toBe(false);
    const withClient = { server: './dist/server.mjs', client: './dist/client.mjs' };
    const invalidCases: Record<string, unknown>[] = [
      { entry: withClient, contributes: { navItems: [{ id: 'bad', label: 'Bad', path: '/p/ext.sample-other', icon: 'Box' }] } },
      { entry: withClient, contributes: { navItems: [{ id: 'dup', label: 'A', path: '/p/ext.sample', icon: 'Box' }, { id: 'dup', label: 'B', path: '/p/ext.sample/sub', icon: 'Box' }] } },
      { entry: withClient, contributes: { navItems: [{ id: 'a', label: 'A', path: '/p/ext.sample/same', icon: 'Box' }, { id: 'b', label: 'B', path: '/p/ext.sample/same', icon: 'Box' }] } },
      { contributes: { settings: [{ key: 'token', label: 'T1', type: 'text' }, { key: 'token', label: 'T2', type: 'text' }] } },
      { contributes: { navItems: [{ id: 'n', label: 'N', path: '/p/ext.sample', icon: 'Box' }] } },
      { contributes: { topbarWidget: true } },
    ];
    for (const patch of invalidCases) expect(PluginManifestSchema.safeParse(manifestInput(patch)).success).toBe(false);
    for (const badEntry of ['../escape.mjs', '/abs/server.mjs', 'C:\\abs\\server.mjs', './a/../b.mjs']) {
      expect(PluginManifestSchema.safeParse(manifestInput({ entry: { server: badEntry } })).success).toBe(false);
      expect(PluginManifestSchema.safeParse(manifestInput({ entry: { server: './dist/server.mjs', client: badEntry } })).success).toBe(false);
    }
  });

  it('parses all 11 transitional plugins/*/stelaxis.plugin.json manifests with zero errors', () => {
    const dirs = fs.readdirSync(PLUGINS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(dirs).toEqual([
      'dataset-collector', 'dataset-studio', 'dataset-tagger', 'engine-custom-script', 'engine-headless-lora',
      'provider-colab', 'storage-cloud', 'trainer-studio', 'training-engine', 'workflow-automation', 'workload-comfyui',
    ]);
    for (const dir of dirs) {
      const raw = JSON.parse(fs.readFileSync(path.join(PLUGINS_ROOT, dir, 'stelaxis.plugin.json'), 'utf8')) as Record<string, unknown>;
      const parsed = PluginManifestSchema.parse(raw);
      expect(parsed.id).toBe(`stelaxis.${dir}`);
      expect(parsed.apiVersion).toBe('3');
      if (dir === 'storage-cloud') {
        expect(parsed).toMatchObject({ apiVersion: '3', category: 'storage', contributes: { group: 'storage' } });
      } else if (dir === 'workflow-automation') {
        expect(parsed).toMatchObject({ apiVersion: '3', category: 'automation', contributes: { group: 'automation' } });
      }
      const { apiVersion: _omitted, ...withoutApiVersion } = raw;
      expect(PluginManifestSchema.parse(withoutApiVersion).apiVersion).toBe('1');
    }
  });
});

describe('Public @stelaxis/plugin-sdk exports & v2 provider/engine contracts', () => {
  it('verifies @stelaxis/plugin-sdk package entry and StorageCloudProvider / WorkflowAutomationPort / TrainingWorkloadPort consumption', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(SDK_ROOT, 'package.json'), 'utf8')) as {
      name: string; exports: Record<string, { import: string; types: string }>; scripts: Record<string, string>;
    };
    expect(pkg.name).toBe('@stelaxis/plugin-sdk');
    expect(pkg.exports['.']).toEqual({ types: './dist/index.d.ts', import: './dist/index.js' });
    expect(pkg.scripts.build).toContain('src/index.ts');
    for (const key of [
      'ModelProfileSchema', 'VramRuleSchema', 'ParamConflictRuleSchema', 'estimateVramFromRule',
      'estimateModelProfileVram', 'PluginManifestSchema', 'PluginApiVersionSchema', 'PluginCategorySchema',
      'PluginGroupSchema', 'TrainingRecipeSchema', 'ACTIVE_RUN_STATUSES', 'isActiveRunStatus', 'isTerminalRunStatus',
    ] as const) expect(sdk[key]).toBeDefined();

    const progress: CloudDownloadProgress[] = [];
    const session: ComputeSession = { id: 's1', name: 'gpu-1', providerId: 'stelaxis.provider-colab', hardware: 'L4', status: 'running' };
    const storage: StorageCloudProvider = {
      id: 'stelaxis.storage-cloud', displayName: 'Cloud Storage',
      async ensureAssetsOnSession(req: EnsureAssetsRequest): Promise<EnsureAssetsResult> {
        req.onProgress?.({ taskId: 't1', assetRole: req.assets[0]?.role ?? 'repo', sourceLabel: 'hf', downloadedBytes: 512, totalBytes: 1024, speedBytesPerSec: 512, cacheHit: false, stage: 'downloading' });
        return { ok: true, resolvedPaths: { transformer: `${req.remoteTargetDir}/model.safetensors` }, cacheHits: 0, downloadedBytes: 1024, elapsedMs: 50 };
      },
      async listCachedModels(): Promise<CachedModelEntry[]> { return [{ key: 'anima-v2', repoOrUrl: 'org/anima-v2', sizeBytes: 1024, location: '/cache/anima', updatedAt: 1 }]; },
      async evictCacheEntry(key: string): Promise<boolean> { return key === 'anima-v2'; },
      async archiveArtifacts(req: ArchiveArtifactRequest): Promise<ArchiveArtifactResult> {
        return { ok: true, destinations: [{ target: 'local', path: `${req.targets.localOutputDir ?? req.localArtifactDir}/${req.jobName}` }] };
      },
      async checkSourceAccess(opts: SourceAccessCheckOptions): Promise<SourceAccessCheckResult> { return { ok: opts.repoOrUrl.length > 0, detail: `${opts.sourceType}:ok` }; },
    };
    const ensured = await storage.ensureAssetsOnSession({ session, assets: ModelProfileSchema.parse(minimalProfile()).assets, remoteTargetDir: '/content/models/anima', onProgress: (p) => progress.push(p) });
    expect(ensured.ok).toBe(true);
    expect(progress[0]?.stage).toBe('downloading');
    expect((await storage.listCachedModels())[0]?.key).toBe('anima-v2');
    expect(await storage.evictCacheEntry('anima-v2')).toBe(true);
    expect((await storage.archiveArtifacts({ localArtifactDir: '/tmp/out', runId: 'r1', jobName: 'j1', targets: { localOutputDir: '/out' } })).ok).toBe(true);
    expect((await storage.checkSourceAccess({ sourceType: 'huggingface', repoOrUrl: 'org/anima-v2' })).ok).toBe(true);

    const queue: AutomationQueueItem[] = [];
    const workflow: WorkflowAutomationPort = {
      id: 'stelaxis.workflow-automation',
      async enqueue(req: AutomationJobEnqueueRequest) {
        const id = `q-${queue.length + 1}`;
        queue.push({ id, title: req.title, status: 'queued', createdAt: 100 });
        return { queueId: id };
      },
      async listQueue() { return [...queue]; },
    };
    expect((await workflow.enqueue({ kind: 'train_grid_sweep', title: 'Sweep', payload: { ranks: [16, 32] }, autoRelayOnDisconnect: true })).queueId).toBe('q-1');
    expect((await workflow.listQueue())[0]?.status).toBe('queued');

    const workload: TrainingWorkloadPort = {
      id: 'stelaxis.trainer-studio',
      displayName: 'Trainer Studio',
      async startTraining(payload: Record<string, unknown>, opts?: TrainingWorkloadStartOptions): Promise<TrainingWorkloadStartResult> {
        const key = opts?.idempotencyKey;
        return { accepted: Boolean(payload.jobName), runId: key ? `run-${key}` : 'run-1', deduplicated: false, status: 202 };
      },
      async cancelTraining(runId: string, opts?: TrainingWorkloadCancelOptions): Promise<TrainingWorkloadCancelResult> {
        return { accepted: runId.length > 0 && opts?.stopSession !== true, status: 200 };
      },
      findRunByIdempotencyKey() { return null; },
    };
    expect(await workload.startTraining({ jobName: 'job-1' }, { idempotencyKey: 'idem-1', expectedAccountId: 'acct-1' })).toMatchObject({ accepted: true, runId: 'run-idem-1', deduplicated: false, status: 202 });
    expect(await workload.cancelTraining('run-idem-1', { stopSession: false })).toEqual({ accepted: true, status: 200 });
    expect(workload.findRunByIdempotencyKey('idem-1')).toBeNull();
  });

  it('supports both v1-only legacy TrainingEngine and full v2 TrainingEngine with all 9 optional methods', async () => {
    const recipe: TrainingRecipe = TrainingRecipeSchema.parse({ id: 'rec-1', engineId: 'ext.v1', name: 'R1', modelArch: 'dit', defaultConfig: {} });
    const profile: ModelProfile = ModelProfileSchema.parse({ ...minimalProfile(), vram: BASE_VRAM });
    const ctx: RemoteTrainContext = { runId: 'r1', remoteRunDir: '/run', remoteDatasetDir: '/data', remoteOutputDir: '/out', remoteSecretsPath: '/sec' };
    const spec: TrainJobSpec = { runId: 'r1', jobName: 'job', engineId: 'ext.v2', recipeId: 'rec-1', datasetId: 'd1', datasetName: 'ds', datasetRemotePath: '/data', triggerWord: 'sks', steps: 100, learningRate: 1e-4, loraRank: 32, batchSize: 1, gradAccum: 1, saveEvery: 50, resolution: 1024, disableSampling: true, cacheTextEmbeddings: false, extraConfig: {} };

    const legacyV1: TrainingEngine = {
      id: 'ext.v1', displayName: 'Legacy Engine', description: 'v1 only',
      async getVersionInfo() { return { pinnedRef: 'main', mode: 'branch' }; },
      async listRecipes() { return [recipe]; },
      async importRecipe(r) { return r; },
      buildInstallScript: () => 'echo install',
      buildJobFiles: () => [{ remotePath: '/run/cfg.yaml', content: 'steps: 100', mode: '0644' }],
      buildLaunchScript: () => 'python train.py',
      parseLogLine: (line) => (line.includes('step=10') ? { step: 10, totalSteps: 100, loss: 0.25 } : null),
    };
    const v2Keys: readonly (keyof TrainingEngineV2Extensions)[] = [
      'listModelProfiles', 'importModelProfile', 'deleteModelProfile', 'estimateVramGb',
      'buildSmokeTestScript', 'buildGracefulStopScript', 'buildOnDemandSampleScript', 'parseTelemetryLine', 'analyzeTrainingDiagnostic',
    ];
    for (const key of v2Keys) expect(legacyV1[key]).toBeUndefined();
    expect(legacyV1.parseLogLine('step=10')?.loss).toBe(0.25);

    const profiles = new Map<string, ModelProfile>([[profile.id, profile]]);
    const fullV2: TrainingEngine & Required<TrainingEngineV2Extensions> = {
      ...legacyV1, id: 'ext.v2',
      async listModelProfiles() { return [...profiles.values()]; },
      async importModelProfile(p) { profiles.set(p.id, p); return p; },
      async deleteModelProfile(id) { return profiles.delete(id); },
      estimateVramGb: (p, cfg) => estimateModelProfileVram(p, { batchSize: typeof cfg.batchSize === 'number' ? cfg.batchSize : undefined }).totalGb,
      buildSmokeTestScript: (s, c) => `python smoke.py --job ${s.jobName} --dir ${c.remoteRunDir}`,
      buildGracefulStopScript: (c) => `touch ${c.remoteRunDir}/STOP_GRACEFUL`,
      buildOnDemandSampleScript: (c, prompt) => `python sample.py --dir ${c.remoteOutputDir} --prompt ${prompt}`,
      parseTelemetryLine: (line): TrainTelemetryEvent | null => (line.includes('OOM') ? { step: 50, vramUsedGb: 23.8, oomDetected: true } : null),
      analyzeTrainingDiagnostic: (input) => input.oomDetected
        ? { code: 'CUDA_OOM', title: '显存不足', suggestion: '检查显存占用' }
        : null,
    };
    const preflightIds: readonly PreflightCheckId[] = ['vram', 'disk', 'token', 'dataset', 'smoke', 'assets'];
    const report: PreflightReport = {
      ok: true, estimatedVramGb: 12.7, availableVramGb: 24,
      checks: preflightIds.map((id) => ({ id, label: id === 'vram' ? 'VRAM' : id, ok: true, severity: 'ok', detail: id === 'vram' ? '12.7/24 GB' : `${id}:ok` })),
    };
    const sample: SampleImageEvent = { step: 50, promptIndex: 0, remotePath: '/out/s0.png', createdAt: 1 };

    expect((await fullV2.listModelProfiles()).map((p) => p.id)).toEqual([profile.id]);
    expect((await fullV2.importModelProfile(profile)).id).toBe(profile.id);
    expect(fullV2.estimateVramGb(profile, { batchSize: 2 })).toBe(14.7);
    expect(fullV2.buildSmokeTestScript(spec, ctx)).toContain('smoke.py');
    expect(fullV2.buildGracefulStopScript(ctx)).toContain('STOP_GRACEFUL');
    expect(fullV2.buildOnDemandSampleScript(ctx, 'cat')).toContain('cat');
    expect(fullV2.parseTelemetryLine('CUDA OOM')?.oomDetected).toBe(true);
    expect(fullV2.analyzeTrainingDiagnostic({ oomDetected: true })?.code).toBe('CUDA_OOM');
    expect(fullV2.analyzeTrainingDiagnostic({})).toBeNull();
    expect(await fullV2.deleteModelProfile(profile.id)).toBe(true);
    expect(report.checks[0]?.id).toBe('vram');
    expect(report.checks.map((c) => c.id)).toEqual(['vram', 'disk', 'token', 'dataset', 'smoke', 'assets']);
    expect(sample.step).toBe(50);
  });
});
