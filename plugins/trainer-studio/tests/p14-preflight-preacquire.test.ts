import { compatibilityPath, manifestName } from './compatibilityPaths.js';
import { provideMockDeliveryInventory } from './deliveryFixture.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  AcquireGpuRequest,
  CapabilityRegistry, ResourceRefProvider,
  ComputeProvider,
  ComputeSession,
  DatasetProvider,
  DatasetRecord,
  Disposable,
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
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { compatHarness } from './compatHarness.js';
import trainerPlugin from '../src/server.js';
import { DEFAULT_SOURCE_CHECK_TIMEOUT_MS } from '../src/preflightAuth.js';
import { MAX_CORRUPT_IMAGE_RATIO } from '../src/preflightDataset.js';
import type {
  PreflightActionHint,
  TrainerPreflightCheckItem,
  TrainerPreflightReport,
} from '../src/preflightTypes.js';

const TMP_PREFIX = 'stelaxis-p14-preacquire-test-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..');

interface PreflightRouteResponse {
  ok: boolean;
  report?: TrainerPreflightReport;
  preflightReport?: TrainerPreflightReport;
  error?: string;
}

interface StartRouteResponse {
  ok: boolean;
  run?: RunRecord;
  error?: string;
  action?: PreflightActionHint;
  preflightReport?: TrainerPreflightReport;
  report?: TrainerPreflightReport;
}

interface HealthCapableDatasetProvider extends DatasetProvider {
  getDatasetHealth(idOrName: string): Promise<{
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

function makeMiniSafetensors(): Buffer {
  const dataBytes = 48;
  const headerObj = { w: { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] } };
  let headerStr = JSON.stringify(headerObj);
  headerStr = headerStr.padEnd(Math.ceil(headerStr.length / 8) * 8, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length));
  return Buffer.concat([lenBuf, headerBuf, Buffer.alloc(dataBytes, 0x5a)]);
}

// The storage probe pins its HTTPS connection. Substitute that exact boundary, not the global network stack.
vi.mock('../../storage-cloud/src/publicProbe.js', () => ({
  pinnedFetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init),
}));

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

interface MockComputeHarness {
  provider: ComputeProvider;
  acquireCalls: number;
  acquireRequests: AcquireGpuRequest[];
  releaseCalls: number;
  execCalls: Array<{ script: string; opts?: ExecOptions }>;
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

function buildMockSmokeOkStdout(script: string, defaultEngine = 'stelaxis.engine-headless-lora'): string {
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

function createMockComputeProvider(): MockComputeHarness {
  let acquireCalls = 0;
  const acquireRequests: AcquireGpuRequest[] = [];
  let releaseCalls = 0;
  const execCalls: Array<{ script: string; opts?: ExecOptions }> = [];

  const provider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Offline Mock GPU Pool',
    getOverview: async () => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      accounts: [{ id: 'acc-1', label: 'Offline Acc', active: true, balanceCu: 100 }],
      sessions: [],
      forwards: [],
    }),
    acquire: async (req) => {
      acquireCalls += 1;
      acquireRequests.push(req);
      return {
        id: `sess-${acquireCalls}`,
        name: req.reuseSession || `mock-gpu-${acquireCalls}`,
        providerId: 'mock.compute',
        hardware: req.hardware,
        vramMib: 23040,
        status: 'running',
        reused: Boolean(req.reuseSession),
      };
    },
    release: async () => {
      releaseCalls += 1;
    },
    extend: async () => ({ ok: true }),
    exec: async (_session, script, opts): Promise<ExecResult> => {
      execCalls.push({ script, opts });
      if (script.includes('nvidia-smi')) {
        return { ok: true, exitCode: 0, stdout: '23040\n', stderr: '' };
      }
      if (script.includes('df -PB1')) {
        return {
          ok: true,
          exitCode: 0,
          stdout:
            'Filesystem 1B-blocks Used Available Use% Mounted on\n' +
            '/dev/sda1 214748364800 53687091200 107374182400 34% /content\n',
          stderr: '',
        };
      }
      if (script.includes('df -kP')) {
        return {
          ok: true,
          exitCode: 0,
          stdout:
            'Filesystem 1024-blocks Used Available Capacity Mounted on\n' +
            '/dev/sda1 209715200 52428800 104857600 34% /content\n',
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
    uploadFile: async () => undefined,
    downloadFile: async () => undefined,
    packAndUploadDir: async () => ({ fileCount: 2, archiveBytes: 4096 }),
    downloadAndExtractDir: async (_session, _remoteDir, localDir) => {
      fs.mkdirSync(localDir, { recursive: true });
      fs.writeFileSync(path.join(localDir, 'lora_final.safetensors'), makeMiniSafetensors());
      return { downloadedBytes: 8192, fileCount: 1 };
    },
    mountStorage: async () => ({ ok: true, mountPath: '/content/drive' }),
    openPortForward: async () => {
      throw new Error('not used in preflight tests');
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
    execCalls,
    resetCounters: () => {
      acquireCalls = 0;
      acquireRequests.length = 0;
      releaseCalls = 0;
      execCalls.length = 0;
    },
  };
}

interface StorageMockOptions {
  checkSourceAccess?: (opts: SourceAccessCheckOptions) => Promise<SourceAccessCheckResult>;
}

interface TestWorldOptions {
  enableStorageCloud?: boolean;
  realStorageSettings?: Record<string, unknown>;
  storageMock?: StorageMockOptions;
  coreSettings?: Record<string, unknown>;
}

interface RouteResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

interface TestWorld {
  rootDir: string;
  datasetsRoot: string;
  registry: CapabilityRegistry;
  runs: RunOrchestratorPort;
  compute: MockComputeHarness;
  sourceCheckCalls: SourceAccessCheckOptions[];
  setCoreSetting: (key: string, value: unknown) => void;
  setStorageHandler: (
    handler: (opts: SourceAccessCheckOptions) => Promise<SourceAccessCheckResult>,
  ) => void;
  registerStorage: (opts?: StorageMockOptions) => Disposable;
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
  cleanup: () => void;
}

const activeCleanups: Array<() => void> = [];
let preExistingTmpDirs = new Set<string>();

beforeAll(() => {
  preExistingTmpDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)));
});

