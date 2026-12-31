import { provideMockDeliveryInventory } from './deliveryFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  AcquireGpuRequest,
  CapabilityRegistry,
  ComputeProvider,
  ComputeSession,
  DatasetProvider,
  DatasetRecord,
  Disposable,
  ExecOptions,
  ExecResult,
  GpuTier,
  ModelAssetSource,
  ModelProfile,
  StelaxisEvent,
  PluginContext,
  PluginManifest,
  PluginRouteDefinition,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  ScopedEventBus,
  StorageCloudProvider,
  TrainingEngine,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { compatHarness } from './compatHarness.js';
import trainerPlugin from '../src/server.js';
import type { TrainerPreflightReport } from '../src/preflightTypes.js';
import {
  VRAM_WARNING_RATIO,
  checkVramPreflight,
  probeRemoteGpuVramGb,
} from '../src/preflightVram.js';
import {
  LOCAL_DISK_MIN_ERROR_BYTES,
  LOCAL_DISK_WARNING_BYTES,
  REMOTE_DISK_HEADROOM_BYTES,
  REMOTE_DISK_MULTIPLIER,
  REMOTE_DISK_WARNING_BYTES,
  checkLocalDiskPreflight,
  checkRemoteDiskPreflight,
  computeRequiredRemoteDiskBytes,
} from '../src/preflightDisk.js';

const TMP_PREFIX = 'stelaxis-p14-vram-disk-test-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const INSTALL_MARKER = 'STELAXIS_TEST17_INSTALL_MARKER';
const LAUNCH_MARKER = 'STELAXIS_TEST17_LAUNCH_MARKER';

const activeCleanups: Array<() => void> = [];
let preExistingTmpDirs = new Set<string>();

beforeAll(() => {
  preExistingTmpDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)));
});

afterEach(() => {
  vi.restoreAllMocks();
  while (activeCleanups.length > 0) {
    activeCleanups.pop()?.();
  }
});

afterAll(() => {
  const leaked = fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith(TMP_PREFIX) && !preExistingTmpDirs.has(n));
  expect(leaked).toEqual([]);
});

function makeMiniSafetensors(): Buffer {
  const headerStr = JSON.stringify({
    'lora_down.weight': { dtype: 'F32', shape: [4], data_offsets: [0, 16] },
  }).padEnd(80, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length));
  return Buffer.concat([lenBuf, headerBuf, Buffer.alloc(16, 1)]);
}

function makeStatFsResult(freeBytes: number, bsize = 1): fs.StatsFs {
  const totalBytes = Math.max(freeBytes + 4 * GIB, 100 * GIB);
  return {
    type: 0xef53,
    bsize,
    blocks: Math.floor(totalBytes / bsize),
    bfree: Math.floor(freeBytes / bsize),
    bavail: Math.floor(freeBytes / bsize),
    files: 1_000_000,
    ffree: 900_000,
  };
}

function makeDfBytesOutput(availBytes: number, mount = '/content'): string {
  const total = Math.max(availBytes + 10 * GIB, 200 * GIB);
  const used = total - availBytes;
  return `Filesystem 1-blocks Used Available Capacity Mounted on\noverlay ${total} ${used} ${availBytes} 50% ${mount}\n`;
}

function makeDfKbOutput(availKb: number, mount = '/content'): string {
  const total = Math.max(availKb + 10 * MIB, 200 * MIB);
  const used = total - availKb;
  return `Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay ${total} ${used} ${availKb} 50% ${mount}\n`;
}

interface SyntheticProfileOpts {
  id: string;
  quantizedModelGb: number;
  baseModelGb?: number;
  teOffloadSavingGb?: number;
  perBatch1024Gb?: number;
  rank32OverheadGb?: number;
  minSupportedVramGb?: number;
  recommendedVramGb?: number;
  supportsQuantize?: boolean;
  supportsTeCache?: boolean;
  supportedResolutions?: number[];
  assets?: ModelAssetSource[];
}

function makeExactProfile(opts: SyntheticProfileOpts): ModelProfile {
  const supportsQuantize = opts.supportsQuantize ?? true;
  const supportsTeCache = opts.supportsTeCache ?? true;
  return {
    schemaVersion: 2,
    id: opts.id,
    name: `Test Profile ${opts.id}`,
    family: 'test-dit',
    engineAdapter: 'test-adapter',
    tags: ['test-17'],
    isBuiltin: false,
    assets: opts.assets ?? [
      {
        role: 'transformer',
        sourceType: 'huggingface',
        repoOrUrl: 'org/test-model',
        revision: 'main',
        targetSubdir: '',
        requiresAuth: false,
        approxBytes: 10 * GIB,
      },
    ],
    vram: {
      baseModelGb: opts.baseModelGb ?? opts.quantizedModelGb + 4.0,
      quantizedModelGb: opts.quantizedModelGb,
      teOffloadSavingGb: opts.teOffloadSavingGb ?? 5.0,
      perBatch1024Gb: opts.perBatch1024Gb ?? 3.0,
      rank32OverheadGb: opts.rank32OverheadGb ?? 0.8,
      minSupportedVramGb: opts.minSupportedVramGb ?? 12,
      recommendedVramGb: opts.recommendedVramGb ?? 40,
    },
    capabilities: {
      supportsQuantize,
      quantizeModes: supportsQuantize ? ['qfloat8', 'fp8', 'none'] : ['none'],
      supportsTeCache,
      supportsGradientCheckpointing: true,
      supportsMidSampling: false,
      supportsResume: false,
      supportedResolutions: opts.supportedResolutions ?? [512, 768, 1024],
    },
    defaults: {
      steps: 100,
      learningRate: 1e-4,
      loraRank: 32,
      batchSize: 1,
      gradAccum: 1,
      resolution: 1024,
      saveEvery: 50,
      optimizer: 'adamw8bit',
      scheduler: 'constant',
      dtype: 'bf16',
      quantizeMode: supportsQuantize ? 'qfloat8' : 'none',
      cacheTextEmbeddings: false,
      disableSampling: true,
      sampleEvery: 100,
    },
    advancedFields: [],
    conflictRules: [],
    estimatedSecPerStepL4: 4.0,
    outputFormat: 'safetensors',
  };
}

// A100 (40 GB): CUDA baseline = 1.2 GB, perBatch1024 = 3.0 GB, rank32 = 0.8 GB => fixed overhead = 5.0 GB
// quantizedModelGb + 5.0 = totalGb:
//   31.80 + 5.0 = 36.80 GB => 36.80 / 40 = 92.00% EXACT
//   31.84 + 5.0 = 36.84 GB => 36.84 / 40 = 92.10% EXACT
//   35.00 + 5.0 = 40.00 GB => 40.00 / 40 = 100.00% EXACT
//   35.20 + 5.0 = 40.20 GB => 40.20 / 40 = 100.50% (> 100%, fixable via cacheTextEmbeddings saving 5.0 GB -> 35.20 GB)
const PROFILE_A100_92_0 = makeExactProfile({ id: 'p-a100-92-0', quantizedModelGb: 31.8 });
const PROFILE_A100_92_1 = makeExactProfile({ id: 'p-a100-92-1', quantizedModelGb: 31.84 });
const PROFILE_A100_100_0 = makeExactProfile({ id: 'p-a100-100-0', quantizedModelGb: 35.0 });
const PROFILE_A100_OVER_FIXABLE = makeExactProfile({
  id: 'p-a100-over-fix',
  quantizedModelGb: 35.2,
  teOffloadSavingGb: 5.0,
});
const PROFILE_UNFIXABLE_48G = makeExactProfile({
  id: 'p-unfixable-48g',
  quantizedModelGb: 46.0,
  baseModelGb: 46.0,
  teOffloadSavingGb: 0,
  minSupportedVramGb: 48,
  recommendedVramGb: 80,
  supportsQuantize: false,
  supportsTeCache: false,
  supportedResolutions: [1024],
});

