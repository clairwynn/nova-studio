import { compatibilityPath, manifestName } from './compatibilityPaths.js';
import { provideMockDeliveryInventory } from './deliveryFixture.js';
import { spawn, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  AcquireGpuRequest,
  CapabilityRegistry,
  ComputeProvider,
  ComputeSession,
  DatasetProvider,
  Disposable,
  ExecOptions,
  ExecResult,
  ModelProfile,
  StelaxisEvent,
  PluginContext,
  PluginClientHost,
  PluginManifest,
  PluginRouteDefinition,
  PluginServerModule,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  ScopedEventBus,
  StorageCloudProvider,
  TrainingEngine,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import {
  estimateTrainingCost,
  isDownloadNonEmpty,
  isProtectedGpu,
  resolveSafeLocalOutputDir,
  sanitizeJobName,
  shouldAutoStopAfterFinish,
  shouldReleaseOnPrelaunchFailure,
} from '../src/policy.js';
import { compatHarness } from './compatHarness.js';
import trainerPlugin, {
  parseModelProfileInput,
  type RunHistoryItem,
  type RunWizardPatch,
} from '../src/server.js';
import type { ActiveRunControl, TrainerRunMetrics } from '../src/monitor.js';
import { monitorRemoteAndFinish } from '../src/monitor.js';
import { redactManifestText } from '../src/manifestRedaction.js';
import { finishCompletedOrGracefulRun } from '../src/monitorFinish.js';
import {
  applyAutoFixPatch,
  applyPresetToState,
  applyProfileDefaultsRespectingDirty,
  applyRecipeDefaultsRespectingDirty,
  buildEstimateRequest,
  buildStartTrainRequest,
  createDefaultWizardState,
  extractDatasetIdFromUrl,
  extractPresetConfig,
  pruneUnsupportedDirtyFields,
  serializeTrainJson,
  type CatalogResponse,
  type EstimateResponse,
  type UserTrainingPreset,
} from './compatibility-ui/wizardTypes.js';
import { FocusMonitor } from './compatibility-ui/FocusMonitor.js';
import { RunHistoryDrawer } from './compatibility-ui/RunHistoryDrawer.js';
import { SampleGallery } from './compatibility-ui/SampleGallery.js';
import {
  appendSampleFromEvent,
  applyRunConfigToWizardState,
  extractRunSamples,
  formatLossMetric,
  formatSpeedMetric,
  formatStepMetric,
  formatVramMetric,
  groupSamplesByStep,
  isProtectedRunSession,
  resolvePipelineStages,
  toSparklinePoints,
  TRAIN_PIPELINE_STAGES,
  type RunHistoryItem as UiRunHistoryItem,
} from './compatibility-ui/monitorTypes.js';
import { parseYamlOrJson } from '../src/yamlParser.js';

const TMP_PREFIX = 'stelaxis-p08-test-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..');

async function runGitBashFixture(
  label: string,
  executable: string,
  args: string[],
  options: Pick<SpawnSyncOptionsWithStringEncoding, 'input' | 'env'> & { cwd: string },
) {
  const started = performance.now();
  const result = await new Promise<{
    stdout: string;
    stderr: string;
    status: number | null;
    signal: NodeJS.Signals | null;
    error?: NodeJS.ErrnoException;
  }>((resolve) => {
    const child = spawn(executable, ['--noprofile', '--norc', ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: 'pipe',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const finish = (payload: {
      stdout: string;
      stderr: string;
      status: number | null;
      signal: NodeJS.Signals | null;
      error?: NodeJS.ErrnoException;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const err = Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) as NodeJS.ErrnoException;
      finish({ stdout, stderr, status: null, signal: 'SIGTERM', error: err });
    }, 20_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      finish({ stdout, stderr, status: null, signal: null, error: err as NodeJS.ErrnoException });
    });
    child.on('close', (status, signal) => {
      if (timedOut) return;
      finish({ stdout, stderr, status, signal });
    });
    if (options.input !== undefined) {
      child.stdin.on('error', () => {
        // ignore EPIPE if shell exits early
      });
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
  const elapsedMs = Math.round(performance.now() - started);
  const paths = [options.cwd, os.tmpdir(), os.homedir(), process.cwd()].flatMap((p) => {
    const slash = p.replace(/\\/g, '/');
    return [p, slash, slash.replace(/^([a-z]):/i, (_, drive: string) => '/' + drive.toLowerCase())];
  });
  const error = result.error;
  const diagnostics = {
    case: label,
    errorCode: error ? (error.code ?? error.name) : null,
    signal: result.signal,
    status: result.status,
    elapsedMs,
    stderr: redactManifestText(result.stderr ?? '', paths).slice(0, 1200),
  };
  console.info('[P09 Git Bash fixture]', JSON.stringify(diagnostics));
  return { result, diagnostics };
}

type BashFixtureDiagnostics = Awaited<ReturnType<typeof runGitBashFixture>>['diagnostics'];

function expectBashFixtureExited(diagnostics: BashFixtureDiagnostics): void {
  const reason = JSON.stringify(diagnostics);
  expect(diagnostics.errorCode, reason).toBeNull();
  expect(diagnostics.signal, reason).toBeNull();
  expect(diagnostics.status, reason).not.toBeNull();
}

interface MiniSafetensorsOptions {
  fillByte?: number;
  tensorName?: string;
  dataBytes?: number;
  tag?: string;
  metadata?: Record<string, string>;
}

function makeMiniSafetensors(opts: MiniSafetensorsOptions = {}): Buffer {
  const fillByte = opts.fillByte ?? 1;
  const tensorName = opts.tensorName ?? 'lora_down.weight';
  const dataBytes = opts.dataBytes ?? 16;
  const headerObj: Record<string, unknown> = {
    [tensorName]:
      dataBytes % 4 === 0
        ? { dtype: 'F32', shape: [dataBytes / 4], data_offsets: [0, dataBytes] }
        : { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] },
  };
  const meta: Record<string, string> = { ...(opts.metadata ?? {}) };
  if (opts.tag !== undefined) meta.tag = opts.tag;
  if (Object.keys(meta).length > 0) headerObj.__metadata__ = meta;
  let headerStr = JSON.stringify(headerObj);
  headerStr = headerStr.padEnd(Math.ceil(headerStr.length / 8) * 8, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length));
  return Buffer.concat([lenBuf, headerBuf, Buffer.alloc(dataBytes, fillByte)]);
}

function makeExactSizeMiniSafetensors(totalBytes: number, fillByte = 1): Buffer {
  const dataBytes = totalBytes - 80;
  if (dataBytes <= 0) throw new Error(`totalBytes must be > 80, got ${totalBytes}`);
  const headerObj = { w: { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] } };
  let headerStr = JSON.stringify(headerObj);
  if (headerStr.length > 72) throw new Error(`Header too long (${headerStr.length}) for exact size ${totalBytes}`);
  headerStr = headerStr.padEnd(72, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length));
  return Buffer.concat([lenBuf, headerBuf, Buffer.alloc(dataBytes, fillByte)]);
}

function readMiniSafetensorsTag(filePath: string): string | null {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 10) return null;
  const headerLen = Number(buf.readBigUInt64LE(0));
  if (8 + headerLen > buf.length) return null;
  const parsed = JSON.parse(buf.subarray(8, 8 + headerLen).toString('utf8')) as {
    __metadata__?: Record<string, string>;
  };
  return parsed.__metadata__?.tag ?? null;
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createValidPngBuffer(width = 1024, height = 1024): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // Minimal zlib-framed payload satisfies dataset-studio header + IDAT + IEND integrity check
  const idat = Buffer.from([0x78, 0x01, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  return Buffer.concat([sig, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', Buffer.alloc(0))]);
}

async function loadRealSiblingPlugin(dirName: string): Promise<{
  rootDir: string;
  manifest: PluginManifest;
  plugin: PluginServerModule;
}> {
  const rootDir = compatibilityPath(WORKSPACE_PLUGINS_ROOT, dirName);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, manifestName(dirName)), 'utf8'),
  ) as PluginManifest;
  const entryPath = path.join(rootDir, 'src', 'server.ts');
  const loaded = (await import(pathToFileURL(entryPath).href)) as { default: PluginServerModule };
  return { rootDir, manifest, plugin: loaded.default };
}

interface MockComputeBehavior {
  supportsDirTransfer?: boolean;
  supportsStorageMount?: boolean;
  failInstall?: boolean;
  holdPollUntilAbort?: boolean;
  downloadResult?: { downloadedBytes: number; fileCount: number };
  downloadError?: string;
  liveSessions?: ComputeSession[];
  writeDownloadedFiles?: boolean;
  onExec?: (session: ComputeSession, script: string, opts?: ExecOptions) => Promise<ExecResult | null | undefined> | ExecResult | null | undefined;
  onDownloadFile?: (session: ComputeSession, remotePath: string, localPath: string, opts?: { signal?: AbortSignal }) => Promise<void>;
  onDownloadDir?: (session: ComputeSession, remoteDir: string, localDir: string) => Promise<{ downloadedBytes: number; fileCount: number }>;
  onRelease?: (session: ComputeSession) => Promise<void>;
}

interface MockComputeHarness {
  provider: ComputeProvider;
  acquireCalls: number;
  acquireRequests: AcquireGpuRequest[];
  releaseCalls: number;
  releasedSessions: ComputeSession[];
  uploadedFiles: Map<string, string>;
  execCalls: Array<{ script: string; opts?: ExecOptions }>;
  waitUntilPollStarted: () => Promise<void>;
  resetCounters: () => void;
  setBehavior: (patch: Partial<MockComputeBehavior>) => void;
}

function extractShellAssignment(script: string, varName: string): string {
  const re = new RegExp(`(?:^|[\\s;])(?:export\\s+)?${varName}=(?:'([^']*)'|"([^"]*)"|([^\\s'";]+))`);
  const match = script.match(re);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

function isMockControlledSmokeScript(script: string): boolean {
  if (
    script.includes("STELAXIS_SMOKE_CAPABILITY='unsupported'") ||
    (script.includes('"status": "unsupported"') && !script.includes('STELAXIS_SMOKE_TEST_OK'))
  ) {
    return false;
  }
  return (
    script.includes('__STELAXIS_SMOKE_RESULT__') &&
    script.includes('STELAXIS_SMOKE_ID=') &&
    (script.includes('STELAXIS_SMOKE_MODE=1') || script.includes("STELAXIS_SMOKE_MODE='1'"))
  );
}

function buildMockSmokeOkStdout(script: string): string {
  const probeId =
    extractShellAssignment(script, 'STELAXIS_SMOKE_ID') ||
    script.match(/\.stelaxis_smoke_([A-Za-z0-9._-]+)/)?.[1] ||
    'smoke-mock-probe';
  const runId =
    extractShellAssignment(script, 'STELAXIS_RUN_ID') ||
    script.match(/\/content\/runs\/([A-Za-z0-9._-]+)\//)?.[1] ||
    'mock-run';
  const engine =
    extractShellAssignment(script, 'STELAXIS_ENGINE_ID') ||
    (script.includes('stelaxis.engine-custom-script') ? 'stelaxis.engine-custom-script' : 'stelaxis.engine-headless-lora');
  const rawStep = extractShellAssignment(script, 'STELAXIS_SMOKE_RESUME_STEP');
  const startStep = rawStep && /^\d+$/.test(rawStep) ? Number.parseInt(rawStep, 10) : 0;
  const smokeDir = extractShellAssignment(script, 'SMOKE_DIR') || extractShellAssignment(script, 'STELAXIS_SMOKE_DIR');
  const isolatedOutputDir = smokeDir
    ? `${smokeDir.replace(/\/+$/, '')}/output`
    : `/content/runs/${runId}/.stelaxis_smoke_${probeId}/output`;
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
    ...(engine === 'stelaxis.engine-headless-lora'
      ? {
          totalSteps: startStep + 1,
          forwardSteps: 1,
          backwardSteps: 1,
          optimizerSteps: 1,
          stepEvidenceSource: 'pytorch_hooks' as const,
        }
      : {}),
    peakVramGb: 12.4,
    peakVramSource: 'cuda_max_memory',
    stepDurationSec: 0.5,
    isolatedOutputDir,
    savedCheckpoints: 0,
  };
  return `[smoke] mock 1-step ok\n__STELAXIS_SMOKE_RESULT__ ${JSON.stringify(record)}\n[+] STELAXIS_SMOKE_TEST_OK\n`;
}

function createMockComputeProvider(initial: MockComputeBehavior = {}): MockComputeHarness {
  let behavior: MockComputeBehavior = {
    supportsDirTransfer: true,
    supportsStorageMount: true,
    failInstall: false,
    holdPollUntilAbort: false,
    downloadResult: { downloadedBytes: 8192, fileCount: 2 },
    ...initial,
  };
  let acquireCalls = 0;
  const acquireRequests: AcquireGpuRequest[] = [];
  let releaseCalls = 0;
  const releasedSessions: ComputeSession[] = [];
  const uploadedFiles = new Map<string, string>();
  const execCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  let pollStartedResolve: (() => void) | null = null;
  let pollStartedPromise = new Promise<void>((resolve) => {
    pollStartedResolve = resolve;
  });

  const baseProvider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Offline Mock GPU Pool',
    getOverview: async () => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      accounts: [{ id: 'acc-1', label: 'Offline Acc', active: true, balanceCu: 100 }],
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
        id: matched?.id ?? `sess-${acquireCalls}`,
        name: req.reuseSession || `mock-gpu-${acquireCalls}`,
        providerId: 'mock.compute',
        hardware: matched?.hardware ?? req.hardware,
        gpuName: matched?.gpuName,
        status: 'running',
        reused: Boolean(req.reuseSession),
      };
    },
    release: async (session) => {
      releaseCalls += 1;
      releasedSessions.push(session);
      if (behavior.onRelease) await behavior.onRelease(session);
    },
    extend: async () => ({ ok: true }),
    exec: async (session, script, opts): Promise<ExecResult> => {
      execCalls.push({ script, opts });
      if (script.includes('STELAXIS_POLL:')) {
        pollStartedResolve?.();
        pollStartedResolve = null;
      }
      if (behavior.onExec) {
        const custom = await behavior.onExec(session, script, opts);
        if (custom) return custom;
      }
      if (isMockControlledSmokeScript(script)) {
        return { ok: true, exitCode: 0, stdout: buildMockSmokeOkStdout(script), stderr: '' };
      }
      if (script.includes('kill -TERM')) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (script.includes('STELAXIS_POLL:')) {
        if (behavior.holdPollUntilAbort) {
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) {
              resolve();
              return;
            }
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { ok: false, exitCode: null, stdout: '', stderr: '', error: 'aborted' };
        }
        const chunk = '100/100 [00:10<00:00, 0.10s/it, loss: 0.042]\n';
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
      if (
        behavior.failInstall &&
        !script.startsWith('mkdir -p') &&
        !script.startsWith('chmod ') &&
        !script.includes('setsid bash') &&
        !script.startsWith('rm -f ')
      ) {
        return { ok: false, exitCode: 1, stdout: '', stderr: 'simulated install failure', error: 'simulated install failure' };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    uploadFile: async (_session, localPath, remotePath) => {
      const content = fs.readFileSync(localPath, 'utf8');
      uploadedFiles.set(remotePath, content);
    },
    downloadFile: async (session, remotePath, localPath, opts) => {
      if (behavior.onDownloadFile) {
        await behavior.onDownloadFile(session, remotePath, localPath, opts);
      }
    },
    openPortForward: async () => {
      throw new Error('not used in trainer tests');
    },
    closePortForward: async () => undefined,
  };

  const applyOptionalCapabilities = () => {
    if (behavior.supportsDirTransfer) {
      baseProvider.packAndUploadDir = async () => ({ fileCount: 2, archiveBytes: 4096 });
      baseProvider.downloadAndExtractDir = async (session, remoteDir, localDir) => {
        if (behavior.downloadError) throw new Error(behavior.downloadError);
        if (behavior.onDownloadDir) return behavior.onDownloadDir(session, remoteDir, localDir);
        const res = behavior.downloadResult ?? { downloadedBytes: 8192, fileCount: 2 };
        if (behavior.writeDownloadedFiles !== false && res.fileCount > 0 && res.downloadedBytes > 0) {
          fs.mkdirSync(localDir, { recursive: true });
          fs.writeFileSync(path.join(localDir, 'lora_final.safetensors'), makeExactSizeMiniSafetensors(128, 0x5a));
        }
        return res;
      };
    } else {
      delete baseProvider.packAndUploadDir;
      delete baseProvider.downloadAndExtractDir;
    }
    if (behavior.supportsStorageMount) {
      baseProvider.mountStorage = async () => ({ ok: true, mountPath: '/content/drive' });
    } else {
      delete baseProvider.mountStorage;
    }
  };
  applyOptionalCapabilities();
  provideMockDeliveryInventory(baseProvider, 'mock training execution completed\n');

  return {
    provider: baseProvider,
    get acquireCalls() { return acquireCalls; },
    acquireRequests,
    get releaseCalls() { return releaseCalls; },
    releasedSessions,
    uploadedFiles,
    execCalls,
    waitUntilPollStarted: () => pollStartedPromise,
    resetCounters: () => {
      acquireCalls = 0;
      acquireRequests.length = 0;
      releaseCalls = 0;
      releasedSessions.length = 0;
      uploadedFiles.clear();
      execCalls.length = 0;
      pollStartedPromise = new Promise<void>((resolve) => {
        pollStartedResolve = resolve;
      });
    },
    setBehavior: (patch) => {
      behavior = { ...behavior, ...patch };
      applyOptionalCapabilities();
    },
  };
}

interface RealPluginWorldOptions {
  enableDatasetStudio?: boolean;
  enableHeadlessEngine?: boolean;
  enableCustomEngine?: boolean;
  enableComputeProvider?: boolean;
  enableStorageCloud?: boolean;
  enableWorkflowAutomation?: boolean;
  computeBehavior?: MockComputeBehavior;
}

interface RouteResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

interface RealPluginWorld {
  rootDir: string;
  appDataRoot: string;
  datasetsRoot: string;
  trainerDataDir: string;
  headlessDataDir: string;
  registry: CapabilityRegistry;
  runs: RunOrchestratorPort;
  events: ScopedEventBus;
  emittedEvents: StelaxisEvent[];
  clearEmittedEvents: () => void;
  triggerReattach: (run: RunRecord) => Promise<void>;
  compute: MockComputeHarness;
  invokeTrainer: <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ) => Promise<RouteResponse<T>>;
  createDatasetOnDisk: (
    name: string,
    files: Array<{ name: string; content: Buffer | string }>,
  ) => string;
  waitForRunTerminal: (runId: string, timeoutMs?: number) => Promise<RunRecord>;
  registerStorageMock: () => Disposable;
  registerWorkflowMock: () => Disposable;
  cleanup: () => void;
}

const activeCleanups: Array<() => void> = [];
let preExistingTmpDirs = new Set<string>();

beforeAll(() => {
  preExistingTmpDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)));
});

afterEach(() => {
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

async function createRealPluginWorld(opts: RealPluginWorldOptions = {}): Promise<RealPluginWorld> {
  const {
    enableDatasetStudio = true,
    enableHeadlessEngine = true,
    enableCustomEngine = true,
    enableComputeProvider = true,
    enableStorageCloud = false,
    enableWorkflowAutomation = false,
    computeBehavior,
  } = opts;

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const appDataRoot = path.join(rootDir, 'app-data');
  const datasetsRoot = path.join(appDataRoot, 'datasets');
  const trainerDataDir = path.join(appDataRoot, 'plugins', 'stelaxis.trainer-studio');
  const headlessDataDir = path.join(appDataRoot, 'plugins', 'stelaxis.engine-headless-lora');
  fs.mkdirSync(datasetsRoot, { recursive: true });
  fs.mkdirSync(trainerDataDir, { recursive: true });
  fs.mkdirSync(headlessDataDir, { recursive: true });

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
  const emittedEvents: StelaxisEvent[] = [];
  const events: ScopedEventBus = {
    emit(ev) {
      emittedEvents.push(structuredClone(ev));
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
  let reattachHandler: ((run: RunRecord) => Promise<void>) | null = null;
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
    registerReattachHandler: (_pluginId, handler) => {
      reattachHandler = handler;
      return { dispose: () => { if (reattachHandler === handler) reattachHandler = null; } };
    },
  };

  const allDisposables: Disposable[] = [];
  const trainerRoutes = new Map<string, PluginRouteDefinition>();
  const coreSettings: Record<string, unknown> = { outputDir: path.join(appDataRoot, 'output') };

  const makePluginCtx = (
    manifest: PluginManifest,
    pluginRootDir: string,
    pluginDataDir: string,
    captureRoutes: boolean,
  ): PluginContext => {
    fs.mkdirSync(pluginDataDir, { recursive: true });
    const pluginSettings: Record<string, unknown> = {};
    const subscriptions: Disposable[] = [];
    const ctx: PluginContext = {
      pluginId: manifest.id,
      manifest,
      rootDir: pluginRootDir,
      dataDir: pluginDataDir,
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
        if (captureRoutes) {
          trainerRoutes.set(`${route.method} ${route.path}`, route);
        }
        return {
          dispose: () => {
            if (captureRoutes) trainerRoutes.delete(`${route.method} ${route.path}`);
          },
        };
      },
      registerInterval: () => ({ dispose: () => undefined }),
      registerDiagnostic: () => ({ dispose: () => undefined }),
    };
    allDisposables.push({
      dispose: () => {
        while (subscriptions.length > 0) subscriptions.pop()?.dispose();
      },
    });
    return ctx;
  };

  const compute = createMockComputeProvider(computeBehavior);
  if (enableComputeProvider) {
    allDisposables.push(registry.registerComputeProvider(compute.provider));
  }

  const registerStorageMock = (): Disposable =>
    registry.registerStorageProvider({
      id: 'stelaxis.storage-cloud',
      displayName: 'Mock Storage Cloud',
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
    });

  const registerWorkflowMock = (): Disposable =>
    registry.registerWorkflowPort({
      id: 'stelaxis.workflow-automation',
      enqueue: async () => ({ queueId: 'q-mock-1' }),
      listQueue: async () => [],
    });

  if (enableStorageCloud) allDisposables.push(registerStorageMock());
  if (enableWorkflowAutomation) allDisposables.push(registerWorkflowMock());

  if (enableDatasetStudio) {
    const ds = await loadRealSiblingPlugin('dataset-studio');
    await ds.plugin.activate(
      makePluginCtx(ds.manifest, ds.rootDir, path.join(appDataRoot, 'plugins', ds.manifest.id), false),
    );
  }
  if (enableHeadlessEngine) {
    const headless = await loadRealSiblingPlugin('engine-headless-lora');
    await headless.plugin.activate(
      makePluginCtx(headless.manifest, headless.rootDir, headlessDataDir, false),
    );
  }
  if (enableCustomEngine) {
    const custom = await loadRealSiblingPlugin('engine-custom-script');
    await custom.plugin.activate(
      makePluginCtx(custom.manifest, custom.rootDir, path.join(appDataRoot, 'plugins', custom.manifest.id), false),
    );
  }

  const trainerManifest = JSON.parse(
    fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8'),
  ) as PluginManifest;
  await trainerPlugin.activate(compatHarness(makePluginCtx(trainerManifest, TRAINER_PLUGIN_ROOT, trainerDataDir, true)));

  const invokeTrainer = async <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    callOpts: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> } = {},
  ): Promise<RouteResponse<T>> => {
    const route = trainerRoutes.get(`${method} ${routePath}`);
    if (!route) throw new Error(`Route not registered: ${method} ${routePath}`);
    const res = await route.handler({
      method,
      path: routePath,
      query: callOpts.query ?? {},
      params: callOpts.params ?? {},
      body: callOpts.body,
      headers: {},
      signal: new AbortController().signal,
    });
    return { status: res.status ?? 200, headers: res.headers ?? {}, body: res.body as T };
  };

  const createDatasetOnDisk = (name: string, files: Array<{ name: string; content: Buffer | string }>): string => {
    const dir = path.join(datasetsRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const file of files) {
      const target = path.join(dir, file.name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (typeof file.content === 'string') fs.writeFileSync(target, file.content, 'utf8');
      else fs.writeFileSync(target, file.content);
    }
    return dir;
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
    while (allDisposables.length > 0) allDisposables.pop()?.dispose();
    fs.rmSync(rootDir, { recursive: true, force: true });
  };
  activeCleanups.push(cleanup);

  return {
    rootDir,
    appDataRoot,
    datasetsRoot,
    trainerDataDir,
    headlessDataDir,
    registry,
    runs,
    events,
    emittedEvents,
    clearEmittedEvents: () => { emittedEvents.length = 0; },
    triggerReattach: async (run) => {
      if (!reattachHandler) throw new Error('Reattach handler not registered');
      await reattachHandler(run);
    },
    compute,
    invokeTrainer,
    createDatasetOnDisk,
    waitForRunTerminal,
    registerStorageMock,
    registerWorkflowMock,
    cleanup,
  };
}

interface ParsedHeadlessYaml {
  job: string;
  config: {
    name: string;
    process: Array<{
      trigger_word?: string;
      network: { type: string; linear: number; linear_alpha: number };
      save: { dtype: string; save_every: number };
      datasets: Array<{ resolution: number[] }>;
      train: {
        batch_size: number;
        steps: number;
        gradient_accumulation_steps: number;
        gradient_checkpointing: boolean;
        noise_scheduler: string;
        optimizer: string;
        lr_scheduler?: string;
        lr: number;
        dtype: string;
        seed?: number;
        disable_sampling: boolean;
        cache_text_embeddings: boolean;
      };
      model: {
        name_or_path: string;
        quantize: boolean;
        qtype: string;
        quantize_te: boolean;
      };
      sample: {
        sample_every: number;
        seed?: number;
        prompts: string[];
      };
    }>;
  };
}

function parseCompiledHeadlessYaml(rawYaml: string): ParsedHeadlessYaml {
  return parseYamlOrJson(rawYaml) as ParsedHeadlessYaml;
}

describe('trainer-studio policy, G4 & zero-data-loss invariants', () => {
  it('enforces zero-data-loss, G4 protection, and user-cancel auto-stop guards', () => {
    expect(isDownloadNonEmpty({ downloadedBytes: 10240, fileCount: 0 })).toBe(false);
    expect(isDownloadNonEmpty({ downloadedBytes: 0, fileCount: 2 })).toBe(false);
    expect(isDownloadNonEmpty({ downloadedBytes: 10240, fileCount: 2 })).toBe(true);

    expect(isProtectedGpu('G4')).toBe(true);
    expect(isProtectedGpu('g4')).toBe(true);
    expect(isProtectedGpu('L4', 'NVIDIA RTX PRO 6000')).toBe(true);
    expect(isProtectedGpu('L4')).toBe(false);

    // Normal finish: must NOT stop if both local download & Drive sync failed
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        hardware: 'L4',
      }),
    ).toBe(false);

    // Normal finish on L4: only after both delivery checks
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        deliveryVerified: true,
        archivedAllRequiredTargets: true,
        downloadedLocal: true,
        syncedDrive: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        hardware: 'L4',
      }),
    ).toBe(true);

    // G4 protected GPU: NEVER auto-stop on normal finish even if local + Drive both succeeded
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: true,
        syncedDrive: true,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        hardware: 'G4',
      }),
    ).toBe(false);

    // G4 pre-launch failure: NEVER auto-release on failure
    expect(
      shouldReleaseOnPrelaunchFailure({
        autoStop: true,
        reused: false,
        trainingLaunched: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        hardware: 'G4',
      }),
    ).toBe(false);
    expect(
      shouldReleaseOnPrelaunchFailure({
        autoStop: true,
        reused: false,
        trainingLaunched: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        hardware: 'L4',
      }),
    ).toBe(false);

    // Reused session: never auto-stop on normal finish
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: true,
        downloadedLocal: true,
        syncedDrive: true,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        hardware: 'L4',
      }),
    ).toBe(false);

    // User cancel with stopSession=false: NEVER destroy kept GPU
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: true,
        stopSessionOnCancel: false,
        hardware: 'L4',
      }),
    ).toBe(false);

    // Even explicit cancellation must retain a reused session
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: true,
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: true,
        stopSessionOnCancel: true,
        hardware: 'L4',
      }),
    ).toBe(false);
  });

  it('sanitizes jobName against traversal/shell injection and estimates CU accurately', () => {
    const safe = sanitizeJobName("../../evil'; rm -rf /", 'fallback_job');
    expect(safe).not.toContain('..');
    expect(safe).not.toContain('/');
    expect(safe).not.toContain("'");
    expect(safe).not.toContain(';');

    const root = path.resolve('data/output');
    const out = resolveSafeLocalOutputDir(root, safe);
    expect(out.startsWith(root + path.sep)).toBe(true);

    const est = estimateTrainingCost({ steps: 1000, secPerStepL4: 7.5, hardware: 'L4' });
    expect(est.estimatedHours).toBeCloseTo(2.1, 1);
    expect(est.rateCuPerHour).toBeCloseTo(1.54, 2);
    expect(est.estimatedCu).toBeCloseTo(3.2, 1);
  });
});

describe('P08 real multi-plugin integration: catalog, degradation & pre-flight blocks', () => {
  it('degrades /catalog cleanly without dataset-studio, storage-cloud, or workflow-automation, and toggles true when registered', async () => {
    const world = await createRealPluginWorld({
      enableDatasetStudio: false,
      enableStorageCloud: false,
      enableWorkflowAutomation: false,
    });

    const catOff = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    expect(catOff.status).toBe(200);
    expect(catOff.body.hasDatasetProvider).toBe(false);
    expect(catOff.body.datasets).toEqual([]);
    expect(catOff.body.datasetManagePath).toBeNull();
    expect(catOff.body.hasStorageCloud).toBe(false);
    expect(catOff.body.hasWorkflowAutomation).toBe(false);
    expect(catOff.body.engines.map((e) => e.id).sort()).toEqual([
      'stelaxis.engine-custom-script',
      'stelaxis.engine-headless-lora',
    ]);
    expect(catOff.body.profiles.filter((p) => p.engineId === 'stelaxis.engine-headless-lora').length).toBe(5);

    // Without dataset-studio, POST /start must 400 before grabbing GPU
    const anima = catOff.body.profiles.find((p) => p.id === 'anima')!;
    const startState = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({ datasetId: 'missing_ds', jobName: 'no_ds_job' }),
      anima,
      ['jobName'],
    );
    const startNoDs = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(startState),
    });
    expect(startNoDs.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // Register optional storage-cloud + workflow-automation dynamically -> catalog reflects true
    const dStorage = world.registerStorageMock();
    const dWorkflow = world.registerWorkflowMock();
    const catOn = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    expect(catOn.status).toBe(200);
    expect(catOn.body.hasStorageCloud).toBe(true);
    expect(catOn.body.hasWorkflowAutomation).toBe(true);
    dStorage.dispose();
    dWorkflow.dispose();
    const catBack = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    expect(catBack.body.hasStorageCloud).toBe(false);
    expect(catBack.body.hasWorkflowAutomation).toBe(false);
  });

  it('P17 preflights and uploads a real local folder with no dataset provider, and blocks an empty folder before acquire', async () => {
    const world = await createRealPluginWorld({ enableDatasetStudio: false });
    const catalog = (await world.invokeTrainer<CatalogResponse>('GET', '/catalog')).body;
    const profile = catalog.profiles.find((entry) => entry.id === 'anima')!;
    const folder = path.join(world.rootDir, 'local-input');
    fs.mkdirSync(folder);
    const form = { ...applyProfileDefaultsRespectingDirty(createDefaultWizardState(), profile),
      localDatasetPath: folder, enableSmokeTest: false, autoStopOnFinish: false, steps: 100, saveEvery: 100 };
    const body = buildStartTrainRequest(form);
    const transfer = world.compute.provider.packAndUploadDir!;
    const upload = vi.fn<NonNullable<ComputeProvider['packAndUploadDir']>>(transfer);
    world.compute.provider.packAndUploadDir = upload;
    const emptyPreflight = await world.invokeTrainer('POST', '/preflight', { body });
    expect(emptyPreflight.body.report).toMatchObject({ ok: false, blockingCheck: { code: 'DATASET_EMPTY' } });
    expect((await world.invokeTrainer('POST', '/start', { body })).status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);
    expect(upload).not.toHaveBeenCalled();

    fs.writeFileSync(path.join(folder, 'sample.png'), createValidPngBuffer());
    fs.writeFileSync(path.join(folder, 'sample.txt'), 'sks training image');
    const preflight = await world.invokeTrainer('POST', '/preflight', { body });
    expect(preflight.body.report, JSON.stringify(preflight.body.report)).toMatchObject({ ok: true });
    expect(world.compute.acquireCalls).toBe(0);
    expect(world.registry.listDatasetProviders()).toEqual([]);

    const started = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', { body });
    expect(started.status).toBe(200);
    expect(started.body.run.config).toMatchObject({ localDatasetPath: folder, datasetId: '' });
    const done = await world.waitForRunTerminal(started.body.run.id);
    expect(done.status, String(done.metrics.message)).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);
    expect(upload.mock.calls).toHaveLength(1);
    expect(upload.mock.calls[0]?.[1]).toBe(fs.realpathSync(folder));
    expect(world.compute.releaseCalls).toBe(0);
  });

  it('surfaces real P05 dataset health in /catalog, blocks empty dataset & missing checkpoint with zero acquireCalls', async () => {
    const world = await createRealPluginWorld();
    const png1024 = createValidPngBuffer(1024, 1024);
    world.createDatasetOnDisk('empty_ds', []);
    world.createDatasetOnDisk('healthy_ds', [
      { name: '01.png', content: png1024 },
      { name: '01.txt', content: 'sks_char portrait' },
      { name: '02.png', content: png1024 },
    ]);

    expect(extractDatasetIdFromUrl('?dataset=healthy_ds')).toBe('healthy_ds');
    expect(extractDatasetIdFromUrl('', '#/p/stelaxis.trainer-studio?dataset=healthy_ds')).toBe('healthy_ds');

    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    expect(cat.status).toBe(200);
    expect(cat.body.hasDatasetProvider).toBe(true);
    expect(cat.body.datasetManagePath).toBe('/p/stelaxis.dataset-studio');

    const healthy = cat.body.datasets.find((d) => d.id === 'healthy_ds');
    expect(healthy?.health).toMatchObject({
      totalImages: 2,
      captionedCount: 1,
      missingCaptionCount: 1,
      corruptedCount: 0,
      suggestedResolution: 1024,
      status: 'warning',
    });
    const empty = cat.body.datasets.find((d) => d.id === 'empty_ds');
    expect(empty?.health).toMatchObject({ totalImages: 0, status: 'empty' });

    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;
    const emptyState = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({ datasetId: 'empty_ds', datasetProviderId: 'stelaxis.dataset-studio' }),
      anima,
    );
    const startEmpty = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(emptyState),
    });
    expect(startEmpty.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // Non-existent resumeCheckpointPath must 400 before grabbing GPU
    const badResumeState = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'healthy_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        resumeCheckpointPath: path.join(world.rootDir, 'does-not-exist.safetensors'),
      }),
      anima,
    );
    const startBadResume = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(badResumeState),
    });
    expect(startBadResume.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);
  });

  it('rejects disabled/unknown engines, unknown profiles, and missing/incapable compute providers before acquire', async () => {
    const world = await createRealPluginWorld({
      enableHeadlessEngine: false,
      enableCustomEngine: true,
    });
    world.createDatasetOnDisk('demo_ds', [
      { name: 'img.png', content: createValidPngBuffer() },
      { name: 'img.txt', content: 'sks_demo' },
    ]);

    // Disabled headless engine
    const estDisabled = await world.invokeTrainer('POST', '/estimate', {
      body: { engineId: 'stelaxis.engine-headless-lora', profileId: 'anima', hardware: 'L4', config: {} },
    });
    expect(estDisabled.status).toBe(404);

    const disabledState = createDefaultWizardState({
      engineId: 'stelaxis.engine-headless-lora',
      profileId: 'anima',
      recipeId: 'anima',
      datasetId: 'demo_ds',
    });
    const startDisabled = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(disabledState),
    });
    expect(startDisabled.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // Unknown engine & unknown profile on enabled engine
    const estUnknownEng = await world.invokeTrainer('POST', '/estimate', {
      body: { engineId: 'stelaxis.engine-ghost', profileId: 'anima', hardware: 'L4', config: {} },
    });
    expect(estUnknownEng.status).toBe(404);

    const estUnknownProfile = await world.invokeTrainer('POST', '/estimate', {
      body: { engineId: 'stelaxis.engine-custom-script', profileId: 'nonexistent-profile', hardware: 'L4', config: {} },
    });
    expect(estUnknownProfile.status).toBe(404);

    const startUnknownProfile = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(
        createDefaultWizardState({
          engineId: 'stelaxis.engine-custom-script',
          profileId: 'nonexistent-profile',
          recipeId: 'nonexistent-profile',
          datasetId: 'demo_ds',
        }),
      ),
    });
    expect(startUnknownProfile.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // Provider lacking packAndUploadDir/downloadAndExtractDir must 400
    world.compute.setBehavior({ supportsDirTransfer: false });
    const startNoDir = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(
        createDefaultWizardState({
          engineId: 'stelaxis.engine-custom-script',
          profileId: 'custom-script-default',
          recipeId: 'custom-script-default',
          datasetId: 'demo_ds',
          quantizeMode: 'none',
        }),
      ),
    });
    expect(startNoDir.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);
  });
});

