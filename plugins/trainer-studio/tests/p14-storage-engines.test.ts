import { compatibilityPath, manifestName } from './compatibilityPaths.js';
import { provideMockDeliveryInventory } from './deliveryFixture.js';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ModelProfileSchema,
  type AcquireGpuRequest,
  type CapabilityRegistry,
  type CloudDownloadProgress,
  type ComputeProvider,
  type ComputeSession,
  type DatasetProvider,
  type Disposable,
  type EnsureAssetsRequest,
  type EnsureAssetsResult,
  type ExecOptions,
  type ExecResult,
  type ModelProfile,
  type StelaxisEvent,
  type PluginContext,
  type PluginManifest,
  type PluginRouteDefinition,
  type PluginServerModule,
  type RemoteTrainContext,
  type RunEventRecord,
  type RunOrchestratorPort,
  type RunRecord,
  type RunStatus,
  type ScopedEventBus,
  type StorageCloudProvider,
  type TrainingEngine,
  type TrainJobSpec,
  type WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { compatHarness } from './compatHarness.js';
import trainerPlugin from '../src/server.js';
import { formatDownloadSummaryText } from '../src/assetDownloadProgress.js';
import { parseYamlOrJson } from '../src/yamlParser.js';

const TMP_PREFIX = 'stelaxis-p14-store-test-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..');
const DEFAULT_REMOTE_CACHE_DIR = '/content/drive/MyDrive/StelaxisModelsCache';
const BUILTIN_PROFILE_IDS = [
  'anima',
  'moss_image',
  'flux1_dev',
  'sdxl_illustrious',
  'dit_generic',
] as const;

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

function makeTmpDir(tag = 'case'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}${tag}-`));
  activeCleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeMiniSafetensors(dataBytes = 64, fillByte = 0x5a): Buffer {
  const headerObj = {
    'lora_down.weight': { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] },
  };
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
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = Buffer.from([0x78, 0x01, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function loadRealSiblingPlugin(dirName: string): Promise<{
  rootDir: string;
  manifest: PluginManifest;
  plugin: PluginServerModule;
  moduleExports: Record<string, unknown>;
}> {
  const rootDir = compatibilityPath(WORKSPACE_PLUGINS_ROOT, dirName);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, manifestName(dirName)), 'utf8'),
  ) as PluginManifest;
  const entryPath = path.join(rootDir, 'src', 'server.ts');
  const loaded = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown> & {
    default: PluginServerModule;
  };
  return { rootDir, manifest, plugin: loaded.default, moduleExports: loaded };
}

async function loadSiblingModule<T extends Record<string, unknown>>(
  dirName: string,
  relSrcPath: string,
): Promise<T> {
  const modPath = path.join(compatibilityPath(WORKSPACE_PLUGINS_ROOT, dirName), 'src', relSrcPath);
  return (await import(pathToFileURL(modPath).href)) as T;
}

let cachedPythonBin: string | null | undefined;
function findPythonBin(): string | null {
  if (cachedPythonBin !== undefined) return cachedPythonBin;
  for (const bin of ['python3', 'python']) {
    const res = spawnSync(bin, ['-I', '-S', '-c', 'print(1)'], { encoding: 'utf8', timeout: 5000 });
    if (res.status === 0) {
      cachedPythonBin = bin;
      return bin;
    }
  }
  cachedPythonBin = null;
  return null;
}

function findGitBash(): string | null {
  const candidates =
    process.platform === 'win32'
      ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
      : ['/bin/bash', '/usr/bin/bash'];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function spawnPythonAsync(
  pyBin: string,
  cwd: string,
  input: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(pyBin, ['-I', '-S', '-'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) child.kill();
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
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ status: code, stdout, stderr });
      }
    });
    child.stdin.end(input, 'utf8');
  });
}

function parseEnvVarFromScript(script: string, name: string): string | undefined {
  const sq = new RegExp(`\\b${name}='([^']*)'`).exec(script);
  if (sq) return sq[1];
  const dq = new RegExp(`\\b${name}="([^"]*)"`).exec(script);
  if (dq) return dq[1];
  const uq = new RegExp(`\\b${name}=([^\\s'";]+)`).exec(script);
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

function buildMockSmokeOkStdout(script: string, defaultEngine = 'stelaxis.engine-headless-lora'): string {
  const runId = parseEnvVarFromScript(script, 'STELAXIS_RUN_ID') ?? 'mock-run';
  const probeId = parseEnvVarFromScript(script, 'STELAXIS_SMOKE_ID') ?? 'smoke-mock';
  const engine = parseEnvVarFromScript(script, 'STELAXIS_ENGINE_ID') ?? defaultEngine;
  const smokeDir = parseEnvVarFromScript(script, 'SMOKE_DIR') ?? parseEnvVarFromScript(script, 'STELAXIS_SMOKE_DIR');
  const rawSmokeOut = parseEnvVarFromScript(script, 'STELAXIS_SMOKE_OUTPUT_DIR') ?? parseEnvVarFromScript(script, 'STELAXIS_SMOKE_OUT');
  const isolatedOutputDir =
    rawSmokeOut && !rawSmokeOut.includes('$')
      ? rawSmokeOut
      : smokeDir && !smokeDir.includes('$')
        ? `${smokeDir.replace(/\/+$/, '')}/output`
        : `/content/runs/${runId}/.stelaxis_smoke_${probeId}/output`;
  const resumeStep = Number.parseInt(parseEnvVarFromScript(script, 'STELAXIS_SMOKE_RESUME_STEP') ?? '0', 10);
  const startStep = Number.isInteger(resumeStep) && resumeStep >= 0 ? resumeStep : 0;
  const isCustomEngine = engine === 'stelaxis.engine-custom-script';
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
    ...(isCustomEngine
      ? {}
      : {
          totalSteps: startStep + 1,
          forwardSteps: 1,
          backwardSteps: 1,
          optimizerSteps: 1,
          stepEvidenceSource: 'pytorch_hooks',
        }),
    peakVramGb: 11.4,
    peakVramSource: 'cuda_max_memory',
    stepDurationSec: 2.2,
    isolatedOutputDir,
    savedCheckpoints: 0,
  };
  return `__STELAXIS_SMOKE_RESULT__ ${JSON.stringify(record)}\n[+] STELAXIS_SMOKE_TEST_OK\n`;
}

interface MockComputeBehavior {
  gpuVramMib?: number;
  remoteFreeBytes?: number;
  liveSessions?: ComputeSession[];
  onExec?: (
    session: ComputeSession,
    script: string,
    opts?: ExecOptions,
  ) => Promise<ExecResult | null | undefined> | ExecResult | null | undefined;
}

interface MockComputeHarness {
  provider: ComputeProvider;
  acquireCalls: number;
  acquireRequests: AcquireGpuRequest[];
  releaseCalls: number;
  releasedSessions: ComputeSession[];
  uploadedFiles: Map<string, string>;
  execCalls: Array<{ script: string; opts?: ExecOptions }>;
  launchExecCount: () => number;
  setBehavior: (patch: Partial<MockComputeBehavior>) => void;
}