// L4 (22.5 GB): perBatch1024 = 2.4, rank32 = 0.6, cuda = 1.2 => fixed overhead = 4.2 GB
//   16.50 + 4.2 = 20.70 GB => 20.70 / 22.5 = 92.00% EXACT
//   16.53 + 4.2 = 20.73 GB => 20.73 / 22.5 = 92.13%
//   14.80 + 4.2 = 19.00 GB => 84.44% on L4 (passes pre-acquire), > 15.0 GB when nvidia-smi probes 15360 MiB
const PROFILE_L4_92_0 = makeExactProfile({
  id: 'p-l4-92-0',
  quantizedModelGb: 16.5,
  perBatch1024Gb: 2.4,
  rank32OverheadGb: 0.6,
  teOffloadSavingGb: 3.0,
  minSupportedVramGb: 12,
  recommendedVramGb: 24,
});
const PROFILE_L4_92_1 = makeExactProfile({
  id: 'p-l4-92-1',
  quantizedModelGb: 16.53,
  perBatch1024Gb: 2.4,
  rank32OverheadGb: 0.6,
  teOffloadSavingGb: 3.0,
  minSupportedVramGb: 12,
  recommendedVramGb: 24,
});
const PROFILE_L4_19G_MULTI_ASSET = makeExactProfile({
  id: 'p-l4-19g-multi',
  quantizedModelGb: 14.8,
  perBatch1024Gb: 2.4,
  rank32OverheadGb: 0.6,
  teOffloadSavingGb: 3.0,
  minSupportedVramGb: 12,
  recommendedVramGb: 24,
  assets: [
    {
      role: 'transformer',
      sourceType: 'huggingface',
      repoOrUrl: 'org/main-transformer',
      revision: 'main',
      targetSubdir: '',
      requiresAuth: false,
      approxBytes: 10 * GIB,
    },
    {
      role: 'vae',
      sourceType: 'huggingface',
      repoOrUrl: 'org/main-vae',
      revision: 'main',
      targetSubdir: '',
      requiresAuth: false,
      approxBytes: 2 * GIB + 1, // sum = 12 GiB + 1 B => ceil(sum * 1.4) + 6 GiB tests Math.ceil strictly
    },
  ],
});
const PROFILE_L4_SMALL_ASSETS_5G = makeExactProfile({
  id: 'p-l4-5g-assets',
  quantizedModelGb: 14.8,
  perBatch1024Gb: 2.4,
  rank32OverheadGb: 0.6,
  teOffloadSavingGb: 3.0,
  minSupportedVramGb: 12,
  recommendedVramGb: 24,
  assets: [
    {
      role: 'transformer',
      sourceType: 'huggingface',
      repoOrUrl: 'org/small-model',
      revision: 'main',
      targetSubdir: '',
      requiresAuth: false,
      approxBytes: 5 * GIB, // required = 7 GiB + 6 GiB = 13 GiB (< 20 GiB warning boundary)
    },
  ],
});
const PROFILE_G4_50G = makeExactProfile({
  id: 'p-g4-50g',
  quantizedModelGb: 45.8,
  perBatch1024Gb: 2.4,
  rank32OverheadGb: 0.6,
  teOffloadSavingGb: 4.0,
  minSupportedVramGb: 24,
  recommendedVramGb: 80,
  assets: PROFILE_L4_19G_MULTI_ASSET.assets,
});

// 10 GB custom gpuVramGb: 9.20 / 10 = 92.0% (must stay 'ok' despite > 10 - 1.0 = 9.0 GB in validator.ts!)
// 9.21 / 10 = 92.1% (must be 'warning')
const PROFILE_10G_92_0 = makeExactProfile({
  id: 'p-10g-92-0',
  quantizedModelGb: 6.0,
  perBatch1024Gb: 1.6,
  rank32OverheadGb: 0.4,
  teOffloadSavingGb: 1.5,
  minSupportedVramGb: 8,
  recommendedVramGb: 12,
}); // 6.0 + 1.6 + 0.4 + 1.2 = 9.20 GB
const PROFILE_10G_92_1 = makeExactProfile({
  id: 'p-10g-92-1',
  quantizedModelGb: 6.01,
  perBatch1024Gb: 1.6,
  rank32OverheadGb: 0.4,
  teOffloadSavingGb: 1.5,
  minSupportedVramGb: 8,
  recommendedVramGb: 12,
}); // 6.01 + 1.6 + 0.4 + 1.2 = 9.21 GB

const ALL_SYNTHETIC_PROFILES: readonly ModelProfile[] = [
  PROFILE_A100_92_0,
  PROFILE_A100_92_1,
  PROFILE_A100_100_0,
  PROFILE_A100_OVER_FIXABLE,
  PROFILE_UNFIXABLE_48G,
  PROFILE_L4_92_0,
  PROFILE_L4_92_1,
  PROFILE_L4_19G_MULTI_ASSET,
  PROFILE_L4_SMALL_ASSETS_5G,
  PROFILE_G4_50G,
  PROFILE_10G_92_0,
  PROFILE_10G_92_1,
];

interface MockComputeBehavior {
  nvidiaSmiStdout?: string;
  nvidiaSmiFail?: boolean;
  remoteFreeBytes?: number;
  dfFailBytesMode?: boolean;
  dfFailAll?: boolean;
  dfErrorText?: string;
  sessionVramMib?: number;
  sessionGpuName?: string;
  sessionHardwareOverride?: string;
  liveSessions?: ComputeSession[];
}

interface MockComputeHarness {
  provider: ComputeProvider;
  acquireCalls: number;
  acquireRequests: AcquireGpuRequest[];
  releaseCalls: number;
  releasedSessions: ComputeSession[];
  packAndUploadDirCalls: number;
  execCalls: Array<{ script: string; opts?: ExecOptions }>;
  nvidiaSmiCalls: number;
  dfCalls: number;
  installExecCalls: number;
  launchExecCalls: number;
  setBehavior: (patch: Partial<MockComputeBehavior>) => void;
  resetCounters: () => void;
}

function parseScriptEnvVar(script: string, name: string): string | undefined {
  const sq = new RegExp(`(?:^|[\\n;]\\s*)(?:export\\s+)?${name}='([^']*)'`).exec(script);
  if (sq) return sq[1];
  const dq = new RegExp(`(?:^|[\\n;]\\s*)(?:export\\s+)?${name}="([^"]*)"`).exec(script);
  if (dq) return dq[1];
  const uq = new RegExp(`(?:^|[\\n;]\\s*)(?:export\\s+)?${name}=([^\\s'";]+)`).exec(script);
  return uq ? uq[1] : undefined;
}

function isSmokeTestScript(script: string): boolean {
  if (script.includes('setsid') || script.includes('_run_train.sh')) return false;
  return (
    script.includes('STELAXIS_SMOKE_ID') ||
    script.includes('__STELAXIS_SMOKE_RESULT__') ||
    script.includes('STELAXIS_SMOKE_TEST_OK')
  );
}

function buildMockSmokeOkStdout(script: string, defaultEngine = 'mock.engine.t17'): string {
  const runId = parseScriptEnvVar(script, 'STELAXIS_RUN_ID') ?? 'mock-run';
  const probeId = parseScriptEnvVar(script, 'STELAXIS_SMOKE_ID') ?? 'smoke-mock';
  const engine = parseScriptEnvVar(script, 'STELAXIS_ENGINE_ID') ?? defaultEngine;
  const smokeDir = parseScriptEnvVar(script, 'SMOKE_DIR') ?? parseScriptEnvVar(script, 'STELAXIS_SMOKE_DIR');
  const rawSmokeOut = parseScriptEnvVar(script, 'STELAXIS_SMOKE_OUTPUT_DIR') ?? parseScriptEnvVar(script, 'STELAXIS_SMOKE_OUT');
  const isolatedOutputDir =
    rawSmokeOut && !rawSmokeOut.includes('$')
      ? rawSmokeOut
      : smokeDir && !smokeDir.includes('$')
        ? `${smokeDir.replace(/\/+$/, '')}/output`
        : `/content/runs/${runId}/.stelaxis_smoke_${probeId}/output`;
  const resumeStep = Number.parseInt(parseScriptEnvVar(script, 'STELAXIS_SMOKE_RESUME_STEP') ?? '0', 10);
  const startStep = Number.isInteger(resumeStep) && resumeStep >= 0 ? resumeStep : 0;
  const record = {
    version: 1,
    kind: 'one_step_train',
    status: 'ok',
    engine,
    runId,
    probeId,
    cuda: true,
    executedSteps: 1,
    startStep,
    endStep: startStep + 1,
    totalSteps: startStep + 1,
    forwardSteps: 1,
    backwardSteps: 1,
    optimizerSteps: 1,
    stepEvidenceSource: 'pytorch_hooks',
    peakVramGb: 11.4,
    peakVramSource: 'cuda_max_memory',
    stepDurationSec: 2.2,
    isolatedOutputDir,
    savedCheckpoints: 0,
  };
  return `__STELAXIS_SMOKE_RESULT__ ${JSON.stringify(record)}\n[+] STELAXIS_SMOKE_TEST_OK\n`;
}