describe('P08 real multi-plugin integration: custom ModelProfile import, bad profiles & recovery', () => {
  const validYamlProfile = [
    '# Custom YAML profile with comments and inline arrays',
    'schemaVersion: 2',
    'id: custom-yaml-dit',
    'name: "Custom YAML DiT"',
    'family: dit_generic',
    'engineAdapter: generic',
    'tags: [custom, yaml]',
    'assets:',
    '  - role: transformer',
    '    sourceType: huggingface',
    '    repoOrUrl: example-org/custom-yaml-dit',
    '    revision: main',
    '    requiresAuth: false',
    'vram:',
    '  baseModelGb: 16.0',
    '  quantizedModelGb: 9.5',
    '  teOffloadSavingGb: 2.0',
    '  perBatch1024Gb: 2.0',
    '  rank32OverheadGb: 0.5',
    '  minSupportedVramGb: 16',
    '  recommendedVramGb: 24',
    'capabilities:',
    '  supportsQuantize: true',
    '  quantizeModes: [qfloat8, fp8, none]',
    '  supportsTeCache: true',
    '  supportedResolutions: [512, 768, 1024]',
    'defaults:',
    '  steps: 1200',
    '  learningRate: 0.0001',
    '  loraRank: 16',
    '  batchSize: 1',
    '  gradAccum: 2',
    '  resolution: 1024',
    '  saveEvery: 200',
    '  quantizeMode: qfloat8',
  ].join('\n');

  it('rejects bad JSON/YAML/UTF-8, missing fields, bad IDs, builtin collisions, SSRF URLs, and builtin deletion; recovers cleanly', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('demo_ds', [
      { name: 'a.png', content: createValidPngBuffer() },
      { name: 'a.txt', content: 'sks_yaml' },
    ]);

    // Invalid raw UTF-8 bytes directly on parseModelProfileInput
    expect(() => parseModelProfileInput(new Uint8Array([0xff, 0xfe, 0x80]))).toThrow(/UTF-8/);

    const badImportPayloads: Array<[string, unknown]> = [
      ['invalid-json', '{broken-json'],
      ['yaml-tab-indent', 'schemaVersion: 2\nid: tab-bad\n\tname: TabBad'],
      ['yaml-anchor', 'schemaVersion: 2\nbase: &a\n  x: 1\nref: *a'],
      ['yaml-merge-key', 'schemaVersion: 2\n<<: { id: evil }'],
      ['yaml-tag', 'schemaVersion: 2\nid: !!js/function foo'],
      ['yaml-malformed-indent', 'schemaVersion: 2\nid: indent-bad\n   name: BadIndent'],
      ['yaml-duplicate-key', 'schemaVersion: 2\nid: dup-1\nid: dup-2'],
      ['yaml-proto-pollution', 'schemaVersion: 2\n__proto__:\n  polluted: true'],
      ['yaml-broken-single-quote', validYamlProfile.replace('name: "Custom YAML DiT"', "name: 'foo' bar 'baz'")],
      ['invalid-utf8-fffd', `${validYamlProfile}\n# \uFFFD`],
      ['invalid-utf16-lone-surrogate', `${validYamlProfile}\n# \uD800`],
      ['invalid-nul-byte', `${validYamlProfile}\0`],
      ['missing-assets', { schemaVersion: 2, id: 'no-assets', name: 'No Assets', family: 'dit', engineAdapter: 'generic', assets: [], vram: { baseModelGb: 10, quantizedModelGb: 6, minSupportedVramGb: 12, recommendedVramGb: 16 }, capabilities: {}, defaults: {} }],
      ['bad-id-uppercase', validYamlProfile.replace('id: custom-yaml-dit', 'id: Bad_Upper_ID')],
      ['bad-id-traversal', validYamlProfile.replace('id: custom-yaml-dit', 'id: bad..id')],
      ['bad-id-leading-dash', validYamlProfile.replace('id: custom-yaml-dit', 'id: -leading-dash')],
      ['builtin-collision-anima', validYamlProfile.replace('id: custom-yaml-dit', 'id: anima')],
      ['builtin-collision-krea2', validYamlProfile.replace('id: custom-yaml-dit', 'id: krea2')],
      ['builtin-collision-moss', validYamlProfile.replace('id: custom-yaml-dit', 'id: moss_image')],
      ['builtin-collision-legacy', validYamlProfile.replace('id: custom-yaml-dit', 'id: anima-l4-24g')],
      ['ssrf-http-loopback', validYamlProfile.replace('sourceType: huggingface\n    repoOrUrl: example-org/custom-yaml-dit', 'sourceType: direct_url\n    repoOrUrl: http://127.0.0.1/model.safetensors')],
      ['ssrf-https-loopback', validYamlProfile.replace('sourceType: huggingface\n    repoOrUrl: example-org/custom-yaml-dit', 'sourceType: direct_url\n    repoOrUrl: https://127.0.0.1/model.safetensors')],
      ['ssrf-metadata', validYamlProfile.replace('sourceType: huggingface\n    repoOrUrl: example-org/custom-yaml-dit', 'sourceType: direct_url\n    repoOrUrl: https://169.254.169.254/latest/meta-data')],
      ['ssrf-ipv6-loopback', validYamlProfile.replace('sourceType: huggingface\n    repoOrUrl: example-org/custom-yaml-dit', 'sourceType: direct_url\n    repoOrUrl: https://[::1]/model.safetensors')],
      ['ssrf-file-scheme', validYamlProfile.replace('sourceType: huggingface\n    repoOrUrl: example-org/custom-yaml-dit', 'sourceType: direct_url\n    repoOrUrl: file:///etc/passwd')],
      ['ssrf-creds-in-url', validYamlProfile.replace('sourceType: huggingface\n    repoOrUrl: example-org/custom-yaml-dit', 'sourceType: direct_url\n    repoOrUrl: https://user:pass@example.com/model.safetensors')],
      ['ssrf-local-domain', validYamlProfile.replace('sourceType: huggingface\n    repoOrUrl: example-org/custom-yaml-dit', 'sourceType: direct_url\n    repoOrUrl: https://nas.local/model.safetensors')],
    ];

    for (const [label, raw] of badImportPayloads) {
      const res = await world.invokeTrainer('POST', '/profiles/import', {
        body: { engineId: 'stelaxis.engine-headless-lora', raw },
      });
      expect(res.status, `expected 400 for [${label}]`).toBe(400);
    }
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

    // Deleting built-in profiles must be blocked with 400
    for (const builtinId of ['anima', 'moss_image', 'flux1_dev']) {
      const delBuiltin = await world.invokeTrainer('DELETE', '/profiles/:id', {
        params: { id: builtinId },
        query: { engineId: 'stelaxis.engine-headless-lora' },
      });
      expect(delBuiltin.status, `builtin delete blocked: ${builtinId}`).toBe(400);
    }

    // Recovery: valid YAML import succeeds, appears in /catalog, estimates & runs via buildStartTrainRequest
    const okYaml = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'stelaxis.engine-headless-lora', raw: validYamlProfile },
    });
    expect(okYaml.status).toBe(200);
    expect(okYaml.body.profile.id).toBe('custom-yaml-dit');
    expect(okYaml.body.profile.isBuiltin).toBe(false);

    // Corrupting the persisted custom profile on disk must NOT break built-in profiles or lose last-good profile
    const persistedPath = path.join(world.headlessDataDir, 'profiles', 'custom-yaml-dit.json');
    expect(fs.existsSync(persistedPath)).toBe(true);
    fs.writeFileSync(persistedPath, '{corrupted-on-disk', 'utf8');
    const catWhileCorrupt = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    expect(catWhileCorrupt.body.profiles.filter((p) => p.isBuiltin).length).toBeGreaterThanOrEqual(5);
    expect(catWhileCorrupt.body.profiles.some((p) => p.id === 'custom-yaml-dit')).toBe(true);

    // Re-importing valid JSON version recovers cleanly on disk and succeeds in /estimate + /start
    const recoveredJson = {
      ...okYaml.body.profile,
      name: 'Recovered Custom DiT',
      defaults: { ...okYaml.body.profile.defaults, steps: 800 },
    };
    const okRecover = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'stelaxis.engine-headless-lora', profile: recoveredJson },
    });
    expect(okRecover.status).toBe(200);
    expect(okRecover.body.profile.name).toBe('Recovered Custom DiT');

    const customState = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'demo_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'custom_yaml_job',
        triggerWord: 'sks_yaml',
      }),
      { ...okRecover.body.profile, engineId: 'stelaxis.engine-headless-lora' },
      ['jobName', 'triggerWord'],
    );
    const estCustom = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(customState),
    });
    expect(estCustom.status).toBe(200);
    expect(estCustom.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);

    const startCustom = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(customState),
    });
    expect(startCustom.status).toBe(200);
    const doneRun = await world.waitForRunTerminal(startCustom.body.run.id);
    expect(doneRun.status).toBe('completed');

    const yamlEntry = Array.from(world.compute.uploadedFiles.entries()).find(([k]) => k.endsWith('/job_config.yaml'));
    expect(yamlEntry).toBeDefined();
    const parsedYaml = parseCompiledHeadlessYaml(yamlEntry![1]);
    expect(parsedYaml.config.process[0]!.model.name_or_path).toBe('example-org/custom-yaml-dit');
    expect(parsedYaml.config.process[0]!.train.steps).toBe(800);

    // Delete custom profile -> 200, second delete -> 404
    const delCustom = await world.invokeTrainer('DELETE', '/profiles/:id', {
      params: { id: 'custom-yaml-dit' },
      query: { engineId: 'stelaxis.engine-headless-lora' },
    });
    expect(delCustom.status).toBe(200);
    const delAgain = await world.invokeTrainer('DELETE', '/profiles/:id', {
      params: { id: 'custom-yaml-dit' },
      query: { engineId: 'stelaxis.engine-headless-lora' },
    });
    expect(delAgain.status).toBe(404);
  });
});

describe('P08 real multi-plugin integration: quantization, low-VRAM hard error & autoFix parity', () => {
  it('reflects qfloat8 / fp8 / none quantization switches accurately across /estimate and real engine compiled YAML', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('quant_ds', [
      { name: 'q.png', content: createValidPngBuffer() },
      { name: 'q.txt', content: 'sks_q' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;
    const sdxl = cat.body.profiles.find((p) => p.id === 'sdxl_illustrious')!;

    // On A100 (40GB), all 3 valid quantization modes (qfloat8, fp8, none) are allowed and drive real VRAM delta
    const baseA100 = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'quant_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'quant_parity',
        triggerWord: 'sks_q',
        hardware: 'A100',
      }),
      anima,
      ['jobName', 'triggerWord'],
    );

    const estQfloat8 = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest({ ...baseA100, quantizeMode: 'qfloat8' }),
    });
    const estFp8 = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest({ ...baseA100, quantizeMode: 'fp8' }),
    });
    const estNone = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest({ ...baseA100, quantizeMode: 'none' }),
    });

    expect(estQfloat8.status).toBe(200);
    expect(estFp8.status).toBe(200);
    expect(estNone.status).toBe(200);
    expect(estQfloat8.body.estimatedVramGb).toBe(14.8);
    expect(estFp8.body.estimatedVramGb).toBe(14.8);
    expect(estNone.body.estimatedVramGb).toBe(22.3);
    expect(estNone.body.estimatedVramGb - estQfloat8.body.estimatedVramGb).toBeCloseTo(7.5, 4);

    // Unsupported quantize mode on SDXL (supportsQuantize=false) returns error + valid autoFixPatch & blocks /start
    const badSdxlState = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({ datasetId: 'quant_ds', hardware: 'L4' }),
        sdxl,
      ),
      quantizeMode: 'qfloat8',
    };
    const estBadSdxl = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(badSdxlState),
    });
    expect(estBadSdxl.status).toBe(200);
    expect(estBadSdxl.body.conflicts.some((c) => c.severity === 'error' && c.id === 'unsupported-quantize-mode')).toBe(true);
    expect(estBadSdxl.body.autoFixPatch).toMatchObject({ quantizeMode: 'none' });
    const startBadSdxl = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(badSdxlState),
    });
    expect(startBadSdxl.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // Submit all 3 quantization modes directly through buildStartTrainRequest and verify real compiled YAML
    for (const [mode, expectedQuantize] of [
      ['qfloat8', true],
      ['fp8', true],
      ['none', false],
    ] as const) {
      world.compute.resetCounters();
      const state = { ...baseA100, jobName: `quant_${mode}`, quantizeMode: mode };
      const est = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
        body: buildEstimateRequest(state),
      });
      expect(est.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);
      expect(est.body.resolvedConfig.quantize).toBe(expectedQuantize);
      expect(est.body.resolvedConfig.quantizeMode).toBe(mode);

      const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
        body: buildStartTrainRequest(state),
      });
      expect(startRes.status).toBe(200);
      const finished = await world.waitForRunTerminal(startRes.body.run.id);
      expect(finished.status).toBe('completed');

      const yamlEntry = Array.from(world.compute.uploadedFiles.entries()).find(([k]) => k.endsWith('/job_config.yaml'));
      expect(yamlEntry).toBeDefined();
      const doc = parseCompiledHeadlessYaml(yamlEntry![1]);
      expect(doc.config.process[0]!.model.quantize).toBe(expectedQuantize);
      expect(doc.config.process[0]!.model.qtype).toBe(mode);
    }
  });

  it('never emits fake autoFixPatch for low-VRAM hard errors (T4 15GB < minSupportedVramGb or minPossibleGb > 15GB) and blocks /start', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('t4_ds', [
      { name: 'img.png', content: createValidPngBuffer() },
      { name: 'img.txt', content: 'sks_t4' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;
    const flux = cat.body.profiles.find((p) => p.id === 'flux1_dev')!;

    // Case 1: T4 (15 GB) with minSupportedVramGb=16 (even with quantizeMode='none' which normally has a conflictRule autoFixPatch)
    for (const profile of [anima, flux]) {
      const t4State = {
        ...applyProfileDefaultsRespectingDirty(
          createDefaultWizardState({ datasetId: 't4_ds', hardware: 'T4' }),
          profile,
        ),
        quantizeMode: 'none',
      };
      const est = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
        body: buildEstimateRequest(t4State),
      });
      expect(est.status).toBe(200);
      expect(est.body.gpuVramGb).toBe(15);
      expect(est.body.conflicts.some((c) => c.severity === 'error')).toBe(true);
      expect(est.body.autoFixPatch).toBeUndefined();
      for (const conflict of est.body.conflicts) {
        expect(conflict.autoFixPatch, `T4 hard error must not emit fake patch on ${conflict.id}`).toBeUndefined();
      }

      const startBlocked = await world.invokeTrainer('POST', '/start', {
        body: buildStartTrainRequest(t4State),
      });
      expect(startBlocked.status).toBe(400);
      expect(world.compute.acquireCalls).toBe(0);

      // Bypass attempt: spoofing gpuVramGb: 96 on T4 must still lock to 15 GB and 400 before acquire
      const spoofedVram = await world.invokeTrainer('POST', '/start', {
        body: { ...buildStartTrainRequest(t4State), gpuVramGb: 96 },
      });
      expect(spoofedVram.status).toBe(400);
      expect(world.compute.acquireCalls).toBe(0);
    }

    // Bypass attempt: negative/zero numeric overrides smuggled via extraConfig must 400 before acquire
    const smuggledExtra = {
      ...buildStartTrainRequest(
        applyProfileDefaultsRespectingDirty(
          createDefaultWizardState({ datasetId: 't4_ds', hardware: 'L4' }),
          anima,
        ),
      ),
      steps: undefined,
      batchSize: undefined,
      loraRank: undefined,
      learningRate: undefined,
      gradAccum: undefined,
      extraConfig: { batchSize: -5, loraRank: 0, learningRate: -1, gradAccum: 0 },
    };
    const estSmuggled = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: { engineId: 'stelaxis.engine-headless-lora', profileId: 'anima', hardware: 'L4', config: smuggledExtra.extraConfig },
    });
    expect(estSmuggled.status).toBe(200);
    expect(estSmuggled.body.conflicts.filter((c) => c.severity === 'error').length).toBeGreaterThanOrEqual(4);
    const startSmuggled = await world.invokeTrainer('POST', '/start', { body: smuggledExtra });
    expect(startSmuggled.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // Case 2: Custom profile with minSupportedVramGb=12, but even minimal config > 15 GB (quantizedModelGb=16)
    const heavyProfile: ModelProfile = {
      ...structuredClone(anima),
      id: 'heavy-min-over-15g',
      name: 'Heavy Model Over 15G',
      isBuiltin: false,
      vram: {
        baseModelGb: 24,
        quantizedModelGb: 16,
        teOffloadSavingGb: 0,
        perBatch1024Gb: 2.0,
        rank32OverheadGb: 0.6,
        minSupportedVramGb: 12,
        recommendedVramGb: 24,
      },
    };
    const imp = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'stelaxis.engine-headless-lora', profile: heavyProfile },
    });
    expect(imp.status).toBe(200);

    const heavyT4 = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({ datasetId: 't4_ds', hardware: 'T4' }),
      { ...imp.body.profile, engineId: 'stelaxis.engine-headless-lora' },
    );
    const estHeavy = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(heavyT4),
    });
    expect(estHeavy.status).toBe(200);
    expect(estHeavy.body.conflicts.some((c) => c.severity === 'error')).toBe(true);
    expect(estHeavy.body.autoFixPatch).toBeUndefined();
    for (const conflict of estHeavy.body.conflicts) {
      expect(conflict.autoFixPatch).toBeUndefined();
    }

    const startHeavy = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(heavyT4),
    });
    expect(startHeavy.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);
  });

  it('converges legitimate L4 autoFixPatch with 100% parity between /estimate, buildStartTrainRequest & real compiled YAML while preserving user fields', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('hero_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_hero in rain' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;
    const moss = cat.body.profiles.find((p) => p.id === 'moss_image')!;
    const sdxl = cat.body.profiles.find((p) => p.id === 'sdxl_illustrious')!;

    // 1. Anima on L4 (22.5 GB) with quantizeMode='none' + batchSize=4 (compound error)
    const conflictState = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'hero_ds',
          datasetProviderId: 'stelaxis.dataset-studio',
          jobName: 'my_hero_lora',
          triggerWord: 'sks_hero',
          hardware: 'L4',
        }),
        anima,
        ['jobName', 'triggerWord'],
      ),
      quantizeMode: 'none',
      batchSize: 4,
      optimizer: 'prodigy',
      scheduler: 'cosine',
      seed: 42,
      disableSampling: false,
      sampleEvery: 200,
      samplePrompts: ['sks_hero studio lighting'],
    };

    const estBefore = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(conflictState),
    });
    expect(estBefore.status).toBe(200);
    expect(estBefore.body.conflicts.some((c) => c.severity === 'error')).toBe(true);
    expect(estBefore.body.autoFixPatch).toBeDefined();

    // Pre-fix /start MUST 400 and never grab GPU
    const startBefore = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(conflictState),
    });
    expect(startBefore.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // Apply frontend applyAutoFixPatch directly — user identity fields must remain untouched
    const fixedState = applyAutoFixPatch(conflictState, estBefore.body.autoFixPatch);
    expect(fixedState.jobName).toBe('my_hero_lora');
    expect(fixedState.triggerWord).toBe('sks_hero');
    expect(fixedState.datasetId).toBe('hero_ds');

    // Re-estimate must clear ALL error conflicts
    const estAfter = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(fixedState),
    });
    expect(estAfter.status).toBe(200);
    expect(estAfter.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);
    expect(estAfter.body.estimatedVramGb).toBeLessThanOrEqual(22.5);

    // Submit directly with buildStartTrainRequest (ZERO field patching!)
    const startAfter = await world.invokeTrainer<{ ok: boolean; run: RunRecord; estimate: EstimateResponse }>('POST', '/start', {
      body: buildStartTrainRequest(fixedState),
    });
    expect(startAfter.status).toBe(200);
    expect(startAfter.body.estimate.estimatedVramGb).toBe(estAfter.body.estimatedVramGb);
    expect(startAfter.body.estimate.resolvedConfig).toEqual(estAfter.body.resolvedConfig);

    const completed = await world.waitForRunTerminal(startAfter.body.run.id);
    expect(completed.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);

    // Verify real compiled job_config.yaml matches post-fix estimate 100%
    const yamlEntry = Array.from(world.compute.uploadedFiles.entries()).find(([k]) => k.endsWith('/job_config.yaml'));
    expect(yamlEntry).toBeDefined();
    const doc = parseCompiledHeadlessYaml(yamlEntry![1]);
    const proc = doc.config.process[0]!;
    const rc = estAfter.body.resolvedConfig;

    expect(doc.config.name).toBe('my_hero_lora');
    expect(proc.trigger_word).toBe('sks_hero');
    expect(proc.network.linear).toBe(rc.loraRank);
    expect(proc.save.save_every).toBe(rc.saveEvery);
    expect(proc.save.dtype).toBe(rc.dtype);
    expect(proc.datasets[0]!.resolution).toEqual([rc.resolution]);
    expect(proc.train.steps).toBe(rc.steps);
    expect(proc.train.batch_size).toBe(rc.batchSize);
    expect(proc.train.gradient_accumulation_steps).toBe(rc.gradAccum);
    expect(proc.train.lr).toBe(rc.learningRate);
    expect(proc.train.optimizer).toBe('prodigy');
    expect(proc.train.lr_scheduler).toBe('cosine');
    expect(proc.train.dtype).toBe(rc.dtype);
    expect(proc.train.cache_text_embeddings).toBe(rc.cacheTextEmbeddings);
    expect(proc.train.disable_sampling).toBe(false);
    expect(proc.model.quantize).toBe(rc.quantize);
    expect(proc.model.qtype).toBe(rc.quantizeMode);
    expect(proc.sample.sample_every).toBe(200);
    expect(proc.sample.prompts).toEqual(['sks_hero studio lighting']);

    // 2. MOSS-Image on L4 with TE cache off + quantize none -> autoFix restores both & converges
    world.compute.resetCounters();
    const mossBad = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({ datasetId: 'hero_ds', jobName: 'moss_keep', triggerWord: 'sks_moss', hardware: 'L4' }),
        moss,
        ['jobName', 'triggerWord'],
      ),
      cacheTextEmbeddings: false,
      quantizeMode: 'none',
    };
    const estMossBefore = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(mossBad),
    });
    expect(estMossBefore.body.autoFixPatch).toMatchObject({ cacheTextEmbeddings: true, quantizeMode: 'qfloat8' });
    const mossFixed = applyAutoFixPatch(mossBad, estMossBefore.body.autoFixPatch);
    expect(mossFixed.jobName).toBe('moss_keep');
    expect(mossFixed.triggerWord).toBe('sks_moss');
    const estMossAfter = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(mossFixed),
    });
    expect(estMossAfter.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);

    // 3. applyProfileDefaultsRespectingDirty preserves dirty fields + datasetId, updates clean fields
    const dirtySwitched = applyProfileDefaultsRespectingDirty(
      { ...fixedState, steps: 3333, loraRank: 64 },
      sdxl,
      new Set(['steps', 'loraRank', 'jobName', 'triggerWord']),
    );
    expect(dirtySwitched.profileId).toBe('sdxl_illustrious');
    expect(dirtySwitched.datasetId).toBe('hero_ds');
    expect(dirtySwitched.jobName).toBe('my_hero_lora');
    expect(dirtySwitched.triggerWord).toBe('sks_hero');
    expect(dirtySwitched.steps).toBe(3333);
    expect(dirtySwitched.loraRank).toBe(64);
    expect(dirtySwitched.dtype).toBe('fp16');
    expect(dirtySwitched.quantizeMode).toBe('none');
    expect(dirtySwitched.scheduler).toBe('cosine');

    // 4. applyAutoFixPatch ignores protected identity fields & prototype pollution
    const guarded = applyAutoFixPatch(
      fixedState,
      JSON.parse('{"jobName":"evil","triggerWord":"evil","datasetId":"evil","__proto__":{"polluted":true},"steps":1500}'),
    );
    expect(guarded.jobName).toBe('my_hero_lora');
    expect(guarded.triggerWord).toBe('sks_hero');
    expect(guarded.datasetId).toBe('hero_ds');
    expect(guarded.steps).toBe(1500);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('submits real engine-custom-script jobs directly via buildStartTrainRequest and compiles valid job_spec.json & _run_train.sh', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('custom_ds', [
      { name: 'c.png', content: createValidPngBuffer() },
      { name: 'c.txt', content: 'sks_custom' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const customEngine = cat.body.engines.find((e) => e.id === 'stelaxis.engine-custom-script')!;
    const recipe = customEngine.recipes[0]!;

    const baseCustom = applyRecipeDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'custom_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'custom_script_run',
        triggerWord: 'sks_custom',
        hardware: 'L4',
      }),
      recipe,
      ['jobName', 'triggerWord'],
      { supportsOneStepSmoke: customEngine.supportsOneStepSmoke ?? false },
    );
    const customState = {
      ...baseCustom,
      enableSmokeTest: false,
      steps: 600,
      loraRank: 16,
      learningRate: 0.0002,
      saveEvery: 200,
      extraConfig: {
        ...baseCustom.extraConfig,
        customLaunchTemplate: 'python3 custom_train.py --steps {{STEPS}} --rank {{RANK}} --trigger {{TRIGGER_WORD}}',
      },
    };

    const est = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(customState),
    });
    expect(est.status).toBe(200);
    expect(est.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);

    const start = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(customState),
    });
    expect(start.status).toBe(200);
    const done = await world.waitForRunTerminal(start.body.run.id);
    expect(done.status).toBe('completed');

    const specEntry = Array.from(world.compute.uploadedFiles.entries()).find(([k]) => k.endsWith('/job_spec.json'));
    const launchEntry = Array.from(world.compute.uploadedFiles.entries()).find(([k]) => k.endsWith('/_run_train.sh'));
    expect(specEntry).toBeDefined();
    expect(launchEntry).toBeDefined();

    const specJson = JSON.parse(specEntry![1]) as Record<string, unknown>;
    expect(specJson.jobName).toBe('custom_script_run');
    expect(specJson.triggerWord).toBe('sks_custom');
    expect(specJson.steps).toBe(600);
    expect(specJson.loraRank).toBe(16);
    expect(specJson.learningRate).toBe(0.0002);
    expect('datasetLocalPath' in specJson).toBe(false);

    expect(launchEntry![1]).toContain('python3 custom_train.py --steps 600 --rank 16 --trigger \'sks_custom\'');
  });
});

describe('P08 real multi-plugin integration: G4 protection, cancel ignoreCancel, empty download & presets CRUD', () => {
  it('never auto-stops or releases G4 on finish or pre-launch failure, enforces empty-download guard, and sends kill -TERM with ignoreCancel=true on cancel', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('guard_ds', [
      { name: 'g.png', content: createValidPngBuffer() },
      { name: 'g.txt', content: 'sks_guard' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    // 1. G4 normal finish (even if caller sends autoStopOnFinish: true) -> releaseCalls === 0
    const g4State = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'guard_ds',
        jobName: 'g4_finish',
        hardware: 'G4',
        autoStopOnFinish: true,
      }),
      anima,
      ['jobName'],
    );
    const g4Req = buildStartTrainRequest(g4State);
    expect(g4Req.autoStopOnFinish).toBe(false);
    // Also bypass frontend helper explicitly sending autoStopOnFinish: true to prove server-side G4 guard
    const g4Finish = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: { ...g4Req, autoStopOnFinish: true },
    });
    expect(g4Finish.status).toBe(200);
    expect(g4Finish.body.run.autoStop).toBe(false);
    const g4Done = await world.waitForRunTerminal(g4Finish.body.run.id);
    expect(g4Done.status).toBe('completed');
    expect(world.compute.releaseCalls).toBe(0);

    // 2. G4 pre-launch install failure -> NEVER release G4!
    world.compute.resetCounters();
    world.compute.setBehavior({ failInstall: true });
    const g4Fail = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: { ...g4Req, jobName: 'g4_fail', autoStopOnFinish: true },
    });
    expect(g4Fail.status).toBe(200);
    const g4FailedRun = await world.waitForRunTerminal(g4Fail.body.run.id);
    expect(g4FailedRun.status).toBe('failed');
    expect(world.compute.releaseCalls).toBe(0);

    // 3. L4 empty download (10KB PAX tar, fileCount: 0) -> zero-data-loss guard keeps GPU alive (releaseCalls === 0)
    world.compute.resetCounters();
    world.compute.setBehavior({ failInstall: false, downloadResult: { downloadedBytes: 10240, fileCount: 0 } });
    const l4State = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'guard_ds',
        jobName: 'l4_empty_dl',
        hardware: 'L4',
        autoStopOnFinish: true,
      }),
      anima,
      ['jobName'],
    );
    const l4Empty = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(l4State),
    });
    expect(l4Empty.status).toBe(200);
    const l4EmptyDone = await world.waitForRunTerminal(l4Empty.body.run.id);
    expect(l4EmptyDone.status).toBe('failed');
    expect(l4EmptyDone.metrics.autoStopped).toBe(false);
    expect(world.compute.releaseCalls).toBe(0);

    // 4. Cancel during running with stopSession=false -> kill -TERM with ignoreCancel=true, releaseCalls === 0
    world.compute.resetCounters();
    world.compute.setBehavior({ holdPollUntilAbort: true, downloadResult: { downloadedBytes: 8192, fileCount: 2 } });
    const cancelKeepStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest({ ...l4State, jobName: 'l4_cancel_keep' }),
    });
    expect(cancelKeepStart.status).toBe(200);
    await world.compute.waitUntilPollStarted();
    const cancelKeepRes = await world.invokeTrainer('POST', '/cancel', {
      body: { runId: cancelKeepStart.body.run.id, stopSession: false },
    });
    expect(cancelKeepRes.status).toBe(200);
    const cancelKeepDone = await world.waitForRunTerminal(cancelKeepStart.body.run.id);
    expect(cancelKeepDone.status).toBe('stopped');
    expect(world.compute.execCalls.some((c) => c.script.includes('kill -TERM') && c.opts?.ignoreCancel === true)).toBe(true);
    expect(world.compute.releaseCalls).toBe(0);

    // 5. Cancel during running with stopSession=true -> kill -TERM with ignoreCancel=true, releaseCalls === 1
    world.compute.resetCounters();
    world.compute.setBehavior({ holdPollUntilAbort: true });
    const cancelStopStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest({ ...l4State, jobName: 'l4_cancel_stop' }),
    });
    expect(cancelStopStart.status).toBe(200);
    await world.compute.waitUntilPollStarted();
    const cancelStopRes = await world.invokeTrainer('POST', '/cancel', {
      body: { runId: cancelStopStart.body.run.id, stopSession: true },
    });
    expect(cancelStopRes.status).toBe(200);
    const cancelStopDone = await world.waitForRunTerminal(cancelStopStart.body.run.id);
    expect(cancelStopDone.status).toBe('stopped');
    expect(world.compute.execCalls.some((c) => c.script.includes('kill -TERM') && c.opts?.ignoreCancel === true)).toBe(true);
    expect(world.compute.releaseCalls).toBe(1);
  });

  it('supports user custom presets save/list/apply/delete and read-only degradation on corrupt user-presets.json', async () => {
    const world = await createRealPluginWorld();
    const cat0 = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    expect(cat0.body.presets).toEqual([]);
    const anima = cat0.body.profiles.find((p) => p.id === 'anima')!;

    const state = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({ hardware: 'L4', jobName: 'preset_source' }),
        anima,
        ['jobName'],
      ),
      steps: 1600,
      loraRank: 64,
      quantizeMode: 'fp8',
    };

    const saved = await world.invokeTrainer<{ ok: boolean; preset: UserTrainingPreset }>('POST', '/presets', {
      body: {
        name: 'L4 Anima Fast FP8',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'anima',
        hardware: 'L4',
        config: extractPresetConfig(state),
      },
    });
    expect(saved.status).toBe(200);
    const presetId = saved.body.preset.id;
    expect(presetId).toBeTruthy();

    const list1 = await world.invokeTrainer<{ ok: boolean; presets: UserTrainingPreset[] }>('GET', '/presets');
    expect(list1.status).toBe(200);
    expect(list1.body.presets.map((p) => p.id)).toEqual([presetId]);

    const cat1 = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    expect(cat1.body.presets.map((p) => p.id)).toEqual([presetId]);

    // Applying preset back to fresh wizard state preserves jobName/datasetId while restoring preset params
    const restored = applyPresetToState(
      createDefaultWizardState({ datasetId: 'keep_ds', jobName: 'keep_name' }),
      saved.body.preset,
    );
    expect(restored.datasetId).toBe('keep_ds');
    expect(restored.jobName).toBe('keep_name');
    expect(restored.steps).toBe(1600);
    expect(restored.loraRank).toBe(64);
    expect(restored.quantizeMode).toBe('fp8');

    // Corrupt user-presets.json on disk -> GET degrades keeping last known good, POST refuses clobbering corrupt file
    const presetFile = path.join(world.trainerDataDir, 'user-presets.json');
    fs.writeFileSync(presetFile, '{corrupt-presets', 'utf8');
    const degradedList = await world.invokeTrainer<{ ok: boolean; presets: UserTrainingPreset[] }>('GET', '/presets');
    expect(degradedList.status).toBe(200);
    expect(degradedList.body.presets.map((p) => p.id)).toEqual([presetId]);

    const blockedSave = await world.invokeTrainer('POST', '/presets', {
      body: {
        name: 'Should Not Clobber',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'anima',
        config: { steps: 500 },
      },
    });
    expect(blockedSave.status).toBe(400);
    expect(fs.readFileSync(presetFile, 'utf8')).toBe('{corrupt-presets');

    // Recover by removing corrupt file -> save & delete succeed cleanly
    fs.rmSync(presetFile, { force: true });
    const recovered = await world.invokeTrainer<{ ok: boolean; preset: UserTrainingPreset }>('POST', '/presets', {
      body: {
        id: 'recovered-preset',
        name: 'Recovered Preset',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'anima',
        config: { steps: 1000 },
      },
    });
    expect(recovered.status).toBe(200);

    const delOk = await world.invokeTrainer('DELETE', '/presets/:id', { params: { id: 'recovered-preset' } });
    expect(delOk.status).toBe(200);
    const delMissing = await world.invokeTrainer('DELETE', '/presets/:id', { params: { id: 'recovered-preset' } });
    expect(delMissing.status).toBe(404);
  });
});

