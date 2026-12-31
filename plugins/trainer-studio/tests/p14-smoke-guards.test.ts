import { compatibilityPath, manifestName } from './compatibilityPaths.js';
import { provideMockDeliveryInventory } from './deliveryFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type {
  AcquireGpuRequest,
  CapabilityRegistry,
  ComputeProvider,
  ComputeSession,
  DatasetProvider,
  Disposable,
  EnsureAssetsRequest,
  EnsureAssetsResult,
  ExecOptions,
  ExecResult,
  ModelProfile,
  StelaxisEvent,
  PluginContext,
  PluginManifest,
  PluginRouteDefinition,
  PluginServerModule,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  ScopedEventBus,
  SourceAccessCheckOptions,
  SourceAccessCheckResult,
  StorageCloudProvider,
  TrainingEngine,
  TrainingRecipe,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { isProtectedGpu, shouldReleaseOnPrelaunchFailure } from '../src/policy.js';
import {
  INTERNAL_SMOKE_PROBE_ID_KEY,
  SMOKE_RESULT_PREFIX,
  type SmokeCompletionRecord,
  type SmokeTestResult,
  type TrainerPreflightReport,
} from '../src/preflightTypes.js';
import { parseAndVerifySmokeCompletion } from '../src/smokeRecordParser.js';
import {
  buildLowVramSmokeAutoFix,
  executeCloudSmokeTest,
  parseSmokeMetrics,
  redactSmokeText,
  SMOKE_SLOW_WARNING_MULTIPLIER,
  smokeResultToCheckItem,
} from '../src/smokeTest.js';
import { isVerifiedSmokePass } from './compatibility-ui/PreflightDownloadBanner.js';
import { resolveDefaultEnableSmokeTest } from './compatibility-ui/wizardModels.js';
import { compatHarness } from './compatHarness.js';
import trainerPlugin, { evaluateTrainingEstimate } from '../src/server.js';

const TMP_PREFIX = 'stelaxis-p14-smoke-test-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..');

function makeMiniSafetensors(dataBytes = 48, fillByte = 0x5a): Buffer {
  const headerObj = { w: { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] } };
  let headerStr = JSON.stringify(headerObj);
  headerStr = headerStr.padEnd(Math.ceil(headerStr.length / 8) * 8, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length));
  return Buffer.concat([lenBuf, headerBuf, Buffer.alloc(dataBytes, fillByte)]);
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = Buffer.from([0x78, 0x01, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  return Buffer.concat([sig, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', Buffer.alloc(0))]);
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isSmokeScript(script: string): boolean {
  return (
    script.includes('STELAXIS_SMOKE_TEST_OK') ||
    script.includes('smoke_config.yaml') ||
    script.includes(SMOKE_RESULT_PREFIX) ||
    script.includes('.stelaxis_smoke_') ||
    script.includes('STELAXIS_SMOKE_ID') ||
    script.includes('[smoke]')
  );
}

function isLaunchScript(script: string): boolean {
  return script.includes('setsid bash') && script.includes('_run_train.sh');
}

function isInstallScript(script: string): boolean {
  return (
    !isSmokeScript(script) &&
    !isLaunchScript(script) &&
    (script.includes('ensure_venv') ||
      script.includes('stelaxis_trainer_kernel') ||
      script.includes('manager.spec.build_spec') ||
      script.includes('MOCK_UNSUPPORTED_INSTALL'))
  );
}

function isDiskCheckScript(script: string): boolean {
  return /\bdf\s+-[a-zA-Z]*[BPk]/.test(script);
}

function isVramProbeScript(script: string): boolean {
  return script.includes('nvidia-smi');
}

function extractSmokeContextFromScript(script: string): {
  runId: string;
  probeId: string;
  remoteRunDir: string;
  isolatedOutputDir: string;
} {
  const probeMatch =
    script.match(/STELAXIS_SMOKE_ID=(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9._-]+))/) ??
    script.match(/STELAXIS_SMOKE_PROBE_ID=(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9._-]+))/) ??
    script.match(/\.stelaxis_smoke_([A-Za-z0-9._-]+)/) ??
    script.match(/\b(smoke-[A-Za-z0-9._-]+)\b/);
  const probeId = probeMatch?.[1] || probeMatch?.[2] || probeMatch?.[3] || 'smoke-missing';

  const runMatch =
    script.match(/STELAXIS_RUN_ID=(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9._-]+))/) ??
    script.match(/\/content\/runs\/([A-Za-z0-9._-]+)/);
  const runId = runMatch?.[1] || runMatch?.[2] || runMatch?.[3] || 'run-missing';
  const remoteRunDir = `/content/runs/${runId}`;
  const isolatedOutputDir = `${remoteRunDir}/.stelaxis_smoke_${probeId}/output`;
  return { runId, probeId, remoteRunDir, isolatedOutputDir };
}

function formatSmokeRecordLine(record: Record<string, unknown>): string {
  return `${SMOKE_RESULT_PREFIX} ${JSON.stringify(record)}`;
}

function buildValidSmokeOkStdout(
  script: string,
  overrides: Partial<SmokeCompletionRecord> = {},
  extraLines: readonly string[] = [],
): string {
  const ctx = extractSmokeContextFromScript(script);
  const startStep = typeof overrides.startStep === 'number' ? overrides.startStep : 0;
  const endStep = typeof overrides.endStep === 'number' ? overrides.endStep : startStep + 1;
  const record: SmokeCompletionRecord = {
    version: 1,
    kind: 'one_step_train',
    status: 'ok',
    engine: 'stelaxis.engine-headless-lora',
    runId: ctx.runId,
    probeId: ctx.probeId,
    cuda: true,
    executedSteps: 1,
    startStep,
    endStep,
    totalSteps: endStep,
    forwardSteps: 1,
    backwardSteps: 1,
    optimizerSteps: 1,
    stepEvidenceSource: 'pytorch_hooks',
    peakVramGb: 14.6,
    peakVramSource: 'cuda_max_memory',
    stepDurationSec: 6.8,
    isolatedOutputDir: ctx.isolatedOutputDir,
    savedCheckpoints: 0,
    ...overrides,
  };
  const stepSec = typeof record.stepDurationSec === 'number' ? record.stepDurationSec.toFixed(2) : '6.80';
  return [
    ...extraLines,
    `1/1 [00:06<00:00, ${stepSec}s/it, loss: 0.12]`,
    formatSmokeRecordLine(record as unknown as Record<string, unknown>),
    '[+] STELAXIS_SMOKE_TEST_OK',
    '',
  ].join('\n');
}

function buildRawSmokeRecordStdout(
  script: string,
  patch: Record<string, unknown> = {},
  opts: { includeOkMarker?: boolean; extraLines?: readonly string[] } = {},
): string {
  const ctx = extractSmokeContextFromScript(script);
  const record: Record<string, unknown> = {
    version: 1,
    kind: 'one_step_train',
    status: 'ok',
    engine: 'stelaxis.engine-headless-lora',
    runId: ctx.runId,
    probeId: ctx.probeId,
    cuda: true,
    executedSteps: 1,
    startStep: 0,
    endStep: 1,
    totalSteps: 1,
    forwardSteps: 1,
    backwardSteps: 1,
    optimizerSteps: 1,
    stepEvidenceSource: 'pytorch_hooks',
    peakVramGb: 14.6,
    peakVramSource: 'cuda_max_memory',
    stepDurationSec: 6.8,
    isolatedOutputDir: ctx.isolatedOutputDir,
    savedCheckpoints: 0,
  };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete record[key];
    else record[key] = value;
  }
  const lines = [
    ...(opts.extraLines ?? []),
    formatSmokeRecordLine(record),
    ...(opts.includeOkMarker === false ? [] : ['[+] STELAXIS_SMOKE_TEST_OK']),
    '',
  ];
  return lines.join('\n');
}

type LoadedSiblingPlugin = {
  rootDir: string;
  manifest: PluginManifest;
  plugin: PluginServerModule;
};

const siblingPluginCache = new Map<string, Promise<LoadedSiblingPlugin>>();

function loadRealSiblingPlugin(dirName: string): Promise<LoadedSiblingPlugin> {
  const cached = siblingPluginCache.get(dirName);
  if (cached) return cached;
  const loading = (async () => {
    const rootDir = compatibilityPath(WORKSPACE_PLUGINS_ROOT, dirName);
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, manifestName(dirName)), 'utf8')) as PluginManifest;
    const entryPath = path.join(rootDir, 'src', 'server.ts');
    const loaded = (await import(pathToFileURL(entryPath).href)) as { default: PluginServerModule };
    return { rootDir, manifest, plugin: loaded.default };
  })();
  siblingPluginCache.set(dirName, loading);
  return loading;
}

function createUnsupportedMockEngine(opts: {
  id: string;
  displayName?: string;
  mode: 'no_method' | 'empty_script' | 'unsupported_record';
}): TrainingEngine {
  const recipe: TrainingRecipe = {
    id: `${opts.id}_recipe`,
    engineId: opts.id,
    name: `${opts.displayName ?? opts.id} Recipe`,
    modelArch: 'custom',
    description: 'Adversarial mock engine without controlled 1-step smoke support',
    recommendedGpu: 'L4',
    minVramGb: 16,
    estimatedSecPerStepL4: 4.0,
    schemaVersion: 1,
    isBuiltin: true,
    defaultConfig: {
      steps: 100,
      learningRate: 1e-4,
      loraRank: 16,
      batchSize: 1,
      gradAccum: 1,
      saveEvery: 50,
      resolution: 512,
      quantizeMode: 'qfloat8',
      disableSampling: true,
      cacheTextEmbeddings: false,
    },
    advancedFields: [],
    warnings: [],
  };
  const base: TrainingEngine = {
    id: opts.id,
    displayName: opts.displayName ?? `Mock Unsupported Engine (${opts.mode})`,
    description: 'Mock engine for 0033 unsupported smoke guard tests',
    getVersionInfo: async () => ({ pinnedRef: 'v1.0.0', mode: 'pinned' }),
    listRecipes: async () => [recipe],
    importRecipe: async (r) => r,
    buildInstallScript: () => 'echo MOCK_UNSUPPORTED_INSTALL',
    buildJobFiles: () => [],
    buildLaunchScript: () => '#!/usr/bin/env bash\necho MOCK_LAUNCH\n',
    parseLogLine: () => null,
  };
  if (opts.mode === 'empty_script') {
    base.buildSmokeTestScript = () => '   \n';
  } else if (opts.mode === 'unsupported_record') {
    base.buildSmokeTestScript = (spec, runCtx) => {
      const probeId = typeof spec.extraConfig?.[INTERNAL_SMOKE_PROBE_ID_KEY] === 'string'
        ? spec.extraConfig[INTERNAL_SMOKE_PROBE_ID_KEY]
        : 'smoke-unsupported';
      return [
        '#!/usr/bin/env bash',
        `# STELAXIS_RUN_ID='${runCtx.runId}' STELAXIS_SMOKE_ID='${probeId}'`,
        `echo '${SMOKE_RESULT_PREFIX} {"version":1,"kind":"unsupported","status":"unsupported","engine":"${opts.id}","runId":"${runCtx.runId}","probeId":"${probeId}","cuda":false,"executedSteps":0,"reason":"unsupported"}'`,
        'exit 3',
      ].join('\n');
    };
  }
  return base;
}

interface MockComputeBehavior {
  liveSessions?: ComputeSession[];
  acquireSessionOverride?: Partial<ComputeSession>;
  remoteFreeBytes?: number;
  remoteVramMib?: number;
  onAcquire?: (req: AcquireGpuRequest, signal?: AbortSignal) => Promise<ComputeSession | null | undefined>;
  onExec?: (session: ComputeSession, script: string, opts?: ExecOptions) => Promise<ExecResult | null | undefined> | ExecResult | null | undefined;
  onPackAndUploadDir?: (session: ComputeSession, localDir: string, remoteDir: string, opts?: { signal?: AbortSignal }) => Promise<{ fileCount: number; archiveBytes: number }>;
  onRelease?: (session: ComputeSession) => Promise<void>;
}

interface MockStorageBehavior {
  onEnsureAssets?: (req: EnsureAssetsRequest) => Promise<EnsureAssetsResult>;
  onCheckSourceAccess?: (opts: SourceAccessCheckOptions) => Promise<SourceAccessCheckResult>;
}

interface MockComputeHarness {
  provider: ComputeProvider;
  acquireCalls: number;
  releaseCalls: number;
  packAndUploadCalls: number;
  releasedSessions: ComputeSession[];
  execCalls: Array<{ script: string; opts?: ExecOptions }>;
  smokeExecCalls: Array<{ script: string; opts?: ExecOptions }>;
  installExecCalls: Array<{ script: string; opts?: ExecOptions }>;
  launchExecCalls: Array<{ script: string; opts?: ExecOptions }>;
  uploadedFiles: Map<string, string>;
  uploadEvents: Array<{ remotePath: string; content: string; execCountAtUpload: number }>;
  setBehavior: (patch: Partial<MockComputeBehavior>) => void;
  resetCounters: () => void;
}

interface RouteResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

interface SmokeGuardMetrics {
  message?: string;
  autoStopped?: boolean;
  preflightOk?: boolean;
  smokeSummary?: SmokeTestResult;
  preflightReport?: TrainerPreflightReport;
  preflightAction?: {
    kind: string;
    label: string;
    autoFixPatch?: Record<string, unknown>;
  };
}

interface SmokeTestWorld {
  rootDir: string;
  trainerDataDir: string;
  registry: CapabilityRegistry;
  runs: RunOrchestratorPort;
  events: ScopedEventBus;
  compute: MockComputeHarness;
  storageEnsureCalls: number;
  setCoreSetting: (key: string, value: unknown) => void;
  setStorageBehavior: (patch: Partial<MockStorageBehavior>) => void;
  invokeTrainer: <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ) => Promise<RouteResponse<T>>;
  waitForRunTerminal: (runId: string, timeoutMs?: number) => Promise<RunRecord>;
  waitForRunStatus: (runId: string, status: RunRecord['status'], timeoutMs?: number) => Promise<RunRecord>;
  cleanup: () => void;
}

const activeCleanups: Array<() => void> = [];
let preExistingTmpDirs = new Set<string>();

beforeAll(async () => {
  preExistingTmpDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)));
  await Promise.all([
    loadRealSiblingPlugin('dataset-studio'),
    loadRealSiblingPlugin('engine-headless-lora'),
  ]);
}, 30_000);

afterEach(() => {
  while (activeCleanups.length > 0) activeCleanups.pop()?.();
});

afterAll(() => {
  const leaked = fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith(TMP_PREFIX) && !preExistingTmpDirs.has(n));
  expect(leaked).toEqual([]);
});

function defaultVramMibForHardware(hardware: string, gpuName?: string): number {
  if (hardware === 'G4' || /RTX\s*PRO\s*6000/i.test(gpuName ?? '')) return 98304;
  if (hardware === 'H100') return 81920;
  if (hardware === 'A100') return 40960;
  if (hardware === 'T4') return 15360;
  return 23040;
}