function createMockComputeHarness(initial: MockComputeBehavior = {}): MockComputeHarness {
  let behavior: MockComputeBehavior = {
    nvidiaSmiStdout: '23040\n', // 22.5 GB default
    remoteFreeBytes: 100 * GIB,
    ...initial,
  };
  let acquireCalls = 0;
  const acquireRequests: AcquireGpuRequest[] = [];
  let releaseCalls = 0;
  const releasedSessions: ComputeSession[] = [];
  let packAndUploadDirCalls = 0;
  const execCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  let nvidiaSmiCalls = 0;
  let dfCalls = 0;
  let installExecCalls = 0;
  let launchExecCalls = 0;

  const provider: ComputeProvider = {
    id: 'mock.compute.t17',
    displayName: 'Mock Compute T17',
    getOverview: async () => ({
      providerId: 'mock.compute.t17',
      connected: true,
      canMutate: true,
      accounts: [{ id: 'acc-1', label: 'Mock Acc', active: true, balanceCu: 100 }],
      sessions: behavior.liveSessions ? structuredClone(behavior.liveSessions) : [],
      forwards: [],
    }),
    acquire: async (req) => {
      acquireCalls += 1;
      acquireRequests.push(req);
      const matched = req.reuseSession
        ? (behavior.liveSessions ?? []).find((s) => s.name === req.reuseSession)
        : undefined;
      return {
        id: matched?.id ?? `sess-t17-${acquireCalls}`,
        name: req.reuseSession || `mock-gpu-t17-${acquireCalls}`,
        providerId: 'mock.compute.t17',
        hardware: matched?.hardware ?? behavior.sessionHardwareOverride ?? req.hardware,
        gpuName: matched?.gpuName ?? behavior.sessionGpuName,
        vramMib: matched?.vramMib ?? behavior.sessionVramMib,
        status: 'running',
        reused: Boolean(req.reuseSession),
      };
    },
    release: async (session) => {
      releaseCalls += 1;
      releasedSessions.push(structuredClone(session));
    },
    extend: async () => ({ ok: true }),
    exec: async (_session, script, opts): Promise<ExecResult> => {
      execCalls.push({ script, opts });

      if (script.includes('nvidia-smi')) {
        nvidiaSmiCalls += 1;
        if (behavior.nvidiaSmiFail) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'nvidia-smi not found', error: 'nvidia-smi failed' };
        }
        return { ok: true, exitCode: 0, stdout: behavior.nvidiaSmiStdout ?? '23040\n', stderr: '' };
      }

      if (/\bdf\b/.test(script)) {
        dfCalls += 1;
        if (behavior.dfFailAll) {
          const errMsg = behavior.dfErrorText ?? 'df failed';
          return { ok: false, exitCode: 1, stdout: '', stderr: errMsg, error: errMsg };
        }
        const free = behavior.remoteFreeBytes ?? 100 * GIB;
        if (script.includes('-PB1') || script.includes('-B1')) {
          if (behavior.dfFailBytesMode) {
            return { ok: false, exitCode: 1, stdout: '', stderr: 'df: invalid option -- B', error: 'unsupported -B1' };
          }
          return { ok: true, exitCode: 0, stdout: makeDfBytesOutput(free), stderr: '' };
        }
        if (script.includes('-kP') || script.includes('-Pk') || script.includes('-k')) {
          return { ok: true, exitCode: 0, stdout: makeDfKbOutput(Math.floor(free / 1024)), stderr: '' };
        }
        return { ok: true, exitCode: 0, stdout: makeDfBytesOutput(free), stderr: '' };
      }

      if (script.includes(INSTALL_MARKER)) {
        installExecCalls += 1;
      }
      if (script.includes('_run_train.sh') || script.includes('setsid') || script.includes(LAUNCH_MARKER)) {
        launchExecCalls += 1;
      }

      if (isSmokeTestScript(script)) {
        return {
          ok: true,
          exitCode: 0,
          stdout: buildMockSmokeOkStdout(script, 'mock.engine.t17'),
          stderr: '',
        };
      }

      if (script.includes('STELAXIS_POLL:')) {
        const chunk = '100/100 [00:05<00:00, 0.05s/it, loss: 0.031]\n';
        const payload = {
          offset: Buffer.byteLength(chunk, 'utf8'),
          size: Buffer.byteLength(chunk, 'utf8'),
          alive: false,
          rc: 0,
          chunk,
          partial: false,
        };
        return { ok: true, exitCode: 0, stdout: `STELAXIS_POLL:${JSON.stringify(payload)}`, stderr: '' };
      }

      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    uploadFile: async () => undefined,
    downloadFile: async () => undefined,
    packAndUploadDir: async () => {
      packAndUploadDirCalls += 1;
      return { fileCount: 2, archiveBytes: 4096 };
    },
    downloadAndExtractDir: async (_session, _remoteDir, localDir) => {
      fs.mkdirSync(localDir, { recursive: true });
      fs.writeFileSync(path.join(localDir, 'lora_final.safetensors'), makeMiniSafetensors());
      return { downloadedBytes: 128, fileCount: 1 };
    },
    mountStorage: async () => ({ ok: true, mountPath: '/content/drive' }),
    openPortForward: async () => {
      throw new Error('not used');
    },
    closePortForward: async () => undefined,
  };

  provideMockDeliveryInventory(provider, 'mock training execution completed\n');

  return {
    provider,
    get acquireCalls() { return acquireCalls; },
    acquireRequests,
    get releaseCalls() { return releaseCalls; },
    releasedSessions,
    get packAndUploadDirCalls() { return packAndUploadDirCalls; },
    execCalls,
    get nvidiaSmiCalls() { return nvidiaSmiCalls; },
    get dfCalls() { return dfCalls; },
    get installExecCalls() { return installExecCalls; },
    get launchExecCalls() { return launchExecCalls; },
    setBehavior: (patch) => {
      behavior = { ...behavior, ...patch };
    },
    resetCounters: () => {
      acquireCalls = 0;
      acquireRequests.length = 0;
      releaseCalls = 0;
      releasedSessions.length = 0;
      packAndUploadDirCalls = 0;
      execCalls.length = 0;
      nvidiaSmiCalls = 0;
      dfCalls = 0;
      installExecCalls = 0;
      launchExecCalls = 0;
    },
  };
}

interface MockStorageHarness {
  provider: StorageCloudProvider;
  ensureAssetsOnSessionCalls: number;
  resetCounters: () => void;
}

function createMockStorageHarness(): MockStorageHarness {
  let ensureAssetsOnSessionCalls = 0;
  const provider: StorageCloudProvider = {
    id: 'stelaxis.storage-cloud',
    displayName: 'Mock Storage T17',
    ensureAssetsOnSession: async (req) => {
      ensureAssetsOnSessionCalls += 1;
      const resolvedPaths: Record<string, string> = {};
      for (const asset of req.assets) {
        resolvedPaths[asset.role] = `${req.remoteTargetDir}/${asset.role}.safetensors`;
      }
      return {
        ok: true,
        resolvedPaths,
        cacheHits: 0,
        downloadedBytes: 1024,
        elapsedMs: 10,
      };
    },
    listCachedModels: async () => [],
    evictCacheEntry: async () => false,
    archiveArtifacts: async () => ({ ok: true, destinations: [] }),
    checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
  };
  return {
    provider,
    get ensureAssetsOnSessionCalls() { return ensureAssetsOnSessionCalls; },
    resetCounters: () => {
      ensureAssetsOnSessionCalls = 0;
    },
  };
}

function createSyntheticEngine(profiles: readonly ModelProfile[]): TrainingEngine {
  return {
    id: 'mock.engine.t17',
    displayName: 'Mock Engine T17',
    description: 'Synthetic engine for exact VRAM/disk boundary testing',
    getVersionInfo: async () => ({ pinnedRef: 'test-ref', mode: 'pinned' }),
    listRecipes: async () => [],
    importRecipe: async (r) => r,
    listModelProfiles: async () => profiles.map((p) => structuredClone(p)),
    buildInstallScript: () => `echo ${INSTALL_MARKER}\n`,
    buildJobFiles: (_spec, ctx) => [
      { remotePath: `${ctx.remoteRunDir}/job_config.yaml`, content: 'job: mock\n', mode: '0644' },
    ],
    buildLaunchScript: () => `#!/usr/bin/env bash\necho ${LAUNCH_MARKER}\n`,
    parseLogLine: () => null,
  };
}

interface RouteResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

interface Test17World {
  rootDir: string;
  outputRoot: string;
  compute: MockComputeHarness;
  storage: MockStorageHarness;
  engine: TrainingEngine;
  runs: RunOrchestratorPort;
  invokeTrainer: <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    body?: unknown,
  ) => Promise<RouteResponse<T>>;
  waitForRunTerminal: (runId: string, timeoutMs?: number) => Promise<RunRecord>;
  cleanup: () => void;
}

interface Test17WorldOptions {
  computeBehavior?: MockComputeBehavior;
  enableStorageCloud?: boolean;
}

