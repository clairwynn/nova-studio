import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type {
  AcquireGpuRequest,
  ArchiveArtifactRequest,
  ArchiveArtifactResult,
  CapabilityRegistry,
  ComputeProvider,
  ComputeSession,
  DatasetProvider,
  Disposable,
  ExecOptions,
  ExecResult,
  NovaEvent,
  PluginContext,
  PluginDescriptor,
  PluginManifest,
  PluginRouteDefinition,
  PluginServerModule,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  ScopedEventBus,
  StorageCloudProvider,
  TrainingEngine,
  TrainingWorkloadPort,
  WorkflowAutomationPort,
} from '@nova/plugin-sdk';
import trainerPlugin from '../src/server.js';

const TMP_PREFIX = 'nova-p15-deg-test-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..');
const DEFAULT_ACCOUNT_ID = 'acc-p15-1';
const SAFE_PROFILE_ID = 'sdxl_illustrious';

interface RunDeliveryStateLike {
  deliveryVerified?: boolean;
  archivedAllRequiredTargets?: boolean;
  requiredTargets?: string[];
  completedTargets?: string[];
  failedTargets?: Array<{ target: string; error: string }>;
  manifestPath?: string;
  primaryWeight?: { file: string; bytes: number; sha256: string };
  totalWeightBytes?: number;
  loraFiles?: string[];
  comfyImported?: boolean;
  deliveredEventEmitted?: boolean;
  retryable?: boolean;
  deliveredAt?: string;
}

interface CatalogBody {
  hasDatasetProvider: boolean;
  hasStorageCloud: boolean;
  hasWorkflowAutomation: boolean;
  hasComfyUi: boolean;
}

interface RouteResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

interface ArchiveCallRecord {
  req: ArchiveArtifactRequest;
  result: ArchiveArtifactResult;
}

interface MockComputeBehavior {
  liveSessions?: ComputeSession[];
  gpuVramMib?: number;
  weightSeedByte?: number;
  driveFlushFail?: boolean;
  driveSyncOk?: boolean;
  onExec?: (
    session: ComputeSession,
    script: string,
    opts?: ExecOptions,
  ) => Promise<ExecResult | null | undefined> | ExecResult | null | undefined;
}

interface MockComputeHarness {
  provider: ComputeProvider;
  acquireCalls: number;
  releaseCalls: number;
  releasedSessions: ComputeSession[];
  uploadedFiles: Map<string, Buffer>;
  setBehavior: (patch: Partial<MockComputeBehavior>) => void;
  resetCounters: () => void;
}

const activeCleanups: Array<() => void> = [];
let preExistingTmpDirs = new Set<string>();

beforeAll(() => {
  preExistingTmpDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)));
});

afterEach(() => {
  while (activeCleanups.length > 0) activeCleanups.pop()?.();
});

afterAll(() => {
  const leaked = fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith(TMP_PREFIX) && !preExistingTmpDirs.has(n));
  expect(leaked).toEqual([]);
});

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeMiniSafetensors(dataBytes = 128, fillByte = 0x5a, tag = 'p15'): Buffer {
  const headerObj = {
    'lora_down.weight': { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] },
    __metadata__: { tag },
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
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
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

async function loadRealSiblingPlugin(dirName: string): Promise<{
  rootDir: string;
  manifest: PluginManifest;
  plugin: PluginServerModule;
  moduleExports: Record<string, unknown>;
}> {
  const rootDir = path.join(WORKSPACE_PLUGINS_ROOT, dirName);
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'nova.plugin.json'), 'utf8')) as PluginManifest;
  const entryPath = path.join(rootDir, 'src', 'server.ts');
  const loaded = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown> & { default: PluginServerModule };
  return { rootDir, manifest, plugin: loaded.default, moduleExports: loaded };
}

function makeActiveDescriptor(manifest: PluginManifest, sourcePath: string, status: PluginDescriptor['status'] = 'active'): PluginDescriptor {
  return {
    manifest,
    sourceType: 'builtin',
    sourcePath,
    enabled: status === 'active',
    status,
    lastError: null,
    loadedAt: Date.now(),
  };
}

function extractDeliveryState(run: RunRecord | null | undefined): RunDeliveryStateLike | undefined {
  if (!run?.metrics || typeof run.metrics !== 'object') return undefined;
  const metricsRec = run.metrics as Record<string, unknown>;
  const ds = metricsRec.deliveryState;
  return ds && typeof ds === 'object' ? (ds as RunDeliveryStateLike) : undefined;
}