afterEach(() => {
  vi.useRealTimers();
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

async function createTestWorld(opts: TestWorldOptions = {}): Promise<TestWorld> {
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

  const referenceProviders = new Set<ResourceRefProvider>();
  const registry: CapabilityRegistry = {
    registerResourceRefProvider(provider) {
      referenceProviders.add(provider);
      return { dispose: () => { referenceProviders.delete(provider); } };
    },
    async listResourceRefs(type, id) {
      const rows = await Promise.all(Array.from(referenceProviders, provider => provider()));
      return rows.flat().filter(item => item.resourceType === type && item.resourceId === id);
    },
    registerComputeProvider(p) {
      computeProviders.set(p.id, p);
      return { dispose: () => { computeProviders.delete(p.id); } };
    },
    getComputeProvider: (id) =>
      id ? computeProviders.get(id) ?? null : Array.from(computeProviders.values())[0] ?? null,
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
      id ? datasetProviders.get(id) ?? null : Array.from(datasetProviders.values())[0] ?? null,
    listDatasetProviders: () => Array.from(datasetProviders.values()),

    registerStorageProvider(p) {
      storageProviders.set(p.id, p);
      return { dispose: () => { storageProviders.delete(p.id); } };
    },
    getStorageProvider: (id) =>
      id ? storageProviders.get(id) ?? null : Array.from(storageProviders.values())[0] ?? null,
    listStorageProviders: () => Array.from(storageProviders.values()),

    registerWorkflowPort(p) {
      workflowPorts.set(p.id, p);
      return { dispose: () => { workflowPorts.delete(p.id); } };
    },
    getWorkflowPort: (id) =>
      id ? workflowPorts.get(id) ?? null : Array.from(workflowPorts.values())[0] ?? null,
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
      const isTerminal =
        nextStatus === 'completed' || nextStatus === 'stopped' || nextStatus === 'failed';
      const updated: RunRecord = {
        ...existing,
        status: nextStatus,
        session: patch.session !== undefined ? structuredClone(patch.session) : existing.session,
        remoteRunDir: patch.remoteRunDir !== undefined ? patch.remoteRunDir : existing.remoteRunDir,
        logOffset: patch.logOffset !== undefined ? patch.logOffset : existing.logOffset,
        config: patch.config ? { ...existing.config, ...structuredClone(patch.config) } : existing.config,
        metrics: patch.metrics ? { ...existing.metrics, ...structuredClone(patch.metrics) } : existing.metrics,
        updatedAt: now,
        finishedAt:
          patch.finishedAt !== undefined ? patch.finishedAt : isTerminal ? now : existing.finishedAt,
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

  const allDisposables: Disposable[] = [];
  const trainerRoutes = new Map<string, PluginRouteDefinition>();
  const coreSettings: Record<string, unknown> = {
    outputDir: path.join(appDataRoot, 'output'),
    ...(opts.coreSettings ?? {}),
  };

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
        get: <T = unknown>(k: string, fb?: T): T =>
          k in pluginSettings ? (pluginSettings[k] as T) : (fb as T),
        set: (k, v) => {
          pluginSettings[k] = v;
        },
        getCore: <T = unknown>(k: string, fb?: T): T =>
          k in coreSettings ? (coreSettings[k] as T) : (fb as T),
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

  const compute = createMockComputeProvider();
  allDisposables.push(registry.registerComputeProvider(compute.provider));

  const sourceCheckCalls: SourceAccessCheckOptions[] = [];
  let activeSourceCheckHandler: (
    checkOpts: SourceAccessCheckOptions,
  ) => Promise<SourceAccessCheckResult> =
    opts.storageMock?.checkSourceAccess ??
    (async () => ({ ok: true, detail: '源站可访问（HTTP 200）' }));

  const registerStorage = (mockOpts?: StorageMockOptions): Disposable => {
    if (mockOpts?.checkSourceAccess) {
      activeSourceCheckHandler = mockOpts.checkSourceAccess;
    }
    const disp = registry.registerStorageProvider({
      id: 'stelaxis.storage-cloud',
      displayName: 'Mock Storage Cloud',
      ensureAssetsOnSession: async (req) => {
        const resolvedPaths: Record<string, string> = {};
        for (const asset of req.assets) {
          resolvedPaths[asset.role] = `${req.remoteTargetDir.replace(/\/+$/, '')}/${asset.role}`;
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
      checkSourceAccess: async (checkOpts) => {
        sourceCheckCalls.push({ ...checkOpts });
        return activeSourceCheckHandler(checkOpts);
      },
    });
    allDisposables.push(disp);
    return disp;
  };

  if (opts.realStorageSettings) {
    const storage = await loadRealSiblingPlugin('storage-cloud');
    const storageCtx = makePluginCtx(storage.manifest, storage.rootDir, path.join(appDataRoot, 'plugins', storage.manifest.id), true);
    for (const [key, value] of Object.entries(opts.realStorageSettings)) storageCtx.settings.set(key, value);
    await storage.plugin.activate(storageCtx);
  } else if (opts.enableStorageCloud !== false) {
    registerStorage(opts.storageMock);
  }

  const ds = await loadRealSiblingPlugin('dataset-studio');
  await ds.plugin.activate(
    makePluginCtx(ds.manifest, ds.rootDir, path.join(appDataRoot, 'plugins', ds.manifest.id), false),
  );
  const headless = await loadRealSiblingPlugin('engine-headless-lora');
  await headless.plugin.activate(
    makePluginCtx(headless.manifest, headless.rootDir, headlessDataDir, false),
  );
  const custom = await loadRealSiblingPlugin('engine-custom-script');
  await custom.plugin.activate(
    makePluginCtx(
      custom.manifest,
      custom.rootDir,
      path.join(appDataRoot, 'plugins', custom.manifest.id),
      false,
    ),
  );

  const trainerManifest = JSON.parse(
    fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8'),
  ) as PluginManifest;
  await trainerPlugin.activate(compatHarness(makePluginCtx(trainerManifest, TRAINER_PLUGIN_ROOT, trainerDataDir, true)));

  const invokeTrainer = async <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    callOpts: {
      body?: unknown;
      params?: Record<string, string>;
      query?: Record<string, string | undefined>;
    } = {},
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

  const createDatasetOnDisk = (
    name: string,
    files: Array<{ name: string; content: Buffer | string }>,
  ): string => {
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
    datasetsRoot,
    registry,
    runs,
    compute,
    sourceCheckCalls,
    setCoreSetting: (key, value) => {
      coreSettings[key] = value;
    },
    setStorageHandler: (handler) => {
      activeSourceCheckHandler = handler;
    },
    registerStorage,
    invokeTrainer,
    createDatasetOnDisk,
    waitForRunTerminal,
    cleanup,
  };
}

function buildValidDatasetFiles(
  count: number,
  opts: { width?: number; height?: number; withCaptions?: boolean; captionText?: string } = {},
): Array<{ name: string; content: Buffer | string }> {
  const png = createValidPngBuffer(opts.width ?? 1024, opts.height ?? 1024);
  const files: Array<{ name: string; content: Buffer | string }> = [];
  for (let i = 1; i <= count; i += 1) {
    const id = String(i).padStart(2, '0');
    files.push({ name: `${id}.png`, content: png });
    if (opts.withCaptions !== false) {
      files.push({ name: `${id}.txt`, content: opts.captionText ?? `sks_char portrait ${id}` });
    }
  }
  return files;
}

function makeStartPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobName: 'p14_preacquire_test',
    engineId: 'stelaxis.engine-headless-lora',
    profileId: 'anima',
    recipeId: 'anima',
    datasetId: 'clean_ds',
    datasetProviderId: 'stelaxis.dataset-studio',
    hardware: 'L4',
    steps: 100,
    quantizeMode: 'qfloat8',
    cacheTextEmbeddings: true,
    enableSmokeTest: false,
    extraConfig: {},
    ...overrides,
  };
}

describe('P17 storage favorite into actual trainer and headless compiler', () => {
  beforeAll(async () => {
    await Promise.all(['storage-cloud', 'dataset-studio', 'engine-headless-lora', 'engine-custom-script'].map(loadRealSiblingPlugin));
  }, 60_000);

  it('uses trusted B version, file, checksum and role, rejects missing auth or stale references before acquire', async () => {
    const token = 'hf_FakeP17FavoriteCredential_001';
    const fakeModel = Buffer.from('synthetic model B pinned release');
    const checksum = crypto.createHash('sha256').update(fakeModel).digest('hex');
    const world = await createTestWorld({ realStorageSettings: { remoteCacheEnabled: true } });
    const archiveDir = path.join(world.rootDir, 'favorite-archive');
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));
    const source = {
      id: 'p17-model-b', name: 'Model B pinned', category: 'base_model', role: 'unet',
      sourceType: 'huggingface', repoOrUrl: 'fixtures/model-b', revision: 'release/b2', filename: 'weights/model-b.safetensors',
      targetSubdir: 'specific-variant', requiresAuth: true, sha256: checksum, approxBytes: fakeModel.length,
    };
    const created = await world.invokeTrainer('POST', '/sources', { body: source });
    expect(created.status).toBe(201);
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const rawRequest = makeStartPayload({
        storageFavorite: source.id, modelNameOrPath: 'fixtures/old-untrusted-a',
        extraConfig: { modelNameOrPath: 'fixtures/other-untrusted-a', storageLocalDir: archiveDir },
      });
      const preview = await world.invokeTrainer<{ favorite: { identity: string } }>('POST', '/storage-favorite', { body: rawRequest });
      const identity = preview.body.favorite?.identity;
      expect(identity).toMatch(/^[a-f0-9]{64}$/);
      expect(preview.body).toEqual({ ok: true, favorite: { id: source.id, identity, name: source.name, revision: source.revision, filename: source.filename, role: source.role } });
      const listing = await world.invokeTrainer('GET', '/sources');
      expect(listing.body).toMatchObject({ sources: [expect.objectContaining({ id: source.id, identity })] });
      const body = { ...rawRequest, storageFavoriteIdentity: identity };
      expect((await world.invokeTrainer('POST', '/start', { body: rawRequest })).status).toBe(400);
      const missingToken = await world.invokeTrainer('POST', '/start', { body });
      expect(missingToken.status).toBe(400);
      expect(JSON.stringify(missingToken.body)).toContain('TOKEN_ACCESS_DENIED');
      expect(world.compute.acquireCalls).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();

      world.setCoreSetting('hfToken', token);
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
      const unavailable = await world.invokeTrainer('POST', '/start', { body });
      expect(unavailable.status).toBe(400);
      expect(JSON.stringify(unavailable.body)).toContain('MODEL_SOURCE_NOT_FOUND');
      expect(world.compute.acquireCalls).toBe(0);
      fetchMock.mockClear();
      const uploads = new Map<string, string>();
      vi.spyOn(world.compute.provider, 'uploadFile').mockImplementation(async (_session, localFile, remotePath) => {
        uploads.set(remotePath, fs.readFileSync(localFile, 'utf8'));
      });
      const previewReport = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', { body });
      expect(extractReport(previewReport.body).ok).toBe(true);
      expect(previewReport.body).toMatchObject({ report: { assetBytesTotal: fakeModel.length } });
      const started = await world.invokeTrainer<{ run: RunRecord }>('POST', '/start', { body });
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      const terminal = await world.waitForRunTerminal(started.body.run.id);
      expect(terminal.status, JSON.stringify(terminal.metrics)).toBe('completed');
      const archiveFolders = fs.readdirSync(archiveDir);
      expect(archiveFolders).toHaveLength(1);
      const archivedManifest = fs.readFileSync(path.join(archiveDir, archiveFolders[0]!, 'run_manifest.json'), 'utf8');
      expect(JSON.parse(archivedManifest)).toMatchObject({ runId: terminal.id, config: { storageFavorite: source.id, storageFavoriteIdentity: identity } });
      expect(archivedManifest).not.toMatch(/untrusted-a|hf_Fake/);
      expect(world.compute.acquireCalls).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [url, init] of fetchMock.mock.calls) {
        expect(url).toBe('https://huggingface.co/fixtures/model-b/resolve/release%2Fb2/weights/model-b.safetensors');
        expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${token}`);
      }
      const yaml = [...uploads.entries()].find(([key]) => key.endsWith('/job_config.yaml'))?.[1] ?? '';
      expect(yaml).toContain(`name_or_path: /content/models/anima/favorite-${identity}/specific-variant/weights/model-b.safetensors`);
      expect(yaml).not.toMatch(/Anima|untrusted-a|hf_Fake/);
      const downloads = world.compute.execCalls.map(({ script }) => script).filter((script) => script.includes('__STELAXIS_DL__'));
      expect(downloads).toHaveLength(1);
      const encodedTasks = /STELAXIS_DL_TASKS_B64='([A-Za-z0-9+/=]+)'/.exec(downloads[0]!)?.[1] ?? '';
      const downloadTasks = Buffer.from(encodedTasks, 'base64').toString('utf8');
      expect(downloadTasks).toContain(checksum);
      expect(downloadTasks).toContain(source.filename);
      expect(downloadTasks).toContain(source.revision);
      expect(JSON.parse(downloadTasks)).toEqual([expect.objectContaining({ role: 'unet', downloadMode: 'file', approxBytes: fakeModel.length })]);
      const keyFor = (repo: string, revision: string, filename: string) =>
        crypto.createHash('sha256').update(`huggingface|${repo}|${revision}|${filename}`).digest('hex');
      expect(downloadTasks).toContain(keyFor(source.repoOrUrl, source.revision, source.filename));
      expect(downloadTasks).not.toContain(keyFor('circlestone-labs/Anima', 'main', ''));
      expect(downloadTasks).not.toContain(keyFor(source.repoOrUrl, 'main', source.filename));
      expect(downloadTasks).not.toContain(token);
      expect([...uploads.values()].some((content) => content.startsWith('{') && content.includes(token))).toBe(true);
      expect(terminal.config.storageFavorite).toBe(source.id);
      expect(JSON.stringify([preview.body, previewReport.body, terminal, world.runs.listLogs(started.body.run.id)])).not.toContain(token);

      const reserved = world.registry.registerResourceRefProvider!(() => [
        { resourceType:'model_source', resourceId:source.id, refLabel:'queued training' },
      ]);
      expect((await world.invokeTrainer('DELETE', '/sources/:id', { params:{ id:source.id } })).status).toBe(409);
      reserved.dispose();
      const deleted = await world.invokeTrainer('DELETE', '/sources/:id', { params: { id: source.id } });
      expect(deleted.status).toBe(200);
      expect((await world.invokeTrainer('POST', '/storage-favorite', { body })).body).toMatchObject({ ok: false });
      expect((await world.invokeTrainer('POST', '/start', { body })).status).toBe(400);
      const rebound = await world.invokeTrainer('POST', '/sources', { body: { ...source, revision: 'release/b3' } });
      expect(rebound.status).toBe(201);
      fetchMock.mockClear();
      expect((await world.invokeTrainer('POST', '/storage-favorite', { body })).body).toMatchObject({ ok: false });
      expect((await world.invokeTrainer('POST', '/preflight', { body })).status).toBe(400);
      expect((await world.invokeTrainer('POST', '/start', { body })).status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(world.compute.acquireCalls).toBe(1);

      const freshPreview = await world.invokeTrainer<{ favorite: { identity: string } }>('POST', '/storage-favorite', { body: rawRequest });
      const freshBody = { ...rawRequest, storageFavoriteIdentity: freshPreview.body.favorite.identity };
      fetchMock.mockImplementationOnce(async () => {
        expect((await world.invokeTrainer('DELETE', '/sources/:id', { params: { id: source.id } })).status).toBe(200);
        expect((await world.invokeTrainer('POST', '/sources', { body: { ...source, revision: 'release/b4' } })).status).toBe(201);
        return new Response(null, { status: 200 });
      });
      const changedDuringProbe = await world.invokeTrainer('POST', '/start', { body: freshBody });
      expect(changedDuringProbe.status).toBe(400);
      expect(JSON.stringify(changedDuringProbe.body)).toContain('MODEL_SOURCE_CHANGED');
      expect(world.compute.acquireCalls).toBe(1);

      const credentialLink = await world.invokeTrainer('POST', '/sources', { body: {
        ...source, id: 'invalid-signed-credential', sourceType: 'direct_url', repoOrUrl: `https://cdn.example.com/model.safetensors?access_token=${token}`,
      } });
      expect(credentialLink.status).toBe(400);
      expect(JSON.stringify(credentialLink.body)).not.toContain(token);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);
});