async function createTest17World(
  computeBehaviorOrOpts: MockComputeBehavior | Test17WorldOptions = {},
): Promise<Test17World> {
  const isOpts =
    'computeBehavior' in computeBehaviorOrOpts || 'enableStorageCloud' in computeBehaviorOrOpts;
  const computeBehavior: MockComputeBehavior = isOpts
    ? ((computeBehaviorOrOpts as Test17WorldOptions).computeBehavior ?? {})
    : (computeBehaviorOrOpts as MockComputeBehavior);
  const enableStorageCloud = isOpts
    ? ((computeBehaviorOrOpts as Test17WorldOptions).enableStorageCloud ?? true)
    : true;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const appDataRoot = path.join(rootDir, 'app-data');
  const outputRoot = path.join(appDataRoot, 'output');
  const trainerDataDir = path.join(appDataRoot, 'plugins', 'stelaxis.trainer-studio');
  const datasetDir = path.join(appDataRoot, 'datasets', 'healthy_ds');
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.mkdirSync(trainerDataDir, { recursive: true });
  fs.mkdirSync(datasetDir, { recursive: true });
  fs.writeFileSync(path.join(datasetDir, '01.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(datasetDir, '01.txt'), 'sks_test portrait', 'utf8');

  const computeProviders = new Map<string, ComputeProvider>();
  const trainingEngines = new Map<string, TrainingEngine>();
  const datasetProviders = new Map<string, DatasetProvider>();
  const storageProviders = new Map<string, StorageCloudProvider>();
  const workflowPorts = new Map<string, WorkflowAutomationPort>();

  const registry: CapabilityRegistry = {
    registerComputeProvider(p) {
      computeProviders.set(p.id, p);
      return { dispose: () => { computeProviders.delete(p.id); } };
    },
    getComputeProvider: (id) => (id ? computeProviders.get(id) ?? null : Array.from(computeProviders.values())[0] ?? null),
    listComputeProviders: () => Array.from(computeProviders.values()),
    registerTrainingEngine(e) {
      trainingEngines.set(e.id, e);
      return { dispose: () => { trainingEngines.delete(e.id); } };
    },
    getTrainingEngine: (id) => trainingEngines.get(id) ?? null,
    listTrainingEngines: () => Array.from(trainingEngines.values()),
    registerDatasetProvider(p) {
      datasetProviders.set(p.id, p);
      return { dispose: () => { datasetProviders.delete(p.id); } };
    },
    getDatasetProvider: (id) => (id ? datasetProviders.get(id) ?? null : Array.from(datasetProviders.values())[0] ?? null),
    listDatasetProviders: () => Array.from(datasetProviders.values()),
    registerStorageProvider(p) {
      storageProviders.set(p.id, p);
      return { dispose: () => { storageProviders.delete(p.id); } };
    },
    getStorageProvider: (id) => (id ? storageProviders.get(id) ?? null : Array.from(storageProviders.values())[0] ?? null),
    listStorageProviders: () => Array.from(storageProviders.values()),
    registerWorkflowPort(p) {
      workflowPorts.set(p.id, p);
      return { dispose: () => { workflowPorts.delete(p.id); } };
    },
    getWorkflowPort: (id) => (id ? workflowPorts.get(id) ?? null : Array.from(workflowPorts.values())[0] ?? null),
    listWorkflowPorts: () => Array.from(workflowPorts.values()),
  };

  const listeners = new Map<StelaxisEvent['type'], Set<(ev: StelaxisEvent) => void>>();
  const events: ScopedEventBus = {
    emit(ev) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
    },
    on(type, handler) {
      const wrapped = (ev: StelaxisEvent) => {
        if (ev.type === type) handler(ev as Extract<StelaxisEvent, { type: typeof type }>);
      };
      const set = listeners.get(type) ?? new Set<(ev: StelaxisEvent) => void>();
      set.add(wrapped);
      listeners.set(type, set);
      return { dispose: () => { set.delete(wrapped); } };
    },
  };

  const runMap = new Map<string, RunRecord>();
  const logMap = new Map<string, RunEventRecord[]>();
  let nextLogId = 1;
  let grabLockOwner: string | null = null;

  const runs: RunOrchestratorPort = {
    createRun(input) {
      const now = Date.now();
      const rec: RunRecord = {
        ...structuredClone(input),
        logOffset: 0,
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      };
      runMap.set(rec.id, rec);
      logMap.set(rec.id, []);
      events.emit({ type: 'run.updated', run: structuredClone(rec) });
      return structuredClone(rec);
    },
    getRun: (id) => {
      const found = runMap.get(id);
      return found ? structuredClone(found) : null;
    },
    listRuns: () => Array.from(runMap.values()).map((r) => structuredClone(r)),
    updateRun(id, patch) {
      const existing = runMap.get(id);
      if (!existing) return null;
      const now = Date.now();
      const nextStatus = patch.status ?? existing.status;
      const isTerminal = nextStatus === 'completed' || nextStatus === 'stopped' || nextStatus === 'failed';
      const updated: RunRecord = {
        ...existing,
        status: nextStatus,
        session: patch.session !== undefined ? structuredClone(patch.session) : existing.session,
        remoteRunDir: patch.remoteRunDir !== undefined ? patch.remoteRunDir : existing.remoteRunDir,
        logOffset: patch.logOffset !== undefined ? patch.logOffset : existing.logOffset,
        config: patch.config ? { ...existing.config, ...structuredClone(patch.config) } : existing.config,
        metrics: patch.metrics ? { ...existing.metrics, ...structuredClone(patch.metrics) } : existing.metrics,
        updatedAt: now,
        finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : isTerminal ? now : existing.finishedAt,
      };
      runMap.set(id, updated);
      events.emit({ type: 'run.updated', run: structuredClone(updated) });
      return structuredClone(updated);
    },
    appendLog(runId, level, message, metric) {
      const list = logMap.get(runId) ?? [];
      const entry: RunEventRecord = {
        id: nextLogId++,
        runId,
        seq: list.length + 1,
        level,
        message,
        step: metric?.step ?? null,
        loss: metric?.loss ?? null,
        createdAt: Date.now(),
      };
      list.push(entry);
      logMap.set(runId, list);
      events.emit({ type: 'run.log', runId, entry: structuredClone(entry) });
      return structuredClone(entry);
    },
    listLogs: (runId) => (logMap.get(runId) ?? []).map((e) => structuredClone(e)),
    acquireGlobalGrabLock(ownerId) {
      if (grabLockOwner !== null) return null;
      grabLockOwner = ownerId;
      return {
        dispose: () => {
          if (grabLockOwner === ownerId) grabLockOwner = null;
        },
      };
    },
    registerReattachHandler: () => ({ dispose: () => undefined }),
  };

  const healthyDatasetRecord: DatasetRecord = {
    id: 'healthy_ds',
    name: 'healthy_ds',
    localPath: datasetDir,
    importMode: 'folder',
    fileCount: 10,
    totalBytes: 1024 * 1024,
    createdAt: Date.now(),
  };

  const mockDatasetProvider: DatasetProvider & {
    getDatasetHealth(id: string): Promise<{
      totalImages: number;
      captionedCount: number;
      missingCaptionFiles: string[];
      emptyCaptionFiles: string[];
      captionReadErrorFiles: string[];
      corruptedFiles: string[];
      smallImageFiles: string[];
      readyForTraining: boolean;
      captionCoverage: number;
    } | null>;
  } = {
    id: 'stelaxis.dataset-studio',
    listDatasets: async () => [healthyDatasetRecord],
    getDataset: async (id) => (id === 'healthy_ds' ? healthyDatasetRecord : null),
    getDatasetHealth: async (id) =>
      id === 'healthy_ds'
        ? {
            totalImages: 10,
            captionedCount: 10,
            missingCaptionFiles: [],
            emptyCaptionFiles: [],
            captionReadErrorFiles: [],
            corruptedFiles: [],
            smallImageFiles: [],
            readyForTraining: true,
            captionCoverage: 1,
          }
        : null,
  };

  const compute = createMockComputeHarness(computeBehavior);
  const storage = createMockStorageHarness();
  const engine = createSyntheticEngine(ALL_SYNTHETIC_PROFILES);

  const disposables: Disposable[] = [
    registry.registerComputeProvider(compute.provider),
    ...(enableStorageCloud ? [registry.registerStorageProvider(storage.provider)] : []),
    registry.registerTrainingEngine(engine),
    registry.registerDatasetProvider(mockDatasetProvider),
  ];

  const routes = new Map<string, PluginRouteDefinition>();
  const coreSettings: Record<string, unknown> = { outputDir: outputRoot };
  const pluginSettings: Record<string, unknown> = {};
  const trainerManifest = JSON.parse(
    fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8'),
  ) as PluginManifest;

  const subscriptions: Disposable[] = [];
  const ctx: PluginContext = {
    pluginId: trainerManifest.id,
    manifest: trainerManifest,
    rootDir: TRAINER_PLUGIN_ROOT,
    dataDir: trainerDataDir,
    appDataRoot,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    events,
    settings: {
      getAll: () => ({ ...pluginSettings }),
      get: <T = unknown>(k: string, fb?: T): T => (k in pluginSettings ? (pluginSettings[k] as T) : (fb as T)),
      set: (k, v) => { pluginSettings[k] = v; },
      getCore: <T = unknown>(k: string, fb?: T): T => (k in coreSettings ? (coreSettings[k] as T) : (fb as T)),
    },
    registry,
    runs,
    subscriptions,
    registerRoute(route) {
      routes.set(`${route.method} ${route.path}`, route);
      return { dispose: () => { routes.delete(`${route.method} ${route.path}`); } };
    },
    registerInterval: () => ({ dispose: () => undefined }),
    registerDiagnostic: () => ({ dispose: () => undefined }),
  };

  await trainerPlugin.activate(compatHarness(ctx));

  const invokeTrainer = async <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    body?: unknown,
  ): Promise<RouteResponse<T>> => {
    const route = routes.get(`${method} ${routePath}`);
    if (!route) throw new Error(`Route not registered: ${method} ${routePath}`);
    const res = await route.handler({
      method,
      path: routePath,
      query: {},
      params: {},
      body,
      headers: {},
      signal: new AbortController().signal,
    });
    return { status: res.status ?? 200, headers: res.headers ?? {}, body: res.body as T };
  };

  const waitForRunTerminal = async (runId: string, timeoutMs = 5000): Promise<RunRecord> => {
    const isTerminal = (r: RunRecord | null): r is RunRecord =>
      Boolean(r && (r.status === 'completed' || r.status === 'stopped' || r.status === 'failed'));
    const cur = runs.getRun(runId);
    if (isTerminal(cur)) return cur;
    return new Promise<RunRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error(`Timed out waiting for run ${runId} (last=${runs.getRun(runId)?.status})`));
      }, timeoutMs);
      const sub = events.on('run.updated', (ev) => {
        if (ev.run.id === runId && isTerminal(ev.run)) {
          clearTimeout(timer);
          sub.dispose();
          resolve(ev.run);
        }
      });
    });
  };

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    while (subscriptions.length > 0) subscriptions.pop()?.dispose();
    while (disposables.length > 0) disposables.pop()?.dispose();
    fs.rmSync(rootDir, { recursive: true, force: true });
  };
  activeCleanups.push(cleanup);

  return {
    rootDir,
    outputRoot,
    compute,
    storage,
    engine,
    runs,
    invokeTrainer,
    waitForRunTerminal,
    cleanup,
  };
}