describe('P08-0027 regression: real compiled YAML & _run_train.sh parity for gradientCheckpointing, seed, capabilities & reuseSession', () => {
  function findUploadedText(world: RealPluginWorld, suffix: string): string {
    const entry = Array.from(world.compute.uploadedFiles.entries()).find(([k]) => k.endsWith(suffix));
    expect(entry, `expected uploaded file ending with ${suffix}`).toBeDefined();
    return entry![1];
  }

  it('compiles gradientCheckpointing false/true/default accurately into job_config.yaml with 2x activation VRAM parity and autoFix convergence', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('gc_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_gc portrait' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const base = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'gc_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'gc_parity',
        triggerWord: 'sks_gc',
        hardware: 'L4',
      }),
      anima,
      ['jobName', 'triggerWord'],
    );

    // 1. Explicit gradientCheckpointing: false -> 2x activation VRAM (14.8 -> 17.3 GB) & YAML gradient_checkpointing: false
    const gcOffState = { ...base, jobName: 'gc_off', gradientCheckpointing: false, quantizeMode: 'qfloat8' };
    const estOff = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(gcOffState),
    });
    expect(estOff.status).toBe(200);
    expect(estOff.body.estimatedVramGb).toBe(17.3);
    expect(estOff.body.vramSegments.some((s) => s.label === '引擎开销')).toBe(false);
    expect(estOff.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);

    const startOff = await world.invokeTrainer<{ ok: boolean; run: RunRecord; estimate: EstimateResponse }>('POST', '/start', {
      body: buildStartTrainRequest(gcOffState),
    });
    expect(startOff.status).toBe(200);
    expect(startOff.body.estimate.estimatedVramGb).toBe(17.3);
    const doneOff = await world.waitForRunTerminal(startOff.body.run.id);
    expect(doneOff.status).toBe('completed');
    const rawOffYaml = findUploadedText(world, '/job_config.yaml');
    const docOff = parseCompiledHeadlessYaml(rawOffYaml);
    expect(rawOffYaml).toContain('gradient_checkpointing: false');
    expect(docOff.config.process[0]!.train.gradient_checkpointing).toBe(false);
    expect(docOff.config.process[0]!.model.qtype).toBe('qfloat8');

    // 2. Explicit gradientCheckpointing: true + fp8 -> 14.8 GB & YAML gradient_checkpointing: true
    world.compute.resetCounters();
    const gcOnState = { ...base, jobName: 'gc_on_fp8', gradientCheckpointing: true, quantizeMode: 'fp8' };
    const estOn = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(gcOnState),
    });
    expect(estOn.status).toBe(200);
    expect(estOn.body.estimatedVramGb).toBe(14.8);
    expect(estOn.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);

    const startOn = await world.invokeTrainer<{ ok: boolean; run: RunRecord; estimate: EstimateResponse }>('POST', '/start', {
      body: buildStartTrainRequest(gcOnState),
    });
    expect(startOn.status).toBe(200);
    expect(startOn.body.estimate.estimatedVramGb).toBe(14.8);
    const doneOn = await world.waitForRunTerminal(startOn.body.run.id);
    expect(doneOn.status).toBe('completed');
    const rawOnYaml = findUploadedText(world, '/job_config.yaml');
    const docOn = parseCompiledHeadlessYaml(rawOnYaml);
    expect(rawOnYaml).toContain('gradient_checkpointing: true');
    expect(docOn.config.process[0]!.train.gradient_checkpointing).toBe(true);
    expect(docOn.config.process[0]!.model.qtype).toBe('fp8');

    // 3. Omitted gradientCheckpointing defaults to profile capability (true for Anima)
    world.compute.resetCounters();
    const estOmitted = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: {
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'anima',
        hardware: 'L4',
        config: { quantizeMode: 'qfloat8' },
      },
    });
    expect(estOmitted.status).toBe(200);
    expect(estOmitted.body.resolvedConfig.gradientCheckpointing).toBe(true);
    expect(estOmitted.body.estimatedVramGb).toBe(14.8);

    const omittedStartPayload: Record<string, unknown> = {
      ...buildStartTrainRequest({ ...base, jobName: 'gc_default_omitted' }),
    };
    delete omittedStartPayload.gradientCheckpointing;
    const omittedExtra = { ...(omittedStartPayload.extraConfig as Record<string, unknown>) };
    delete omittedExtra.gradientCheckpointing;
    omittedStartPayload.extraConfig = omittedExtra;

    const startOmitted = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: omittedStartPayload,
    });
    expect(startOmitted.status).toBe(200);
    const doneOmitted = await world.waitForRunTerminal(startOmitted.body.run.id);
    expect(doneOmitted.status).toBe('completed');
    const docOmitted = parseCompiledHeadlessYaml(findUploadedText(world, '/job_config.yaml'));
    expect(docOmitted.config.process[0]!.train.gradient_checkpointing).toBe(true);

    // 4. VRAM overflow caused by GC off + batchSize 2 on L4 (22.3 -> batchSize 3 = 27.3 > 22.5) auto-fixes GC back on
    world.compute.resetCounters();
    const overflowGcOff = { ...base, jobName: 'gc_autofix', gradientCheckpointing: false, batchSize: 3 };
    const estOverflow = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(overflowGcOff),
    });
    expect(estOverflow.status).toBe(200);
    expect(estOverflow.body.conflicts.some((c) => c.severity === 'error')).toBe(true);
    expect(estOverflow.body.autoFixPatch).toMatchObject({ gradientCheckpointing: true });
    const fixedOverflow = applyAutoFixPatch(overflowGcOff, estOverflow.body.autoFixPatch);
    const estFixed = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(fixedOverflow),
    });
    expect(estFixed.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);
    const startFixed = await world.invokeTrainer<{ ok: boolean; run: RunRecord; estimate: EstimateResponse }>('POST', '/start', {
      body: buildStartTrainRequest(fixedOverflow),
    });
    expect(startFixed.status).toBe(200);
    expect(startFixed.body.estimate.estimatedVramGb).toBe(estFixed.body.estimatedVramGb);
    const doneFixed = await world.waitForRunTerminal(startFixed.body.run.id);
    expect(doneFixed.status).toBe('completed');
    const docFixed = parseCompiledHeadlessYaml(findUploadedText(world, '/job_config.yaml'));
    expect(docFixed.config.process[0]!.train.gradient_checkpointing).toBe(true);
  });

  it('compiles explicit seed 0, 7357311 & 1258751 into job_config.yaml and _run_train.sh, omits seed when unmodified, and rejects invalid seeds before acquire', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('seed_ds', [
      { name: 's.png', content: createValidPngBuffer() },
      { name: 's.txt', content: 'sks_seed' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const base = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'seed_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'seed_test',
        triggerWord: 'sks_seed',
        hardware: 'L4',
      }),
      anima,
      ['jobName', 'triggerWord'],
    );

    // 1. Explicit seed: 0 (must NOT be swallowed as falsy!) with mid-sampling enabled -> train.seed=0, sample.seed=0, PYTHONHASHSEED=0
    const zeroSeedState = {
      ...base,
      jobName: 'seed_zero',
      seed: 0,
      gradientCheckpointing: false,
      disableSampling: false,
      sampleEvery: 250,
      samplePrompts: ['sks_seed close up'],
      extraConfig: { noiseScheduler: 'ddpm', quantizeTe: false },
    };
    const estZeroReq = buildEstimateRequest(zeroSeedState);
    const startZeroReq = buildStartTrainRequest(zeroSeedState);
    expect(estZeroReq.config.seed).toBe(0);
    expect(startZeroReq.seed).toBe(0);
    expect(startZeroReq.extraConfig.seed).toBe(0);

    const estZero = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', { body: estZeroReq });
    expect(estZero.status).toBe(200);
    expect(estZero.body.resolvedConfig.seed).toBe(0);
    expect(estZero.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);

    const startZero = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', { body: startZeroReq });
    expect(startZero.status).toBe(200);
    const doneZero = await world.waitForRunTerminal(startZero.body.run.id);
    expect(doneZero.status).toBe('completed');

    const rawZeroYaml = findUploadedText(world, '/job_config.yaml');
    const rawZeroScript = findUploadedText(world, '/_run_train.sh');
    const docZero = parseCompiledHeadlessYaml(rawZeroYaml);
    expect(rawZeroYaml).toContain('seed: 0');
    expect(docZero.config.process[0]!.train.seed).toBe(0);
    expect(docZero.config.process[0]!.sample.seed).toBe(0);
    expect(docZero.config.process[0]!.train.gradient_checkpointing).toBe(false);
    expect(docZero.config.process[0]!.train.noise_scheduler).toBe('ddpm');
    expect(docZero.config.process[0]!.model.quantize_te).toBe(false);
    expect(rawZeroScript).toContain('export PYTHONHASHSEED=0');

    // 2. Explicit positive seeds 7357311 (qfloat8, sampling disabled) & 1258751 (fp8, GC on)
    for (const cfg of [
      { jobName: 'seed_7357311', seed: 7357311, quantizeMode: 'qfloat8', gradientCheckpointing: false },
      { jobName: 'seed_1258751', seed: 1258751, quantizeMode: 'fp8', gradientCheckpointing: true },
    ]) {
      world.compute.resetCounters();
      const st = { ...base, ...cfg, disableSampling: true };
      const est = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', { body: buildEstimateRequest(st) });
      expect(est.status).toBe(200);
      expect(est.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);
      const res = await world.invokeTrainer<{ ok: boolean; run: RunRecord; estimate: EstimateResponse }>('POST', '/start', {
        body: buildStartTrainRequest(st),
      });
      expect(res.status).toBe(200);
      expect(res.body.estimate.estimatedVramGb).toBe(est.body.estimatedVramGb);
      const done = await world.waitForRunTerminal(res.body.run.id);
      expect(done.status).toBe('completed');

      const rawYaml = findUploadedText(world, '/job_config.yaml');
      const rawScript = findUploadedText(world, '/_run_train.sh');
      const doc = parseCompiledHeadlessYaml(rawYaml);
      expect(rawYaml).toContain(`seed: ${cfg.seed}`);
      expect(doc.config.process[0]!.train.seed).toBe(cfg.seed);
      expect('seed' in doc.config.process[0]!.sample).toBe(false);
      expect(doc.config.process[0]!.train.gradient_checkpointing).toBe(cfg.gradientCheckpointing);
      expect(doc.config.process[0]!.model.qtype).toBe(cfg.quantizeMode);
      expect(rawScript).toContain(`export PYTHONHASHSEED=${cfg.seed}`);
    }

    // 3. Unmodified default (seed: null -> undefined): YAML must NOT forge seed & _run_train.sh must NOT set PYTHONHASHSEED
    world.compute.resetCounters();
    const defaultSeedState = { ...base, jobName: 'seed_default_omitted', seed: null };
    const defaultEstReq = buildEstimateRequest(defaultSeedState);
    const defaultStartReq = buildStartTrainRequest(defaultSeedState);
    expect('seed' in defaultEstReq.config).toBe(false);
    expect('seed' in defaultStartReq).toBe(false);
    expect('seed' in defaultStartReq.extraConfig).toBe(false);

    const estDef = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', { body: defaultEstReq });
    expect(estDef.status).toBe(200);
    expect('seed' in estDef.body.resolvedConfig).toBe(false);
    const startDef = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', { body: defaultStartReq });
    expect(startDef.status).toBe(200);
    const doneDef = await world.waitForRunTerminal(startDef.body.run.id);
    expect(doneDef.status).toBe('completed');

    const rawDefYaml = findUploadedText(world, '/job_config.yaml');
    const rawDefScript = findUploadedText(world, '/_run_train.sh');
    const docDef = parseCompiledHeadlessYaml(rawDefYaml);
    expect('seed' in docDef.config.process[0]!.train).toBe(false);
    expect('seed' in docDef.config.process[0]!.sample).toBe(false);
    expect(rawDefYaml).not.toMatch(/\bseed:/);
    expect(rawDefScript).not.toContain('PYTHONHASHSEED');

    // 4. Invalid seeds (-1, 1.5, 2147483648, 'abc', '   ') -> /estimate error (autoFix clears to null) & /start 400 with 0 acquireCalls
    world.compute.resetCounters();
    for (const badSeed of [-1, 1.5, 2_147_483_648, 'abc', '   ']) {
      const estBad = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
        body: {
          engineId: 'stelaxis.engine-headless-lora',
          profileId: 'anima',
          hardware: 'L4',
          config: { seed: badSeed },
        },
      });
      expect(estBad.status).toBe(200);
      const seedErr = estBad.body.conflicts.find((c) => c.id === 'invalid-seed' && c.severity === 'error');
      expect(seedErr, `expected invalid-seed error for ${String(badSeed)}`).toBeDefined();
      expect(seedErr?.autoFixPatch).toEqual({ seed: null });

      const startBadTop = await world.invokeTrainer('POST', '/start', {
        body: { ...buildStartTrainRequest(base), seed: badSeed },
      });
      expect(startBadTop.status, `expected 400 for top-level seed=${String(badSeed)}`).toBe(400);

      const startBadExtra = await world.invokeTrainer('POST', '/start', {
        body: {
          ...buildStartTrainRequest(base),
          extraConfig: { ...buildStartTrainRequest(base).extraConfig, seed: badSeed },
        },
      });
      expect(startBadExtra.status, `expected 400 for extraConfig.seed=${String(badSeed)}`).toBe(400);
    }
    expect(world.compute.acquireCalls).toBe(0);
  });

  it('rejects unsupported profile capabilities as errors in /estimate and 400 before acquire in /start instead of silently ignoring', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('cap_ds', [
      { name: 'c.png', content: createValidPngBuffer() },
      { name: 'c.txt', content: 'sks_cap' },
    ]);
    const ckptFile = path.join(world.rootDir, 'valid-resume.safetensors');
    fs.writeFileSync(ckptFile, makeMiniSafetensors({ fillByte: 0x12 }));

    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const sdxl = cat.body.profiles.find((p) => p.id === 'sdxl_illustrious')!;

    // Built-in SDXL has supportsTeCache: false -> enabling cacheTextEmbeddings must be error (NOT warning) and block /start
    const sdxlBadTe = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({ datasetId: 'cap_ds', hardware: 'L4' }),
        sdxl,
      ),
      cacheTextEmbeddings: true,
    };
    const estSdxlTe = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(sdxlBadTe),
    });
    expect(estSdxlTe.status).toBe(200);
    expect(estSdxlTe.body.conflicts.some((c) => c.id === 'unsupported-te-cache' && c.severity === 'error')).toBe(true);
    expect(estSdxlTe.body.autoFixPatch).toMatchObject({ cacheTextEmbeddings: false });
    const startSdxlTe = await world.invokeTrainer('POST', '/start', { body: buildStartTrainRequest(sdxlBadTe) });
    expect(startSdxlTe.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // Import a custom profile disabling all 5 capabilities
    const restrictedProfile: ModelProfile = {
      schemaVersion: 2,
      id: 'restricted-cap-model',
      name: 'Restricted Capability Model',
      family: 'dit_generic',
      engineAdapter: 'generic',
      tags: ['restricted'],
      isBuiltin: false,
      assets: [
        {
          role: 'transformer',
          sourceType: 'huggingface',
          repoOrUrl: 'example-org/restricted-model',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
        },
      ],
      vram: {
        baseModelGb: 10.0,
        quantizedModelGb: 10.0,
        teOffloadSavingGb: 0,
        perBatch1024Gb: 2.0,
        rank32OverheadGb: 0.4,
        minSupportedVramGb: 12,
        recommendedVramGb: 16,
      },
      capabilities: {
        supportsQuantize: false,
        quantizeModes: ['none'],
        supportsTeCache: false,
        supportsGradientCheckpointing: false,
        supportsMidSampling: false,
        supportsResume: false,
        supportedResolutions: [512, 768],
      },
      defaults: {
        steps: 800,
        learningRate: 0.0001,
        loraRank: 16,
        batchSize: 1,
        gradAccum: 2,
        resolution: 768,
        saveEvery: 200,
        optimizer: 'adamw8bit',
        scheduler: 'constant',
        dtype: 'bf16',
        quantizeMode: 'none',
        cacheTextEmbeddings: false,
        disableSampling: true,
        sampleEvery: 400,
      },
      advancedFields: [],
      conflictRules: [],
      estimatedSecPerStepL4: 3.0,
      outputFormat: 'safetensors',
    };

    const imp = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'stelaxis.engine-headless-lora', profile: restrictedProfile },
    });
    expect(imp.status).toBe(200);
    const imported = { ...imp.body.profile, engineId: 'stelaxis.engine-headless-lora' };

    const validRestricted = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'cap_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'restricted_ok',
        hardware: 'L4',
      }),
      imported,
      ['jobName'],
    );

    const unsupportedCases: Array<{
      label: string;
      state: typeof validRestricted;
      expectedConflictId: string;
      expectedFix: Record<string, unknown>;
    }> = [
      {
        label: 'supportsGradientCheckpointing=false with gradientCheckpointing=true',
        state: { ...validRestricted, gradientCheckpointing: true },
        expectedConflictId: 'unsupported-gradient-checkpointing',
        expectedFix: { gradientCheckpointing: false },
      },
      {
        label: 'supportsTeCache=false with cacheTextEmbeddings=true',
        state: { ...validRestricted, cacheTextEmbeddings: true },
        expectedConflictId: 'unsupported-te-cache',
        expectedFix: { cacheTextEmbeddings: false },
      },
      {
        label: 'supportsMidSampling=false with disableSampling=false',
        state: { ...validRestricted, disableSampling: false },
        expectedConflictId: 'unsupported-mid-sampling',
        expectedFix: { disableSampling: true },
      },
      {
        label: 'supportsResume=false with resumeCheckpointPath set',
        state: { ...validRestricted, resumeCheckpointPath: ckptFile },
        expectedConflictId: 'unsupported-resume',
        expectedFix: { resumeCheckpointPath: '' },
      },
      {
        label: 'supportsQuantize=false with quantizeTe=true',
        state: { ...validRestricted, extraConfig: { quantizeTe: true } },
        expectedConflictId: 'unsupported-quantize-te',
        expectedFix: { quantizeTe: false },
      },
    ];

    for (const tc of unsupportedCases) {
      const est = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
        body: buildEstimateRequest(tc.state),
      });
      expect(est.status, tc.label).toBe(200);
      expect(
        est.body.conflicts.some((c) => c.id === tc.expectedConflictId && c.severity === 'error'),
        `${tc.label} must report error ${tc.expectedConflictId}`,
      ).toBe(true);
      expect(est.body.autoFixPatch, tc.label).toMatchObject(tc.expectedFix);

      const start = await world.invokeTrainer('POST', '/start', {
        body: buildStartTrainRequest(tc.state),
      });
      expect(start.status, `${tc.label} must 400 before acquire`).toBe(400);

      // Applying the returned autoFixPatch clears the capability error cleanly
      const fixed = applyAutoFixPatch(tc.state, est.body.autoFixPatch);
      const estAfterFix = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
        body: buildEstimateRequest(fixed),
      });
      expect(estAfterFix.body.conflicts.filter((c) => c.severity === 'error'), `${tc.label} after fix`).toEqual([]);
    }
    expect(world.compute.acquireCalls).toBe(0);

    // VRAM overflow on a no-GC profile must NEVER suggest enabling gradientCheckpointing
    const overflowNoGc = { ...validRestricted, batchSize: 12 };
    const estOverflowNoGc = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(overflowNoGc),
    });
    expect(estOverflowNoGc.body.conflicts.some((c) => c.severity === 'error')).toBe(true);
    expect(estOverflowNoGc.body.autoFixPatch?.gradientCheckpointing).toBeUndefined();

    // Valid restricted config compiles cleanly with all unsupported capabilities off
    const startOk = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(validRestricted),
    });
    expect(startOk.status).toBe(200);
    const doneOk = await world.waitForRunTerminal(startOk.body.run.id);
    expect(doneOk.status).toBe('completed');
    const docOk = parseCompiledHeadlessYaml(findUploadedText(world, '/job_config.yaml'));
    expect(docOk.config.process[0]!.train.gradient_checkpointing).toBe(false);
    expect(docOk.config.process[0]!.train.cache_text_embeddings).toBe(false);
    expect(docOk.config.process[0]!.train.disable_sampling).toBe(true);
    expect(docOk.config.process[0]!.model.quantize).toBe(false);
    expect(docOk.config.process[0]!.model.qtype).toBe('none');
    expect(docOk.config.process[0]!.model.quantize_te).toBe(false);
  });

  it('preserves non-conflicting dirty fields (including seed: 0) while clearing unsupported capabilities on profile switch, and enforces live-hardware validation & G4/no-auto-stop guards on reuseSession', async () => {
    const world = await createRealPluginWorld({
      computeBehavior: {
        liveSessions: [
          { id: 'live-t4', name: 'live-t4-sess', providerId: 'mock.compute', hardware: 'T4', status: 'running', reused: true },
          { id: 'live-l4', name: 'live-l4-sess', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: true },
          {
            id: 'live-g4',
            name: 'live-g4-sess',
            providerId: 'mock.compute',
            hardware: 'L4',
            gpuName: 'NVIDIA RTX PRO 6000',
            status: 'running',
            reused: true,
          },
        ],
      },
    });
    world.createDatasetOnDisk('reuse_ds', [
      { name: 'r.png', content: createValidPngBuffer() },
      { name: 'r.txt', content: 'sks_reuse' },
    ]);

    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const restrictedProfile: ModelProfile = {
      ...structuredClone(anima),
      id: 'switch-target-restricted',
      name: 'Switch Target Restricted',
      isBuiltin: false,
      vram: {
        baseModelGb: 10,
        quantizedModelGb: 10,
        teOffloadSavingGb: 0,
        perBatch1024Gb: 2,
        rank32OverheadGb: 0.4,
        minSupportedVramGb: 12,
        recommendedVramGb: 16,
      },
      capabilities: {
        supportsQuantize: false,
        quantizeModes: ['none'],
        supportsTeCache: false,
        supportsGradientCheckpointing: false,
        supportsMidSampling: false,
        supportsResume: false,
        supportedResolutions: [512, 768],
      },
      defaults: {
        ...anima.defaults,
        resolution: 768,
        quantizeMode: 'none',
        cacheTextEmbeddings: false,
        disableSampling: true,
      },
      conflictRules: [],
    };
    const imp = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'stelaxis.engine-headless-lora', profile: restrictedProfile },
    });
    expect(imp.status).toBe(200);
    const targetProfile = { ...imp.body.profile, engineId: 'stelaxis.engine-headless-lora' };

    // 1. Switch profile from Anima to restricted target: keep non-conflicting dirty fields (incl. seed: 0), reset unsupported caps
    const dirtySet = new Set([
      'jobName', 'triggerWord', 'steps', 'seed', 'quantizeMode',
      'cacheTextEmbeddings', 'gradientCheckpointing', 'disableSampling', 'resumeCheckpointPath', 'resolution',
    ]);
    const animaDirtyState = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'reuse_ds',
          datasetProviderId: 'stelaxis.dataset-studio',
          jobName: 'keep_dirty_job',
          triggerWord: 'sks_dirty',
          hardware: 'L4',
        }),
        anima,
        ['jobName', 'triggerWord'],
      ),
      steps: 2400,
      seed: 0,
      quantizeMode: 'fp8',
      cacheTextEmbeddings: true,
      gradientCheckpointing: true,
      disableSampling: false,
      resumeCheckpointPath: path.join(world.rootDir, 'old.safetensors'),
      resolution: 1024,
    };

    const switched = applyProfileDefaultsRespectingDirty(animaDirtyState, targetProfile, dirtySet);
    pruneUnsupportedDirtyFields(dirtySet, targetProfile);
    expect(switched.profileId).toBe('switch-target-restricted');
    expect(switched.datasetId).toBe('reuse_ds');
    expect(switched.jobName).toBe('keep_dirty_job');
    expect(switched.triggerWord).toBe('sks_dirty');
    expect(switched.steps).toBe(2400);
    expect(switched.seed).toBe(0);
    expect(switched.quantizeMode).toBe('none');
    expect(switched.cacheTextEmbeddings).toBe(false);
    expect(switched.gradientCheckpointing).toBe(false);
    expect(switched.disableSampling).toBe(true);
    expect(switched.resumeCheckpointPath).toBe('');
    expect(switched.resolution).toBe(768);
    expect(dirtySet.has('steps')).toBe(true);
    expect(dirtySet.has('seed')).toBe(true);
    expect(dirtySet.has('gradientCheckpointing')).toBe(false);
    expect(dirtySet.has('cacheTextEmbeddings')).toBe(false);
    expect(dirtySet.has('disableSampling')).toBe(false);
    expect(dirtySet.has('resumeCheckpointPath')).toBe(false);

    const estSwitched = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
      body: buildEstimateRequest(switched),
    });
    expect(estSwitched.status).toBe(200);
    expect(estSwitched.body.conflicts.filter((c) => c.severity === 'error')).toEqual([]);

    // 2. reuseSession pointing to live T4 session even when caller requests A100 -> blocked 400 before acquire!
    const animaReuseT4 = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'reuse_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'reuse_t4_blocked',
        hardware: 'A100',
        reuseSession: 'live-t4-sess',
      }),
      anima,
      ['jobName'],
    );
    const startReuseT4 = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(animaReuseT4),
    });
    expect(startReuseT4.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);

    // 3. reuseSession pointing to live L4 session with seed: 0 & gradientCheckpointing: false -> succeeds, never auto-stops
    const animaReuseL4 = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'reuse_ds',
          datasetProviderId: 'stelaxis.dataset-studio',
          jobName: 'reuse_l4_ok',
          hardware: 'L4',
          reuseSession: 'live-l4-sess',
          autoStopOnFinish: true,
        }),
        anima,
        ['jobName'],
      ),
      seed: 0,
      gradientCheckpointing: false,
    };
    const reuseL4Req = buildStartTrainRequest(animaReuseL4);
    expect(reuseL4Req.reuseSession).toBe('live-l4-sess');
    expect(reuseL4Req.autoStopOnFinish).toBe(false);
    expect(reuseL4Req.seed).toBe(0);
    expect(reuseL4Req.gradientCheckpointing).toBe(false);

    const startReuseL4 = await world.invokeTrainer<{ ok: boolean; run: RunRecord; estimate: EstimateResponse }>('POST', '/start', {
      body: reuseL4Req,
    });
    expect(startReuseL4.status).toBe(200);
    expect(startReuseL4.body.run.autoStop).toBe(false);
    expect(startReuseL4.body.estimate.estimatedVramGb).toBe(17.3);
    const doneReuseL4 = await world.waitForRunTerminal(startReuseL4.body.run.id);
    expect(doneReuseL4.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);
    expect(world.compute.acquireRequests[0]?.reuseSession).toBe('live-l4-sess');
    expect(world.compute.releaseCalls).toBe(0);

    const reuseYaml = parseCompiledHeadlessYaml(findUploadedText(world, '/job_config.yaml'));
    const reuseScript = findUploadedText(world, '/_run_train.sh');
    expect(reuseYaml.config.process[0]!.train.seed).toBe(0);
    expect(reuseYaml.config.process[0]!.train.gradient_checkpointing).toBe(false);
    expect(reuseScript).toContain('export PYTHONHASHSEED=0');

    // 4. reuseSession hitting live G4 alias (NVIDIA RTX PRO 6000) with pre-launch install failure -> G4 NEVER released
    world.compute.resetCounters();
    world.compute.setBehavior({ failInstall: true });
    const g4AliasReq = {
      ...buildStartTrainRequest({ ...animaReuseL4, jobName: 'reuse_g4_alias', reuseSession: 'live-g4-sess' }),
      autoStopOnFinish: true,
    };
    const startG4Alias = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: g4AliasReq,
    });
    expect(startG4Alias.status).toBe(200);
    expect(startG4Alias.body.run.autoStop).toBe(false);
    const failedG4Alias = await world.waitForRunTerminal(startG4Alias.body.run.id);
    expect(failedG4Alias.status).toBe('failed');
    expect(world.compute.releaseCalls).toBe(0);
  });

  it('blocks split-brain extraConfig capability overrides, non-boolean/non-string quantization params, control-char string fields before acquire, and preserves non-finite numbers in serializeTrainJson', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('bypass_ds', [
      { name: 'b.png', content: createValidPngBuffer() },
      { name: 'b.txt', content: 'sks_bypass' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const noCapProfile: ModelProfile = {
      ...structuredClone(anima),
      id: 'audit-nocap-model',
      name: 'Audit NoCap Model',
      isBuiltin: false,
      vram: {
        baseModelGb: 10,
        quantizedModelGb: 10,
        teOffloadSavingGb: 0,
        perBatch1024Gb: 2,
        rank32OverheadGb: 0.4,
        minSupportedVramGb: 12,
        recommendedVramGb: 16,
      },
      capabilities: {
        supportsQuantize: false,
        quantizeModes: ['none'],
        supportsTeCache: false,
        supportsGradientCheckpointing: false,
        supportsMidSampling: false,
        supportsResume: false,
        supportedResolutions: [512, 768],
      },
      defaults: {
        ...anima.defaults,
        resolution: 768,
        quantizeMode: 'none',
        cacheTextEmbeddings: false,
        disableSampling: true,
      },
      conflictRules: [],
    };
    const imp = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'stelaxis.engine-headless-lora', profile: noCapProfile },
    });
    expect(imp.status).toBe(200);
    const restricted = { ...imp.body.profile, engineId: 'stelaxis.engine-headless-lora' };

    const validRestrictedReq = buildStartTrainRequest(
      applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'bypass_ds',
          datasetProviderId: 'stelaxis.dataset-studio',
          jobName: 'bypass_probe',
          hardware: 'L4',
        }),
        restricted,
        ['jobName'],
      ),
    );
    const validAnimaReq = buildStartTrainRequest(
      applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'bypass_ds',
          datasetProviderId: 'stelaxis.dataset-studio',
          jobName: 'bypass_anima',
          hardware: 'L4',
        }),
        anima,
        ['jobName'],
      ),
    );

    // 1. Split-brain bypass: conflicting or non-boolean extraConfig.{disableSampling, cacheTextEmbeddings} -> 400 before acquire
    for (const [label, body] of [
      ['extra disableSampling=false vs top true', { ...validRestrictedReq, disableSampling: true, extraConfig: { ...validRestrictedReq.extraConfig, disableSampling: false } }],
      ['extra cacheTextEmbeddings=true vs top false', { ...validRestrictedReq, cacheTextEmbeddings: false, extraConfig: { ...validRestrictedReq.extraConfig, cacheTextEmbeddings: true } }],
      ['extra cacheTextEmbeddings non-bool', { ...validRestrictedReq, cacheTextEmbeddings: false, extraConfig: { ...validRestrictedReq.extraConfig, cacheTextEmbeddings: 'bad' } }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await world.invokeTrainer('POST', '/start', { body });
      expect(res.status, label).toBe(400);
    }

    // 2. Invalid quantization types: non-boolean quantize, non-string/empty quantizeMode or qtype -> /estimate error & /start 400
    for (const [label, cfg] of [
      ['quantize string yes', { quantize: 'yes' }],
      ['quantize null', { quantize: null }],
      ['quantizeMode number', { quantizeMode: 123 }],
      ['qtype empty', { qtype: '' }],
      ['qtype number', { qtype: 456 }],
    ] as Array<[string, Record<string, unknown>]>) {
      const est = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
        body: { engineId: 'stelaxis.engine-headless-lora', profileId: 'anima', hardware: 'L4', config: cfg },
      });
      expect(est.status, label).toBe(200);
      expect(
        est.body.conflicts.some((c) => c.id === 'unsupported-quantize-mode' && c.severity === 'error'),
        `${label} must report unsupported-quantize-mode error`,
      ).toBe(true);
    }
    for (const [label, body] of [
      ['top quantizeMode=123', { ...validAnimaReq, quantizeMode: 123 }],
      ['top quantize=yes', { ...validAnimaReq, quantize: 'yes' }],
      ['extra quantize=yes', { ...validAnimaReq, extraConfig: { ...validAnimaReq.extraConfig, quantize: 'yes' } }],
      ['extra qtype empty', { ...validAnimaReq, extraConfig: { ...validAnimaReq.extraConfig, qtype: '' } }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await world.invokeTrainer('POST', '/start', { body });
      expect(res.status, label).toBe(400);
    }

    // 3. Control characters & non-string values in optimizer / scheduler / modelNameOrPath -> /estimate error & /start 400
    for (const [label, cfg, expectedId] of [
      ['optimizer NUL', { optimizer: 'adamw\u0000evil' }, 'invalid-optimizer'],
      ['optimizer non-string', { optimizer: 123 }, 'invalid-optimizer'],
      ['scheduler NUL', { scheduler: 'cosine\u0000evil' }, 'invalid-scheduler'],
      ['modelNameOrPath NUL', { modelNameOrPath: 'org/repo\u0000evil' }, 'invalid-model-path'],
      ['modelNameOrPath non-string', { modelNameOrPath: 999 }, 'invalid-model-path'],
    ] as Array<[string, Record<string, unknown>, string]>) {
      const est = await world.invokeTrainer<EstimateResponse>('POST', '/estimate', {
        body: { engineId: 'stelaxis.engine-headless-lora', profileId: 'anima', hardware: 'L4', config: cfg },
      });
      expect(est.status, label).toBe(200);
      expect(
        est.body.conflicts.some((c) => c.id === expectedId && c.severity === 'error'),
        `${label} must report ${expectedId}`,
      ).toBe(true);
    }
    for (const [label, body] of [
      ['top optimizer NUL', { ...validAnimaReq, optimizer: 'adamw\u0000evil' }],
      ['top scheduler NUL', { ...validAnimaReq, scheduler: 'cosine\u0000evil' }],
      ['top modelNameOrPath NUL', { ...validAnimaReq, modelNameOrPath: 'org/repo\u0000evil' }],
      ['extra optimizer NUL', { ...validAnimaReq, extraConfig: { ...validAnimaReq.extraConfig, optimizer: 'adamw\u0000evil' } }],
      ['extra scheduler NUL', { ...validAnimaReq, extraConfig: { ...validAnimaReq.extraConfig, scheduler: 'cosine\u0000evil' } }],
      ['extra modelNameOrPath NUL', { ...validAnimaReq, extraConfig: { ...validAnimaReq.extraConfig, modelNameOrPath: 'org/repo\u0000evil' } }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await world.invokeTrainer('POST', '/start', { body });
      expect(res.status, label).toBe(400);
    }
    expect(world.compute.acquireCalls).toBe(0);

    // 4. serializeTrainJson preserves NaN / Infinity as strings instead of silently turning them into null
    const serialized = JSON.parse(
      serializeTrainJson({ seed: Number.NaN, steps: Number.POSITIVE_INFINITY, okZero: 0 }),
    ) as Record<string, unknown>;
    expect(serialized).toEqual({ seed: 'NaN', steps: 'Infinity', okZero: 0 });

    // 5. Valid request with matching extraConfig strips disableSampling/cacheTextEmbeddings cleanly from compiled extraConfig
    const cleanStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        ...validRestrictedReq,
        extraConfig: {
          ...validRestrictedReq.extraConfig,
          disableSampling: true,
          cacheTextEmbeddings: false,
        },
      },
    });
    expect(cleanStart.status).toBe(200);
    const persistedExtra = cleanStart.body.run.config.extraConfig as Record<string, unknown>;
    expect('disableSampling' in persistedExtra).toBe(false);
    expect('cacheTextEmbeddings' in persistedExtra).toBe(false);
    const doneClean = await world.waitForRunTerminal(cleanStart.body.run.id);
    expect(doneClean.status).toBe('completed');
  });
});