function makeCivitaiGatedProfile(id = 'test_civitai_gated'): ModelProfile {
  return {
    schemaVersion: 2,
    id,
    name: 'Civitai Gated Test Profile',
    family: 'sdxl',
    engineAdapter: 'ai-toolkit-sdxl',
    tags: ['civitai', 'gated'],
    isBuiltin: false,
    assets: [
      {
        role: 'unet',
        sourceType: 'civitai',
        repoOrUrl: 'civitai:987654',
        revision: 'main',
        targetSubdir: '',
        requiresAuth: true,
        approxBytes: 6_500_000_000,
      },
    ],
    vram: {
      baseModelGb: 8.5,
      quantizedModelGb: 6.0,
      teOffloadSavingGb: 1.0,
      perBatch1024Gb: 1.8,
      rank32OverheadGb: 0.4,
      minSupportedVramGb: 12,
      recommendedVramGb: 16,
    },
    capabilities: {
      supportsQuantize: false,
      quantizeModes: ['none'],
      supportsTeCache: false,
      supportsGradientCheckpointing: true,
      supportsMidSampling: true,
      supportsResume: true,
      supportedResolutions: [768, 1024],
    },
    defaults: {
      steps: 500,
      learningRate: 1e-4,
      loraRank: 16,
      batchSize: 1,
      gradAccum: 1,
      resolution: 1024,
      saveEvery: 250,
      optimizer: 'adamw8bit',
      scheduler: 'constant',
      dtype: 'fp16',
      quantizeMode: 'none',
      cacheTextEmbeddings: false,
      disableSampling: true,
      sampleEvery: 500,
    },
    advancedFields: [],
    conflictRules: [],
    estimatedSecPerStepL4: 3.0,
    outputFormat: 'safetensors',
  };
}