function buildStartBody(
  profileId: string,
  hardware: GpuTier,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    jobName: `job_${profileId}`,
    engineId: 'mock.engine.t17',
    profileId,
    datasetId: 'healthy_ds',
    datasetProviderId: 'stelaxis.dataset-studio',
    hardware,
    autoStopOnFinish: true,
    enableSmokeTest: false,
    steps: 100,
    saveEvery: 50,
    ...overrides,
  };
}

function assertNoDownloadOrTrainingExecuted(world: Test17World): void {
  expect(world.storage.ensureAssetsOnSessionCalls).toBe(0);
  expect(world.compute.packAndUploadDirCalls).toBe(0);
  expect(world.compute.installExecCalls).toBe(0);
  expect(world.compute.launchExecCalls).toBe(0);
  const forbiddenExecs = world.compute.execCalls.filter(
    (c) =>
      c.script.includes('_run_train.sh') ||
      c.script.includes('setsid') ||
      c.script.includes(INSTALL_MARKER) ||
      c.script.includes(LAUNCH_MARKER),
  );
  expect(forbiddenExecs).toEqual([]);
}

describe('P14 Task 17: VRAM 92% / 100% exact boundaries & autoFixPatch', () => {
  it('enforces strict 92.0% ok, 92.1% warning, 100.0% warning, >100% error + autoFixPatch / switch_gpu in checkVramPreflight', () => {
    expect(VRAM_WARNING_RATIO).toBe(0.92);

    // Exact 92.0% on A100 (36.80 / 40.00 = 0.9200) -> ok
    const r92_0 = checkVramPreflight({
      profile: PROFILE_A100_92_0,
      hardware: 'A100',
      gpuVramGb: 40,
      phase: 'pre_acquire',
    });
    expect(r92_0.check.id).toBe('vram');
    expect(r92_0.check.ok).toBe(true);
    expect(r92_0.check.severity).toBe('ok');

    // Exact 92.1% on A100 (36.84 / 40.00 = 0.9210) -> warning (strictly > 0.92 even though 36.84 <= 40 - 1.0)
    const r92_1 = checkVramPreflight({
      profile: PROFILE_A100_92_1,
      hardware: 'A100',
      gpuVramGb: 40,
      phase: 'pre_acquire',
    });
    expect(r92_1.check.id).toBe('vram');
    expect(r92_1.check.ok).toBe(true);
    expect(r92_1.check.severity).toBe('warning');

    // Exact 92.0% vs 92.13% on L4 (20.70 / 22.5 vs 20.73 / 22.5)
    const l4Ok = checkVramPreflight({
      profile: PROFILE_L4_92_0,
      hardware: 'L4',
      gpuVramGb: 22.5,
      phase: 'pre_acquire',
    });
    expect(l4Ok.check.ok).toBe(true);
    expect(l4Ok.check.severity).toBe('ok');

    const l4Warn = checkVramPreflight({
      profile: PROFILE_L4_92_1,
      hardware: 'L4',
      gpuVramGb: 22.5,
      phase: 'pre_acquire',
    });
    expect(l4Warn.check.ok).toBe(true);
    expect(l4Warn.check.severity).toBe('warning');

    // 10 GB VRAM: 9.20 GB is exact 92.0% (must NOT leak validator.ts's gpuVramGb - 1.0 = 9.0 GB warning!)
    const g10Ok = checkVramPreflight({
      profile: PROFILE_10G_92_0,
      hardware: 'T4',
      gpuVramGb: 10,
      phase: 'pre_acquire',
    });
    expect(g10Ok.check.ok).toBe(true);
    expect(g10Ok.check.severity).toBe('ok');

    const g10Warn = checkVramPreflight({
      profile: PROFILE_10G_92_1,
      hardware: 'T4',
      gpuVramGb: 10,
      phase: 'pre_acquire',
    });
    expect(g10Warn.check.ok).toBe(true);
    expect(g10Warn.check.severity).toBe('warning');

    // Exact 100.0% on A100 (40.00 / 40.00) -> warning, NOT error
    const r100_0 = checkVramPreflight({
      profile: PROFILE_A100_100_0,
      hardware: 'A100',
      gpuVramGb: 40,
      phase: 'pre_acquire',
    });
    expect(r100_0.check.ok).toBe(true);
    expect(r100_0.check.severity).toBe('warning');

    // > 100% fixable (40.20 / 40.00) -> error + apply_autofix + working autoFixPatch
    const rOver = checkVramPreflight({
      profile: PROFILE_A100_OVER_FIXABLE,
      hardware: 'A100',
      gpuVramGb: 40,
      phase: 'pre_acquire',
    });
    expect(rOver.check.ok).toBe(false);
    expect(rOver.check.severity).toBe('error');
    expect(rOver.check.action?.kind).toBe('apply_autofix');
    const patch = rOver.check.action?.autoFixPatch ?? rOver.autoFixPatch;
    expect(patch).toBeDefined();
    expect(Object.keys(patch ?? {}).length).toBeGreaterThan(0);

    // Applying autoFixPatch clears the VRAM error
    const rAfterFix = checkVramPreflight({
      profile: PROFILE_A100_OVER_FIXABLE,
      hardware: 'A100',
      gpuVramGb: 40,
      config: patch,
      phase: 'pre_acquire',
    });
    expect(rAfterFix.check.ok).toBe(true);
    expect(rAfterFix.check.severity).not.toBe('error');

    // Unfixable hardware insufficient (48G min on A100 40G) -> error + switch_gpu without autoFixPatch
    const rUnfix = checkVramPreflight({
      profile: PROFILE_UNFIXABLE_48G,
      hardware: 'A100',
      gpuVramGb: 40,
      phase: 'pre_acquire',
    });
    expect(rUnfix.check.ok).toBe(false);
    expect(rUnfix.check.severity).toBe('error');
    expect(rUnfix.check.action?.kind).toBe('switch_gpu');
    expect(rUnfix.check.action?.autoFixPatch).toBeUndefined();
  });

  it('enforces 92.0% ok, 92.1% warning, >100% error + autoFixPatch on POST /preflight and blocks POST /start with 0 acquireCalls', async () => {
    vi.spyOn(fs, 'statfsSync').mockReturnValue(makeStatFsResult(50 * GIB));
    const world = await createTest17World({ nvidiaSmiStdout: '40960\n', remoteFreeBytes: 100 * GIB });

    // POST /preflight at 92.0% -> ok, acquireCalls === 0
    const pre92_0 = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>(
      'POST',
      '/preflight',
      buildStartBody(PROFILE_A100_92_0.id, 'A100'),
    );
    expect(pre92_0.status).toBe(200);
    expect(pre92_0.body.report.ok).toBe(true);
    const vram92_0 = pre92_0.body.report.checks.find((c) => c.id === 'vram');
    expect(vram92_0?.ok).toBe(true);
    expect(vram92_0?.severity).toBe('ok');
    expect(world.compute.acquireCalls).toBe(0);

    // POST /preflight at 92.1% -> warning, ok === true, acquireCalls === 0
    const pre92_1 = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>(
      'POST',
      '/preflight',
      buildStartBody(PROFILE_A100_92_1.id, 'A100'),
    );
    expect(pre92_1.status).toBe(200);
    expect(pre92_1.body.report.ok).toBe(true);
    const vram92_1 = pre92_1.body.report.checks.find((c) => c.id === 'vram');
    expect(vram92_1?.ok).toBe(true);
    expect(vram92_1?.severity).toBe('warning');
    expect(world.compute.acquireCalls).toBe(0);

    // POST /preflight at > 100% -> error + autoFixPatch, acquireCalls === 0
    const preOver = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>(
      'POST',
      '/preflight',
      buildStartBody(PROFILE_A100_OVER_FIXABLE.id, 'A100'),
    );
    expect(preOver.status).toBe(200);
    expect(preOver.body.report.ok).toBe(false);
    const vramOver = preOver.body.report.checks.find((c) => c.id === 'vram');
    expect(vramOver?.ok).toBe(false);
    expect(vramOver?.severity).toBe('error');
    const fixPatch = vramOver?.action?.autoFixPatch ?? preOver.body.report.autoFixPatch;
    expect(fixPatch).toBeDefined();
    expect(world.compute.acquireCalls).toBe(0);

    // Direct POST /start at > 100% -> HTTP 400, acquireCalls === 0, zero download/train
    const startOver = await world.invokeTrainer<{
      ok: boolean;
      preflightReport?: TrainerPreflightReport;
      autoFixPatch?: Record<string, unknown>;
    }>('POST', '/start', buildStartBody(PROFILE_A100_OVER_FIXABLE.id, 'A100'));
    expect(startOver.status).toBe(400);
    expect(startOver.body.ok).toBe(false);
    expect(startOver.body.preflightReport?.ok).toBe(false);
    expect(startOver.body.preflightReport?.blockingCheck?.id).toBe('vram');
    expect(startOver.body.autoFixPatch ?? startOver.body.preflightReport?.autoFixPatch).toBeDefined();
    expect(world.compute.acquireCalls).toBe(0);
    assertNoDownloadOrTrainingExecuted(world);

    // Spoofing gpuVramGb > tier cap (e.g. 999 GB on A100 40 GB) must NOT bypass VRAM blocking
    const startSpoofed = await world.invokeTrainer<{ ok: boolean }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_A100_OVER_FIXABLE.id, 'A100', { gpuVramGb: 999 }),
    );
    expect(startSpoofed.status).toBe(400);
    expect(startSpoofed.body.ok).toBe(false);
    expect(world.compute.acquireCalls).toBe(0);
    assertNoDownloadOrTrainingExecuted(world);

    // Direct POST /start at 92.1% warning -> NOT blocked, runs cleanly to completion
    const startWarn = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_A100_92_1.id, 'A100'),
    );
    expect(startWarn.status).toBe(200);
    expect(startWarn.body.ok).toBe(true);
    const term = await world.waitForRunTerminal(startWarn.body.run.id);
    expect(term.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);
    expect(world.storage.ensureAssetsOnSessionCalls).toBe(1);
    expect(world.compute.launchExecCalls).toBeGreaterThan(0);
  });
});