describe('P09 regression: telemetry, 200-point cap, event deduplication, sample safety, graceful-stop, history & resume', () => {
  function makePollOutput(opts: {
    offset: number;
    size: number;
    alive: boolean;
    rc: number | null;
    chunk: string;
    partial?: boolean;
  }): ExecResult {
    return {
      ok: true,
      exitCode: 0,
      stdout: `STELAXIS_POLL:${JSON.stringify({ partial: false, ...opts })}`,
      stderr: '',
    };
  }

  function createRestrictedNoMidNoResumeProfile(base: ModelProfile, id: string): ModelProfile {
    return {
      ...structuredClone(base),
      id,
      name: `Restricted ${id}`,
      isBuiltin: false,
      vram: {
        baseModelGb: 10,
        quantizedModelGb: 10,
        teOffloadSavingGb: 0,
        perBatch1024Gb: 2,
        rank32OverheadGb: 0.4,
        minSupportedVramGb: 12,
        recommendedVramGb: 16,
      },
      capabilities: {
        supportsQuantize: false,
        quantizeModes: ['none'],
        supportsTeCache: false,
        supportsGradientCheckpointing: false,
        supportsMidSampling: false,
        supportsResume: false,
        supportedResolutions: [512, 768],
      },
      defaults: {
        ...base.defaults,
        resolution: 768,
        quantizeMode: 'none',
        cacheTextEmbeddings: false,
        disableSampling: true,
      },
      conflictRules: [],
    };
  }

  it('parses real engine-headless-lora and engine-custom-script telemetry with 200-point loss cap, vramUsedGb pass-through, event deduplication, failed/0-byte sample resilience, and strict reattach recovery', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('p09_tel_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_tel portrait' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;
    const customEngine = cat.body.engines.find((e) => e.id === 'stelaxis.engine-custom-script')!;
    const customRecipe = customEngine.recipes[0]!;

    // 1. Real engine-headless-lora: 260 steps -> capped at 200 (61..260), vramUsedGb pass-through,
    //    duplicate checkpoint & sample deduplicated, missing & 0-byte sample never crash or emit fake events.
    const validPng = createValidPngBuffer(512, 512);
    const headlessLines = [
      ...Array.from({ length: 260 }, (_, idx) => {
        const s = idx + 1;
        return `step ${s}/260 [00:10<00:00, 6.2s/it, lr: 1e-4, loss: ${(0.5 - idx * 0.001).toFixed(4)}, VRAM: 18.4GB]`;
      }),
      'Saved checkpoint /content/runs/r1/output/ckpt_0100.safetensors',
      'Saved checkpoint /content/runs/r1/output/ckpt_0100.safetensors',
      'Saved sample /content/runs/r1/output/sample_0100.png',
      'Saved sample /content/runs/r1/output/sample_0100.png',
      'Saved sample /content/runs/r1/output/missing_0150.png',
      'Saved sample /content/runs/r1/output/empty_0160.png',
    ].join('\n') + '\n';

    let headlessPolled = false;
    const sampleDownloads: string[] = [];
    world.compute.setBehavior({
      onExec: (_session, script) => {
        if (!script.includes('STELAXIS_POLL:')) return null;
        if (!headlessPolled) {
          headlessPolled = true;
          const bytes = Buffer.byteLength(headlessLines, 'utf8');
          return makePollOutput({ offset: bytes, size: bytes, alive: false, rc: 0, chunk: headlessLines });
        }
        return null;
      },
      onDownloadFile: async (_session, remotePath, localPath) => {
        sampleDownloads.push(remotePath);
        if (remotePath.includes('missing_0150.png')) {
          throw new Error('ENOENT: remote sample missing');
        }
        if (remotePath.includes('empty_0160.png')) {
          fs.writeFileSync(localPath, Buffer.alloc(0));
          return;
        }
        if (remotePath.toLowerCase().endsWith('.safetensors')) {
          fs.writeFileSync(localPath, makeMiniSafetensors({ fillByte: 0x31 }));
          return;
        }
        fs.writeFileSync(localPath, validPng);
      },
    });

    const headlessState = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'p09_tel_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'p09_headless_tel',
        triggerWord: 'sks_tel',
        hardware: 'L4',
      }),
      anima,
      ['jobName', 'triggerWord'],
    );
    world.clearEmittedEvents();
    const startHeadless = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(headlessState),
    });
    expect(startHeadless.status).toBe(200);
    const doneHeadless = await world.waitForRunTerminal(startHeadless.body.run.id);
    expect(doneHeadless.status).toBe('failed');
    expect(doneHeadless.metrics.autoStopped).toBe(false);
    expect(world.compute.releaseCalls).toBe(0);

    const hMetrics = doneHeadless.metrics as TrainerRunMetrics;
    expect(hMetrics.lossHistory?.length).toBe(200);
    expect(hMetrics.lossHistory?.[0]?.step).toBe(61);
    expect(hMetrics.lossHistory?.[199]?.step).toBe(260);
    expect(hMetrics.vramUsedGb).toBe(18.4);
    expect(hMetrics.gpuVramGb).toBe(22.5);
    expect(hMetrics.lr).toBeCloseTo(1e-4, 8);
    expect(hMetrics.speedText).toBe('6.2s/it');

    const ckptEvents = world.emittedEvents.filter(
      (e): e is Extract<StelaxisEvent, { type: 'train.checkpoint.saved' }> =>
        e.type === 'train.checkpoint.saved' && e.runId === doneHeadless.id,
    );
    expect(ckptEvents).toHaveLength(1);
    expect(ckptEvents[0]?.remotePath).toBe('/content/runs/r1/output/ckpt_0100.safetensors');
    expect(ckptEvents[0]?.syncedLocalPath).toBeTruthy();
    expect(fs.existsSync(ckptEvents[0]!.syncedLocalPath!)).toBe(true);

    const sampleEvents = world.emittedEvents.filter(
      (e): e is Extract<StelaxisEvent, { type: 'train.sample.ready' }> =>
        e.type === 'train.sample.ready' && e.runId === doneHeadless.id,
    );
    expect(sampleEvents).toHaveLength(1);
    expect(sampleEvents[0]?.previewUrl).toContain(`/runs/${encodeURIComponent(doneHeadless.id)}/samples/`);
    expect(doneHeadless.metrics.samples).toHaveLength(1);
    expect(sampleDownloads.filter((p) => p.includes('sample_0100.png'))).toHaveLength(1);

    // Ensure 0-byte temp file was cleaned up and not left in previews/<runId>
    const previewDir = path.join(world.trainerDataDir, 'previews', doneHeadless.id);
    const storedPreviewFiles = fs.readdirSync(previewDir);
    expect(storedPreviewFiles).toHaveLength(1);
    expect(storedPreviewFiles[0]).not.toContain('empty_0160');
    expect(storedPreviewFiles[0]).not.toContain('.tmp-');

    const deliveredEvents = world.emittedEvents.filter(
      (e): e is Extract<StelaxisEvent, { type: 'train.artifact.delivered' }> =>
        e.type === 'train.artifact.delivered' && e.runId === doneHeadless.id,
    );
    expect(deliveredEvents).toHaveLength(0);

    // 2. Real engine-custom-script: __STELAXIS_TELEMETRY__ JSONL + regex fallback + event dedupe
    world.compute.resetCounters();
    world.clearEmittedEvents();
    const customChunk = [
      `__STELAXIS_TELEMETRY__ ${JSON.stringify({ step: 10, totalSteps: 20, loss: 0.25, lr: 0.0002, vramUsedGb: 15.2, speedText: '3.1s/it', checkpointPath: '/content/custom/ckpt_10.safetensors', samplePath: '/content/custom/sample_10.png' })}`,
      `__STELAXIS_TELEMETRY__ ${JSON.stringify({ step: 10, totalSteps: 20, loss: 0.25, checkpointPath: '/content/custom/ckpt_10.safetensors', samplePath: '/content/custom/sample_10.png' })}`,
      'step 12/20 loss=0.19',
    ].join('\n') + '\n';
    let customPolled = false;
    world.compute.setBehavior({
      onExec: (_session, script) => {
        if (!script.includes('STELAXIS_POLL:')) return null;
        if (!customPolled) {
          customPolled = true;
          const runLog = JSON.parse(script.match(/^log_p = (".+")$/m)?.[1] ?? '""') as string;
          const chunk = customChunk.replaceAll('/content/custom/', path.posix.dirname(runLog) + '/output/');
          const bytes = Buffer.byteLength(chunk, 'utf8');
          return makePollOutput({ offset: bytes, size: bytes, alive: false, rc: 0, chunk });
        }
        return null;
      },
      onDownloadFile: async (_session, remotePath, localPath) => {
        if (remotePath.toLowerCase().endsWith('.safetensors')) {
          fs.writeFileSync(localPath, makeMiniSafetensors({ fillByte: 0x32 }));
          return;
        }
        fs.writeFileSync(localPath, validPng);
      },
      onDownloadDir: async (_session, _remoteDir, dir) => {
        fs.writeFileSync(path.join(dir, 'lora_final.safetensors'), makeExactSizeMiniSafetensors(128, 0x5a));
        fs.writeFileSync(path.join(dir, 'sample_10.png'), validPng);
        return { downloadedBytes: 128 + validPng.length, fileCount: 2 };
      },
    });
    const customState = applyRecipeDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'p09_tel_ds',
        datasetProviderId: 'stelaxis.dataset-studio',
        jobName: 'p09_custom_tel',
        triggerWord: 'sks_tel',
        hardware: 'L4',
      }),
      customRecipe,
      ['jobName', 'triggerWord'],
      { supportsOneStepSmoke: customEngine.supportsOneStepSmoke ?? false },
    );
    const startCustom = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(customState),
    });
    expect(startCustom.status).toBe(200);
    const doneCustom = await world.waitForRunTerminal(startCustom.body.run.id);
    expect(doneCustom.status).toBe('completed');
    const cMetrics = doneCustom.metrics as TrainerRunMetrics;
    expect(cMetrics.vramUsedGb).toBe(15.2);
    expect(cMetrics.step).toBe(12);
    expect(cMetrics.loss).toBe(0.19);
    expect(cMetrics.lossHistory?.map((p) => [p.step, p.loss])).toEqual([[10, 0.25], [12, 0.19]]);
    expect(
      world.emittedEvents.filter((e) => e.type === 'train.checkpoint.saved' && e.runId === doneCustom.id),
    ).toHaveLength(1);
    expect(
      world.emittedEvents.filter((e) => e.type === 'train.sample.ready' && e.runId === doneCustom.id),
    ).toHaveLength(1);

    // 3. Reattach handler preserves prior lossHistory AND enforces requireVerifiedRecovery (0-byte file -> failed, 0 release)
    world.compute.resetCounters();
    world.clearEmittedEvents();
    const reattachSession: ComputeSession = {
      id: 'sess-reattach', accountId:'acc-1',endpoint:'test-ep-sess-reattach',startedAt:'test-time-sess-reattach',
      name: 'live-reattach-l4',
      providerId: 'mock.compute',
      hardware: 'L4',
      status: 'running',
      reused: false,
    };
    const priorHistory = Array.from({ length: 50 }, (_, i) => ({ step: i + 1, loss: 0.4 - i * 0.002, ts: 1000 + i }));
    const interruptedRun = world.runs.createRun({
      id: 'run-reattach-zero-byte',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'reattach_zero_byte',
      status: 'running',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: reattachSession,
      remoteRunDir: '/content/runs/run-reattach-zero-byte',
      config: { jobName: 'reattach_zero_byte', profileId: 'anima', hardware: 'L4' },
      metrics: { step: 50, totalSteps: 100, loss: 0.302, lossHistory: priorHistory },
      autoStop: true,
    });
    const tailChunk = 'step 51/100 [00:05<00:04, 2.0s/it, loss: 0.295, VRAM: 16.1GB]\n';
    let reattachPolled = false;
    world.compute.setBehavior({
      liveSessions: [reattachSession],
      onExec: (_session, script) => {
        if (script.includes('test -f')) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        if (script.includes('STELAXIS_POLL:') && !reattachPolled) {
          reattachPolled = true;
          const bytes = Buffer.byteLength(tailChunk, 'utf8');
          return makePollOutput({ offset: bytes, size: bytes, alive: false, rc: 0, chunk: tailChunk });
        }
        return null;
      },
      onDownloadDir: async (_session, _remoteDir, localDir) => {
        fs.mkdirSync(localDir, { recursive: true });
        fs.writeFileSync(path.join(localDir, 'empty_ckpt.safetensors'), Buffer.alloc(0));
        return { downloadedBytes: 1024, fileCount: 1 };
      },
    });
    await world.triggerReattach(interruptedRun);
    const reattachDone = await world.waitForRunTerminal(interruptedRun.id);
    expect(reattachDone.status).toBe('failed');
    expect(reattachDone.metrics.autoStopped).toBe(false);
    expect(world.compute.releaseCalls).toBe(0);
    expect(reattachDone.metrics.lossHistory?.length).toBe(51);
    expect(reattachDone.metrics.lossHistory?.[0]?.step).toBe(1);
    expect(reattachDone.metrics.lossHistory?.[50]?.step).toBe(51);
    expect(
      world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered' && e.runId === interruptedRun.id),
    ).toHaveLength(0);
  });

  it('enforces POST /runs/:id/sample-now gates for engine, profile capabilities, running status, concurrency 409, and prompt validation', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('p09_sample_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_sample portrait' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;
    const customEngine = cat.body.engines.find((e) => e.id === 'stelaxis.engine-custom-script')!;
    const customRecipe = customEngine.recipes[0]!;

    // 1. Active running headless-lora (supportsMidSampling: true)
    const sampleGate: { release: (() => void) | null } = { release: null };
    let blockNextSampleExec = false;
    const samplePng = createValidPngBuffer(256, 256);
    world.compute.setBehavior({
      holdPollUntilAbort: true,
      onExec: async (_session, script) => {
        if (script.includes('STELAXIS_SAMPLE_REQUESTED')) {
          if (blockNextSampleExec) {
            blockNextSampleExec = false;
            await new Promise<void>((resolve) => { sampleGate.release = resolve; });
          }
          return {
            ok: true,
            exitCode: 0,
            stdout: '[+] STELAXIS_SAMPLE_REQUESTED\nSaved sample /content/runs/live/ondemand_001.png\n',
            stderr: '',
          };
        }
        return null;
      },
      onDownloadFile: async (_session, _remotePath, localPath) => {
        fs.writeFileSync(localPath, samplePng);
      },
    });

    const animaStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(
        applyProfileDefaultsRespectingDirty(
          createDefaultWizardState({
            datasetId: 'p09_sample_ds',
            datasetProviderId: 'stelaxis.dataset-studio',
            jobName: 'sample_now_ok',
            hardware: 'L4',
          }),
          anima,
          ['jobName'],
        ),
      ),
    });
    expect(animaStart.status).toBe(200);
    const liveRunId = animaStart.body.run.id;
    await world.compute.waitUntilPollStarted();

    // Invalid prompts rejected with 400
    for (const [label, body] of [
      ['non-object body', 'bad'],
      ['non-string prompt', { prompt: 42 }],
      ['newline control char', { prompt: 'hello\nworld' }],
      ['nul control char', { prompt: 'hello\x00world' }],
      ['ansi escape char', { prompt: 'hello\x1b[31mred' }],
      ['over 1000 chars', { prompt: 'a'.repeat(1001) }],
    ] as Array<[string, unknown]>) {
      const bad = await world.invokeTrainer('POST', '/runs/:id/sample-now', {
        params: { id: liveRunId },
        body,
      });
      expect(bad.status, `sample-now bad prompt [${label}]`).toBe(400);
    }

    // Concurrent double-click -> second call gets 409 immediately while first is in-flight
    blockNextSampleExec = true;
    const firstReq = world.invokeTrainer<{ ok: boolean; sample?: { localPreviewPath?: string }; previewUrl?: string }>(
      'POST',
      '/runs/:id/sample-now',
      { params: { id: liveRunId }, body: { prompt: 'sks_sample sunset lighting' } },
    );
    await new Promise((r) => setTimeout(r, 20));
    const dupReq = await world.invokeTrainer('POST', '/runs/:id/sample-now', {
      params: { id: liveRunId },
      body: { prompt: 'sks_sample duplicate click' },
    });
    expect(dupReq.status).toBe(409);
    sampleGate.release?.();
    const firstRes = await firstReq;
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.ok).toBe(true);
    expect(firstRes.body.previewUrl).toContain(`/runs/${encodeURIComponent(liveRunId)}/samples/`);

    // Cancel live run -> non-running status must return 409
    await world.invokeTrainer('POST', '/cancel', { body: { runId: liveRunId, stopSession: false } });
    await world.waitForRunTerminal(liveRunId);
    const afterTerminal = await world.invokeTrainer('POST', '/runs/:id/sample-now', {
      params: { id: liveRunId },
      body: { prompt: 'after stop' },
    });
    expect(afterTerminal.status).toBe(409);

    // 2. engine-custom-script (does not implement buildOnDemandSampleScript) -> 400
    world.compute.resetCounters();
    world.compute.setBehavior({ holdPollUntilAbort: true, onExec: undefined });
    const customStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(
        applyRecipeDefaultsRespectingDirty(
          createDefaultWizardState({
            datasetId: 'p09_sample_ds',
            datasetProviderId: 'stelaxis.dataset-studio',
            jobName: 'sample_now_custom',
            hardware: 'L4',
          }),
          customRecipe,
          ['jobName'],
          { supportsOneStepSmoke: customEngine.supportsOneStepSmoke ?? false },
        ),
      ),
    });
    expect(customStart.status).toBe(200);
    await world.compute.waitUntilPollStarted();
    const customSampleRes = await world.invokeTrainer('POST', '/runs/:id/sample-now', {
      params: { id: customStart.body.run.id },
      body: { prompt: 'test' },
    });
    expect(customSampleRes.status).toBe(400);
    await world.invokeTrainer('POST', '/cancel', { body: { runId: customStart.body.run.id, stopSession: false } });
    await world.waitForRunTerminal(customStart.body.run.id);

    // 3. Profile with supportsMidSampling: false on engine-headless-lora -> 400
    const restricted = createRestrictedNoMidNoResumeProfile(anima, 'p09-no-midsample');
    const imp = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'stelaxis.engine-headless-lora', profile: restricted },
    });
    expect(imp.status).toBe(200);
    world.compute.resetCounters();
    world.compute.setBehavior({ holdPollUntilAbort: true });
    const restrictedStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(
        applyProfileDefaultsRespectingDirty(
          createDefaultWizardState({
            datasetId: 'p09_sample_ds',
            datasetProviderId: 'stelaxis.dataset-studio',
            jobName: 'sample_now_disabled_cap',
            hardware: 'L4',
          }),
          { ...imp.body.profile, engineId: 'stelaxis.engine-headless-lora' },
          ['jobName'],
        ),
      ),
    });
    expect(restrictedStart.status).toBe(200);
    await world.compute.waitUntilPollStarted();
    const restrictedSampleRes = await world.invokeTrainer('POST', '/runs/:id/sample-now', {
      params: { id: restrictedStart.body.run.id },
      body: { prompt: 'blocked by profile' },
    });
    expect(restrictedSampleRes.status).toBe(400);
    await world.invokeTrainer('POST', '/cancel', { body: { runId: restrictedStart.body.run.id, stopSession: false } });
    await world.waitForRunTerminal(restrictedStart.body.run.id);
  });

  it('secures GET /runs/:id/samples/:file against traversal, encoded traversal, symlink/junction escape, cross-run access, XSS extensions, and missing/0-byte files', async () => {
    const world = await createRealPluginWorld();
    const runA = world.runs.createRun({
      id: 'run-sample-a',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'sample_a',
      status: 'running',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: {},
      metrics: {},
      autoStop: false,
    });
    const runB = world.runs.createRun({
      id: 'run-sample-b',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'sample_b',
      status: 'running',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: {},
      metrics: {},
      autoStop: false,
    });
    const runJunction = world.runs.createRun({
      id: 'run-sample-junction',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'sample_junction',
      status: 'running',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: {},
      metrics: {},
      autoStop: false,
    });
    const foreignRun = world.runs.createRun({
      id: 'run-comfy-foreign',
      pluginId: 'stelaxis.workload-comfyui',
      kind: 'comfyui',
      title: 'foreign',
      status: 'running',
      providerId: 'mock.compute',
      session: null,
      config: {},
      metrics: {},
      autoStop: false,
    });

    const previewsRoot = path.join(world.trainerDataDir, 'previews');
    const dirA = path.join(previewsRoot, runA.id);
    const dirForeign = path.join(previewsRoot, foreignRun.id);
    const outsideDir = path.join(world.rootDir, 'outside-secret');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirForeign, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const pngBuf = createValidPngBuffer(128, 128);
    const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const webpBuf = Buffer.from('RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00\x00\x00\x00\x00', 'binary');
    fs.writeFileSync(path.join(dirA, 'step100.png'), pngBuf);
    fs.writeFileSync(path.join(dirA, 'step200.jpg'), jpgBuf);
    fs.writeFileSync(path.join(dirA, 'step300.webp'), webpBuf);
    fs.writeFileSync(path.join(dirA, 'zero.png'), Buffer.alloc(0));
    fs.writeFileSync(path.join(dirA, 'xss.svg'), '<svg onload="alert(1)"/>', 'utf8');
    fs.writeFileSync(path.join(dirA, 'page.html'), '<html>bad</html>', 'utf8');
    fs.writeFileSync(path.join(dirA, 'note.txt'), 'plain text', 'utf8');
    fs.writeFileSync(path.join(dirForeign, 'secret.png'), pngBuf);
    fs.writeFileSync(path.join(outsideDir, 'escaped.png'), pngBuf);

    // 1. Valid .png / .jpg / .webp return 200 with exact Buffer, Content-Type & nosniff
    for (const [file, expectedMime, expectedBuf] of [
      ['step100.png', 'image/png', pngBuf],
      ['step200.jpg', 'image/jpeg', jpgBuf],
      ['step300.webp', 'image/webp', webpBuf],
    ] as const) {
      const ok = await world.invokeTrainer<Buffer>('GET', '/runs/:id/samples/:file', {
        params: { id: runA.id, file },
      });
      expect(ok.status, file).toBe(200);
      expect(Buffer.isBuffer(ok.body), file).toBe(true);
      expect(ok.body.equals(expectedBuf), file).toBe(true);
      expect(ok.headers['Content-Type']).toBe(expectedMime);
      expect(ok.headers['X-Content-Type-Options']).toBe('nosniff');
    }

    // 2. Missing & 0-byte files -> 404
    expect((await world.invokeTrainer('GET', '/runs/:id/samples/:file', { params: { id: runA.id, file: 'missing.png' } })).status).toBe(404);
    expect((await world.invokeTrainer('GET', '/runs/:id/samples/:file', { params: { id: runA.id, file: 'zero.png' } })).status).toBe(404);

    // 3. Path traversal, encoded traversal, backslashes, multi-segment, control chars, non-image XSS extensions -> 400
    for (const badFile of [
      '../outside-secret/escaped.png',
      '..\\outside-secret\\escaped.png',
      '%2e%2e/escaped.png',
      '%2e%2e%2fescaped.png',
      '%252e%252e/escaped.png',
      'sub/step100.png',
      'sub\\step100.png',
      'step100.png\x00.jpg',
      '.hidden.png',
      'xss.svg',
      'page.html',
      'note.txt',
      'script.js',
    ]) {
      const res = await world.invokeTrainer('GET', '/runs/:id/samples/:file', {
        params: { id: runA.id, file: badFile },
      });
      expect(res.status, `blocked bad file [${badFile}]`).toBe(400);
    }

    // 4. Symlink / Windows Junction escape -> 403
    const junctionRunDir = path.join(previewsRoot, runJunction.id);
    fs.symlinkSync(outsideDir, junctionRunDir, 'junction');
    const junctionRes = await world.invokeTrainer('GET', '/runs/:id/samples/:file', {
      params: { id: runJunction.id, file: 'escaped.png' },
    });
    expect(junctionRes.status).toBe(403);

    const fileLinkPath = path.join(dirA, 'link_escape.png');
    let createdFileSymlink = false;
    try {
      fs.symlinkSync(path.join(outsideDir, 'escaped.png'), fileLinkPath, 'file');
      createdFileSymlink = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks; junction above is always tested.
    }
    if (createdFileSymlink) {
      const linkRes = await world.invokeTrainer('GET', '/runs/:id/samples/:file', {
        params: { id: runA.id, file: 'link_escape.png' },
      });
      expect(linkRes.status).toBe(403);
    }

    // 5. Cross-run, cross-plugin & bad runId access blocked
    expect((await world.invokeTrainer('GET', '/runs/:id/samples/:file', { params: { id: runB.id, file: 'step100.png' } })).status).toBe(404);
    expect((await world.invokeTrainer('GET', '/runs/:id/samples/:file', { params: { id: foreignRun.id, file: 'secret.png' } })).status).toBe(404);
    expect((await world.invokeTrainer('GET', '/runs/:id/samples/:file', { params: { id: '../run-sample-a', file: 'step100.png' } })).status).toBe(400);
  });

  it('executes graceful-stop normal path with ignoreCancel=true, verified recovery, train.artifact.delivered, and strict G4 / RTX PRO 6000 / reused session protection', async () => {
    const world = await createRealPluginWorld({
      computeBehavior: {
        liveSessions: [
          {
            id: 'sess-rtx6000',
            name: 'live-rtx-pro-6000',
            providerId: 'mock.compute',
            hardware: 'L4',
            gpuName: 'NVIDIA RTX PRO 6000',
            status: 'running',
            reused: true,
          },
          {
            id: 'sess-reused-l4',
            name: 'live-reused-l4',
            providerId: 'mock.compute',
            hardware: 'L4',
            status: 'running',
            reused: true,
          },
        ],
      },
    });
    world.createDatasetOnDisk('p09_gstop_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_gs' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const runGracefulNormalCase = async (opts: {
      jobName: string;
      hardware: 'L4' | 'G4';
      reuseSession?: string;
      expectedReleaseCalls: number;
      expectedAutoStopped: boolean;
    }) => {
      world.compute.resetCounters();
      world.clearEmittedEvents();
      let gracefulTriggered = false;
      let releasePollWait: (() => void) | null = null;

      world.compute.setBehavior({
        onExec: async (_session, script, execOpts) => {
          if (script.includes('.stelaxis_graceful_stop')) {
            expect(execOpts?.ignoreCancel).toBe(true);
            expect(execOpts?.timeoutMs).toBe(120_000);
            gracefulTriggered = true;
            releasePollWait?.();
            return { ok: true, exitCode: 0, stdout: 'saved ckpt', stderr: '' };
          }
          if (script.includes('STELAXIS_POLL:')) {
            if (!gracefulTriggered) {
              const line = 'step 40/200 [00:10<00:40, 2.0s/it, loss: 0.123, VRAM: 17.5GB]\n';
              const bytes = Buffer.byteLength(line, 'utf8');
              if (!releasePollWait) {
                return makePollOutput({ offset: bytes, size: bytes, alive: true, rc: null, chunk: line });
              }
              await new Promise<void>((resolve) => {
                releasePollWait = resolve;
                execOpts?.signal?.addEventListener('abort', () => resolve(), { once: true });
              });
            }
            const exitLine = 'step 50/200 [00:12<00:36, 2.0s/it, loss: 0.111]\n';
            return makePollOutput({ offset: 256, size: 256, alive: false, rc: 0, chunk: exitLine });
          }
          return null;
        },
        onDownloadDir: async (_session, _remoteDir, localDir) => {
          fs.mkdirSync(localDir, { recursive: true });
          fs.writeFileSync(path.join(localDir, 'step_0050.safetensors'), makeExactSizeMiniSafetensors(256, 0x42));
          return { downloadedBytes: 256, fileCount: 1 };
        },
      });

      const state = applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'p09_gstop_ds',
          datasetProviderId: 'stelaxis.dataset-studio',
          jobName: opts.jobName,
          hardware: opts.hardware,
          reuseSession: opts.reuseSession ?? '',
          autoStopOnFinish: true,
        }),
        anima,
        ['jobName'],
      );
      const started = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
        body: { ...buildStartTrainRequest(state), autoStopOnFinish: true },
      });
      expect(started.status).toBe(200);
      await world.compute.waitUntilPollStarted();
      const gsRes = await world.invokeTrainer<{ ok: boolean; gracefulStopRequested: boolean }>(
        'POST',
        '/runs/:id/graceful-stop',
        { params: { id: started.body.run.id } },
      );
      expect(gsRes.status, opts.jobName).toBe(200);
      expect(gsRes.body.gracefulStopRequested).toBe(true);

      const done = await world.waitForRunTerminal(started.body.run.id);
      expect(done.status, opts.jobName).toBe('completed');
      expect(done.metrics.autoStopped, opts.jobName).toBe(opts.expectedAutoStopped);
      expect(world.compute.releaseCalls, opts.jobName).toBe(opts.expectedReleaseCalls);
      const delivered = world.emittedEvents.filter(
        (e): e is Extract<StelaxisEvent, { type: 'train.artifact.delivered' }> =>
          e.type === 'train.artifact.delivered' && e.runId === done.id,
      );
      expect(delivered, opts.jobName).toHaveLength(1);
      expect(delivered[0]?.loraFiles).toEqual([
        `${path.basename(done.metrics.localOutputPath!)}/step_0050.safetensors`,
      ]);
    };

    await runGracefulNormalCase({ jobName: 'gs_l4_new', hardware: 'L4', expectedReleaseCalls: 1, expectedAutoStopped: true });
    await runGracefulNormalCase({ jobName: 'gs_g4_protected', hardware: 'G4', expectedReleaseCalls: 0, expectedAutoStopped: false });
    await runGracefulNormalCase({
      jobName: 'gs_rtx6000_alias',
      hardware: 'L4',
      reuseSession: 'live-rtx-pro-6000',
      expectedReleaseCalls: 0,
      expectedAutoStopped: false,
    });
    await runGracefulNormalCase({
      jobName: 'gs_reused_l4',
      hardware: 'L4',
      reuseSession: 'live-reused-l4',
      expectedReleaseCalls: 0,
      expectedAutoStopped: false,
    });
  });

  it('never releases GPU or falsely reports completed across graceful-stop failure modes and races, and protects G4/reused sessions on force cancel with kill -TERM ignoreCancel=true', async () => {
    const world = await createRealPluginWorld({
      computeBehavior: {
        liveSessions: [
          {
            id: 'sess-cancel-rtx6000',
            name: 'cancel-rtx-pro-6000',
            providerId: 'mock.compute',
            hardware: 'L4',
            gpuName: 'NVIDIA RTX PRO 6000',
            status: 'running',
            reused: true,
          },
          {
            id: 'sess-cancel-reused',
            name: 'cancel-reused-l4',
            providerId: 'mock.compute',
            hardware: 'L4',
            status: 'running',
            reused: true,
          },
        ],
      },
    });
    world.createDatasetOnDisk('p09_gs_fail_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_gsf' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const startLiveL4Run = async (jobName: string): Promise<string> => {
      const res = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
        body: buildStartTrainRequest(
          applyProfileDefaultsRespectingDirty(
            createDefaultWizardState({
              datasetId: 'p09_gs_fail_ds',
              datasetProviderId: 'stelaxis.dataset-studio',
              jobName,
              hardware: 'L4',
              autoStopOnFinish: true,
            }),
            anima,
            ['jobName'],
          ),
        ),
      });
      expect(res.status).toBe(200);
      await world.compute.waitUntilPollStarted();
      return res.body.run.id;
    };

    // 0. Engine lacking buildGracefulStopScript -> 400 without releasing GPU or degrading to blind stop
    world.compute.resetCounters();
    world.compute.setBehavior({ holdPollUntilAbort: true, onExec: undefined });
    const noGsEngineDisp = world.registry.registerTrainingEngine({
      id: 'mock.engine-no-graceful',
      displayName: 'Engine Without Graceful Stop',
      description: 'Test engine lacking buildGracefulStopScript',
      getVersionInfo: async () => ({ pinnedRef: 'v1', mode: 'custom' }),
      listRecipes: async () => [
        {
          id: 'no-gs-recipe',
          engineId: 'mock.engine-no-graceful',
          name: 'No Graceful Recipe',
          modelArch: 'custom',
          description: 'test',
          recommendedGpu: 'L4',
          minVramGb: 12,
          estimatedSecPerStepL4: 2.0,
          schemaVersion: 1,
          isBuiltin: true,
          defaultConfig: { steps: 100, learningRate: 0.0001, loraRank: 16, batchSize: 1, gradAccum: 1, saveEvery: 50, resolution: 512, disableSampling: true, cacheTextEmbeddings: false },
          advancedFields: [],
          warnings: [],
        },
      ],
      importRecipe: async (r) => r,
      buildInstallScript: () => 'echo ok',
      buildJobFiles: () => [],
      buildLaunchScript: () => 'echo train',
      parseLogLine: () => null,
    });
    const noGsStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(
        createDefaultWizardState({
          engineId: 'mock.engine-no-graceful',
          recipeId: 'no-gs-recipe',
          profileId: 'no-gs-recipe',
          datasetId: 'p09_gs_fail_ds',
          datasetProviderId: 'stelaxis.dataset-studio',
          jobName: 'gs_unsupported_engine',
          hardware: 'L4',
          quantizeMode: 'none',
          resolution: 512,
          enableSmokeTest: false,
        }),
      ),
    });
    expect(noGsStart.status).toBe(200);
    await world.compute.waitUntilPollStarted();
    const noGsRes = await world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: noGsStart.body.run.id } });
    expect(noGsRes.status).toBe(400);
    expect(world.compute.releaseCalls).toBe(0);
    expect(world.runs.getRun(noGsStart.body.run.id)?.status).toBe('running');
    await world.invokeTrainer('POST', '/cancel', { body: { runId: noGsStart.body.run.id, stopSession: false } });
    await world.waitForRunTerminal(noGsStart.body.run.id);
    noGsEngineDisp.dispose();

    // 1. Timeout on graceful-stop script -> 504, status: 'failed', releaseCalls === 0, 0 artifact.delivered
    world.compute.resetCounters();
    world.clearEmittedEvents();
    world.compute.setBehavior({
      holdPollUntilAbort: true,
      onExec: async (_session, script) => {
        if (script.includes('.stelaxis_graceful_stop')) {
          const err = new Error('graceful stop timed out');
          err.name = 'TimeoutError';
          throw err;
        }
        return null;
      },
    });
    const runTimeout = await startLiveL4Run('gs_timeout');
    const resTimeout = await world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: runTimeout } });
    expect(resTimeout.status).toBe(504);
    const doneTimeout = await world.waitForRunTerminal(runTimeout);
    expect(doneTimeout.status).toBe('failed');
    expect(doneTimeout.metrics.autoStopped).toBe(false);
    expect(world.compute.releaseCalls).toBe(0);
    expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered' && e.runId === runTimeout)).toHaveLength(0);

    // 2. Non-zero exit on graceful-stop script -> 502, status: 'failed', releaseCalls === 0
    world.compute.resetCounters();
    world.clearEmittedEvents();
    world.compute.setBehavior({
      holdPollUntilAbort: true,
      onExec: async (_session, script) => {
        if (script.includes('.stelaxis_graceful_stop')) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'disk full', error: 'disk full' };
        }
        return null;
      },
    });
    const runExit1 = await startLiveL4Run('gs_exit1');
    const resExit1 = await world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: runExit1 } });
    expect(resExit1.status).toBe(502);
    const doneExit1 = await world.waitForRunTerminal(runExit1);
    expect(doneExit1.status).toBe('failed');
    expect(doneExit1.metrics.autoStopped).toBe(false);
    expect(world.compute.releaseCalls).toBe(0);

    // 3. Graceful-stop script succeeds, recovery throws downloadError -> failed, releaseCalls === 0
    world.compute.resetCounters();
    world.clearEmittedEvents();
    let gs3Done = false;
    world.compute.setBehavior({
      holdPollUntilAbort: false,
      downloadError: 'network reset during recovery',
      onExec: async (_session, script) => {
        if (script.includes('.stelaxis_graceful_stop')) {
          gs3Done = true;
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        }
        if (script.includes('STELAXIS_POLL:')) {
          return gs3Done
            ? makePollOutput({ offset: 32, size: 32, alive: false, rc: 0, chunk: 'step 10/100 loss=0.2\n' })
            : makePollOutput({ offset: 0, size: 0, alive: true, rc: null, chunk: '' });
        }
        return null;
      },
    });
    const runDlErr = await startLiveL4Run('gs_dl_err');
    const resDlErr = await world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: runDlErr } });
    expect(resDlErr.status).toBe(200);
    const doneDlErr = await world.waitForRunTerminal(runDlErr);
    expect(doneDlErr.status).toBe('failed');
    expect(doneDlErr.metrics.autoStopped).toBe(false);
    expect(world.compute.releaseCalls).toBe(0);
    expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered' && e.runId === runDlErr)).toHaveLength(0);

    // 4. Graceful-stop script succeeds, remote returns ONLY 0-byte empty weight -> failed, releaseCalls === 0
    world.compute.resetCounters();
    world.clearEmittedEvents();
    let gs4Done = false;
    world.compute.setBehavior({
      downloadError: undefined,
      onExec: async (_session, script) => {
        if (script.includes('.stelaxis_graceful_stop')) {
          gs4Done = true;
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        }
        if (script.includes('STELAXIS_POLL:')) {
          return gs4Done
            ? makePollOutput({ offset: 32, size: 32, alive: false, rc: 0, chunk: 'step 10/100 loss=0.2\n' })
            : makePollOutput({ offset: 0, size: 0, alive: true, rc: null, chunk: '' });
        }
        return null;
      },
      onDownloadDir: async (_session, _remoteDir, localDir) => {
        fs.mkdirSync(localDir, { recursive: true });
        fs.writeFileSync(path.join(localDir, 'corrupt_empty.safetensors'), Buffer.alloc(0));
        return { downloadedBytes: 512, fileCount: 1 };
      },
    });
    const runEmptyWt = await startLiveL4Run('gs_empty_wt');
    const resEmptyWt = await world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: runEmptyWt } });
    expect(resEmptyWt.status).toBe(200);
    const doneEmptyWt = await world.waitForRunTerminal(runEmptyWt);
    expect(doneEmptyWt.status).toBe('failed');
    expect(doneEmptyWt.metrics.autoStopped).toBe(false);
    expect(world.compute.releaseCalls).toBe(0);
    expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered' && e.runId === runEmptyWt)).toHaveLength(0);

    // 5. Duplicate concurrent graceful-stop click & concurrent cancel while in-flight -> 409, no spurious release
    world.compute.resetCounters();
    const gsGate: { release: (() => void) | null } = { release: null };
    let gs5Done = false;
    world.compute.setBehavior({
      onDownloadDir: async (_session, _remoteDir, localDir) => {
        fs.mkdirSync(localDir, { recursive: true });
        fs.writeFileSync(path.join(localDir, 'ok_ckpt.safetensors'), makeMiniSafetensors({ fillByte: 0x33 }));
        return { downloadedBytes: 96, fileCount: 1 };
      },
      onExec: async (_session, script) => {
        if (script.includes('.stelaxis_graceful_stop')) {
          await new Promise<void>((resolve) => { gsGate.release = resolve; });
          gs5Done = true;
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        }
        if (script.includes('STELAXIS_POLL:')) {
          return gs5Done
            ? makePollOutput({ offset: 32, size: 32, alive: false, rc: 0, chunk: 'step 15/100 loss=0.18\n' })
            : makePollOutput({ offset: 0, size: 0, alive: true, rc: null, chunk: '' });
        }
        return null;
      },
    });
    const runRace = await startLiveL4Run('gs_race');
    const firstGs = world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: runRace } });
    await new Promise((r) => setTimeout(r, 20));
    const dupGs = await world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: runRace } });
    const cancelDuringGs = await world.invokeTrainer('POST', '/cancel', { body: { runId: runRace, stopSession: true } });
    expect(dupGs.status).toBe(409);
    expect(cancelDuringGs.status).toBe(409);
    expect(world.compute.releaseCalls).toBe(0);
    gsGate.release?.();
    expect((await firstGs).status).toBe(200);
    expect((await world.waitForRunTerminal(runRace)).status).toBe('completed');

    // 6. Force stop on G4 / RTX PRO 6000 & reused session with stopSession: true -> kill -TERM ignoreCancel:true, releaseCalls === 0
    for (const [jobName, hardware, reuseSession, expectedReason] of [
      ['cancel_g4_direct', 'G4', '', 'protected_gpu'],
      ['cancel_rtx6000', 'L4', 'cancel-rtx-pro-6000', 'protected_gpu'],
      ['cancel_reused_l4', 'L4', 'cancel-reused-l4', 'reused_session'],
    ] as const) {
      world.compute.resetCounters();
      world.compute.setBehavior({ holdPollUntilAbort: true, onExec: undefined, onDownloadDir: undefined });
      const st = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
        body: buildStartTrainRequest(
          applyProfileDefaultsRespectingDirty(
            createDefaultWizardState({
              datasetId: 'p09_gs_fail_ds',
              datasetProviderId: 'stelaxis.dataset-studio',
              jobName,
              hardware,
              reuseSession,
            }),
            anima,
            ['jobName'],
          ),
        ),
      });
      expect(st.status, jobName).toBe(200);
      await world.compute.waitUntilPollStarted();
      const cancelRes = await world.invokeTrainer<{
        ok: boolean;
        stopSessionRequested: boolean;
        sessionProtected: boolean;
        protectedReason?: string;
      }>('POST', '/cancel', { body: { runId: st.body.run.id, stopSession: true } });
      expect(cancelRes.status, jobName).toBe(200);
      expect(cancelRes.body.stopSessionRequested, jobName).toBe(false);
      expect(cancelRes.body.sessionProtected, jobName).toBe(true);
      expect(cancelRes.body.protectedReason, jobName).toBe(expectedReason);
      const stopped = await world.waitForRunTerminal(st.body.run.id);
      expect(stopped.status, jobName).toBe('stopped');
      expect(stopped.metrics.autoStopped, jobName).toBe(false);
      expect(world.compute.releaseCalls, jobName).toBe(0);
      expect(world.compute.execCalls.some((c) => c.script.includes('kill -TERM') && c.opts?.ignoreCancel === true), jobName).toBe(true);
    }
  });

  it('lists history, selects latest valid non-empty checkpoint skipping 0-byte & symlink escape, blocks unsupported/empty resume, and preserves seed: 0 and explicit false toggles', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('p09_hist_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_hist' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    // 1. Run with seed: 0, gradientCheckpointing: false, cacheTextEmbeddings: false, disableSampling: false
    const histState = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'p09_hist_ds',
          datasetProviderId: 'stelaxis.dataset-studio',
          jobName: 'hist_fidelity_job',
          triggerWord: 'sks_hist',
          hardware: 'L4',
        }),
        anima,
        ['jobName', 'triggerWord'],
      ),
      steps: 1400,
      loraRank: 32,
      seed: 0,
      quantizeMode: 'fp8',
      gradientCheckpointing: false,
      cacheTextEmbeddings: false,
      disableSampling: false,
      sampleEvery: 200,
      samplePrompts: ['sks_hist neon rain'],
      extraConfig: { noiseScheduler: 'ddpm', quantizeTe: false },
    };
    const started = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(histState),
    });
    expect(started.status).toBe(200);
    const done = await world.waitForRunTerminal(started.body.run.id);
    expect(done.status).toBe('completed');
    const outDir = done.metrics.localOutputPath!;
    expect(outDir).toBeTruthy();

    // Populate older non-empty, newer non-empty, newest 0-byte, and outside junction checkpoint
    fs.rmSync(path.join(outDir, 'lora_final.safetensors'), { force: true });
    const ckpt100 = path.join(outDir, 'step_0100.safetensors');
    const ckpt200 = path.join(outDir, 'step_0200.safetensors');
    const ckpt300Empty = path.join(outDir, 'step_0300.safetensors');
    const outsideCkptDir = path.join(world.rootDir, 'escaped-ckpts');
    fs.mkdirSync(outsideCkptDir, { recursive: true });
    fs.writeFileSync(path.join(outsideCkptDir, 'step_0999.safetensors'), makeExactSizeMiniSafetensors(512, 0x77));
    fs.symlinkSync(outsideCkptDir, path.join(outDir, 'escaped_sub'), 'junction');

    fs.writeFileSync(ckpt100, makeExactSizeMiniSafetensors(128, 0x11));
    fs.writeFileSync(ckpt200, makeExactSizeMiniSafetensors(256, 0x22));
    fs.writeFileSync(ckpt300Empty, Buffer.alloc(0));
    const tOld = new Date(Date.now() - 30_000);
    const tMid = new Date(Date.now() - 10_000);
    const tNew = new Date(Date.now() - 1_000);
    fs.utimesSync(ckpt100, tOld, tOld);
    fs.utimesSync(ckpt200, tMid, tMid);
    fs.utimesSync(ckpt300Empty, tNew, tNew);
    fs.utimesSync(path.join(outsideCkptDir, 'step_0999.safetensors'), new Date(), new Date());

    // GET /runs/history selects step_0200.safetensors (skips 0-byte step_0300 and junction step_0999)
    const histRes = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
    expect(histRes.status).toBe(200);
    const item = histRes.body.runs.find((r) => r.id === done.id);
    expect(item).toBeDefined();
    expect(item?.canResume).toBe(true);
    expect(item?.supportsResume).toBe(true);
    expect(item?.supportsMidSampling).toBe(true);
    expect(item?.supportsGracefulStop).toBe(true);
    expect(item?.latestCheckpoint?.fileName).toBe('step_0200.safetensors');
    expect(item?.latestCheckpoint?.sizeBytes).toBe(256);

    // POST /runs/:id/resume selects step_0200.safetensors and preserves seed: 0 + all explicit false switches
    const resumeRes = await world.invokeTrainer<{
      ok: boolean;
      mode: string;
      resumeCheckpointPath: string;
      wizardPatch: RunWizardPatch;
    }>('POST', '/runs/:id/resume', { params: { id: done.id } });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.mode).toBe('resume');
    expect(path.basename(resumeRes.body.resumeCheckpointPath)).toBe('step_0200.safetensors');
    expect(resumeRes.body.wizardPatch.resumeCheckpointPath).toBe(resumeRes.body.resumeCheckpointPath);
    expect(resumeRes.body.wizardPatch.seed).toBe(0);
    expect(resumeRes.body.wizardPatch.gradientCheckpointing).toBe(false);
    expect(resumeRes.body.wizardPatch.cacheTextEmbeddings).toBe(false);
    expect(resumeRes.body.wizardPatch.disableSampling).toBe(false);
    expect(resumeRes.body.wizardPatch.quantizeMode).toBe('fp8');
    expect(resumeRes.body.wizardPatch.extraConfig.seed).toBe(0);
    expect(resumeRes.body.wizardPatch.extraConfig.gradientCheckpointing).toBe(false);
    expect(resumeRes.body.wizardPatch.extraConfig.noiseScheduler).toBe('ddpm');
    expect(resumeRes.body.wizardPatch.extraConfig.quantizeTe).toBe(false);

    // GET /runs/:id/reproduce and POST /runs/:id/resume { mode: 'reproduce' } omit resumeCheckpointPath & preserve seed: 0 / false
    for (const reproRes of [
      await world.invokeTrainer<{ ok: boolean; mode: string; wizardPatch: RunWizardPatch }>('GET', '/runs/:id/reproduce', {
        params: { id: done.id },
      }),
      await world.invokeTrainer<{ ok: boolean; mode: string; wizardPatch: RunWizardPatch }>('POST', '/runs/:id/resume', {
        params: { id: done.id },
        body: { mode: 'reproduce' },
      }),
    ]) {
      expect(reproRes.status).toBe(200);
      expect(reproRes.body.mode).toBe('reproduce');
      expect('resumeCheckpointPath' in reproRes.body.wizardPatch).toBe(false);
      expect('resumeCheckpointPath' in reproRes.body.wizardPatch.extraConfig).toBe(false);
      expect(reproRes.body.wizardPatch.seed).toBe(0);
      expect(reproRes.body.wizardPatch.gradientCheckpointing).toBe(false);
      expect(reproRes.body.wizardPatch.cacheTextEmbeddings).toBe(false);
      expect(reproRes.body.wizardPatch.disableSampling).toBe(false);
    }

    // Remove valid weights (leave only 0-byte + escaped junction) -> POST /runs/:id/resume returns 400
    fs.rmSync(ckpt100, { force: true });
    fs.rmSync(ckpt200, { force: true });
    const resumeEmpty = await world.invokeTrainer('POST', '/runs/:id/resume', { params: { id: done.id } });
    expect(resumeEmpty.status).toBe(400);

    // Profile with supportsResume: false -> POST /runs/:id/resume returns 400 even with valid non-empty checkpoint
    const noResumeProfile = createRestrictedNoMidNoResumeProfile(anima, 'p09-no-resume');
    const impNoRes = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'stelaxis.engine-headless-lora', profile: noResumeProfile },
    });
    expect(impNoRes.status).toBe(200);
    const noResStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(
        applyProfileDefaultsRespectingDirty(
          createDefaultWizardState({
            datasetId: 'p09_hist_ds',
            datasetProviderId: 'stelaxis.dataset-studio',
            jobName: 'no_resume_job',
            hardware: 'L4',
          }),
          { ...impNoRes.body.profile, engineId: 'stelaxis.engine-headless-lora' },
          ['jobName'],
        ),
      ),
    });
    expect(noResStart.status).toBe(200);
    const noResDone = await world.waitForRunTerminal(noResStart.body.run.id);
    expect(noResDone.status).toBe('completed');
    const resumeUnsupported = await world.invokeTrainer('POST', '/runs/:id/resume', { params: { id: noResDone.id } });
    expect(resumeUnsupported.status).toBe(400);
  });
});