function createMockComputeHarness(initial: MockComputeBehavior = {}): MockComputeHarness {
  let behavior: MockComputeBehavior = {
    remoteFreeBytes: 120 * 1024 ** 3,
    ...initial,
  };
  let acquireCalls = 0;
  let releaseCalls = 0;
  let packAndUploadCalls = 0;
  const releasedSessions: ComputeSession[] = [];
  const execCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const smokeExecCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const installExecCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const launchExecCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const uploadedFiles = new Map<string, string>();
  const uploadEvents: Array<{ remotePath: string; content: string; execCountAtUpload: number }> = [];

  const provider: ComputeProvider = {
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
    acquire: async (req, _onProgress, signal) => {
      acquireCalls += 1;
      if (behavior.onAcquire) {
        const custom = await behavior.onAcquire(req, signal);
        if (custom) return custom;
      }
      const matched = req.reuseSession
        ? (behavior.liveSessions ?? []).find((s) => s.name === req.reuseSession)
        : undefined;
      const hw = matched?.hardware ?? behavior.acquireSessionOverride?.hardware ?? req.hardware;
      const gpuName = matched?.gpuName ?? behavior.acquireSessionOverride?.gpuName;
      return {
        id: matched?.id ?? behavior.acquireSessionOverride?.id ?? `sess-${acquireCalls}`,
        name: req.reuseSession || behavior.acquireSessionOverride?.name || `mock-gpu-${acquireCalls}`,
        providerId: 'mock.compute',
        hardware: hw,
        gpuName,
        vramMib: matched?.vramMib ?? behavior.acquireSessionOverride?.vramMib ?? defaultVramMibForHardware(hw, gpuName),
        status: 'running',
        reused: Boolean(req.reuseSession || matched?.reused || behavior.acquireSessionOverride?.reused),
      };
    },
    release: async (session) => {
      releaseCalls += 1;
      releasedSessions.push(structuredClone(session));
      if (behavior.onRelease) await behavior.onRelease(session);
    },
    extend: async () => ({ ok: true }),
    exec: async (session, script, opts): Promise<ExecResult> => {
      execCalls.push({ script, opts });
      if (isSmokeScript(script)) smokeExecCalls.push({ script, opts });
      if (isInstallScript(script)) installExecCalls.push({ script, opts });
      if (isLaunchScript(script)) launchExecCalls.push({ script, opts });

      if (behavior.onExec) {
        const custom = await behavior.onExec(session, script, opts);
        if (custom) return custom;
      }
      if (isVramProbeScript(script)) {
        const vramMib = behavior.remoteVramMib ?? session.vramMib ?? defaultVramMibForHardware(session.hardware, session.gpuName);
        return { ok: true, exitCode: 0, stdout: `${vramMib}\n`, stderr: '' };
      }
      if (isDiskCheckScript(script)) {
        const freeBytes = behavior.remoteFreeBytes ?? 120 * 1024 ** 3;
        const freeKb = Math.floor(freeBytes / 1024);
        const out = script.includes('-k')
          ? `Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay ${freeKb + 1024} 1024 ${freeKb} 1% /content\n`
          : `Filesystem 1B-blocks Used Available Capacity Mounted on\noverlay ${freeBytes + 1048576} 1048576 ${freeBytes} 1% /content\n`;
        return { ok: true, exitCode: 0, stdout: out, stderr: '' };
      }
      if (isSmokeScript(script)) {
        return {
          ok: true,
          exitCode: 0,
          stdout: buildValidSmokeOkStdout(script),
          stderr: '',
        };
      }
      if (script.includes('STELAXIS_POLL:')) {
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
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    uploadFile: async (_session, localPath, remotePath) => {
      const content = fs.readFileSync(localPath, 'utf8');
      uploadedFiles.set(remotePath, content);
      uploadEvents.push({ remotePath, content, execCountAtUpload: execCalls.length });
    },
    downloadFile: async () => undefined,
    packAndUploadDir: async (session, localDir, remoteDir, opts) => {
      packAndUploadCalls += 1;
      if (behavior.onPackAndUploadDir) return behavior.onPackAndUploadDir(session, localDir, remoteDir, opts);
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
    get releaseCalls() { return releaseCalls; },
    get packAndUploadCalls() { return packAndUploadCalls; },
    releasedSessions,
    execCalls,
    smokeExecCalls,
    installExecCalls,
    launchExecCalls,
    uploadedFiles,
    uploadEvents,
    setBehavior: (patch) => { behavior = { ...behavior, ...patch }; },
    resetCounters: () => {
      acquireCalls = 0;
      releaseCalls = 0;
      packAndUploadCalls = 0;
      releasedSessions.length = 0;
      execCalls.length = 0;
      smokeExecCalls.length = 0;
      installExecCalls.length = 0;
      launchExecCalls.length = 0;
      uploadedFiles.clear();
      uploadEvents.length = 0;
    },
  };
}

async function createSmokeTestWorld(opts: {
  enableStorageCloud?: boolean;
  computeBehavior?: MockComputeBehavior;
  storageBehavior?: MockStorageBehavior;
  extraEngines?: readonly TrainingEngine[];
} = {}): Promise<SmokeTestWorld> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const appDataRoot = path.join(rootDir, 'app-data');
  const datasetsRoot = path.join(appDataRoot, 'datasets');
  const trainerDataDir = path.join(appDataRoot, 'plugins', 'stelaxis.trainer-studio');
  const headlessDataDir = path.join(appDataRoot, 'plugins', 'stelaxis.engine-headless-lora');
  fs.mkdirSync(datasetsRoot, { recursive: true });
  fs.mkdirSync(trainerDataDir, { recursive: true });
  fs.mkdirSync(headlessDataDir, { recursive: true });

  const dsDir = path.join(datasetsRoot, 'smoke_ds');
  fs.mkdirSync(dsDir, { recursive: true });
  fs.writeFileSync(path.join(dsDir, 'img_01.png'), createValidPngBuffer(1024, 1024));
  fs.writeFileSync(path.join(dsDir, 'img_01.txt'), 'trigger_word, portrait, clean lighting', 'utf8');
  fs.writeFileSync(path.join(dsDir, 'img_02.png'), createValidPngBuffer(1024, 1024));
  fs.writeFileSync(path.join(dsDir, 'img_02.txt'), 'trigger_word, full body, studio', 'utf8');

  const computeProviders = new Map<string, ComputeProvider>();
  const trainingEngines = new Map<string, TrainingEngine>();
  const datasetProviders = new Map<string, DatasetProvider>();
  const storageProviders = new Map<string, StorageCloudProvider>();
  const workflowPorts = new Map<string, WorkflowAutomationPort>();

  const registry: CapabilityRegistry = {
    registerComputeProvider(p) { computeProviders.set(p.id, p); return { dispose: () => { computeProviders.delete(p.id); } }; },
    getComputeProvider: (id) => (id ? computeProviders.get(id) ?? null : Array.from(computeProviders.values())[0] ?? null),
    listComputeProviders: () => Array.from(computeProviders.values()),
    registerTrainingEngine(e) { trainingEngines.set(e.id, e); return { dispose: () => { trainingEngines.delete(e.id); } }; },
    getTrainingEngine: (id) => trainingEngines.get(id) ?? null,
    listTrainingEngines: () => Array.from(trainingEngines.values()),
    registerDatasetProvider(p) { datasetProviders.set(p.id, p); return { dispose: () => { datasetProviders.delete(p.id); } }; },
    getDatasetProvider: (id) => (id ? datasetProviders.get(id) ?? null : Array.from(datasetProviders.values())[0] ?? null),
    listDatasetProviders: () => Array.from(datasetProviders.values()),
    registerStorageProvider(p) { storageProviders.set(p.id, p); return { dispose: () => { storageProviders.delete(p.id); } }; },
    getStorageProvider: (id) => (id ? storageProviders.get(id) ?? null : Array.from(storageProviders.values())[0] ?? null),
    listStorageProviders: () => Array.from(storageProviders.values()),
    registerWorkflowPort(p) { workflowPorts.set(p.id, p); return { dispose: () => { workflowPorts.delete(p.id); } }; },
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
      const rec: RunRecord = { ...structuredClone(input), logOffset: 0, startedAt: now, updatedAt: now, finishedAt: null };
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
      return { dispose: () => { if (grabLockOwner === ownerId) grabLockOwner = null; } };
    },
    registerReattachHandler: () => ({ dispose: () => undefined }),
  };

  const allDisposables: Disposable[] = [];
  const trainerRoutes = new Map<string, PluginRouteDefinition>();
  const coreSettings: Record<string, unknown> = { outputDir: path.join(appDataRoot, 'output') };

  const makePluginCtx = (manifest: PluginManifest, pluginRootDir: string, pluginDataDir: string, captureRoutes: boolean): PluginContext => {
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
        if (captureRoutes) trainerRoutes.set(`${route.method} ${route.path}`, route);
        return { dispose: () => { if (captureRoutes) trainerRoutes.delete(`${route.method} ${route.path}`); } };
      },
      registerInterval: () => ({ dispose: () => undefined }),
      registerDiagnostic: () => ({ dispose: () => undefined }),
    };
    allDisposables.push({ dispose: () => { while (subscriptions.length > 0) subscriptions.pop()?.dispose(); } });
    return ctx;
  };

  const compute = createMockComputeHarness(opts.computeBehavior);
  allDisposables.push(registry.registerComputeProvider(compute.provider));

  let storageBehavior: MockStorageBehavior = { ...(opts.storageBehavior ?? {}) };
  let storageEnsureCalls = 0;
  if (opts.enableStorageCloud !== false) {
    allDisposables.push(
      registry.registerStorageProvider({
        id: 'stelaxis.storage-cloud',
        displayName: 'Mock Storage Cloud',
        ensureAssetsOnSession: async (req) => {
          storageEnsureCalls += 1;
          if (storageBehavior.onEnsureAssets) return storageBehavior.onEnsureAssets(req);
          const resolvedPaths: Record<string, string> = {};
          for (const asset of req.assets) {
            resolvedPaths[asset.role] = `${req.remoteTargetDir}/${asset.role}.safetensors`;
          }
          return { ok: true, resolvedPaths, cacheHits: req.assets.length, downloadedBytes: 0, elapsedMs: 120 };
        },
        listCachedModels: async () => [],
        evictCacheEntry: async () => false,
        archiveArtifacts: async () => ({ ok: true, destinations: [] }),
        checkSourceAccess: async (checkOpts) => {
          if (storageBehavior.onCheckSourceAccess) return storageBehavior.onCheckSourceAccess(checkOpts);
          return { ok: true, detail: 'ok' };
        },
      }),
    );
  }

  const ds = await loadRealSiblingPlugin('dataset-studio');
  await ds.plugin.activate(makePluginCtx(ds.manifest, ds.rootDir, path.join(appDataRoot, 'plugins', ds.manifest.id), false));
  const headless = await loadRealSiblingPlugin('engine-headless-lora');
  await headless.plugin.activate(makePluginCtx(headless.manifest, headless.rootDir, headlessDataDir, false));
  for (const extraEng of opts.extraEngines ?? []) {
    allDisposables.push(registry.registerTrainingEngine(extraEng));
  }

  const trainerManifest = JSON.parse(fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8')) as PluginManifest;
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

  const waitForRunStatus = async (runId: string, target: RunRecord['status'], timeoutMs = 5000): Promise<RunRecord> => {
    const cur = runs.getRun(runId);
    if (cur?.status === target) return cur;
    return new Promise<RunRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error(`Timed out waiting for status=${target} on ${runId} (last=${runs.getRun(runId)?.status})`));
      }, timeoutMs);
      const sub = events.on('run.updated', (ev) => {
        if (ev.run.id === runId && ev.run.status === target) {
          clearTimeout(timer);
          sub.dispose();
          resolve(ev.run);
        }
      });
    });
  };

  const waitForRunTerminal = async (runId: string, timeoutMs = 5000): Promise<RunRecord> => {
    const isTerminal = (r: RunRecord | null): r is RunRecord =>
      Boolean(r && (r.status === 'completed' || r.status === 'stopped' || r.status === 'failed'));
    const cur = runs.getRun(runId);
    if (isTerminal(cur)) return cur;
    return new Promise<RunRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error(`Timed out waiting for terminal state on ${runId} (last=${runs.getRun(runId)?.status})`));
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
    trainerDataDir,
    registry,
    runs,
    events,
    compute,
    get storageEnsureCalls() { return storageEnsureCalls; },
    setCoreSetting: (k, v) => { coreSettings[k] = v; },
    setStorageBehavior: (patch) => { storageBehavior = { ...storageBehavior, ...patch }; },
    invokeTrainer,
    waitForRunTerminal,
    waitForRunStatus,
    cleanup,
  };
}

function baseStartPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobName: 'smoke_guard_job',
    engineId: 'stelaxis.engine-headless-lora',
    profileId: 'anima',
    datasetId: 'smoke_ds',
    providerId: 'mock.compute',
    hardware: 'L4',
    steps: 200,
    resolution: 1024,
    batchSize: 1,
    loraRank: 32,
    quantizeMode: 'qfloat8',
    cacheTextEmbeddings: false,
    autoStopOnFinish: true,
    ...overrides,
  };
}

function extractAutoFixPatch(metrics: SmokeGuardMetrics): Record<string, unknown> | undefined {
  return (
    metrics.smokeSummary?.autoFixPatch ??
    metrics.preflightAction?.autoFixPatch ??
    metrics.preflightReport?.autoFixPatch ??
    metrics.preflightReport?.blockingCheck?.action?.autoFixPatch
  );
}

function makeUnitSmokeContext(engine: TrainingEngine, profile: ModelProfile) {
  const session: ComputeSession = {
    id: 'sess-unit',
    name: 'unit-l4',
    providerId: 'mock.compute',
    hardware: 'L4',
    gpuName: 'NVIDIA L4',
    vramMib: 23040,
    status: 'running',
    reused: false,
  };
  const runCtx = {
    runId: 'run-unit-0033',
    remoteRunDir: '/content/runs/run-unit-0033',
    remoteDatasetDir: '/content/runs/run-unit-0033/dataset',
    remoteOutputDir: '/content/runs/run-unit-0033/output',
    remoteSecretsPath: '/content/runs/run-unit-0033/smoke_secrets.env',
    driveOutputDir: '/content/drive/MyDrive/ai-toolkit/output/unit__run-unit-0033',
  };
  const remoteSpec = {
    runId: runCtx.runId,
    jobName: 'unit_job',
    engineId: engine.id,
    recipeId: profile.id,
    datasetId: 'smoke_ds',
    datasetName: 'smoke_ds',
    datasetRemotePath: runCtx.remoteDatasetDir,
    triggerWord: '',
    steps: 100,
    learningRate: 1e-4,
    loraRank: 32,
    batchSize: 1,
    gradAccum: 1,
    saveEvery: 100,
    resolution: 1024,
    disableSampling: true,
    cacheTextEmbeddings: false,
    extraConfig: { quantizeMode: 'qfloat8' } as Record<string, unknown>,
  };
  return { session, runCtx, remoteSpec };
}