describe('P14 Task 17: Post-acquire nvidia-smi real GPU VRAM probe & blocking', () => {
  it('probes real GPU VRAM via nvidia-smi, overrides stale session.vramMib, and falls back safely on error', async () => {
    const compute = createMockComputeHarness({ nvidiaSmiStdout: '15360\n' });
    const sess: ComputeSession = {
      id: 's1',
      name: 'l4-downgraded',
      providerId: compute.provider.id,
      hardware: 'L4',
      vramMib: 23040, // 22.5 GB stale metadata; real nvidia-smi is 15360 MiB (15.0 GB)
      status: 'running',
    };

    const probed = await probeRemoteGpuVramGb(compute.provider, sess);
    expect(compute.nvidiaSmiCalls).toBe(1);
    expect(probed).toBeCloseTo(15.0, 1);

    // Multi-line output uses first GPU line
    compute.setBehavior({ nvidiaSmiStdout: ' 23034 \r\n 23034 \r\n' });
    const multi = await probeRemoteGpuVramGb(compute.provider, sess);
    expect(multi).toBeCloseTo(23034 / 1024, 1);

    // Command failure falls back to session.vramMib / 1024
    compute.setBehavior({ nvidiaSmiFail: true });
    const fb = await probeRemoteGpuVramGb(compute.provider, { ...sess, vramMib: 16384 });
    expect(fb).toBeCloseTo(16.0, 1);

    // Non-numeric output falls back to session.vramMib / 1024
    compute.setBehavior({ nvidiaSmiFail: false, nvidiaSmiStdout: '[Not Supported]\n' });
    const fbGarbage = await probeRemoteGpuVramGb(compute.provider, { ...sess, vramMib: 12288 });
    expect(fbGarbage).toBeCloseTo(12.0, 1);

    // Both nvidia-smi fail and no session.vramMib returns undefined without throwing
    compute.setBehavior({ nvidiaSmiFail: true });
    const none = await probeRemoteGpuVramGb(compute.provider, { ...sess, vramMib: undefined });
    expect(none).toBeUndefined();
  });

  it('blocks post-acquire when nvidia-smi VRAM is lower than expected tier, stops download/train, releases normal L4 but preserves G4 / RTX PRO 6000 / reused sessions', async () => {
    vi.spyOn(fs, 'statfsSync').mockReturnValue(makeStatFsResult(50 * GIB));

    // 1. Non-protected newly acquired L4: expected 22.5 GB (profile needs 19.0 GB), nvidia-smi reports 15360 MiB (15.0 GB)
    const worldL4 = await createTest17World({
      nvidiaSmiStdout: '15360\n',
      sessionVramMib: 23040,
      remoteFreeBytes: 100 * GIB,
    });
    const resL4 = await worldL4.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', { autoStopOnFinish: true }),
    );
    expect(resL4.status).toBe(200);
    const termL4 = await worldL4.waitForRunTerminal(resL4.body.run.id);
    expect(termL4.status).toBe('failed');
    expect(worldL4.compute.acquireCalls).toBe(1);
    expect(worldL4.compute.nvidiaSmiCalls).toBeGreaterThanOrEqual(1);
    assertNoDownloadOrTrainingExecuted(worldL4);
    expect(worldL4.compute.releaseCalls).toBe(0);
    const l4Metrics = termL4.metrics as {
      preflightOk?: boolean;
      autoStopped?: boolean;
      preflightReport?: TrainerPreflightReport;
      preflightAction?: { kind?: string; autoFixPatch?: Record<string, unknown> };
    };
    expect(l4Metrics.preflightOk).toBe(false);
    expect(l4Metrics.autoStopped).toBe(false);
    expect(l4Metrics.preflightReport?.ok).toBe(false);
    expect(l4Metrics.preflightReport?.blockingCheck?.id).toBe('vram');
    expect(l4Metrics.preflightReport?.availableVramGb).toBeCloseTo(15.0, 1);
    expect(l4Metrics.preflightAction?.kind).toBe('apply_autofix');
    expect(l4Metrics.preflightAction?.autoFixPatch).toBeDefined();

    // 1b. nvidia-smi fails, fallback session.vramMib = 15360 (15.0 GB < 19.0 GB) -> still blocks and releases normal L4
    const worldFallbackVram = await createTest17World({
      nvidiaSmiFail: true,
      sessionVramMib: 15360,
      remoteFreeBytes: 100 * GIB,
    });
    const resFbVram = await worldFallbackVram.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', { autoStopOnFinish: true }),
    );
    expect(resFbVram.status).toBe(200);
    const termFbVram = await worldFallbackVram.waitForRunTerminal(resFbVram.body.run.id);
    expect(termFbVram.status).toBe('failed');
    assertNoDownloadOrTrainingExecuted(worldFallbackVram);
    expect(worldFallbackVram.compute.releaseCalls).toBe(0);

    // 2. Protected G4: expected 96 GB (profile needs 50 GB), nvidia-smi reports 40960 MiB (40.0 GB) -> NEVER released
    const worldG4 = await createTest17World({
      nvidiaSmiStdout: '40960\n',
      sessionVramMib: 98304,
      remoteFreeBytes: 100 * GIB,
    });
    const resG4 = await worldG4.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_G4_50G.id, 'G4', { autoStopOnFinish: true }),
    );
    expect(resG4.status).toBe(200);
    const termG4 = await worldG4.waitForRunTerminal(resG4.body.run.id);
    expect(termG4.status).toBe('failed');
    expect(worldG4.compute.acquireCalls).toBe(1);
    assertNoDownloadOrTrainingExecuted(worldG4);
    expect(worldG4.compute.releaseCalls).toBe(0);

    // 3. Protected RTX PRO 6000 (even with hardware='L4') -> NEVER released
    const worldRtx = await createTest17World({
      nvidiaSmiStdout: '15360\n',
      sessionGpuName: 'NVIDIA RTX PRO 6000 Blackwell',
      remoteFreeBytes: 100 * GIB,
    });
    const resRtx = await worldRtx.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', { autoStopOnFinish: true }),
    );
    expect(resRtx.status).toBe(200);
    const termRtx = await worldRtx.waitForRunTerminal(resRtx.body.run.id);
    expect(termRtx.status).toBe('failed');
    assertNoDownloadOrTrainingExecuted(worldRtx);
    expect(worldRtx.compute.releaseCalls).toBe(0);

    // 4. Reused session -> NEVER released
    const reusedSess: ComputeSession = {
      id: 'sess-reused-vram',
      name: 'reuse-l4-vram',
      providerId: 'mock.compute.t17',
      hardware: 'L4',
      vramMib: 23040,
      status: 'running',
    };
    const worldReuse = await createTest17World({
      nvidiaSmiStdout: '15360\n',
      remoteFreeBytes: 100 * GIB,
      liveSessions: [reusedSess],
    });
    const resReuse = await worldReuse.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', {
        reuseSession: 'reuse-l4-vram',
        autoStopOnFinish: true,
      }),
    );
    expect(resReuse.status).toBe(200);
    const termReuse = await worldReuse.waitForRunTerminal(resReuse.body.run.id);
    expect(termReuse.status).toBe('failed');
    assertNoDownloadOrTrainingExecuted(worldReuse);
    expect(worldReuse.compute.releaseCalls).toBe(0);
  });
});