function createMockComputeProvider(initial: MockComputeBehavior = {}): MockComputeHarness {
  let behavior: MockComputeBehavior = {
    gpuVramMib: 24_576,
    remoteFreeBytes: 120 * 1024 ** 3,
    ...initial,
  };
  let acquireCalls = 0;
  const acquireRequests: AcquireGpuRequest[] = [];
  let releaseCalls = 0;
  const releasedSessions: ComputeSession[] = [];
  const uploadedFiles = new Map<string, string>();
  const execCalls: Array<{ script: string; opts?: ExecOptions }> = [];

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
        vramMib: matched?.vramMib ?? behavior.gpuVramMib,
        status: 'running',
        reused: Boolean(req.reuseSession),
      };
    },
    release: async (session) => {
      releaseCalls += 1;
      releasedSessions.push(session);
    },
    extend: async () => ({ ok: true }),
    exec: async (session, script, opts): Promise<ExecResult> => {
      execCalls.push({ script, opts });
      if (behavior.onExec) {
        const custom = await behavior.onExec(session, script, opts);
        if (custom) return custom;
      }
      if (script.includes('nvidia-smi')) {
        const mib = session.vramMib ?? behavior.gpuVramMib ?? 24_576;
        return { ok: true, exitCode: 0, stdout: `${mib}\n`, stderr: '' };
      }
      if (/\bdf\b/.test(script)) {
        const freeBytes = behavior.remoteFreeBytes ?? 120 * 1024 ** 3;
        const totalBytes = freeBytes * 2;
        if (script.includes('-kP')) {
          const freeKb = Math.floor(freeBytes / 1024);
          const totalKb = Math.floor(totalBytes / 1024);
          return {
            ok: true,
            exitCode: 0,
            stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 ${totalKb} ${totalKb - freeKb} ${freeKb} 50% /content\n`,
            stderr: '',
          };
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: `Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 ${totalBytes} ${totalBytes - freeBytes} ${freeBytes} 50% /content\n`,
          stderr: '',
        };
      }
      if (isSmokeTestScript(script)) {
        return { ok: true, exitCode: 0, stdout: buildMockSmokeOkStdout(script), stderr: '' };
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
      uploadedFiles.set(remotePath, fs.readFileSync(localPath, 'utf8'));
    },
    downloadFile: async () => undefined,
    packAndUploadDir: async () => ({ fileCount: 2, archiveBytes: 4096 }),
    downloadAndExtractDir: async (_session, _remoteDir, localDir) => {
      fs.mkdirSync(localDir, { recursive: true });
      fs.writeFileSync(path.join(localDir, 'lora_final.safetensors'), makeMiniSafetensors(64, 0x5a));
      return { downloadedBytes: 256, fileCount: 1 };
    },
    mountStorage: async () => ({ ok: true, mountPath: '/content/drive' }),
    openPortForward: async () => {
      throw new Error('unused');
    },
    closePortForward: async () => undefined,
  };

  provideMockDeliveryInventory(provider, 'mock training execution completed\n');

  return {
    provider,
    get acquireCalls() {
      return acquireCalls;
    },
    acquireRequests,
    get releaseCalls() {
      return releaseCalls;
    },
    releasedSessions,
    uploadedFiles,
    execCalls,
    launchExecCount: () =>
      execCalls.filter((c) => c.script.includes('setsid bash') || c.script.includes('_run_train.sh')).length,
    setBehavior: (patch) => {
      behavior = { ...behavior, ...patch };
    },
  };
}

interface RouteResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

interface P14TestWorldOptions {
  enableStorageCloudReal?: boolean;
  storagePluginSettings?: Record<string, unknown>;
  coreSettings?: Record<string, unknown>;
  computeBehavior?: MockComputeBehavior;
}

interface P14TestWorld {
  rootDir: string;
  appDataRoot: string;
  datasetsRoot: string;
  registry: CapabilityRegistry;
  runs: RunOrchestratorPort;
  events: ScopedEventBus;
  emittedEvents: StelaxisEvent[];
  statusHistoryByRun: Map<string, RunStatus[]>;
  compute: MockComputeHarness;
  coreSettings: Record<string, unknown>;
  invokeTrainer: <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ) => Promise<RouteResponse<T>>;
  invokeCustomEngine: <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ) => Promise<RouteResponse<T>>;
  createDatasetOnDisk: (name: string, count?: number) => string;
  waitForRunTerminal: (runId: string, timeoutMs?: number) => Promise<RunRecord>;
  getRunLogs: (runId: string) => RunEventRecord[];
  registerStorageMock: (provider: Partial<StorageCloudProvider>) => Disposable;
}

async function createP14World(opts: P14TestWorldOptions = {}): Promise<P14TestWorld> {
  const rootDir = makeTmpDir('world');
  const appDataRoot = path.join(rootDir, 'app-data');
  const datasetsRoot = path.join(appDataRoot, 'datasets');
  fs.mkdirSync(datasetsRoot, { recursive: true });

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
    getComputeProvider: (id) =>
      id ? (computeProviders.get(id) ?? null) : (Array.from(computeProviders.values())[0] ?? null),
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
    getDatasetProvider: (id) =>
      id ? (datasetProviders.get(id) ?? null) : (Array.from(datasetProviders.values())[0] ?? null),
    listDatasetProviders: () => Array.from(datasetProviders.values()),
    registerStorageProvider(p) {
      storageProviders.set(p.id, p);
      return { dispose: () => { storageProviders.delete(p.id); } };
    },
    getStorageProvider: (id) =>
      id ? (storageProviders.get(id) ?? null) : (Array.from(storageProviders.values())[0] ?? null),
    listStorageProviders: () => Array.from(storageProviders.values()),
    registerWorkflowPort(p) {
      workflowPorts.set(p.id, p);
      return { dispose: () => { workflowPorts.delete(p.id); } };
    },
    getWorkflowPort: (id) =>
      id ? (workflowPorts.get(id) ?? null) : (Array.from(workflowPorts.values())[0] ?? null),
    listWorkflowPorts: () => Array.from(workflowPorts.values()),
  };

  const listeners = new Map<StelaxisEvent['type'], Set<(ev: StelaxisEvent) => void>>();
  const emittedEvents: StelaxisEvent[] = [];
  const statusHistoryByRun = new Map<string, RunStatus[]>();

  const recordStatus = (runId: string, status: RunStatus) => {
    const list = statusHistoryByRun.get(runId) ?? [];
    if (list[list.length - 1] !== status) list.push(status);
    statusHistoryByRun.set(runId, list);
  };

  const events: ScopedEventBus = {
    emit(ev) {
      emittedEvents.push(structuredClone(ev));
      if (ev.type === 'run.updated') recordStatus(ev.run.id, ev.run.status);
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

  const coreSettings: Record<string, unknown> = {
    outputDir: path.join(appDataRoot, 'output'),
    ...(opts.coreSettings ?? {}),
  };
  const trainerRoutes = new Map<string, PluginRouteDefinition>();
  const customEngineRoutes = new Map<string, PluginRouteDefinition>();
  const disposables: Disposable[] = [];

  const makeCtx = (
    manifest: PluginManifest,
    pluginRootDir: string,
    routeSink?: Map<string, PluginRouteDefinition>,
    initialPluginSettings?: Record<string, unknown>,
  ): PluginContext => {
    const pluginDataDir = path.join(appDataRoot, 'plugins', manifest.id);
    fs.mkdirSync(pluginDataDir, { recursive: true });
    const pluginSettings: Record<string, unknown> = { ...(initialPluginSettings ?? {}) };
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
        if (routeSink) routeSink.set(`${route.method} ${route.path}`, route);
        return {
          dispose: () => {
            if (routeSink) routeSink.delete(`${route.method} ${route.path}`);
          },
        };
      },
      registerInterval: () => ({ dispose: () => undefined }),
      registerDiagnostic: () => ({ dispose: () => undefined }),
    };
    disposables.push({
      dispose: () => {
        while (subscriptions.length > 0) subscriptions.pop()?.dispose();
      },
    });
    return ctx;
  };

  const compute = createMockComputeProvider(opts.computeBehavior);
  disposables.push(registry.registerComputeProvider(compute.provider));

  const dsLoaded = await loadRealSiblingPlugin('dataset-studio');
  await dsLoaded.plugin.activate(makeCtx(dsLoaded.manifest, dsLoaded.rootDir));

  const headlessLoaded = await loadRealSiblingPlugin('engine-headless-lora');
  await headlessLoaded.plugin.activate(makeCtx(headlessLoaded.manifest, headlessLoaded.rootDir));

  const customLoaded = await loadRealSiblingPlugin('engine-custom-script');
  await customLoaded.plugin.activate(makeCtx(customLoaded.manifest, customLoaded.rootDir, customEngineRoutes));

  let storageLoaded: Awaited<ReturnType<typeof loadRealSiblingPlugin>> | null = null;
  if (opts.enableStorageCloudReal) {
    storageLoaded = await loadRealSiblingPlugin('storage-cloud');
    await storageLoaded.plugin.activate(
      makeCtx(storageLoaded.manifest, storageLoaded.rootDir, undefined, opts.storagePluginSettings),
    );
  }

  const trainerManifest = JSON.parse(
    fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8'),
  ) as PluginManifest;
  await trainerPlugin.activate(compatHarness(makeCtx(trainerManifest, TRAINER_PLUGIN_ROOT, trainerRoutes)));

  activeCleanups.push(() => {
    storageLoaded?.plugin.deactivate?.();
    while (disposables.length > 0) {
      void disposables.pop()?.dispose();
    }
  });

  const invokeFrom = async <T = Record<string, unknown>>(
    map: Map<string, PluginRouteDefinition>,
    method: PluginRouteDefinition['method'],
    routePath: string,
    reqOpts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ): Promise<RouteResponse<T>> => {
    const route = map.get(`${method} ${routePath}`);
    if (!route) throw new Error(`Route not found: ${method} ${routePath}`);
    const res = await route.handler({
      method,
      path: routePath,
      query: reqOpts?.query ?? {},
      params: reqOpts?.params ?? {},
      body: reqOpts?.body,
      headers: {},
      signal: new AbortController().signal,
    });
    return {
      status: res.status ?? 200,
      headers: res.headers ?? {},
      body: (res.body ?? {}) as T,
    };
  };

  return {
    rootDir,
    appDataRoot,
    datasetsRoot,
    registry,
    runs,
    events,
    emittedEvents,
    statusHistoryByRun,
    compute,
    coreSettings,
    invokeTrainer: (method, routePath, reqOpts) => invokeFrom(trainerRoutes, method, routePath, reqOpts),
    invokeCustomEngine: (method, routePath, reqOpts) => invokeFrom(customEngineRoutes, method, routePath, reqOpts),
    createDatasetOnDisk(name: string, count = 2): string {
      const dir = path.join(datasetsRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      const png = createValidPngBuffer(1024, 1024);
      for (let i = 1; i <= count; i += 1) {
        fs.writeFileSync(path.join(dir, `img_${i}.png`), png);
        fs.writeFileSync(path.join(dir, `img_${i}.txt`), `sks_char portrait sample ${i}`, 'utf8');
      }
      return name;
    },
    async waitForRunTerminal(runId: string, timeoutMs = 8000): Promise<RunRecord> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const rec = runs.getRun(runId);
        if (rec && (rec.status === 'completed' || rec.status === 'stopped' || rec.status === 'failed')) {
          return rec;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for run ${runId}; current=${runs.getRun(runId)?.status}`);
    },
    getRunLogs: (runId: string) => runs.listLogs(runId),
    registerStorageMock(partial: Partial<StorageCloudProvider>): Disposable {
      const provider: StorageCloudProvider = {
        id: 'stelaxis.storage-cloud',
        displayName: 'Mock Storage Cloud',
        ensureAssetsOnSession: async () => ({
          ok: true,
          resolvedPaths: {},
          cacheHits: 0,
          downloadedBytes: 0,
          elapsedMs: 10,
        }),
        listCachedModels: async () => [],
        evictCacheEntry: async () => false,
        archiveArtifacts: async () => ({ ok: true, destinations: [] }),
        checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
        ...partial,
      };
      const disp = registry.registerStorageProvider(provider);
      disposables.push(disp);
      return disp;
    },
  };
}

function makeBaseSpec(overrides: Partial<TrainJobSpec> = {}): TrainJobSpec {
  return {
    runId: 'run-p14-test',
    jobName: 'p14_storage_job',
    engineId: 'stelaxis.engine-headless-lora',
    recipeId: 'anima',
    datasetId: 'ds_p14',
    datasetName: 'ds_p14',
    datasetRemotePath: '/content/runs/run-p14-test/dataset',
    triggerWord: 'sks_p14',
    steps: 200,
    learningRate: 0.0001,
    loraRank: 16,
    batchSize: 1,
    gradAccum: 2,
    saveEvery: 100,
    resolution: 1024,
    disableSampling: true,
    cacheTextEmbeddings: false,
    extraConfig: {},
    ...overrides,
  };
}

function makeBaseRunCtx(runId = 'run-p14-test'): RemoteTrainContext {
  return {
    runId,
    remoteRunDir: `/content/runs/${runId}`,
    remoteDatasetDir: `/content/runs/${runId}/dataset`,
    remoteOutputDir: `/content/runs/${runId}/output`,
    remoteSecretsPath: `/content/runs/${runId}/secrets.env`,
  };
}