describe('P14 adversarial: 1-step smoke lifecycle, OOM/ImportError/slowWarning, disable toggle', () => {
  it('runs smoke by default on a brand-new profile, records smokeSeenProfileIds on pass, and skips by default on second run', async () => {
    const world = await createSmokeTestWorld();
    const catBefore = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(catBefore.status).toBe(200);
    expect(catBefore.body.smokeSeenProfileIds ?? []).not.toContain('anima');

    // Run 1: omit enableSmokeTest -> brand-new profile must execute smoke before launch
    const start1 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload(),
    });
    expect(start1.status).toBe(200);
    expect(start1.body.ok).toBe(true);
    const run1 = await world.waitForRunTerminal(start1.body.run!.id);
    expect(run1.status).toBe('completed');
    expect(world.compute.smokeExecCalls.length).toBe(1);
    expect(world.compute.launchExecCalls.length).toBe(1);

    const probeId1 = extractSmokeContextFromScript(world.compute.smokeExecCalls[0]!.script).probeId;
    expect(probeId1).not.toBe('smoke-missing');

    const smokeIdx = world.compute.execCalls.findIndex((c) => isSmokeScript(c.script));
    const launchIdx = world.compute.execCalls.findIndex((c) => isLaunchScript(c.script));
    expect(smokeIdx).toBeGreaterThanOrEqual(0);
    expect(launchIdx).toBeGreaterThan(smokeIdx);

    const m1 = run1.metrics as SmokeGuardMetrics;
    expect(m1.smokeSummary?.ok).toBe(true);
    expect(m1.smokeSummary?.executed).toBe(true);
    expect(m1.smokeSummary?.executedSteps).toBe(1);
    expect(m1.smokeSummary?.startStep).toBe(0);
    expect(m1.smokeSummary?.endStep).toBe(1);
    expect(m1.smokeSummary?.totalSteps).toBe(1);
    expect(m1.smokeSummary?.stepEvidenceSource).toBe('pytorch_hooks');
    expect(m1.smokeSummary?.probeId).toBe(probeId1);
    expect(m1.smokeSummary?.peakVramSource).toBe('cuda_max_memory');
    expect(m1.smokeSummary?.oomDetected).toBeFalsy();
    expect(m1.smokeSummary?.importError).toBeFalsy();
    expect(m1.smokeSummary?.slowWarning).toBeFalsy();

    // Catalog now exposes anima as smoke-seen
    const catAfter = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(catAfter.body.smokeSeenProfileIds).toContain('anima');

    // Run 2: omit enableSmokeTest on already-seen profile -> smoke skipped by default
    world.compute.resetCounters();
    const start2 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'smoke_guard_second' }),
    });
    expect(start2.status).toBe(200);
    const run2 = await world.waitForRunTerminal(start2.body.run!.id);
    expect(run2.status).toBe('completed');
    expect(world.compute.smokeExecCalls.length).toBe(0);
    expect(world.compute.launchExecCalls.length).toBe(1);

    // Run 3: explicit enableSmokeTest: true forces smoke even for seen profile with a fresh probeId
    world.compute.resetCounters();
    const start3 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'smoke_guard_forced', enableSmokeTest: true }),
    });
    expect(start3.status).toBe(200);
    const run3 = await world.waitForRunTerminal(start3.body.run!.id);
    expect(run3.status).toBe('completed');
    expect(world.compute.smokeExecCalls.length).toBe(1);
    expect(world.compute.launchExecCalls.length).toBe(1);
    const probeId3 = extractSmokeContextFromScript(world.compute.smokeExecCalls[0]!.script).probeId;
    expect(probeId3).not.toBe(probeId1);
  }, 30_000);

  it('rejects non-boolean enableSmokeTest with 400 and zero acquireCalls, and skips smoke on enableSmokeTest: false without marking profile seen', async () => {
    const world = await createSmokeTestWorld();
    const badType = await world.invokeTrainer<{ ok: boolean; error?: string }>('POST', '/start', {
      body: baseStartPayload({ enableSmokeTest: 'false' }),
    });
    expect(badType.status).toBe(400);
    expect(badType.body.ok).toBe(false);
    expect(world.compute.acquireCalls).toBe(0);

    const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ enableSmokeTest: false }),
    });
    expect(start.status).toBe(200);
    const run = await world.waitForRunTerminal(start.body.run!.id);
    expect(run.status).toBe('completed');
    expect(world.compute.smokeExecCalls.length).toBe(0);
    expect(world.compute.launchExecCalls.length).toBe(1);

    const m = run.metrics as SmokeGuardMetrics;
    if (m.smokeSummary) {
      expect(m.smokeSummary.ok).toBe(true);
      expect(m.smokeSummary.executed).toBe(false);
    }
    const cat = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(cat.body.smokeSeenProfileIds ?? []).not.toContain('anima');
  });

  it('emits slowWarning when smoke step duration exceeds 2.5x estimate without blocking launch', async () => {
    // anima estimatedSecPerStepL4 = 7.5 -> 2.5x threshold is 18.75s; report 24.5s/it with valid record
    const world = await createSmokeTestWorld({
      computeBehavior: {
        onExec: (_session, script) => {
          if (!isSmokeScript(script)) return null;
          return {
            ok: true,
            exitCode: 0,
            stdout: buildValidSmokeOkStdout(script, {
              peakVramGb: 15.2,
              peakVramSource: 'cuda_max_memory',
              stepDurationSec: 24.5,
            }),
            stderr: '',
          };
        },
      },
    });

    const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ enableSmokeTest: true }),
    });
    expect(start.status).toBe(200);
    const run = await world.waitForRunTerminal(start.body.run!.id);
    expect(run.status).toBe('completed');
    expect(world.compute.smokeExecCalls.length).toBe(1);
    expect(world.compute.launchExecCalls.length).toBe(1);

    const m = run.metrics as SmokeGuardMetrics;
    expect(m.smokeSummary?.ok).toBe(true);
    expect(m.smokeSummary?.executed).toBe(true);
    expect(m.smokeSummary?.slowWarning).toBe(true);
    expect(m.smokeSummary?.stepDurationSec ?? 0).toBeGreaterThan(18.75);
  });

  it('blocks launch on smoke CUDA OOM, emits a genuinely VRAM-reducing autoFixPatch, redacts secrets, and keeps fresh L4', async () => {
    const fakeSecret = 'hf_smoke_oom_secret_token_999888';
    const oomTraceback = [
      'Traceback (most recent call last):',
      '  File "/content/stelaxis_trainer_kernel/run.py", line 142, in <module>',
      '    main()',
      '  File "/content/stelaxis_trainer_kernel/toolkit/train.py", line 418, in step',
      `    # token=${fakeSecret}`,
      '    loss.backward()',
      'torch.cuda.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.40 GiB (GPU 0; 22.49 GiB total capacity; 20.11 GiB already allocated)',
    ].join('\n');

    const world = await createSmokeTestWorld({
      computeBehavior: {
        onExec: (_session, script) => {
          if (!isSmokeScript(script)) return null;
          return {
            ok: false,
            exitCode: 1,
            stdout: '[smoke] GPU=NVIDIA L4 VRAM=22.5GB\n',
            stderr: oomTraceback,
            error: oomTraceback,
          };
        },
      },
    });
    world.setCoreSetting('hfToken', fakeSecret);

    const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(start.status).toBe(200);
    const run = await world.waitForRunTerminal(start.body.run!.id);

    expect(run.status).toBe('failed');
    expect(world.compute.smokeExecCalls.length).toBe(1);
    expect(world.compute.launchExecCalls.length).toBe(0);
    expect(world.compute.releaseCalls).toBe(0);

    const m = run.metrics as SmokeGuardMetrics;
    expect(m.autoStopped).toBe(false);
    expect(m.smokeSummary?.ok).toBe(false);
    expect(m.smokeSummary?.executed).toBe(true);
    expect(m.smokeSummary?.oomDetected).toBe(true);

    // Must not dump raw Python Traceback or leak secrets
    const serialized = JSON.stringify({ metrics: m, logs: world.runs.listLogs(run.id) });
    expect(serialized).not.toContain(fakeSecret);
    expect(m.smokeSummary?.detail ?? '').not.toContain('Traceback (most recent call last)');
    expect(m.message ?? '').not.toContain('Traceback (most recent call last)');

    // autoFixPatch must exist, contain no forbidden keys, and genuinely reduce estimated VRAM
    const patch = extractAutoFixPatch(m);
    expect(patch).toBeTruthy();
    expect(Object.keys(patch ?? {}).length).toBeGreaterThan(0);
    expect(patch).not.toHaveProperty('jobName');
    expect(patch).not.toHaveProperty('datasetId');

    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const profiles = await engine.listModelProfiles!();
    const anima = profiles.find((p) => p.id === 'anima')!;
    const beforeCfg = {
      steps: 200,
      resolution: 1024,
      batchSize: 1,
      loraRank: 32,
      quantizeMode: 'qfloat8',
      cacheTextEmbeddings: false,
    };
    const estBefore = evaluateTrainingEstimate({ engine, profile: anima, hardware: 'L4', config: beforeCfg });
    const estAfter = evaluateTrainingEstimate({
      engine,
      profile: anima,
      hardware: 'L4',
      config: { ...beforeCfg, ...(patch ?? {}) },
    });
    expect(estAfter.estimatedVramGb).toBeLessThan(estBefore.estimatedVramGb);
    expect(estAfter.conflicts.filter((c) => c.severity === 'error')).toHaveLength(0);

    // Failed smoke must NOT mark profile as seen
    const cat = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(cat.body.smokeSeenProfileIds ?? []).not.toContain('anima');

    // Secret cleanup rm -f with ignoreCancel: true must have run for both secrets.env and smoke_secrets.env
    const cleanupExec = world.compute.execCalls.find(
      (c) => c.script.startsWith('rm -f ') && c.script.includes('secrets.env') && c.opts?.ignoreCancel === true,
    );
    expect(cleanupExec).toBeTruthy();
    expect(cleanupExec?.script).toContain('smoke_secrets.env');
  });

  it('blocks launch on ModuleNotFoundError and ImportError with concise reason and zero Traceback dump', async () => {
    const cases = [
      {
        label: 'ModuleNotFoundError',
        stderr: [
          'Traceback (most recent call last):',
          '  File "/content/stelaxis_trainer_kernel/run.py", line 12, in <module>',
          '    from toolkit.job import run_job',
          '  File "/content/stelaxis_trainer_kernel/toolkit/job.py", line 8, in <module>',
          '    import bitsandbytes as bnb',
          "ModuleNotFoundError: No module named 'bitsandbytes'",
        ].join('\n'),
      },
      {
        label: 'ImportError',
        stderr: [
          'Traceback (most recent call last):',
          '  File "/content/stelaxis_trainer_kernel/run.py", line 18, in <module>',
          '    from diffusers import AnimaPipeline',
          "ImportError: cannot import name 'AnimaPipeline' from 'diffusers'",
        ].join('\n'),
      },
    ];

    for (const tc of cases) {
      const world = await createSmokeTestWorld({
        computeBehavior: {
          onExec: (_session, script) => {
            if (!isSmokeScript(script)) return null;
            return { ok: false, exitCode: 1, stdout: '', stderr: tc.stderr, error: tc.stderr };
          },
        },
      });
      const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({ jobName: `smoke_${tc.label}`, enableSmokeTest: true, autoStopOnFinish: true }),
      });
      expect(start.status).toBe(200);
      const run = await world.waitForRunTerminal(start.body.run!.id);
      expect(run.status).toBe('failed');
      expect(world.compute.launchExecCalls.length).toBe(0);
      expect(world.compute.releaseCalls).toBe(0);

      const m = run.metrics as SmokeGuardMetrics;
      expect(m.smokeSummary?.ok).toBe(false);
      expect(m.smokeSummary?.executed).toBe(true);
      expect(m.smokeSummary?.importError).toBe(true);
      expect(m.smokeSummary?.oomDetected).toBeFalsy();
      expect(m.smokeSummary?.detail ?? '').not.toContain('Traceback (most recent call last)');
      expect(m.smokeSummary?.detail ?? '').not.toContain('File "/content/');
      expect((m.smokeSummary?.detail ?? '').length).toBeLessThanOrEqual(240);
      expect(m.message ?? '').not.toContain('Traceback (most recent call last)');

      const cat = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(cat.body.smokeSeenProfileIds ?? []).not.toContain('anima');
      world.cleanup();
    }
  });
});

describe('P14 adversarial: G4 / RTX PRO 6000 / reused GPU absolute zero-release guard', () => {
  const oomExec = (_session: ComputeSession, script: string): ExecResult | null => {
    if (!isSmokeScript(script)) return null;
    const err = 'torch.cuda.OutOfMemoryError: CUDA out of memory. Tried to allocate 4.00 GiB';
    return { ok: false, exitCode: 1, stdout: '', stderr: err, error: err };
  };

  it('never releases G4, RTX PRO 6000 (by gpuName), or reused sessions on smoke OOM failure (releases === 0)', async () => {
    expect(isProtectedGpu('G4')).toBe(true);
    expect(isProtectedGpu('L4', 'NVIDIA RTX PRO 6000 Blackwell')).toBe(true);
    expect(
      shouldReleaseOnPrelaunchFailure({
        autoStop: true,
        reused: false,
        trainingLaunched: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        hardware: 'L4',
        gpuName: 'NVIDIA RTX PRO 6000 Server Edition',
      }),
    ).toBe(false);

    // 1. G4 instance
    const g4World = await createSmokeTestWorld({
      computeBehavior: { onExec: oomExec },
    });
    const g4Start = await g4World.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'G4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(g4Start.status).toBe(200);
    const g4Run = await g4World.waitForRunTerminal(g4Start.body.run!.id);
    expect(g4Run.status).toBe('failed');
    expect(g4World.compute.launchExecCalls.length).toBe(0);
    expect(g4World.compute.releaseCalls).toBe(0);
    expect((g4Run.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    g4World.cleanup();

    // 2. RTX PRO 6000 detected via session.gpuName even when requested hardware is L4
    const rtxWorld = await createSmokeTestWorld({
      computeBehavior: {
        acquireSessionOverride: { hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition', vramMib: 98304 },
        onExec: oomExec,
      },
    });
    const rtxStart = await rtxWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(rtxStart.status).toBe(200);
    const rtxRun = await rtxWorld.waitForRunTerminal(rtxStart.body.run!.id);
    expect(rtxRun.status).toBe('failed');
    expect(rtxWorld.compute.launchExecCalls.length).toBe(0);
    expect(rtxWorld.compute.releaseCalls).toBe(0);
    expect((rtxRun.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    rtxWorld.cleanup();

    // 3. Reused L4 session
    const reusedSession: ComputeSession = {
      id: 'sess-reused-l4',
      name: 'existing-l4-box',
      providerId: 'mock.compute',
      hardware: 'L4',
      gpuName: 'NVIDIA L4',
      vramMib: 23040,
      status: 'running',
      reused: true,
    };
    const reuseWorld = await createSmokeTestWorld({
      computeBehavior: { liveSessions: [reusedSession], onExec: oomExec },
    });
    const reuseStart = await reuseWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', reuseSession: 'existing-l4-box', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(reuseStart.status).toBe(200);
    const reuseRun = await reuseWorld.waitForRunTerminal(reuseStart.body.run!.id);
    expect(reuseRun.status).toBe('failed');
    expect(reuseWorld.compute.launchExecCalls.length).toBe(0);
    expect(reuseWorld.compute.releaseCalls).toBe(0);
    expect((reuseRun.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    reuseWorld.cleanup();

    // 4. Fresh L4 with autoStopOnFinish: false must also keep card (releases === 0)
    const keepL4World = await createSmokeTestWorld({
      computeBehavior: { onExec: oomExec },
    });
    const keepL4Start = await keepL4World.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true, autoStopOnFinish: false }),
    });
    expect(keepL4Start.status).toBe(200);
    const keepL4Run = await keepL4World.waitForRunTerminal(keepL4Start.body.run!.id);
    expect(keepL4Run.status).toBe('failed');
    expect(keepL4World.compute.launchExecCalls.length).toBe(0);
    expect(keepL4World.compute.releaseCalls).toBe(0);
    expect((keepL4Run.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    keepL4World.cleanup();
  }, 30_000);

  it('never releases RTX PRO 6000 or reused session on smoke ImportError or late grabbing cancel with stopSession: true', async () => {
    // A: Smoke ImportError on RTX PRO 6000 -> releases === 0
    const rtxImportWorld = await createSmokeTestWorld({
      computeBehavior: {
        acquireSessionOverride: { hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell', vramMib: 98304 },
        onExec: (_s, script) => {
          if (!isSmokeScript(script)) return null;
          const err = "Traceback (most recent call last):\n  File \"run.py\", line 1\nModuleNotFoundError: No module named 'safetensors'";
          return { ok: false, exitCode: 1, stdout: '', stderr: err, error: err };
        },
      },
    });
    const sImp = await rtxImportWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sImp.status).toBe(200);
    const rImp = await rtxImportWorld.waitForRunTerminal(sImp.body.run!.id);
    expect(rImp.status).toBe('failed');
    expect((rImp.metrics as SmokeGuardMetrics).smokeSummary?.importError).toBe(true);
    expect(rtxImportWorld.compute.launchExecCalls.length).toBe(0);
    expect(rtxImportWorld.compute.releaseCalls).toBe(0);
    rtxImportWorld.cleanup();

    // B: Cancel during grabbing with stopSession: true when acquire resolves a late RTX PRO 6000 -> releases === 0 & zero downstream stages
    const acqEntered = createDeferred<void>();
    const acqRelease = createDeferred<void>();
    const lateRtxWorld = await createSmokeTestWorld({
      computeBehavior: {
        onAcquire: async () => {
          acqEntered.resolve();
          await acqRelease.promise;
          return {
            id: 'sess-late-rtx6000',
            name: 'late-rtx-pro-6000',
            providerId: 'mock.compute',
            hardware: 'L4',
            gpuName: 'NVIDIA RTX PRO 6000 Blackwell Server Edition',
            vramMib: 98304,
            status: 'running',
            reused: false,
          };
        },
      },
    });
    const sLate = await lateRtxWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sLate.status).toBe(200);
    const lateId = sLate.body.run!.id;
    await acqEntered.promise;
    const cLate = await lateRtxWorld.invokeTrainer<{ ok: boolean }>('POST', '/runs/:id/cancel', {
      params: { id: lateId },
      body: { stopSession: true },
    });
    expect(cLate.status).toBe(200);
    acqRelease.resolve();
    const rLate = await lateRtxWorld.waitForRunTerminal(lateId);
    expect(rLate.status).toBe('stopped');
    expect(lateRtxWorld.storageEnsureCalls).toBe(0);
    expect(lateRtxWorld.compute.packAndUploadCalls).toBe(0);
    expect(lateRtxWorld.compute.installExecCalls.length).toBe(0);
    expect(lateRtxWorld.compute.smokeExecCalls.length).toBe(0);
    expect(lateRtxWorld.compute.launchExecCalls.length).toBe(0);
    expect(lateRtxWorld.compute.releaseCalls).toBe(0);
    lateRtxWorld.cleanup();
  });
});

describe('P14 adversarial: concurrent POST /start 409 dedup guard', () => {
  it('returns 409 for simultaneous burst and while an active run is grabbing/downloading/installing, then allows next start after finish', async () => {
    const acquireEntered = createDeferred<void>();
    const releaseAcquire = createDeferred<void>();
    const downloadEntered = createDeferred<void>();
    const releaseDownload = createDeferred<void>();
    const installEntered = createDeferred<void>();
    const releaseInstall = createDeferred<void>();
    const smokeEntered = createDeferred<void>();
    const releaseSmoke = createDeferred<void>();

    const world = await createSmokeTestWorld({
      computeBehavior: {
        onAcquire: async (req) => {
          acquireEntered.resolve();
          await releaseAcquire.promise;
          return {
            id: 'sess-concurrent-1',
            name: 'mock-l4-concurrent',
            providerId: 'mock.compute',
            hardware: req.hardware,
            gpuName: 'NVIDIA L4',
            vramMib: 23040,
            status: 'running',
            reused: false,
          };
        },
        onExec: async (_session, script) => {
          if (isInstallScript(script)) {
            installEntered.resolve();
            await releaseInstall.promise;
            return { ok: true, exitCode: 0, stdout: '[+] installed\n', stderr: '' };
          }
          if (isSmokeScript(script)) {
            smokeEntered.resolve();
            await releaseSmoke.promise;
            return {
              ok: true,
              exitCode: 0,
              stdout: buildValidSmokeOkStdout(script, { stepDurationSec: 6.0 }),
              stderr: '',
            };
          }
          return null;
        },
      },
      storageBehavior: {
        onCheckSourceAccess: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return { ok: true, detail: 'ok' };
        },
        onEnsureAssets: async (req) => {
          downloadEntered.resolve();
          await releaseDownload.promise;
          return {
            ok: true,
            resolvedPaths: { transformer: `${req.remoteTargetDir}/transformer.safetensors` },
            cacheHits: 1,
            downloadedBytes: 0,
            elapsedMs: 100,
          };
        },
      },
    });

    // Simultaneous burst of two POST /start requests
    const [resA, resB] = await Promise.all([
      world.invokeTrainer<{ ok: boolean; run?: RunRecord; error?: string }>('POST', '/start', {
        body: baseStartPayload({ jobName: 'burst_a', enableSmokeTest: true }),
      }),
      world.invokeTrainer<{ ok: boolean; run?: RunRecord; error?: string }>('POST', '/start', {
        body: baseStartPayload({ jobName: 'burst_b', enableSmokeTest: true }),
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const winner = resA.status === 200 ? resA : resB;
    const loser = resA.status === 409 ? resA : resB;
    expect(loser.body.ok).toBe(false);
    expect(winner.body.run?.id).toBeTruthy();

    await acquireEntered.promise;
    const dupDuringGrab = await world.invokeTrainer<{ ok: boolean }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'dup_grab', enableSmokeTest: false }),
    });
    expect(dupDuringGrab.status).toBe(409);

    releaseAcquire.resolve();
    await downloadEntered.promise;
    const dupDuringDownload = await world.invokeTrainer<{ ok: boolean }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'dup_download', enableSmokeTest: false }),
    });
    expect(dupDuringDownload.status).toBe(409);

    releaseDownload.resolve();
    await installEntered.promise;
    const dupDuringInstall = await world.invokeTrainer<{ ok: boolean }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'dup_install', enableSmokeTest: false }),
    });
    expect(dupDuringInstall.status).toBe(409);

    releaseInstall.resolve();
    await smokeEntered.promise;
    const dupDuringSmoke = await world.invokeTrainer<{ ok: boolean }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'dup_smoke', enableSmokeTest: false }),
    });
    expect(dupDuringSmoke.status).toBe(409);
    expect(world.compute.acquireCalls).toBe(1);

    releaseSmoke.resolve();
    const finalRun = await world.waitForRunTerminal(winner.body.run!.id);
    expect(finalRun.status).toBe('completed');

    // After terminal state, a new POST /start succeeds again (no leaked concurrency lock)
    world.compute.setBehavior({ onAcquire: undefined, onExec: undefined });
    world.setStorageBehavior({ onEnsureAssets: undefined, onCheckSourceAccess: undefined });
    const nextStart = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'after_finish_ok', enableSmokeTest: false }),
    });
    expect(nextStart.status).toBe(200);
    const nextFinal = await world.waitForRunTerminal(nextStart.body.run!.id);
    expect(nextFinal.status).toBe('completed');
  }, 30_000);
});