describe('P14 Task 17: Cloud /content disk exact boundaries (sum*1.4 + 6 GB vs -1 B, < 20 GB warning) & release policy', () => {
  it('computes Math.ceil(sum * 1.4) + 6 GiB accurately and enforces exact byte boundaries + df -kP fallback', async () => {
    expect(REMOTE_DISK_MULTIPLIER).toBe(1.4);
    expect(REMOTE_DISK_HEADROOM_BYTES).toBe(6 * GIB);
    expect(REMOTE_DISK_WARNING_BYTES).toBe(20 * GIB);
    expect(LOCAL_DISK_MIN_ERROR_BYTES).toBe(512 * MIB);
    expect(LOCAL_DISK_WARNING_BYTES).toBe(2 * GIB);

    // Multi-asset with non-integer * 1.4 product: sum = 12 GiB + 1 B
    const assets = PROFILE_L4_19G_MULTI_ASSET.assets;
    const expectedSum = 12 * GIB + 1;
    const expectedRequired = Math.ceil(expectedSum * 1.4) + 6 * GIB;
    expect(computeRequiredRemoteDiskBytes(assets)).toEqual({
      assetBytesTotal: expectedSum,
      requiredBytes: expectedRequired,
    });
    // Empty assets still require 6 GiB headroom
    expect(computeRequiredRemoteDiskBytes([])).toEqual({
      assetBytesTotal: 0,
      requiredBytes: 6 * GIB,
    });
    // local_path assets are not downloaded to remote /content and must not inflate remote assetBytesTotal
    const localOnlyAsset: ModelAssetSource = {
      role: 'auxiliary',
      sourceType: 'local_path',
      repoOrUrl: '/local/already-there',
      revision: 'main',
      targetSubdir: '',
      requiresAuth: false,
      approxBytes: 50 * GIB,
    };
    const assetsWithLocal: ModelAssetSource[] = [...assets, localOnlyAsset];
    expect(computeRequiredRemoteDiskBytes(assetsWithLocal)).toEqual({
      assetBytesTotal: expectedSum,
      requiredBytes: expectedRequired,
    });

    const session: ComputeSession = {
      id: 's-disk',
      name: 'disk-check-gpu',
      providerId: 'mock.compute.t17',
      hardware: 'L4',
      status: 'running',
    };

    // High-requirement case (required ~22.80 GiB > 20 GiB):
    // free === required -> ok
    const cExact = createMockComputeHarness({ remoteFreeBytes: expectedRequired });
    const exactOk = await checkRemoteDiskPreflight({
      provider: cExact.provider,
      session,
      assets,
      remoteDir: '/content',
    });
    expect(exactOk.id).toBe('disk');
    expect(exactOk.ok).toBe(true);
    expect(exactOk.severity).toBe('ok');

    // free === required - 1 B -> error (blocked!)
    const cShort = createMockComputeHarness({ remoteFreeBytes: expectedRequired - 1 });
    const shortErr = await checkRemoteDiskPreflight({
      provider: cShort.provider,
      session,
      assets,
      remoteDir: '/content',
    });
    expect(shortErr.id).toBe('disk');
    expect(shortErr.ok).toBe(false);
    expect(shortErr.severity).toBe('error');

    // 20 GiB warning boundary with 5 GiB asset (required = 13 GiB < 20 GiB):
    const smallAssets = PROFILE_L4_SMALL_ASSETS_5G.assets;
    const smallReq = Math.ceil(5 * GIB * 1.4) + 6 * GIB;
    expect(smallReq).toBe(13 * GIB);

    // free === 20 GiB exact -> ok
    const c20Ok = createMockComputeHarness({ remoteFreeBytes: 20 * GIB });
    const r20Ok = await checkRemoteDiskPreflight({ provider: c20Ok.provider, session, assets: smallAssets });
    expect(r20Ok.ok).toBe(true);
    expect(r20Ok.severity).toBe('ok');

    // free === 20 GiB - 1 B -> warning (ok: true)
    const c20Warn = createMockComputeHarness({ remoteFreeBytes: 20 * GIB - 1 });
    const r20Warn = await checkRemoteDiskPreflight({ provider: c20Warn.provider, session, assets: smallAssets });
    expect(r20Warn.ok).toBe(true);
    expect(r20Warn.severity).toBe('warning');

    // free === 13 GiB exact (< 20 GiB, >= required) -> warning (ok: true)
    const c13Warn = createMockComputeHarness({ remoteFreeBytes: smallReq });
    const r13Warn = await checkRemoteDiskPreflight({ provider: c13Warn.provider, session, assets: smallAssets });
    expect(r13Warn.ok).toBe(true);
    expect(r13Warn.severity).toBe('warning');

    // free === 13 GiB - 1 B -> error (ok: false)
    const c13Err = createMockComputeHarness({ remoteFreeBytes: smallReq - 1 });
    const r13Err = await checkRemoteDiskPreflight({ provider: c13Err.provider, session, assets: smallAssets });
    expect(r13Err.ok).toBe(false);
    expect(r13Err.severity).toBe('error');

    // df -PB1 unsupported -> falls back cleanly to df -kP
    const cFallback = createMockComputeHarness({
      dfFailBytesMode: true,
      remoteFreeBytes: smallReq - 1024,
    });
    const rFallback = await checkRemoteDiskPreflight({ provider: cFallback.provider, session, assets: smallAssets });
    expect(cFallback.dfCalls).toBeGreaterThanOrEqual(2);
    expect(rFallback.ok).toBe(false);
    expect(rFallback.severity).toBe('error');

    // Total df failure degrades safely to warning without throwing
    const cDfFail = createMockComputeHarness({ dfFailAll: true, dfErrorText: 'command not found' });
    const rDfFail = await checkRemoteDiskPreflight({ provider: cDfFail.provider, session, assets: smallAssets });
    expect(rDfFail.ok).toBe(true);
    expect(rDfFail.severity).toBe('warning');

    // Explicit ENOSPC / disk full error must NOT degrade to warning — must block with error
    const cEnospc = createMockComputeHarness({ dfFailAll: true, dfErrorText: 'df: /content: No space left on device (ENOSPC)' });
    const rEnospc = await checkRemoteDiskPreflight({ provider: cEnospc.provider, session, assets: smallAssets });
    expect(rEnospc.ok).toBe(false);
    expect(rEnospc.severity).toBe('error');

    // Wrapped POSIX df output (long filesystem path on line 1, metrics on line 2) and negative avail blocks
    const wrappedProvider: Pick<ComputeProvider, 'exec'> = {
      exec: async () => ({
        ok: true,
        exitCode: 0,
        stdout: `Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/mapper/very-long-volume-group-root\n  200000000000 180000000000 ${smallReq - 1} 90% /content\n`,
        stderr: '',
      }),
    };
    const rWrapped = await checkRemoteDiskPreflight({ provider: wrappedProvider, session, assets: smallAssets });
    expect(rWrapped.ok).toBe(false);
    expect(rWrapped.severity).toBe('error');

    const negAvailProvider: Pick<ComputeProvider, 'exec'> = {
      exec: async () => ({
        ok: true,
        exitCode: 0,
        stdout: 'Filesystem 1-blocks Used Available Capacity Mounted on\noverlay 200000000000 200000000512 -512 100% /content\n',
        stderr: '',
      }),
    };
    const rNeg = await checkRemoteDiskPreflight({ provider: negAvailProvider, session, assets: smallAssets });
    expect(rNeg.ok).toBe(false);
    expect(rNeg.severity).toBe('error');
  });

  it('allows download & training at exact sum*1.4+6GB and at <20GB warning, but strictly blocks download & training at -1B with proper GPU release protection', async () => {
    vi.spyOn(fs, 'statfsSync').mockReturnValue(makeStatFsResult(50 * GIB));
    const { requiredBytes: required } = computeRequiredRemoteDiskBytes(PROFILE_L4_19G_MULTI_ASSET.assets);

    // 1. Exact free === sum*1.4 + 6 GiB -> proceeds to download AND training launch!
    const worldExact = await createTest17World({
      nvidiaSmiStdout: '23040\n',
      remoteFreeBytes: required,
    });
    const resExact = await worldExact.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4'),
    );
    expect(resExact.status).toBe(200);
    const termExact = await worldExact.waitForRunTerminal(resExact.body.run.id);
    expect(termExact.status).toBe('completed');
    expect(worldExact.storage.ensureAssetsOnSessionCalls).toBe(1);
    expect(worldExact.compute.launchExecCalls).toBeGreaterThan(0);

    // 2. < 20 GiB warning (19 GiB free, required = 13 GiB) -> warning allows download AND training launch!
    const worldWarn = await createTest17World({
      nvidiaSmiStdout: '23040\n',
      remoteFreeBytes: 20 * GIB - 1,
    });
    const resWarn = await worldWarn.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_SMALL_ASSETS_5G.id, 'L4'),
    );
    expect(resWarn.status).toBe(200);
    const termWarn = await worldWarn.waitForRunTerminal(resWarn.body.run.id);
    expect(termWarn.status).toBe('completed');
    expect(worldWarn.storage.ensureAssetsOnSessionCalls).toBe(1);
    expect(worldWarn.compute.launchExecCalls).toBeGreaterThan(0);

    // 3. Short by 1 byte (free === required - 1 B) on non-protected L4:
    //    MUST block download (ensureAssetsOnSessionCalls === 0), MUST NOT launch training, MUST retain L4!
    const worldShortL4 = await createTest17World({
      nvidiaSmiStdout: '23040\n',
      remoteFreeBytes: required - 1,
    });
    const resShortL4 = await worldShortL4.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', { autoStopOnFinish: true }),
    );
    expect(resShortL4.status).toBe(200);
    const termShortL4 = await worldShortL4.waitForRunTerminal(resShortL4.body.run.id);
    expect(termShortL4.status).toBe('failed');
    expect(worldShortL4.compute.acquireCalls).toBe(1);
    assertNoDownloadOrTrainingExecuted(worldShortL4);
    expect(worldShortL4.compute.releaseCalls).toBe(0);
    const shortL4Metrics = termShortL4.metrics as {
      preflightOk?: boolean;
      autoStopped?: boolean;
      preflightReport?: TrainerPreflightReport;
    };
    expect(shortL4Metrics.preflightOk).toBe(false);
    expect(shortL4Metrics.autoStopped).toBe(false);
    expect(shortL4Metrics.preflightReport?.ok).toBe(false);
    expect(shortL4Metrics.preflightReport?.blockingCheck?.id).toBe('disk');
    expect(shortL4Metrics.preflightReport?.diskSummary?.remoteFreeBytes).toBe(required - 1);
    expect(shortL4Metrics.preflightReport?.diskSummary?.requiredRemoteBytes).toBe(required);

    // 3b. Short by 1 byte even WITHOUT storage-cloud registered -> STILL blocks upload/install/train and retains L4!
    const worldNoStorage = await createTest17World({
      enableStorageCloud: false,
      computeBehavior: { nvidiaSmiStdout: '23040\n', remoteFreeBytes: required - 1 },
    });
    const resNoStorage = await worldNoStorage.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', { autoStopOnFinish: true }),
    );
    expect(resNoStorage.status).toBe(200);
    const termNoStorage = await worldNoStorage.waitForRunTerminal(resNoStorage.body.run.id);
    expect(termNoStorage.status).toBe('failed');
    assertNoDownloadOrTrainingExecuted(worldNoStorage);
    expect(worldNoStorage.compute.releaseCalls).toBe(0);

    // 4. Short by 1 byte on protected G4 -> MUST block download/train, MUST NOT release G4!
    const worldShortG4 = await createTest17World({
      nvidiaSmiStdout: '98304\n',
      remoteFreeBytes: required - 1,
    });
    const resShortG4 = await worldShortG4.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_G4_50G.id, 'G4', { autoStopOnFinish: true }),
    );
    expect(resShortG4.status).toBe(200);
    const termShortG4 = await worldShortG4.waitForRunTerminal(resShortG4.body.run.id);
    expect(termShortG4.status).toBe('failed');
    assertNoDownloadOrTrainingExecuted(worldShortG4);
    expect(worldShortG4.compute.releaseCalls).toBe(0);

    // 5. Short by 1 byte on protected RTX PRO 6000 -> MUST block download/train, MUST NOT release!
    const worldShortRtx = await createTest17World({
      nvidiaSmiStdout: '23040\n',
      sessionGpuName: 'NVIDIA RTX PRO 6000',
      remoteFreeBytes: required - 1,
    });
    const resShortRtx = await worldShortRtx.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', { autoStopOnFinish: true }),
    );
    expect(resShortRtx.status).toBe(200);
    const termShortRtx = await worldShortRtx.waitForRunTerminal(resShortRtx.body.run.id);
    expect(termShortRtx.status).toBe('failed');
    assertNoDownloadOrTrainingExecuted(worldShortRtx);
    expect(worldShortRtx.compute.releaseCalls).toBe(0);

    // 6. Short by 1 byte on reused session -> MUST block download/train, MUST NOT release!
    const reusedSess: ComputeSession = {
      id: 'sess-reused-disk',
      name: 'reuse-l4-disk',
      providerId: 'mock.compute.t17',
      hardware: 'L4',
      vramMib: 23040,
      status: 'running',
    };
    const worldShortReuse = await createTest17World({
      nvidiaSmiStdout: '23040\n',
      remoteFreeBytes: required - 1,
      liveSessions: [reusedSess],
    });
    const resShortReuse = await worldShortReuse.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', {
        reuseSession: 'reuse-l4-disk',
        autoStopOnFinish: true,
      }),
    );
    expect(resShortReuse.status).toBe(200);
    const termShortReuse = await worldShortReuse.waitForRunTerminal(resShortReuse.body.run.id);
    expect(termShortReuse.status).toBe('failed');
    assertNoDownloadOrTrainingExecuted(worldShortReuse);
    expect(worldShortReuse.compute.releaseCalls).toBe(0);

    // 7. Non-protected L4 with autoStopOnFinish: false -> MUST block download/train, MUST preserve card
    const worldNoAutoStop = await createTest17World({
      nvidiaSmiStdout: '23040\n',
      remoteFreeBytes: required - 1,
    });
    const resNoAutoStop = await worldNoAutoStop.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_19G_MULTI_ASSET.id, 'L4', { autoStopOnFinish: false }),
    );
    expect(resNoAutoStop.status).toBe(200);
    const termNoAutoStop = await worldNoAutoStop.waitForRunTerminal(resNoAutoStop.body.run.id);
    expect(termNoAutoStop.status).toBe('failed');
    assertNoDownloadOrTrainingExecuted(worldNoAutoStop);
    expect(worldNoAutoStop.compute.releaseCalls).toBe(0);
  });
});