function collectRunTextEvidence(world: P14TestWorld, run: RunRecord): string {
  const logsText = world.getRunLogs(run.id).map((l) => l.message).join('\n');
  const metricsJson = JSON.stringify(run.metrics ?? {});
  const runUpdatedJson = JSON.stringify(
    world.emittedEvents.filter((e) => e.type === 'run.updated' && e.run.id === run.id),
  );
  return `${logsText}\n${metricsJson}\n${runUpdatedJson}`;
}

function makeFakeUrlopenHeader(payloadByKeyword: Record<string, string>, opts?: { forbidNetwork?: boolean; failHttp?: boolean }): string {
  const tableJson = JSON.stringify(payloadByKeyword);
  return [
    'import io, json, shutil, sys, urllib.error, urllib.request',
    'shutil.which = lambda _x: None',
    `_PAYLOADS = json.loads(${JSON.stringify(tableJson)})`,
    'def _fake_urlopen(req, **kwargs):',
    '    url = req.full_url',
    '    print("__URLOPEN_CALL__ " + url, flush=True)',
    ...(opts?.forbidNetwork ? ['    raise AssertionError("cache hit must make 0 network requests: " + url)'] : []),
    ...(opts?.failHttp ? ['    raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)'] : []),
    '    chosen = b"default-model-weights"',
    '    for k, v in _PAYLOADS.items():',
    '        if k in url:',
    '            chosen = v.encode("utf-8")',
    '            break',
    '    stream = io.BytesIO(chosen)',
    '    stream.headers = {"Content-Length": str(len(chosen))}',
    '    return stream',
    'urllib.request.urlopen = _fake_urlopen',
    'sys.modules["huggingface_hub"] = None',
    'sys.modules["modelscope"] = None',
  ].join('\n');
}

describe('P14-18-1: Storage 缓存命中（零字节下载 + cacheHits > 0 + 底模缓存命中）', () => {
  it('命中缓存时零字节下载、cacheHits > 0、推送缓存命中进度与「底模缓存命中」文案，且解析路径真实落入 job_config.yaml', async () => {
    const world = await createP14World();
    const dsId = world.createDatasetOnDisk('ds_cache_hit');
    const capturedRequests: EnsureAssetsRequest[] = [];

    world.registerStorageMock({
      ensureAssetsOnSession: async (req): Promise<EnsureAssetsResult> => {
        capturedRequests.push(req);
        req.onProgress?.({
          taskId: 'cache-hit-task-1',
          assetRole: 'transformer',
          sourceLabel: 'circlestone-labs/Anima',
          downloadedBytes: 0,
          totalBytes: 12_884_901_888,
          speedBytesPerSec: 0,
          cacheHit: false,
          stage: 'checking_cache',
        });
        req.onProgress?.({
          taskId: 'cache-hit-task-1',
          assetRole: 'transformer',
          sourceLabel: 'circlestone-labs/Anima',
          downloadedBytes: 0,
          totalBytes: 12_884_901_888,
          speedBytesPerSec: 0,
          cacheHit: true,
          stage: 'linking',
        });
        req.onProgress?.({
          taskId: 'cache-hit-task-1',
          assetRole: 'transformer',
          sourceLabel: 'circlestone-labs/Anima',
          downloadedBytes: 0,
          totalBytes: 12_884_901_888,
          speedBytesPerSec: 0,
          cacheHit: true,
          stage: 'done',
        });
        return {
          ok: true,
          resolvedPaths: { transformer: '/content/models/anima/circlestone-labs__Anima' },
          cacheHits: 1,
          downloadedBytes: 0,
          elapsedMs: 800,
        };
      },
    });

    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'cache_hit_run',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'anima',
        datasetId: dsId,
        hardware: 'L4',
        useCloudCache: true,
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);
    expect(startRes.body.ok).toBe(true);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('completed');

    // Storage provider invoked with profile target dir and remote cache enabled
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.remoteTargetDir).toBe('/content/models/anima');
    expect(capturedRequests[0]!.useRemoteCache).toBe(true);

    // Status order includes downloading before installing/running
    const statuses = world.statusHistoryByRun.get(terminal.id) ?? [];
    expect(statuses).toContain('downloading');
    expect(statuses.indexOf('downloading')).toBeLessThan(statuses.indexOf('installing'));
    expect(statuses.indexOf('installing')).toBeLessThan(statuses.indexOf('running'));

    // Progress SSE events confirm 0-byte download and cacheHit=true
    const dlEvents = world.emittedEvents.filter(
      (ev): ev is Extract<StelaxisEvent, { type: 'storage.download.progress' }> =>
        ev.type === 'storage.download.progress' && ev.runId === terminal.id,
    );
    expect(dlEvents.length).toBeGreaterThan(0);
    expect(dlEvents.some((ev) => ev.progress.cacheHit === true && ev.progress.downloadedBytes === 0)).toBe(true);
    expect(dlEvents.every((ev) => ev.progress.downloadedBytes === 0)).toBe(true);

    // Metrics / logs record cacheHits > 0, downloadedBytes === 0 and 「底模缓存命中」 copy
    const metricsRecord = terminal.metrics as Record<string, unknown>;
    const downloadSummary = metricsRecord.downloadSummary as Record<string, unknown> | undefined;
    const downloadProgress = metricsRecord.downloadProgress as CloudDownloadProgress | null | undefined;
    if (downloadSummary) {
      expect(Number(downloadSummary.cacheHits ?? 0)).toBeGreaterThan(0);
      expect(Number(downloadSummary.downloadedBytes ?? -1)).toBe(0);
    } else if (downloadProgress) {
      expect(downloadProgress.cacheHit).toBe(true);
      expect(downloadProgress.downloadedBytes).toBe(0);
    }

    const evidenceText = collectRunTextEvidence(world, terminal);
    expect(evidenceText).toContain('底模缓存命中');
    expect(evidenceText).toContain('0.8s 就绪');
    // Volume 6 §5 golden formatting contract check
    expect(
      formatDownloadSummaryText({
        stage: 'done',
        cacheHit: true,
        cacheHits: 1,
        totalAssets: 1,
        downloadedBytes: 0,
        totalBytes: 12_884_901_888,
        speedBytesPerSec: 0,
        elapsedMs: 800,
      }),
    ).toBe('底模缓存命中 · 0.8s 就绪');
    expect(
      formatDownloadSummaryText({
        stage: 'downloading',
        cacheHit: false,
        cacheHits: 0,
        totalAssets: 1,
        downloadedBytes: Math.round(14.2 * 1024 ** 3),
        totalBytes: Math.round(23.8 * 1024 ** 3),
        speedBytesPerSec: 385 * 1024 ** 2,
        elapsedMs: 38_000,
      }),
    ).toBe('底模下载 · 14.2 / 23.8 GB · 385 MB/s');

    // Resolved cached path is written into uploaded job_config.yaml
    const yamlText = world.compute.uploadedFiles.get(`${terminal.remoteRunDir}/job_config.yaml`);
    expect(yamlText).toBeTruthy();
    const parsedYaml = parseYamlOrJson(yamlText!) as {
      config: { process: Array<{ model: Record<string, unknown> }> };
    };
    expect(parsedYaml.config.process[0]!.model.name_or_path).toBe('/content/models/anima/circlestone-labs__Anima');
  });

  it('真实 storage-cloud 插件 + 真实 Python 持久化缓存卷联调：零网络请求（urlopen=0）、cacheHits=1 与缓存命中文案', async () => {
    const pyBin = findPythonBin();
    if (!pyBin) return;

    const cacheVol = makeTmpDir('real-cache-vol');
    const seedDir = makeTmpDir('real-cache-seed');
    const pySandboxDir = makeTmpDir('real-py-box');
    const modelsDir = path.join(pySandboxDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });

    const assetUrl = 'https://example.org/p14-cached-anima.safetensors';
    const cachedBytes = 'REAL_P14_CACHED_WEIGHT_CONTENT_V1';
    const seedFile = path.join(seedDir, 'p14-cached-anima.safetensors');
    fs.writeFileSync(seedFile, cachedBytes, 'utf8');

    const cacheIndexMod = await loadSiblingModule<{
      writeCacheEntryAtomic: (opts: {
        cacheRoot: string;
        keyInput: { sourceType: 'direct_url'; repoOrUrl: string; revision: string };
        mode: 'file';
        sourcePath: string;
        entryFileRelPath: string;
        name: string;
      }) => Promise<{ written: boolean; cacheKey: string }>;
    }>('storage-cloud', 'cacheIndex.ts');

    const written = await cacheIndexMod.writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'direct_url', repoOrUrl: assetUrl, revision: 'main' },
      mode: 'file',
      sourcePath: seedFile,
      entryFileRelPath: 'p14-cached-anima.safetensors',
      name: 'P14 Cached Model',
    });
    expect(written.written).toBe(true);

    let urlopenCount = 0;
    const pyHeader = makeFakeUrlopenHeader({ 'p14-cached-anima': 'MUST_NEVER_FETCH' }, { forbidNetwork: true });

    const world = await createP14World({
      enableStorageCloudReal: true,
      storagePluginSettings: {
        remoteCacheEnabled: true,
        remoteCacheDir: DEFAULT_REMOTE_CACHE_DIR,
        remoteCacheWriteBack: false,
      },
      computeBehavior: {
        onExec: async (_session, script, execOpts) => {
          const b64Match = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(script);
          const pyMatch = /python3 - <<'__STELAXIS_PY_EOF__'\n([\s\S]*?)\n__STELAXIS_PY_EOF__/.exec(script);
          if (!b64Match || !pyMatch) return null;

          const decoded = Buffer.from(b64Match[1]!, 'base64')
            .toString('utf8')
            .replaceAll('/content/models', modelsDir.replaceAll('\\', '/'));
          const tasksB64 = Buffer.from(decoded, 'utf8').toString('base64');
          const rawCacheDirEnv = parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_DIR') ?? '';
          const mappedCacheDir = rawCacheDirEnv === DEFAULT_REMOTE_CACHE_DIR ? cacheVol : rawCacheDirEnv;

          const r = await spawnPythonAsync(pyBin, pySandboxDir, `${pyHeader}\n${pyMatch[1]!}`, {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: pySandboxDir,
            TEMP: pySandboxDir,
            TMP: pySandboxDir,
            STELAXIS_DL_TASK_ID: parseEnvVarFromScript(script, 'STELAXIS_DL_TASK_ID') ?? 'p14_cache_task',
            STELAXIS_DL_TASKS_B64: tasksB64,
            STELAXIS_DL_CONCURRENCY: '1',
            STELAXIS_DL_PARTS_ROOT: path.join(fs.realpathSync.native(pySandboxDir), 'parts'),
            STELAXIS_DL_SECRET_FILE: path.join(pySandboxDir, 'missing-secrets.json'),
            STELAXIS_DL_ARIA_CONF: path.join(pySandboxDir, 'aria.conf'),
            STELAXIS_DL_CACHE_ENABLED: parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_ENABLED') ?? '0',
            STELAXIS_DL_CACHE_DIR: mappedCacheDir,
            STELAXIS_DL_CACHE_WRITEBACK: parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_WRITEBACK') ?? '0',
          });
          urlopenCount += (r.stdout.match(/^__URLOPEN_CALL__ /gm) ?? []).length;
          execOpts?.onOutput?.(r.stdout);
          return { ok: r.status === 0, exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
        },
      },
    });

    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const baseProfile = (await engine.listModelProfiles!()).find((p) => p.id === 'anima')!;
    const cachedProfile: ModelProfile = ModelProfileSchema.parse({
      ...structuredClone(baseProfile),
      id: 'p14-real-cached-profile',
      name: 'P14 Real Cached Profile',
      isBuiltin: false,
      assets: [
        {
          role: 'transformer',
          sourceType: 'direct_url',
          repoOrUrl: assetUrl,
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
          sha256: sha256Text(cachedBytes),
          approxBytes: cachedBytes.length,
        },
      ],
    });
    await engine.importModelProfile!(cachedProfile);

    const dsId = world.createDatasetOnDisk('ds_real_cache');
    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'real_cache_hit_job',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: cachedProfile.id,
        datasetId: dsId,
        hardware: 'L4',
        useCloudCache: true,
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id, 15_000);
    expect(terminal.status).toBe('completed');
    expect(urlopenCount).toBe(0);
    expect(
      fs.readFileSync(path.join(modelsDir, 'p14-real-cached-profile', 'p14-cached-anima.safetensors'), 'utf8'),
    ).toBe(cachedBytes);

    const dlEvents = world.emittedEvents.filter(
      (ev): ev is Extract<StelaxisEvent, { type: 'storage.download.progress' }> =>
        ev.type === 'storage.download.progress' && ev.runId === terminal.id,
    );
    expect(dlEvents.some((ev) => ev.progress.cacheHit === true && ev.progress.downloadedBytes === 0)).toBe(true);
    expect(collectRunTextEvidence(world, terminal)).toContain('底模缓存命中');

    const yamlText = world.compute.uploadedFiles.get(`${terminal.remoteRunDir}/job_config.yaml`);
    expect(yamlText).toBeTruthy();
    const parsed = parseYamlOrJson(yamlText!) as { config: { process: Array<{ model: Record<string, unknown> }> } };
    expect(parsed.config.process[0]!.model.name_or_path).toBe(
      '/content/models/p14-real-cached-profile/p14-cached-anima.safetensors',
    );
  }, 30_000);

  it('混合场景（1 项缓存命中 + 1 项网络直下）准确上报非零下载量与「底模下载」速率文案，不伪造全量命中', async () => {
    const world = await createP14World();
    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const baseProfile = (await engine.listModelProfiles!()).find((p) => p.id === 'anima')!;
    const multiProfile = ModelProfileSchema.parse({
      ...structuredClone(baseProfile),
      id: 'p14-mixed-assets',
      name: 'P14 Mixed Assets',
      isBuiltin: false,
      assets: [
        {
          role: 'transformer',
          sourceType: 'huggingface',
          repoOrUrl: 'org/main-dit',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
          approxBytes: 20 * 1024 ** 3,
        },
        {
          role: 'vae',
          sourceType: 'huggingface',
          repoOrUrl: 'org/cached-vae',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
          approxBytes: 335 * 1024 ** 2,
        },
      ],
    });
    await engine.importModelProfile!(multiProfile);

    world.registerStorageMock({
      ensureAssetsOnSession: async (req) => {
        req.onProgress?.({
          taskId: 'mix-1',
          assetRole: 'vae',
          sourceLabel: 'org/cached-vae',
          downloadedBytes: 0,
          totalBytes: 335 * 1024 ** 2,
          speedBytesPerSec: 0,
          cacheHit: true,
          stage: 'done',
        });
        req.onProgress?.({
          taskId: 'mix-1',
          assetRole: 'transformer',
          sourceLabel: 'org/main-dit',
          downloadedBytes: Math.round(14.2 * 1024 ** 3),
          totalBytes: Math.round(23.8 * 1024 ** 3),
          speedBytesPerSec: 385 * 1024 ** 2,
          cacheHit: false,
          stage: 'downloading',
        });
        req.onProgress?.({
          taskId: 'mix-1',
          assetRole: 'transformer',
          sourceLabel: 'org/main-dit',
          downloadedBytes: Math.round(23.8 * 1024 ** 3),
          totalBytes: Math.round(23.8 * 1024 ** 3),
          speedBytesPerSec: 385 * 1024 ** 2,
          cacheHit: false,
          stage: 'done',
        });
        return {
          ok: true,
          resolvedPaths: {
            transformer: '/content/models/p14-mixed-assets/main-dit',
            vae: '/content/models/p14-mixed-assets/cached-vae.safetensors',
          },
          cacheHits: 1,
          downloadedBytes: Math.round(23.8 * 1024 ** 3),
          elapsedMs: 62_000,
        };
      },
    });

    const dsId = world.createDatasetOnDisk('ds_mixed');
    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'mixed_cache_download',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: multiProfile.id,
        datasetId: dsId,
        hardware: 'L4',
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);
    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('completed');

    const evidenceText = collectRunTextEvidence(world, terminal);
    expect(evidenceText).toMatch(/底模下载/);
    expect(evidenceText).toMatch(/GB/);

    const yamlText = world.compute.uploadedFiles.get(`${terminal.remoteRunDir}/job_config.yaml`);
    const parsed = parseYamlOrJson(yamlText!) as { config: { process: Array<{ model: Record<string, unknown> }> } };
    expect(parsed.config.process[0]!.model.name_or_path).toBe('/content/models/p14-mixed-assets/main-dit');
    expect(parsed.config.process[0]!.model.vae_path).toBe('/content/models/p14-mixed-assets/cached-vae.safetensors');
  });
});