function extractReport(
  body: PreflightRouteResponse | StartRouteResponse,
): TrainerPreflightReport {
  const report = body.preflightReport ?? body.report;
  expect(report, `Expected preflight report in body: ${JSON.stringify(body)}`).toBeDefined();
  return report!;
}

function findCheck(report: TrainerPreflightReport, id: string): TrainerPreflightCheckItem {
  const item = report.checks.find((c) => c.id === id);
  expect(item, `Expected check "${id}" in ${JSON.stringify(report.checks)}`).toBeDefined();
  return item!;
}

function registerBoundaryDatasetProvider(
  world: TestWorld,
  entries: Array<{
    id: string;
    totalImages: number;
    corruptedCount: number;
    missingCaptionCount?: number;
    smallImageCount?: number;
  }>,
): Disposable {
  const records = new Map<string, DatasetRecord>();
  const healths = new Map<
    string,
    {
      totalImages: number;
      captionedCount: number;
      missingCaptionFiles: string[];
      emptyCaptionFiles: string[];
      captionReadErrorFiles: string[];
      corruptedFiles: string[];
      smallImageFiles: string[];
      readyForTraining: boolean;
      captionCoverage: number;
    }
  >();

  for (const entry of entries) {
    const dir = path.join(world.rootDir, 'boundary-datasets', entry.id);
    fs.mkdirSync(dir, { recursive: true });
    if (entry.totalImages > entry.corruptedCount) {
      fs.writeFileSync(path.join(dir, 'sample.png'), createValidPngBuffer(1024, 1024));
      fs.writeFileSync(path.join(dir, 'sample.txt'), 'sks_boundary');
    }
    records.set(entry.id, {
      id: entry.id,
      name: entry.id,
      localPath: dir,
      importMode: 'folder',
      fileCount: Math.max(entry.totalImages, 0),
      totalBytes: Math.max(entry.totalImages, 0) * 1024,
      createdAt: Date.now(),
    });
    const missing = entry.missingCaptionCount ?? 0;
    const small = entry.smallImageCount ?? 0;
    const captioned = Math.max(0, entry.totalImages - missing);
    healths.set(entry.id, {
      totalImages: entry.totalImages,
      captionedCount: captioned,
      missingCaptionFiles: Array.from({ length: missing }, (_, idx) => `miss_${idx}.png`),
      emptyCaptionFiles: [],
      captionReadErrorFiles: [],
      corruptedFiles: Array.from({ length: entry.corruptedCount }, (_, idx) => `bad_${idx}.png`),
      smallImageFiles: Array.from({ length: small }, (_, idx) => `small_${idx}.png`),
      readyForTraining: entry.totalImages > 0 && entry.corruptedCount === 0 && missing === 0,
      captionCoverage: entry.totalImages > 0 ? captioned / entry.totalImages : 0,
    });
  }

  const provider: HealthCapableDatasetProvider = {
    id: 'mock.dataset-boundary',
    listDatasets: async () => Array.from(records.values()),
    getDataset: async (idOrName) => records.get(idOrName) ?? null,
    getDatasetHealth: async (idOrName) => healths.get(idOrName) ?? null,
  };
  return world.registry.registerDatasetProvider(provider);
}

describe('P14 pre-acquire preflight constants', () => {
  it('freezes Vol 6 threshold constants for token timeout and dataset corruption ratio', () => {
    expect(DEFAULT_SOURCE_CHECK_TIMEOUT_MS).toBe(8_000);
    expect(MAX_CORRUPT_IMAGE_RATIO).toBe(0.2);
  });
});

