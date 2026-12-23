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
  ExecOptions,
  ExecResult,
  ModelProfile,
  NovaEvent,
  PluginContext,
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
} from '@nova/plugin-sdk';
import {
  estimateTrainingCost,
  isDownloadNonEmpty,
  isProtectedGpu,
  resolveSafeLocalOutputDir,
  sanitizeJobName,
  shouldAutoStopAfterFinish,
  shouldReleaseOnPrelaunchFailure,
} from '../src/policy.js';
import trainerPlugin, { parseModelProfileInput } from '../src/server.js';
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
} from '../src/ui/wizardTypes.js';
import { parseYamlOrJson } from '../src/yamlParser.js';

const TMP_PREFIX = 'nova-p08-test-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..');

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
  const rootDir = path.join(WORKSPACE_PLUGINS_ROOT, dirName);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'nova.plugin.json'), 'utf8'),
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
    },
    extend: async () => ({ ok: true }),
    exec: async (_session, script, opts): Promise<ExecResult> => {
      execCalls.push({ script, opts });
      if (script.includes('kill -TERM')) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (script.includes('NOVA_POLL:')) {
        pollStartedResolve?.();
        pollStartedResolve = null;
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
        return { ok: true, exitCode: 0, stdout: `NOVA_POLL:${JSON.stringify(payload)}`, stderr: '' };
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
    downloadFile: async () => undefined,
    openPortForward: async () => {
      throw new Error('not used in trainer tests');
    },
    closePortForward: async () => undefined,
  };

  const applyOptionalCapabilities = () => {
    if (behavior.supportsDirTransfer) {
      baseProvider.packAndUploadDir = async () => ({ fileCount: 2, archiveBytes: 4096 });
      baseProvider.downloadAndExtractDir = async () => {
        if (behavior.downloadError) throw new Error(behavior.downloadError);
        return behavior.downloadResult ?? { downloadedBytes: 8192, fileCount: 2 };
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
  const trainerDataDir = path.join(appDataRoot, 'plugins', 'nova.trainer-studio');
  const headlessDataDir = path.join(appDataRoot, 'plugins', 'nova.engine-headless-lora');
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

  const listeners = new Map<NovaEvent['type'], Set<(ev: NovaEvent) => void>>();
  const events: ScopedEventBus = {
    emit(ev) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
    },
    on(type, handler) {
      const wrapped = (ev: NovaEvent) => {
        if (ev.type === type) handler(ev as Extract<NovaEvent, { type: typeof type }>);
      };
      const set = listeners.get(type) ?? new Set<(ev: NovaEvent) => void>();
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
      id: 'nova.storage-cloud',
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
      id: 'nova.workflow-automation',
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
    fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'nova.plugin.json'), 'utf8'),
  ) as PluginManifest;
  await trainerPlugin.activate(
    makePluginCtx(trainerManifest, TRAINER_PLUGIN_ROOT, trainerDataDir, true),
  );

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
    return { status: res.status ?? 200, body: res.body as T };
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

    // Normal finish on L4: safe to stop if local download succeeded
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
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
    ).toBe(true);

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

    // User cancel with stopSession=true: honor explicit release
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
    ).toBe(true);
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
      'nova.engine-custom-script',
      'nova.engine-headless-lora',
    ]);
    expect(catOff.body.profiles.filter((p) => p.engineId === 'nova.engine-headless-lora').length).toBe(5);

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
    expect(extractDatasetIdFromUrl('', '#/p/nova.trainer-studio?dataset=healthy_ds')).toBe('healthy_ds');

    const cat = await world.invokeTrainer<CatalogResponse>('GET', '/catalog');
    expect(cat.status).toBe(200);
    expect(cat.body.hasDatasetProvider).toBe(true);
    expect(cat.body.datasetManagePath).toBe('/p/nova.dataset-studio');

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
      createDefaultWizardState({ datasetId: 'empty_ds', datasetProviderId: 'nova.dataset-studio' }),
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
        datasetProviderId: 'nova.dataset-studio',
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
      body: { engineId: 'nova.engine-headless-lora', profileId: 'anima', hardware: 'L4', config: {} },
    });
    expect(estDisabled.status).toBe(404);

    const disabledState = createDefaultWizardState({
      engineId: 'nova.engine-headless-lora',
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
      body: { engineId: 'nova.engine-ghost', profileId: 'anima', hardware: 'L4', config: {} },
    });
    expect(estUnknownEng.status).toBe(404);

    const estUnknownProfile = await world.invokeTrainer('POST', '/estimate', {
      body: { engineId: 'nova.engine-custom-script', profileId: 'nonexistent-profile', hardware: 'L4', config: {} },
    });
    expect(estUnknownProfile.status).toBe(404);

    const startUnknownProfile = await world.invokeTrainer('POST', '/start', {
      body: buildStartTrainRequest(
        createDefaultWizardState({
          engineId: 'nova.engine-custom-script',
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
          engineId: 'nova.engine-custom-script',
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
        body: { engineId: 'nova.engine-headless-lora', raw },
      });
      expect(res.status, `expected 400 for [${label}]`).toBe(400);
    }
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

    // Deleting built-in profiles must be blocked with 400
    for (const builtinId of ['anima', 'moss_image', 'flux1_dev']) {
      const delBuiltin = await world.invokeTrainer('DELETE', '/profiles/:id', {
        params: { id: builtinId },
        query: { engineId: 'nova.engine-headless-lora' },
      });
      expect(delBuiltin.status, `builtin delete blocked: ${builtinId}`).toBe(400);
    }

    // Recovery: valid YAML import succeeds, appears in /catalog, estimates & runs via buildStartTrainRequest
    const okYaml = await world.invokeTrainer<{ ok: boolean; profile: ModelProfile }>('POST', '/profiles/import', {
      body: { engineId: 'nova.engine-headless-lora', raw: validYamlProfile },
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
      body: { engineId: 'nova.engine-headless-lora', profile: recoveredJson },
    });
    expect(okRecover.status).toBe(200);
    expect(okRecover.body.profile.name).toBe('Recovered Custom DiT');

    const customState = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'demo_ds',
        datasetProviderId: 'nova.dataset-studio',
        jobName: 'custom_yaml_job',
        triggerWord: 'sks_yaml',
      }),
      { ...okRecover.body.profile, engineId: 'nova.engine-headless-lora' },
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
      query: { engineId: 'nova.engine-headless-lora' },
    });
    expect(delCustom.status).toBe(200);
    const delAgain = await world.invokeTrainer('DELETE', '/profiles/:id', {
      params: { id: 'custom-yaml-dit' },
      query: { engineId: 'nova.engine-headless-lora' },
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
        datasetProviderId: 'nova.dataset-studio',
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
      body: { engineId: 'nova.engine-headless-lora', profileId: 'anima', hardware: 'L4', config: smuggledExtra.extraConfig },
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
      body: { engineId: 'nova.engine-headless-lora', profile: heavyProfile },
    });
    expect(imp.status).toBe(200);

    const heavyT4 = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({ datasetId: 't4_ds', hardware: 'T4' }),
      { ...imp.body.profile, engineId: 'nova.engine-headless-lora' },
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
          datasetProviderId: 'nova.dataset-studio',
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
    const customEngine = cat.body.engines.find((e) => e.id === 'nova.engine-custom-script')!;
    const recipe = customEngine.recipes[0]!;

    const baseCustom = applyRecipeDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'custom_ds',
        datasetProviderId: 'nova.dataset-studio',
        jobName: 'custom_script_run',
        triggerWord: 'sks_custom',
        hardware: 'L4',
      }),
      recipe,
      ['jobName', 'triggerWord'],
    );
    const customState = {
      ...baseCustom,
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
    expect(l4EmptyDone.status).toBe('completed');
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
        engineId: 'nova.engine-headless-lora',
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
        engineId: 'nova.engine-headless-lora',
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
        engineId: 'nova.engine-headless-lora',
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
        datasetProviderId: 'nova.dataset-studio',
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
        engineId: 'nova.engine-headless-lora',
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
        datasetProviderId: 'nova.dataset-studio',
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
          engineId: 'nova.engine-headless-lora',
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
    fs.writeFileSync(ckptFile, 'dummy-ckpt', 'utf8');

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
      body: { engineId: 'nova.engine-headless-lora', profile: restrictedProfile },
    });
    expect(imp.status).toBe(200);
    const imported = { ...imp.body.profile, engineId: 'nova.engine-headless-lora' };

    const validRestricted = applyProfileDefaultsRespectingDirty(
      createDefaultWizardState({
        datasetId: 'cap_ds',
        datasetProviderId: 'nova.dataset-studio',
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
      body: { engineId: 'nova.engine-headless-lora', profile: restrictedProfile },
    });
    expect(imp.status).toBe(200);
    const targetProfile = { ...imp.body.profile, engineId: 'nova.engine-headless-lora' };

    // 1. Switch profile from Anima to restricted target: keep non-conflicting dirty fields (incl. seed: 0), reset unsupported caps
    const dirtySet = new Set([
      'jobName', 'triggerWord', 'steps', 'seed', 'quantizeMode',
      'cacheTextEmbeddings', 'gradientCheckpointing', 'disableSampling', 'resumeCheckpointPath', 'resolution',
    ]);
    const animaDirtyState = {
      ...applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'reuse_ds',
          datasetProviderId: 'nova.dataset-studio',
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
        datasetProviderId: 'nova.dataset-studio',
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
          datasetProviderId: 'nova.dataset-studio',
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
      body: { engineId: 'nova.engine-headless-lora', profile: noCapProfile },
    });
    expect(imp.status).toBe(200);
    const restricted = { ...imp.body.profile, engineId: 'nova.engine-headless-lora' };

    const validRestrictedReq = buildStartTrainRequest(
      applyProfileDefaultsRespectingDirty(
        createDefaultWizardState({
          datasetId: 'bypass_ds',
          datasetProviderId: 'nova.dataset-studio',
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
          datasetProviderId: 'nova.dataset-studio',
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
        body: { engineId: 'nova.engine-headless-lora', profileId: 'anima', hardware: 'L4', config: cfg },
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
        body: { engineId: 'nova.engine-headless-lora', profileId: 'anima', hardware: 'L4', config: cfg },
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