describe('P14 adversarial: cancel in downloading / installing / smoke stops all subsequent stages & launch', () => {
  it('cancelling during downloading aborts signal and prevents upload, install, smoke, and launch (and respects G4 zero-release)', async () => {
    const dlEntered = createDeferred<void>();
    const dlRelease = createDeferred<void>();
    let observedAbortInDownload = false;

    const world = await createSmokeTestWorld({
      computeBehavior: {
        acquireSessionOverride: { hardware: 'G4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell', vramMib: 98304 },
      },
      storageBehavior: {
        onEnsureAssets: async (req) => {
          dlEntered.resolve();
          await dlRelease.promise;
          observedAbortInDownload = Boolean(req.signal?.aborted);
          // Adversarial: even if storage resolves ok: true despite abort, pipeline must NOT continue!
          return {
            ok: true,
            resolvedPaths: { transformer: `${req.remoteTargetDir}/transformer.safetensors` },
            cacheHits: 0,
            downloadedBytes: 1024,
            elapsedMs: 50,
          };
        },
      },
    });

    const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'G4', enableSmokeTest: true }),
    });
    expect(start.status).toBe(200);
    const runId = start.body.run!.id;

    await dlEntered.promise;
    const cancelRes = await world.invokeTrainer<{ ok: boolean; sessionProtected?: boolean }>('POST', '/runs/:id/cancel', {
      params: { id: runId },
      body: { stopSession: true },
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.sessionProtected).toBe(true);

    dlRelease.resolve();
    const finalRun = await world.waitForRunTerminal(runId);

    expect(observedAbortInDownload).toBe(true);
    expect(finalRun.status).toBe('stopped');
    expect(world.compute.packAndUploadCalls).toBe(0);
    expect(world.compute.installExecCalls.length).toBe(0);
    expect(world.compute.smokeExecCalls.length).toBe(0);
    expect(world.compute.launchExecCalls.length).toBe(0);
    expect(world.compute.releaseCalls).toBe(0);
  });

  it('cancelling during installing prevents smoke and launch even if install exec resolves ok after cancel', async () => {
    const installEntered = createDeferred<void>();
    const installRelease = createDeferred<void>();
    let observedAbortInInstall = false;

    const world = await createSmokeTestWorld({
      computeBehavior: {
        onExec: async (_session, script, opts) => {
          if (!isInstallScript(script)) return null;
          installEntered.resolve();
          await installRelease.promise;
          observedAbortInInstall = Boolean(opts?.signal?.aborted);
          // Adversarial: resolve ok: true right as cancel occurred
          return { ok: true, exitCode: 0, stdout: '[+] installed\n', stderr: '' };
        },
      },
    });

    const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true }),
    });
    expect(start.status).toBe(200);
    const runId = start.body.run!.id;

    await installEntered.promise;
    const cancelRes = await world.invokeTrainer<{ ok: boolean }>('POST', '/runs/:id/cancel', {
      params: { id: runId },
      body: { stopSession: false },
    });
    expect(cancelRes.status).toBe(200);

    installRelease.resolve();
    const finalRun = await world.waitForRunTerminal(runId);

    expect(observedAbortInInstall).toBe(true);
    expect(finalRun.status).toBe('stopped');
    expect(world.compute.installExecCalls.length).toBe(1);
    expect(world.compute.smokeExecCalls.length).toBe(0);
    expect(world.compute.launchExecCalls.length).toBe(0);
    expect(world.compute.releaseCalls).toBe(0);
  });

  it('cancelling during smoke prevents launch, does not mark profile seen, and respects L4 release vs reused zero-release', async () => {
    // Part A: Fresh L4 with stopSession: true -> cancelled in smoke, launch never called, L4 released
    const smokeEnteredA = createDeferred<void>();
    const smokeReleaseA = createDeferred<void>();
    let observedAbortA = false;

    const worldA = await createSmokeTestWorld({
      computeBehavior: {
        onExec: async (_session, script, opts) => {
          if (!isSmokeScript(script)) return null;
          smokeEnteredA.resolve();
          await smokeReleaseA.promise;
          observedAbortA = Boolean(opts?.signal?.aborted);
          // Adversarial: smoke script returns a fully valid 0033 record right after cancel
          return { ok: true, exitCode: 0, stdout: buildValidSmokeOkStdout(script), stderr: '' };
        },
      },
    });

    const startA = await worldA.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true }),
    });
    expect(startA.status).toBe(200);
    const runIdA = startA.body.run!.id;

    await smokeEnteredA.promise;
    const cancelA = await worldA.invokeTrainer<{ ok: boolean }>('POST', '/runs/:id/cancel', {
      params: { id: runIdA },
      body: { stopSession: true },
    });
    expect(cancelA.status).toBe(200);

    smokeReleaseA.resolve();
    const finalA = await worldA.waitForRunTerminal(runIdA);

    expect(observedAbortA).toBe(true);
    expect(finalA.status).toBe('stopped');
    expect(worldA.compute.smokeExecCalls.length).toBe(1);
    expect(worldA.compute.launchExecCalls.length).toBe(0);
    expect(worldA.compute.releaseCalls).toBe(1);
    const catA = await worldA.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(catA.body.smokeSeenProfileIds ?? []).not.toContain('anima');
    worldA.cleanup();

    // Part B: Reused L4 session with stopSession: true -> cancelled in smoke, launch never called, releases === 0
    const smokeEnteredB = createDeferred<void>();
    const smokeReleaseB = createDeferred<void>();
    const reusedSess: ComputeSession = {
      id: 'sess-reused-smoke-cancel',
      name: 'reused-l4-keep',
      providerId: 'mock.compute',
      hardware: 'L4',
      gpuName: 'NVIDIA L4',
      vramMib: 23040,
      status: 'running',
      reused: true,
    };
    const worldB = await createSmokeTestWorld({
      computeBehavior: {
        liveSessions: [reusedSess],
        onExec: async (_session, script) => {
          if (!isSmokeScript(script)) return null;
          smokeEnteredB.resolve();
          await smokeReleaseB.promise;
          return { ok: false, exitCode: 130, stdout: '', stderr: 'aborted', error: 'aborted' };
        },
      },
    });

    const startB = await worldB.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', reuseSession: 'reused-l4-keep', enableSmokeTest: true }),
    });
    expect(startB.status).toBe(200);
    const runIdB = startB.body.run!.id;

    await smokeEnteredB.promise;
    const cancelB = await worldB.invokeTrainer<{ ok: boolean; sessionProtected?: boolean }>('POST', '/runs/:id/cancel', {
      params: { id: runIdB },
      body: { stopSession: true },
    });
    expect(cancelB.status).toBe(200);
    expect(cancelB.body.sessionProtected).toBe(true);

    smokeReleaseB.resolve();
    const finalB = await worldB.waitForRunTerminal(runIdB);
    expect(finalB.status).toBe('stopped');
    expect(worldB.compute.launchExecCalls.length).toBe(0);
    expect(worldB.compute.releaseCalls).toBe(0);
    worldB.cleanup();
  });

  it('re-uploads secrets.env after smoke succeeds so training launch does not lose HF_TOKEN', async () => {
    const world = await createSmokeTestWorld();
    world.setCoreSetting('hfToken', 'hf_test_token_survives_smoke_12345');

    const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ enableSmokeTest: true }),
    });
    expect(start.status).toBe(200);
    const run = await world.waitForRunTerminal(start.body.run!.id);
    expect(run.status).toBe('completed');
    expect(world.compute.smokeExecCalls.length).toBe(1);
    expect(world.compute.launchExecCalls.length).toBe(1);

    const smokeExecIdx = world.compute.execCalls.findIndex((c) => isSmokeScript(c.script));
    const launchExecIdx = world.compute.execCalls.findIndex((c) => isLaunchScript(c.script));
    const secretsUploads = world.compute.uploadEvents.filter((u) => u.remotePath.endsWith('/secrets.env'));
    const hasPostSmokeSecretsOrDedicatedSmokeSecrets =
      secretsUploads.some((u) => u.execCountAtUpload > smokeExecIdx && u.execCountAtUpload <= launchExecIdx) ||
      world.compute.uploadEvents.some((u) => u.remotePath.includes('smoke') && u.remotePath.endsWith('.env'));
    expect(hasPostSmokeSecretsOrDedicatedSmokeSecrets).toBe(true);
  });
});

describe('P14 adversarial unit guards: smokeTest parser, 2.5x boundary, autofix & redaction', () => {
  it('parses VRAM/step metrics accurately and does not false-positive OOM on header or preset names', () => {
    const clean = parseSmokeMetrics(
      '[smoke] GPU=NVIDIA L4 VRAM=22.5GB job=moss_防OOM_preset\n1/1 [00:08<00:00, 8.20s/it, loss: 0.11]\n[+] STELAXIS_SMOKE_TEST_OK',
      '',
    );
    expect(clean.oomDetected).toBe(false);
    expect(clean.importError).toBe(false);
    expect(clean.peakVramGb).toBeUndefined();
    expect(clean.stepDurationSec).toBe(8.2);

    const mib = parseSmokeMetrics('peak_vram=15360 MiB step_duration_sec=1200ms', '');
    expect(mib.peakVramGb).toBe(15);
    expect(mib.stepDurationSec).toBe(1.2);

    const itPerSec = parseSmokeMetrics('1/1 [00:02<00:00, 0.50it/s]', '');
    expect(itPerSec.stepDurationSec).toBe(2);

    const modErr = parseSmokeMetrics('', "ModuleNotFoundError: No module named 'xformers'");
    expect(modErr.importError).toBe(true);
    expect(modErr.oomDetected).toBe(false);
    expect(modErr.missingModule).toBe('xformers');
  });

  it('enforces exact 2.5x slowWarning boundary, redacts secrets, and falls back to switch_gpu when already at minimum VRAM config', async () => {
    expect(SMOKE_SLOW_WARNING_MULTIPLIER).toBe(2.5);
    expect(redactSmokeText('Authorization: Bearer secret_xyz hf_tok_123456 token=abc123', ['custom_secret_99'])).not.toMatch(
      /secret_xyz|hf_tok_123456|abc123|custom_secret_99/,
    );

    const world = await createSmokeTestWorld();
    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const profiles = await engine.listModelProfiles!();
    const anima = profiles.find((p) => p.id === 'anima')!;

    // Already at minimum VRAM settings -> buildLowVramSmokeAutoFix returns undefined and check action is switch_gpu
    const minPatch = buildLowVramSmokeAutoFix(anima, engine, 'L4', 22.5, {
      quantize: true,
      quantizeMode: 'qfloat8',
      cacheTextEmbeddings: true,
      gradientCheckpointing: true,
      batchSize: 1,
      resolution: 512,
      loraRank: 8,
    });
    expect(minPatch).toBeUndefined();
    const minCheck = smokeResultToCheckItem({
      ok: false,
      executed: true,
      oomDetected: true,
      detail: '1 步冒烟触发显存不足（CUDA OOM）',
    });
    expect(minCheck.action?.kind).toBe('switch_gpu');

    // Exact 2.5x boundary test on executeCloudSmokeTest (estimatedSecPerStep = 10 -> threshold = 25s)
    const { session, runCtx, remoteSpec } = makeUnitSmokeContext(engine, anima);

    world.compute.setBehavior({
      onExec: (_s, script) => ({
        ok: true,
        exitCode: 0,
        stdout: buildValidSmokeOkStdout(script, { stepDurationSec: 25.0, peakVramGb: 14.2 }),
        stderr: '',
      }),
    });
    const atBoundary = await executeCloudSmokeTest({
      enableSmokeTest: true,
      provider: world.compute.provider,
      session,
      engine,
      profile: anima,
      hardware: 'L4',
      gpuVramGb: 22.5,
      remoteSpec,
      runCtx,
      estimatedSecPerStep: 10,
    });
    expect(atBoundary.ok).toBe(true);
    expect(atBoundary.slowWarning).toBeFalsy();
    // Caller's remoteSpec.extraConfig must NEVER be mutated with internal probeId
    expect(remoteSpec.extraConfig).not.toHaveProperty(INTERNAL_SMOKE_PROBE_ID_KEY);

    world.compute.setBehavior({
      onExec: (_s, script) => ({
        ok: true,
        exitCode: 0,
        stdout: buildValidSmokeOkStdout(script, { stepDurationSec: 25.1, peakVramGb: 14.2 }),
        stderr: '',
      }),
    });
    const overBoundary = await executeCloudSmokeTest({
      enableSmokeTest: true,
      provider: world.compute.provider,
      session,
      engine,
      profile: anima,
      hardware: 'L4',
      gpuVramGb: 22.5,
      remoteSpec,
      runCtx,
      estimatedSecPerStep: 10,
    });
    expect(overBoundary.ok).toBe(true);
    expect(overBoundary.slowWarning).toBe(true);
    const warnItem = smokeResultToCheckItem(overBoundary);
    expect(warnItem.severity).toBe('warning');
    expect(warnItem.ok).toBe(true);
    world.cleanup();
  });
});