describe('P14 pre-acquire adversarial token/auth checks (zero CU waste)', () => {
  it('blocks HF gated model on HTTP 401 in both POST /preflight and direct POST /start with acquireCalls === 0 and zero secret leak', async () => {
    const secretToken = 'hf_secret_adversarial_401_token_xyz';
    const world = await createTestWorld({
      coreSettings: { hfToken: secretToken },
      storageMock: {
        checkSourceAccess: async () => ({
          ok: false,
          detail: `源站鉴权失败或模型受限（HTTP 401） Bearer ${secretToken}`,
        }),
      },
    });
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));

    const payload = makeStartPayload({ profileId: 'flux1_dev', recipeId: 'flux1_dev' });

    const pre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: payload,
    });
    expect(pre.status).toBe(200);
    expect(pre.body.ok).toBe(true);
    expect(world.compute.acquireCalls).toBe(0);
    expect(world.compute.execCalls).toHaveLength(0);
    expect(world.runs.listRuns()).toHaveLength(0);

    const preReport = extractReport(pre.body);
    expect(preReport.ok).toBe(false);
    expect(preReport.phase).toBe('pre_acquire');
    const preToken = findCheck(preReport, 'token');
    expect(preToken.severity).toBe('error');
    expect(preToken.ok).toBe(false);
    expect(preToken.phase).toBe('pre_acquire');
    expect(preToken.action?.kind).toBe('open_settings_hf');
    expect(preToken.action?.label).toContain('HF_TOKEN');
    expect(preReport.blockingCheck?.id).toBe('token');
    expect(preReport.blockingCheck?.action?.kind).toBe('open_settings_hf');
    expect(JSON.stringify(pre.body)).not.toContain(secretToken);

    // Direct POST /start without calling /preflight first must also block with acquireCalls === 0
    const start = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: payload,
    });
    expect(start.status).toBe(400);
    expect(start.body.ok).toBe(false);
    expect(world.compute.acquireCalls).toBe(0);
    expect(world.compute.execCalls).toHaveLength(0);
    expect(world.runs.listRuns()).toHaveLength(0);

    const startReport = extractReport(start.body);
    expect(startReport.ok).toBe(false);
    const startToken = findCheck(startReport, 'token');
    expect(startToken.severity).toBe('error');
    expect(startToken.ok).toBe(false);
    expect(startToken.action?.kind).toBe('open_settings_hf');
    expect(start.body.action?.kind).toBe('open_settings_hf');
    expect(start.body.action?.label).toContain('HF_TOKEN');
    expect(startReport.blockingCheck?.action?.kind).toBe('open_settings_hf');
    expect(JSON.stringify(start.body)).not.toContain(secretToken);
  });

  it('blocks HF gated model on HTTP 403 in both POST /preflight and direct POST /start with acquireCalls === 0', async () => {
    const world = await createTestWorld({
      storageMock: {
        checkSourceAccess: async () => ({
          ok: false,
          detail: '源站鉴权失败或模型受限（HTTP 403）',
        }),
      },
    });
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));

    const payload = makeStartPayload({ profileId: 'flux1_dev', recipeId: 'flux1_dev' });

    const pre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: payload,
    });
    expect(pre.status).toBe(200);
    expect(world.compute.acquireCalls).toBe(0);
    const preReport = extractReport(pre.body);
    expect(preReport.ok).toBe(false);
    const preToken = findCheck(preReport, 'token');
    expect(preToken.severity).toBe('error');
    expect(preToken.ok).toBe(false);
    expect(preToken.action?.kind).toBe('open_settings_hf');

    const start = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: payload,
    });
    expect(start.status).toBe(400);
    expect(start.body.ok).toBe(false);
    expect(world.compute.acquireCalls).toBe(0);
    const startReport = extractReport(start.body);
    expect(startReport.ok).toBe(false);
    const action = start.body.action ?? startReport.blockingCheck?.action;
    expect(action?.kind).toBe('open_settings_hf');
  });

  it('blocks Civitai requiresAuth model on 401 and 403 with open_settings_civitai action and acquireCalls === 0', async () => {
    const world = await createTestWorld({
      storageMock: {
        checkSourceAccess: async () => ({
          ok: false,
          detail: '源站鉴权失败或模型受限（HTTP 401）',
        }),
      },
    });
    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    await engine.importModelProfile!(makeCivitaiGatedProfile('civitai_403_test'));
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));

    const payload = makeStartPayload({
      profileId: 'civitai_403_test',
      recipeId: 'civitai_403_test',
      quantizeMode: 'none',
      quantize: false,
      cacheTextEmbeddings: false,
    });

    for (const statusCode of [401, 403]) {
      world.setStorageHandler(async () => ({
        ok: false,
        detail: `源站鉴权失败或模型受限（HTTP ${statusCode}）`,
      }));

      const pre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
        body: payload,
      });
      expect(pre.status).toBe(200);
      const preReport = extractReport(pre.body);
      expect(preReport.ok).toBe(false);
      const preToken = findCheck(preReport, 'token');
      expect(preToken.severity).toBe('error');
      expect(preToken.ok).toBe(false);
      expect(preToken.action?.kind).toBe('open_settings_civitai');
      expect(preToken.action?.label).toMatch(/Civitai/i);

      const start = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
        body: payload,
      });
      expect(start.status).toBe(400);
      expect(world.compute.acquireCalls).toBe(0);
      const startReport = extractReport(start.body);
      const action = start.body.action ?? startReport.blockingCheck?.action;
      expect(action?.kind).toBe('open_settings_civitai');
    }

    // Never pass empty string "" as token to checkSourceAccess (would clobber storage-cloud's private civitaiToken via ??)
    expect(world.sourceCheckCalls.length).toBeGreaterThan(0);
    for (const call of world.sourceCheckCalls) {
      if (call.sourceType === 'civitai') {
        expect(call.token).not.toBe('');
      }
    }
  });

  it('blocks requiresAuth models when storage-cloud is absent and token is missing (0 CU), warns when token is configured, and passes public models', async () => {
    const world = await createTestWorld({ enableStorageCloud: false });
    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    await engine.importModelProfile!(makeCivitaiGatedProfile('civitai_no_storage'));
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));

    // 1) Public model without storage-cloud -> token check ok
    const publicPre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: makeStartPayload({ profileId: 'anima', recipeId: 'anima' }),
    });
    expect(publicPre.status).toBe(200);
    const publicReport = extractReport(publicPre.body);
    expect(publicReport.ok).toBe(true);
    expect(findCheck(publicReport, 'token').severity).toBe('ok');
    expect(world.compute.acquireCalls).toBe(0);

    // 2) HF gated model without storage-cloud & without HF_TOKEN -> error + open_settings_hf + acquire === 0
    const fluxPayload = makeStartPayload({ profileId: 'flux1_dev', recipeId: 'flux1_dev' });
    const preMissingHf = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: fluxPayload,
    });
    expect(preMissingHf.status).toBe(200);
    const missingHfReport = extractReport(preMissingHf.body);
    expect(missingHfReport.ok).toBe(false);
    const missingHfToken = findCheck(missingHfReport, 'token');
    expect(missingHfToken.severity).toBe('error');
    expect(missingHfToken.ok).toBe(false);
    expect(missingHfToken.action?.kind).toBe('open_settings_hf');

    const startMissingHf = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: fluxPayload,
    });
    expect(startMissingHf.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);
    expect(world.runs.listRuns()).toHaveLength(0);
    const startMissingHfReport = extractReport(startMissingHf.body);
    expect(
      (startMissingHf.body.action ?? startMissingHfReport.blockingCheck?.action)?.kind,
    ).toBe('open_settings_hf');

    // 3) Civitai gated model without storage-cloud & without token -> error + open_settings_civitai + acquire === 0
    const civPayload = makeStartPayload({
      profileId: 'civitai_no_storage',
      recipeId: 'civitai_no_storage',
      quantizeMode: 'none',
      quantize: false,
      cacheTextEmbeddings: false,
    });
    const startMissingCiv = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: civPayload,
    });
    expect(startMissingCiv.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);
    const startMissingCivReport = extractReport(startMissingCiv.body);
    expect(
      (startMissingCiv.body.action ?? startMissingCivReport.blockingCheck?.action)?.kind,
    ).toBe('open_settings_civitai');

    // 4) Configure HF_TOKEN while storage-cloud remains absent -> warning (ok: true), direct POST /start proceeds
    const hfToken = 'hf_configured_without_storage_999';
    world.setCoreSetting('hfToken', hfToken);
    const preWithToken = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: fluxPayload,
    });
    expect(preWithToken.status).toBe(200);
    expect(world.compute.acquireCalls).toBe(0);
    const withTokenReport = extractReport(preWithToken.body);
    expect(withTokenReport.ok).toBe(true);
    const withTokenCheck = findCheck(withTokenReport, 'token');
    expect(withTokenCheck.severity).toBe('warning');
    expect(withTokenCheck.ok).toBe(true);
    expect(JSON.stringify(preWithToken.body)).not.toContain(hfToken);

    const startWithToken = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: fluxPayload,
    });
    expect(startWithToken.status).toBe(200);
    expect(startWithToken.body.ok).toBe(true);
    expect(JSON.stringify(startWithToken.body)).not.toContain(hfToken);
    const done = await world.waitForRunTerminal(startWithToken.body.run!.id);
    expect(done.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);
  });

  it('degrades network timeout / unreachable source check to warning (ok: true) and allows POST /start without blocking', async () => {
    const leakedSecret = 'hf_timeout_secret_probe_777';
    const world = await createTestWorld({
      coreSettings: { hfToken: leakedSecret },
      storageMock: {
        checkSourceAccess: async () => {
          throw new Error(`network timeout ETIMEDOUT with Bearer ${leakedSecret}`);
        },
      },
    });
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));

    const payload = makeStartPayload({ profileId: 'flux1_dev', recipeId: 'flux1_dev' });

    const pre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: payload,
    });
    expect(pre.status).toBe(200);
    expect(world.compute.acquireCalls).toBe(0);
    const preReport = extractReport(pre.body);
    expect(preReport.ok).toBe(true);
    const tokenCheck = findCheck(preReport, 'token');
    expect(tokenCheck.severity).toBe('warning');
    expect(tokenCheck.ok).toBe(true);
    expect(JSON.stringify(pre.body)).not.toContain(leakedSecret);

    // Also verify non-throwing timeout detail returned by storage-cloud checkSourceAccess
    world.setStorageHandler(async () => ({
      ok: false,
      detail: '源站探测失败：This operation was aborted',
    }));
    const preDetailTimeout = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: payload,
    });
    expect(preDetailTimeout.status).toBe(200);
    const detailTimeoutReport = extractReport(preDetailTimeout.body);
    expect(detailTimeoutReport.ok).toBe(true);
    expect(findCheck(detailTimeoutReport, 'token').severity).toBe('warning');
    expect(findCheck(detailTimeoutReport, 'token').ok).toBe(true);

    // Direct POST /start MUST NOT block on timeout warning
    const start = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: payload,
    });
    expect(start.status).toBe(200);
    expect(start.body.ok).toBe(true);
    const done = await world.waitForRunTerminal(start.body.run!.id);
    expect(done.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);
  });

  it('enforces DEFAULT_SOURCE_CHECK_TIMEOUT_MS (8s) when checkSourceAccess hangs indefinitely and yields warning', async () => {
    let entered!: () => void;
    const probing = new Promise<void>(resolve => { entered = resolve; });
    const world = await createTestWorld({
      storageMock: {
        checkSourceAccess: () => {
          entered();
          return new Promise<SourceAccessCheckResult>(() => undefined);
        },
      },
    });
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));

    vi.useFakeTimers();
    try {
      const prePromise = world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
        body: makeStartPayload({ profileId: 'flux1_dev', recipeId: 'flux1_dev' }),
      });
      // Album inspection uses real I/O. Start measuring when the source request actually begins.
      await probing;
      await vi.advanceTimersByTimeAsync(DEFAULT_SOURCE_CHECK_TIMEOUT_MS - 1);
      expect(world.compute.acquireCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      const pre = await prePromise;

      expect(pre.status).toBe(200);
      expect(world.compute.acquireCalls).toBe(0);
      const report = extractReport(pre.body);
      expect(report.ok).toBe(true);
      const tokenCheck = findCheck(report, 'token');
      expect(tokenCheck.severity).toBe('warning');
      expect(tokenCheck.ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prioritizes 403/missing-credentials error over timeout warning on multi-asset profiles and skips local_path custom-script assets', async () => {
    const world = await createTestWorld({
      storageMock: {
        checkSourceAccess: async (opts) => {
          if (opts.repoOrUrl.includes('gated-vae')) {
            return { ok: false, detail: '访问受限：缺少凭据（Unauthorized）' };
          }
          return { ok: false, detail: '源站探测失败：network timeout ETIMEDOUT' };
        },
      },
    });
    const engine = world.registry.getTrainingEngine('stelaxis.engine-headless-lora')!;
    const multiProfile: ModelProfile = {
      ...makeCivitaiGatedProfile('multi_auth_mixed'),
      assets: [
        {
          role: 'transformer',
          sourceType: 'huggingface',
          repoOrUrl: 'org/timeout-transformer',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: true,
        },
        {
          role: 'vae',
          sourceType: 'huggingface',
          repoOrUrl: 'org/gated-vae',
          revision: 'main',
          targetSubdir: '',
          requiresAuth: true,
        },
      ],
    };
    await engine.importModelProfile!(multiProfile);
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));

    const mixedPayload = makeStartPayload({
      profileId: 'multi_auth_mixed',
      recipeId: 'multi_auth_mixed',
      quantizeMode: 'none',
      quantize: false,
      cacheTextEmbeddings: false,
    });

    const pre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: mixedPayload,
    });
    expect(pre.status).toBe(200);
    const preReport = extractReport(pre.body);
    expect(preReport.ok).toBe(false);
    const tokenCheck = findCheck(preReport, 'token');
    expect(tokenCheck.severity).toBe('error');
    expect(tokenCheck.ok).toBe(false);
    expect(tokenCheck.action?.kind).toBe('open_settings_hf');

    const start = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: mixedPayload,
    });
    expect(start.status).toBe(400);
    expect(start.body.action?.kind).toBe('open_settings_hf');
    expect(world.compute.acquireCalls).toBe(0);

    // Custom script synthetic profile (local_path) must NOT invoke storageProvider.checkSourceAccess
    world.sourceCheckCalls.length = 0;
    const customPre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: makeStartPayload({
        engineId: 'stelaxis.engine-custom-script',
        profileId: 'custom-script-default',
        recipeId: 'custom-script-default',
        quantizeMode: 'none',
        quantize: false,
      }),
    });
    expect(customPre.status).toBe(200);
    const customReport = extractReport(customPre.body);
    expect(customReport.ok).toBe(true);
    expect(findCheck(customReport, 'token').severity).toBe('ok');
    expect(world.sourceCheckCalls).toHaveLength(0);
    expect(world.compute.acquireCalls).toBe(0);
  });
});