function createMockComputeProvider(initial: MockComputeBehavior = {}): MockComputeHarness {
  let behavior: MockComputeBehavior = { gpuVramMib: 23040, weightSeedByte: 0x5a, ...initial };
  let acquireCalls = 0;
  let releaseCalls = 0;
  let downloadSeq = 0;
  const releasedSessions: ComputeSession[] = [];
  const uploadedFiles = new Map<string, Buffer>();

  const makeCurrentWeight = (tag: string): Buffer =>
    makeMiniSafetensors(256, ((behavior.weightSeedByte ?? 0x5a) + downloadSeq) & 0xff, tag);

  const trainLog = Buffer.from('100/100 [00:05<00:00, 0.05s/it, loss: 0.0321]\n', 'utf8');
  let finalWeight = makeCurrentWeight('run-final');
  const provider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Offline P15 Mock Compute',
    supportsAccountBoundAcquire: true,
    getOverview: async () => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      activeAccountId: DEFAULT_ACCOUNT_ID,
      totalBalanceCu: 100,
      accounts: [{ id: DEFAULT_ACCOUNT_ID, label: 'Offline P15 Acc', active: true, balanceCu: 100 }],
      sessions: behavior.liveSessions ? structuredClone(behavior.liveSessions) : [],
      forwards: [],
    }),
    acquire: async (req: AcquireGpuRequest) => {
      const matched = req.reuseSession
        ? (behavior.liveSessions ?? []).find((s) => s.name === req.reuseSession)
        : undefined;
      const allocationAccount = req.reuseSession ? matched?.accountId : DEFAULT_ACCOUNT_ID;
      if (req.expectedAccountId && (req.expectedAccountId !== DEFAULT_ACCOUNT_ID || req.expectedAccountId !== allocationAccount)) {
        throw new Error('模拟分配账号与核准账号不匹配');
      }
      acquireCalls += 1;
      const hardware = matched?.hardware ?? req.hardware;
      const gpuName = matched?.gpuName ?? (hardware === 'G4' ? 'NVIDIA RTX PRO 6000' : `NVIDIA ${hardware}`);
      return {
        id: matched?.id ?? `sess-p15-${acquireCalls}`,
        name: req.reuseSession || `mock-gpu-${acquireCalls}`,
        providerId: 'mock.compute',
        hardware,
        gpuName,
        vramMib: hardware === 'G4' ? 98304 : (behavior.gpuVramMib ?? 23040),
        accountId: matched?.accountId ?? DEFAULT_ACCOUNT_ID,
        status: 'running',
        reused: Boolean(req.reuseSession),
      };
    },
    release: async (session) => {
      releaseCalls += 1;
      releasedSessions.push(structuredClone(session));
    },
    extend: async () => ({ ok: true }),
    exec: async (session, script, opts): Promise<ExecResult> => {
      if (behavior.onExec) {
        const custom = await behavior.onExec(session, script, opts);
        if (custom) return custom;
      }
      if (script.includes('nvidia-smi --query-gpu=memory.total')) {
        const vram = session.hardware === 'G4' ? 98304 : (behavior.gpuVramMib ?? 23040);
        return { ok: true, exitCode: 0, stdout: `${vram}\n`, stderr: '' };
      }
      if (script.includes('df -PB1') || script.includes('df -kP')) {
        return {
          ok: true,
          exitCode: 0,
          stdout: 'Filesystem 1B-blocks Used Available Use% Mounted on\n/dev/sda1 107374182400 10737418240 96636764160 10% /content\n',
          stderr: '',
        };
      }
      if (script.includes('NOVA_DELIVERY_INVENTORY:BEGIN')) {
        downloadSeq += 1;
        finalWeight = makeCurrentWeight('run-final');
        const runDir = script.match(/\bR='([^']+)'/)?.[1];
        if (!runDir) throw new Error('Mock production delivery must inventory the run log');
        return { ok: true, exitCode: 0, stdout: [
          'NOVA_DELIVERY_INVENTORY:BEGIN',
          'NOVA_DELIVERY_INVENTORY:FILE:weight:' + finalWeight.length + ':' + sha256Buf(finalWeight) + ':lora_final.safetensors',
          'NOVA_DELIVERY_INVENTORY:LOG:' + trainLog.length + ':' + sha256Buf(trainLog) + ':' + runDir + '/train.log',
          'NOVA_DELIVERY_INVENTORY:END',
        ].join('\n'), stderr: '' };
      }
      if (script.includes('NOVA_DRIVE_') || script.includes('drive.flush_and_unmount')) {
        const weightBuf = finalWeight;
        const hex = sha256Buf(weightBuf);
        if (behavior.driveFlushFail) {
          return {
            ok: true,
            exitCode: 0,
            stdout: [
              `NOVA_DRIVE_VERIFIED:${hex}:${weightBuf.length}:lora_final.safetensors`,
              'NOVA_DRIVE_WEIGHTS:lora_final.safetensors',
              'NOVA_DRIVE_FLUSH_FAILED:Transport endpoint is not connected',
              'NOVA_DRIVE_FLUSH_ABORTED',
            ].join('\n'),
            stderr: '',
          };
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: [
            `NOVA_DRIVE_VERIFIED:${hex}:${weightBuf.length}:lora_final.safetensors`,
            'NOVA_DRIVE_WEIGHTS:lora_final.safetensors',
            'NOVA_DRIVE_FLUSH_OK',
            'NOVA_DRIVE_SYNCED',
          ].join('\n'),
          stderr: '',
        };
      }
      if (script.includes('NOVA_POLL:')) {
        const chunk = '100/100 [00:05<00:00, 0.05s/it, loss: 0.0321]\n';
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
      if (script.includes('kill -TERM')) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    uploadFile: async (_session, localPath, remotePath) => {
      uploadedFiles.set(remotePath, fs.readFileSync(localPath));
    },
    downloadFile: async (_session, remotePath, localPath) => {
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      const bytes = remotePath.endsWith('/train.log') ? trainLog : remotePath.endsWith('/lora_final.safetensors') ? finalWeight : makeCurrentWeight('dl-file');
      fs.writeFileSync(localPath, bytes);
    },
    packAndUploadDir: async () => ({ fileCount: 2, archiveBytes: 4096 }),
    downloadAndExtractDir: async (_session, _remoteDir, localDir) => {
      downloadSeq += 1;
      fs.mkdirSync(localDir, { recursive: true });
      const weightBuf = makeCurrentWeight(`run-${downloadSeq}`);
      fs.writeFileSync(path.join(localDir, 'lora_final.safetensors'), weightBuf);
      fs.writeFileSync(path.join(localDir, 'train.log'), '100/100 [00:05<00:00, 0.05s/it, loss: 0.0321]\n', 'utf8');
      return { downloadedBytes: weightBuf.length + 46, fileCount: 2 };
    },
    mountStorage: async () => ({ ok: true, mountPath: '/content/drive' }),
    openPortForward: async (session, _r, localPort) => ({
      sessionName: session.name,
      localPort,
      remotePort: 8188,
      url: `http://127.0.0.1:${localPort}`,
    }),
    closePortForward: async () => undefined,
  };

  return {
    provider,
    get acquireCalls() { return acquireCalls; },
    get releaseCalls() { return releaseCalls; },
    releasedSessions,
    uploadedFiles,
    setBehavior: (patch) => { behavior = { ...behavior, ...patch }; },
    resetCounters: () => {
      acquireCalls = 0;
      releaseCalls = 0;
      releasedSessions.length = 0;
      uploadedFiles.clear();
    },
  };
}