describe('0033 adversarial unit matrix: verifiable __STELAXIS_SMOKE_RESULT__ record parser & fail-closed gates', () => {
  const baseRunId = 'train-0033-unit';
  const baseProbeId = 'smoke-a1b2c3d4';
  const formalOutputDir = `/content/runs/${baseRunId}/output`;
  const driveOutputDir = `/content/drive/MyDrive/ai-toolkit/output/job__${baseRunId}`;
  const validIsolatedDir = `/content/runs/${baseRunId}/.stelaxis_smoke_${baseProbeId}/output`;

  const makeValidRec = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    version: 1,
    kind: 'one_step_train',
    status: 'ok',
    engine: 'stelaxis.engine-headless-lora',
    runId: baseRunId,
    probeId: baseProbeId,
    cuda: true,
    executedSteps: 1,
    startStep: 0,
    endStep: 1,
    totalSteps: 1,
    forwardSteps: 1,
    backwardSteps: 1,
    optimizerSteps: 1,
    stepEvidenceSource: 'pytorch_hooks',
    peakVramGb: 13.8,
    peakVramSource: 'cuda_max_memory',
    stepDurationSec: 5.4,
    isolatedOutputDir: validIsolatedDir,
    savedCheckpoints: 0,
    ...overrides,
  });

  const verify = (stdout: string, stderr = '') =>
    parseAndVerifySmokeCompletion({
      stdout,
      stderr,
      expectedRunId: baseRunId,
      expectedProbeId: baseProbeId,
      formalOutputDir,
      driveOutputDir,
      gpuTotalVramGb: 22.5,
    });

  it('accepts strictly valid one_step_train record and rejects empty logs or STELAXIS_SMOKE_TEST_OK-only stdout', () => {
    const okRes = verify(`${formatSmokeRecordLine(makeValidRec())}\n[+] STELAXIS_SMOKE_TEST_OK\n`);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.record.executedSteps).toBe(1);
      expect(okRes.record.probeId).toBe(baseProbeId);
      expect(okRes.record.peakVramSource).toBe('cuda_max_memory');
    }

    // Empty stdout/stderr with exit 0
    const emptyRes = verify('', '');
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.code).toBe('SMOKE_RECORD_MISSING');

    // Legacy STELAXIS_SMOKE_TEST_OK + raw text metrics without structured JSON record
    const okOnlyRes = verify('peak_vram_gb=14.2 step_duration_sec=5.1\n[+] STELAXIS_SMOKE_TEST_OK\n', '');
    expect(okOnlyRes.ok).toBe(false);
    if (!okOnlyRes.ok) expect(okOnlyRes.code).toBe('SMOKE_RECORD_MISSING');
  });

  it('rejects truncated JSON records (both lone and alongside a valid record) and contradictory dual records', () => {
    // 1. Standalone truncated JSON
    const truncOnly = verify(`${SMOKE_RESULT_PREFIX} {"version":1,"kind":"one_step_train","status":"ok","runId":"${baseRunId}"`);
    expect(truncOnly.ok).toBe(false);
    if (!truncOnly.ok) expect(truncOnly.code).toBe('SMOKE_RECORD_TRUNCATED');

    // 2. Valid record followed by a truncated record line -> MUST fail-closed
    const validPlusTrunc = verify(
      `${formatSmokeRecordLine(makeValidRec())}\n${SMOKE_RESULT_PREFIX} {"version":1,"kind":"one_step_train"`,
    );
    expect(validPlusTrunc.ok).toBe(false);
    if (!validPlusTrunc.ok) expect(validPlusTrunc.code).toBe('SMOKE_RECORD_TRUNCATED');

    // 3. Contradictory dual records: error/env_check + ok
    const errThenOk = verify(
      [
        formatSmokeRecordLine(makeValidRec({ kind: 'env_check', status: 'error', cuda: false, executedSteps: 0, reason: 'cuda missing' })),
        formatSmokeRecordLine(makeValidRec()),
      ].join('\n'),
    );
    expect(errThenOk.ok).toBe(false);
    if (!errThenOk.ok) expect(errThenOk.code).toBe('SMOKE_RECORD_CONTRADICTORY');

    // 4. Contradictory dual records: unsupported + ok
    const unsupThenOk = verify(
      [
        formatSmokeRecordLine(makeValidRec({ kind: 'unsupported', status: 'unsupported', cuda: false, executedSteps: 0 })),
        formatSmokeRecordLine(makeValidRec()),
      ].join('\n'),
    );
    expect(unsupThenOk.ok).toBe(false);
    if (!unsupThenOk.ok) expect(unsupThenOk.code).toBe('SMOKE_RECORD_CONTRADICTORY');

    // 5. Contradictory dual ok records with conflicting probeId or runId
    const diffProbe = verify(
      [
        formatSmokeRecordLine(makeValidRec({ probeId: 'smoke-old11111' })),
        formatSmokeRecordLine(makeValidRec()),
      ].join('\n'),
    );
    expect(diffProbe.ok).toBe(false);
    if (!diffProbe.ok) expect(diffProbe.code).toBe('SMOKE_RECORD_CONTRADICTORY');

    const diffRun = verify(
      [
        formatSmokeRecordLine(makeValidRec()),
        formatSmokeRecordLine(makeValidRec({ runId: 'train-other-run' })),
      ].join('\n'),
    );
    expect(diffRun.ok).toBe(false);
    if (!diffRun.ok) expect(diffRun.code).toBe('SMOKE_RECORD_CONTRADICTORY');

    // 6. Status ok contradicted by OOM / ImportError in stderr, or status error contradicted by STELAXIS_SMOKE_TEST_OK
    const okWithOom = verify(
      formatSmokeRecordLine(makeValidRec()),
      'torch.cuda.OutOfMemoryError: CUDA out of memory',
    );
    expect(okWithOom.ok).toBe(false);
    if (!okWithOom.ok) expect(okWithOom.code).toBe('SMOKE_RECORD_CONTRADICTORY');

    const okWithImport = verify(
      formatSmokeRecordLine(makeValidRec()),
      "ModuleNotFoundError: No module named 'torch'",
    );
    expect(okWithImport.ok).toBe(false);
    if (!okWithImport.ok) expect(okWithImport.code).toBe('SMOKE_RECORD_CONTRADICTORY');

    const errWithOkMarker = verify(
      `${formatSmokeRecordLine(makeValidRec({ status: 'error' }))}\n[+] STELAXIS_SMOKE_TEST_OK\n`,
    );
    expect(errWithOkMarker.ok).toBe(false);
    if (!errWithOkMarker.ok) expect(errWithOkMarker.code).toBe('SMOKE_RECORD_CONTRADICTORY');

    // 7. Same-line prefix smuggling before __STELAXIS_SMOKE_RESULT__ & zero-progress startStep===endStep contradiction (#871/#876)
    const smuggledFail = verify(`STELAXIS_SMOKE_TEST_FAILED ${formatSmokeRecordLine(makeValidRec())}`);
    expect(smuggledFail.ok).toBe(false);
    if (!smuggledFail.ok) expect(smuggledFail.code).toBe('SMOKE_RECORD_CONTRADICTORY');

    const zeroProgressSteps = verify(formatSmokeRecordLine(makeValidRec({ startStep: 300, endStep: 300, executedSteps: 1 })));
    expect(zeroProgressSteps.ok).toBe(false);
    if (!zeroProgressSteps.ok) expect(zeroProgressSteps.code).toBe('SMOKE_RECORD_CONTRADICTORY');
  });

  it('rejects expired/mismatched probeId and runId, cuda=false, executedSteps=0, kind=env_check, total_memory, savedCheckpoints>0, and overlapping output dirs', () => {
    // Expired / mismatched probeId & runId
    const wrongProbe = verify(formatSmokeRecordLine(makeValidRec({ probeId: 'smoke-stale999' })));
    expect(wrongProbe.ok).toBe(false);
    if (!wrongProbe.ok) expect(wrongProbe.code).toBe('SMOKE_RECORD_EXPIRED');

    const wrongRun = verify(formatSmokeRecordLine(makeValidRec({ runId: 'train-stale-run' })));
    expect(wrongRun.ok).toBe(false);
    if (!wrongRun.ok) expect(wrongRun.code).toBe('SMOKE_RECORD_EXPIRED');

    // cuda: false / executedSteps: 0 / non-integer steps / kind: env_check
    for (const badEnv of [
      makeValidRec({ cuda: false }),
      makeValidRec({ executedSteps: 0 }),
      makeValidRec({ executedSteps: -1 }),
      makeValidRec({ executedSteps: 1.5 }),
      makeValidRec({ kind: 'env_check' }),
    ]) {
      const r = verify(formatSmokeRecordLine(badEnv));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('SMOKE_ENV_OR_ZERO_STEP');
    }

    // peakVramSource: total_memory, unknown colliding with gpuTotalVramGb, & invalid metrics
    for (const badMetrics of [
      makeValidRec({ peakVramSource: 'total_memory', peakVramGb: 22.5 }),
      makeValidRec({ peakVramSource: 'unknown', peakVramGb: 22.5 }),
      makeValidRec({ peakVramGb: 0 }),
      makeValidRec({ peakVramGb: -4 }),
      makeValidRec({ peakVramGb: undefined }),
      makeValidRec({ stepDurationSec: 0 }),
      makeValidRec({ stepDurationSec: -0.5 }),
      makeValidRec({ stepDurationSec: undefined }),
    ]) {
      const r = verify(formatSmokeRecordLine(badMetrics));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('SMOKE_METRICS_INVALID');
    }

    // savedCheckpoints: 1 & formal/drive output directory overlap (including traversal)
    for (const badIso of [
      makeValidRec({ savedCheckpoints: 1 }),
      makeValidRec({ savedCheckpoints: 2 }),
      makeValidRec({ isolatedOutputDir: formalOutputDir }),
      makeValidRec({ isolatedOutputDir: `${formalOutputDir}/nested` }),
      makeValidRec({ isolatedOutputDir: `/content/runs/${baseRunId}/.stelaxis_smoke_${baseProbeId}/../output` }),
      makeValidRec({ isolatedOutputDir: '../output' }),
      makeValidRec({ isolatedOutputDir: driveOutputDir }),
      makeValidRec({ isolatedOutputDir: `${driveOutputDir}/smoke_sub` }),
      makeValidRec({ isolatedOutputDir: '/content/drive' }),
      makeValidRec({ isolatedOutputDir: `/content/drive/MyDrive/stelaxis/output/job__${baseRunId}/sub` }),
      makeValidRec({ isolatedOutputDir: `/content/Drive/MyDrive/Stelaxis/output/job__${baseRunId}/sub` }),
      makeValidRec({ isolatedOutputDir: `/content/runs/${baseRunId}/../../drive/MyDrive/other` }),
      makeValidRec({ isolatedOutputDir: '/content' }),
    ]) {
      const r = verify(formatSmokeRecordLine(badIso));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('SMOKE_ISOLATION_VIOLATION');
    }

    // Drive mount pollution must still be blocked even when driveOutputDir is omitted (useDrive=false),
    // custom non-/content/drive driveOutputDir overlap must still be blocked, and non-overlapping sibling dirs must pass
    const driveWithoutOpt = parseAndVerifySmokeCompletion({
      stdout: formatSmokeRecordLine(makeValidRec({ isolatedOutputDir: '/content/drive/MyDrive/Stelaxis/output/unmounted_sub' })),
      expectedRunId: baseRunId,
      expectedProbeId: baseProbeId,
      formalOutputDir,
      gpuTotalVramGb: 22.5,
    });
    expect(driveWithoutOpt.ok).toBe(false);
    if (!driveWithoutOpt.ok) expect(driveWithoutOpt.code).toBe('SMOKE_ISOLATION_VIOLATION');

    const customDriveOverlap = parseAndVerifySmokeCompletion({
      stdout: formatSmokeRecordLine(makeValidRec({ isolatedOutputDir: '/mnt/backup/drive/MyDrive/other/sub' })),
      expectedRunId: baseRunId,
      expectedProbeId: baseProbeId,
      formalOutputDir,
      driveOutputDir: '/mnt/backup/drive/MyDrive/stelaxis/output/job__1',
      gpuTotalVramGb: 22.5,
    });
    expect(customDriveOverlap.ok).toBe(false);
    if (!customDriveOverlap.ok) expect(customDriveOverlap.code).toBe('SMOKE_ISOLATION_VIOLATION');

    const siblingDrivePrefixOk = verify(
      formatSmokeRecordLine(makeValidRec({ isolatedOutputDir: `/content/drives_scratch/.stelaxis_smoke_${baseProbeId}/output` })),
    );
    expect(siblingDrivePrefixOk.ok).toBe(true);

    // kind: unsupported -> SMOKE_UNSUPPORTED
    const unsup = verify(
      formatSmokeRecordLine(makeValidRec({ kind: 'unsupported', status: 'unsupported', cuda: false, executedSteps: 0 })),
    );
    expect(unsup.ok).toBe(false);
    if (!unsup.ok) expect(unsup.code).toBe('SMOKE_UNSUPPORTED');
  });

  it('refuses silent skip on unsupported engines when enableSmokeTest is true (no method, empty script, or unsupported record)', async () => {
    const world = await createSmokeTestWorld();
    const headless = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const profiles = await headless.listModelProfiles!();
    const anima = profiles.find((p) => p.id === 'anima')!;

    // 1. Engine missing buildSmokeTestScript
    const noMethodEng = createUnsupportedMockEngine({ id: 'mock.no-smoke', mode: 'no_method' });
    const ctx1 = makeUnitSmokeContext(noMethodEng, anima);
    const res1 = await executeCloudSmokeTest({
      enableSmokeTest: true,
      provider: world.compute.provider,
      session: ctx1.session,
      engine: noMethodEng,
      profile: anima,
      hardware: 'L4',
      gpuVramGb: 22.5,
      remoteSpec: ctx1.remoteSpec,
      runCtx: ctx1.runCtx,
    });
    expect(res1.ok).toBe(false);
    expect(res1.executed).toBe(false);
    expect(res1.unsupported).toBe(true);
    expect(res1.code).toBe('SMOKE_UNSUPPORTED');
    expect(res1.action?.kind).toBe('disable_smoke');
    const chk1 = smokeResultToCheckItem(res1);
    expect(chk1.ok).toBe(false);
    expect(chk1.severity).toBe('error');
    expect(chk1.code).toBe('SMOKE_UNSUPPORTED');
    expect(chk1.action?.kind).toBe('disable_smoke');

    // 2. Engine returning empty script
    const emptyEng = createUnsupportedMockEngine({ id: 'mock.empty-smoke', mode: 'empty_script' });
    const ctx2 = makeUnitSmokeContext(emptyEng, anima);
    const res2 = await executeCloudSmokeTest({
      enableSmokeTest: true,
      provider: world.compute.provider,
      session: ctx2.session,
      engine: emptyEng,
      profile: anima,
      hardware: 'L4',
      gpuVramGb: 22.5,
      remoteSpec: ctx2.remoteSpec,
      runCtx: ctx2.runCtx,
    });
    expect(res2.ok).toBe(false);
    expect(res2.executed).toBe(false);
    expect(res2.unsupported).toBe(true);
    expect(res2.code).toBe('SMOKE_UNSUPPORTED');
    expect(res2.action?.kind).toBe('disable_smoke');

    // 3. Engine smoke script outputting kind=unsupported (even with adversarial exitCode 0!)
    const unsupRecEng = createUnsupportedMockEngine({ id: 'mock.unsup-rec', mode: 'unsupported_record' });
    const ctx3 = makeUnitSmokeContext(unsupRecEng, anima);
    world.compute.setBehavior({
      onExec: (_s, script) => {
        const sc = extractSmokeContextFromScript(script);
        return {
          ok: true,
          exitCode: 0,
          stdout: formatSmokeRecordLine({
            version: 1,
            kind: 'unsupported',
            status: 'unsupported',
            engine: unsupRecEng.id,
            runId: sc.runId,
            probeId: sc.probeId,
            cuda: false,
            executedSteps: 0,
            reason: 'arbitrary script unsupported',
          }),
          stderr: '',
        };
      },
    });
    const res3 = await executeCloudSmokeTest({
      enableSmokeTest: true,
      provider: world.compute.provider,
      session: ctx3.session,
      engine: unsupRecEng,
      profile: anima,
      hardware: 'L4',
      gpuVramGb: 22.5,
      remoteSpec: ctx3.remoteSpec,
      runCtx: ctx3.runCtx,
    });
    expect(res3.ok).toBe(false);
    expect(res3.unsupported).toBe(true);
    expect(res3.code).toBe('SMOKE_UNSUPPORTED');
    expect(res3.action?.kind).toBe('disable_smoke');
    world.cleanup();
  });
});