describe('P09 regression: frontend monitorTypes pure functions & React SSR (FocusMonitor, SampleGallery, RunHistoryDrawer)', () => {
  const webRequire = createRequire(path.resolve(TRAINER_PLUGIN_ROOT, '..', '..', 'apps', 'web', 'package.json'));
  const { renderToStaticMarkup } = webRequire('react-dom/server') as {
    renderToStaticMarkup: (element: React.ReactElement) => string;
  };

  function createMockClientHost(): PluginClientHost {
    return {
      apiBase: '',
      fetchJson: async <T,>() => ({} as T),
      toast: () => undefined,
      pickDirectory: async () => null,
      pickFile: async () => null,
      openExternal: async () => undefined,
      subscribe: () => () => undefined,
      navigate: () => undefined,
    };
  }

  function makeSampleRun(overrides: Partial<RunRecord> = {}): RunRecord {
    const now = Date.now();
    return {
      id: 'run-ui-1',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'cyber_lora_ui',
      status: 'running',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: {
        id: 'sess-ui-1',
        name: 'gpu-l4-ui',
        providerId: 'mock.compute',
        hardware: 'L4',
        status: 'running',
        reused: false,
      },
      remoteRunDir: '/content/runs/run-ui-1',
      logOffset: 1024,
      config: { hardware: 'L4', profileId: 'anima', jobName: 'cyber_lora_ui' },
      metrics: {
        step: 850,
        totalSteps: 2000,
        loss: 0.0384,
        speedText: '6.2 s/it',
        message: '训练中：850/2000 (6.2 s/it)',
        lossHistory: [
          { step: 100, loss: 0.12, ts: now - 3000 },
          { step: 500, loss: 0.061, ts: now - 2000 },
          { step: 850, loss: 0.0384, ts: now - 1000 },
        ],
        vramUsedGb: 18.4,
        gpuVramGb: 22.5,
      } as RunRecord['metrics'],
      autoStop: true,
      startedAt: now - 60_000,
      updatedAt: now,
      finishedAt: null,
      ...overrides,
    };
  }

  it('validates monitorTypes pure functions: 6 pipeline stages, metric/ETA/VRAM formatting, 200-point sparkline cap, run-isolated step-grouped samples, and applyRunConfigToWizardState fidelity for seed: 0 and explicit false switches', () => {
    expect(TRAIN_PIPELINE_STAGES.map((s) => s.label)).toEqual(['抢卡', '预检', '下载', '安装', '训练', '交付']);
    const runningStages = resolvePipelineStages(makeSampleRun({ status: 'running' }));
    expect(runningStages.map((s) => s.state)).toEqual(['completed', 'completed', 'completed', 'completed', 'active', 'pending']);
    const completedStages = resolvePipelineStages(makeSampleRun({ status: 'completed' }));
    expect(completedStages.every((s) => s.state === 'completed')).toBe(true);
    const failedDeliveryStages = resolvePipelineStages(
      makeSampleRun({ status: 'failed', metrics: { message: '产物回传失败（已保留云卡）' } }),
    );
    expect(failedDeliveryStages[5]?.state).toBe('error');

    expect(formatStepMetric(850, 2000)).toBe('850 / 2000');
    expect(formatLossMetric(0.0384)).toBe('0.0384');
    const speedFmt = formatSpeedMetric('6.2 s/it', 850, 2000);
    expect(speedFmt.primary).toBe('6.2 s/it');
    expect(speedFmt.etaText).toBe('剩 1h59m');
    expect(formatVramMetric(18.4, 22.5)).toBe('18.4 / 22.5 GB');

    expect(isProtectedRunSession(makeSampleRun({ session: { id: 's', name: 'g4', providerId: 'p', hardware: 'G4', status: 'running', reused: false } })).isG4).toBe(true);
    expect(isProtectedRunSession(makeSampleRun({ session: { id: 's', name: 'rtx', providerId: 'p', hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000', status: 'running', reused: false } })).isG4).toBe(true);
    expect(isProtectedRunSession(makeSampleRun({ session: { id: 's', name: 'reused', providerId: 'p', hardware: 'L4', status: 'running', reused: true } })).isReused).toBe(true);

    // 200-point sparkline cap
    const raw250 = Array.from({ length: 250 }, (_, i) => ({ step: i + 1, loss: 0.5 - i * 0.001, ts: i }));
    const capped = toSparklinePoints(raw250);
    expect(capped).toHaveLength(200);
    expect(capped[0]?.x).toBe(51);
    expect(capped[199]?.x).toBe(250);

    // Run-isolated samples, dedupe & step grouping
    const runA = makeSampleRun({
      id: 'run-iso-a',
      metrics: {
        samples: [
          { step: 500, promptIndex: 0, remotePath: '/r/s500_0.png', localPreviewPath: '/api/plugins/stelaxis.trainer-studio/runs/run-iso-a/samples/s500_0.png', createdAt: 20 },
          { step: 250, promptIndex: 1, remotePath: '/r/s250_1.png', localPreviewPath: '/api/plugins/stelaxis.trainer-studio/runs/run-iso-a/samples/s250_1.png', createdAt: 11 },
          { step: 250, promptIndex: 0, remotePath: '/r/s250_0.png', localPreviewPath: '/api/plugins/stelaxis.trainer-studio/runs/run-iso-a/samples/s250_0.png', createdAt: 10 },
          { step: 250, promptIndex: 0, remotePath: '/r/s250_0.png', localPreviewPath: '/api/plugins/stelaxis.trainer-studio/runs/run-iso-a/samples/s250_0.png', createdAt: 10 },
        ],
      },
    });
    const runB = makeSampleRun({ id: 'run-iso-b', metrics: { samples: [] } });
    const samplesA = extractRunSamples(runA, '', 'stelaxis.trainer-studio');
    const samplesB = extractRunSamples(runB, '', 'stelaxis.trainer-studio');
    expect(samplesA).toHaveLength(3);
    expect(samplesB).toHaveLength(0);
    const dedupedA = appendSampleFromEvent(
      samplesA,
      { runId: 'run-iso-a', step: 250, previewUrl: '/api/plugins/stelaxis.trainer-studio/runs/run-iso-a/samples/s250_0.png' },
      '',
      'stelaxis.trainer-studio',
    );
    expect(dedupedA).toHaveLength(3);
    const groupsA = groupSamplesByStep(dedupedA);
    expect(groupsA.map((g) => [g.step, g.items.length])).toEqual([[250, 2], [500, 1]]);

    // applyRunConfigToWizardState preserves seed: 0 and all explicit false toggles verbatim
    const rawConfig: Record<string, unknown> = {
      datasetId: 'ds-fidelity',
      engineId: 'stelaxis.engine-headless-lora',
      profileId: 'anima',
      jobName: 'fidelity_repro',
      triggerWord: 'sks_fid',
      steps: 1500,
      loraRank: 32,
      learningRate: 0.0001,
      resolution: 1024,
      seed: 0,
      quantizeMode: 'fp8',
      gradientCheckpointing: false,
      cacheTextEmbeddings: false,
      disableSampling: false,
      sampleEvery: 250,
      samplePrompts: ['sks_fid neon portrait'],
      resumeCheckpointPath: '/old/should_clear_on_repro.safetensors',
      hardware: 'L4',
      useDrive: false,
      autoStopOnFinish: false,
      extraConfig: { seed: 0, gradientCheckpointing: false, noiseScheduler: 'ddpm', quantizeTe: false },
    };
    const reproState = applyRunConfigToWizardState(createDefaultWizardState(), rawConfig, { mode: 'reproduce' });
    expect(reproState.seed).toBe(0);
    expect(reproState.gradientCheckpointing).toBe(false);
    expect(reproState.cacheTextEmbeddings).toBe(false);
    expect(reproState.disableSampling).toBe(false);
    expect(reproState.quantizeMode).toBe('fp8');
    expect(reproState.resumeCheckpointPath).toBe('');
    expect(reproState.useDrive).toBe(false);
    expect(reproState.autoStopOnFinish).toBe(false);
    expect(reproState.extraConfig.noiseScheduler).toBe('ddpm');
    expect(reproState.extraConfig.quantizeTe).toBe(false);

    const resumeState = applyRunConfigToWizardState(createDefaultWizardState(), rawConfig, {
      mode: 'resume',
      resumeCheckpointPath: '/output/step_0200.safetensors',
    });
    expect(resumeState.resumeCheckpointPath).toBe('/output/step_0200.safetensors');
    expect(resumeState.seed).toBe(0);
    expect(resumeState.gradientCheckpointing).toBe(false);
    expect(resumeState.cacheTextEmbeddings).toBe(false);
    expect(resumeState.disableSampling).toBe(false);
  });

  it('renders FocusMonitor, SampleGallery, and RunHistoryDrawer via React SSR with 6 pipeline stages, 4 metric capsules, step-grouped gallery, history states, and Drive auth banner', () => {
    const host = createMockClientHost();
    const run = makeSampleRun();
    const logs: RunEventRecord[] = [
      { id: 1, runId: run.id, seq: 1, level: 'info', message: '[+] 启动训练', step: null, loss: null, createdAt: Date.now() },
      { id: 2, runId: run.id, seq: 2, level: 'metric', message: 'step 850/2000 loss=0.0384', step: 850, loss: 0.0384, createdAt: Date.now() },
    ];
    const samples = [
      {
        key: `${run.id}:s250_0.png`,
        runId: run.id,
        step: 250,
        promptIndex: 0,
        file: 's250_0.png',
        url: `/api/plugins/stelaxis.trainer-studio/runs/${run.id}/samples/s250_0.png`,
        remotePath: '/r/s250_0.png',
        createdAt: 10,
      },
      {
        key: `${run.id}:s500_0.png`,
        runId: run.id,
        step: 500,
        promptIndex: 0,
        file: 's500_0.png',
        url: `/api/plugins/stelaxis.trainer-studio/runs/${run.id}/samples/s500_0.png`,
        remotePath: '/r/s500_0.png',
        createdAt: 20,
      },
    ];

    // 1. FocusMonitor active running view: 6 pipeline stages, 4 tabular-nums capsules, sparkline, collapsed logs, action buttons
    const focusHtml = renderToStaticMarkup(
      React.createElement(FocusMonitor, {
        host,
        run,
        logs,
        samples,
        latestCheckpoint: 'step_0500.safetensors',
        deliveredLoraFiles: [],
        canSampleNow: true,
        canGracefulStop: true,
        canResume: false,
        sampling: false,
        gracefulStopping: false,
        cancelling: false,
        confirmingDrive: false,
        resuming: false,
        onSampleNow: () => undefined,
        onGracefulStop: async () => true,
        onCancel: async () => true,
        onConfirmDrive: () => undefined,
        onReproduceRun: () => undefined,
        onResumeRun: () => undefined,
      }),
    );
    for (const stageId of ['grabbing', 'preflight', 'downloading', 'installing', 'running', 'finishing']) {
      expect(focusHtml, `stage ${stageId}`).toContain(`data-testid="pipeline-stage-${stageId}"`);
    }
    for (const label of ['抢卡', '预检', '下载', '安装', '训练', '交付']) {
      expect(focusHtml).toContain(label);
    }
    expect(focusHtml).toContain('data-testid="focus-metric-capsules"');
    expect(focusHtml).toContain('850 / 2000');
    expect(focusHtml).toContain('0.0384');
    expect(focusHtml).toContain('6.2 s/it');
    expect(focusHtml).toContain('18.4 / 22.5 GB');
    expect(focusHtml).toContain('<svg');
    expect(focusHtml).toContain('max-h-[196px]');
    expect(focusHtml).toContain('立即采样');
    expect(focusHtml).toContain('优雅早停（保存当前权重）');
    expect(focusHtml).toContain('强制停止');
    expect(focusHtml).toContain('data-testid="sample-group-250"');
    expect(focusHtml).toContain('data-testid="sample-group-500"');
    expect(focusHtml).toContain('双步对比');

    // 2. FocusMonitor with disabled mid-sampling & Drive awaiting_auth banner
    const authRun = makeSampleRun({
      status: 'awaiting_auth',
      metrics: {
        ...run.metrics,
        authUrl: 'https://accounts.google.com/o/oauth2/auth?mock=1',
        authAccountEmail: 'user@example.com',
      },
    });
    const authHtml = renderToStaticMarkup(
      React.createElement(FocusMonitor, {
        host,
        run: authRun,
        logs: [],
        samples: [],
        canSampleNow: false,
        sampleDisabledReason: '仅训练运行中支持立即采样',
        canGracefulStop: false,
        gracefulStopDisabledReason: '仅训练运行中支持优雅早停',
        canResume: false,
        sampling: false,
        gracefulStopping: false,
        cancelling: false,
        confirmingDrive: false,
        resuming: false,
        onSampleNow: () => undefined,
        onGracefulStop: async () => true,
        onCancel: async () => true,
        onConfirmDrive: () => undefined,
        onReproduceRun: () => undefined,
        onResumeRun: () => undefined,
      }),
    );
    expect(authHtml).toContain('data-testid="drive-auth-banner"');
    expect(authHtml).toContain('data-testid="sample-disabled-hint"');
    expect(authHtml).toContain('仅训练运行中支持立即采样');

    // 3. Standalone SampleGallery renders step-grouped images and disabled prompt input when unsupported
    const galleryHtml = renderToStaticMarkup(
      React.createElement(SampleGallery, {
        runId: run.id,
        samples,
        canSampleNow: false,
        sampling: false,
        sampleDisabledReason: '当前引擎或模型不支持中途采样',
        onSampleNow: () => undefined,
      }),
    );
    expect(galleryHtml).toContain('Step 250');
    expect(galleryHtml).toContain('Step 500');
    expect(galleryHtml).toContain(`/api/plugins/stelaxis.trainer-studio/runs/${run.id}/samples/s250_0.png`);
    expect(galleryHtml).toContain('当前引擎或模型不支持中途采样');

    // 4. RunHistoryDrawer shows selected run switch state, reproduce button, and enabled vs blocked resume buttons
    const completedRun = makeSampleRun({ id: 'run-hist-ok', title: 'hist_ok', status: 'completed' });
    const failedRun = makeSampleRun({
      id: 'run-hist-fail',
      title: 'hist_fail',
      status: 'failed',
      metrics: { message: '产物回传失败（已保留云卡）', lossHistory: [] },
    });
    const historyItems: UiRunHistoryItem[] = [
      {
        run: completedRun,
        localOutputPath: 'C:/output/hist_ok',
        localOutputExists: true,
        latestCheckpoint: { path: 'C:/output/hist_ok/step_0200.safetensors', fileName: 'step_0200.safetensors', sizeBytes: 256, mtimeMs: Date.now() },
        canResume: true,
        supportsResume: true,
        sampleCount: 2,
        lossHistory: completedRun.metrics.lossHistory ?? [],
      },
      {
        run: failedRun,
        localOutputPath: null,
        localOutputExists: false,
        latestCheckpoint: null,
        canResume: false,
        resumeBlockedReason: '本地产物目录中未找到有效的非空权重文件',
        supportsResume: true,
        sampleCount: 0,
        lossHistory: [],
      },
    ];
    const drawerHtml = renderToStaticMarkup(
      React.createElement(RunHistoryDrawer, {
        open: true,
        onClose: () => undefined,
        items: historyItems,
        selectedRunId: 'run-hist-ok',
        loading: false,
        resumingRunId: null,
        onRefresh: () => undefined,
        onSelectRun: () => undefined,
        onReproduceRun: () => undefined,
        onResumeRun: () => undefined,
      }),
    );
    expect(drawerHtml).toContain('data-testid="run-history-drawer"');
    expect(drawerHtml).toContain('data-testid="history-item-run-hist-ok"');
    expect(drawerHtml).toContain('aria-pressed="true"');
    expect(drawerHtml).toContain('data-testid="history-item-run-hist-fail"');
    expect(drawerHtml).toContain('aria-pressed="false"');
    expect(drawerHtml).toContain('data-testid="history-reproduce-run-hist-ok"');
    expect(drawerHtml).toContain('data-testid="history-resume-run-hist-ok"');
    expect(drawerHtml).toContain('data-testid="history-resume-run-hist-fail"');
    expect(drawerHtml).toContain('本地产物目录中未找到有效的非空权重文件');
    expect(drawerHtml).toMatch(/data-testid="history-resume-run-hist-fail"[^>]*\sdisabled=""/);
    expect(drawerHtml).not.toMatch(/data-testid="history-resume-run-hist-ok"[^>]*\sdisabled=""/);
  });

  it('closes #612 audit defects: blocks pendingSampleTasks graceful-stop/sample-now race & AbortError overwrite, blocks 0-byte/symlink resumeCheckpointPath in POST /start, and refreshes history on React 18 batched SSE terminal transitions', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('p09_audit_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_audit' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    // Defect 1A: pendingSampleTasks window blocks late graceful-stop & sample-now with 409 (zero 502-after-release race)
    const sampleDlStarted: { resolve: (() => void) | null } = { resolve: null };
    const sampleDlStartedPromise = new Promise<void>((r) => { sampleDlStarted.resolve = r; });
    const sampleDlGate: { release: (() => void) | null } = { release: null };
    let polledRace = false;
    const validPng = createValidPngBuffer(128, 128);
    world.compute.setBehavior({
      onExec: (_session, script) => {
        if (script.includes('STELAXIS_POLL:') && !polledRace) {
          polledRace = true;
          const runLog = JSON.parse(script.match(/^log_p = (".+")$/m)?.[1] ?? '""') as string;
          const chunk = 'step 20/20 [00:05<00:00, 1.0s/it, loss: 0.08]\nSaved sample ' + path.posix.dirname(runLog) + '/output/s20.png\n';
          const bytes = Buffer.byteLength(chunk, 'utf8');
          return {
            ok: true,
            exitCode: 0,
            stdout: `STELAXIS_POLL:${JSON.stringify({ offset: bytes, size: bytes, alive: false, rc: 0, chunk, partial: false })}`,
            stderr: '',
          };
        }
        return null;
      },
      onDownloadFile: async (_session, _remotePath, localPath) => {
        sampleDlStarted.resolve?.();
        await new Promise<void>((r) => { sampleDlGate.release = r; });
        fs.writeFileSync(localPath, validPng);
      },
      onDownloadDir: async (_session, _remoteDir, dir) => {
        fs.writeFileSync(path.join(dir, 'lora_final.safetensors'), makeExactSizeMiniSafetensors(128, 0x5a));
        fs.writeFileSync(path.join(dir, 's20.png'), validPng);
        return { downloadedBytes: 128 + validPng.length, fileCount: 2 };
      },
    });
    const raceStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(
        applyProfileDefaultsRespectingDirty(
          createDefaultWizardState({
            datasetId: 'p09_audit_ds',
            datasetProviderId: 'stelaxis.dataset-studio',
            jobName: 'audit_pending_sample_race',
            hardware: 'L4',
            autoStopOnFinish: true,
          }),
          anima,
          ['jobName'],
        ),
      ),
    });
    expect(raceStart.status).toBe(200);
    await sampleDlStartedPromise;
    await new Promise((r) => setTimeout(r, 20));
    const lateGs = await world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: raceStart.body.run.id } });
    const lateSample = await world.invokeTrainer('POST', '/runs/:id/sample-now', {
      params: { id: raceStart.body.run.id },
      body: { prompt: 'late' },
    });
    expect(lateGs.status).toBe(409);
    expect(lateSample.status).toBe(409);
    expect(world.compute.execCalls.some((c) => c.script.includes('.stelaxis_graceful_stop'))).toBe(false);
    sampleDlGate.release?.();
    const raceDone = await world.waitForRunTerminal(raceStart.body.run.id);
    expect(raceDone.status).toBe('completed');
    expect(world.compute.releaseCalls).toBe(1);

    // Defect 1B: graceful-stop failure aborting an active poll with AbortError must NOT overwrite Chinese failure message or release GPU
    world.compute.resetCounters();
    world.compute.setBehavior({
      onDownloadFile: undefined,
      onExec: async (_session, script, execOpts) => {
        if (script.includes('.stelaxis_graceful_stop')) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'save_ckpt_failed', error: 'save_ckpt_failed' };
        }
        if (script.includes('STELAXIS_POLL:')) {
          return await new Promise<ExecResult>((_resolve, reject) => {
            const failAbort = () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (execOpts?.signal?.aborted) { failAbort(); return; }
            execOpts?.signal?.addEventListener('abort', failAbort, { once: true });
          });
        }
        return null;
      },
    });
    const abortStart = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(
        applyProfileDefaultsRespectingDirty(
          createDefaultWizardState({
            datasetId: 'p09_audit_ds',
            datasetProviderId: 'stelaxis.dataset-studio',
            jobName: 'audit_abort_msg_keep',
            hardware: 'L4',
            autoStopOnFinish: true,
          }),
          anima,
          ['jobName'],
        ),
      ),
    });
    expect(abortStart.status).toBe(200);
    await world.compute.waitUntilPollStarted();
    const abortGs = await world.invokeTrainer('POST', '/runs/:id/graceful-stop', { params: { id: abortStart.body.run.id } });
    expect(abortGs.status).toBe(502);
    const abortDone = await world.waitForRunTerminal(abortStart.body.run.id);
    await new Promise((r) => setTimeout(r, 20));
    const latestAbortRun = world.runs.getRun(abortStart.body.run.id);
    expect(abortDone.status).toBe('failed');
    expect(latestAbortRun?.metrics.autoStopped).toBe(false);
    expect(latestAbortRun?.metrics.message).toContain('优雅早停保存权重失败');
    expect(latestAbortRun?.metrics.message).not.toContain('The operation was aborted');
    expect(world.compute.releaseCalls).toBe(0);

    // Defect 2: POST /start blocks 0-byte empty checkpoint & symlink/junction resumeCheckpointPath before acquire
    world.compute.resetCounters();
    world.compute.setBehavior({ onExec: undefined });
    const zeroCkpt = path.join(world.rootDir, 'zero_resume.safetensors');
    const validCkpt = path.join(world.rootDir, 'valid_resume_nonempty.safetensors');
    const targetDir = path.join(world.rootDir, 'junction_target_dir');
    const junctionPath = path.join(world.rootDir, 'junction_resume.safetensors');
    fs.writeFileSync(zeroCkpt, Buffer.alloc(0));
    fs.writeFileSync(validCkpt, makeExactSizeMiniSafetensors(128, 0x55));
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(targetDir, junctionPath, 'junction');

    const badResumePaths: string[] = [zeroCkpt, junctionPath];
    const fileLinkCkpt = path.join(world.rootDir, 'symlink_resume.safetensors');
    try {
      fs.symlinkSync(validCkpt, fileLinkCkpt, 'file');
      badResumePaths.push(fileLinkCkpt);
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks; 0-byte & junction are always verified.
    }
    for (const badPath of badResumePaths) {
      const startBad = await world.invokeTrainer('POST', '/start', {
        body: buildStartTrainRequest(
          applyProfileDefaultsRespectingDirty(
            createDefaultWizardState({
              datasetId: 'p09_audit_ds',
              datasetProviderId: 'stelaxis.dataset-studio',
              jobName: 'audit_bad_resume',
              hardware: 'L4',
              resumeCheckpointPath: badPath,
            }),
            anima,
            ['jobName'],
          ),
        ),
      });
      expect(startBad.status, `POST /start must reject ${path.basename(badPath)}`).toBe(400);
    }
    expect(world.compute.acquireCalls).toBe(0);

    // Real non-empty regular checkpoint still passes POST /start cleanly
    const startGoodResume = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: buildStartTrainRequest(
        applyProfileDefaultsRespectingDirty(
          createDefaultWizardState({
            datasetId: 'p09_audit_ds',
            datasetProviderId: 'stelaxis.dataset-studio',
            jobName: 'audit_good_resume',
            hardware: 'L4',
            resumeCheckpointPath: validCkpt,
          }),
          anima,
          ['jobName'],
        ),
      ),
    });
    expect(startGoodResume.status).toBe(200);
    expect((await world.waitForRunTerminal(startGoodResume.body.run.id)).status).toBe('completed');

    // Defect 3: React 18 automatic batching (deferred setState updaters) on SSE terminal transition MUST refresh history & canResume,
    //           and engine-custom-script must keep canGracefulStop=true before history loads, while isolating cross-run SSE logs/samples.
    vi.resetModules();
    const stateSlots: unknown[] = [];
    const refSlots: Array<{ current: unknown }> = [];
    const memoSlots: Array<{ deps?: readonly unknown[]; value: unknown }> = [];
    const effectSlots: Array<{ deps?: readonly unknown[]; fn: () => void | (() => void); cleanup?: () => void }> = [];
    const queuedUpdaters: Array<{ idx: number; next: unknown }> = [];
    let stateCursor = 0;
    let refCursor = 0;
    let memoCursor = 0;
    let effectCursor = 0;

    const flushQueuedStates = () => {
      while (queuedUpdaters.length > 0) {
        const op = queuedUpdaters.shift()!;
        stateSlots[op.idx] = typeof op.next === 'function' ? (op.next as (p: unknown) => unknown)(stateSlots[op.idx]) : op.next;
      }
    };
    const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]): boolean => {
      if (!prev || !next || prev.length !== next.length) return true;
      return prev.some((v, i) => !Object.is(v, next[i]));
    };

    vi.doMock('react', () => ({
      useState: <T,>(initial: T | (() => T)) => {
        const idx = stateCursor++;
        if (idx >= stateSlots.length) {
          stateSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          // Defer updater execution just like React 18 createRoot automatic batching!
          queuedUpdaters.push({ idx, next });
        };
        return [stateSlots[idx] as T, setter] as const;
      },
      useRef: <T,>(initial: T) => {
        const idx = refCursor++;
        if (idx >= refSlots.length) refSlots[idx] = { current: initial };
        return refSlots[idx] as { current: T };
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
        const idx = memoCursor++;
        const prev = memoSlots[idx];
        if (!prev || depsChanged(prev.deps, deps)) memoSlots[idx] = { deps, value: fn };
        return memoSlots[idx]!.value as T;
      },
      useMemo: <T,>(fn: () => T, deps?: readonly unknown[]) => {
        const idx = memoCursor++;
        const prev = memoSlots[idx];
        if (!prev || depsChanged(prev.deps, deps)) memoSlots[idx] = { deps, value: fn() };
        return memoSlots[idx]!.value as T;
      },
      useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
        const idx = effectCursor++;
        const prev = effectSlots[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          prev?.cleanup?.();
          const cleanup = fn();
          effectSlots[idx] = { deps, fn, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        }
      },
    }));

    try {
      const { useTrainerMonitor } = await import('./compatibility-ui/useTrainerMonitor.js');
      const subscribers = new Set<(ev: StelaxisEvent) => void>();
      let historyCalls = 0;
      let serverCanResume = false;
      const customRunRunning = makeSampleRun({
        id: 'run-sse-batch-1',
        engineId: 'stelaxis.engine-custom-script',
        status: 'running',
      });
      const customRunFailed: RunRecord = {
        ...customRunRunning,
        status: 'failed',
        updatedAt: customRunRunning.updatedAt + 5000,
        finishedAt: customRunRunning.updatedAt + 5000,
        metrics: { ...customRunRunning.metrics, message: '回传失败（已保留云卡）' },
      };

      const mockHost: PluginClientHost = {
        ...createMockClientHost(),
        fetchJson: async <T,>(url: string) => {
          if (url.includes('/runs/history')) {
            historyCalls += 1;
            const currentRec = serverCanResume ? customRunFailed : customRunRunning;
            return {
              ok: true,
              runs: [
                {
                  run: currentRec,
                  canResume: serverCanResume,
                  latestCheckpoint: serverCanResume
                    ? { path: 'C:/out/step_0200.safetensors', fileName: 'step_0200.safetensors', sizeBytes: 256, mtimeMs: Date.now() }
                    : null,
                  supportsResume: true,
                  supportsMidSampling: false,
                  supportsGracefulStop: true,
                  sampleCount: 0,
                  lossHistory: currentRec.metrics.lossHistory ?? [],
                },
              ],
            } as T;
          }
          if (url.includes('/logs')) return { logs: [] } as T;
          return {} as T;
        },
        subscribe: (fn) => {
          subscribers.add(fn);
          return () => { subscribers.delete(fn); };
        },
      };

      const onSwitchToRunView = () => undefined;
      const onApplyRunConfig = () => undefined;
      const renderHook = () => {
        flushQueuedStates();
        stateCursor = 0;
        refCursor = 0;
        memoCursor = 0;
        effectCursor = 0;
        return useTrainerMonitor({
          host: mockHost,
          pluginId: 'stelaxis.trainer-studio',
          catalog: cat.body,
          hasUrlDataset: false,
          onSwitchToRunView,
          onApplyRunConfig,
        });
      };

      // Initial mount triggers loadHistory(true) -> selects customRunRunning
      renderHook();
      await new Promise((r) => setTimeout(r, 15));
      let hook = renderHook();
      expect(historyCalls).toBe(1);
      expect(hook.selectedRun?.id).toBe('run-sse-batch-1');
      expect(hook.canGracefulStop).toBe(true);
      expect(hook.canSampleNow).toBe(false);
      expect(hook.canResume).toBe(false);

      // Fire SSE run.updated (running -> failed) under deferred React 18 batching:
      // loadHistory(false) MUST fire synchronously even before queued setState updaters flush!
      serverCanResume = true;
      for (const fn of subscribers) fn({ type: 'run.updated', run: customRunFailed });
      expect(historyCalls).toBe(2);
      await new Promise((r) => setTimeout(r, 15));
      hook = renderHook();
      expect(hook.selectedRun?.status).toBe('failed');
      expect(hook.canResume).toBe(true);
      expect(hook.latestCheckpoint).toBe('step_0200.safetensors');

      // Cross-run SSE isolation: events for another runId must NOT pollute selected run's logs or samples
      for (const fn of subscribers) {
        fn({
          type: 'run.log',
          runId: 'run-other-isolated',
          entry: { id: 99, runId: 'run-other-isolated', seq: 1, level: 'info', message: 'other run log', createdAt: Date.now() },
        });
        fn({
          type: 'train.sample.ready',
          runId: 'run-other-isolated',
          step: 100,
          previewUrl: '/api/plugins/stelaxis.trainer-studio/runs/run-other-isolated/samples/other.png',
        });
      }
      hook = renderHook();
      expect(hook.logs).toHaveLength(0);
      expect(hook.samples).toHaveLength(0);
    } finally {
      for (const eff of effectSlots) eff.cleanup?.();
      vi.doUnmock('react');
      vi.resetModules();
    }
  });
});