interface RealP15WorldOptions {
  enableStorageCloud?: boolean;
  enableComfyUi?: boolean;
  enableWorkflowAutomation?: boolean;
  storageSettings?: Record<string, unknown>;
  computeBehavior?: MockComputeBehavior;
  emitInitialPluginChanged?: boolean;
}

interface RealP15World {
  rootDir: string;
  appDataRoot: string;
  outputRoot: string;
  datasetsRoot: string;
  registry: CapabilityRegistry;
  runs: RunOrchestratorPort;
  events: ScopedEventBus;
  emittedEvents: NovaEvent[];
  archiveCalls: ArchiveCallRecord[];
  compute: MockComputeHarness;
  activeDescriptors: PluginDescriptor[];
  datasetId: string;
  invokePlugin: <T = Record<string, unknown>>(
    pluginId: string,
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ) => Promise<RouteResponse<T>>;
  waitForRunTerminal: (runId: string, timeoutMs?: number) => Promise<RunRecord>;
  waitForCondition: (predicate: () => boolean | Promise<boolean>, timeoutMs?: number, label?: string) => Promise<void>;
  emitPluginChanged: (descriptors: PluginDescriptor[]) => void;
  setStorageSetting: (key: string, value: unknown) => void;
  cleanup: () => void;
}

async function createRealP15World(opts: RealP15WorldOptions = {}): Promise<RealP15World> {
  const {
    enableStorageCloud = false,
    enableComfyUi = false,
    enableWorkflowAutomation = false,
    storageSettings = {},
    computeBehavior,
    emitInitialPluginChanged = true,
  } = opts;

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const appDataRoot = path.join(rootDir, 'app-data');
  const outputRoot = path.join(appDataRoot, 'output');
  const datasetsRoot = path.join(appDataRoot, 'datasets');
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.mkdirSync(datasetsRoot, { recursive: true });

  const computeProviders = new Map<string, ComputeProvider>();
  const trainingEngines = new Map<string, TrainingEngine>();
  const datasetProviders = new Map<string, DatasetProvider>();
  const storageProviders = new Map<string, StorageCloudProvider>();
  const workflowPorts = new Map<string, WorkflowAutomationPort>();
  const trainingWorkloads = new Map<string, TrainingWorkloadPort>();
  const archiveCalls: ArchiveCallRecord[] = [];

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
      const spied: StorageCloudProvider = {
        ...p,
        archiveArtifacts: async (req) => {
          const result = await p.archiveArtifacts(req);
          archiveCalls.push({ req: structuredClone(req), result: structuredClone(result) });
          return result;
        },
      };
      storageProviders.set(p.id, spied);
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
    registerTrainingWorkload(port) {
      trainingWorkloads.set(port.id, port);
      return { dispose: () => { trainingWorkloads.delete(port.id); } };
    },
    getTrainingWorkload: (id) => (id ? trainingWorkloads.get(id) ?? null : Array.from(trainingWorkloads.values())[0] ?? null),
    listTrainingWorkloads: () => Array.from(trainingWorkloads.values()),
  };

  const listeners = new Map<NovaEvent['type'], Set<(ev: NovaEvent) => void>>();
  const emittedEvents: NovaEvent[] = [];
  const events: ScopedEventBus = {
    emit(ev) {
      emittedEvents.push(structuredClone(ev));
      for (const fn of Array.from(listeners.get(ev.type) ?? [])) fn(ev);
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
    listRuns: (filter) => {
      let items = Array.from(runMap.values()).sort((a, b) => b.startedAt - a.startedAt);
      if (filter?.kind) items = items.filter((r) => r.kind === filter.kind);
      if (filter?.pluginId) items = items.filter((r) => r.pluginId === filter.pluginId);
      if (typeof filter?.limit === 'number' && filter.limit > 0) items = items.slice(0, filter.limit);
      return items.map((r) => structuredClone(r));
    },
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
  const routesByPlugin = new Map<string, Map<string, PluginRouteDefinition>>();
  const pluginSettingsMap = new Map<string, Record<string, unknown>>();
  const coreSettings: Record<string, unknown> = { outputDir: outputRoot };

  const makePluginCtx = (
    manifest: PluginManifest,
    pluginRootDir: string,
    initialSettings: Record<string, unknown> = {},
  ): PluginContext => {
    const pluginDataDir = path.join(appDataRoot, 'plugins', manifest.id);
    fs.mkdirSync(pluginDataDir, { recursive: true });
    const pSettings: Record<string, unknown> = { ...initialSettings };
    pluginSettingsMap.set(manifest.id, pSettings);
    const pRoutes = new Map<string, PluginRouteDefinition>();
    routesByPlugin.set(manifest.id, pRoutes);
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
        getAll: () => ({ ...pSettings }),
        get: <T = unknown>(k: string, fb?: T): T => (k in pSettings ? (pSettings[k] as T) : (fb as T)),
        set: (k, v) => { pSettings[k] = v; },
        getCore: <T = unknown>(k: string, fb?: T): T => (k in coreSettings ? (coreSettings[k] as T) : (fb as T)),
      },
      registry,
      runs,
      subscriptions,
      registerRoute(route) {
        pRoutes.set(`${route.method} ${route.path}`, route);
        return { dispose: () => { pRoutes.delete(`${route.method} ${route.path}`); } };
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
  allDisposables.push(registry.registerComputeProvider(compute.provider));

  const activeDescriptors: PluginDescriptor[] = [];

  const ds = await loadRealSiblingPlugin('dataset-studio');
  await ds.plugin.activate(makePluginCtx(ds.manifest, ds.rootDir));
  activeDescriptors.push(makeActiveDescriptor(ds.manifest, ds.rootDir));

  const headless = await loadRealSiblingPlugin('engine-headless-lora');
  await headless.plugin.activate(makePluginCtx(headless.manifest, headless.rootDir));
  activeDescriptors.push(makeActiveDescriptor(headless.manifest, headless.rootDir));

  if (enableStorageCloud) {
    const sc = await loadRealSiblingPlugin('storage-cloud');
    await sc.plugin.activate(makePluginCtx(sc.manifest, sc.rootDir, storageSettings));
    activeDescriptors.push(makeActiveDescriptor(sc.manifest, sc.rootDir));
  }

  if (enableComfyUi) {
    const comfy = await loadRealSiblingPlugin('workload-comfyui');
    const createComfy = comfy.moduleExports.createComfyServerPlugin as ((deps?: Record<string, unknown>) => PluginServerModule) | undefined;
    const mod = typeof createComfy === 'function' ? createComfy({ probeLocal: async () => true, probeDelayMs: 0 }) : comfy.plugin;
    await mod.activate(makePluginCtx(comfy.manifest, comfy.rootDir));
    activeDescriptors.push(makeActiveDescriptor(comfy.manifest, comfy.rootDir));
  }

  const trainerManifest = JSON.parse(fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'nova.plugin.json'), 'utf8')) as PluginManifest;
  await trainerPlugin.activate(makePluginCtx(trainerManifest, TRAINER_PLUGIN_ROOT));
  activeDescriptors.push(makeActiveDescriptor(trainerManifest, TRAINER_PLUGIN_ROOT));

  if (enableWorkflowAutomation) {
    const wf = await loadRealSiblingPlugin('workflow-automation');
    const createWf = wf.moduleExports.createWorkflowPlugin as ((opts?: { disableInterval?: boolean }) => PluginServerModule) | undefined;
    const mod = typeof createWf === 'function' ? createWf({ disableInterval: true }) : wf.plugin;
    await mod.activate(makePluginCtx(wf.manifest, wf.rootDir));
    activeDescriptors.push(makeActiveDescriptor(wf.manifest, wf.rootDir));
  }

  if (emitInitialPluginChanged) {
    events.emit({ type: 'plugin.changed', plugins: structuredClone(activeDescriptors) });
  }

  // Create valid dataset on disk so P14 preflight passes cleanly
  const datasetId = 'p15_demo_ds';
  const dsDir = path.join(datasetsRoot, datasetId);
  fs.mkdirSync(dsDir, { recursive: true });
  fs.writeFileSync(path.join(dsDir, 'img01.png'), createValidPngBuffer(1024, 1024));
  fs.writeFileSync(path.join(dsDir, 'img01.txt'), 'nova_trigger, anime portrait', 'utf8');
  fs.writeFileSync(path.join(dsDir, 'img02.png'), createValidPngBuffer(1024, 1024));
  fs.writeFileSync(path.join(dsDir, 'img02.txt'), 'nova_trigger, full body', 'utf8');

  const invokePlugin = async <T = Record<string, unknown>>(
    pluginId: string,
    method: PluginRouteDefinition['method'],
    routePath: string,
    callOpts: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> } = {},
  ): Promise<RouteResponse<T>> => {
    const pRoutes = routesByPlugin.get(pluginId);
    const route = pRoutes?.get(`${method} ${routePath}`);
    if (!route) throw new Error(`Route not registered: ${pluginId} ${method} ${routePath}`);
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

  const waitForCondition = async (
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 8_000,
    label = 'condition',
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
  };

  const waitForRunTerminal = async (runId: string, timeoutMs = 8_000): Promise<RunRecord> => {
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
    outputRoot,
    datasetsRoot,
    registry,
    runs,
    events,
    emittedEvents,
    archiveCalls,
    compute,
    activeDescriptors,
    datasetId,
    invokePlugin,
    waitForRunTerminal,
    waitForCondition,
    emitPluginChanged: (descriptors) => {
      events.emit({ type: 'plugin.changed', plugins: structuredClone(descriptors) });
    },
    setStorageSetting: (key, value) => {
      const rec = pluginSettingsMap.get('nova.storage-cloud');
      if (rec) rec[key] = value;
    },
    cleanup,
  };
}