describe('P14-18-2: 损坏缓存 / 缺失文件 / 非法越界路径（.. 等）拦截报错与脱敏', () => {
  const maliciousStorageCases: Array<{
    name: string;
    result: EnsureAssetsResult;
    secretToRedact?: string;
  }> = [
    {
      name: '含 .. 路径穿越 (/content/models/../../../etc/passwd)',
      result: {
        ok: true,
        resolvedPaths: { transformer: '/content/models/../../../etc/passwd' },
        cacheHits: 1,
        downloadedBytes: 0,
        elapsedMs: 100,
      },
    },
    {
      name: '中间段含 .. 越界 (/content/models/anima/../other/model.safetensors)',
      result: {
        ok: true,
        resolvedPaths: { transformer: '/content/models/anima/../other/model.safetensors' },
        cacheHits: 1,
        downloadedBytes: 0,
        elapsedMs: 100,
      },
    },
    {
      name: 'URL 编码越界 (/content/models/%2e%2e/etc/passwd)',
      result: {
        ok: true,
        resolvedPaths: { transformer: '/content/models/%2e%2e/etc/passwd' },
        cacheHits: 1,
        downloadedBytes: 0,
        elapsedMs: 100,
      },
    },
    {
      name: '孤立根目录路径 (/)',
      result: {
        ok: true,
        resolvedPaths: { transformer: '/' },
        cacheHits: 1,
        downloadedBytes: 0,
        elapsedMs: 100,
      },
    },
    {
      name: '非绝对路径 (models/anima/weights.safetensors)',
      result: {
        ok: true,
        resolvedPaths: { transformer: 'models/anima/weights.safetensors' },
        cacheHits: 1,
        downloadedBytes: 0,
        elapsedMs: 100,
      },
    },
    {
      name: '反斜杠 / Windows 路径 (/content/models\\evil.safetensors)',
      result: {
        ok: true,
        resolvedPaths: { transformer: '/content/models\\evil.safetensors' },
        cacheHits: 0,
        downloadedBytes: 1024,
        elapsedMs: 100,
      },
    },
    {
      name: '换行控制字符注入 (/content/models/a.safetensors\\nrm -rf /)',
      result: {
        ok: true,
        resolvedPaths: { transformer: '/content/models/a.safetensors\nrm -rf /' },
        cacheHits: 0,
        downloadedBytes: 1024,
        elapsedMs: 100,
      },
    },
    {
      name: 'NUL 字节注入 (/content/models/a\\0b.safetensors)',
      result: {
        ok: true,
        resolvedPaths: { transformer: '/content/models/a\0b.safetensors' },
        cacheHits: 0,
        downloadedBytes: 1024,
        elapsedMs: 100,
      },
    },
    {
      name: '空字符串 / 空白路径',
      result: {
        ok: true,
        resolvedPaths: { transformer: '   ' },
        cacheHits: 0,
        downloadedBytes: 0,
        elapsedMs: 100,
      },
    },
    {
      name: 'ok=true 但 resolvedPaths 为空对象（缺失资产路径）',
      result: {
        ok: true,
        resolvedPaths: {},
        cacheHits: 0,
        downloadedBytes: 0,
        elapsedMs: 100,
      },
    },
    {
      name: '损坏缓存报错（含敏感 Token 原文须脱敏）',
      result: {
        ok: false,
        resolvedPaths: {},
        cacheHits: 0,
        downloadedBytes: 0,
        elapsedMs: 120,
        error: '缓存校验失败（SHA-256 不匹配，文件缺失）Authorization: Bearer hf_secret_store_leak_98765',
      },
      secretToRedact: 'hf_secret_store_leak_98765',
    },
  ];

  for (const tc of maliciousStorageCases) {
    it(`阻断非法/损坏返回：${tc.name} — 绝不继续上传配置或启动训练，且保留会话`, async () => {
      const world = await createP14World({
        coreSettings: tc.secretToRedact ? { hfToken: tc.secretToRedact } : {},
      });
      const dsId = world.createDatasetOnDisk('ds_bad_storage');

      world.registerStorageMock({
        ensureAssetsOnSession: async () => structuredClone(tc.result),
      });

      const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
        body: {
          jobName: 'bad_storage_guard',
          engineId: 'stelaxis.engine-headless-lora',
          profileId: 'anima',
          datasetId: dsId,
          hardware: 'L4',
          autoStopOnFinish: true,
          enableSmokeTest: false,
        },
      });
      expect(startRes.status).toBe(200);

      const terminal = await world.waitForRunTerminal(startRes.body.run.id);
      expect(terminal.status).toBe('failed');
      expect(world.compute.launchExecCount()).toBe(0);
      expect(world.compute.uploadedFiles.has(`${terminal.remoteRunDir}/job_config.yaml`)).toBe(false);
      expect(world.compute.uploadedFiles.has(`${terminal.remoteRunDir}/_run_train.sh`)).toBe(false);
      // Asset preparation failed before delivery. Keep the managed L4.
      expect(world.compute.releaseCalls).toBe(0);

      const evidenceText = collectRunTextEvidence(world, terminal);
      expect(String(terminal.metrics.message ?? '').length).toBeGreaterThan(0);
      if (tc.secretToRedact) {
        expect(evidenceText).not.toContain(tc.secretToRedact);
      }
    });
  }

  it('多资产 Profile 缺失必需角色路径时拦截报错，且在 G4 / 复用卡上绝不释放云卡', async () => {
    const world = await createP14World({
      computeBehavior: {
        liveSessions: [
          {
            id: 'sess-g4-keep',
            name: 'gpu-g4-protected',
            providerId: 'mock.compute',
            hardware: 'G4',
            gpuName: 'NVIDIA RTX PRO 6000',
            vramMib: 98_304,
            status: 'running',
            reused: true,
          },
        ],
      },
    });
    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const baseProfile = (await engine.listModelProfiles!()).find((p) => p.id === 'anima')!;
    const twoAssetProfile = ModelProfileSchema.parse({
      ...structuredClone(baseProfile),
      id: 'p14-two-assets-missing-one',
      name: 'P14 Two Assets',
      isBuiltin: false,
      assets: [
        {
          role: 'transformer',
          sourceType: 'huggingface',
          repoOrUrl: 'org/main-model',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
        },
        {
          role: 'vae',
          sourceType: 'huggingface',
          repoOrUrl: 'org/vae-model',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
        },
      ],
    });
    await engine.importModelProfile!(twoAssetProfile);

    // Returns only vae, missing transformer!
    world.registerStorageMock({
      ensureAssetsOnSession: async () => ({
        ok: true,
        resolvedPaths: { vae: '/content/models/p14-two-assets-missing-one/vae.safetensors' },
        cacheHits: 1,
        downloadedBytes: 0,
        elapsedMs: 50,
      }),
    });

    const dsId = world.createDatasetOnDisk('ds_missing_role');
    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'missing_role_g4_guard',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: twoAssetProfile.id,
        datasetId: dsId,
        hardware: 'G4',
        reuseSession: 'gpu-g4-protected',
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('failed');
    expect(world.compute.launchExecCount()).toBe(0);
    expect(world.compute.releaseCalls).toBe(0);
  });

  it('真实 storage-cloud 损坏缓存（篡改字节 / 缺 .complete.json）被拒绝，源站不可用时整条链路阻断且零训练启动', async () => {
    const pyBin = findPythonBin();
    if (!pyBin) return;

    const cacheVol = makeTmpDir('corrupt-cache-vol');
    const seedDir = makeTmpDir('corrupt-cache-seed');
    const pySandboxDir = makeTmpDir('corrupt-py-box');
    const modelsDir = path.join(pySandboxDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });

    const assetUrl = 'https://example.org/corrupt-model.safetensors';
    const origBytes = 'ORIGINAL_VALID_WEIGHTS_BYTES_1234';
    const seedFile = path.join(seedDir, 'corrupt-model.safetensors');
    fs.writeFileSync(seedFile, origBytes, 'utf8');

    const cacheIndexMod = await loadSiblingModule<{
      writeCacheEntryAtomic: (opts: {
        cacheRoot: string;
        keyInput: { sourceType: 'direct_url'; repoOrUrl: string; revision: string };
        mode: 'file';
        sourcePath: string;
        entryFileRelPath: string;
        name: string;
      }) => Promise<{ written: boolean; cacheKey: string; entryDir: string }>;
    }>('storage-cloud', 'cacheIndex.ts');

    const written = await cacheIndexMod.writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'direct_url', repoOrUrl: assetUrl, revision: 'main' },
      mode: 'file',
      sourcePath: seedFile,
      entryFileRelPath: 'corrupt-model.safetensors',
      name: 'Corrupt Test Model',
    });
    expect(written.written).toBe(true);
    // Tamper the cached weight bytes so SHA-256 no longer matches .complete.json
    fs.writeFileSync(path.join(written.entryDir, 'corrupt-model.safetensors'), 'TAMPERED_CORRUPT_DATA_9999', 'utf8');

    const pyHeader = makeFakeUrlopenHeader({}, { failHttp: true });
    const world = await createP14World({
      enableStorageCloudReal: true,
      storagePluginSettings: {
        remoteCacheEnabled: true,
        remoteCacheDir: DEFAULT_REMOTE_CACHE_DIR,
        remoteCacheWriteBack: false,
      },
      computeBehavior: {
        onExec: async (_session, script, execOpts) => {
          const b64Match = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(script);
          const pyMatch = /python3 - <<'__STELAXIS_PY_EOF__'\n([\s\S]*?)\n__STELAXIS_PY_EOF__/.exec(script);
          if (!b64Match || !pyMatch) return null;

          const decoded = Buffer.from(b64Match[1]!, 'base64')
            .toString('utf8')
            .replaceAll('/content/models', modelsDir.replaceAll('\\', '/'));
          const tasksB64 = Buffer.from(decoded, 'utf8').toString('base64');
          const rawCacheDirEnv = parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_DIR') ?? '';
          const mappedCacheDir = rawCacheDirEnv === DEFAULT_REMOTE_CACHE_DIR ? cacheVol : rawCacheDirEnv;

          const r = await spawnPythonAsync(pyBin, pySandboxDir, `${pyHeader}\n${pyMatch[1]!}`, {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: pySandboxDir,
            TEMP: pySandboxDir,
            TMP: pySandboxDir,
            STELAXIS_DL_TASK_ID: parseEnvVarFromScript(script, 'STELAXIS_DL_TASK_ID') ?? 'p14_corrupt_task',
            STELAXIS_DL_TASKS_B64: tasksB64,
            STELAXIS_DL_CONCURRENCY: '1',
            STELAXIS_DL_PARTS_ROOT: path.join(fs.realpathSync.native(pySandboxDir), 'parts'),
            STELAXIS_DL_SECRET_FILE: path.join(pySandboxDir, 'missing-secrets.json'),
            STELAXIS_DL_ARIA_CONF: path.join(pySandboxDir, 'aria.conf'),
            STELAXIS_DL_CACHE_ENABLED: parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_ENABLED') ?? '0',
            STELAXIS_DL_CACHE_DIR: mappedCacheDir,
            STELAXIS_DL_CACHE_WRITEBACK: '0',
          });
          execOpts?.onOutput?.(r.stdout);
          return { ok: r.status === 0, exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
        },
      },
    });

    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const baseProfile = (await engine.listModelProfiles!()).find((p) => p.id === 'anima')!;
    const corruptProfile = ModelProfileSchema.parse({
      ...structuredClone(baseProfile),
      id: 'p14-corrupt-cache-profile',
      name: 'P14 Corrupt Cache Profile',
      isBuiltin: false,
      assets: [
        {
          role: 'transformer',
          sourceType: 'direct_url',
          repoOrUrl: assetUrl,
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
          sha256: sha256Text(origBytes),
        },
      ],
    });
    await engine.importModelProfile!(corruptProfile);

    const dsId = world.createDatasetOnDisk('ds_corrupt_cache');
    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'corrupt_cache_reject_job',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: corruptProfile.id,
        datasetId: dsId,
        hardware: 'L4',
        useCloudCache: true,
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id, 15_000);
    expect(terminal.status).toBe('failed');
    expect(world.compute.launchExecCount()).toBe(0);
    // Corrupt cache MUST NOT produce any cacheHit=true event
    const hitEvents = world.emittedEvents.filter(
      (ev) => ev.type === 'storage.download.progress' && ev.progress.cacheHit === true,
    );
    expect(hitEvents).toHaveLength(0);
    expect(fs.existsSync(path.join(modelsDir, 'p14-corrupt-cache-profile', 'corrupt-model.safetensors'))).toBe(false);
  }, 30_000);
  it('Storage ensureAssetsOnSession 抛出含密钥异常时拦截中止、脱敏且保留会话', async () => {
    const leakedHf = 'hf_secret_throw_111222';
    const leakedCiv = 'civitai_secret_throw_333444';
    const world = await createP14World({
      coreSettings: { hfToken: leakedHf },
    });
    const dsId = world.createDatasetOnDisk('ds_throw_storage');

    world.registerStorageMock({
      ensureAssetsOnSession: async () => {
        throw new Error(`network reset token=${leakedCiv} Authorization: Bearer ${leakedHf}`);
      },
    });

    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'throw_storage_redact',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'anima',
        datasetId: dsId,
        hardware: 'L4',
        autoStopOnFinish: true,
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('failed');
    expect(world.compute.launchExecCount()).toBe(0);
    expect(world.compute.releaseCalls).toBe(0);

    const evidenceText = collectRunTextEvidence(world, terminal);
    expect(evidenceText).not.toContain(leakedHf);
    expect(evidenceText).not.toContain(leakedCiv);
  });

  it('真实 storage-cloud 缺失 .complete.json 或 0 字节权重文件被判定损坏跳过缓存，健康源站可回退重下并完成训练', async () => {
    const pyBin = findPythonBin();
    if (!pyBin) return;

    const cacheVol = makeTmpDir('missing-marker-vol');
    const pySandboxDir = makeTmpDir('missing-marker-py');
    const modelsDir = path.join(pySandboxDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });

    const assetUrl = 'https://example.org/recovered-model.safetensors';
    const freshBytes = 'FRESH_ORIGIN_WEIGHTS_AFTER_CORRUPT_CACHE';

    const cacheIndexMod = await loadSiblingModule<{
      CACHE_MODELS_DIRNAME: string;
      computeModelCacheKey: (input: { sourceType: 'direct_url'; repoOrUrl: string; revision: string }) => string;
    }>('storage-cloud', 'cacheIndex.ts');

    const cacheKey = cacheIndexMod.computeModelCacheKey({
      sourceType: 'direct_url',
      repoOrUrl: assetUrl,
      revision: 'main',
    });
    const brokenEntryDir = path.join(cacheVol, cacheIndexMod.CACHE_MODELS_DIRNAME, cacheKey);
    fs.mkdirSync(brokenEntryDir, { recursive: true });
    // 0-byte weight without .complete.json marker
    fs.writeFileSync(path.join(brokenEntryDir, 'recovered-model.safetensors'), Buffer.alloc(0));

    let urlopenCount = 0;
    const pyHeader = makeFakeUrlopenHeader({ 'recovered-model': freshBytes });
    const world = await createP14World({
      enableStorageCloudReal: true,
      storagePluginSettings: {
        remoteCacheEnabled: true,
        remoteCacheDir: DEFAULT_REMOTE_CACHE_DIR,
        remoteCacheWriteBack: false,
      },
      computeBehavior: {
        onExec: async (_session, script, execOpts) => {
          const b64Match = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(script);
          const pyMatch = /python3 - <<'__STELAXIS_PY_EOF__'\n([\s\S]*?)\n__STELAXIS_PY_EOF__/.exec(script);
          if (!b64Match || !pyMatch) return null;

          const decoded = Buffer.from(b64Match[1]!, 'base64')
            .toString('utf8')
            .replaceAll('/content/models', modelsDir.replaceAll('\\', '/'));
          const tasksB64 = Buffer.from(decoded, 'utf8').toString('base64');
          const rawCacheDirEnv = parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_DIR') ?? '';
          const mappedCacheDir = rawCacheDirEnv === DEFAULT_REMOTE_CACHE_DIR ? cacheVol : rawCacheDirEnv;

          const r = await spawnPythonAsync(pyBin, pySandboxDir, `${pyHeader}\n${pyMatch[1]!}`, {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: pySandboxDir,
            TEMP: pySandboxDir,
            TMP: pySandboxDir,
            STELAXIS_DL_TASK_ID: parseEnvVarFromScript(script, 'STELAXIS_DL_TASK_ID') ?? 'p14_recover_task',
            STELAXIS_DL_TASKS_B64: tasksB64,
            STELAXIS_DL_CONCURRENCY: '1',
            STELAXIS_DL_PARTS_ROOT: path.join(fs.realpathSync.native(pySandboxDir), 'parts'),
            STELAXIS_DL_SECRET_FILE: path.join(pySandboxDir, 'missing-secrets.json'),
            STELAXIS_DL_ARIA_CONF: path.join(pySandboxDir, 'aria.conf'),
            STELAXIS_DL_CACHE_ENABLED: parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_ENABLED') ?? '0',
            STELAXIS_DL_CACHE_DIR: mappedCacheDir,
            STELAXIS_DL_CACHE_WRITEBACK: '0',
          });
          urlopenCount += (r.stdout.match(/^__URLOPEN_CALL__ /gm) ?? []).length;
          execOpts?.onOutput?.(r.stdout);
          return { ok: r.status === 0, exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
        },
      },
    });

    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const baseProfile = (await engine.listModelProfiles!()).find((p) => p.id === 'anima')!;
    const recoverProfile = ModelProfileSchema.parse({
      ...structuredClone(baseProfile),
      id: 'p14-recover-corrupt-cache',
      name: 'P14 Recover Corrupt Cache',
      isBuiltin: false,
      assets: [
        {
          role: 'transformer',
          sourceType: 'direct_url',
          repoOrUrl: assetUrl,
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
          sha256: sha256Text(freshBytes),
        },
      ],
    });
    await engine.importModelProfile!(recoverProfile);

    const dsId = world.createDatasetOnDisk('ds_recover_corrupt');
    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'recover_corrupt_cache_job',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: recoverProfile.id,
        datasetId: dsId,
        hardware: 'L4',
        useCloudCache: true,
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id, 15_000);
    expect(terminal.status).toBe('completed');
    expect(urlopenCount).toBe(1);
    expect(
      fs.readFileSync(path.join(modelsDir, 'p14-recover-corrupt-cache', 'recovered-model.safetensors'), 'utf8'),
    ).toBe(freshBytes);
    const hitEvents = world.emittedEvents.filter(
      (ev) => ev.type === 'storage.download.progress' && ev.progress.cacheHit === true,
    );
    expect(hitEvents).toHaveLength(0);
  }, 30_000);
});