describe('0029 P09 regressions: strict artifact verification, engine graceful-stop exit states, and per-run history isolation', () => {
  const makePollStdout = (payload: {
    offset: number;
    size?: number;
    alive: boolean;
    rc: number | null;
    chunk: string;
    partial?: boolean;
  }): ExecResult => ({
    ok: true,
    exitCode: 0,
    stdout: `STELAXIS_POLL:${JSON.stringify(payload)}`,
    stderr: '',
  });

  it('verifies full finish.cjs 11-case artifact matrix plus RTX PRO 6000 and simulated Drive target verification', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      interface FinishProbeOpts {
        normal?: boolean;
        g4?: boolean;
        rtx6000?: boolean;
        reuse?: boolean;
        stale?: boolean;
        staleSameName?: boolean;
        missing?: boolean;
        useDrive?: boolean;
        driveExecResult?: ExecResult;
      }

      const staleSameBuf = makeMiniSafetensors({ fillByte: 0x15 });
      const runFinishProbe = async (
        name: string,
        files: Record<string, string | Buffer> | null,
        opts: FinishProbeOpts = {},
      ) => {
        const localOutputDir = path.join(tmpRoot, name);
        let finalStatus: RunRecord['status'] | null = null;
        let finalAutoStopped: boolean | undefined;
        let finalMessage = '';
        let releases = 0;
        const delivered: string[][] = [];

        const run: RunRecord = {
          id: `run-0029-${name}`,
          pluginId: 'stelaxis.trainer-studio',
          kind: 'train',
          title: name,
          status: 'running',
          providerId: 'mock.compute',
          engineId: 'stelaxis.engine-headless-lora',
          session: null,
          remoteRunDir: `/mock/runs/${name}`,
          logOffset: 0,
          config: { jobName: 'case' },
          metrics: { step: 300, latestCheckpoint: 'model_300.safetensors' } as TrainerRunMetrics,
          autoStop: true,
          startedAt: Date.now() - 10_000,
          updatedAt: Date.now(),
          finishedAt: null,
        };
        const ctrl: ActiveRunControl = {
          runId: run.id,
          abort: new AbortController(),
          cancelled: false,
          stopSessionRequested: false,
          gracefulStopRequested: !opts.normal,
          gracefulStopSucceeded: !opts.normal,
          gracefulStopCommandSent: !opts.normal,
          gracefulStopOutcome: opts.normal ? undefined : 'exited_gracefully',
        };
        const session: ComputeSession = {
          id: `sess-${name}`,
          name: `sim-${name}`,
          providerId: 'mock.compute',
          hardware: opts.g4 ? 'G4' : 'L4',
          gpuName: opts.rtx6000 ? 'NVIDIA RTX PRO 6000' : undefined,
          status: 'running',
          reused: Boolean(opts.reuse),
        };

        if (opts.stale) {
          fs.mkdirSync(localOutputDir, { recursive: true });
          fs.writeFileSync(path.join(localOutputDir, 'model_100.safetensors'), makeMiniSafetensors({ fillByte: 0x10 }));
        }
        if (opts.staleSameName) {
          fs.mkdirSync(localOutputDir, { recursive: true });
          const sameFile = path.join(localOutputDir, 'model_300.safetensors');
          fs.writeFileSync(sameFile, staleSameBuf);
        }

        const provider: ComputeProvider = {
          id: 'mock.compute',
          displayName: 'Mock Finish Compute',
          getOverview: async () => ({
            providerId: 'mock.compute',
            connected: true,
            canMutate: true,
            accounts: [],
            sessions: [],
            forwards: [],
          }),
          acquire: async () => session,
          release: async () => {
            releases += 1;
          },
          extend: async () => ({ ok: true }),
          exec: async () => opts.driveExecResult ?? { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_EMPTY', stderr: '' },
          uploadFile: async () => undefined,
          downloadFile: async () => undefined,
          openPortForward: async () => {
            throw new Error('unused');
          },
          closePortForward: async () => undefined,
          downloadAndExtractDir: async (_s, _src, dst) => {
            if (files === null) throw new Error('simulated download failure');
            if (!opts.missing) {
              fs.mkdirSync(dst, { recursive: true });
              for (const [fileName, content] of Object.entries(files)) {
                const target = path.join(dst, fileName);
                if (typeof content === 'string') fs.writeFileSync(target, content, 'utf8');
                else fs.writeFileSync(target, content);
                if (opts.staleSameName && fileName === 'model_300.safetensors') {
                  const bumped = new Date(Date.now() + 60_000);
                  fs.utimesSync(target, bumped, bumped);
                }
              }
            }
            return { fileCount: Object.keys(files).length, downloadedBytes: 1024 };
          },
        };

        const ctx = {
          pluginId: 'stelaxis.trainer-studio',
          runs: {
            getRun: () => run,
            appendLog: () => ({
              id: 1,
              runId: run.id,
              seq: 1,
              level: 'info' as const,
              message: '',
              step: null,
              loss: null,
              createdAt: Date.now(),
            }),
            updateRun: (_id: string, patch: { status?: RunRecord['status']; metrics?: Record<string, unknown> }) => {
              if (patch.status) finalStatus = patch.status;
              if (patch.metrics && 'autoStopped' in patch.metrics) {
                finalAutoStopped = patch.metrics.autoStopped as boolean | undefined;
              }
              if (patch.metrics && typeof patch.metrics.message === 'string') {
                finalMessage = patch.metrics.message;
              }
              return run;
            },
          },
          events: {
            emit: (ev: StelaxisEvent) => {
              if (ev.type === 'train.artifact.delivered') delivered.push([...ev.loraFiles]);
            },
          },
        } as unknown as PluginContext;

        provideMockDeliveryInventory(provider, 'mock training execution completed\n');
        await finishCompletedOrGracefulRun({
          ctx,
          run,
          ctrl,
          provider,
          session,
          remoteOutputDir: '/mock/out',
          localOutputDir,
          useDrive: Boolean(opts.useDrive),
          driveOutputDir: opts.useDrive ? `/content/drive/MyDrive/ai-toolkit/output/case__${run.id}` : undefined,
          requireVerifiedRecovery: true,
        });
        return { name, status: finalStatus, autoStopped: finalAutoStopped, releases, delivered, message: finalMessage };
      };

      const good = { 'model_300.safetensors': makeMiniSafetensors({ fillByte: 0x20 }) };
      const logOnly = { 'metrics.json': '{"step":300}' };

      // Positive & protected controls (exact match with finish.cjs first 5 + RTX PRO 6000 + normal valid)
      const valid = await runFinishProbe('valid', good);
      const validNormal = await runFinishProbe('valid-normal', good, { normal: true });
      const g4 = await runFinishProbe('g4', good, { g4: true });
      const rtx6000 = await runFinishProbe('rtx6000', good, { rtx6000: true });
      const reuse = await runFinishProbe('reuse', good, { reuse: true });
      const dlErr = await runFinishProbe('download-error', null);
      const zeroOnly = await runFinishProbe('zero', { 'model_300.safetensors': '' });

      expect(valid).toMatchObject({ status: 'completed', autoStopped: true, releases: 1 });
      expect(valid.delivered).toEqual([['model_300.safetensors']]);
      expect(validNormal).toMatchObject({ status: 'completed', autoStopped: true, releases: 1 });
      expect(g4).toMatchObject({ status: 'completed', autoStopped: false, releases: 0 });
      expect(g4.delivered).toEqual([['model_300.safetensors']]);
      expect(rtx6000).toMatchObject({ status: 'completed', autoStopped: false, releases: 0 });
      expect(rtx6000.delivered).toEqual([['model_300.safetensors']]);
      expect(reuse).toMatchObject({ status: 'completed', autoStopped: false, releases: 0 });
      expect(reuse.delivered).toEqual([['model_300.safetensors']]);
      expect([valid, g4, reuse, dlErr, zeroOnly].map((r) => r.releases)).toEqual([1, 0, 0, 0, 0]);

      // All 6 finish.cjs failure vectors + unchanged same-name stale hash -> failed, releases=0, autoStopped=false, 0 delivered
      const failureCases = [
        dlErr,
        zeroOnly,
        await runFinishProbe('log-only', logOnly),
        await runFinishProbe('normal-log', logOnly, { normal: true }),
        await runFinishProbe('zero-and-log', { ...logOnly, 'model_300.safetensors': '' }),
        await runFinishProbe('stale-and-log', logOnly, { stale: true }),
        await runFinishProbe('stale-same-name-unchanged', { ...logOnly, 'model_300.safetensors': staleSameBuf }, { staleSameName: true }),
        await runFinishProbe('missing-dir', good, { missing: true }),
        await runFinishProbe('older-only', { 'model_100.safetensors': makeMiniSafetensors({ fillByte: 0x21 }) }),
        await runFinishProbe('older-299', { 'model_299.safetensors': makeMiniSafetensors({ fillByte: 0x22 }) }),
      ];
      for (const row of failureCases) {
        expect(row.status, row.name).toBe('failed');
        expect(row.releases, row.name).toBe(0);
        expect(row.autoStopped, row.name).toBe(false);
        expect(row.delivered, row.name).toHaveLength(0);
      }

      // Simulated Drive target verification under P15 fail-closed AND:
      // 1) Local valid + Drive invalid -> fails closed (0 releases, 0 delivered)
      const driveBadCases = [
        await runFinishProbe('drive-empty', good, {
          useDrive: true,
          driveExecResult: { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_EMPTY\n', stderr: '' },
        }),
        await runFinishProbe('drive-target-missing', good, {
          useDrive: true,
          driveExecResult: { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_TARGET_EMPTY\n', stderr: '' },
        }),
        await runFinishProbe('drive-log-only', good, {
          useDrive: true,
          driveExecResult: { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_WEIGHTS:metrics.json\nSTELAXIS_DRIVE_SYNCED\n', stderr: '' },
        }),
        await runFinishProbe('drive-silent-zero-no-weights', good, {
          useDrive: true,
          driveExecResult: { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_SYNCED\n', stderr: '' },
        }),
        await runFinishProbe('drive-graceful-old-step', good, {
          useDrive: true,
          driveExecResult: { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_WEIGHTS:model_100.safetensors\nSTELAXIS_DRIVE_SYNCED\n', stderr: '' },
        }),
        await runFinishProbe('drive-ok-but-local-failed', null, {
          useDrive: true,
          driveExecResult: { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_WEIGHTS:model_300.safetensors\nSTELAXIS_DRIVE_SYNCED\n', stderr: '' },
        }),
      ];
      for (const row of driveBadCases) {
        expect(row.status, row.name).toBe('failed');
        expect(row.releases, row.name).toBe(0);
        expect(row.autoStopped, row.name).toBe(false);
        expect(row.delivered, row.name).toHaveLength(0);
      }

      // 2) Both local + Drive current-step weight valid -> succeeds & respects L4 auto-stop vs G4 protection
      const driveOkL4 = await runFinishProbe('drive-ok-l4', good, {
        useDrive: true,
        driveExecResult: { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_WEIGHTS:model_300.safetensors\nSTELAXIS_DRIVE_SYNCED\n', stderr: '' },
      });
      expect(driveOkL4).toMatchObject({ status: 'completed', autoStopped: true, releases: 1 });
      expect(driveOkL4.delivered).toEqual([['model_300.safetensors']]);

      const driveOkG4 = await runFinishProbe('drive-ok-g4', good, {
        useDrive: true,
        g4: true,
        driveExecResult: { ok: true, exitCode: 0, stdout: 'STELAXIS_DRIVE_WEIGHTS:model_300.safetensors\nSTELAXIS_DRIVE_SYNCED\n', stderr: '' },
      });
      expect(driveOkG4).toMatchObject({ status: 'completed', autoStopped: false, releases: 0 });
      expect(driveOkG4.delivered).toEqual([['model_300.safetensors']]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('separates graceful-stop sent vs saved across both engines, blocks forced_kill (124) / not_running (2) / monitor 143-137-124-null exits, passes delayed current-step write, and keeps kill -TERM ignoreCancel=true', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('p09_0029_gs_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_0029' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const startEngineRun = async (engineKind: 'headless' | 'custom', jobName: string): Promise<string> => {
      const payload = engineKind === 'headless'
        ? buildStartTrainRequest(
            applyProfileDefaultsRespectingDirty(
              createDefaultWizardState({
                datasetId: 'p09_0029_gs_ds',
                datasetProviderId: 'stelaxis.dataset-studio',
                jobName,
                hardware: 'L4',
                autoStopOnFinish: true,
              }),
              anima,
              ['jobName'],
            ),
          )
        : buildStartTrainRequest(
            createDefaultWizardState({
              engineId: 'stelaxis.engine-custom-script',
              profileId: 'custom-script-default',
              recipeId: 'custom-script-default',
              datasetId: 'p09_0029_gs_ds',
              datasetProviderId: 'stelaxis.dataset-studio',
              jobName,
              hardware: 'L4',
              quantizeMode: 'none',
              autoStopOnFinish: true,
              enableSmokeTest: false,
            }),
          );
      const res = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', { body: payload });
      expect(res.status, `${engineKind}/${jobName}`).toBe(200);
      await world.compute.waitUntilPollStarted();
      return res.body.run.id;
    };

    // 1. Both engine-headless-lora and engine-custom-script: exit 124 + forced_kill -> 504, exit 2 + not_running -> 502 (all releases=0)
    for (const engineKind of ['headless', 'custom'] as const) {
      for (const [label, execRes, expectedHttp, expectedOutcome] of [
        [
          'forced-kill-124',
          { ok: false, exitCode: 124, stdout: 'STELAXIS_GRACEFUL_STOP_STATUS=forced_kill\n', stderr: '' },
          504,
          'forced_kill',
        ],
        [
          'not-running-2',
          { ok: false, exitCode: 2, stdout: 'STELAXIS_GRACEFUL_STOP_STATUS=not_running\n', stderr: '' },
          502,
          'not_running',
        ],
      ] as const) {
        world.compute.resetCounters();
        world.clearEmittedEvents();
        world.compute.setBehavior({
          holdPollUntilAbort: true,
          onExec: async (_session, script) => {
            if (script.includes('.stelaxis_graceful_stop')) {
              return { ...execRes };
            }
            return null;
          },
        });
        const runId = await startEngineRun(engineKind, `gs_${engineKind}_${label}`);
        const gsRes = await world.invokeTrainer<{ ok: boolean; gracefulStopOutcome?: string; error?: string }>(
          'POST',
          '/runs/:id/graceful-stop',
          { params: { id: runId } },
        );
        expect(gsRes.status, `${engineKind}/${label}`).toBe(expectedHttp);
        expect(gsRes.body.gracefulStopOutcome, `${engineKind}/${label}`).toBe(expectedOutcome);
        const done = await world.waitForRunTerminal(runId);
        expect(done.status, `${engineKind}/${label}`).toBe('failed');
        expect(done.metrics.autoStopped, `${engineKind}/${label}`).toBe(false);
        expect(world.compute.releaseCalls, `${engineKind}/${label}`).toBe(0);
        expect(
          world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered' && e.runId === runId),
          `${engineKind}/${label}`,
        ).toHaveLength(0);
      }
    }

    // 2. monitor.ts exitCode=143 / 137 / 124 on graceful-stop NEVER skip verification -> failed, releases=0, 0 delivered
    for (const badExitCode of [143, 137, 124] as const) {
      world.compute.resetCounters();
      world.clearEmittedEvents();
      let gsCalled = false;
      world.compute.setBehavior({
        holdPollUntilAbort: false,
        onExec: async (_session, script) => {
          if (script.includes('.stelaxis_graceful_stop')) {
            gsCalled = true;
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully\n', stderr: '' };
          }
          if (script.includes('STELAXIS_POLL:')) {
            if (!gsCalled) {
              const line = 'step 120/300 [00:10<00:20, 1.0s/it, loss: 0.14]\n';
              return makePollStdout({ offset: Buffer.byteLength(line, 'utf8'), size: Buffer.byteLength(line, 'utf8'), alive: true, rc: null, chunk: line });
            }
            return makePollStdout({ offset: 64, size: 64, alive: false, rc: badExitCode, chunk: '' });
          }
          return null;
        },
        onDownloadDir: async (_session, _remoteDir, localDir) => {
          fs.mkdirSync(localDir, { recursive: true });
          fs.writeFileSync(path.join(localDir, 'model_120.safetensors'), makeExactSizeMiniSafetensors(128, 0x41));
          return { downloadedBytes: 128, fileCount: 1 };
        },
      });
      const runId = await startEngineRun('headless', `gs_bad_rc_${badExitCode}`);
      const gsRes = await world.invokeTrainer<{ ok: boolean; message?: string }>('POST', '/runs/:id/graceful-stop', {
        params: { id: runId },
      });
      expect(gsRes.status, `rc=${badExitCode}`).toBe(200);
      expect(gsRes.body.message, `rc=${badExitCode}`).not.toContain('已保存');
      const done = await world.waitForRunTerminal(runId);
      expect(done.status, `rc=${badExitCode}`).toBe('failed');
      expect(done.metrics.autoStopped, `rc=${badExitCode}`).toBe(false);
      expect(world.compute.releaseCalls, `rc=${badExitCode}`).toBe(0);
      expect(
        world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered' && e.runId === runId),
        `rc=${badExitCode}`,
      ).toHaveLength(0);
    }

    // 3. monitor.ts missing train.exit (exitCode=null) during graceful-stop -> failed, releases=0, 0 delivered
    {
      world.compute.resetCounters();
      world.clearEmittedEvents();
      const nullRunDir = path.join(world.rootDir, 'monitor-null-rc-out');
      const nullRun = world.runs.createRun({
        id: 'run-0029-null-rc',
        pluginId: 'stelaxis.trainer-studio',
        kind: 'train',
        title: 'null_rc_graceful',
        status: 'running',
        providerId: 'mock.compute',
        engineId: 'stelaxis.engine-headless-lora',
        session: { id: 'sess-null-rc', name: 'gpu-null-rc', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false },
        remoteRunDir: '/content/runs/run-0029-null-rc',
        config: { jobName: 'null_rc_graceful' },
        metrics: { step: 200 },
        autoStop: true,
      });
      const ctrl: ActiveRunControl = {
        runId: nullRun.id,
        abort: new AbortController(),
        cancelled: false,
        stopSessionRequested: false,
        gracefulStopRequested: true,
        gracefulStopCommandSent: true,
        gracefulStopSucceeded: true,
        gracefulStopOutcome: 'exited_gracefully',
        gracefulStopStep: 200,
      };
      world.compute.setBehavior({
        onExec: async (_session, script) =>
          script.includes('STELAXIS_POLL:')
            ? makePollStdout({ offset: 0, size: 0, alive: false, rc: null, chunk: '' })
            : null,
        onDownloadDir: async (_session, _remoteDir, localDir) => {
          fs.mkdirSync(localDir, { recursive: true });
          fs.writeFileSync(path.join(localDir, 'model_200.safetensors'), makeExactSizeMiniSafetensors(128, 0x42));
          return { downloadedBytes: 128, fileCount: 1 };
        },
      });
      await monitorRemoteAndFinish({
        ctx: {
          pluginId: 'stelaxis.trainer-studio',
          runs: world.runs,
          events: world.events,
        } as unknown as PluginContext,
        run: nullRun,
        ctrl,
        provider: world.compute.provider,
        engine: world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!,
        session: nullRun.session!,
        remoteRunDir: nullRun.remoteRunDir!,
        remoteOutputDir: `${nullRun.remoteRunDir!}/output`,
        useDrive: false,
        localOutputDir: nullRunDir,
        pollIntervalMs: 15,
        requireVerifiedRecovery: true,
      });
      const doneNull = world.runs.getRun(nullRun.id)!;
      expect(doneNull.status).toBe('failed');
      expect(doneNull.metrics.autoStopped).toBe(false);
      expect(world.compute.releaseCalls).toBe(0);
      expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered' && e.runId === nullRun.id)).toHaveLength(0);
    }

    // 4. Delayed write of current-step weight after graceful stop: honest 200 message, then verifies model_150 (not older model_100) and delivers
    {
      world.compute.resetCounters();
      world.clearEmittedEvents();
      let gsSent = false;
      let postGsPollCount = 0;
      world.compute.setBehavior({
        holdPollUntilAbort: false,
        onExec: async (_session, script) => {
          if (script.includes('.stelaxis_graceful_stop')) {
            gsSent = true;
            return { ok: true, exitCode: 0, stdout: 'STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully\n', stderr: '' };
          }
          if (script.includes('STELAXIS_POLL:')) {
            if (!gsSent) {
              const line = 'step 150/300 [00:10<00:10, 1.0s/it, loss: 0.09]\nSaved checkpoint /content/out/model_100.safetensors\n';
              return makePollStdout({ offset: Buffer.byteLength(line, 'utf8'), size: Buffer.byteLength(line, 'utf8'), alive: true, rc: null, chunk: line });
            }
            postGsPollCount += 1;
            const tail = 'Saved checkpoint /content/out/model_150.safetensors\n';
            return makePollStdout({
              offset: 256 + postGsPollCount,
              size: 256 + postGsPollCount,
              alive: false,
              rc: 0,
              chunk: tail,
            });
          }
          return null;
        },
        onDownloadDir: async (_session, _remoteDir, localDir) => {
          await new Promise((r) => setTimeout(r, 25));
          fs.mkdirSync(localDir, { recursive: true });
          fs.writeFileSync(path.join(localDir, 'model_100.safetensors'), makeMiniSafetensors({ fillByte: 0x11 }));
          fs.writeFileSync(path.join(localDir, 'model_150.safetensors'), makeExactSizeMiniSafetensors(256, 0x22));
          return { downloadedBytes: 352, fileCount: 2 };
        },
      });
      const runId = await startEngineRun('headless', 'gs_delayed_write_ok');
      const gsRes = await world.invokeTrainer<{ ok: boolean; gracefulStopOutcome?: string; message?: string }>(
        'POST',
        '/runs/:id/graceful-stop',
        { params: { id: runId } },
      );
      expect(gsRes.status).toBe(200);
      expect(gsRes.body.gracefulStopOutcome).toBe('exited_gracefully');
      expect(gsRes.body.message).toContain('核验当前步权重');
      expect(gsRes.body.message).not.toContain('已保存');

      const done = await world.waitForRunTerminal(runId);
      expect(done.status).toBe('completed');
      expect(done.metrics.autoStopped).toBe(true);
      expect(world.compute.releaseCalls).toBe(1);
      const delivered = world.emittedEvents.filter(
        (e): e is Extract<StelaxisEvent, { type: 'train.artifact.delivered' }> =>
          e.type === 'train.artifact.delivered' && e.runId === runId,
      );
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.loraFiles).toEqual([
        `${path.basename(done.metrics.localOutputPath!)}/model_150.safetensors`,
      ]);
    }

    // 5. Force stop keeps kill -TERM with ignoreCancel: true
    {
      world.compute.resetCounters();
      world.compute.setBehavior({ holdPollUntilAbort: true, onExec: undefined, onDownloadDir: undefined });
      const runId = await startEngineRun('headless', 'force_stop_keep_term');
      const cancelRes = await world.invokeTrainer('POST', '/cancel', { body: { runId, stopSession: false } });
      expect(cancelRes.status).toBe(200);
      const stopped = await world.waitForRunTerminal(runId);
      expect(stopped.status).toBe('stopped');
      expect(world.compute.releaseCalls).toBe(0);
      expect(world.compute.execCalls.some((c) => c.script.includes('kill -TERM') && c.opts?.ignoreCancel === true)).toBe(true);
    }
  });

  it('isolates same-name runs by jobName__runId, passes full same-name.cjs scenarios, blocks shared legacy dir without altering originals, prioritizes numeric step over inverted mtime, and preserves seed: 0 and explicit false switches', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('p09_iso_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_iso' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    // 1. Two new jobs with IDENTICAL jobName under the SAME output root get isolated jobName__runId dirs and zero weight cross-talk
    const startSameName = async (weightTag: string) => {
      world.compute.setBehavior({
        onExec: (_session, script) => {
          if (!script.includes('STELAXIS_POLL:')) return null;
          const step = weightTag === 'A' ? 100 : 50;
          const chunk = 'step ' + step + '/' + step + ' loss=0.042\n';
          return { ok: true, exitCode: 0, stdout: 'STELAXIS_POLL:' + JSON.stringify({
            offset: Buffer.byteLength(chunk), size: Buffer.byteLength(chunk), alive: false, rc: 0, chunk, partial: false,
          }), stderr: '' };
        },
        onDownloadDir: async (_session, _remoteDir, localDir) => {
          fs.mkdirSync(localDir, { recursive: true });
          fs.writeFileSync(
            path.join(localDir, `same_step_${weightTag === 'A' ? '100' : '050'}.safetensors`),
            makeMiniSafetensors({ fillByte: weightTag === 'A' ? 0x41 : 0x42, tag: `OWNER_${weightTag}` }),
          );
          return { downloadedBytes: 128, fileCount: 1 };
        },
      });
      const res = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
        body: buildStartTrainRequest(
          applyProfileDefaultsRespectingDirty(
            createDefaultWizardState({
              datasetId: 'p09_iso_ds',
              datasetProviderId: 'stelaxis.dataset-studio',
              jobName: 'same_iso_job',
              hardware: 'L4',
            }),
            anima,
            ['jobName'],
          ),
        ),
      });
      expect(res.status).toBe(200);
      return world.waitForRunTerminal(res.body.run.id);
    };

    const isoA = await startSameName('A');
    const isoB = await startSameName('B');
    expect(isoA.status).toBe('completed');
    expect(isoB.status).toBe('completed');
    const isoDirA = isoA.metrics.localOutputPath!;
    const isoDirB = isoB.metrics.localOutputPath!;
    expect(path.basename(isoDirA)).toBe(`same_iso_job__${isoA.id}`);
    expect(path.basename(isoDirB)).toBe(`same_iso_job__${isoB.id}`);
    expect(isoDirA).not.toBe(isoDirB);

    const isoResA = await world.invokeTrainer<{ ok: boolean; resumeCheckpointPath: string }>('POST', '/runs/:id/resume', {
      params: { id: isoA.id },
    });
    const isoResB = await world.invokeTrainer<{ ok: boolean; resumeCheckpointPath: string }>('POST', '/runs/:id/resume', {
      params: { id: isoB.id },
    });
    expect(isoResA.status).toBe(200);
    expect(isoResB.status).toBe(200);
    expect(readMiniSafetensorsTag(isoResA.body.resumeCheckpointPath)).toBe('OWNER_A');
    expect(readMiniSafetensorsTag(isoResB.body.resumeCheckpointPath)).toBe('OWNER_B');

    // 2. Changed output root (same-name.cjs): A in past/same, B in current outputDir/same, failed C without artifacts
    const pastSameDir = path.join(world.rootDir, 'past', 'same');
    const currentSameDir = path.join(world.appDataRoot, 'output', 'same');
    fs.mkdirSync(pastSameDir, { recursive: true });
    fs.mkdirSync(currentSameDir, { recursive: true });
    const fileA = path.join(pastSameDir, 'same_step_024.safetensors');
    const fileAZero = path.join(pastSameDir, 'same_step_025.safetensors');
    const fileB = path.join(currentSameDir, 'same_step_010.safetensors');
    fs.writeFileSync(fileA, makeMiniSafetensors({ fillByte: 0x41, tag: 'A' }));
    fs.writeFileSync(fileAZero, '', 'utf8');
    fs.writeFileSync(fileB, makeMiniSafetensors({ fillByte: 0x42, tag: 'B' }));
    fs.utimesSync(fileA, 1_700_000_001, 1_700_000_001);
    fs.utimesSync(fileAZero, 1_700_000_002, 1_700_000_002);
    fs.utimesSync(fileB, 1_700_000_003, 1_700_000_003);

    const fidelityConfig: Record<string, unknown> = {
      datasetId: 'p09_iso_ds',
      engineId: 'stelaxis.engine-headless-lora',
      profileId: 'anima',
      jobName: 'same',
      steps: 100,
      seed: 0,
      cacheTextEmbeddings: false,
      gradientCheckpointing: false,
      autoStopOnFinish: false,
      disableSampling: false,
      useDrive: false,
      resumeCheckpointPath: 'input.safetensors',
      extraConfig: { seed: 0, gradientCheckpointing: false, quantizeTe: false },
    };
    const runPastA = world.runs.createRun({
      id: 'run-same-past-a',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: fidelityConfig,
      metrics: { localOutputPath: pastSameDir },
      autoStop: false,
    });
    const runCurB = world.runs.createRun({
      id: 'run-same-cur-b',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: { ...fidelityConfig, seed: 42 },
      metrics: { localOutputPath: currentSameDir },
      autoStop: false,
    });
    const runFailC = world.runs.createRun({
      id: 'run-same-fail-c',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same',
      status: 'failed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: fidelityConfig,
      metrics: {},
      autoStop: false,
    });

    // End-to-end replay through applyRunConfigToWizardState -> buildStartTrainRequest verifying seed: 0 & all explicit false switches
    const buildFinalReq = async (id: string, mode: 'resume' | 'reproduce') => {
      const q = await world.invokeTrainer<{
        ok: boolean;
        resumeCheckpointPath?: string;
        wizardPatch: RunWizardPatch;
      }>('POST', '/runs/:id/resume', { params: { id }, body: { mode } });
      if (q.status !== 200 || !q.body.ok) return { status: q.status, request: null };
      const state = applyRunConfigToWizardState(createDefaultWizardState({}), q.body.wizardPatch as unknown as Record<string, unknown>, {
        mode,
        resumeCheckpointPath: q.body.resumeCheckpointPath,
      });
      return { status: 200, request: buildStartTrainRequest(state) };
    };

    const resA = await buildFinalReq(runPastA.id, 'resume');
    const reproA = await buildFinalReq(runPastA.id, 'reproduce');
    const resB = await buildFinalReq(runCurB.id, 'resume');
    const resC = await buildFinalReq(runFailC.id, 'resume');

    expect(resA.status).toBe(200);
    expect(readMiniSafetensorsTag(resA.request!.resumeCheckpointPath!)).toBe('A');
    expect(path.basename(resA.request!.resumeCheckpointPath!)).toBe('same_step_024.safetensors');
    expect(reproA.status).toBe(200);
    expect(reproA.request!.resumeCheckpointPath).toBeUndefined();
    for (const req of [resA.request!, reproA.request!]) {
      expect(req.seed).toBe(0);
      expect(req.cacheTextEmbeddings).toBe(false);
      expect(req.gradientCheckpointing).toBe(false);
      expect(req.autoStopOnFinish).toBe(false);
      expect(req.disableSampling).toBe(false);
      expect(req.useDrive).toBe(false);
    }
    expect(resB.status).toBe(200);
    expect(readMiniSafetensorsTag(resB.request!.resumeCheckpointPath!)).toBe('B');
    expect(resC.status).toBe(400);

    // 3. Legacy shared same-root same-name dir (ownership ambiguous) -> both 400 & canResume: false, originals untouched!
    const sharedLegacyDir = path.join(world.rootDir, 'legacy', 'shared_same');
    fs.mkdirSync(sharedLegacyDir, { recursive: true });
    const sharedWeight = path.join(sharedLegacyDir, 'shared_step_100.safetensors');
    const sharedWeightBuf = makeMiniSafetensors({ fillByte: 0x60, tag: 'LEGACY_ORIGINAL_UNTOUCHED' });
    fs.writeFileSync(sharedWeight, sharedWeightBuf);
    const legacy1 = world.runs.createRun({
      id: 'run-legacy-shared-1',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'shared_same',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: { ...fidelityConfig, jobName: 'shared_same' },
      metrics: { localOutputPath: sharedLegacyDir },
      autoStop: false,
    });
    const legacy2 = world.runs.createRun({
      id: 'run-legacy-shared-2',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'shared_same',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: { ...fidelityConfig, jobName: 'shared_same' },
      metrics: { localOutputPath: `${sharedLegacyDir.replace(/\\/g, '/')}/` },
      autoStop: false,
    });

    const histAll = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
    expect(histAll.status).toBe(200);
    const histFailC = histAll.body.runs.find((r) => r.id === runFailC.id)!;
    expect(histFailC.canResume).toBe(false);
    expect(histFailC.localOutputPath).toBeNull();
    expect(histFailC.latestCheckpoint).toBeNull();

    for (const lid of [legacy1.id, legacy2.id]) {
      const hItem = histAll.body.runs.find((r) => r.id === lid)!;
      expect(hItem.canResume, lid).toBe(false);
      expect(hItem.latestCheckpoint, lid).toBeNull();
      expect(hItem.resumeBlockedReason, lid).toContain('归属不明');
      const blockedRes = await world.invokeTrainer('POST', '/runs/:id/resume', { params: { id: lid } });
      expect(blockedRes.status, lid).toBe(400);
    }
    expect(fs.readFileSync(sharedWeight).equals(sharedWeightBuf)).toBe(true);
    expect(readMiniSafetensorsTag(sharedWeight)).toBe('LEGACY_ORIGINAL_UNTOUCHED');

    // 4. Inverted mtime ordering: step 200 has OLDER mtime than step 100 (and 0-byte step 300 is newest) -> picks step 200!
    const invertedDir = path.join(world.rootDir, 'inverted_run_dir');
    fs.mkdirSync(invertedDir, { recursive: true });
    const step200OldMtime = path.join(invertedDir, 'model_step_0200.safetensors');
    const step100NewMtime = path.join(invertedDir, 'model_step_0100.safetensors');
    const step300ZeroNewest = path.join(invertedDir, 'model_step_0300.safetensors');
    fs.writeFileSync(step200OldMtime, makeMiniSafetensors({ fillByte: 0x71, tag: 'STEP_200_WEIGHT' }));
    fs.writeFileSync(step100NewMtime, makeMiniSafetensors({ fillByte: 0x72, tag: 'STEP_100_WEIGHT' }));
    fs.writeFileSync(step300ZeroNewest, '', 'utf8');
    fs.utimesSync(step200OldMtime, 1_700_000_010, 1_700_000_010);
    fs.utimesSync(step100NewMtime, 1_700_009_999, 1_700_009_999);
    fs.utimesSync(step300ZeroNewest, 1_700_019_999, 1_700_019_999);

    const runInverted = world.runs.createRun({
      id: 'run-inverted-mtime',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'inverted_mtime_job',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: { ...fidelityConfig, jobName: 'inverted_mtime_job' },
      metrics: { localOutputPath: invertedDir },
      autoStop: false,
    });
    const invHist = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
    const invItem = invHist.body.runs.find((r) => r.id === runInverted.id)!;
    expect(invItem.canResume).toBe(true);
    expect(invItem.latestCheckpoint?.fileName).toBe('model_step_0200.safetensors');
    const invResume = await world.invokeTrainer<{ ok: boolean; resumeCheckpointPath: string }>('POST', '/runs/:id/resume', {
      params: { id: runInverted.id },
    });
    expect(invResume.status).toBe(200);
    expect(path.basename(invResume.body.resumeCheckpointPath)).toBe('model_step_0200.safetensors');
    expect(readMiniSafetensorsTag(invResume.body.resumeCheckpointPath)).toBe('STEP_200_WEIGHT');

    // 5. #653 D1 audit regressions: epoch_XX_step_YYY, X_of_Y, pure epoch_NN under inverted mtime, and non-step seed/rank suffixes
    const checkInvertedVariant = async (
      id: string,
      olderName: string,
      newerName: string,
      expectedWinner: string,
      expectedStep: number | undefined,
    ) => {
      const variantDir = path.join(world.rootDir, `d1_${id}`);
      fs.mkdirSync(variantDir, { recursive: true });
      const fOlder = path.join(variantDir, olderName);
      const fNewer = path.join(variantDir, newerName);
      fs.writeFileSync(fOlder, makeMiniSafetensors({ fillByte: 0x81, tag: `OLDER_${olderName}` }));
      fs.writeFileSync(fNewer, makeMiniSafetensors({ fillByte: 0x82, tag: `NEWER_${newerName}` }));
      fs.utimesSync(fOlder, 1_700_000_010, 1_700_000_010);
      fs.utimesSync(fNewer, 1_700_009_999, 1_700_009_999);
      world.runs.createRun({
        id: `run-d1-${id}`,
        pluginId: 'stelaxis.trainer-studio',
        kind: 'train',
        title: `d1_${id}`,
        status: 'completed',
        providerId: 'mock.compute',
        engineId: 'stelaxis.engine-headless-lora',
        session: null,
        config: { ...fidelityConfig, jobName: `d1_${id}` },
        metrics: { localOutputPath: variantDir },
        autoStop: false,
      });
      const hist = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
      const found = hist.body.runs.find((r) => r.id === `run-d1-${id}`)!;
      expect(found.canResume, id).toBe(true);
      expect(found.latestCheckpoint?.fileName, id).toBe(expectedWinner);
      expect(found.latestCheckpoint?.step, id).toBe(expectedStep);
      const res = await world.invokeTrainer<{ ok: boolean; resumeCheckpointPath: string }>('POST', '/runs/:id/resume', {
        params: { id: `run-d1-${id}` },
      });
      expect(res.status, id).toBe(200);
      expect(path.basename(res.body.resumeCheckpointPath), id).toBe(expectedWinner);
    };

    await checkInvertedVariant(
      'epoch-step',
      'lora_epoch_01_step_200.safetensors',
      'lora_epoch_01_step_100.safetensors',
      'lora_epoch_01_step_200.safetensors',
      200,
    );
    await checkInvertedVariant(
      'x-of-y',
      'model_000200_of_001000.safetensors',
      'model_000100_of_001000.safetensors',
      'model_000200_of_001000.safetensors',
      200,
    );
    await checkInvertedVariant(
      'pure-epoch',
      'model_epoch_02.safetensors',
      'model_epoch_01.safetensors',
      'model_epoch_02.safetensors',
      2,
    );
    await checkInvertedVariant(
      'non-step-seed-rank',
      'model_rank_16.safetensors',
      'model_seed_0.safetensors',
      'model_seed_0.safetensors',
      undefined,
    );
  });

  it('renders honest graceful-stop title and ownership-blocked history notice in SSR without premature saved wording', () => {
    const webReq = createRequire(path.resolve(TRAINER_PLUGIN_ROOT, '..', '..', 'apps', 'web', 'package.json'));
    const { renderToStaticMarkup } = webReq('react-dom/server') as {
      renderToStaticMarkup: (element: React.ReactElement) => string;
    };
    const host: PluginClientHost = {
      apiBase: '',
      fetchJson: async <T,>() => ({} as T),
      toast: () => undefined,
      pickDirectory: async () => null,
      pickFile: async () => null,
      openExternal: async () => undefined,
      subscribe: () => () => undefined,
      navigate: () => undefined,
    };
    const activeRun: RunRecord = {
      id: 'run-ui-0029-gs',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'honest_gs_ui',
      status: 'running',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: { id: 's1', name: 'gpu-l4-1', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false },
      remoteRunDir: '/content/runs/run-ui-0029-gs',
      logOffset: 0,
      config: { hardware: 'L4' },
      metrics: { step: 50, totalSteps: 200, message: '已发送优雅早停指令，正在等待训练进程落盘当前步权重...' },
      autoStop: true,
      startedAt: Date.now() - 5000,
      updatedAt: Date.now(),
      finishedAt: null,
    };
    const monitorHtml = renderToStaticMarkup(
      React.createElement(FocusMonitor, {
        host,
        run: activeRun,
        logs: [],
        samples: [],
        canSampleNow: true,
        canGracefulStop: true,
        canResume: false,
        sampling: false,
        gracefulStopping: false,
        cancelling: false,
        confirmingDrive: false,
        resuming: false,
        onSampleNow: () => undefined,
        onGracefulStop: async () => true,
        onCancel: async () => true,
        onConfirmDrive: () => undefined,
        onReproduceRun: () => undefined,
        onResumeRun: () => undefined,
      }),
    );
    expect(monitorHtml).toContain('发送优雅早停指令，等待进程落盘并核验当前步权重');
    expect(monitorHtml).toContain('已发送优雅早停指令，正在等待训练进程落盘当前步权重...');

    const blockedItem: UiRunHistoryItem = {
      run: { ...activeRun, id: 'run-ui-blocked-own', status: 'completed' },
      localOutputPath: 'C:/output/shared',
      localOutputExists: true,
      latestCheckpoint: null,
      canResume: false,
      resumeBlockedReason: '检测到多个历史任务共用同一产物目录且归属不明，已禁止自动续训以防串权重',
      supportsResume: true,
      sampleCount: 0,
      lossHistory: [],
    };
    const drawerHtml = renderToStaticMarkup(
      React.createElement(RunHistoryDrawer, {
        open: true,
        onClose: () => undefined,
        items: [blockedItem],
        selectedRunId: null,
        loading: false,
        resumingRunId: null,
        onRefresh: () => undefined,
        onSelectRun: () => undefined,
        onReproduceRun: () => undefined,
        onResumeRun: () => undefined,
      }),
    );
    expect(drawerHtml).toContain('data-testid="history-resume-blocked-run-ui-blocked-own"');
    expect(drawerHtml).toContain('归属不明');
    expect(drawerHtml).toMatch(/data-testid="history-resume-run-ui-blocked-own"[^>]*\sdisabled=""/);
  });
});

describe('0030 P09 regression: delivery credentials, model policy, real Bash Drive readback & resume guards', () => {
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
  const toPosixPath = (p: string): string => p.replace(/\\/g, '/');

  const createSingleEntryZipBuffer = async (
    entryName: string,
    payload: Buffer,
    method: 0 | 8,
  ): Promise<Buffer> => {
    const zlib = await import('node:zlib');
    const nameBuf = Buffer.from(entryName, 'utf8');
    const comp = method === 8 ? zlib.deflateRawSync(payload) : payload;
    const crc = crc32(payload);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(payload.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    const localRecord = Buffer.concat([lfh, nameBuf, comp]);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(payload.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(0, 42);

    const centralDir = Buffer.concat([cdh, nameBuf]);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(localRecord.length, 16);

    return Buffer.concat([localRecord, centralDir, eocd]);
  };

  it('blocks unchanged resume input (same-name/renamed/subdir), blocks full optimizer/state matrix & pure-optimizer ZIPs on normal+early paths, and allows overwritten new content & legitimate .pt models', async () => {
    const policy = await import('../src/artifactPolicy.js');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const oldWeight = makeMiniSafetensors({ fillByte: 0x01 });
      const newWeight = makeMiniSafetensors({ fillByte: 0x02 });
      const resumeInputPath = path.join(tmpRoot, 'input', 'case_100.safetensors');
      fs.mkdirSync(path.dirname(resumeInputPath), { recursive: true });
      fs.writeFileSync(resumeInputPath, oldWeight);
      const resumeFp = await policy.computeWeightFingerprint(resumeInputPath, 'case/case_100.safetensors');
      expect(resumeFp).not.toBeNull();

      const pureOptPkl = Buffer.from('\x80\x02}q\x00(X\x0c\x00\x00\x00param_groupsq\x01]X\x07\x00\x00\x00exp_avgq\x02}X\x0a\x00\x00\x00exp_avg_sqq\x03}u.', 'latin1');
      const modelAndOptPkl = Buffer.from('\x80\x02}q\x00(X\x0c\x00\x00\x00param_groupsq\x01]X\x10\x00\x00\x00lora_down.weightq\x02u.', 'latin1');
      const pureOptZipStored = await createSingleEntryZipBuffer('archive/data.pkl', pureOptPkl, 0);
      const pureOptZipDeflated = await createSingleEntryZipBuffer('archive/data.pkl', pureOptPkl, 8);
      const modelZipDeflated = await createSingleEntryZipBuffer('archive/data.pkl', modelAndOptPkl, 8);

      const runCase = async (
        id: string,
        kind: 'normal' | 'early',
        files: Record<string, string | Buffer>,
        opts: {
          useResumePath?: boolean;
          useCtrlFp?: boolean;
          prior?: string;
        } = {},
      ) => {
        const localOutputDir = path.join(tmpRoot, id, 'local');
        let status = '';
        let message = '';
        let autoStopped: boolean | undefined;
        let releases = 0;
        const delivered: string[][] = [];

        const run: RunRecord = {
          id,
          pluginId: 'stelaxis.trainer-studio',
          kind: 'train',
          title: id,
          status: 'running',
          providerId: 'mock.compute',
          engineId: 'stelaxis.engine-headless-lora',
          session: null,
          logOffset: 0,
          config: {
            jobName: 'case',
            ...(opts.useResumePath ? { resumeCheckpointPath: resumeInputPath } : {}),
          },
          metrics: {
            step: 300,
            ...(opts.prior ? { latestCheckpoint: opts.prior } : {}),
          },
          autoStop: true,
          startedAt: Date.now() - 1000,
          updatedAt: Date.now(),
          finishedAt: null,
        };
        const ctrl: ActiveRunControl = {
          runId: id,
          abort: new AbortController(),
          cancelled: false,
          stopSessionRequested: false,
          gracefulStopRequested: kind === 'early',
          ...(kind === 'early'
            ? {
                gracefulStopOutcome: 'exited_gracefully' as const,
                gracefulStopCommandSent: true,
                gracefulStopSucceeded: true,
                gracefulStopStep: 300,
                preGracefulCheckpoints: new Set(opts.prior ? [opts.prior] : []),
              }
            : {}),
          ...(opts.useCtrlFp && resumeFp ? { resumeInputFingerprint: resumeFp } : {}),
        };
        const session: ComputeSession = {
          id: `sess-${id}`,
          name: `gpu-${id}`,
          providerId: 'mock.compute',
          hardware: 'L4',
          status: 'running',
          reused: false,
        };
        const provider = {
          id: 'mock.compute',
          displayName: 'Mock',
          release: async () => { releases += 1; },
          downloadAndExtractDir: async (_s: ComputeSession, _src: string, dst: string) => {
            fs.mkdirSync(dst, { recursive: true });
            for (const [rel, data] of Object.entries(files)) {
              const target = path.join(dst, rel);
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, data);
            }
            return { fileCount: Object.keys(files).length, downloadedBytes: 1024 };
          },
        } as unknown as ComputeProvider;
        const ctx = {
          pluginId: 'stelaxis.trainer-studio',
          runs: {
            getRun: () => run,
            appendLog: () => undefined,
            updateRun: (_rid: string, patch: { status?: string; metrics?: TrainerRunMetrics }) => {
              if (patch.status) status = patch.status;
              if (patch.metrics?.message) message = patch.metrics.message;
              if (patch.metrics?.autoStopped !== undefined) autoStopped = patch.metrics.autoStopped;
            },
          },
          events: {
            emit: (ev: StelaxisEvent) => {
              if (ev.type === 'train.artifact.delivered') delivered.push(ev.loraFiles);
            },
          },
        } as unknown as PluginContext;

        provideMockDeliveryInventory(provider, 'mock training execution completed\n');
        await finishCompletedOrGracefulRun({
          ctx,
          run,
          ctrl,
          provider,
          session,
          remoteOutputDir: '/mock/out',
          localOutputDir,
          useDrive: false,
          requireVerifiedRecovery: true,
        });
        return { id, status, message, autoStopped, releases, delivered };
      };

      // 1. Unchanged resume input returned under same name, renamed to current step, or nested subdir -> ALL failed & card preserved
      for (const [label, rel, useCtrlFp] of [
        ['resume-same-name-fallback', 'case/case_100.safetensors', false],
        ['resume-renamed-current-step', 'case/case_300.safetensors', false],
        ['resume-nested-subdir-ctrlfp', 'nested/sub/final_lora.safetensors', true],
      ] as const) {
        const res = await runCase(label, 'normal', { [rel]: oldWeight, 'train.log': 'STEP=300' }, {
          useResumePath: !useCtrlFp,
          useCtrlFp,
        });
        expect(res.status, label).toBe('failed');
        expect(res.releases, label).toBe(0);
        expect(res.autoStopped, label).toBe(false);
        expect(res.delivered, label).toEqual([]);
        expect(res.message, label).toContain('未变更续训输入');
      }

      // 2. Overwritten same filename with SAME byte length (96B oldWeight -> 96B newWeight, different SHA-256) -> allowed!
      const overwritten = await runCase(
        'resume-overwritten-same-len',
        'normal',
        { 'case/case_100.safetensors': newWeight, 'train.log': 'STEP=300' },
        { useResumePath: true, useCtrlFp: true },
      );
      expect(overwritten).toMatchObject({ status: 'completed', releases: 1, autoStopped: true });
      expect(overwritten.delivered).toEqual([['case/case_100.safetensors']]);

      // 3. Full non-model optimizer / training-state matrix on BOTH normal and early-stop paths -> ALL failed & card preserved
      const nonModelMatrix: readonly [string, string | Buffer][] = [
        ['optimizer.pt', 'opt-bytes'],
        ['optim_state.pt', 'opt-bytes'],
        ['scheduler.pt', 'sched-bytes'],
        ['lr_scheduler.pt', 'sched-bytes'],
        ['scaler.pt', 'scaler-bytes'],
        ['grad_scaler.pt', 'scaler-bytes'],
        ['amp_scaler.pt', 'scaler-bytes'],
        ['trainer_state.pt', 'state-bytes'],
        ['training_state.pt', 'state-bytes'],
        ['rng_state.pt', 'rng-bytes'],
        ['rng_state_0.pt', 'rng-bytes'],
        ['random_states_0.pt', 'rng-bytes'],
        ['zero_pp_rank_0_optim_states.pt', 'ds-opt-bytes'],
        ['state.pt', 'state-bytes'],
        ['meta.pt', 'meta-bytes'],
        ['args.pt', 'args-bytes'],
        ['config.pt', 'cfg-bytes'],
        ['optimizer_states/rank0.pt', 'dir-opt-bytes'],
        ['trainer_state/case_300.pt', 'dir-state-bytes'],
        ['resume_input/case_300.safetensors', makeMiniSafetensors({ fillByte: 0x03 })],
        ['samples/case_300.safetensors', makeMiniSafetensors({ fillByte: 0x04 })],
        ['logs/case_300.pt', 'dir-log-bytes'],
        ['disguised_stored_300.pt', pureOptZipStored],
        ['disguised_deflated_300.pt', pureOptZipDeflated],
      ];
      for (const kind of ['normal', 'early'] as const) {
        for (const [rel, payload] of nonModelMatrix) {
          const safeId = `nonmodel-${kind}-${rel.replace(/[^a-zA-Z0-9]/g, '_')}`;
          const res = await runCase(safeId, kind, { [rel]: payload, 'train.log': 'STEP=300' }, { prior: 'case_100.safetensors' });
          expect(res.status, `${kind}/${rel}`).toBe('failed');
          expect(res.releases, `${kind}/${rel}`).toBe(0);
          expect(res.autoStopped, `${kind}/${rel}`).toBe(false);
          expect(res.delivered, `${kind}/${rel}`).toEqual([]);
        }
      }

      // 4. Legitimate .pt model weights (text stub + real PyTorch ZIP with model weights) -> compatible & allowed on normal & early paths!
      for (const [rel, payload, kind] of [
        ['lora_model.pt', 'model-weight-bytes', 'normal'],
        ['case_300.pt', 'model-weight-bytes', 'early'],
        ['adapter_model.pt', 'model-weight-bytes', 'normal'],
        ['my_style_step_300.pt', 'model-weight-bytes', 'early'],
        ['optimal_lora_300.pt', 'model-weight-bytes', 'early'],
        ['estate_300.pt', 'model-weight-bytes', 'early'],
        ['full_model_ckpt_300.pt', modelZipDeflated, 'early'],
      ] as const) {
        const safeId = `legit-pt-${rel.replace(/[^a-zA-Z0-9]/g, '_')}`;
        const res = await runCase(safeId, kind, { [rel]: payload, 'train.log': 'STEP=300' });
        expect(res.status, rel).toBe('completed');
        expect(res.releases, rel).toBe(1);
        expect(res.autoStopped, rel).toBe(true);
        expect(res.delivered, rel).toEqual([[rel]]);
      }

      // 5. A file already present before stop does not prove a current save, even at the requested step.
      const knownStep = await runCase(
        'known-step-before-stop',
        'early',
        { 'case_300.safetensors': makeMiniSafetensors({ fillByte: 0x05 }) },
        { prior: 'case_300.safetensors' },
      );
      expect(knownStep).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  describe('executes real generated driveSync script in Git Bash covering stale-mtime overwrite, readback mismatch, copy failure, optimizer/resume filtering, early-stop steps, and G4/RTX-PRO-6000/reuse protection', () => {
    const oldDriveWeight = makeMiniSafetensors({ fillByte: 0x01 });
    const newDriveWeight = makeMiniSafetensors({ fillByte: 0x02 });
    const bashExe = resolveBashExe();

    async function withRealDriveCase(runCase: (fixture: {
      tmpRoot: string;
      resumeFp: NonNullable<Awaited<ReturnType<typeof import('../src/artifactPolicy.js').computeWeightFingerprint>>>;
      driveSync: typeof import('../src/driveSync.js');
      runRealDriveCase: (id: string, opts: RealDriveCaseOptions) => Promise<RealDriveCaseResult>;
    }) => Promise<void>) {
      const policy = await import('../src/artifactPolicy.js');
      const driveSync = await import('../src/driveSync.js');
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
      try {
        const resumeInputFile = path.join(tmpRoot, 'resume_src', 'case_100.safetensors');
        fs.mkdirSync(path.dirname(resumeInputFile), { recursive: true });
        fs.writeFileSync(resumeInputFile, oldDriveWeight);
        const resumeFp = (await policy.computeWeightFingerprint(resumeInputFile, 'case/case_100.safetensors'))!;

        const runRealDriveCase = async (
          id: string,
          opts: RealDriveCaseOptions,
        ) => {
          const caseDir = path.join(tmpRoot, id);
          const sourceDir = path.join(caseDir, 'source');
          const driveDir = path.join(caseDir, 'drive');
          const localDir = path.join(caseDir, 'local');
          fs.mkdirSync(sourceDir, { recursive: true });
          fs.mkdirSync(driveDir, { recursive: true });
          for (const [rel, data] of Object.entries(opts.sourceFiles)) {
            const full = path.join(sourceDir, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, data);
          }
          opts.preDriveSetup?.(driveDir);

          let status = '';
          let message = '';
          let autoStopped: boolean | undefined;
          let releases = 0;
          let capturedStdout = '';
          const delivered: string[][] = [];
          const bashDiagnostics: BashFixtureDiagnostics[] = [];

          const run: RunRecord = {
            id,
            pluginId: 'stelaxis.trainer-studio',
            kind: 'train',
            title: id,
            status: 'running',
            providerId: 'mock.compute',
            engineId: 'stelaxis.engine-headless-lora',
            session: null,
            logOffset: 0,
            config: {
              jobName: 'case',
              ...(opts.useResume ? { resumeCheckpointPath: resumeInputFile } : {}),
            },
            metrics: { step: 300 },
            autoStop: true,
            startedAt: Date.now() - 1000,
            updatedAt: Date.now(),
            finishedAt: null,
          };
          const ctrl: ActiveRunControl = {
            runId: id,
            abort: new AbortController(),
            cancelled: false,
            stopSessionRequested: false,
            gracefulStopRequested: opts.kind === 'early',
            ...(opts.kind === 'early'
              ? {
                  gracefulStopOutcome: 'exited_gracefully' as const,
                  gracefulStopCommandSent: true,
                  gracefulStopSucceeded: true,
                  gracefulStopStep: 300,
                  preGracefulCheckpoints: new Set<string>(),
                }
              : {}),
            ...(opts.useResume ? { resumeInputFingerprint: resumeFp } : {}),
          };
          const session: ComputeSession = {
            id: `sess-${id}`,
            name: `gpu-${id}`,
            providerId: 'mock.compute',
            hardware: opts.hardware ?? 'L4',
            gpuName: opts.gpuName,
            status: 'running',
            reused: Boolean(opts.reused),
          };
          const provider = {
            id: 'mock.compute',
            displayName: 'Mock',
            release: async () => { releases += 1; },
            downloadAndExtractDir: async (_s: ComputeSession, _rem: string, dst: string) => {
              fs.mkdirSync(dst, { recursive: true });
              fs.cpSync(sourceDir, dst, { recursive: true });
              return { fileCount: Object.keys(opts.sourceFiles).length, downloadedBytes: 1024 };
            },
            exec: async (_s: ComputeSession, script: string): Promise<ExecResult> => {
              const stripped = script
                .replace(/python3 - <<'PY'[\s\S]*?\nPY\n/, '')
                .replace(/^sync$/gm, opts.mutateBeforeReadbackBash ?? ':');
              const { result: res, diagnostics } = await runGitBashFixture(id, bashExe, ['-s'], { input: stripped, cwd: caseDir });
              bashDiagnostics.push(diagnostics);
              capturedStdout = res.stdout ?? '';
              return {
                ok: res.status === 0,
                exitCode: res.status,
                stdout: capturedStdout,
                stderr: res.stderr ?? '',
              };
            },
          } as unknown as ComputeProvider;
          const ctx = {
            pluginId: 'stelaxis.trainer-studio',
            runs: {
              getRun: () => run,
              appendLog: () => undefined,
              updateRun: (_rid: string, patch: { status?: string; metrics?: TrainerRunMetrics }) => {
                if (patch.status) status = patch.status;
                if (patch.metrics?.message) message = patch.metrics.message;
                if (patch.metrics?.autoStopped !== undefined) autoStopped = patch.metrics.autoStopped;
              },
            },
            events: {
              emit: (ev: StelaxisEvent) => {
                if (ev.type === 'train.artifact.delivered') delivered.push(ev.loraFiles);
              },
            },
          } as unknown as PluginContext;

          provideMockDeliveryInventory(provider, 'mock training execution completed\n');
          await finishCompletedOrGracefulRun({
            ctx,
            run,
            ctrl,
            provider,
            session,
            remoteOutputDir: toPosixPath(sourceDir),
            driveOutputDir: toPosixPath(driveDir),
            localOutputDir: localDir,
            useDrive: true,
            requireVerifiedRecovery: true,
          });
          for (const diagnostics of bashDiagnostics) expectBashFixtureExited(diagnostics);
          return { id, status, message, autoStopped, releases, delivered, stdout: capturedStdout, sourceDir, driveDir };
        };

        await runCase({ tmpRoot, resumeFp, driveSync, runRealDriveCase });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }

    interface RealDriveCaseOptions {
      kind: 'normal' | 'early';
      sourceFiles: Record<string, string | Buffer>;
      preDriveSetup?: (driveDir: string) => void;
      mutateBeforeReadbackBash?: string;
      useResume?: boolean;
      hardware?: ComputeSession['hardware'];
      gpuName?: string;
      reused?: boolean;
    }

    interface RealDriveCaseResult {
      id: string;
      status: string;
      message: string;
      autoStopped: boolean | undefined;
      releases: number;
      delivered: string[][];
      stdout: string;
      sourceDir: string;
      driveDir: string;
    }

    it('checks copy flags and skips Drive unmount on reused sessions', async () => {
      const driveSync = await import('../src/driveSync.js');
      // Static invariants on generated script: 0 cp -u / cp -ru; flush_and_unmount only when !reusedSession
      const sampleReuseScript = driveSync.buildDriveSyncScript({
        remoteOutputDir: '/content/out',
        driveOutputDir: '/content/drive/out',
        reusedSession: true,
      });
      const sampleFreshScript = driveSync.buildDriveSyncScript({
        remoteOutputDir: '/content/out',
        driveOutputDir: '/content/drive/out',
        reusedSession: false,
      });
      expect(sampleReuseScript).not.toMatch(/\bcp\s+-[a-zA-Z]*u/);
      expect(sampleFreshScript).not.toMatch(/\bcp\s+-[a-zA-Z]*u/);
      expect(sampleReuseScript).not.toContain('flush_and_unmount');
      expect(sampleFreshScript).toContain('flush_and_unmount');
    });

    it("overwrites the stale equal-size target and clears temporary copies", () => withRealDriveCase(async ({ runRealDriveCase }) => {
      // 1. Stale target with SAME size (96B oldDriveWeight vs 96B newDriveWeight) and FUTURE mtime (+10m) + spaced subdir -> overwritten & verified!
      const staleRes = await runRealDriveCase('drive-stale-same-size', {
        kind: 'early',
        sourceFiles: { 'sub dir/case_300.safetensors': newDriveWeight, 'train.log': 'STEP=300' },
        preDriveSetup: (driveDir) => {
          const dst = path.join(driveDir, 'sub dir', 'case_300.safetensors');
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, oldDriveWeight);
          const future = new Date(Date.now() + 600_000);
          fs.utimesSync(dst, future, future);
        },
      });
      expect(staleRes).toMatchObject({ status: 'completed', releases: 1, autoStopped: true });
      expect(staleRes.delivered).toEqual([['sub dir/case_300.safetensors']]);
      expect(fs.readFileSync(path.join(staleRes.driveDir, 'sub dir', 'case_300.safetensors')).equals(newDriveWeight)).toBe(true);
      expect(fs.readdirSync(path.join(staleRes.driveDir, 'sub dir')).some((n) => n.includes('.stelaxis.tmp.'))).toBe(false);
    }), 30_000);

    it("blocks changed Drive content on independent readback", () => withRealDriveCase(async ({ runRealDriveCase }) => {
      // 2. Target content mismatch during readback (tampered target before cmp -s + re-hash) -> blocked & card preserved!
      const mismatchRes = await runRealDriveCase('drive-content-mismatch', {
        kind: 'normal',
        sourceFiles: { 'case_300.safetensors': newDriveWeight },
        mutateBeforeReadbackBash: 'printf "TAMPERED" > "$D/case_300.safetensors"',
      });
      expect(mismatchRes).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
      expect(mismatchRes.stdout).toContain('STELAXIS_DRIVE_CONTENT_MISMATCH:case_300.safetensors');
      expect(mismatchRes.message).toContain('不一致');
    }), 30_000);

    it("reports copy failure when the target is a directory", () => withRealDriveCase(async ({ runRealDriveCase }) => {
      // 3. Copy failure (target path blocked by existing directory / parent blocked by file) -> blocked & 0 tmp leftovers!
      const copyFailRes = await runRealDriveCase('drive-copy-failed-dir-collision', {
        kind: 'normal',
        sourceFiles: { 'case_300.safetensors': newDriveWeight },
        preDriveSetup: (driveDir) => {
          fs.mkdirSync(path.join(driveDir, 'case_300.safetensors'), { recursive: true });
        },
      });
      expect(copyFailRes).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
      expect(copyFailRes.stdout).toContain('STELAXIS_DRIVE_COPY_FAILED:case_300.safetensors');
      expect(fs.readdirSync(copyFailRes.driveDir).some((n) => n.includes('.stelaxis.tmp.'))).toBe(false);
    }), 30_000);

    it("blocks optimizer-only and disguised optimizer archive files", () => withRealDriveCase(async ({ runRealDriveCase }) => {
      const pureOptPkl = Buffer.from('\x80\x02}q\x00(X\x0c\x00\x00\x00param_groupsq\x01]X\x07\x00\x00\x00exp_avgq\x02}u.', 'latin1');
      const pureOptZip = await createSingleEntryZipBuffer('archive/data.pkl', pureOptPkl, 8);
      // 4. Only optimizer / pure-optimizer ZIP / large multiline (>256KB, SIGPIPE-safe) ZIP / unchanged resume input -> blocked & card preserved!
      const optOnlyDrive = await runRealDriveCase('drive-optimizer-only', {
        kind: 'normal',
        sourceFiles: { 'optimizer.pt': 'opt', 'zero_pp_rank_0_optim_states.pt': 'ds', 'disguised_300.pt': pureOptZip },
      });
      expect(optOnlyDrive).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
    }), 30_000);

    it("blocks a large optimizer archive without treating SIGPIPE as success", () => withRealDriveCase(async ({ runRealDriveCase }) => {
      const bigPad = `${'x'.repeat(63)}\n`.repeat(4096);
      const largeOptZip = await createSingleEntryZipBuffer(
        'archive/data.pkl',
        Buffer.from(`\x80\x02}q\x00(X\x0c\x00\x00\x00param_groupsq\x01]X\x07\x00\x00\x00exp_avgq\x02}\n${bigPad}u.`, 'latin1'),
        8,
      );
      const largeOptDrive = await runRealDriveCase('drive-large-opt-sigpipe', {
        kind: 'normal',
        sourceFiles: { 'case_300.pt': largeOptZip },
      });
      expect(largeOptDrive).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
    }), 30_000);

    it("delivers a large ZIP with model weights", () => withRealDriveCase(async ({ runRealDriveCase }) => {
      const bigPad = `${'x'.repeat(63)}\n`.repeat(4096);
      const largeModelOptZip = await createSingleEntryZipBuffer(
        'archive/data.pkl',
        Buffer.from(`\x80\x02}q\x00(X\x0a\x00\x00\x00fc1.weightq\x01\n${bigPad}X\x0c\x00\x00\x00param_groupsq\x02]X\x07\x00\x00\x00exp_avgq\x03}u.`, 'latin1'),
        8,
      );
      const largeModelDrive = await runRealDriveCase('drive-large-model-sigpipe', {
        kind: 'normal',
        sourceFiles: { 'model_large_300.pt': largeModelOptZip },
      });
      expect(largeModelDrive).toMatchObject({ status: 'completed', releases: 1, autoStopped: true });
      expect(largeModelDrive.delivered).toEqual([['model_large_300.pt']]);
    }), 30_000);

    it('fails closed on a malformed Drive marker mixed with a valid receipt', async () => {
      const driveSync = await import('../src/driveSync.js');
      // Malformed STELAXIS_DRIVE_VERIFIED line mixed with a valid line fails closed (syncedDrive=false)
      const malformedDriveRes = await driveSync.syncOutputsToDrive({
        ctx: {
          pluginId: 'stelaxis.trainer-studio',
          runs: { appendLog: () => undefined },
        } as unknown as PluginContext,
        run: { id: 'drive-malformed-line', config: {}, metrics: {} } as unknown as RunRecord,
        ctrl: { runId: 'drive-malformed-line', abort: new AbortController(), cancelled: false, stopSessionRequested: false },
        provider: {
          exec: async (): Promise<ExecResult> => ({
            ok: true,
            exitCode: 0,
            stdout: `STELAXIS_DRIVE_VERIFIED:${'a'.repeat(64)}:128:case_300.safetensors\nSTELAXIS_DRIVE_VERIFIED:badhash:0:../escape.safetensors\nSTELAXIS_DRIVE_SYNCED\n`,
            stderr: '',
          }),
        } as unknown as ComputeProvider,
        session: { id: 's-mal', name: 'gpu-mal', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false },
        remoteOutputDir: '/content/out',
        driveOutputDir: '/content/drive/out',
        useDrive: true,
      });
      expect(malformedDriveRes.syncedDrive).toBe(false);
      expect(malformedDriveRes.driveWeights).toEqual([]);
    });

    it("blocks unchanged renamed resume input in the delivery and direct Bash paths", () => withRealDriveCase(async ({ runRealDriveCase, tmpRoot, resumeFp, driveSync }) => {
      const resumeOnlyDrive = await runRealDriveCase('drive-resume-only-renamed', {
        kind: 'normal',
        sourceFiles: { 'case/case_300.safetensors': oldDriveWeight },
        useResume: true,
      });
      expect(resumeOnlyDrive).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
      // Also verify real Git Bash driveSync script independently rejects unchanged renamed resume input
      let directResumeStdout = '';
      const directBashDiagnostics: BashFixtureDiagnostics[] = [];
      const directResumeSync = await driveSync.syncOutputsToDrive({
        ctx: { pluginId: 'stelaxis.trainer-studio', runs: { appendLog: () => undefined } } as unknown as PluginContext,
        run: { id: 'drive-resume-direct', config: {}, metrics: {} } as unknown as RunRecord,
        ctrl: { runId: 'drive-resume-direct', abort: new AbortController(), cancelled: false, stopSessionRequested: false },
        provider: {
          exec: async (_s: ComputeSession, script: string): Promise<ExecResult> => {
            const stripped = script.replace(/python3 - <<'PY'[\s\S]*?\nPY\n/, '').replace(/^sync$/gm, ':');
            const { result: res, diagnostics } = await runGitBashFixture('drive-resume-direct', bashExe, ['-c', stripped], { cwd: tmpRoot });
            directBashDiagnostics.push(diagnostics);
            directResumeStdout = res.stdout ?? '';
            return { ok: res.status === 0, exitCode: res.status, stdout: directResumeStdout, stderr: res.stderr ?? '' };
          },
        } as unknown as ComputeProvider,
        session: { id: 's-res', name: 'gpu-res', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false },
        remoteOutputDir: toPosixPath(resumeOnlyDrive.sourceDir),
        driveOutputDir: toPosixPath(resumeOnlyDrive.driveDir),
        useDrive: true,
        resumeInputFingerprint: resumeFp,
      });
      expect(directBashDiagnostics).toHaveLength(1);
      expectBashFixtureExited(directBashDiagnostics[0]!);
      expect(directResumeSync.syncedDrive).toBe(false);
      expect(directResumeStdout).toContain('STELAXIS_DRIVE_SKIPPED_RESUME:case/case_300.safetensors');
    }), 45_000);

    it("does not deliver an old step on graceful stop", () => withRealDriveCase(async ({ runRealDriveCase }) => {
      // 5. Graceful stop early old step vs current step (legitimate .pt model)
      const earlyOldDrive = await runRealDriveCase('drive-early-old-step', {
        kind: 'early',
        sourceFiles: { 'case_100.pt': 'old-step-model' },
      });
      expect(earlyOldDrive).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
    }), 30_000);

    it("delivers a current-step .pt model after graceful stop", () => withRealDriveCase(async ({ runRealDriveCase }) => {
      const earlyCurPtDrive = await runRealDriveCase('drive-early-current-pt', {
        kind: 'early',
        sourceFiles: { 'case_300.pt': 'current-step-model' },
      });
      expect(earlyCurPtDrive).toMatchObject({ status: 'completed', releases: 1, autoStopped: true });
      expect(earlyCurPtDrive.delivered).toEqual([['case_300.pt']]);
    }), 30_000);

    // 6. Normal Drive model delivery respects G4 / RTX PRO 6000 / reused card protection (releases=0, autoStopped=false)
    const protectedDriveCases: readonly {
      label: string;
      hardware: ComputeSession['hardware'];
      gpuName?: string;
      reused?: boolean;
    }[] = [
      { label: 'drive-g4-protect', hardware: 'G4' },
      { label: 'drive-rtx6000-protect', hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000' },
      { label: 'drive-reuse-protect', hardware: 'L4', reused: true },
    ];
    it.each(protectedDriveCases)('protects the session for $label', ({ label, hardware, gpuName, reused }) => withRealDriveCase(async ({ runRealDriveCase }) => {
      const prot = await runRealDriveCase(label, {
        kind: 'normal',
        sourceFiles: { 'lora_final.safetensors': makeMiniSafetensors({ fillByte: 0x09 }) },
        hardware,
        gpuName,
        reused,
      });
      expect(prot.status, label).toBe('completed');
      expect(prot.releases, label).toBe(0);
      expect(prot.autoStopped, label).toBe(false);
      expect(prot.delivered, label).toEqual([['lora_final.safetensors']]);
    }), 30_000);
  });

  it('filters non-model states & unchanged resume input from runHistory, supports legitimate .pt models with same-name isolation, strips internal fingerprint, and blocks non-model resumeCheckpointPath on POST /start', async () => {
    const policy = await import('../src/artifactPolicy.js');
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('p09_0030_hist_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_0030' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const pureOptPkl = Buffer.from('\x80\x02}q\x00(X\x0c\x00\x00\x00param_groupsq\x01]X\x07\x00\x00\x00exp_avgq\x02}u.', 'latin1');
    const pureOptZip = await createSingleEntryZipBuffer('archive/data.pkl', pureOptPkl, 8);

    const baseCfg: Record<string, unknown> = {
      datasetId: 'p09_0030_hist_ds',
      engineId: 'stelaxis.engine-headless-lora',
      profileId: 'anima',
      jobName: 'same_0030_job',
      steps: 300,
      seed: 0,
      cacheTextEmbeddings: false,
      gradientCheckpointing: false,
      autoStopOnFinish: false,
      disableSampling: false,
      useDrive: false,
      extraConfig: { seed: 0, gradientCheckpointing: false, [policy.INTERNAL_RESUME_FINGERPRINT_KEY]: { size: 8, sha256: 'a'.repeat(64), baseName: 'leak.pt' } },
    };

    // 1. Run with ONLY optimizer/training-state files + disguised pure-optimizer ZIP -> canResume=false, /resume 400
    const optOnlyDir = path.join(world.rootDir, 'out_opt_only__run-0030-opt-only');
    fs.mkdirSync(optOnlyDir, { recursive: true });
    fs.writeFileSync(path.join(optOnlyDir, 'optimizer.pt'), 'opt-state', 'utf8');
    fs.writeFileSync(path.join(optOnlyDir, 'scheduler.pt'), 'sched-state', 'utf8');
    fs.writeFileSync(path.join(optOnlyDir, 'zero_pp_rank_0_optim_states.pt'), 'ds-opt', 'utf8');
    fs.writeFileSync(path.join(optOnlyDir, 'disguised_300.pt'), pureOptZip);
    world.runs.createRun({
      id: 'run-0030-opt-only',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same_0030_job',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: baseCfg,
      metrics: { localOutputPath: optOnlyDir },
      autoStop: false,
    });

    // 2. Run with ONLY unchanged resume input matching recorded fingerprint -> canResume=false, /resume 400
    const resumeSrc = path.join(world.rootDir, 'src_resume_input.safetensors');
    fs.writeFileSync(resumeSrc, makeMiniSafetensors({ fillByte: 0x0a }));
    const resumeFp = (await policy.computeWeightFingerprint(resumeSrc))!;
    const resumeOnlyDir = path.join(world.rootDir, 'out_resume_only__run-0030-resume-only');
    fs.mkdirSync(resumeOnlyDir, { recursive: true });
    fs.copyFileSync(resumeSrc, path.join(resumeOnlyDir, 'case_300.safetensors'));
    world.runs.createRun({
      id: 'run-0030-resume-only',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same_0030_job',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: { ...baseCfg, resumeCheckpointPath: resumeSrc, [policy.INTERNAL_RESUME_FINGERPRINT_KEY]: resumeFp },
      metrics: { localOutputPath: resumeOnlyDir },
      autoStop: false,
    });

    // 3. Same-name run with newer optimizer.pt + older legitimate .pt model case_300.pt -> picks case_300.pt, strips internal fp, preserves seed: 0 & false switches
    const validPtDir = path.join(world.rootDir, 'same_0030_job__run-0030-valid-pt');
    fs.mkdirSync(validPtDir, { recursive: true });
    const legitPt = path.join(validPtDir, 'case_300.pt');
    const newerOpt = path.join(validPtDir, 'optimizer.pt');
    fs.writeFileSync(legitPt, 'LEGIT_PT_MODEL_BYTES', 'utf8');
    fs.writeFileSync(newerOpt, 'NEWER_OPTIMIZER_BYTES', 'utf8');
    fs.utimesSync(legitPt, 1_700_000_010, 1_700_000_010);
    fs.utimesSync(newerOpt, 1_700_009_999, 1_700_009_999);
    world.runs.createRun({
      id: 'run-0030-valid-pt',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same_0030_job',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: { ...baseCfg, [policy.INTERNAL_RESUME_FINGERPRINT_KEY]: resumeFp },
      metrics: { localOutputPath: validPtDir },
      autoStop: false,
    });

    const hist = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
    expect(hist.status).toBe(200);
    const optItem = hist.body.runs.find((r) => r.id === 'run-0030-opt-only')!;
    expect(optItem.canResume).toBe(false);
    expect(optItem.latestCheckpoint).toBeNull();
    expect(optItem.resumeBlockedReason).toContain('优化器');
    expect((await world.invokeTrainer('POST', '/runs/:id/resume', { params: { id: 'run-0030-opt-only' } })).status).toBe(400);

    const resOnlyItem = hist.body.runs.find((r) => r.id === 'run-0030-resume-only')!;
    expect(resOnlyItem.canResume).toBe(false);
    expect(resOnlyItem.latestCheckpoint).toBeNull();
    expect((await world.invokeTrainer('POST', '/runs/:id/resume', { params: { id: 'run-0030-resume-only' } })).status).toBe(400);

    const ptItem = hist.body.runs.find((r) => r.id === 'run-0030-valid-pt')!;
    expect(ptItem.canResume).toBe(true);
    expect(ptItem.latestCheckpoint?.fileName).toBe('case_300.pt');
    expect(ptItem.latestCheckpoint?.step).toBe(300);

    const ptResume = await world.invokeTrainer<{ ok: boolean; resumeCheckpointPath: string; wizardPatch: RunWizardPatch }>(
      'POST',
      '/runs/:id/resume',
      { params: { id: 'run-0030-valid-pt' }, body: { mode: 'resume' } },
    );
    expect(ptResume.status).toBe(200);
    expect(path.basename(ptResume.body.resumeCheckpointPath)).toBe('case_300.pt');
    expect(policy.INTERNAL_RESUME_FINGERPRINT_KEY in ptResume.body.wizardPatch.extraConfig).toBe(false);
    const replayedReq = buildStartTrainRequest(
      applyRunConfigToWizardState(createDefaultWizardState({}), ptResume.body.wizardPatch as unknown as Record<string, unknown>, {
        mode: 'resume',
        resumeCheckpointPath: ptResume.body.resumeCheckpointPath,
      }),
    );
    expect(replayedReq.seed).toBe(0);
    expect(replayedReq.gradientCheckpointing).toBe(false);
    expect(replayedReq.cacheTextEmbeddings).toBe(false);
    expect(replayedReq.autoStopOnFinish).toBe(false);
    expect(replayedReq.disableSampling).toBe(false);

    // 4. POST /start blocks non-model / pure-optimizer ZIP / 0-byte / missing resumeCheckpointPath BEFORE acquiring GPU
    const startWithResume = async (resumeCheckpointPath: string) =>
      world.invokeTrainer<{ ok: boolean; error?: string; run?: RunRecord }>('POST', '/start', {
        body: buildStartTrainRequest(
          applyProfileDefaultsRespectingDirty(
            createDefaultWizardState({
              datasetId: 'p09_0030_hist_ds',
              datasetProviderId: 'stelaxis.dataset-studio',
              jobName: 'start_resume_guard',
              hardware: 'L4',
              resumeCheckpointPath,
            }),
            anima,
            ['jobName', 'resumeCheckpointPath'],
          ),
        ),
      });

    const zeroWeight = path.join(world.rootDir, 'empty_300.safetensors');
    fs.writeFileSync(zeroWeight, '', 'utf8');
    world.compute.resetCounters();
    for (const badPath of [
      path.join(optOnlyDir, 'optimizer.pt'),
      path.join(optOnlyDir, 'scheduler.pt'),
      path.join(optOnlyDir, 'zero_pp_rank_0_optim_states.pt'),
      path.join(optOnlyDir, 'disguised_300.pt'),
      zeroWeight,
      path.join(world.rootDir, 'does_not_exist.safetensors'),
    ]) {
      const badRes = await startWithResume(badPath);
      expect(badRes.status, badPath).toBe(400);
    }
    expect(world.compute.acquireCalls).toBe(0);

    // Legitimate .pt model passes POST /start and persists internal resume fingerprint
    world.compute.setBehavior({
      onDownloadDir: async (_s, _remote, localDir) => {
        fs.mkdirSync(localDir, { recursive: true });
        fs.writeFileSync(path.join(localDir, 'new_model_300.pt'), 'FRESH_MODEL_AFTER_RESUME', 'utf8');
        return { fileCount: 1, downloadedBytes: 256 };
      },
    });
    const okStart = await startWithResume(legitPt);
    expect(okStart.status).toBe(200);
    expect(okStart.body.run?.config?.[policy.INTERNAL_RESUME_FINGERPRINT_KEY]).toMatchObject({
      baseName: 'case_300.pt',
      size: Buffer.byteLength('LEGIT_PT_MODEL_BYTES', 'utf8'),
    });
    const finishedPtRun = await world.waitForRunTerminal(okStart.body.run!.id);
    expect(finishedPtRun.status).toBe('completed');
  });

  it('renders 0030 failure card-preserved banner without artifact banner and shows legitimate .pt weight vs optimizer-blocked hint in history drawer SSR', () => {
    const webReq = createRequire(path.resolve(TRAINER_PLUGIN_ROOT, '..', '..', 'apps', 'web', 'package.json'));
    const { renderToStaticMarkup } = webReq('react-dom/server') as {
      renderToStaticMarkup: (element: React.ReactElement) => string;
    };
    const host: PluginClientHost = {
      apiBase: '',
      fetchJson: async <T,>() => ({} as T),
      toast: () => undefined,
      pickDirectory: async () => null,
      pickFile: async () => null,
      openExternal: async () => undefined,
      subscribe: () => () => undefined,
      navigate: () => undefined,
    };
    const failedRun: RunRecord = {
      id: 'run-ui-0030-fail',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'verify_failed_case',
      status: 'failed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: { id: 's-fail', name: 'gpu-l4-keep', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false },
      remoteRunDir: '/content/runs/run-ui-0030-fail',
      logOffset: 0,
      config: { hardware: 'L4' },
      metrics: {
        step: 300,
        totalSteps: 300,
        autoStopped: false,
        message: '产物核验未通过：仅检测到未变更续训输入，未产出新模型权重（已保留云卡）',
      },
      autoStop: true,
      startedAt: Date.now() - 5000,
      updatedAt: Date.now(),
      finishedAt: Date.now(),
    };
    const monitorHtml = renderToStaticMarkup(
      React.createElement(FocusMonitor, {
        host,
        run: failedRun,
        logs: [],
        samples: [],
        deliveredLoraFiles: ['should_be_hidden.safetensors'],
        canSampleNow: false,
        canGracefulStop: false,
        canResume: false,
        sampling: false,
        gracefulStopping: false,
        cancelling: false,
        confirmingDrive: false,
        resuming: false,
        onSampleNow: () => undefined,
        onGracefulStop: async () => true,
        onCancel: async () => true,
        onConfirmDrive: () => undefined,
        onReproduceRun: () => undefined,
        onResumeRun: () => undefined,
      }),
    );
    expect(monitorHtml).toContain('data-testid="run-failure-banner"');
    expect(monitorHtml).toContain('data-testid="failure-card-preserved-badge"');
    expect(monitorHtml).toContain('云卡已保留，未自动释放');
    expect(monitorHtml).not.toContain('data-testid="artifact-banner"');

    const ptResumableItem: UiRunHistoryItem = {
      run: { ...failedRun, id: 'run-ui-0030-pt', status: 'completed', metrics: { step: 300, totalSteps: 300 } },
      localOutputPath: 'C:/output/case__run-ui-0030-pt',
      localOutputExists: true,
      latestCheckpoint: { path: 'C:/output/case__run-ui-0030-pt/case_300.pt', fileName: 'case_300.pt', sizeBytes: 4096, mtimeMs: Date.now(), step: 300 },
      canResume: true,
      supportsResume: true,
      sampleCount: 0,
      lossHistory: [],
    };
    const optBlockedItem: UiRunHistoryItem = {
      run: { ...failedRun, id: 'run-ui-0030-opt', status: 'completed', metrics: { step: 300, totalSteps: 300 } },
      localOutputPath: 'C:/output/case__run-ui-0030-opt',
      localOutputExists: true,
      latestCheckpoint: null,
      canResume: false,
      resumeBlockedReason: '本地产物目录中未找到有效的非空权重文件（已排除优化器/训练状态或未变更续训输入）',
      supportsResume: true,
      sampleCount: 0,
      lossHistory: [],
    };
    const drawerHtml = renderToStaticMarkup(
      React.createElement(RunHistoryDrawer, {
        open: true,
        onClose: () => undefined,
        items: [ptResumableItem, optBlockedItem],
        selectedRunId: null,
        loading: false,
        resumingRunId: null,
        onRefresh: () => undefined,
        onSelectRun: () => undefined,
        onReproduceRun: () => undefined,
        onResumeRun: () => undefined,
      }),
    );
    expect(drawerHtml).toContain('data-testid="history-checkpoint-run-ui-0030-pt"');
    expect(drawerHtml).toContain('case_300.pt');
    expect(drawerHtml).toContain('step 300');
    expect(drawerHtml).toContain('data-testid="history-resume-blocked-run-ui-0030-opt"');
    expect(drawerHtml).toContain('优化器');
    expect(drawerHtml).toMatch(/data-testid="history-resume-run-ui-0030-opt"[^>]*\sdisabled=""/);
  });
});

describe('0031 P09 regression: safetensors binary integrity, Drive flush failure, mixed recovery, history & SSR', () => {
  const resolveBashExe0031 = (): string => {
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
  const toPosix0031 = (p: string): string => p.replace(/\\/g, '/');

  const buildCustomSafetensors = (headerJson: string, body: Buffer): Buffer => {
    const hBuf = Buffer.from(headerJson, 'utf8');
    const lenBuf = Buffer.alloc(8);
    lenBuf.writeBigUInt64LE(BigInt(hBuf.length));
    return Buffer.concat([lenBuf, hBuf, body]);
  };

  const makeZipBuffer0031 = async (entryName: string, payload: Buffer, method: 0 | 8 = 8): Promise<Buffer> => {
    const zlib = await import('node:zlib');
    const nameBuf = Buffer.from(entryName, 'utf8');
    const comp = method === 8 ? zlib.deflateRawSync(payload) : payload;
    const crc = crc32(payload);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(payload.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    const localRecord = Buffer.concat([lfh, nameBuf, comp]);
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(payload.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    const centralDir = Buffer.concat([cdh, nameBuf]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(localRecord.length, 16);
    return Buffer.concat([localRecord, centralDir, eocd]);
  };

  async function buildSafetensorsParityFixtures() {
    const stCheck = await import('../src/safetensorsCheck.js');
    // Exact recover.cjs complete (96B) and truncated (84B)
    let recoverHdr = JSON.stringify({ 'lora_down.weight': { dtype: 'F32', shape: [2, 2], data_offsets: [0, 16] } });
    recoverHdr = recoverHdr.padEnd(Math.ceil(recoverHdr.length / 8) * 8, ' ');
    const complete96 = buildCustomSafetensors(recoverHdr, Buffer.alloc(16, 1));

    // Oversized declared header (> 100 MiB & u64 max) must fail header_too_large WITHOUT OOM or reading whole file
    const hugeLenOver = Buffer.alloc(16);
    hugeLenOver.writeBigUInt64LE(BigInt(stCheck.MAX_SAFETENSORS_HEADER_BYTES + 1), 0);
    const hugeLenMax = Buffer.alloc(16);
    hugeLenMax.writeBigUInt64LE(0xffffffffffffffffn, 0);

    // Truncated header (declares 200B, only 32B total)
    const truncHeaderBuf = Buffer.alloc(32);
    truncHeaderBuf.writeBigUInt64LE(200n, 0);
    Buffer.from('{"a":{"dtype":"F32"').copy(truncHeaderBuf, 8);

    // Invalid header lengths (0, 1)
    const zeroHdrLen = Buffer.alloc(16);
    zeroHdrLen.writeBigUInt64LE(0n, 0);
    const oneHdrLen = Buffer.alloc(16);
    oneHdrLen.writeBigUInt64LE(1n, 0);

    // Negative safetensors matrix
    const negativeCases: readonly [string, Buffer, string][] = [
      ['empty.safetensors', Buffer.alloc(0), 'empty'],
      ['short_5b.safetensors', Buffer.from('12345'), 'short_header'],
      ['short_9b.safetensors', Buffer.alloc(9, 1), 'short_header'],
      ['hdr_len_0.safetensors', zeroHdrLen, 'short_header'],
      ['hdr_len_1.safetensors', oneHdrLen, 'short_header'],
      ['trunc_hdr.safetensors', truncHeaderBuf, 'short_header'],
      ['huge_hdr_over_100m.safetensors', hugeLenOver, 'header_too_large'],
      ['huge_hdr_u64max.safetensors', hugeLenMax, 'header_too_large'],
      ['bad_json.safetensors', buildCustomSafetensors('{not-json', Buffer.alloc(0)), 'invalid_json'],
      ['bad_utf8.safetensors', Buffer.concat([(() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(4n); return b; })(), Buffer.from([0x7b, 0xff, 0xfe, 0x7d])]), 'invalid_json'],
      ['json_array.safetensors', buildCustomSafetensors('[]', Buffer.alloc(0)), 'invalid_json'],
      ['bad_meta_non_str.safetensors', buildCustomSafetensors(JSON.stringify({ __metadata__: { step: 100 }, w: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }), Buffer.alloc(4)), 'invalid_json'],
      ['no_tensors_empty_obj.safetensors', buildCustomSafetensors('{}', Buffer.alloc(0)), 'no_tensors'],
      ['no_tensors_meta_only.safetensors', buildCustomSafetensors(JSON.stringify({ __metadata__: { format: 'pt' } }), Buffer.alloc(0)), 'no_tensors'],
      ['bad_dtype.safetensors', buildCustomSafetensors(JSON.stringify({ w: { dtype: 'FLOAT32', shape: [2], data_offsets: [0, 8] } }), Buffer.alloc(8)), 'invalid_tensor'],
      ['proto_dtype.safetensors', buildCustomSafetensors(JSON.stringify({ w: { dtype: 'toString', shape: [2], data_offsets: [0, 8] } }), Buffer.alloc(8)), 'invalid_tensor'],
      ['neg_shape.safetensors', buildCustomSafetensors(JSON.stringify({ w: { dtype: 'F32', shape: [-1, 4], data_offsets: [0, 16] } }), Buffer.alloc(16)), 'invalid_tensor'],
      ['float_shape.safetensors', buildCustomSafetensors(JSON.stringify({ w: { dtype: 'F32', shape: [1.5], data_offsets: [0, 6] } }), Buffer.alloc(6)), 'invalid_tensor'],
      ['reversed_offsets.safetensors', buildCustomSafetensors(JSON.stringify({ w: { dtype: 'F32', shape: [2], data_offsets: [8, 0] } }), Buffer.alloc(8)), 'invalid_offsets'],
      ['mismatch_offsets.safetensors', buildCustomSafetensors(JSON.stringify({ w: { dtype: 'F32', shape: [2, 2], data_offsets: [0, 8] } }), Buffer.alloc(8)), 'invalid_offsets'],
      ['overflow_shape.safetensors', buildCustomSafetensors(JSON.stringify({ w: { dtype: 'F32', shape: [1000000, 1000000, 1000000], data_offsets: [0, 16] } }), Buffer.alloc(16)), 'invalid_offsets'],
      ['overlap_offsets.safetensors', buildCustomSafetensors(JSON.stringify({ a: { dtype: 'F32', shape: [4], data_offsets: [0, 16] }, b: { dtype: 'F32', shape: [4], data_offsets: [8, 24] } }), Buffer.alloc(24)), 'invalid_offsets'],
      ['truncated_84b.safetensors', complete96.subarray(0, 84), 'truncated'],
      ['truncated_95b.safetensors', complete96.subarray(0, 95), 'truncated'],
      ['trailing_extra_1b.safetensors', Buffer.concat([complete96, Buffer.from([0x00])]), 'trailing_mismatch'],
      ['trailing_extra_16b.safetensors', Buffer.concat([complete96, Buffer.alloc(16, 0xff)]), 'trailing_mismatch'],
    ];

    const allDtypeHeader: Record<string, unknown> = { __metadata__: { format: 'pt', author: 'stelaxis-0031' } };
    let cursor = 0;
    for (const [dtype, width] of Object.entries(stCheck.SAFETENSORS_DTYPE_BYTES)) {
      const end = cursor + width * 2;
      allDtypeHeader[`t_${dtype}`] = { dtype, shape: [2], data_offsets: [cursor, end] };
      cursor = end;
    }
    allDtypeHeader.scalar_t = { dtype: 'F32', shape: [], data_offsets: [cursor, cursor + 4] };
    cursor += 4;
    allDtypeHeader.zero_dim_t = { dtype: 'BF16', shape: [0, 4], data_offsets: [cursor, cursor] };
    const multiValidBuf = buildCustomSafetensors(JSON.stringify(allDtypeHeader), Buffer.alloc(cursor, 0x3c));
    return { stCheck, complete96, negativeCases, multiValidBuf, cursor };
  }

  it('validates safetensors binary format matrix without full-file read and rejects truncated ZIP .pt/.ckpt while preserving valid models', async () => {
    const { stCheck, complete96, negativeCases, multiValidBuf, cursor } = await buildSafetensorsParityFixtures();
    const policy = await import('../src/artifactPolicy.js');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    try {
      const writeCase = (name: string, buf: Buffer): string => {
        const filePath = path.join(tmpRoot, name);
        fs.writeFileSync(filePath, buf);
        return filePath;
      };

      expect(complete96.length).toBe(96);

      readFileSyncSpy.mockClear();
      for (const [name, buf, expectedCode] of negativeCases) {
        const fp = writeCase(name, buf);
        const res = await stCheck.validateSafetensorsFile(fp);
        expect(res.ok, name).toBe(false);
        if (!res.ok) expect(res.code, name).toBe(expectedCode);
        const cls = await policy.classifyArtifactFile(name, { fullPath: fp });
        expect(cls.ok, `classify:${name}`).toBe(false);
        expect(cls.kind, `classify:${name}`).toBe('corrupt_safetensors');
      }

      // Directory rejected as io_error
      const dirCase = path.join(tmpRoot, 'dir_as_file.safetensors');
      fs.mkdirSync(dirCase, { recursive: true });
      const dirRes = await stCheck.validateSafetensorsFile(dirCase);
      expect(dirRes.ok).toBe(false);
      if (!dirRes.ok) expect(dirRes.code).toBe('io_error');

      // Positive safetensors matrix: recover.cjs 96B, multi-tensor with all 16 dtypes + __metadata__, scalar shape:[], zero-dim shape:[0,4]
      const validRecoverPath = writeCase('valid_recover_96.safetensors', complete96);
      const resRecover = await stCheck.validateSafetensorsFile(validRecoverPath);
      expect(resRecover).toMatchObject({ ok: true, tensorCount: 1, dataBytes: 16, fileBytes: 96 });
      const multiValidPath = writeCase('valid_multi_all_dtypes.safetensors', multiValidBuf);
      const resMulti = await stCheck.validateSafetensorsFile(multiValidPath);
      expect(resMulti).toMatchObject({ ok: true, tensorCount: 18, dataBytes: cursor, fileBytes: multiValidBuf.length });
      expect(await policy.classifyArtifactFile('valid_multi_all_dtypes.safetensors', { fullPath: multiValidPath })).toMatchObject({
        ok: true,
        kind: 'model_weight',
      });

      // Confirm validateSafetensorsFile NEVER called fs.readFileSync (bounded fd read only)
      expect(readFileSyncSpy).not.toHaveBeenCalled();

      // PyTorch ZIP .pt/.ckpt integrity: truncated ZIP -> corrupt_archive; pure-optimizer ZIP -> optimizer_archive; valid ZIP & raw .pt/.ckpt -> ok
      const modelPkl = Buffer.from('\x80\x02}q\x00(X\x10\x00\x00\x00lora_down.weightq\x01u.', 'latin1');
      const pureOptPkl = Buffer.from('\x80\x02}q\x00(X\x0c\x00\x00\x00param_groupsq\x01]X\x07\x00\x00\x00exp_avgq\x02}u.', 'latin1');
      const validModelZip = await makeZipBuffer0031('archive/data.pkl', modelPkl, 8);
      const pureOptZip = await makeZipBuffer0031('archive/data.pkl', pureOptPkl, 8);
      const truncZipPt = writeCase('trunc_zip.pt', validModelZip.subarray(0, validModelZip.length - 10));
      const shortPkCkpt = writeCase('short_pk.ckpt', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]));
      const pureOptPt = writeCase('pure_opt_300.pt', pureOptZip);
      const okZipPt = writeCase('ok_zip_300.pt', validModelZip);
      const okRawPt = writeCase('ok_raw_300.pt', Buffer.from('RAW_PYTORCH_LEGACY_PICKLE_WEIGHTS', 'utf8'));
      const okRawCkpt = writeCase('ok_raw_300.ckpt', Buffer.from('RAW_CKPT_MODEL_WEIGHTS', 'utf8'));

      expect(await policy.classifyArtifactFile('trunc_zip.pt', { fullPath: truncZipPt })).toMatchObject({ ok: false, kind: 'corrupt_archive' });
      expect(await policy.classifyArtifactFile('short_pk.ckpt', { fullPath: shortPkCkpt })).toMatchObject({ ok: false, kind: 'corrupt_archive' });
      expect(await policy.classifyArtifactFile('pure_opt_300.pt', { fullPath: pureOptPt })).toMatchObject({ ok: false, kind: 'optimizer_archive' });
      expect(await policy.classifyArtifactFile('ok_zip_300.pt', { fullPath: okZipPt })).toMatchObject({ ok: true, kind: 'model_weight' });
      expect(await policy.classifyArtifactFile('ok_raw_300.pt', { fullPath: okRawPt })).toMatchObject({ ok: true, kind: 'model_weight' });
      expect(await policy.classifyArtifactFile('ok_raw_300.ckpt', { fullPath: okRawCkpt })).toMatchObject({ ok: true, kind: 'model_weight' });
    } finally {
      readFileSyncSpy.mockRestore();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  const bashParityGroups = [
    ["valid and empty", [0, 1, 2]],
    ["short, oversized and metadata-only headers", [3, 4, 5]],
    ["overlapping, truncated and trailing payloads", [6, 7, 8]],
  ] as const;

  it.each(bashParityGroups)('matches Git Bash snippet for %s', async (label, indexes) => {
    const { stCheck, complete96, negativeCases, multiValidBuf } = await buildSafetensorsParityFixtures();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
    try {
      const fixtures = new Map<string, Buffer>([
        ['valid_recover_96.safetensors', complete96],
        ['valid_multi_all_dtypes.safetensors', multiValidBuf],
        ...negativeCases.map(([name, data]): [string, Buffer] => [name, data]),
      ]);
      const bashPairs = [
        ['valid_recover_96.safetensors', true],
        ['valid_multi_all_dtypes.safetensors', true],
        ['empty.safetensors', false],
        ['short_5b.safetensors', false],
        ['huge_hdr_over_100m.safetensors', false],
        ['no_tensors_meta_only.safetensors', false],
        ['overlap_offsets.safetensors', false],
        ['truncated_84b.safetensors', false],
        ['trailing_extra_1b.safetensors', false],
      ] as const;
      const bashSnippet = stCheck.buildBashSafetensorsCheckSnippet();
      expect(bashSnippet).not.toContain("python3 - <<'PY'");
      const bashDriver = [bashSnippet];
      for (const i of indexes) {
        const [name] = bashPairs[i];
        const file = path.join(tmpRoot, name);
        fs.writeFileSync(file, fixtures.get(name)!);
        bashDriver.push(`stelaxis_check_safetensors "${toPosix0031(file)}" && echo "R${i}=OK" || echo "R${i}=FAIL"`);
      }
      const { result: bashRun, diagnostics } = await runGitBashFixture('safetensors parity: ' + label, resolveBashExe0031(), ['-c', bashDriver.join('\n')], { cwd: tmpRoot });
      expectBashFixtureExited(diagnostics);
      expect(bashRun.status).toBe(0);
      for (const i of indexes) {
        const [name, valid] = bashPairs[i];
        expect(bashRun.stdout, name).toContain(`R${i}=${valid ? 'OK' : 'FAIL'}`);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  describe('passes all 6 recover.cjs scenarios and 0031 extended delivery/flush/mixed/G4/RTX-PRO-6000/reuse scenarios in real Git Bash', () => {
    const bashExe = resolveBashExe0031();
    const complete96 = makeMiniSafetensors({ fillByte: 1 });
    const truncated84 = complete96.subarray(0, complete96.length - 12);

    interface RecoverCaseOpts {
      sourceFiles?: Record<string, Buffer>;
      localFail?: boolean;
      useDrive?: boolean;
      flushFail?: boolean;
      syncFail?: boolean;
      early?: boolean;
      resumeSameFile?: string;
      preGraceful?: string[];
      hardware?: ComputeSession['hardware'];
      gpuName?: string;
      reused?: boolean;
    }

    async function withRecoverFixture(runCase: (run: (id: string, opts?: RecoverCaseOpts) => Promise<RecoverCaseResult>) => Promise<void>) {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
      try {
        const runRecoverCase = async (id: string, opts: RecoverCaseOpts = {}) => {
          const cwd = path.join(tmpRoot, id);
          const srcDir = path.join(cwd, 'source');
          const driveDir = path.join(cwd, 'drive');
          const localOutputDir = path.join(cwd, 'local');
          fs.mkdirSync(srcDir, { recursive: true });
          fs.mkdirSync(driveDir, { recursive: true });
          const filesToWrite = opts.sourceFiles ?? { 'case_300.safetensors': complete96 };
          for (const [rel, buf] of Object.entries(filesToWrite)) {
            const target = path.join(srcDir, rel);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, buf);
          }

          let finalStatus: RunRecord['status'] | null = null;
          let finalMessage = '';
          let finalAutoStopped: boolean | undefined;
          let finalLocalPath: string | undefined;
          let finalDrivePath: string | undefined;
          let releases = 0;
          let capturedStdout = '';
          const delivered: string[][] = [];
          const logs: string[] = [];
          const bashDiagnostics: BashFixtureDiagnostics[] = [];

          const run: RunRecord = {
            id: `run-0031-${id}`,
            pluginId: 'stelaxis.trainer-studio',
            kind: 'train',
            title: id,
            status: 'running',
            providerId: 'mock.compute',
            engineId: 'stelaxis.engine-headless-lora',
            session: null,
            logOffset: 0,
            config: {
              jobName: 'case',
              useDrive: Boolean(opts.useDrive),
              ...(opts.resumeSameFile ? { resumeCheckpointPath: path.join(srcDir, opts.resumeSameFile) } : {}),
            },
            metrics: { step: 300 },
            autoStop: true,
            startedAt: Date.now() - 1000,
            updatedAt: Date.now(),
            finishedAt: null,
          };
          const ctrl: ActiveRunControl = {
            runId: run.id,
            abort: new AbortController(),
            cancelled: false,
            stopSessionRequested: false,
            gracefulStopRequested: Boolean(opts.early),
            gracefulStopSucceeded: Boolean(opts.early),
            gracefulStopCommandSent: Boolean(opts.early),
            gracefulStopStep: 300,
            ...(opts.preGraceful ? { preGracefulCheckpoints: new Set(opts.preGraceful) } : {}),
          };
          const session: ComputeSession = {
            id: `sess-${id}`,
            name: `gpu-${id}`,
            providerId: 'mock.compute',
            hardware: opts.hardware ?? 'L4',
            gpuName: opts.gpuName,
            status: 'running',
            reused: Boolean(opts.reused),
          };
          const provider = {
            id: 'mock.compute',
            displayName: 'Mock 0031',
            release: async () => { releases += 1; },
            downloadAndExtractDir: async (_s: ComputeSession, _remote: string, dst: string) => {
              if (opts.localFail) throw new Error('simulated offline download failure');
              fs.cpSync(srcDir, dst, { recursive: true });
              return { fileCount: Object.keys(filesToWrite).length, downloadedBytes: 1024 };
            },
            exec: async (_s: ComputeSession, script: string): Promise<ExecResult> => {
              let localScript = script.replace(/^sync$/gm, opts.syncFail ? 'false' : ':');
              if (!opts.reused) {
                localScript = localScript
                  .replace("python3 - <<'PY'", "python -I - <<'PY'")
                  .replace(
                    'from google.colab import drive',
                    'class drive:\n        @staticmethod\n        def flush_and_unmount(): '
                      + (opts.flushFail ? 'raise OSError("Mock flush failed: disk full")' : 'pass'),
                  );
                expect(localScript).not.toContain('google.colab');
                expect(localScript).toContain('class drive:');
              } else {
                expect(localScript).not.toContain('flush_and_unmount');
                expect(localScript).not.toContain('google.colab');
              }
              const { result: res, diagnostics } = await runGitBashFixture(id, bashExe, ['-s'], {
                input: localScript,
                cwd,
                env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
              });
              bashDiagnostics.push(diagnostics);
              capturedStdout = res.stdout ?? '';
              return {
                ok: res.status === 0,
                exitCode: res.status,
                stdout: capturedStdout,
                stderr: res.stderr ?? '',
              };
            },
          } as unknown as ComputeProvider;
          const ctx = {
            pluginId: 'stelaxis.trainer-studio',
            runs: {
              getRun: () => run,
              appendLog: (_rid: string, _lvl: string, msg: string) => { logs.push(msg); },
              updateRun: (_rid: string, patch: { status?: RunRecord['status']; metrics?: TrainerRunMetrics }) => {
                if (patch.status) finalStatus = patch.status;
                if (patch.metrics && 'message' in patch.metrics && typeof patch.metrics.message === 'string') {
                  finalMessage = patch.metrics.message;
                }
                if (patch.metrics && 'autoStopped' in patch.metrics) finalAutoStopped = patch.metrics.autoStopped;
                if (patch.metrics && 'localOutputPath' in patch.metrics) finalLocalPath = patch.metrics.localOutputPath;
                if (patch.metrics && 'driveOutputPath' in patch.metrics) finalDrivePath = patch.metrics.driveOutputPath;
              },
            },
            events: {
              emit: (ev: StelaxisEvent) => {
                if (ev.type === 'train.artifact.delivered') delivered.push([...ev.loraFiles]);
              },
            },
          } as unknown as PluginContext;

          provideMockDeliveryInventory(provider, 'mock training execution completed\n');
          await finishCompletedOrGracefulRun({
            ctx,
            run,
            ctrl,
            provider,
            session,
            remoteOutputDir: 'source',
            driveOutputDir: 'drive',
            localOutputDir,
            useDrive: Boolean(opts.useDrive),
            requireVerifiedRecovery: true,
          });
          for (const diagnostics of bashDiagnostics) expectBashFixtureExited(diagnostics);
          return {
            id,
            status: finalStatus,
            message: finalMessage,
            autoStopped: finalAutoStopped,
            localOutputPath: finalLocalPath,
            driveOutputPath: finalDrivePath,
            releases,
            delivered,
            stdout: capturedStdout,
            logs,
            driveDir,
          };
        };

        await runCase(runRecoverCase);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }

    interface RecoverCaseResult {
      id: string;
      status: RunRecord['status'] | null;
      message: string;
      autoStopped: boolean | undefined;
      localOutputPath: string | undefined;
      driveOutputPath: string | undefined;
      releases: number;
      delivered: string[][];
      stdout: string;
      logs: string[];
      driveDir: string;
    }

    function expectBlockedRecovery(bad: RecoverCaseResult): void {
      expect(bad.status, bad.id).toBe('failed');
      expect(bad.releases, bad.id).toBe(0);
      expect(bad.autoStopped, bad.id).toBe(false);
      expect(bad.delivered, bad.id).toEqual([]);
      expect(bad.localOutputPath, bad.id).toBeUndefined();
      expect(bad.driveOutputPath, bad.id).toBeUndefined();
    }

    it('checks the exact recovery fixture sizes and the generated Bash size budget', async () => {
      const driveSync = await import('../src/driveSync.js');
      // Static script-size budget check: < 7900B after PY-strip even with long path + 64B sha256, and zero cp -u
      const longScript = driveSync.buildDriveSyncScript({
        remoteOutputDir: '/content/stelaxis_workspace/runs/run-long-0031-abcdef123456/output',
        driveOutputDir: '/content/drive/MyDrive/ai-toolkit/output/character_style_job__run-long-0031-abcdef123456',
        reusedSession: false,
        resumeInputSha256: 'a'.repeat(64),
      });
      const strippedLong = longScript.replace(/python3 - <<'PY'[\s\S]*?\nPY\n/, '');
      expect(Buffer.byteLength(strippedLong, 'utf8')).toBeLessThan(7900);
      expect(longScript).not.toMatch(/\bcp\s+-[a-zA-Z]*u/);
      expect(complete96.length).toBe(96);
      expect(truncated84.length).toBe(84);
    });

    it("rec-ok: delivers a local checkpoint and releases once", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const recOk = await runRecoverCase('rec-ok');
        expect(recOk).toMatchObject({ status: 'completed', releases: 1, autoStopped: true, driveOutputPath: undefined });
        expect(recOk.localOutputPath).toBeTruthy();
        expect(recOk.delivered).toEqual([['case_300.safetensors']]);
      });
    }, 30_000);

    it("rec-resume: blocks unchanged resume input", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const recResume = await runRecoverCase('rec-resume', { resumeSameFile: 'case_300.safetensors' });
        expectBlockedRecovery(recResume);
      });
    }, 30_000);

    it("rec-short: blocks a truncated binary and reports corruption", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const recShort = await runRecoverCase('rec-short', { sourceFiles: { 'case_300.safetensors': truncated84 } });
        expectBlockedRecovery(recShort);
        expect(recShort.message).toContain('截断或损坏');
      });
    }, 30_000);

    it("rec-short-early: blocks an early truncated binary", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const recShortEarly = await runRecoverCase('rec-short-early', { sourceFiles: { 'case_300.safetensors': truncated84 }, early: true });
        expectBlockedRecovery(recShortEarly);
      });
    }, 30_000);

    it("rec-drive-local-fail: blocks when local delivery fails", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const recDriveLocalFail = await runRecoverCase('rec-drive-local-fail', { localFail: true, useDrive: true });
        expectBlockedRecovery(recDriveLocalFail);
      });
    }, 30_000);

    it("rec-drive-fail: keeps a local copy after a true Python Drive flush error", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const recDriveFail = await runRecoverCase('rec-drive-fail', { localFail: false, useDrive: true, flushFail: true });
        // 2. P15 fail-closed AND: Local succeeds while required Drive final flush fails -> failed, 0 delivered, 0 releases, local copy preserved for retry
        expect(recDriveFail).toMatchObject({
          status: 'failed',
          autoStopped: false,
          releases: 0,
          delivered: [],
          driveOutputPath: undefined,
        });
        expect(recDriveFail.localOutputPath).toBeTruthy();
        expect(recDriveFail.stdout).not.toContain('STELAXIS_DRIVE_SYNCED');
        expect(recDriveFail.stdout).toContain('STELAXIS_DRIVE_FLUSH_FAILED:');
        expect(recDriveFail.stdout).toContain('STELAXIS_DRIVE_FLUSH_ABORTED');
        expect(recDriveFail.message).toContain('刷新失败');
      });
    }, 30_000);

    it("dual-copy-ok: delivers both verified local and Drive copies", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        // 3. Both copies succeed -> both localOutputPath & driveOutputPath set, L4 released once
        const dualOk = await runRecoverCase('dual-copy-ok', { localFail: false, useDrive: true });
        expect(dualOk).toMatchObject({ status: 'completed', autoStopped: true, releases: 1, driveOutputPath: 'drive' });
        expect(dualOk.localOutputPath).toBeTruthy();
        expect(dualOk.message).toContain('本机与 Drive 双副本');
      });
    }, 30_000);

    // 4. A damaged older checkpoint is excluded. The independently verified current-step weight is delivered.
    const mixedFiles = {
      'good_300.safetensors': complete96,
      'trunc_200.safetensors': truncated84,
    };

    it("mixed-local: delivers the current valid weight only", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const mixedLocal = await runRecoverCase('mixed-local', { sourceFiles: mixedFiles });
        expect(mixedLocal).toMatchObject({ status: 'completed', releases: 1, autoStopped: true });
        expect(mixedLocal.delivered).toEqual([['good_300.safetensors']]);
      });
    }, 30_000);

    it("mixed-drive: verifies only the intact input on real Bash", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const mixedDrive = await runRecoverCase('mixed-drive', { sourceFiles: mixedFiles, localFail: false, useDrive: true });
        expect(mixedDrive).toMatchObject({ status: 'completed', releases: 1, autoStopped: true, driveOutputPath: 'drive' });
        expect(mixedDrive.localOutputPath).toBeTruthy();
        expect(mixedDrive.delivered).toEqual([['good_300.safetensors']]);
        expect(mixedDrive.stdout).toMatch(/STELAXIS_DRIVE_VERIFIED:[^\n]+:good_300\.safetensors/);
        expect(fs.existsSync(path.join(mixedDrive.driveDir, 'good_300.safetensors'))).toBe(true);
        expect(fs.existsSync(path.join(mixedDrive.driveDir, 'trunc_200.safetensors'))).toBe(false);
      });
    }, 30_000);

    it("early-trunc-cur-with-old: does not fall back to the previous step", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        // Graceful stop with truncated current step (300) + valid pre-graceful old step (100) -> MUST FAIL (no fallback to old step!)
        const earlyTruncCurWithOld = await runRecoverCase('early-trunc-cur-with-old', {
          sourceFiles: {
            'case_100.safetensors': complete96,
            'case_300.safetensors': truncated84,
          },
          early: true,
          preGraceful: ['case_100.safetensors'],
        });
        expect(earlyTruncCurWithOld).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
      });
    }, 30_000);

    it("g4-local-ok-drive-fail: preserves a protected G4 session", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const g4DriveFail = await runRecoverCase('g4-local-ok-drive-fail', { useDrive: true, flushFail: true, hardware: 'G4' });
        expect(g4DriveFail).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [], driveOutputPath: undefined });
      });
    }, 30_000);

    it("rtx6000-local-ok-drive-fail: preserves a protected RTX session", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const rtxDriveFail = await runRecoverCase('rtx6000-local-ok-drive-fail', { useDrive: true, flushFail: true, hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000' });
        expect(rtxDriveFail).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [], driveOutputPath: undefined });
      });
    }, 30_000);

    it("reuse-drive-ok: skips the flush of a reused session", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const reuseDriveOk = await runRecoverCase('reuse-drive-ok', { localFail: false, useDrive: true, reused: true });
        expect(reuseDriveOk).toMatchObject({ status: 'completed', releases: 0, autoStopped: false, driveOutputPath: 'drive' });
        expect(reuseDriveOk.localOutputPath).toBeTruthy();
        expect(reuseDriveOk.stdout).toContain('STELAXIS_DRIVE_FLUSH_SKIPPED_REUSED');
        expect(reuseDriveOk.stdout).toContain('STELAXIS_DRIVE_SYNCED');
      });
    }, 30_000);

    it("reuse-drive-sync-fail: retains a reused session after sync failure", async () => {
      await withRecoverFixture(async (runRecoverCase) => {
        const reuseSyncFail = await runRecoverCase('reuse-drive-sync-fail', { localFail: false, useDrive: true, reused: true, syncFail: true });
        expect(reuseSyncFail).toMatchObject({ status: 'failed', releases: 0, autoStopped: false, delivered: [] });
      });
    }, 30_000);

  });

  it('skips truncated higher-step safetensors in runHistory, blocks corrupt-only runs, preserves same-name isolation & seed: 0/false, and blocks truncated models on POST /start', async () => {
    const world = await createRealPluginWorld();
    world.createDatasetOnDisk('p09_0031_hist_ds', [
      { name: '01.png', content: createValidPngBuffer() },
      { name: '01.txt', content: 'sks_0031' },
    ]);
    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    const anima = cat.body.profiles.find((p) => p.id === 'anima')!;

    const complete96A = makeMiniSafetensors({ fillByte: 0x11, tag: 'STEP_200_COMPLETE' });
    const truncated84 = complete96A.subarray(0, complete96A.length - 12);
    const truncZipPtBuf = (await makeZipBuffer0031('archive/data.pkl', Buffer.from('lora_down.weight'), 8)).subarray(0, 20);

    const fidelityCfg: Record<string, unknown> = {
      datasetId: 'p09_0031_hist_ds',
      engineId: 'stelaxis.engine-headless-lora',
      profileId: 'anima',
      jobName: 'same_0031_job',
      steps: 300,
      seed: 0,
      cacheTextEmbeddings: false,
      gradientCheckpointing: false,
      autoStopOnFinish: false,
      disableSampling: false,
      useDrive: false,
      extraConfig: { seed: 0, gradientCheckpointing: false },
    };

    // 1. Mixed dir: truncated step 300 (newer mtime) + complete step 200 -> skips 300 and picks 200!
    const mixedDir = path.join(world.rootDir, 'same_0031_job__run-0031-mixed');
    fs.mkdirSync(mixedDir, { recursive: true });
    const step200File = path.join(mixedDir, 'case_step_0200.safetensors');
    const step300Trunc = path.join(mixedDir, 'case_step_0300.safetensors');
    fs.writeFileSync(step200File, complete96A);
    fs.writeFileSync(step300Trunc, truncated84);
    fs.utimesSync(step200File, 1_700_000_010, 1_700_000_010);
    fs.utimesSync(step300Trunc, 1_700_009_999, 1_700_009_999);
    world.runs.createRun({
      id: 'run-0031-mixed',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same_0031_job',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: fidelityCfg,
      metrics: { localOutputPath: mixedDir },
      autoStop: false,
    });

    // 2. Corrupt-only same-name run (truncated safetensors + truncated ZIP .pt) -> canResume: false, 400, zero leakage from run-0031-mixed!
    const corruptOnlyDir = path.join(world.rootDir, 'same_0031_job__run-0031-corrupt-only');
    fs.mkdirSync(corruptOnlyDir, { recursive: true });
    fs.writeFileSync(path.join(corruptOnlyDir, 'case_step_0300.safetensors'), truncated84);
    fs.writeFileSync(path.join(corruptOnlyDir, 'case_step_0250.pt'), truncZipPtBuf);
    world.runs.createRun({
      id: 'run-0031-corrupt-only',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same_0031_job',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: fidelityCfg,
      metrics: { localOutputPath: corruptOnlyDir },
      autoStop: false,
    });

    // 3. Failed run with run-isolated config.localOutputDir containing only truncated safetensors -> canResume: false with corrupt reason, 400
    const failedTruncDir = path.join(world.rootDir, 'same_0031_job__run-0031-fail-trunc');
    fs.mkdirSync(failedTruncDir, { recursive: true });
    fs.writeFileSync(path.join(failedTruncDir, 'case_step_0300.safetensors'), truncated84);
    world.runs.createRun({
      id: 'run-0031-fail-trunc',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'same_0031_job',
      status: 'failed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: null,
      config: { ...fidelityCfg, localOutputDir: failedTruncDir },
      metrics: {},
      autoStop: false,
    });

    const histRes = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
    expect(histRes.status).toBe(200);
    const mixedItem = histRes.body.runs.find((r) => r.id === 'run-0031-mixed')!;
    expect(mixedItem.canResume).toBe(true);
    expect(mixedItem.latestCheckpoint?.fileName).toBe('case_step_0200.safetensors');
    expect(mixedItem.latestCheckpoint?.step).toBe(200);

    const mixedResume = await world.invokeTrainer<{ ok: boolean; resumeCheckpointPath: string; wizardPatch: RunWizardPatch }>(
      'POST',
      '/runs/:id/resume',
      { params: { id: 'run-0031-mixed' }, body: { mode: 'resume' } },
    );
    expect(mixedResume.status).toBe(200);
    expect(path.basename(mixedResume.body.resumeCheckpointPath)).toBe('case_step_0200.safetensors');
    expect(readMiniSafetensorsTag(mixedResume.body.resumeCheckpointPath)).toBe('STEP_200_COMPLETE');
    const replayedReq = buildStartTrainRequest(
      applyRunConfigToWizardState(createDefaultWizardState({}), mixedResume.body.wizardPatch as unknown as Record<string, unknown>, {
        mode: 'resume',
        resumeCheckpointPath: mixedResume.body.resumeCheckpointPath,
      }),
    );
    expect(replayedReq.seed).toBe(0);
    expect(replayedReq.gradientCheckpointing).toBe(false);
    expect(replayedReq.cacheTextEmbeddings).toBe(false);
    expect(replayedReq.autoStopOnFinish).toBe(false);
    expect(replayedReq.disableSampling).toBe(false);
    expect(replayedReq.useDrive).toBe(false);

    for (const blockedId of ['run-0031-corrupt-only', 'run-0031-fail-trunc']) {
      const bItem = histRes.body.runs.find((r) => r.id === blockedId)!;
      expect(bItem.canResume, blockedId).toBe(false);
      expect(bItem.latestCheckpoint, blockedId).toBeNull();
      expect(bItem.resumeBlockedReason, blockedId).toContain('截断或损坏');
      const bResume = await world.invokeTrainer<{ ok: boolean; error?: string }>('POST', '/runs/:id/resume', {
        params: { id: blockedId },
      });
      expect(bResume.status, blockedId).toBe(400);
      expect(bResume.body.error, blockedId).toContain('截断或损坏');
    }

    // 4. POST /start blocks truncated/corrupt safetensors & truncated ZIP .pt BEFORE acquire (400, acquireCalls=0)
    const noTensorFile = path.join(world.rootDir, 'no_tensor.safetensors');
    const trailingFile = path.join(world.rootDir, 'trailing.safetensors');
    fs.writeFileSync(noTensorFile, buildCustomSafetensors('{}', Buffer.alloc(0)));
    fs.writeFileSync(trailingFile, Buffer.concat([complete96A, Buffer.from([1, 2, 3])]));

    const startWithPath = async (resumeCheckpointPath: string) =>
      world.invokeTrainer<{ ok: boolean; error?: string; run?: RunRecord }>('POST', '/start', {
        body: buildStartTrainRequest(
          applyProfileDefaultsRespectingDirty(
            createDefaultWizardState({
              datasetId: 'p09_0031_hist_ds',
              datasetProviderId: 'stelaxis.dataset-studio',
              jobName: 'start_0031_guard',
              hardware: 'L4',
              resumeCheckpointPath,
            }),
            anima,
            ['jobName', 'resumeCheckpointPath'],
          ),
        ),
      });

    world.compute.resetCounters();
    for (const badPath of [
      step300Trunc,
      noTensorFile,
      trailingFile,
      path.join(corruptOnlyDir, 'case_step_0250.pt'),
    ]) {
      const badRes = await startWithPath(badPath);
      expect(badRes.status, badPath).toBe(400);
    }
    expect(world.compute.acquireCalls).toBe(0);

    // Valid safetensors passes POST /start cleanly
    const okRes = await startWithPath(step200File);
    expect(okRes.status).toBe(200);
    const doneRun = await world.waitForRunTerminal(okRes.body.run!.id);
    expect(doneRun.status).toBe('completed');
  });

  it('renders 0031 FocusMonitor copy-source badges, Drive flush-failure fallback note, failure card-preserved banner, and RunHistoryDrawer truncated-model blocked hint in SSR', () => {
    const webReq = createRequire(path.resolve(TRAINER_PLUGIN_ROOT, '..', '..', 'apps', 'web', 'package.json'));
    const { renderToStaticMarkup } = webReq('react-dom/server') as {
      renderToStaticMarkup: (element: React.ReactElement) => string;
    };
    const host: PluginClientHost = {
      apiBase: '',
      fetchJson: async <T,>() => ({} as T),
      toast: () => undefined,
      pickDirectory: async () => null,
      pickFile: async () => null,
      openExternal: async () => undefined,
      subscribe: () => () => undefined,
      navigate: () => undefined,
    };
    const baseRun: RunRecord = {
      id: 'run-ui-0031',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'copy_verify_0031',
      status: 'completed',
      providerId: 'mock.compute',
      engineId: 'stelaxis.engine-headless-lora',
      session: { id: 's-0031', name: 'gpu-l4-0031', providerId: 'mock.compute', hardware: 'L4', status: 'running', reused: false },
      remoteRunDir: '/content/runs/run-ui-0031',
      logOffset: 0,
      config: { hardware: 'L4', useDrive: true },
      metrics: { step: 300, totalSteps: 300 },
      autoStop: true,
      startedAt: Date.now() - 5000,
      updatedAt: Date.now(),
      finishedAt: Date.now(),
    };
    const renderMonitor = (run: RunRecord, deliveredLoraFiles?: string[]) =>
      renderToStaticMarkup(
        React.createElement(FocusMonitor, {
          host,
          run,
          logs: [],
          samples: [],
          deliveredLoraFiles,
          canSampleNow: false,
          canGracefulStop: false,
          canResume: false,
          sampling: false,
          gracefulStopping: false,
          cancelling: false,
          confirmingDrive: false,
          resuming: false,
          onSampleNow: () => undefined,
          onGracefulStop: async () => true,
          onCancel: async () => true,
          onConfirmDrive: () => undefined,
          onReproduceRun: () => undefined,
          onResumeRun: () => undefined,
        }),
      );

    // 1. Local OK + Drive flush failed -> local badge, no Drive path, explicit fallback warning
    const localOnlyHtml = renderMonitor(
      {
        ...baseRun,
        metrics: {
          step: 300,
          totalSteps: 300,
          localOutputPath: 'C:/output/case__run-ui-0031',
          driveOutputPath: undefined,
          message: '训练完成，本机副本已核验并回传（Drive 同步或最终刷新失败，请以本机副本为准）',
        },
      },
      ['case_300.safetensors'],
    );
    expect(localOnlyHtml).toContain('data-testid="artifact-banner"');
    expect(localOnlyHtml).toContain('本机副本');
    expect(localOnlyHtml).toContain('1 个权重');
    expect(localOnlyHtml).toContain('data-testid="artifact-local-path"');
    expect(localOnlyHtml).not.toContain('data-testid="artifact-drive-path"');
    expect(localOnlyHtml).toContain('data-testid="artifact-drive-fallback-note"');
    expect(localOnlyHtml).toContain('Drive 同步或最终刷新失败，请以本机副本为准');

    // 2. Drive-only OK -> Drive badge, no local path, local fallback note
    const driveOnlyHtml = renderMonitor(
      {
        ...baseRun,
        metrics: {
          step: 300,
          totalSteps: 300,
          localOutputPath: undefined,
          driveOutputPath: '/content/drive/MyDrive/ai-toolkit/output/case__run-ui-0031',
          message: '训练完成，仅 Drive 副本已核验并落盘（本地回传未成功，请以 Drive 副本为准）',
        },
      },
      ['case_300.safetensors'],
    );
    expect(driveOnlyHtml).toContain('Drive 副本');
    expect(driveOnlyHtml).toContain('data-testid="artifact-drive-path"');
    expect(driveOnlyHtml).not.toContain('data-testid="artifact-local-path"');
    expect(driveOnlyHtml).toContain('data-testid="artifact-local-fallback-note"');

    // 3. Dual copies OK -> both paths & dual badge
    const dualHtml = renderMonitor(
      {
        ...baseRun,
        metrics: {
          step: 300,
          totalSteps: 300,
          localOutputPath: 'C:/output/case__run-ui-0031',
          driveOutputPath: '/content/drive/MyDrive/ai-toolkit/output/case__run-ui-0031',
          message: '训练完成，本机与 Drive 双副本均已核验并落盘',
        },
      },
      ['case_300.safetensors'],
    );
    expect(dualHtml).toContain('本机 + Drive 双副本');
    expect(dualHtml).toContain('data-testid="artifact-local-path"');
    expect(dualHtml).toContain('data-testid="artifact-drive-path"');

    // 4. Truncated safetensors / Drive flush failure -> red failure banner, card preserved badge, artifact-banner suppressed
    const flushFailHtml = renderMonitor(
      {
        ...baseRun,
        status: 'failed',
        metrics: {
          step: 300,
          totalSteps: 300,
          autoStopped: false,
          message: '本地分片下载失败：offline；目标文件已读回一致，但 Drive 最终落盘刷新失败（Mock flush failed: disk full），未计入有效回传（已保留云卡）',
        },
      },
      ['should_never_show.safetensors'],
    );
    expect(flushFailHtml).toContain('data-testid="run-failure-banner"');
    expect(flushFailHtml).toContain('data-testid="failure-card-preserved-badge"');
    expect(flushFailHtml).toContain('云卡已保留，未自动释放');
    expect(flushFailHtml).toContain('Mock flush failed: disk full');
    expect(flushFailHtml).not.toContain('data-testid="artifact-banner"');

    // 5. RunHistoryDrawer: truncated-model blocked item + Drive-only item
    const truncBlockedItem: UiRunHistoryItem = {
      run: { ...baseRun, id: 'run-ui-0031-trunc', status: 'failed' },
      localOutputPath: null,
      localOutputExists: false,
      latestCheckpoint: null,
      canResume: false,
      resumeBlockedReason: '本地产物目录中的模型文件已截断或损坏，无法自动续训',
      supportsResume: true,
      sampleCount: 0,
      lossHistory: [],
    };
    const driveOnlyHistItem: UiRunHistoryItem = {
      run: {
        ...baseRun,
        id: 'run-ui-0031-drive',
        status: 'completed',
        metrics: { step: 300, totalSteps: 300, driveOutputPath: '/content/drive/MyDrive/case__run-ui-0031-drive' },
      },
      localOutputPath: null,
      localOutputExists: false,
      latestCheckpoint: null,
      canResume: false,
      supportsResume: true,
      sampleCount: 0,
      lossHistory: [],
    };
    const drawerHtml = renderToStaticMarkup(
      React.createElement(RunHistoryDrawer, {
        open: true,
        onClose: () => undefined,
        items: [truncBlockedItem, driveOnlyHistItem],
        selectedRunId: null,
        loading: false,
        resumingRunId: null,
        onRefresh: () => undefined,
        onSelectRun: () => undefined,
        onReproduceRun: () => undefined,
        onResumeRun: () => undefined,
      }),
    );
    expect(drawerHtml).toContain('data-testid="history-resume-blocked-run-ui-0031-trunc"');
    expect(drawerHtml).toContain('截断或损坏');
    expect(drawerHtml).toMatch(/data-testid="history-resume-run-ui-0031-trunc"[^>]*\sdisabled=""/);
    expect(drawerHtml).toContain('Drive 副本');
    expect(drawerHtml).toContain('/content/drive/MyDrive/case__run-ui-0031-drive');
  });
});