describe('P14 pre-acquire adversarial dataset health checks (0 images, >20% corrupt, warnings)', () => {
  it('blocks 0-image, txt-only, and all-corrupted datasets in both POST /preflight and direct POST /start with open_dataset action and acquireCalls === 0', async () => {
    const world = await createTestWorld();
    world.createDatasetOnDisk('empty_ds', []);
    world.createDatasetOnDisk('txt_only_ds', [
      { name: '01.txt', content: 'caption without image' },
      { name: '02.txt', content: 'another orphan caption' },
    ]);
    world.createDatasetOnDisk('all_corrupt_ds', [
      { name: '01.png', content: Buffer.from('corrupted-header-1') },
      { name: '01.txt', content: 'sks_char 1' },
      { name: '02.png', content: Buffer.from('corrupted-header-2') },
      { name: '02.txt', content: 'sks_char 2' },
      { name: '03.png', content: Buffer.from('corrupted-header-3') },
      { name: '03.txt', content: 'sks_char 3' },
    ]);

    for (const datasetId of ['empty_ds', 'txt_only_ds', 'all_corrupt_ds']) {
      const payload = makeStartPayload({ datasetId });

      const pre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
        body: payload,
      });
      expect(pre.status, `preflight status for ${datasetId}`).toBe(200);
      expect(world.compute.acquireCalls).toBe(0);
      const preReport = extractReport(pre.body);
      expect(preReport.ok, `preflight report.ok for ${datasetId}`).toBe(false);
      const dsCheck = findCheck(preReport, 'dataset');
      expect(dsCheck.severity, `dataset severity for ${datasetId}`).toBe('error');
      expect(dsCheck.ok, `dataset ok for ${datasetId}`).toBe(false);
      expect(dsCheck.action?.kind).toBe('open_dataset');
      expect(dsCheck.action?.route).toBe('/p/stelaxis.dataset-studio');

      const start = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
        body: payload,
      });
      expect(start.status, `start status for ${datasetId}`).toBe(400);
      expect(start.body.ok).toBe(false);
      expect(world.compute.acquireCalls).toBe(0);
      expect(world.runs.listRuns()).toHaveLength(0);
      const startReport = extractReport(start.body);
      expect(startReport.ok).toBe(false);
      const startAction =
        start.body.action ?? startReport.blockingCheck?.action ?? findCheck(startReport, 'dataset').action;
      expect(startAction?.kind).toBe('open_dataset');
    }
  });

  it('enforces real dataset-studio boundary: 2/10 (20.0%) warns and allows launch vs 2/9 (22.2%) blocks with acquireCalls === 0', async () => {
    const world = await createTestWorld();
    const validPng = createValidPngBuffer(1024, 1024);
    const badPng = Buffer.from('definitely-corrupted-png-bytes');

    // 2/10 = 20.0% corrupted (8 valid + 2 corrupted) -> warning, ok: true
    const files20Pct: Array<{ name: string; content: Buffer | string }> = [];
    for (let i = 1; i <= 8; i += 1) {
      files20Pct.push({ name: `ok_${i}.png`, content: validPng });
      files20Pct.push({ name: `ok_${i}.txt`, content: `sks_char ok ${i}` });
    }
    for (let i = 1; i <= 2; i += 1) {
      files20Pct.push({ name: `bad_${i}.png`, content: badPng });
      files20Pct.push({ name: `bad_${i}.txt`, content: `sks_char bad ${i}` });
    }
    world.createDatasetOnDisk('corrupt_2_of_10', files20Pct);

    // 2/9 = 22.22% corrupted (7 valid + 2 corrupted) -> error, ok: false
    // Also catches buggy denominator formula corrupted / (totalImages + corrupted) = 2/11 = 18.18%
    const files2Of9: Array<{ name: string; content: Buffer | string }> = [];
    for (let i = 1; i <= 7; i += 1) {
      files2Of9.push({ name: `ok_${i}.png`, content: validPng });
      files2Of9.push({ name: `ok_${i}.txt`, content: `sks_char ok ${i}` });
    }
    for (let i = 1; i <= 2; i += 1) {
      files2Of9.push({ name: `bad_${i}.png`, content: badPng });
      files2Of9.push({ name: `bad_${i}.txt`, content: `sks_char bad ${i}` });
    }
    world.createDatasetOnDisk('corrupt_2_of_9', files2Of9);

    // Verify 2/9 blocks in /preflight AND direct /start with acquireCalls === 0
    const blockPayload = makeStartPayload({ datasetId: 'corrupt_2_of_9' });
    const preBlock = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: blockPayload,
    });
    expect(preBlock.status).toBe(200);
    const blockReport = extractReport(preBlock.body);
    expect(blockReport.ok).toBe(false);
    const blockDsCheck = findCheck(blockReport, 'dataset');
    expect(blockDsCheck.severity).toBe('error');
    expect(blockDsCheck.ok).toBe(false);
    expect(blockDsCheck.action?.kind).toBe('open_dataset');
    expect(world.compute.acquireCalls).toBe(0);

    const startBlock = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: blockPayload,
    });
    expect(startBlock.status).toBe(400);
    expect(startBlock.body.ok).toBe(false);
    expect(world.compute.acquireCalls).toBe(0);
    expect(world.runs.listRuns()).toHaveLength(0);
    const startBlockReport = extractReport(startBlock.body);
    expect((startBlock.body.action ?? startBlockReport.blockingCheck?.action)?.kind).toBe(
      'open_dataset',
    );

    // Verify exact 2/10 (20.0%) is warning and proceeds on direct POST /start
    const warnPayload = makeStartPayload({ datasetId: 'corrupt_2_of_10' });
    const preWarn = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: warnPayload,
    });
    expect(preWarn.status).toBe(200);
    const warnReport = extractReport(preWarn.body);
    expect(warnReport.ok).toBe(true);
    const warnDsCheck = findCheck(warnReport, 'dataset');
    expect(warnDsCheck.severity).toBe('warning');
    expect(warnDsCheck.ok).toBe(true);
    expect(world.compute.acquireCalls).toBe(0);

    const startWarn = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: warnPayload,
    });
    expect(startWarn.status).toBe(200);
    expect(startWarn.body.ok).toBe(true);
    const done = await world.waitForRunTerminal(startWarn.body.run!.id);
    expect(done.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);
  });

  it('enforces high-precision corruption boundary: 200/1000 (20.0%) warns vs 201/1000 (20.1%) blocks with acquireCalls === 0', async () => {
    const world = await createTestWorld();
    const disp = registerBoundaryDatasetProvider(world, [
      { id: 'ds_200_1000', totalImages: 1000, corruptedCount: 200 },
      { id: 'ds_201_1000', totalImages: 1000, corruptedCount: 201 },
    ]);
    try {
      // 201 / 1000 = 20.1% -> strictly > 20% -> error & blocked
      const payload201 = makeStartPayload({
        datasetId: 'ds_201_1000',
        datasetProviderId: 'mock.dataset-boundary',
      });
      const pre201 = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
        body: payload201,
      });
      expect(pre201.status).toBe(200);
      const report201 = extractReport(pre201.body);
      expect(report201.ok).toBe(false);
      const ds201 = findCheck(report201, 'dataset');
      expect(ds201.severity).toBe('error');
      expect(ds201.ok).toBe(false);
      expect(ds201.action?.kind).toBe('open_dataset');

      const start201 = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
        body: payload201,
      });
      expect(start201.status).toBe(400);
      expect(world.compute.acquireCalls).toBe(0);

      // 200 / 1000 = 20.0% -> <= 20% -> warning & allowed
      const payload200 = makeStartPayload({
        datasetId: 'ds_200_1000',
        datasetProviderId: 'mock.dataset-boundary',
      });
      const pre200 = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
        body: payload200,
      });
      expect(pre200.status).toBe(200);
      const report200 = extractReport(pre200.body);
      expect(report200.ok).toBe(true);
      const ds200 = findCheck(report200, 'dataset');
      expect(ds200.severity).toBe('warning');
      expect(ds200.ok).toBe(true);
      expect(world.compute.acquireCalls).toBe(0);

      const start200 = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
        body: payload200,
      });
      expect(start200.status).toBe(200);
      const done = await world.waitForRunTerminal(start200.body.run!.id);
      expect(done.status).toBe('completed');
      expect(world.compute.acquireCalls).toBe(1);
    } finally {
      disp.dispose();
    }
  });

  it('warns without blocking on missing .txt captions, empty .txt captions, and short edge < 512px while passing exact 512px cleanly', async () => {
    const world = await createTestWorld();
    const png1024 = createValidPngBuffer(1024, 1024);
    const png511 = createValidPngBuffer(511, 1024);
    const png512 = createValidPngBuffer(512, 1024);

    world.createDatasetOnDisk('missing_txt_ds', [
      { name: '01.png', content: png1024 },
      { name: '01.txt', content: 'sks_char captioned' },
      { name: '02.png', content: png1024 },
    ]);
    world.createDatasetOnDisk('empty_txt_ds', [
      { name: '01.png', content: png1024 },
      { name: '01.txt', content: '   \n\t  ' },
      { name: '02.png', content: png1024 },
      { name: '02.txt', content: 'sks_char valid' },
    ]);
    world.createDatasetOnDisk('small_511_ds', [
      { name: '01.png', content: png1024 },
      { name: '01.txt', content: 'sks_char hi-res' },
      { name: '02.png', content: png511 },
      { name: '02.txt', content: 'sks_char short-edge-511' },
    ]);
    world.createDatasetOnDisk('exact_512_ds', [
      { name: '01.png', content: png512 },
      { name: '01.txt', content: 'sks_char exact-512-a' },
      { name: '02.png', content: png512 },
      { name: '02.txt', content: 'sks_char exact-512-b' },
    ]);

    for (const dsId of ['missing_txt_ds', 'empty_txt_ds', 'small_511_ds']) {
      const pre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
        body: makeStartPayload({ datasetId: dsId }),
      });
      expect(pre.status).toBe(200);
      const report = extractReport(pre.body);
      expect(report.ok, `warning dataset ${dsId} must keep report.ok=true`).toBe(true);
      const dsCheck = findCheck(report, 'dataset');
      expect(dsCheck.severity, `dataset ${dsId} must be warning`).toBe('warning');
      expect(dsCheck.ok, `dataset ${dsId} check.ok must be true`).toBe(true);
    }

    // Exact 512px with full captions -> ok (not warning)
    const pre512 = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: makeStartPayload({ datasetId: 'exact_512_ds' }),
    });
    expect(pre512.status).toBe(200);
    const report512 = extractReport(pre512.body);
    expect(report512.ok).toBe(true);
    expect(findCheck(report512, 'dataset').severity).toBe('ok');
    expect(world.compute.acquireCalls).toBe(0);

    // Direct POST /start on missing .txt warning succeeds
    const startMiss = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: makeStartPayload({ datasetId: 'missing_txt_ds' }),
    });
    expect(startMiss.status).toBe(200);
    const doneMiss = await world.waitForRunTerminal(startMiss.body.run!.id);
    expect(doneMiss.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);

    // Direct POST /start on <512px warning succeeds
    const startSmall = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: makeStartPayload({ datasetId: 'small_511_ds' }),
    });
    expect(startSmall.status).toBe(200);
    const doneSmall = await world.waitForRunTerminal(startSmall.body.run!.id);
    expect(doneSmall.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(2);
  });
});