describe('P14-18-3: storage-cloud 停用 / 未注册时零报错平滑降级', () => {
  it('未注册 storage-cloud 时零报错平滑跳过 downloading，进入 installing -> running -> completed，引擎回退原始模型源', async () => {
    const world = await createP14World({ enableStorageCloudReal: false });
    expect(world.registry.getStorageProvider()).toBeNull();

    const dsId = world.createDatasetOnDisk('ds_no_storage');
    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'no_storage_degrade',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'anima',
        datasetId: dsId,
        hardware: 'L4',
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);
    expect(startRes.body.ok).toBe(true);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('completed');

    const statuses = world.statusHistoryByRun.get(terminal.id) ?? [];
    expect(statuses).not.toContain('downloading');
    expect(statuses).toContain('installing');
    expect(statuses).toContain('running');
    expect(statuses[statuses.length - 1]).toBe('completed');

    // Zero error-level logs during graceful degradation
    const errorLogs = world.getRunLogs(terminal.id).filter((l) => l.level === 'error');
    expect(errorLogs).toEqual([]);

    // job_config.yaml gracefully uses original HF repo string
    const yamlText = world.compute.uploadedFiles.get(`${terminal.remoteRunDir}/job_config.yaml`);
    expect(yamlText).toBeTruthy();
    const parsed = parseYamlOrJson(yamlText!) as { config: { process: Array<{ model: Record<string, unknown> }> } };
    expect(parsed.config.process[0]!.model.name_or_path).toBe('circlestone-labs/Anima');
  });

  it('storage-cloud 热停用（先注册后 dispose）后立即启动训练，同样零报错跳过 downloading', async () => {
    const world = await createP14World({ enableStorageCloudReal: false });
    let storageCalls = 0;
    const reg = world.registerStorageMock({
      ensureAssetsOnSession: async () => {
        storageCalls += 1;
        throw new Error('disposed storage provider must never be called');
      },
    });
    expect(world.registry.getStorageProvider()).not.toBeNull();
    reg.dispose();
    expect(world.registry.getStorageProvider()).toBeNull();

    const dsId = world.createDatasetOnDisk('ds_hot_disable_storage');
    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'hot_disabled_storage',
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'sdxl_illustrious',
        datasetId: dsId,
        hardware: 'L4',
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('completed');
    expect(storageCalls).toBe(0);
    expect(world.statusHistoryByRun.get(terminal.id) ?? []).not.toContain('downloading');
    expect(world.statusHistoryByRun.get(terminal.id) ?? []).toContain('installing');
    expect(world.getRunLogs(terminal.id).filter((l) => l.level === 'error')).toEqual([]);
  });

  it('未注册 storage-cloud 时使用 engine-custom-script 同样零报错跳过 downloading 并平滑完成', async () => {
    const world = await createP14World({ enableStorageCloudReal: false });
    const dsId = world.createDatasetOnDisk('ds_custom_no_storage');

    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'custom_no_storage',
        engineId: 'stelaxis.engine-custom-script',
        profileId: 'custom-script-default',
        datasetId: dsId,
        hardware: 'L4',
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('completed');
    expect(world.statusHistoryByRun.get(terminal.id) ?? []).not.toContain('downloading');
    expect(world.statusHistoryByRun.get(terminal.id) ?? []).toContain('installing');

    const launchScript = world.compute.uploadedFiles.get(`${terminal.remoteRunDir}/_run_train.sh`);
    expect(launchScript).toBeTruthy();
    expect(launchScript!).toContain("export STELAXIS_MODELS_DIR=''");
  });

  it('已启用真实 storage-cloud 但任务仅含 local_path 资产（如 custom-script-default）时零报错平滑跳过 downloading', async () => {
    const world = await createP14World({ enableStorageCloudReal: true });
    expect(world.registry.getStorageProvider()).not.toBeNull();
    const dsId = world.createDatasetOnDisk('ds_custom_local_path_skip');

    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'custom_local_path_skip',
        engineId: 'stelaxis.engine-custom-script',
        profileId: 'custom-script-default',
        datasetId: dsId,
        hardware: 'L4',
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);

    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('completed');
    expect(world.statusHistoryByRun.get(terminal.id) ?? []).not.toContain('downloading');
    expect(world.getRunLogs(terminal.id).filter((l) => l.level === 'error')).toEqual([]);
  });

  it('未注册 storage-cloud 时免费 POST /preflight 对公开 Profile 放行、对受限 Profile 无 Token 仍零费用拦截', async () => {
    const world = await createP14World({ enableStorageCloudReal: false });
    const dsId = world.createDatasetOnDisk('ds_preflight_degrade');

    const publicRes = await world.invokeTrainer<{ ok: boolean; report: { ok: boolean } }>('POST', '/preflight', {
      body: {
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'anima',
        datasetId: dsId,
        hardware: 'L4',
      },
    });
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.report.ok).toBe(true);
    expect(world.compute.acquireCalls).toBe(0);

    // Gated profile (flux1_dev requiresAuth=true) without HF token must still fail preflight with 0 CU waste
    const gatedNoTok = await world.invokeTrainer<{
      ok: boolean;
      report: { ok: boolean; checks: Array<{ id: string; severity: string; ok: boolean }> };
    }>('POST', '/preflight', {
      body: {
        engineId: 'stelaxis.engine-headless-lora',
        profileId: 'flux1_dev',
        datasetId: dsId,
        hardware: 'L4',
      },
    });
    expect(gatedNoTok.status).toBe(200);
    expect(gatedNoTok.body.report.ok).toBe(false);
    const tokCheck = gatedNoTok.body.report.checks.find((c) => c.id === 'token');
    expect(tokCheck?.severity).toBe('error');
    expect(tokCheck?.ok).toBe(false);
    expect(world.compute.acquireCalls).toBe(0);
  });
});