// SYNC_WITH_P35_23: adjust external archive config keys if delivery.ts uses different run.config field names
function buildBaseStartPayload(
  datasetId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    jobName: 'p15_lora_job',
    engineId: 'nova.engine-headless-lora',
    profileId: SAFE_PROFILE_ID,
    recipeId: SAFE_PROFILE_ID,
    datasetId,
    hardware: 'L4',
    steps: 100,
    saveEvery: 50,
    learningRate: 1e-4,
    loraRank: 16,
    resolution: 1024,
    batchSize: 1,
    gradAccum: 1,
    dtype: 'fp16',
    quantizeMode: 'none',
    disableSampling: true,
    enableSmokeTest: false,
    useDrive: false,
    autoStopOnFinish: true,
    ...overrides,
  };
}

describe('P15 交付事件联调、可恢复重试、hasComfyUi 安全感知与可选插件平滑降级', () => {
  it('GET /catalog 安全感知 hasComfyUi（plugin.changed 启停切换、无跨插件 import、零误报）', async () => {
    const catalogSrc = fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'src', 'catalogRoutes.ts'), 'utf8');
    expect(catalogSrc).not.toMatch(/from\s+['"][^'"]*(?:workload-comfyui|storage-cloud|workflow-automation)/);
    expect(catalogSrc).not.toMatch(/import\s*\([^)]*(?:workload-comfyui|storage-cloud|workflow-automation)/);

    const world = await createRealP15World({
      enableStorageCloud: false,
      enableComfyUi: false,
      enableWorkflowAutomation: false,
      emitInitialPluginChanged: false,
    });

    // Even with an active training run or stopped comfyui run, hasComfyUi must stay false
    world.runs.createRun({
      id: 'train-active-1', pluginId: 'nova.trainer-studio', kind: 'train', title: 'train',
      status: 'running', providerId: 'mock.compute', session: null, config: {}, metrics: {}, autoStop: false,
    });
    world.runs.createRun({
      id: 'comfy-old-1', pluginId: 'nova.workload-comfyui', kind: 'comfyui', title: 'old comfy',
      status: 'stopped', providerId: 'mock.compute', session: null, config: {}, metrics: {}, autoStop: false,
    });
    const cat0 = await world.invokePlugin<CatalogBody>('nova.trainer-studio', 'GET', '/catalog');
    expect(cat0.status).toBe(200);
    expect(cat0.body.hasComfyUi).toBe(false);

    // Fallback without plugin.changed: comfyui.ready marks hasComfyUi = true
    world.events.emit({ type: 'comfyui.ready', runId: 'comfy-live-1', localUrl: 'http://127.0.0.1:8188', sessionName: 's1' });
    const catReady = await world.invokePlugin<CatalogBody>('nova.trainer-studio', 'GET', '/catalog');
    expect(catReady.body.hasComfyUi).toBe(true);

    // Authoritative plugin.changed disable immediately flips back to false
    const comfyManifest = JSON.parse(
      fs.readFileSync(path.join(WORKSPACE_PLUGINS_ROOT, 'workload-comfyui', 'nova.plugin.json'), 'utf8'),
    ) as PluginManifest;
    world.emitPluginChanged([
      ...world.activeDescriptors,
      makeActiveDescriptor(comfyManifest, path.join(WORKSPACE_PLUGINS_ROOT, 'workload-comfyui'), 'disabled'),
    ]);
    const catDisabled = await world.invokePlugin<CatalogBody>('nova.trainer-studio', 'GET', '/catalog');
    expect(catDisabled.body.hasComfyUi).toBe(false);

    // Re-enabling via plugin.changed flips hasComfyUi back to true
    world.emitPluginChanged([
      ...world.activeDescriptors,
      makeActiveDescriptor(comfyManifest, path.join(WORKSPACE_PLUGINS_ROOT, 'workload-comfyui'), 'active'),
    ]);
    const catEnabled = await world.invokePlugin<CatalogBody>('nova.trainer-studio', 'GET', '/catalog');
    expect(catEnabled.body.hasComfyUi).toBe(true);
  });

  it('[a] 归档最后必需目标失败 -> 0 交付事件 0 停卡 -> POST /runs/:id/retry-delivery 仅补失败目标（已成功目标 0 复写、事件严格 === 1）-> 二次重试幂等', async () => {
    const prevDisableOsOpen = process.env.NOVA_DISABLE_OS_OPEN;
    process.env.NOVA_DISABLE_OS_OPEN = '1';
    try {
      const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}ext-`));
      activeCleanups.push(() => fs.rmSync(externalRoot, { recursive: true, force: true }));
      const comfyLoraDir = path.join(externalRoot, 'comfy-loras');
      const unmountedCloudRoot = path.join(externalRoot, 'cloud-archive-unmounted');
      // Intentionally DO NOT mkdir unmountedCloudRoot so storage-cloud fails ONLY on cloudDriveSubdir (last target)

      const world = await createRealP15World({
        enableStorageCloud: true,
        enableComfyUi: true,
        enableWorkflowAutomation: false,
        storageSettings: { cloudArchiveRootDir: unmountedCloudRoot, comfyLoraDir },
      });

      const startRes = await world.invokePlugin<{ ok: boolean; run: RunRecord }>('nova.trainer-studio', 'POST', '/start', {
        body: buildBaseStartPayload(world.datasetId, {
          jobName: 'p15_retry_job',
          autoStopOnFinish: true,
          extraConfig: {
            comfyLoraDir,
            cloudDriveSubdir: 'loras/p15',
            archiveTargets: { comfyLoraDir, cloudDriveSubdir: 'loras/p15' },
          },
        }),
      });
      expect(startRes.status, JSON.stringify(startRes.body)).toBe(200);
      const runId = startRes.body.run.id;
      const afterFailRun = await world.waitForRunTerminal(runId);

      // Fault proof FIRST: local & comfy_lora succeeded, last target (cloud_drive) failed
      const dsFail = extractDeliveryState(afterFailRun);
      expect(dsFail?.deliveryVerified).toBe(true);
      expect(dsFail?.archivedAllRequiredTargets).toBe(false);
      expect(dsFail?.retryable).toBe(true);
      expect(dsFail?.deliveredEventEmitted).toBe(false);
      expect(dsFail?.completedTargets).toContain('local');
      expect(dsFail?.completedTargets).toContain('comfy_lora');
      expect(dsFail?.failedTargets?.some((f) => f.target === 'cloud_drive')).toBe(true);

      // Zero delivered events, zero GPU release
      const deliveredBeforeRetry = world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered');
      expect(deliveredBeforeRetry.length).toBe(0);
      expect(world.compute.releaseCalls).toBe(0);

      // Verify local manifest exists & no staging leftovers; capture comfy_lora file stat before retry
      const localOutDir = afterFailRun.metrics.localOutputPath!;
      expect(localOutDir && fs.existsSync(path.join(localOutDir, 'run_manifest.json'))).toBe(true);
      const localNames = fs.readdirSync(localOutDir);
      expect(localNames.some((n) => n.endsWith('.tmp') || n.startsWith('.nova-archive-stage-'))).toBe(false);

      const comfyDest = world.archiveCalls
        .flatMap((c) => c.result.destinations)
        .find((d) => d.target === 'comfyLoraDir');
      expect(comfyDest).toBeDefined();
      const comfyWeightPath = path.join(comfyDest!.path, 'lora_final.safetensors');
      expect(fs.existsSync(comfyWeightPath)).toBe(true);
      const fixedTime = new Date(Date.now() - 60_000);
      fs.utimesSync(comfyWeightPath, fixedTime, fixedTime);
      const comfyMtimeBeforeRetry = fs.statSync(comfyWeightPath).mtimeMs;
      const comfyBytesBeforeRetry = fs.readFileSync(comfyWeightPath);

      // Mount cloud archive root & call REAL POST /runs/:id/retry-delivery
      fs.mkdirSync(unmountedCloudRoot, { recursive: true });
      const archiveCountBeforeRetry = world.archiveCalls.length;
      const retry1 = await world.invokePlugin<{
        ok: boolean;
        alreadyDelivered?: boolean;
        retriedTargets?: string[];
        deliveryState?: RunDeliveryStateLike;
        run?: RunRecord;
      }>(
        'nova.trainer-studio',
        'POST',
        '/runs/:id/retry-delivery',
        { params: { id: runId }, body: {} },
      );
      expect(retry1.status).toBe(200);
      expect(retry1.body.ok).toBe(true);
      expect(retry1.body.alreadyDelivered).toBe(false);
      expect(retry1.body.retriedTargets).toEqual(['cloud_drive']);

      // Already-succeeded comfy_lora MUST NOT be re-passed or overwritten!
      const retryCalls = world.archiveCalls.slice(archiveCountBeforeRetry);
      expect(retryCalls).toHaveLength(1);
      expect(retryCalls.some((c) => c.req.targets.comfyLoraDir !== undefined)).toBe(false);
      expect(retryCalls[0]!.req.targets.cloudDriveSubdir).toBe('loras/p15');
      expect(fs.statSync(comfyWeightPath).mtimeMs).toBe(comfyMtimeBeforeRetry);
      expect(fs.readFileSync(comfyWeightPath).equals(comfyBytesBeforeRetry)).toBe(true);

      // Cloud drive target now written with identical weight bytes
      const cloudDest = retryCalls[0]!.result.destinations.find((d) => d.target === 'cloudDriveSubdir');
      expect(cloudDest).toBeDefined();
      const cloudWeightPath = path.join(cloudDest!.path, 'lora_final.safetensors');
      expect(fs.existsSync(cloudWeightPath)).toBe(true);
      expect(fs.readFileSync(cloudWeightPath).equals(comfyBytesBeforeRetry)).toBe(true);

      // Run transitioned to completed & train.artifact.delivered strictly === 1
      const afterRetry1 = world.runs.getRun(runId)!;
      expect(afterRetry1.status).toBe('completed');
      const dsAfter1 = extractDeliveryState(afterRetry1);
      expect(dsAfter1?.archivedAllRequiredTargets).toBe(true);
      expect(dsAfter1?.failedTargets ?? []).toHaveLength(0);
      expect(dsAfter1?.deliveredEventEmitted).toBe(true);
      expect(dsAfter1?.comfyImported).toBe(true);
      const deliveredAfterRetry1 = world.emittedEvents.filter(
        (e): e is Extract<NovaEvent, { type: 'train.artifact.delivered' }> => e.type === 'train.artifact.delivered',
      );
      expect(deliveredAfterRetry1).toHaveLength(1);
      expect(deliveredAfterRetry1[0]!.comfyImported).toBe(true);

      // Second retry -> strictly idempotent: 0 extra writes, delivered events still === 1
      const archiveCountAfterRetry1 = world.archiveCalls.length;
      const retry2 = await world.invokePlugin<{ ok: boolean; alreadyDelivered?: boolean; retriedTargets?: string[] }>(
        'nova.trainer-studio',
        'POST',
        '/runs/:id/retry-delivery',
        { params: { id: runId }, body: {} },
      );
      expect(retry2.status).toBe(200);
      expect(retry2.body.ok).toBe(true);
      expect(retry2.body.alreadyDelivered).toBe(true);
      expect(retry2.body.retriedTargets).toEqual([]);
      expect(world.archiveCalls.length).toBe(archiveCountAfterRetry1);
      expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(1);

      // Verify POST /runs/:id/open-folder works cleanly in offline test mode (never spawns explorer)
      const openDry = await world.invokePlugin<{ ok: boolean; runId: string; path: string; opened: boolean; mode: string }>(
        'nova.trainer-studio',
        'POST',
        '/runs/:id/open-folder',
        { params: { id: runId }, body: { dryRun: true } },
      );
      expect(openDry.status).toBe(200);
      expect(openDry.body.ok).toBe(true);
      expect(openDry.body.runId).toBe(runId);
      expect(openDry.body.opened).toBe(false);
      expect(openDry.body.mode).toBe('dry_run');
      expect(path.resolve(openDry.body.path)).toBe(path.resolve(localOutDir));

      const openDisabled = await world.invokePlugin<{ ok: boolean; runId: string; path: string; opened: boolean; mode: string }>(
        'nova.trainer-studio',
        'POST',
        '/runs/:id/open-folder',
        { params: { id: runId }, body: {} },
      );
      expect(openDisabled.status).toBe(200);
      expect(openDisabled.body.opened).toBe(false);
      expect(openDisabled.body.mode).toBe('disabled');
    } finally {
      if (prevDisableOsOpen === undefined) delete process.env.NOVA_DISABLE_OS_OPEN;
      else process.env.NOVA_DISABLE_OS_OPEN = prevDisableOsOpen;
    }
  });

  it('[b] Drive 刷新失败（flushFailed=true）-> 不发 train.artifact.delivered、不自动停卡（releaseCalls === 0），修复后重试补齐', async () => {
    const world = await createRealP15World({
      enableStorageCloud: false,
      enableComfyUi: true,
      enableWorkflowAutomation: false,
      computeBehavior: { driveFlushFail: true },
    });

    const startRes = await world.invokePlugin<{ ok: boolean; run: RunRecord }>('nova.trainer-studio', 'POST', '/start', {
      body: buildBaseStartPayload(world.datasetId, {
        jobName: 'p15_drive_flush_fail',
        useDrive: true,
        driveSubdir: 'ai-toolkit',
        autoStopOnFinish: true,
      }),
    });
    expect(startRes.status, JSON.stringify(startRes.body)).toBe(200);
    const runId = startRes.body.run.id;
    const finished = await world.waitForRunTerminal(runId);

    // Fault proof FIRST: flushFailed=true -> zero delivered events, zero GPU release
    const ds = extractDeliveryState(finished);
    expect(ds?.deliveryVerified).toBe(true);
    expect(ds?.archivedAllRequiredTargets).toBe(false);
    expect(ds?.completedTargets).toContain('local');
    expect(ds?.failedTargets?.some((f) => f.target === 'remote_drive')).toBe(true);
    expect(ds?.deliveredEventEmitted).toBe(false);
    expect(ds?.retryable).toBe(true);
    expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(0);
    expect(world.compute.releaseCalls).toBe(0);
    expect(finished.metrics.autoStopped).not.toBe(true);

    // Because cloud session was preserved, retrying after Drive recovers completes delivery strictly once
    world.compute.setBehavior({ driveFlushFail: false });
    const retryDrive = await world.invokePlugin<{ ok: boolean; retriedTargets?: string[]; alreadyDelivered?: boolean }>(
      'nova.trainer-studio',
      'POST',
      '/runs/:id/retry-delivery',
      { params: { id: runId }, body: {} },
    );
    expect(retryDrive.status).toBe(200);
    expect(retryDrive.body.ok).toBe(true);
    expect(retryDrive.body.retriedTargets).toEqual(['remote_drive']);
    expect(world.runs.getRun(runId)?.status).toBe('completed');
    expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(1);
  });

  it('[c] 全插件开启联动：train.artifact.delivered 被 workload-comfyui 缓存（relPath 兼容 normalizeDeliveredLoraRelPath 且 /sync-lora 可上传）且 workflow-automation 自动推进下一队列', async () => {
    const world = await createRealP15World({
      enableStorageCloud: true,
      enableComfyUi: true,
      enableWorkflowAutomation: true,
    });

    const cat = await world.invokePlugin<CatalogBody>('nova.trainer-studio', 'GET', '/catalog');
    expect(cat.body.hasStorageCloud).toBe(true);
    expect(cat.body.hasComfyUi).toBe(true);
    expect(cat.body.hasWorkflowAutomation).toBe(true);
    expect(cat.body.hasDatasetProvider).toBe(true);

    // Enqueue 2 sequential jobs via REAL workflow-automation POST /queue
    const q1 = await world.invokePlugin<{ ok: boolean; queueId: string }>('nova.workflow-automation', 'POST', '/queue', {
      body: {
        kind: 'train_single',
        title: 'P15 全插件队列任务 1',
        payload: buildBaseStartPayload(world.datasetId, { jobName: 'p15_chain_1' }),
      },
    });
    expect(q1.status).toBe(200);
    expect(q1.body.ok).toBe(true);

    const q2 = await world.invokePlugin<{ ok: boolean; queueId: string }>('nova.workflow-automation', 'POST', '/queue', {
      body: {
        kind: 'train_single',
        title: 'P15 全插件队列任务 2',
        payload: buildBaseStartPayload(world.datasetId, { jobName: 'p15_chain_2' }),
      },
    });
    expect(q2.status).toBe(200);
    expect(q2.body.ok).toBe(true);

    // Wait for workflow-automation to complete Job 1 AND advance to complete Job 2
    await world.waitForCondition(async () => {
      const qState = await world.invokePlugin<{ counts: { completed: number; queued: number; running: number } }>(
        'nova.workflow-automation',
        'GET',
        '/queue',
      );
      return qState.body.counts.completed === 2 && qState.body.counts.queued === 0 && qState.body.counts.running === 0;
    }, 10_000, 'workflow-automation advancing both queued jobs to completed');

    const deliveredEvents = world.emittedEvents.filter(
      (e): e is Extract<NovaEvent, { type: 'train.artifact.delivered' }> => e.type === 'train.artifact.delivered',
    );
    expect(deliveredEvents).toHaveLength(2);
    expect(new Set(deliveredEvents.map((e) => e.runId)).size).toBe(2);

    // Verify workload-comfyui cached BOTH delivered LoRAs via normalizeDeliveredLoraRelPath
    const comfyMeta = await world.invokePlugin<{
      recentTrainedLoras: Array<{ runId: string; jobName: string; relPath: string; fileName: string; comfyImported: boolean }>;
    }>('nova.workload-comfyui', 'GET', '/meta');
    expect(comfyMeta.status).toBe(200);
    expect(comfyMeta.body.recentTrainedLoras.length).toBeGreaterThanOrEqual(2);

    for (const item of comfyMeta.body.recentTrainedLoras.slice(0, 2)) {
      expect(item.relPath.endsWith('.safetensors')).toBe(true);
      expect(path.isAbsolute(item.relPath)).toBe(false);
      expect(item.relPath).not.toContain('\\');
      expect(item.relPath).not.toContain('..');
      const diskPath = path.join(world.outputRoot, ...item.relPath.split('/'));
      expect(fs.existsSync(diskPath)).toBe(true);
    }

    // Prove the cached relPath actually works end-to-end with workload-comfyui POST /sync-lora!
    const targetRelPath = comfyMeta.body.recentTrainedLoras[0]!.relPath;
    world.runs.createRun({
      id: 'comfy-live-sync-1',
      pluginId: 'nova.workload-comfyui',
      kind: 'comfyui',
      title: 'ComfyUI Live',
      status: 'running',
      providerId: 'mock.compute',
      session: {
        id: 'comfy-sess-1', name: 'comfy-gpu-1', providerId: 'mock.compute',
        hardware: 'L4', status: 'running', reused: false, accountId: DEFAULT_ACCOUNT_ID,
      },
      config: {},
      metrics: { localPort: 8188 },
      autoStop: false,
    });
    const syncRes = await world.invokePlugin<{ ok: boolean; loraFiles: number; uploaded: Array<{ relPath: string; remotePath: string }> }>(
      'nova.workload-comfyui',
      'POST',
      '/sync-lora',
      { body: { runId: 'comfy-live-sync-1', loras: [targetRelPath] } },
    );
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.ok).toBe(true);
    expect(syncRes.body.loraFiles).toBe(1);
    expect(syncRes.body.uploaded[0]?.relPath).toBe(targetRelPath);
    expect(world.compute.uploadedFiles.has(syncRes.body.uploaded[0]!.remotePath)).toBe(true);
  });

  it('[d] 可选插件平滑降级矩阵（缺 storage-cloud / 缺 workload-comfyui / 缺 workflow-automation / 三者全缺 + G4 与复用卡 0 释放）', async () => {
    const topologies: Array<{
      name: string;
      enableStorageCloud: boolean;
      enableComfyUi: boolean;
      enableWorkflowAutomation: boolean;
    }> = [
      { name: 'missing-storage-cloud', enableStorageCloud: false, enableComfyUi: true, enableWorkflowAutomation: true },
      { name: 'missing-workload-comfyui', enableStorageCloud: true, enableComfyUi: false, enableWorkflowAutomation: true },
      { name: 'missing-workflow-automation', enableStorageCloud: true, enableComfyUi: true, enableWorkflowAutomation: false },
      { name: 'missing-all-three', enableStorageCloud: false, enableComfyUi: false, enableWorkflowAutomation: false },
    ];

    for (const topo of topologies) {
      const world = await createRealP15World({
        enableStorageCloud: topo.enableStorageCloud,
        enableComfyUi: topo.enableComfyUi,
        enableWorkflowAutomation: topo.enableWorkflowAutomation,
      });

      const cat = await world.invokePlugin<CatalogBody>('nova.trainer-studio', 'GET', '/catalog');
      expect(cat.body.hasStorageCloud, topo.name).toBe(topo.enableStorageCloud);
      expect(cat.body.hasComfyUi, topo.name).toBe(topo.enableComfyUi);
      expect(cat.body.hasWorkflowAutomation, topo.name).toBe(topo.enableWorkflowAutomation);

      // L4 fresh card -> smooth local delivery + safe auto-stop (releaseCalls === 1)
      const startL4 = await world.invokePlugin<{ ok: boolean; run: RunRecord }>('nova.trainer-studio', 'POST', '/start', {
        body: buildBaseStartPayload(world.datasetId, { jobName: `deg_${topo.name}_l4`, autoStopOnFinish: true }),
      });
      expect(startL4.status, `${topo.name}: ${JSON.stringify(startL4.body)}`).toBe(200);
      const doneL4 = await world.waitForRunTerminal(startL4.body.run.id);
      expect(doneL4.status, topo.name).toBe('completed');
      const dsL4 = extractDeliveryState(doneL4);
      expect(dsL4?.deliveryVerified, topo.name).toBe(true);
      expect(dsL4?.archivedAllRequiredTargets, topo.name).toBe(true);
      expect(dsL4?.manifestPath && fs.existsSync(dsL4.manifestPath), topo.name).toBe(true);
      expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered'), topo.name).toHaveLength(1);
      expect(world.compute.releaseCalls, topo.name).toBe(1);

      if (topo.enableComfyUi) {
        const meta = await world.invokePlugin<{ recentTrainedLoras: Array<{ relPath: string }> }>(
          'nova.workload-comfyui',
          'GET',
          '/meta',
        );
        expect(meta.body.recentTrainedLoras.length, topo.name).toBeGreaterThanOrEqual(1);
      }

      // On all-three-missing topology, also prove G4 & reused sessions keep releaseCalls === 0
      if (!topo.enableStorageCloud && !topo.enableComfyUi && !topo.enableWorkflowAutomation) {
        world.compute.resetCounters();
        world.emittedEvents.length = 0;
        const startG4 = await world.invokePlugin<{ ok: boolean; run: RunRecord }>('nova.trainer-studio', 'POST', '/start', {
          body: buildBaseStartPayload(world.datasetId, {
            jobName: 'deg_all_missing_g4',
            hardware: 'G4',
            autoStopOnFinish: true,
          }),
        });
        expect(startG4.status).toBe(200);
        const doneG4 = await world.waitForRunTerminal(startG4.body.run.id);
        expect(doneG4.status).toBe('completed');
        expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(1);
        expect(world.compute.releaseCalls).toBe(0);

        world.compute.resetCounters();
        world.emittedEvents.length = 0;
        world.compute.setBehavior({
          liveSessions: [{
            id: 'reused-l4-id', name: 'reused-l4-sess', providerId: 'mock.compute',
            hardware: 'L4', gpuName: 'NVIDIA L4', vramMib: 23040,
            accountId: DEFAULT_ACCOUNT_ID, status: 'running', reused: true,
          }],
        });
        const startReused = await world.invokePlugin<{ ok: boolean; run: RunRecord }>('nova.trainer-studio', 'POST', '/start', {
          body: buildBaseStartPayload(world.datasetId, {
            jobName: 'deg_all_missing_reused',
            hardware: 'L4',
            reuseSession: 'reused-l4-sess',
            autoStopOnFinish: true,
          }),
        });
        expect(startReused.status).toBe(200);
        const doneReused = await world.waitForRunTerminal(startReused.body.run.id);
        expect(doneReused.status).toBe('completed');
        expect(world.emittedEvents.filter((e) => e.type === 'train.artifact.delivered')).toHaveLength(1);
        expect(world.compute.releaseCalls).toBe(0);
      }

      world.cleanup();
    }
  });
});