describe('P14 Task 17: Local output disk preflight (< 512 MiB block, < 2 GiB warning, 0 acquireCalls)', () => {
  it('enforces local disk boundaries (512 MiB - 1 B error, 512 MiB warning, 2 GiB - 1 B warning, 2 GiB ok, statfsSync failure fallback)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    activeCleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const spy = vi.spyOn(fs, 'statfsSync');

    spy.mockReturnValue(makeStatFsResult(512 * MIB - 1));
    const rErr = checkLocalDiskPreflight(tmpDir);
    expect(rErr.id).toBe('disk');
    expect(rErr.ok).toBe(false);
    expect(rErr.severity).toBe('error');

    spy.mockReturnValue(makeStatFsResult(512 * MIB));
    const rWarnLow = checkLocalDiskPreflight(tmpDir);
    expect(rWarnLow.ok).toBe(true);
    expect(rWarnLow.severity).toBe('warning');

    spy.mockReturnValue(makeStatFsResult(2 * GIB - 1));
    const rWarnHigh = checkLocalDiskPreflight(tmpDir);
    expect(rWarnHigh.ok).toBe(true);
    expect(rWarnHigh.severity).toBe('warning');

    spy.mockReturnValue(makeStatFsResult(2 * GIB));
    const rOk = checkLocalDiskPreflight(tmpDir);
    expect(rOk.ok).toBe(true);
    expect(rOk.severity).toBe('ok');

    spy.mockImplementation(() => {
      throw new Error('ENOSYS: statfs not supported');
    });
    const rFallback = checkLocalDiskPreflight(tmpDir);
    expect(rFallback.ok).toBe(true);
    expect(rFallback.severity).toBe('warning');
  });

  it('blocks POST /preflight and direct POST /start when local disk < 512 MiB with acquireCalls === 0 and zero download/train', async () => {
    const spy = vi.spyOn(fs, 'statfsSync');
    spy.mockReturnValue(makeStatFsResult(256 * MIB));
    const world = await createTest17World({ nvidiaSmiStdout: '23040\n', remoteFreeBytes: 100 * GIB });

    const preLow = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>(
      'POST',
      '/preflight',
      buildStartBody(PROFILE_L4_SMALL_ASSETS_5G.id, 'L4'),
    );
    expect(preLow.status).toBe(200);
    expect(preLow.body.report.ok).toBe(false);
    const localDiskCheck = preLow.body.report.checks.find((c) => c.id === 'disk');
    expect(localDiskCheck?.ok).toBe(false);
    expect(localDiskCheck?.severity).toBe('error');
    expect(world.compute.acquireCalls).toBe(0);

    const startLow = await world.invokeTrainer<{ ok: boolean; error?: string }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_SMALL_ASSETS_5G.id, 'L4'),
    );
    expect(startLow.status).toBe(400);
    expect(startLow.body.ok).toBe(false);
    expect(world.compute.acquireCalls).toBe(0);
    assertNoDownloadOrTrainingExecuted(world);

    // Warning tier (1 GiB free: >= 512 MiB, < 2 GiB) -> preflight warns but POST /start is allowed
    spy.mockReturnValue(makeStatFsResult(1 * GIB));
    const preWarn = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>(
      'POST',
      '/preflight',
      buildStartBody(PROFILE_L4_SMALL_ASSETS_5G.id, 'L4'),
    );
    expect(preWarn.status).toBe(200);
    expect(preWarn.body.report.ok).toBe(true);
    const localDiskWarn = preWarn.body.report.checks.find((c) => c.id === 'disk');
    expect(localDiskWarn?.ok).toBe(true);
    expect(localDiskWarn?.severity).toBe('warning');

    const startWarn = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>(
      'POST',
      '/start',
      buildStartBody(PROFILE_L4_SMALL_ASSETS_5G.id, 'L4'),
    );
    expect(startWarn.status).toBe(200);
    const termWarn = await world.waitForRunTerminal(startWarn.body.run.id);
    expect(termWarn.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);
  });
});