describe('P14-18-4: 双引擎真实消费 resolvedAssetPaths 与全链路注入防护', () => {
  it('engine-headless-lora 全部 5 套内置 Profile（anima/moss_image/flux1_dev/sdxl_illustrious/dit_generic）均将 resolvedAssetPaths 真实编译入 job_config.yaml', async () => {
    const world = await createP14World();
    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const profiles = await engine.listModelProfiles!();
    const profileMap = new Map(profiles.map((p) => [p.id, p]));

    for (const profileId of BUILTIN_PROFILE_IDS) {
      const profile = profileMap.get(profileId);
      expect(profile, `missing builtin profile ${profileId}`).toBeDefined();
      const primaryRole = profile!.assets[0]!.role;
      const baseDir = `/content/models/${profileId}`;
      const resolvedAssetPaths: Record<string, string> = {
        [primaryRole]: `${baseDir}/primary_${primaryRole}.safetensors`,
        vae: `${baseDir}/vae_fp16.safetensors`,
        text_encoder: `${baseDir}/clip_l.safetensors`,
        text_encoder_2: `${baseDir}/t5xxl_fp16.safetensors`,
        auxiliary: `${baseDir}/aux_adapter.safetensors`,
      };

      const spec = makeBaseSpec({
        recipeId: profileId,
        extraConfig: { resolvedAssetPaths },
      });
      const files = engine.buildJobFiles(spec, makeBaseRunCtx(`run-${profileId}`));
      const yamlPayload = files.find((f) => f.remotePath.endsWith('/job_config.yaml'));
      expect(yamlPayload).toBeDefined();

      const parsed = parseYamlOrJson(yamlPayload!.content) as {
        config: { process: Array<{ model: Record<string, unknown> }> };
      };
      const model = parsed.config.process[0]!.model;
      expect(model.name_or_path).toBe(`${baseDir}/primary_${primaryRole}.safetensors`);
      expect(model.name_or_path).not.toBe(profile!.assets[0]!.repoOrUrl);
      expect(model.vae_path).toBe(`${baseDir}/vae_fp16.safetensors`);
      expect(model.text_encoder_path).toBe(`${baseDir}/clip_l.safetensors`);
      expect(model.text_encoder_2_path).toBe(`${baseDir}/t5xxl_fp16.safetensors`);
      expect(model.auxiliary_paths).toEqual([`${baseDir}/aux_adapter.safetensors`]);
    }
  });

  it('engine-headless-lora 支持 repo / lora_base 主角色并拦截含 .. / 相对路径 / 反斜杠 / 换行 / NUL / 原型污染的非法 resolvedAssetPaths', async () => {
    const world = await createP14World();
    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const baseProfile = (await engine.listModelProfiles!()).find((p) => p.id === 'dit_generic')!;

    for (const primaryRole of ['repo', 'lora_base'] as const) {
      const customProfile = ModelProfileSchema.parse({
        ...structuredClone(baseProfile),
        id: `p14-role-${primaryRole}`,
        name: `Role ${primaryRole}`,
        isBuiltin: false,
        assets: [
          {
            role: primaryRole,
            sourceType: 'huggingface',
            repoOrUrl: `org/fallback-${primaryRole}`,
            revision: 'main',
            targetSubdir: '',
            requiresAuth: false,
          },
        ],
      });
      await engine.importModelProfile!(customProfile);

      const okFiles = engine.buildJobFiles(
        makeBaseSpec({
          recipeId: customProfile.id,
          extraConfig: {
            resolvedAssetPaths: {
              [primaryRole]: `/content/models/${customProfile.id}/weights_${primaryRole}`,
            },
          },
        }),
        makeBaseRunCtx(`run-${primaryRole}`),
      );
      const okDoc = parseYamlOrJson(okFiles[0]!.content) as {
        config: { process: Array<{ model: Record<string, unknown> }> };
      };
      expect(okDoc.config.process[0]!.model.name_or_path).toBe(
        `/content/models/${customProfile.id}/weights_${primaryRole}`,
      );
    }

    // Adversarial injection payload parsed via JSON.parse so __proto__ is an own key
    const pollutedResolved = JSON.parse(
      JSON.stringify({
        transformer: '/content/models/../../etc/shadow',
        vae: 'relative/vae.safetensors',
        text_encoder: 'C:\\evil\\clip.safetensors',
        text_encoder_2: '/content/models/t5.safetensors\nmalicious: true',
        auxiliary: '/content/models/aux\0evil.safetensors',
      }),
    ) as Record<string, unknown>;
    Object.defineProperty(pollutedResolved, '__proto__', {
      value: '/content/models/proto_evil.safetensors',
      enumerable: true,
    });

    const safeFiles = engine.buildJobFiles(
      makeBaseSpec({
        recipeId: 'anima',
        extraConfig: { resolvedAssetPaths: pollutedResolved },
      }),
      makeBaseRunCtx('run-inject-headless'),
    );
    const safeYaml = safeFiles[0]!.content;
    const safeDoc = parseYamlOrJson(safeYaml) as {
      config: { process: Array<{ model: Record<string, unknown> }> };
    };
    const model = safeDoc.config.process[0]!.model;
    expect(model.name_or_path).toBe('circlestone-labs/Anima');
    expect(model.vae_path).toBeUndefined();
    expect(model.text_encoder_path).toBeUndefined();
    expect(model.text_encoder_2_path).toBeUndefined();
    expect(safeYaml).not.toContain('/etc/shadow');
    expect(safeYaml).not.toContain('malicious: true');
    expect(safeYaml).not.toContain('proto_evil');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('engine-custom-script 将 resolvedAssetPaths 真实导出为 STELAXIS_MODELS_DIR / STELAXIS_MODEL_PATH / STELAXIS_ASSET_*（含启动脚本、冒烟脚本与 /env-preview）', async () => {
    const world = await createP14World();
    const customEngine = world.registry.getTrainingEngine('stelaxis.engine-custom-script')!;
    const resolvedAssetPaths = {
      transformer: '/content/models/flux_custom/unet/flux1_dev.safetensors',
      vae: '/content/models/flux_custom/vae/ae.safetensors',
      text_encoder: '/content/models/flux_custom/te/clip_l.safetensors',
      text_encoder_2: '/content/models/flux_custom/te/t5xxl.safetensors',
      auxiliary: '/content/models/flux_custom/aux/control.safetensors',
    };
    const spec = makeBaseSpec({
      engineId: 'stelaxis.engine-custom-script',
      recipeId: 'custom-script-default',
      extraConfig: {
        resolvedAssetPaths,
        customLaunchTemplate: 'echo "$STELAXIS_MODELS_DIR|$STELAXIS_MODEL_PATH|$STELAXIS_ASSET_VAE"',
      },
    });
    const runCtx = makeBaseRunCtx('run-custom-assets');

    // 1) Launch script exports all derived vars and expands {{MODELS_DIR}}
    const launchScript = customEngine.buildLaunchScript(spec, runCtx);
    expect(launchScript).toContain("export STELAXIS_MODELS_DIR='/content/models/flux_custom'");
    expect(launchScript).toContain("export STELAXIS_MODEL_PATH='/content/models/flux_custom/unet/flux1_dev.safetensors'");
    expect(launchScript).toContain("export STELAXIS_ASSET_TRANSFORMER='/content/models/flux_custom/unet/flux1_dev.safetensors'");
    expect(launchScript).toContain("export STELAXIS_ASSET_VAE='/content/models/flux_custom/vae/ae.safetensors'");
    expect(launchScript).toContain("export STELAXIS_ASSET_TEXT_ENCODER='/content/models/flux_custom/te/clip_l.safetensors'");
    expect(launchScript).toContain("export STELAXIS_ASSET_TEXT_ENCODER_2='/content/models/flux_custom/te/t5xxl.safetensors'");
    expect(launchScript).toContain("export STELAXIS_ASSET_AUXILIARY='/content/models/flux_custom/aux/control.safetensors'");

    // Template {{MODELS_DIR}} also receives auto-derived common directory
    const tplScript = customEngine.buildLaunchScript(
      makeBaseSpec({
        engineId: 'stelaxis.engine-custom-script',
        recipeId: 'custom-script-default',
        extraConfig: {
          resolvedAssetPaths,
          customLaunchTemplate: 'python train.py --models_dir {{MODELS_DIR}}',
        },
      }),
      runCtx,
    );
    expect(tplScript).toContain("--models_dir '/content/models/flux_custom'");

    // 2) Smoke script also exposes STELAXIS_MODELS_DIR / STELAXIS_MODEL_PATH / STELAXIS_ASSET_*
    const smokeScript = customEngine.buildSmokeTestScript!(spec, runCtx);
    expect(smokeScript).toContain("export STELAXIS_MODELS_DIR='/content/models/flux_custom'");
    expect(smokeScript).toContain("export STELAXIS_MODEL_PATH='/content/models/flux_custom/unet/flux1_dev.safetensors'");
    expect(smokeScript).toContain("export STELAXIS_ASSET_VAE='/content/models/flux_custom/vae/ae.safetensors'");

    // 3) POST /env-preview reflects identical env vars
    const previewRes = await world.invokeCustomEngine<{
      ok: boolean;
      env: Record<string, string>;
      shellExports: string[];
    }>('POST', '/env-preview', {
      body: { spec, runCtx },
    });
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.ok).toBe(true);
    expect(previewRes.body.env.STELAXIS_MODELS_DIR).toBe('/content/models/flux_custom');
    expect(previewRes.body.env.STELAXIS_MODEL_PATH).toBe('/content/models/flux_custom/unet/flux1_dev.safetensors');
    expect(previewRes.body.env.STELAXIS_ASSET_TRANSFORMER).toBe('/content/models/flux_custom/unet/flux1_dev.safetensors');
    expect(previewRes.body.env.STELAXIS_ASSET_VAE).toBe('/content/models/flux_custom/vae/ae.safetensors');
    expect(previewRes.body.env.STELAXIS_ASSET_TEXT_ENCODER).toBe('/content/models/flux_custom/te/clip_l.safetensors');
    expect(previewRes.body.env.STELAXIS_ASSET_TEXT_ENCODER_2).toBe('/content/models/flux_custom/te/t5xxl.safetensors');
    expect(previewRes.body.env.STELAXIS_ASSET_AUXILIARY).toBe('/content/models/flux_custom/aux/control.safetensors');

    // 4) Explicit extraConfig.modelsDir overrides auto-derived STELAXIS_MODELS_DIR
    const explicitScript = customEngine.buildLaunchScript(
      makeBaseSpec({
        engineId: 'stelaxis.engine-custom-script',
        recipeId: 'custom-script-default',
        extraConfig: {
          modelsDir: '/content/explicit_models',
          resolvedAssetPaths,
        },
      }),
      runCtx,
    );
    expect(explicitScript).toContain("export STELAXIS_MODELS_DIR='/content/explicit_models'");
    expect(explicitScript).toContain("export STELAXIS_MODEL_PATH='/content/models/flux_custom/unet/flux1_dev.safetensors'");

    // 5) Primary role precedence: unet > repo > lora_base when transformer absent, plus single-asset dir derivation
    const unetOnlyScript = customEngine.buildLaunchScript(
      makeBaseSpec({
        engineId: 'stelaxis.engine-custom-script',
        recipeId: 'custom-script-default',
        extraConfig: {
          resolvedAssetPaths: {
            lora_base: '/content/models/sdxl/lora_base.safetensors',
            unet: '/content/models/sdxl/sdxl_unet.safetensors',
          },
        },
      }),
      runCtx,
    );
    expect(unetOnlyScript).toContain("export STELAXIS_MODELS_DIR='/content/models/sdxl'");
    expect(unetOnlyScript).toContain("export STELAXIS_MODEL_PATH='/content/models/sdxl/sdxl_unet.safetensors'");
    expect(unetOnlyScript).toContain("export STELAXIS_ASSET_UNET='/content/models/sdxl/sdxl_unet.safetensors'");
    expect(unetOnlyScript).toContain("export STELAXIS_ASSET_LORA_BASE='/content/models/sdxl/lora_base.safetensors'");
  });

  it('trainer-studio 端到端链路把 Storage 解析结果真实传递至 engine-custom-script 上传的 _run_train.sh', async () => {
    const world = await createP14World();
    const realCustom = world.registry.getTrainingEngine('stelaxis.engine-custom-script')!;
    const wrappedEngineId = 'stelaxis.engine-custom-script-e2e-profile';
    const customProfile: ModelProfile = ModelProfileSchema.parse({
      schemaVersion: 2,
      id: 'custom-flux-profile',
      name: 'Custom Script Remote Asset Profile',
      family: 'flux',
      engineAdapter: 'custom-script',
      isBuiltin: false,
      assets: [
        {
          role: 'transformer',
          sourceType: 'huggingface',
          repoOrUrl: 'org/custom-flux',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
        },
        {
          role: 'vae',
          sourceType: 'huggingface',
          repoOrUrl: 'org/custom-vae',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: false,
        },
      ],
      vram: {
        baseModelGb: 12,
        quantizedModelGb: 8,
        teOffloadSavingGb: 2,
        perBatch1024Gb: 2,
        rank32OverheadGb: 0.4,
        minSupportedVramGb: 12,
        recommendedVramGb: 16,
      },
      capabilities: {
        supportsQuantize: true,
        quantizeModes: ['qfloat8', 'none'],
        supportsTeCache: true,
        supportsGradientCheckpointing: true,
        supportsMidSampling: false,
        supportsResume: true,
        supportedResolutions: [512, 1024],
      },
      defaults: {
        steps: 200,
        learningRate: 0.0001,
        loraRank: 16,
        batchSize: 1,
        gradAccum: 1,
        resolution: 1024,
        saveEvery: 100,
        optimizer: 'adamw8bit',
        scheduler: 'constant',
        dtype: 'bf16',
        quantizeMode: 'qfloat8',
        cacheTextEmbeddings: false,
        disableSampling: true,
        sampleEvery: 200,
      },
      estimatedSecPerStepL4: 3.0,
      outputFormat: 'safetensors',
    });

    // Delegate launch/job generation to the real engine-custom-script while supplying a remote-asset ModelProfile
    world.registry.registerTrainingEngine({
      ...realCustom,
      id: wrappedEngineId,
      listModelProfiles: async () => [customProfile],
    });

    world.registerStorageMock({
      ensureAssetsOnSession: async () => ({
        ok: true,
        resolvedPaths: {
          transformer: '/content/models/custom-flux-profile/flux.safetensors',
          vae: '/content/models/custom-flux-profile/ae.safetensors',
        },
        cacheHits: 2,
        downloadedBytes: 0,
        elapsedMs: 420,
      }),
    });

    const dsId = world.createDatasetOnDisk('ds_custom_e2e_assets');
    const startRes = await world.invokeTrainer<{ ok: boolean; run: RunRecord }>('POST', '/start', {
      body: {
        jobName: 'custom_e2e_assets',
        engineId: wrappedEngineId,
        profileId: customProfile.id,
        datasetId: dsId,
        hardware: 'L4',
        enableSmokeTest: false,
      },
    });
    expect(startRes.status).toBe(200);
    const terminal = await world.waitForRunTerminal(startRes.body.run.id);
    expect(terminal.status).toBe('completed');

    const launchScript = world.compute.uploadedFiles.get(`${terminal.remoteRunDir}/_run_train.sh`);
    expect(launchScript).toBeTruthy();
    expect(launchScript!).toContain("export STELAXIS_MODELS_DIR='/content/models/custom-flux-profile'");
    expect(launchScript!).toContain("export STELAXIS_MODEL_PATH='/content/models/custom-flux-profile/flux.safetensors'");
    expect(launchScript!).toContain("export STELAXIS_ASSET_TRANSFORMER='/content/models/custom-flux-profile/flux.safetensors'");
    expect(launchScript!).toContain("export STELAXIS_ASSET_VAE='/content/models/custom-flux-profile/ae.safetensors'");
  });

  it('engine-custom-script 对恶意路径与恶意角色名全面防注入（含真实 Git Bash 执行防命令注入验证）', async () => {
    const world = await createP14World();
    const customEngine = world.registry.getTrainingEngine('stelaxis.engine-custom-script')!;
    const markerDir = makeTmpDir('bash-inject');
    const pwnMarker = path.join(markerDir, 'PWNED').replaceAll('\\', '/');

    const maliciousAssets: Record<string, string> = {
      transformer: '/content/models/../../etc/passwd',
      unet: 'relative/path/unet.safetensors',
      vae: 'C:\\Windows\\System32\\evil.safetensors',
      text_encoder: `/content/models/te.safetensors\ntouch ${pwnMarker}`,
      text_encoder_2: '/content/models/te2\0evil.safetensors',
      auxiliary: `/content/models/safe_with_quotes'; touch ${pwnMarker}; echo '.safetensors`,
      repo: `/content/models/$(touch ${pwnMarker}).safetensors`,
      'BAD;KEY': '/content/models/bad_key.safetensors',
      '../EVIL': '/content/models/evil_key.safetensors',
      PATH: '/content/models/hijack_path',
    };
    Object.defineProperty(maliciousAssets, '__proto__', {
      value: '/content/models/proto_evil.safetensors',
      enumerable: true,
    });

    const spec = makeBaseSpec({
      engineId: 'stelaxis.engine-custom-script',
      recipeId: 'custom-script-default',
      extraConfig: { resolvedAssetPaths: maliciousAssets },
    });
    const runCtx = makeBaseRunCtx('run-custom-inject');
    const launchScript = customEngine.buildLaunchScript(spec, runCtx);

    // Rejected traversal / relative / backslash / newline / NUL / shell metachar / invalid key / prototype paths must NEVER appear
    expect(launchScript).not.toContain('/etc/passwd');
    expect(launchScript).not.toContain('relative/path/unet.safetensors');
    expect(launchScript).not.toContain('System32');
    expect(launchScript).not.toContain('te2\0evil');
    expect(launchScript).not.toContain('proto_evil');
    expect(launchScript).not.toContain('safe_with_quotes');
    expect(launchScript).not.toContain('$(touch');
    expect(launchScript).not.toContain('bad_key.safetensors');
    expect(launchScript).not.toContain('evil_key.safetensors');
    // Must NEVER override PATH directly (if sanitized to STELAXIS_ASSET_PATH, PATH itself stays untouched)
    expect(launchScript).not.toMatch(/^export PATH=/m);
    expect(launchScript).not.toMatch(/^export BAD;KEY=/m);

    // Every generated export statement must have a strictly valid POSIX identifier name
    const exportLines = launchScript
      .split('\n')
      .filter((line) => line.startsWith('export '));
    expect(exportLines.length).toBeGreaterThan(0);
    for (const line of exportLines) {
      expect(line).toMatch(/^export [A-Z_][A-Z0-9_]*='/);
    }

    // Real Git Bash execution check: sourcing the export lines must NEVER execute injected shell payloads
    const bashBin = findGitBash();
    if (bashBin) {
      const testScript = `${exportLines.join('\n')}\necho "OK_BASH_SAFE"\n`;
      const res = spawnSync(bashBin, ['-e', '-u', '-c', testScript], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('OK_BASH_SAFE');
      expect(fs.existsSync(pwnMarker)).toBe(false);
    }
  });
});