describe('P14 pre-acquire multi-blocker reporting & zero grab-lock leak', () => {
  it('surfaces both token 403 and corrupted dataset errors in POST /preflight without short-circuiting, blocks POST /start with 0 acquireCalls, and leaves grab lock clean for subsequent valid run', async () => {
    const world = await createTestWorld({
      storageMock: {
        checkSourceAccess: async () => ({
          ok: false,
          detail: '源站鉴权失败或模型受限（HTTP 403）',
        }),
      },
    });
    const validPng = createValidPngBuffer(1024, 1024);
    const badPng = Buffer.from('broken-png');
    world.createDatasetOnDisk('clean_ds', buildValidDatasetFiles(4));
    world.createDatasetOnDisk('corrupt_3_of_5', [
      { name: '1.png', content: validPng },
      { name: '1.txt', content: 'ok' },
      { name: '2.png', content: validPng },
      { name: '2.txt', content: 'ok' },
      { name: '3.png', content: badPng },
      { name: '3.txt', content: 'bad' },
      { name: '4.png', content: badPng },
      { name: '4.txt', content: 'bad' },
      { name: '5.png', content: badPng },
      { name: '5.txt', content: 'bad' },
    ]);

    const comboPayload = makeStartPayload({
      profileId: 'flux1_dev',
      recipeId: 'flux1_dev',
      datasetId: 'corrupt_3_of_5',
    });

    const pre = await world.invokeTrainer<PreflightRouteResponse>('POST', '/preflight', {
      body: comboPayload,
    });
    expect(pre.status).toBe(200);
    expect(world.compute.acquireCalls).toBe(0);
    const report = extractReport(pre.body);
    expect(report.ok).toBe(false);
    expect(findCheck(report, 'token').severity).toBe('error');
    expect(findCheck(report, 'token').action?.kind).toBe('open_settings_hf');
    expect(findCheck(report, 'dataset').severity).toBe('error');
    expect(findCheck(report, 'dataset').action?.kind).toBe('open_dataset');

    const blockedStart = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: comboPayload,
    });
    expect(blockedStart.status).toBe(400);
    expect(world.compute.acquireCalls).toBe(0);
    expect(world.runs.listRuns()).toHaveLength(0);

    // Subsequent valid start must succeed (proving no leaked global grab lock)
    const validStart = await world.invokeTrainer<StartRouteResponse>('POST', '/start', {
      body: makeStartPayload({ profileId: 'anima', recipeId: 'anima', datasetId: 'clean_ds' }),
    });
    expect(validStart.status).toBe(200);
    expect(validStart.body.ok).toBe(true);
    const done = await world.waitForRunTerminal(validStart.body.run!.id);
    expect(done.status).toBe('completed');
    expect(world.compute.acquireCalls).toBe(1);
  });
});