describe('0033 adversarial E2E matrix: fail-closed pipeline blocks, zero-launch, zero-smokeSeen, card protection & retry/refresh', () => {
  it('blocks every 0033 fake-pass / malformed / stale / isolation-violating smoke output with zero formal launch and zero markProfileSmokeSeen', async () => {
    interface FakePassCase {
      name: string;
      expectedCode: string;
      useDrive?: boolean;
      buildResult: (script: string) => ExecResult;
    }

    const cases: FakePassCase[] = [
      {
        name: 'empty_log_exit_0',
        expectedCode: 'SMOKE_RECORD_MISSING',
        buildResult: () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
      },
      {
        name: 'stelaxis_smoke_ok_without_record',
        expectedCode: 'SMOKE_RECORD_MISSING',
        buildResult: () => ({
          ok: true,
          exitCode: 0,
          stdout: '[smoke] GPU=NVIDIA L4 VRAM=22.5GB peak_vram_gb=14.6 step_duration_sec=6.8\n[+] STELAXIS_SMOKE_TEST_OK\n',
          stderr: '',
        }),
      },
      {
        name: 'truncated_json',
        expectedCode: 'SMOKE_RECORD_TRUNCATED',
        buildResult: (script) => {
          const ctx = extractSmokeContextFromScript(script);
          return {
            ok: true,
            exitCode: 0,
            stdout: `${SMOKE_RESULT_PREFIX} {"version":1,"kind":"one_step_train","status":"ok","runId":"${ctx.runId}"\n`,
            stderr: '',
          };
        },
      },
      {
        name: 'contradictory_dual_records',
        expectedCode: 'SMOKE_RECORD_CONTRADICTORY',
        buildResult: (script) => {
          const ctx = extractSmokeContextFromScript(script);
          return {
            ok: true,
            exitCode: 0,
            stdout: [
              formatSmokeRecordLine({
                version: 1,
                kind: 'env_check',
                status: 'error',
                engine: 'stelaxis.engine-headless-lora',
                runId: ctx.runId,
                probeId: ctx.probeId,
                cuda: false,
                executedSteps: 0,
              }),
              buildValidSmokeOkStdout(script),
            ].join('\n'),
            stderr: '',
          };
        },
      },
      {
        name: 'expired_probe_id',
        expectedCode: 'SMOKE_RECORD_EXPIRED',
        buildResult: (script) => ({
          ok: true,
          exitCode: 0,
          stdout: buildValidSmokeOkStdout(script, { probeId: 'smoke-expired-old' }),
          stderr: '',
        }),
      },
      {
        name: 'mismatched_run_id',
        expectedCode: 'SMOKE_RECORD_EXPIRED',
        buildResult: (script) => ({
          ok: true,
          exitCode: 0,
          stdout: buildValidSmokeOkStdout(script, { runId: 'train-other-run-999' }),
          stderr: '',
        }),
      },
      {
        name: 'cuda_false',
        expectedCode: 'SMOKE_ENV_OR_ZERO_STEP',
        buildResult: (script) => ({
          ok: true,
          exitCode: 0,
          stdout: buildValidSmokeOkStdout(script, { cuda: false }),
          stderr: '',
        }),
      },
      {
        name: 'executed_steps_zero',
        expectedCode: 'SMOKE_ENV_OR_ZERO_STEP',
        buildResult: (script) => ({
          ok: true,
          exitCode: 0,
          stdout: buildValidSmokeOkStdout(script, { executedSteps: 0 }),
          stderr: '',
        }),
      },
      {
        name: 'kind_env_check',
        expectedCode: 'SMOKE_ENV_OR_ZERO_STEP',
        buildResult: (script) => ({
          ok: true,
          exitCode: 0,
          stdout: buildValidSmokeOkStdout(script, { kind: 'env_check' }),
          stderr: '',
        }),
      },
      {
        name: 'peak_vram_total_memory',
        expectedCode: 'SMOKE_METRICS_INVALID',
        buildResult: (script) => ({
          ok: true,
          exitCode: 0,
          stdout: buildValidSmokeOkStdout(script, { peakVramGb: 22.5, peakVramSource: 'total_memory' }),
          stderr: '',
        }),
      },
      {
        name: 'saved_checkpoints_nonzero',
        expectedCode: 'SMOKE_ISOLATION_VIOLATION',
        buildResult: (script) => ({
          ok: true,
          exitCode: 0,
          stdout: buildValidSmokeOkStdout(script, { savedCheckpoints: 1 }),
          stderr: '',
        }),
      },
      {
        name: 'isolated_dir_overlaps_formal_output',
        expectedCode: 'SMOKE_ISOLATION_VIOLATION',
        buildResult: (script) => {
          const ctx = extractSmokeContextFromScript(script);
          return {
            ok: true,
            exitCode: 0,
            stdout: buildValidSmokeOkStdout(script, { isolatedOutputDir: `${ctx.remoteRunDir}/output` }),
            stderr: '',
          };
        },
      },
      {
        name: 'isolated_dir_overlaps_drive_output',
        expectedCode: 'SMOKE_ISOLATION_VIOLATION',
        useDrive: true,
        buildResult: (script) => {
          const ctx = extractSmokeContextFromScript(script);
          return {
            ok: true,
            exitCode: 0,
            stdout: buildValidSmokeOkStdout(script, {
              isolatedOutputDir: `/content/drive/MyDrive/ai-toolkit/output/smoke_isolated_dir_overlaps_drive_output__${ctx.runId}/sub`,
            }),
            stderr: '',
          };
        },
      },
      {
        name: 'isolated_dir_overlaps_default_stelaxis_drive_output',
        expectedCode: 'SMOKE_ISOLATION_VIOLATION',
        useDrive: true,
        buildResult: (script) => {
          const ctx = extractSmokeContextFromScript(script);
          return {
            ok: true,
            exitCode: 0,
            stdout: buildValidSmokeOkStdout(script, {
              isolatedOutputDir: `/content/drive/MyDrive/stelaxis/output/smoke_isolated_dir_overlaps_default_stelaxis_drive_output__${ctx.runId}/sub`,
            }),
            stderr: '',
          };
        },
      },
      {
        name: 'isolated_dir_pollutes_drive_mount_without_use_drive',
        expectedCode: 'SMOKE_ISOLATION_VIOLATION',
        useDrive: false,
        buildResult: (script) => {
          const ctx = extractSmokeContextFromScript(script);
          return {
            ok: true,
            exitCode: 0,
            stdout: buildValidSmokeOkStdout(script, {
              isolatedOutputDir: `/content/drive/MyDrive/Stelaxis/output/smoke_isolated_dir_pollutes_drive_mount_without_use_drive__${ctx.runId}/sub`,
            }),
            stderr: '',
          };
        },
      },
      {
        name: 'valid_record_but_nonzero_exit',
        expectedCode: 'SMOKE_FAILED',
        buildResult: (script) => ({
          ok: false,
          exitCode: 1,
          stdout: buildValidSmokeOkStdout(script),
          stderr: 'remote smoke wrapper exited non-zero',
          error: 'remote smoke wrapper exited non-zero',
        }),
      },
    ];

    for (const tc of cases) {
      const world = await createSmokeTestWorld({
        computeBehavior: {
          onExec: (_session, script) => (isSmokeScript(script) ? tc.buildResult(script) : null),
        },
      });
      const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({
          jobName: `smoke_${tc.name}`,
          enableSmokeTest: true,
          autoStopOnFinish: true,
          useDrive: Boolean(tc.useDrive),
        }),
      });
      expect(start.status, `case=${tc.name}`).toBe(200);
      const run = await world.waitForRunTerminal(start.body.run!.id);
      expect(run.status, `case=${tc.name}`).toBe('failed');
      expect(world.compute.smokeExecCalls.length, `case=${tc.name}`).toBe(1);
      expect(world.compute.launchExecCalls.length, `case=${tc.name}`).toBe(0);
      expect(world.compute.releaseCalls, `case=${tc.name}`).toBe(0);

      const m = run.metrics as SmokeGuardMetrics;
      expect(m.autoStopped, `case=${tc.name}`).toBe(false);
      expect(m.preflightOk, `case=${tc.name}`).toBe(false);
      expect(m.smokeSummary?.ok, `case=${tc.name}`).toBe(false);
      expect(m.smokeSummary?.code, `case=${tc.name}`).toBe(tc.expectedCode);

      const cat = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(cat.body.smokeSeenProfileIds ?? [], `case=${tc.name}`).not.toContain('anima');
      world.cleanup();
    }
  }, 45_000);

  it('strips caller-injected __stelaxisSmokeProbeId from POST /start extraConfig so replaying injected probeId is rejected', async () => {
    const attackerProbeId = 'smoke-attacker-fixed-id';
    const world = await createSmokeTestWorld({
      computeBehavior: {
        onExec: (_session, script) => {
          if (!isSmokeScript(script)) return null;
          // Server must NEVER adopt caller-supplied __stelaxisSmokeProbeId
          expect(script).not.toContain(attackerProbeId);
          return {
            ok: true,
            exitCode: 0,
            stdout: buildValidSmokeOkStdout(script, { probeId: attackerProbeId }),
            stderr: '',
          };
        },
      },
    });

    const start = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({
        enableSmokeTest: true,
        extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: attackerProbeId },
      }),
    });
    expect(start.status).toBe(200);
    const run = await world.waitForRunTerminal(start.body.run!.id);
    expect(run.status).toBe('failed');
    expect(world.compute.launchExecCalls.length).toBe(0);
    const m = run.metrics as SmokeGuardMetrics;
    expect(m.smokeSummary?.code).toBe('SMOKE_RECORD_EXPIRED');
    const cat = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(cat.body.smokeSeenProfileIds ?? []).not.toContain('anima');
  });

  it('blocks unsupported engines on /preflight and /start when enableSmokeTest=true (never silent pass), and allows formal launch when enableSmokeTest=false', async () => {
    const noMethodEng = createUnsupportedMockEngine({ id: 'mock.unsup-nomethod', mode: 'no_method' });
    const emptyScriptEng = createUnsupportedMockEngine({ id: 'mock.unsup-empty', mode: 'empty_script' });
    const world = await createSmokeTestWorld({
      extraEngines: [noMethodEng, emptyScriptEng],
    });

    // 1. GET /catalog exposes supportsOneStepSmoke capability accurately
    const cat = await world.invokeTrainer<{
      engines: Array<{ id: string; supportsOneStepSmoke?: boolean }>;
    }>('GET', '/catalog');
    expect(cat.status).toBe(200);
    const headlessEntry = cat.body.engines.find((e) => e.id === 'stelaxis.engine-headless-lora');
    const noMethodEntry = cat.body.engines.find((e) => e.id === noMethodEng.id);
    expect(headlessEntry?.supportsOneStepSmoke).toBe(true);
    expect(noMethodEntry?.supportsOneStepSmoke).toBe(false);

    // 2. POST /preflight rejects non-boolean enableSmokeTest (400) and blocks enableSmokeTest: true on unsupported engine (0 CU + disable_smoke)
    const badPreRes = await world.invokeTrainer<{ ok: boolean; error?: string }>('POST', '/preflight', {
      body: {
        engineId: noMethodEng.id,
        profileId: `${noMethodEng.id}_recipe`,
        datasetId: 'smoke_ds',
        providerId: 'mock.compute',
        hardware: 'L4',
        enableSmokeTest: 'true',
      },
    });
    expect(badPreRes.status).toBe(400);
    expect(badPreRes.body.ok).toBe(false);
    expect(world.compute.acquireCalls).toBe(0);

    const preRes = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>('POST', '/preflight', {
      body: {
        engineId: noMethodEng.id,
        profileId: `${noMethodEng.id}_recipe`,
        datasetId: 'smoke_ds',
        providerId: 'mock.compute',
        hardware: 'L4',
        enableSmokeTest: true,
      },
    });
    expect(preRes.status).toBe(200);
    expect(preRes.body.report.ok).toBe(false);
    const smokePreCheck = preRes.body.report.checks.find((c) => c.id === 'smoke');
    expect(smokePreCheck?.ok).toBe(false);
    expect(smokePreCheck?.code).toBe('SMOKE_UNSUPPORTED');
    expect(smokePreCheck?.action?.kind).toBe('disable_smoke');
    expect(world.compute.acquireCalls).toBe(0);

    // 3. POST /start with enableSmokeTest: true on empty-script unsupported engine -> must block (even when executed === false!)
    const startUnsup = await world.invokeTrainer<{
      ok: boolean;
      run?: RunRecord;
      action?: { kind: string };
      preflightReport?: TrainerPreflightReport;
    }>('POST', '/start', {
      body: baseStartPayload({
        jobName: 'unsup_force_smoke',
        engineId: emptyScriptEng.id,
        profileId: `${emptyScriptEng.id}_recipe`,
        enableSmokeTest: true,
        autoStopOnFinish: true,
      }),
    });
    if (startUnsup.status === 400) {
      expect(startUnsup.body.ok).toBe(false);
      expect(startUnsup.body.action?.kind).toBe('disable_smoke');
      expect(world.compute.acquireCalls).toBe(0);
      expect(world.compute.launchExecCalls.length).toBe(0);
    } else {
      expect(startUnsup.status).toBe(200);
      const runUnsup = await world.waitForRunTerminal(startUnsup.body.run!.id);
      expect(runUnsup.status).toBe('failed');
      expect(world.compute.launchExecCalls.length).toBe(0);
      expect(world.compute.releaseCalls).toBe(0);
      const m = runUnsup.metrics as SmokeGuardMetrics;
      expect(m.smokeSummary?.ok).toBe(false);
      expect(m.smokeSummary?.unsupported).toBe(true);
      expect(m.smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
      expect(m.preflightAction?.kind).toBe('disable_smoke');
    }

    const catAfterUnsup = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(catAfterUnsup.body.smokeSeenProfileIds ?? []).not.toContain(`${emptyScriptEng.id}_recipe`);

    // 4. POST /start with enableSmokeTest: false on unsupported engine -> skips smoke cleanly and launches formal training
    world.compute.resetCounters();
    const startDisabled = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({
        jobName: 'unsup_disabled_smoke',
        engineId: noMethodEng.id,
        profileId: `${noMethodEng.id}_recipe`,
        enableSmokeTest: false,
      }),
    });
    expect(startDisabled.status).toBe(200);
    const runDisabled = await world.waitForRunTerminal(startDisabled.body.run!.id);
    expect(runDisabled.status).toBe('completed');
    expect(world.compute.smokeExecCalls.length).toBe(0);
    expect(world.compute.launchExecCalls.length).toBe(1);
  });

  it('guarantees zero release on G4, RTX PRO 6000, and reused GPU across 0033 record failures and runtime unsupported blocks', async () => {
    // 1. G4 + empty log exit 0 -> failed, zero launch, releases === 0
    const g4Empty = await createSmokeTestWorld({
      computeBehavior: {
        onExec: (_s, script) => (isSmokeScript(script) ? { ok: true, exitCode: 0, stdout: '', stderr: '' } : null),
      },
    });
    const s1 = await g4Empty.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'G4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(s1.status).toBe(200);
    const r1 = await g4Empty.waitForRunTerminal(s1.body.run!.id);
    expect(r1.status).toBe('failed');
    expect(g4Empty.compute.launchExecCalls.length).toBe(0);
    expect(g4Empty.compute.releaseCalls).toBe(0);
    expect((r1.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((r1.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_RECORD_MISSING');
    g4Empty.cleanup();

    // 2. RTX PRO 6000 (via session.gpuName) + total_memory peak spoof -> failed, zero launch, releases === 0
    const rtxTotalMem = await createSmokeTestWorld({
      computeBehavior: {
        acquireSessionOverride: { hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition', vramMib: 98304 },
        onExec: (_s, script) =>
          isSmokeScript(script)
            ? { ok: true, exitCode: 0, stdout: buildValidSmokeOkStdout(script, { peakVramGb: 96.0, peakVramSource: 'total_memory' }), stderr: '' }
            : null,
      },
    });
    const s2 = await rtxTotalMem.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(s2.status).toBe(200);
    const r2 = await rtxTotalMem.waitForRunTerminal(s2.body.run!.id);
    expect(r2.status).toBe('failed');
    expect(rtxTotalMem.compute.launchExecCalls.length).toBe(0);
    expect(rtxTotalMem.compute.releaseCalls).toBe(0);
    expect((r2.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((r2.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_METRICS_INVALID');
    rtxTotalMem.cleanup();

    // 3. Reused L4 session + runtime unsupported record -> failed, zero launch, releases === 0
    const reusedSess: ComputeSession = {
      id: 'sess-reused-0033-unsup',
      name: 'reused-l4-unsup',
      providerId: 'mock.compute',
      hardware: 'L4',
      gpuName: 'NVIDIA L4',
      vramMib: 23040,
      status: 'running',
      reused: true,
    };
    const reusedUnsup = await createSmokeTestWorld({
      computeBehavior: {
        liveSessions: [reusedSess],
        onExec: (_s, script) => {
          if (!isSmokeScript(script)) return null;
          const sc = extractSmokeContextFromScript(script);
          return {
            ok: false,
            exitCode: 3,
            stdout: formatSmokeRecordLine({
              version: 1,
              kind: 'unsupported',
              status: 'unsupported',
              engine: 'stelaxis.engine-headless-lora',
              runId: sc.runId,
              probeId: sc.probeId,
              cuda: false,
              executedSteps: 0,
              reason: 'runtime unsupported',
            }),
            stderr: '',
          };
        },
      },
    });
    const s3 = await reusedUnsup.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({
        hardware: 'L4',
        reuseSession: 'reused-l4-unsup',
        enableSmokeTest: true,
        autoStopOnFinish: true,
      }),
    });
    expect(s3.status).toBe(200);
    const r3 = await reusedUnsup.waitForRunTerminal(s3.body.run!.id);
    expect(r3.status).toBe('failed');
    expect(reusedUnsup.compute.launchExecCalls.length).toBe(0);
    expect(reusedUnsup.compute.releaseCalls).toBe(0);
    expect((r3.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((r3.metrics as SmokeGuardMetrics).smokeSummary?.unsupported).toBe(true);
    expect((r3.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
    expect((r3.metrics as SmokeGuardMetrics).preflightAction?.kind).toBe('disable_smoke');
    reusedUnsup.cleanup();

    // 4. Adversarial runtime executed=false + unsupported=true (empty script on real runId) -> trainLaunch MUST block via !smokeRes.ok
    //    Verify both fresh L4 (releases === 0) and G4 (releases === 0), zero launch, zero smokeSeen!
    const makeRuntimeEmptyEngine = (id: string): TrainingEngine => {
      const baseEng = createUnsupportedMockEngine({ id, mode: 'empty_script' });
      baseEng.buildSmokeTestScript = (_spec, runCtx) => {
        // Return a non-empty probe script if preflight/catalog invokes with synthetic probe runId,
        // and return empty script during real train-* run to directly test trainLaunch !smokeRes.ok when executed === false.
        if (!runCtx.runId.startsWith('train-')) {
          return '#!/usr/bin/env bash\necho "__STELAXIS_SMOKE_RESULT__ {}"\n';
        }
        return '   \n';
      };
      return baseEng;
    };

    const rtL4Eng = makeRuntimeEmptyEngine('mock.rt-empty-l4');
    const rtL4World = await createSmokeTestWorld({ extraEngines: [rtL4Eng] });
    const s4 = await rtL4World.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({
        jobName: 'rt_empty_l4',
        engineId: rtL4Eng.id,
        profileId: `${rtL4Eng.id}_recipe`,
        hardware: 'L4',
        enableSmokeTest: true,
        autoStopOnFinish: true,
      }),
    });
    expect(s4.status).toBe(200);
    const r4 = await rtL4World.waitForRunTerminal(s4.body.run!.id);
    expect(r4.status).toBe('failed');
    expect(rtL4World.compute.launchExecCalls.length).toBe(0);
    expect(rtL4World.compute.releaseCalls).toBe(0);
    const m4 = r4.metrics as SmokeGuardMetrics;
    expect(m4.smokeSummary?.ok).toBe(false);
    expect(m4.smokeSummary?.executed).toBe(false);
    expect(m4.smokeSummary?.unsupported).toBe(true);
    expect(m4.smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
    expect(m4.preflightAction?.kind).toBe('disable_smoke');
    const cat4 = await rtL4World.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(cat4.body.smokeSeenProfileIds ?? []).not.toContain(`${rtL4Eng.id}_recipe`);
    rtL4World.cleanup();

    const rtG4Eng = makeRuntimeEmptyEngine('mock.rt-empty-g4');
    const rtG4World = await createSmokeTestWorld({ extraEngines: [rtG4Eng] });
    const s5 = await rtG4World.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({
        jobName: 'rt_empty_g4',
        engineId: rtG4Eng.id,
        profileId: `${rtG4Eng.id}_recipe`,
        hardware: 'G4',
        enableSmokeTest: true,
        autoStopOnFinish: true,
      }),
    });
    expect(s5.status).toBe(200);
    const r5 = await rtG4World.waitForRunTerminal(s5.body.run!.id);
    expect(r5.status).toBe('failed');
    expect(rtG4World.compute.launchExecCalls.length).toBe(0);
    expect(rtG4World.compute.releaseCalls).toBe(0);
    expect((r5.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((r5.metrics as SmokeGuardMetrics).smokeSummary?.executed).toBe(false);
    expect((r5.metrics as SmokeGuardMetrics).smokeSummary?.unsupported).toBe(true);
    rtG4World.cleanup();
  }, 30_000);

  it('generates a fresh probeId on retry after failure/refresh, rejects replayed stale probeId, and preserves first-run default toggle semantics', async () => {
    let attempt = 0;
    const seenProbeIds: string[] = [];

    const world = await createSmokeTestWorld({
      computeBehavior: {
        onExec: (_session, script) => {
          if (!isSmokeScript(script)) return null;
          attempt += 1;
          const sc = extractSmokeContextFromScript(script);
          seenProbeIds.push(sc.probeId);
          if (attempt === 1) {
            // Attempt 1: empty log exit 0 -> must fail and NOT mark seen
            return { ok: true, exitCode: 0, stdout: '', stderr: '' };
          }
          if (attempt === 2) {
            // Attempt 2 (retry): maliciously replay Attempt 1's stale probeId -> must fail SMOKE_RECORD_EXPIRED
            return {
              ok: true,
              exitCode: 0,
              stdout: buildValidSmokeOkStdout(script, { probeId: seenProbeIds[0]! }),
              stderr: '',
            };
          }
          // Attempt 3 (retry): return valid record with current fresh probeId -> must pass
          return {
            ok: true,
            exitCode: 0,
            stdout: buildValidSmokeOkStdout(script),
            stderr: '',
          };
        },
      },
    });

    // Attempt 1 (unseen profile, omit enableSmokeTest -> defaults to true)
    const start1 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'retry_cycle_1' }),
    });
    expect(start1.status).toBe(200);
    const run1 = await world.waitForRunTerminal(start1.body.run!.id);
    expect(run1.status).toBe('failed');
    expect(world.compute.launchExecCalls.length).toBe(0);

    // Simulated page refresh: GET /catalog must NOT mark anima seen -> default toggle stays true for retry
    const cat1 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(cat1.body.smokeSeenProfileIds ?? []).not.toContain('anima');
    expect(resolveDefaultEnableSmokeTest('anima', cat1.body.smokeSeenProfileIds, true)).toBe(true);
    expect(resolveDefaultEnableSmokeTest('anima', cat1.body.smokeSeenProfileIds, false)).toBe(false);

    // Attempt 2 (retry after refresh, omit enableSmokeTest -> must generate a new probeId and reject stale probeId1 replay)
    const start2 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'retry_cycle_2' }),
    });
    expect(start2.status).toBe(200);
    const run2 = await world.waitForRunTerminal(start2.body.run!.id);
    expect(run2.status).toBe('failed');
    expect(world.compute.launchExecCalls.length).toBe(0);
    expect((run2.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_RECORD_EXPIRED');
    expect(seenProbeIds.length).toBe(2);
    expect(seenProbeIds[1]).not.toBe(seenProbeIds[0]);

    // Still not seen after second failure
    const cat2 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(cat2.body.smokeSeenProfileIds ?? []).not.toContain('anima');
    expect(resolveDefaultEnableSmokeTest('anima', cat2.body.smokeSeenProfileIds, true)).toBe(true);

    // Attempt 3 (retry succeeds with 3rd unique probeId)
    const start3 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'retry_cycle_3' }),
    });
    expect(start3.status).toBe(200);
    const run3 = await world.waitForRunTerminal(start3.body.run!.id);
    expect(run3.status).toBe('completed');
    expect(world.compute.launchExecCalls.length).toBe(1);
    expect(seenProbeIds.length).toBe(3);
    expect(new Set(seenProbeIds).size).toBe(3);

    // After genuine pass, refreshed catalog includes anima -> default toggle flips to false
    const cat3 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
    expect(cat3.body.smokeSeenProfileIds).toContain('anima');
    expect(resolveDefaultEnableSmokeTest('anima', cat3.body.smokeSeenProfileIds, true)).toBe(false);
  }, 30_000);
});

describe('0034 adversarial matrix: strict 1-step evidence, extra-step blocking, runtime unsupported hooks & UI pass guard', () => {
  const unitRunId = 'train-0034-unit';
  const unitProbeId = 'smoke-0034unit';
  const formalOutputDir = `/content/runs/${unitRunId}/output`;
  const driveOutputDir = `/content/drive/MyDrive/ai-toolkit/output/job__${unitRunId}`;
  const validIsolatedDir = `/content/runs/${unitRunId}/.stelaxis_smoke_${unitProbeId}/output`;

  const make0034Rec = (patch: Record<string, unknown> = {}): Record<string, unknown> => {
    const rec: Record<string, unknown> = {
      version: 1,
      kind: 'one_step_train',
      status: 'ok',
      engine: 'stelaxis.engine-headless-lora',
      runId: unitRunId,
      probeId: unitProbeId,
      cuda: true,
      executedSteps: 1,
      startStep: 0,
      endStep: 1,
      totalSteps: 1,
      forwardSteps: 1,
      backwardSteps: 1,
      optimizerSteps: 1,
      stepEvidenceSource: 'pytorch_hooks',
      peakVramGb: 14.1,
      peakVramSource: 'cuda_max_memory',
      stepDurationSec: 5.2,
      isolatedOutputDir: validIsolatedDir,
      savedCheckpoints: 0,
    };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete rec[k];
      else rec[k] = v;
    }
    return rec;
  };

  const verify0034 = (record: Record<string, unknown>, opts: { includeOkMarker?: boolean; stderr?: string } = {}) => {
    const stdout = [
      formatSmokeRecordLine(record),
      ...(opts.includeOkMarker === false ? [] : ['[+] STELAXIS_SMOKE_TEST_OK']),
    ].join('\n');
    return parseAndVerifySmokeCompletion({
      stdout,
      stderr: opts.stderr ?? '',
      expectedRunId: unitRunId,
      expectedProbeId: unitProbeId,
      formalOutputDir,
      driveOutputDir,
      gpuTotalVramGb: 22.5,
    });
  };

  it('blocks multi-step records (executedSteps=2, 9 & optimizerSteps=2) with SMOKE_EXTRA_STEPS and preserves strict valid 1-step evidence', () => {
    // Valid default engine hook sources (including grad_accum=4 and confirmed resume 8->9)
    for (const validRec of [
      make0034Rec({ stepEvidenceSource: 'pytorch_hooks' }),
      make0034Rec({ stepEvidenceSource: 'ai_toolkit_hooks', startStep: 8, endStep: 9, totalSteps: 9 }),
      make0034Rec({
        stepEvidenceSource: 'ai_toolkit_and_pytorch_hooks',
        startStep: 50000,
        endStep: 50001,
        totalSteps: 50001,
        forwardSteps: 4,
        backwardSteps: 4,
        optimizerSteps: 1,
      }),
    ]) {
      const okRes = verify0034(validRec);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.record.executedSteps).toBe(1);
        expect(okRes.record.totalSteps).toBe(validRec.totalSteps);
        expect(okRes.record.stepEvidenceSource).toBe(validRec.stepEvidenceSource);
      }
    }

    // Multi-step executedSteps: 2 and 9 (both forged status=ok and runtime-blocked status=error)
    const extraStepCases: Array<{ label: string; rec: Record<string, unknown>; includeOkMarker: boolean }> = [
      { label: 'forged_ok_steps_2', rec: make0034Rec({ executedSteps: 2, startStep: 0, endStep: 2, totalSteps: 2 }), includeOkMarker: true },
      { label: 'forged_ok_steps_9', rec: make0034Rec({ executedSteps: 9, startStep: 0, endStep: 9, totalSteps: 9 }), includeOkMarker: true },
      { label: 'forged_ok_resume_extra_2', rec: make0034Rec({ executedSteps: 2, startStep: 8, endStep: 10, totalSteps: 10 }), includeOkMarker: true },
      {
        label: 'runtime_blocked_steps_2',
        rec: make0034Rec({
          status: 'error',
          executedSteps: 2,
          startStep: 0,
          endStep: 1,
          totalSteps: 1,
          reason: '检测到训练试图执行第 2 步，已在参数更新前拦截',
        }),
        includeOkMarker: false,
      },
      {
        label: 'runtime_blocked_steps_9',
        rec: make0034Rec({
          status: 'error',
          executedSteps: 9,
          startStep: 0,
          endStep: 9,
          totalSteps: 9,
          reason: '检测到训练试图执行超过 1 步，已拦截',
        }),
        includeOkMarker: false,
      },
      { label: 'optimizer_steps_2', rec: make0034Rec({ optimizerSteps: 2 }), includeOkMarker: true },
    ];

    for (const tc of extraStepCases) {
      const res = verify0034(tc.rec, { includeOkMarker: tc.includeOkMarker });
      expect(res.ok, `case=${tc.label}`).toBe(false);
      if (!res.ok) expect(res.code, `case=${tc.label}`).toBe('SMOKE_EXTRA_STEPS');
    }
  });

  it('rejects missing default-engine hook evidence, all banned stepEvidenceSource values, zero phase counts, and totalSteps conflicts', () => {
    // 1. Default engine missing stepEvidenceSource or forward/backward/optimizerSteps (or using controlled_script)
    for (const missingCase of [
      { label: 'missing_source', patch: { stepEvidenceSource: undefined } },
      { label: 'headless_controlled_script', patch: { stepEvidenceSource: 'controlled_script' } },
      { label: 'missing_forward', patch: { forwardSteps: undefined } },
      { label: 'missing_backward', patch: { backwardSteps: undefined } },
      { label: 'missing_optimizer', patch: { optimizerSteps: undefined } },
    ]) {
      const res = verify0034(make0034Rec(missingCase.patch));
      expect(res.ok, `case=${missingCase.label}`).toBe(false);
      if (!res.ok) expect(res.code, `case=${missingCase.label}`).toBe('SMOKE_ENV_OR_ZERO_STEP');
    }

    // Custom engine controlled_script remains accepted (0033 backward compatibility)
    const customOk = verify0034(
      make0034Rec({
        engine: 'stelaxis.engine-custom-script',
        stepEvidenceSource: 'controlled_script',
        forwardSteps: undefined,
        backwardSteps: undefined,
        optimizerSteps: undefined,
      }),
    );
    expect(customOk.ok).toBe(true);

    // 2. All banned stepEvidenceSource values rejected for both default and custom engines
    const bannedSources = ['planned_steps', 'exit_code', 'vram_only', 'wrapper_assumed', 'filename_hint', 'unknown', ''];
    for (const banned of bannedSources) {
      for (const engine of ['stelaxis.engine-headless-lora', 'stelaxis.engine-custom-script']) {
        const res = verify0034(make0034Rec({ engine, stepEvidenceSource: banned }));
        expect(res.ok, `engine=${engine} source=${banned}`).toBe(false);
        if (!res.ok) expect(res.code, `engine=${engine} source=${banned}`).toBe('SMOKE_ENV_OR_ZERO_STEP');
      }
    }

    // 3. Zero phase counts (forwardSteps=0, backwardSteps=0, optimizerSteps=0) -> SMOKE_ENV_OR_ZERO_STEP
    for (const zeroPatch of [{ forwardSteps: 0 }, { backwardSteps: 0 }, { optimizerSteps: 0 }]) {
      const res = verify0034(make0034Rec(zeroPatch));
      expect(res.ok, `patch=${JSON.stringify(zeroPatch)}`).toBe(false);
      if (!res.ok) expect(res.code, `patch=${JSON.stringify(zeroPatch)}`).toBe('SMOKE_ENV_OR_ZERO_STEP');
    }

    // 4. Negative or fractional phase counts -> SMOKE_RECORD_CONTRADICTORY
    for (const badCountPatch of [{ forwardSteps: -1 }, { backwardSteps: 1.5 }, { optimizerSteps: -2 }]) {
      const res = verify0034(make0034Rec(badCountPatch));
      expect(res.ok, `patch=${JSON.stringify(badCountPatch)}`).toBe(false);
      if (!res.ok) expect(res.code, `patch=${JSON.stringify(badCountPatch)}`).toBe('SMOKE_RECORD_CONTRADICTORY');
    }

    // 5. totalSteps conflicts against endStep, startStep + executedSteps, or invalid values -> SMOKE_RECORD_CONTRADICTORY
    const totalConflictCases: Array<{ label: string; patch: Record<string, unknown> }> = [
      { label: 'total_vs_endStep_mismatch', patch: { startStep: 0, endStep: 1, totalSteps: 9, executedSteps: 1 } },
      { label: 'total_vs_start_plus_exec_mismatch', patch: { startStep: 8, endStep: undefined, totalSteps: 1, executedSteps: 1 } },
      { label: 'total_vs_start_plus_exec_high', patch: { startStep: 8, endStep: undefined, totalSteps: 10, executedSteps: 1 } },
      { label: 'total_zero', patch: { totalSteps: 0 } },
      { label: 'total_negative', patch: { totalSteps: -1 } },
      { label: 'total_float', patch: { totalSteps: 1.5 } },
    ];
    for (const tc of totalConflictCases) {
      const res = verify0034(make0034Rec(tc.patch));
      expect(res.ok, `case=${tc.label}`).toBe(false);
      if (!res.ok) expect(res.code, `case=${tc.label}`).toBe('SMOKE_RECORD_CONTRADICTORY');
    }
  });

  it('blocks multi-step, missing-evidence, banned-source, zero-phase, and totalSteps-conflict records in E2E POST /start and protects G4 / RTX PRO 6000 / reused GPU', async () => {
    interface E2E0034Case {
      name: string;
      expectedCode: string;
      patch: Record<string, unknown>;
      execOk?: boolean;
      exitCode?: number;
      includeOkMarker?: boolean;
    }

    const cases: E2E0034Case[] = [
      { name: 'extra_steps_2_forged', expectedCode: 'SMOKE_EXTRA_STEPS', patch: { executedSteps: 2, startStep: 0, endStep: 2, totalSteps: 2 } },
      { name: 'extra_steps_9_forged', expectedCode: 'SMOKE_EXTRA_STEPS', patch: { executedSteps: 9, startStep: 0, endStep: 9, totalSteps: 9 } },
      {
        name: 'extra_steps_2_runtime_exit4',
        expectedCode: 'SMOKE_EXTRA_STEPS',
        patch: { status: 'error', executedSteps: 2, startStep: 0, endStep: 1, totalSteps: 1, reason: '第 2 步训练在执行前被拦截' },
        execOk: false,
        exitCode: 4,
        includeOkMarker: false,
      },
      { name: 'missing_evidence_source', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { stepEvidenceSource: undefined } },
      { name: 'missing_forward_steps', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { forwardSteps: undefined } },
      { name: 'missing_backward_steps', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { backwardSteps: undefined } },
      { name: 'missing_optimizer_steps', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { optimizerSteps: undefined } },
      { name: 'banned_planned_steps', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { stepEvidenceSource: 'planned_steps' } },
      { name: 'banned_exit_code', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { stepEvidenceSource: 'exit_code' } },
      { name: 'banned_vram_only', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { stepEvidenceSource: 'vram_only' } },
      { name: 'banned_wrapper_assumed', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { stepEvidenceSource: 'wrapper_assumed' } },
      { name: 'banned_filename_hint', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { stepEvidenceSource: 'filename_hint' } },
      { name: 'forward_steps_zero', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { forwardSteps: 0 } },
      { name: 'backward_steps_zero', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { backwardSteps: 0 } },
      { name: 'optimizer_steps_zero', expectedCode: 'SMOKE_ENV_OR_ZERO_STEP', patch: { optimizerSteps: 0 } },
      { name: 'optimizer_steps_two', expectedCode: 'SMOKE_EXTRA_STEPS', patch: { optimizerSteps: 2 } },
      { name: 'total_steps_conflict', expectedCode: 'SMOKE_RECORD_CONTRADICTORY', patch: { startStep: 0, endStep: 1, totalSteps: 9, executedSteps: 1 } },
    ];

    const l4MatrixWorld = await createSmokeTestWorld();
    try {
      for (const tc of cases) {
        l4MatrixWorld.compute.resetCounters();
        l4MatrixWorld.compute.setBehavior({
          onExec: (_s, script) =>
            isSmokeScript(script)
              ? {
                  ok: tc.execOk ?? true,
                  exitCode: tc.exitCode ?? 0,
                  stdout: buildRawSmokeRecordStdout(script, tc.patch, { includeOkMarker: tc.includeOkMarker }),
                  stderr: '',
                }
              : null,
        });
        const start = await l4MatrixWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
          body: baseStartPayload({ jobName: `smoke0034_${tc.name}`, enableSmokeTest: true, autoStopOnFinish: true }),
        });
        expect(start.status, `case=${tc.name}`).toBe(200);
        const run = await l4MatrixWorld.waitForRunTerminal(start.body.run!.id);
        expect(run.status, `case=${tc.name}`).toBe('failed');
        expect(l4MatrixWorld.compute.smokeExecCalls.length, `case=${tc.name}`).toBe(1);
        expect(l4MatrixWorld.compute.launchExecCalls.length, `case=${tc.name}`).toBe(0);
        expect(l4MatrixWorld.compute.releaseCalls, `case=${tc.name}`).toBe(0);

        const m = run.metrics as SmokeGuardMetrics;
        expect(m.autoStopped, `case=${tc.name}`).toBe(false);
        expect(m.preflightOk, `case=${tc.name}`).toBe(false);
        expect(m.smokeSummary?.ok, `case=${tc.name}`).toBe(false);
        expect(m.smokeSummary?.code, `case=${tc.name}`).toBe(tc.expectedCode);

        const cat = await l4MatrixWorld.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
        expect(cat.body.smokeSeenProfileIds ?? [], `case=${tc.name}`).not.toContain('anima');
      }
    } finally {
      l4MatrixWorld.cleanup();
    }

    // Zero-release card protection on SMOKE_EXTRA_STEPS across G4, RTX PRO 6000 (by gpuName), and reused L4
    const extraStepExec = (steps: number) => (_s: ComputeSession, script: string): ExecResult | null =>
      isSmokeScript(script)
        ? {
            ok: false,
            exitCode: 4,
            stdout: buildRawSmokeRecordStdout(
              script,
              { status: 'error', executedSteps: steps, startStep: 0, endStep: steps, totalSteps: steps, reason: `检测到执行 ${steps} 步已拦截` },
              { includeOkMarker: false },
            ),
            stderr: '',
          }
        : null;

    // G4 + executedSteps=2 -> releases === 0
    const g4Extra = await createSmokeTestWorld({ computeBehavior: { onExec: extraStepExec(2) } });
    const sG4 = await g4Extra.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'G4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sG4.status).toBe(200);
    const rG4 = await g4Extra.waitForRunTerminal(sG4.body.run!.id);
    expect(rG4.status).toBe('failed');
    expect(g4Extra.compute.launchExecCalls.length).toBe(0);
    expect(g4Extra.compute.releaseCalls).toBe(0);
    expect((rG4.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((rG4.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_EXTRA_STEPS');
    expect((await g4Extra.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog')).body.smokeSeenProfileIds ?? []).not.toContain('anima');
    g4Extra.cleanup();

    // RTX PRO 6000 (via gpuName) + executedSteps=9 -> releases === 0
    const rtxExtra = await createSmokeTestWorld({
      computeBehavior: {
        acquireSessionOverride: { hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition', vramMib: 98304 },
        onExec: extraStepExec(9),
      },
    });
    const sRtx = await rtxExtra.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sRtx.status).toBe(200);
    const rRtx = await rtxExtra.waitForRunTerminal(sRtx.body.run!.id);
    expect(rRtx.status).toBe('failed');
    expect(rtxExtra.compute.launchExecCalls.length).toBe(0);
    expect(rtxExtra.compute.releaseCalls).toBe(0);
    expect((rRtx.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((rRtx.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_EXTRA_STEPS');
    rtxExtra.cleanup();

    // Reused L4 + executedSteps=2 -> releases === 0
    const reusedSess: ComputeSession = {
      id: 'sess-reused-extra-0034',
      name: 'reused-l4-extra-0034',
      providerId: 'mock.compute',
      hardware: 'L4',
      gpuName: 'NVIDIA L4',
      vramMib: 23040,
      status: 'running',
      reused: true,
    };
    const reuseExtra = await createSmokeTestWorld({
      computeBehavior: { liveSessions: [reusedSess], onExec: extraStepExec(2) },
    });
    const sReuse = await reuseExtra.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', reuseSession: 'reused-l4-extra-0034', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sReuse.status).toBe(200);
    const rReuse = await reuseExtra.waitForRunTerminal(sReuse.body.run!.id);
    expect(rReuse.status).toBe('failed');
    expect(reuseExtra.compute.launchExecCalls.length).toBe(0);
    expect(reuseExtra.compute.releaseCalls).toBe(0);
    expect((rReuse.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((rReuse.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_EXTRA_STEPS');
    reuseExtra.cleanup();
  }, 60_000);

  it('handles default-engine runtime missing PyTorch hooks (kind=unsupported, exitCode=3) with SMOKE_UNSUPPORTED + disable_smoke, protects G4/RTX PRO 6000/reused GPU, and launches normally when enableSmokeTest=false', async () => {
    const missingHooksReason =
      '当前 PyTorch 或训练内核缺少可核验的前向、反向与参数更新挂钩能力，无法证实 1 步训练真正执行；请检查引擎环境或关闭 1 步冒烟探测后直接启动原训练路径';

    const missingHooksExec = (_s: ComputeSession, script: string): ExecResult | null => {
      if (!isSmokeScript(script)) return null;
      const sc = extractSmokeContextFromScript(script);
      return {
        ok: false,
        exitCode: 3,
        stdout: formatSmokeRecordLine({
          version: 1,
          kind: 'unsupported',
          status: 'unsupported',
          engine: 'stelaxis.engine-headless-lora',
          runId: sc.runId,
          probeId: sc.probeId,
          cuda: true,
          executedSteps: 0,
          reason: missingHooksReason,
        }),
        stderr: '',
      };
    };

    // 1. Direct executeCloudSmokeTest unit verification + smokeResultToCheckItem
    const unitWorld = await createSmokeTestWorld({ computeBehavior: { onExec: missingHooksExec } });
    const headless = unitWorld.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const anima = (await headless.listModelProfiles!()).find((p) => p.id === 'anima')!;
    const unitCtx = makeUnitSmokeContext(headless, anima);
    const execUnitRes = await executeCloudSmokeTest({
      enableSmokeTest: true,
      provider: unitWorld.compute.provider,
      session: unitCtx.session,
      engine: headless,
      profile: anima,
      hardware: 'L4',
      gpuVramGb: 22.5,
      remoteSpec: unitCtx.remoteSpec,
      runCtx: unitCtx.runCtx,
    });
    expect(execUnitRes.ok).toBe(false);
    expect(execUnitRes.executed).toBe(false);
    expect(execUnitRes.unsupported).toBe(true);
    expect(execUnitRes.executedSteps).toBe(0);
    expect(execUnitRes.code).toBe('SMOKE_UNSUPPORTED');
    expect(execUnitRes.action?.kind).toBe('disable_smoke');
    expect(execUnitRes.detail).toContain('缺少可核验');
    const unitCheck = smokeResultToCheckItem(execUnitRes);
    expect(unitCheck.ok).toBe(false);
    expect(unitCheck.severity).toBe('error');
    expect(unitCheck.code).toBe('SMOKE_UNSUPPORTED');
    expect(unitCheck.action?.kind).toBe('disable_smoke');
    unitWorld.cleanup();

    // 2. E2E POST /start on fresh L4 -> SMOKE_UNSUPPORTED + disable_smoke, zero launch, zero smokeSeen, releases === 0
    const l4World = await createSmokeTestWorld({ computeBehavior: { onExec: missingHooksExec } });
    const sL4 = await l4World.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sL4.status).toBe(200);
    const rL4 = await l4World.waitForRunTerminal(sL4.body.run!.id);
    expect(rL4.status).toBe('failed');
    expect(l4World.compute.smokeExecCalls.length).toBe(1);
    expect(l4World.compute.launchExecCalls.length).toBe(0);
    expect(l4World.compute.releaseCalls).toBe(0);
    const mL4 = rL4.metrics as SmokeGuardMetrics;
    expect(mL4.smokeSummary?.ok).toBe(false);
    expect(mL4.smokeSummary?.executed).toBe(false);
    expect(mL4.smokeSummary?.unsupported).toBe(true);
    expect(mL4.smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
    expect(mL4.preflightAction?.kind).toBe('disable_smoke');
    expect((await l4World.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog')).body.smokeSeenProfileIds ?? []).not.toContain('anima');

    // Explicit enableSmokeTest: false immediately bypasses smoke and launches formal training
    l4World.compute.resetCounters();
    const sBypass = await l4World.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ jobName: 'headless_disable_smoke_bypass', hardware: 'L4', enableSmokeTest: false }),
    });
    expect(sBypass.status).toBe(200);
    const rBypass = await l4World.waitForRunTerminal(sBypass.body.run!.id);
    expect(rBypass.status).toBe('completed');
    expect(l4World.compute.smokeExecCalls.length).toBe(0);
    expect(l4World.compute.launchExecCalls.length).toBe(1);
    expect((await l4World.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog')).body.smokeSeenProfileIds ?? []).not.toContain('anima');
    l4World.cleanup();

    // 3. E2E POST /start card protection: G4, RTX PRO 6000 (by gpuName), and reused L4 -> releaseCalls === 0
    const g4World = await createSmokeTestWorld({ computeBehavior: { onExec: missingHooksExec } });
    const sG4 = await g4World.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'G4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sG4.status).toBe(200);
    const rG4 = await g4World.waitForRunTerminal(sG4.body.run!.id);
    expect(rG4.status).toBe('failed');
    expect(g4World.compute.launchExecCalls.length).toBe(0);
    expect(g4World.compute.releaseCalls).toBe(0);
    expect((rG4.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((rG4.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
    expect((rG4.metrics as SmokeGuardMetrics).preflightAction?.kind).toBe('disable_smoke');
    g4World.cleanup();

    const rtxWorld = await createSmokeTestWorld({
      computeBehavior: {
        acquireSessionOverride: { hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell Server Edition', vramMib: 98304 },
        onExec: missingHooksExec,
      },
    });
    const sRtx = await rtxWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sRtx.status).toBe(200);
    const rRtx = await rtxWorld.waitForRunTerminal(sRtx.body.run!.id);
    expect(rRtx.status).toBe('failed');
    expect(rtxWorld.compute.launchExecCalls.length).toBe(0);
    expect(rtxWorld.compute.releaseCalls).toBe(0);
    expect((rRtx.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((rRtx.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
    expect((rRtx.metrics as SmokeGuardMetrics).preflightAction?.kind).toBe('disable_smoke');
    rtxWorld.cleanup();

    const reusedSess: ComputeSession = {
      id: 'sess-reused-hooks-0034',
      name: 'reused-l4-hooks-0034',
      providerId: 'mock.compute',
      hardware: 'L4',
      gpuName: 'NVIDIA L4',
      vramMib: 23040,
      status: 'running',
      reused: true,
    };
    const reuseWorld = await createSmokeTestWorld({
      computeBehavior: { liveSessions: [reusedSess], onExec: missingHooksExec },
    });
    const sReuse = await reuseWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
      body: baseStartPayload({ hardware: 'L4', reuseSession: 'reused-l4-hooks-0034', enableSmokeTest: true, autoStopOnFinish: true }),
    });
    expect(sReuse.status).toBe(200);
    const rReuse = await reuseWorld.waitForRunTerminal(sReuse.body.run!.id);
    expect(rReuse.status).toBe('failed');
    expect(reuseWorld.compute.launchExecCalls.length).toBe(0);
    expect(reuseWorld.compute.releaseCalls).toBe(0);
    expect((rReuse.metrics as SmokeGuardMetrics).autoStopped).toBe(false);
    expect((rReuse.metrics as SmokeGuardMetrics).smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
    expect((rReuse.metrics as SmokeGuardMetrics).preflightAction?.kind).toBe('disable_smoke');
    reuseWorld.cleanup();
  }, 45_000);

  it('verifies PreflightDownloadBanner isVerifiedSmokePass accepts exact 1-step pass and rejects executedSteps=2/9/0 and SMOKE_EXTRA_STEPS', () => {
    const validOneStep: SmokeTestResult = {
      ok: true,
      executed: true,
      executedSteps: 1,
      startStep: 0,
      endStep: 1,
      totalSteps: 1,
      stepEvidenceSource: 'pytorch_hooks',
      peakVramGb: 14.2,
      peakVramSource: 'cuda_max_memory',
      stepDurationSec: 5.8,
      detail: '1 步冒烟探测通过',
    };
    expect(isVerifiedSmokePass(validOneStep)).toBe(true);
    expect(
      isVerifiedSmokePass({
        ...validOneStep,
        startStep: 8,
        endStep: 9,
        totalSteps: 9,
        stepEvidenceSource: 'ai_toolkit_and_pytorch_hooks',
      }),
    ).toBe(true);

    // Must reject executedSteps=2, 9, 0, negative, fractional, NaN, and SMOKE_EXTRA_STEPS
    expect(isVerifiedSmokePass({ ...validOneStep, executedSteps: 2 })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, executedSteps: 9 })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, executedSteps: 0 })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, executedSteps: -1 })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, executedSteps: 1.5 })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, executedSteps: Number.NaN })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, code: 'SMOKE_EXTRA_STEPS' })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, ok: false, executedSteps: 2, code: 'SMOKE_EXTRA_STEPS' })).toBe(false);

    // Preserve 0033 fail-closed UI checks
    expect(isVerifiedSmokePass({ ...validOneStep, code: 'SMOKE_UNSUPPORTED' })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, unsupported: true })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, peakVramSource: 'total_memory' })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, executed: false })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, ok: false })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, oomDetected: true })).toBe(false);
    expect(isVerifiedSmokePass({ ...validOneStep, importError: true })).toBe(false);
    expect(isVerifiedSmokePass(null)).toBe(false);
    expect(isVerifiedSmokePass(undefined)).toBe(false);
  });
});
