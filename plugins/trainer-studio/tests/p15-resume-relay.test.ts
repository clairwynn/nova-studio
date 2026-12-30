import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  ComputeOverview,
  ComputeProvider,
  ComputeSession,
  DatasetProvider,
  Disposable,
  StelaxisEvent,
  PluginContext,
  PluginHttpRequest,
  PluginHttpResponse,
  PluginManifest,
  PluginRouteDefinition,
  PluginServerModule,
  RunEventRecord,
  RunRecord,
  TrainingEngine,
  TrainingWorkloadPort,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateResumeCheckpointFile } from '../src/artifactPolicy.js';
import {
  CHECKPOINT_OUTPUT_DIR_NAME,
  CHECKPOINT_STAGE_DIR_NAME,
  createCheckpointSyncQueue,
  REMOTE_CKPT_META_PREFIX,
  type SyncedCheckpointRecord,
} from '../src/checkpointSync.js';
import type { ActiveRunControl } from '../src/monitor.js';
import { uploadResumeIfNeeded } from '../src/trainLaunchHelpers.js';
import { createTrainStartController } from '../src/trainRunner.js';
import { StartTrainPayloadSchema } from '../src/requestSchemas.js';
import {
  buildResumeStartPayload,
  classifyRunFailure,
  MAX_AUTO_RELAYS,
  triggerDisconnectRecovery,
  verifyApprovedRelayCheckpoint, verifyLastSyncedCheckpointOnDisk,
} from '../src/resumeSpec.js';

const TRAINER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_ROOT, '..');
const WORKFLOW_ROOT = path.join(WORKSPACE_PLUGINS_ROOT, 'workflow-automation');

interface WorkflowPluginFactoryModule {
  createWorkflowPlugin: (opts?: { disableInterval?: boolean; now?: () => number }) => PluginServerModule;
}

interface WorkflowQueueSchemaModule {
  extractCheckpointFromRun: (run: RunRecord) => string | null;
}

interface WorkflowQueueItemView {
  id: string;
  kind: string;
  title: string;
  status: string;
  relayCount: number;
  maxAutoRelays: number;
  latestCheckpointPath: string | null;
  activeRunId: string | null;
  runHistoryIds: string[];
  lastError: string | null;
  payload: Record<string, unknown>;
}

interface WorkflowStateView {
  paused: boolean;
  items: WorkflowQueueItemView[];
}

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p15-relay-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeMiniSafetensors(tag: string, dataBytes = 32, fillByte = 7): Buffer {
  const headerObj = {
    'lora_down.weight': { dtype: 'F32', shape: [dataBytes / 4], data_offsets: [0, dataBytes] },
    __metadata__: { tag },
  };
  let headerStr = JSON.stringify(headerObj);
  headerStr = headerStr.padEnd(Math.ceil(headerStr.length / 8) * 8, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  return Buffer.concat([lenBuf, headerBuf, Buffer.alloc(dataBytes, fillByte)]);
}

function sha256Of(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function loadWorkflowModules(): Promise<{
  createWorkflowPlugin: WorkflowPluginFactoryModule['createWorkflowPlugin'];
  extractCheckpointFromRun: WorkflowQueueSchemaModule['extractCheckpointFromRun'];
  manifest: PluginManifest;
}> {
  const manifest = JSON.parse(fs.readFileSync(path.join(WORKFLOW_ROOT, 'stelaxis.plugin.json'), 'utf8')) as PluginManifest;
  const serverMod = (await import(pathToFileURL(path.join(WORKFLOW_ROOT, 'src', 'server.ts')).href)) as WorkflowPluginFactoryModule;
  const schemaMod = (await import(pathToFileURL(path.join(WORKFLOW_ROOT, 'src', 'queueSchema.ts')).href)) as WorkflowQueueSchemaModule;
  return {
    createWorkflowPlugin: serverMod.createWorkflowPlugin,
    extractCheckpointFromRun: schemaMod.extractCheckpointFromRun,
    manifest,
  };
}

function makeMockEngine(): TrainingEngine {
  return {
    id: 'stelaxis.engine-mock',
    displayName: 'Mock Engine',
    description: 'Offline relay test engine',
    getVersionInfo: async () => ({ pinnedRef: 'test-ref', mode: 'pinned' }),
    listRecipes: async () => [
      {
        schemaVersion: 1,
        id: 'mock-profile',
        name: 'Mock Profile',
        engineId: 'stelaxis.engine-mock',
        modelArch: 'custom',
        description: '',
        minVramGb: 12,
        recommendedGpu: 'L4',
        estimatedSecPerStepL4: 1,
        warnings: [],
        advancedFields: [],
        defaultConfig: { steps: 500, learningRate: 1e-4, loraRank: 16, resolution: 512, batchSize: 1, gradAccum: 1, saveEvery: 200 },
        isBuiltin: true,
      },
    ],
    importRecipe: async (r) => r,
    buildInstallScript: () => '',
    buildJobFiles: () => [],
    buildLaunchScript: () => '',
    parseLogLine: () => null,
  };
}

function makeHealthyOverview(): ComputeOverview {
  return {
    providerId: 'stelaxis.compute-mock',
    connected: true,
    canMutate: true,
    activeAccountId: 'acct-a',
    accounts: [{ id: 'acct-a', label: 'A', active: true, balanceCu: 100 }],
    sessions: [],
    forwards: [],
    totalBalanceCu: 100,
  };
}

function makeSession(): ComputeSession {
  return {
    id: 'sess-1',
    name: 'gpu-1',
    providerId: 'stelaxis.compute-mock',
    accountId: 'acct-a',
    hardware: 'L4',
    status: 'running',
    reused: false,
    estimatedSpendCu: 0,
  };
}

function makeActiveControl(runId: string, localOutputDir: string): ActiveRunControl {
  return {
    runId,
    abort: new AbortController(),
    cancelled: false,
    stopSessionRequested: false,
    remoteOutputDir: `/content/runs/${runId}/output`,
    localOutputDir,
  };
}

interface IntegratedRig {
  ctx: PluginContext;
  trainerCtx: PluginContext;
  runs: Map<string, RunRecord>;
  events: StelaxisEvent[];
  dispatchedPayloads: Array<{ payload: Record<string, unknown>; idempotencyKey?: string; runId: string }>;
  datasetDir: string;
  setWorkflowActive: (active: boolean) => void;
  invokeWorkflow: (method: string, routePath: string, body?: unknown, params?: Record<string, string>) => Promise<PluginHttpResponse>;
  getWorkflowState: () => Promise<WorkflowStateView>;
  createStandaloneRun: (id: string, localOutputDir: string, extraConfig?: Record<string, unknown>) => RunRecord;
  emitRunFailed: (runId: string, metricsPatch?: Record<string, unknown>) => Promise<void>;
  emitRunStopped: (runId: string, message?: string) => Promise<void>;
  disposeAll: () => Promise<void>;
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
}

async function createIntegratedRig(opts: {
  enableWorkflow?: boolean;
  startClock?: number;
  workflowSettings?: Record<string, unknown>;
} = {}): Promise<IntegratedRig> {
  const rootDir = makeTmpDir();
  const wfDataDir = path.join(rootDir, 'wf-data');
  const datasetDir = path.join(rootDir, 'dataset');
  fs.mkdirSync(wfDataDir, { recursive: true });
  fs.mkdirSync(datasetDir, { recursive: true });
  fs.writeFileSync(path.join(datasetDir, 'caption.txt'), 'trigger', 'utf8');

  const wfMods = await loadWorkflowModules();
  let clock = opts.startClock ?? 1_700_000_000_000;
  const now = (): number => {
    clock += 10;
    return clock;
  };

  const events: StelaxisEvent[] = [];
  const listeners = new Map<string, Set<(ev: StelaxisEvent) => void>>();
  const wfRoutes = new Map<string, PluginRouteDefinition>();
  const runs = new Map<string, RunRecord>();
  const subscriptions: Disposable[] = [];
  const settingsMap = new Map<string, unknown>(
    Object.entries({
      webhookUrl: '',
      webhookSecret: '',
      webhookFormat: 'auto',
      maxTotalCuBudget: 500,
      minBalanceCu: 5,
      defaultAutoRelay: false,
      ...(opts.workflowSettings ?? {}),
    }),
  );

  const track = (d: Disposable): Disposable => {
    subscriptions.push(d);
    return d;
  };

  const engines: TrainingEngine[] = [makeMockEngine()];
  const computeProviders: ComputeProvider[] = [
    {
      id: 'stelaxis.compute-mock',
      displayName: 'Mock Compute',
      supportsAccountBoundAcquire: true,
      getOverview: async () => makeHealthyOverview(),
      acquire: async (request) => {
        const session = makeSession();
        if (request.expectedAccountId !== undefined && request.expectedAccountId !== session.accountId) {
          throw new Error('核准账号与离线算力替身的活跃账号不一致');
        }
        return session;
      },
      release: async () => {},
      extend: async () => ({ ok: true }),
      exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
      uploadFile: async () => {},
      downloadFile: async () => {},
      openPortForward: async () => { throw new Error('unused'); },
      closePortForward: async () => {},
    },
  ];
  const datasetRecord = {
    id: 'ds-1',
    name: 'demo-ds',
    localPath: datasetDir,
    importMode: 'folder' as const,
    fileCount: 1,
    totalBytes: 7,
    createdAt: 1_000,
  };
  const datasetProviders: DatasetProvider[] = [
    {
      id: 'stelaxis.dataset-mock',
      listDatasets: async () => [datasetRecord],
      getDataset: async (id) => (id === 'ds-1' ? datasetRecord : null),
    },
  ];

  let workflowPort: WorkflowAutomationPort | null = null;
  let workflowEnabled = opts.enableWorkflow !== false;
  const dispatchedPayloads: Array<{ payload: Record<string, unknown>; idempotencyKey?: string; runId: string }> = [];
  let seq = 0;
  let runSeq = 0;

  const deliverEvent = (ev: StelaxisEvent) => {
    events.push(ev);
    return Array.from(listeners.get(ev.type) ?? [], (fn) => fn(ev));
  };
  const emitEvent = (ev: StelaxisEvent): void => { deliverEvent(ev); };

  const runsPort: PluginContext['runs'] = {
    createRun(input) {
      const ts = now();
      const rec: RunRecord = { ...input, logOffset: 0, startedAt: ts, updatedAt: ts, finishedAt: null };
      runs.set(rec.id, structuredClone(rec));
      return structuredClone(rec);
    },
    getRun: (id) => (runs.has(id) ? structuredClone(runs.get(id)!) : null),
    listRuns: (filter) => {
      let list = Array.from(runs.values()).map((r) => structuredClone(r));
      if (filter?.kind) list = list.filter((r) => r.kind === filter.kind);
      if (filter?.pluginId) list = list.filter((r) => r.pluginId === filter.pluginId);
      if (filter?.limit) list = list.slice(0, filter.limit);
      return list;
    },
    updateRun(id, patch) {
      const cur = runs.get(id);
      if (!cur) return null;
      const ts = now();
      const next: RunRecord = {
        ...cur,
        ...patch,
        metrics: patch.metrics ? { ...cur.metrics, ...patch.metrics } : cur.metrics,
        updatedAt: ts,
      };
      if (patch.status && ['completed', 'stopped', 'failed'].includes(patch.status) && next.finishedAt === null) {
        next.finishedAt = ts;
      }
      runs.set(id, next);
      return structuredClone(next);
    },
    appendLog(runId, level, message, metric): RunEventRecord {
      seq += 1;
      return { id: seq, runId, seq, level, message, step: metric?.step ?? null, loss: metric?.loss ?? null, createdAt: now() };
    },
    listLogs: () => [],
    acquireGlobalGrabLock: () => track({ dispose: () => {} }),
    registerReattachHandler: () => track({ dispose: () => {} }),
  };

  const trainingWorkload: TrainingWorkloadPort = {
    id: 'stelaxis.trainer-studio',
    verifyRelayCheckpoint: (checkpoint) => verifyApprovedRelayCheckpoint({ runs: runsPort, pluginId: 'stelaxis.trainer-studio' }, checkpoint),
    startTraining: async (payload, startOpts) => {
      const idemKey = startOpts?.idempotencyKey;
      if (idemKey) {
        const existing = Array.from(runs.values()).find((r) => r.config?._idempotencyKey === idemKey);
        if (existing) return { accepted: true, runId: existing.id, deduplicated: true };
      }
      const parsed = StartTrainPayloadSchema.safeParse(payload);
      if (!parsed.success) return { accepted: false, error: parsed.error };
      if (parsed.data.resumeCheckpointPath) {
        const ckptCheck = await validateResumeCheckpointFile(parsed.data.resumeCheckpointPath);
        if (!ckptCheck.ok) return { accepted: false, error: ckptCheck.error };
      }
      runSeq += 1;
      const runId = `train-dispatched-${runSeq}`;
      const runOutDir = path.join(rootDir, 'outputs', runId);
      fs.mkdirSync(runOutDir, { recursive: true });
      runsPort.createRun({
        id: runId,
        pluginId: 'stelaxis.trainer-studio',
        kind: 'train',
        title: parsed.data.jobName ?? runId,
        status: 'running',
        providerId: 'stelaxis.compute-mock',
        engineId: parsed.data.engineId,
        session: makeSession(),
        config: {
          ...payload,
          localOutputDir: runOutDir,
          ...(idemKey ? { _idempotencyKey: idemKey } : {}),
        },
        metrics: {},
        autoStop: true,
      });
      dispatchedPayloads.push({ payload: structuredClone(payload), idempotencyKey: idemKey, runId });
      return { accepted: true, runId };
    },
    cancelTraining: async (runId) => {
      const updated = runsPort.updateRun(runId, { status: 'stopped', metrics: { message: '用户取消任务' } });
      if (updated) emitEvent({ type: 'run.updated', run: updated });
      return { accepted: Boolean(updated) };
    },
    findRunByIdempotencyKey: (key) =>
      Array.from(runs.values()).find((r) => r.config?._idempotencyKey === key) ?? null,
  };

  const registry: PluginContext['registry'] = {
    registerComputeProvider: () => track({ dispose: () => {} }),
    getComputeProvider: (id) => (id ? computeProviders.find((p) => p.id === id) ?? null : computeProviders[0] ?? null),
    listComputeProviders: () => [...computeProviders],
    registerTrainingEngine: () => track({ dispose: () => {} }),
    getTrainingEngine: (id) => engines.find((e) => e.id === id) ?? null,
    listTrainingEngines: () => [...engines],
    registerDatasetProvider: () => track({ dispose: () => {} }),
    getDatasetProvider: (id) => (id ? datasetProviders.find((d) => d.id === id) ?? null : datasetProviders[0] ?? null),
    listDatasetProviders: () => [...datasetProviders],
    registerStorageProvider: () => track({ dispose: () => {} }),
    getStorageProvider: () => null,
    listStorageProviders: () => [],
    registerWorkflowPort: (p) => {
      workflowPort = p;
      return track({ dispose: () => { if (workflowPort === p) workflowPort = null; } });
    },
    getWorkflowPort: (id) => (workflowEnabled && workflowPort && (!id || workflowPort.id === id) ? workflowPort : null),
    listWorkflowPorts: () => (workflowEnabled && workflowPort ? [workflowPort] : []),
    registerTrainingWorkload: () => track({ dispose: () => {} }),
    getTrainingWorkload: () => trainingWorkload,
    listTrainingWorkloads: () => [trainingWorkload],
  };

  const ctx: PluginContext = {
    pluginId: 'stelaxis.workflow-automation',
    manifest: wfMods.manifest,
    rootDir: WORKFLOW_ROOT,
    dataDir: wfDataDir,
    appDataRoot: rootDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    events: {
      emit: emitEvent,
      on(type, handler) {
        let set = listeners.get(type);
        if (!set) { set = new Set(); listeners.set(type, set); }
        const wrapped = handler as (ev: StelaxisEvent) => void;
        set.add(wrapped);
        return track({ dispose: () => { set?.delete(wrapped); } });
      },
    },
    settings: {
      getAll: () => Object.fromEntries(settingsMap.entries()),
      get: <T = unknown>(key: string, fallback?: T) => (settingsMap.has(key) ? (settingsMap.get(key) as T) : (fallback as T)),
      set: (key, value) => { settingsMap.set(key, value); },
      getCore: <T = unknown>(_key: string, fallback?: T) => fallback as T,
    },
    registry,
    runs: runsPort,
    subscriptions,
    registerRoute(route) {
      wfRoutes.set(`${route.method} ${route.path}`, route);
      return track({ dispose: () => { wfRoutes.delete(`${route.method} ${route.path}`); } });
    },
    registerInterval: () => track({ dispose: () => {} }),
    registerDiagnostic: () => track({ dispose: () => {} }),
  };

  const trainerCtx: PluginContext = { ...ctx, pluginId: 'stelaxis.trainer-studio' };

  if (workflowEnabled) {
    await wfMods.createWorkflowPlugin({ disableInterval: true, now }).activate(ctx);
    await Promise.all(deliverEvent({ type: 'plugin.changed', plugins: [{
      manifest: wfMods.manifest, sourceType: 'builtin', sourcePath: WORKFLOW_ROOT,
      enabled: true, status: 'active', loadedAt: now(), lastError: null,
    }] }));
  }

  const invokeWorkflow = async (
    method: string,
    routePath: string,
    body?: unknown,
    params: Record<string, string> = {},
  ): Promise<PluginHttpResponse> => {
    const route = wfRoutes.get(`${method} ${routePath}`);
    if (!route) throw new Error(`Workflow route not found: ${method} ${routePath}`);
    const req: PluginHttpRequest = {
      method, path: routePath, query: {}, params, body, headers: {}, signal: new AbortController().signal,
    };
    return route.handler(req);
  };

  return {
    ctx,
    trainerCtx,
    runs,
    events,
    dispatchedPayloads,
    datasetDir,
    setWorkflowActive: (active) => { workflowEnabled = active; },
    invokeWorkflow,
    getWorkflowState: async () => (await invokeWorkflow('GET', '/state')).body as WorkflowStateView,
    createStandaloneRun(id, localOutputDir, extraConfig = {}) {
      fs.mkdirSync(localOutputDir, { recursive: true });
      return runsPort.createRun({
        id,
        pluginId: 'stelaxis.trainer-studio',
        kind: 'train',
        title: `job-${id}`,
        status: 'running',
        providerId: 'stelaxis.compute-mock',
        engineId: 'stelaxis.engine-mock',
        session: makeSession(),
        config: {
          jobName: `job-${id}`,
          engineId: 'stelaxis.engine-mock',
          profileId: 'mock-profile',
          recipeId: 'mock-profile',
          datasetId: 'ds-1',
          hardware: 'L4',
          steps: 500,
          learningRate: 1e-4,
          loraRank: 16,
          seed: 0,
          disableSampling: false,
          cacheTextEmbeddings: false,
          autoRelayOnDisconnect: true,
          localOutputDir,
          ...extraConfig,
        },
        metrics: {},
        autoStop: true,
      });
    },
    async emitRunFailed(runId, metricsPatch = {}) {
      const updated = runsPort.updateRun(runId, { status: 'failed', metrics: metricsPatch });
      if (!updated) throw new Error(`Missing run ${runId}`);
      await Promise.all(deliverEvent({ type: 'run.updated', run: updated }));
      await flushAsync();
    },
    async emitRunStopped(runId, message = '用户取消任务') {
      const updated = runsPort.updateRun(runId, { status: 'stopped', metrics: { message } });
      if (!updated) throw new Error(`Missing run ${runId}`);
      await Promise.all(deliverEvent({ type: 'run.updated', run: updated }));
      await flushAsync();
    },
    async disposeAll() {
      while (subscriptions.length > 0) await subscriptions.pop()?.dispose();
    },
  };
}

function makeFakeRunForExtract(metrics: Record<string, unknown>): RunRecord {
  return {
    id: 'run-extract',
    pluginId: 'stelaxis.trainer-studio',
    kind: 'train',
    title: 'extract-test',
    status: 'failed',
    providerId: 'stelaxis.compute-mock',
    session: null,
    logOffset: 0,
    config: {},
    metrics: metrics as RunRecord['metrics'],
    autoStop: true,
    startedAt: 1000,
    updatedAt: 1000,
    finishedAt: 1000,
  };
}

describe('P15 workflow-automation surgical alignment & resume relay integration', () => {
  it('prioritizes verified lastSyncedCheckpoint in extractCheckpointFromRun and ignores unverified/empty entries', async () => {
    const { extractCheckpointFromRun } = await loadWorkflowModules();

    // Fault cases first: unverified or blank localPath must NOT be selected as verified checkpoint
    expect(extractCheckpointFromRun(makeFakeRunForExtract({
      lastSyncedCheckpoint: { verified: false, localPath: '/tmp/half.part' },
    }))).toBeNull();
    expect(extractCheckpointFromRun(makeFakeRunForExtract({
      lastSyncedCheckpoint: { verified: true, localPath: '   ' },
    }))).toBeNull();
    expect(extractCheckpointFromRun(makeFakeRunForExtract({
      lastSyncedCheckpoint: { verified: false, localPath: '/tmp/half.part' },
      latestCheckpointPath: '/fallback/step-100.safetensors',
    }))).toBeNull();

    // Normal priority: verified lastSyncedCheckpoint beats stale latestCheckpointPath / checkpointPath
    expect(extractCheckpointFromRun(makeFakeRunForExtract({
      lastSyncedCheckpoint: {
        runId: 'run-extract', step: 200, remotePath: '/content/checkpoints/step-200.safetensors',
        localPath: '  /verified/checkpoints/step-200.safetensors  ', fileName: 'step-200.safetensors',
        bytes: 256, sha256: 'a'.repeat(64), syncedAt: 1000, verified: true,
      },
      latestCheckpointPath: '/content/stale-remote.safetensors',
      checkpointPath: '/content/old.safetensors',
    }))).toBe('/verified/checkpoints/step-200.safetensors');

    // A legacy display path cannot supply an automatic relay.
    expect(extractCheckpointFromRun(makeFakeRunForExtract({ checkpointPath: '/content/p13-ckpt.safetensors' }))).toBeNull();
  });

  it('rejects relay on half-written .part disconnect without prior verified checkpoint and uses only last verified file when prior exists', async () => {
    const rig = await createIntegratedRig();
    const session = makeSession();

    // Fault 1: first checkpoint fails mid-write (.part) before disconnect -> ZERO verified checkpoint -> NO relay
    const qNoVerified = ((await rig.invokeWorkflow('POST', '/queue', {
      title: 'drop-before-verified',
      kind: 'train_single',
      payload: { engineId: 'stelaxis.engine-mock', profileId: 'mock-profile', datasetId: 'ds-1' },
      autoRelayOnDisconnect: true,
    })).body as { item: WorkflowQueueItemView }).item;
    expect(rig.dispatchedPayloads).toHaveLength(1);
    const run1 = rig.runs.get(qNoVerified.activeRunId!)!;
    const outDir1 = String(run1.config.localOutputDir);
    const ctrl1 = makeActiveControl(run1.id, outDir1);

    const partialProvider: ComputeProvider = {
      ...rig.ctx.registry.getComputeProvider()!,
      exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
      downloadFile: async (_s, _remote, localPartPath) => {
        fs.writeFileSync(localPartPath, Buffer.from('TRUNCATED_HALF_FILE'));
        throw new Error('ECONNRESET: session disconnected mid-download');
      },
    };
    const syncQ1 = createCheckpointSyncQueue({ ctx: rig.trainerCtx, run: run1, ctrl: ctrl1, provider: partialProvider, session, localOutputDir: outDir1 });
    syncQ1.enqueue({ step: 100, remotePath: `/content/runs/${run1.id}/output/step-100.safetensors` });
    const drain1 = await syncQ1.drain();
    expect(drain1.syncedCount).toBe(0);
    expect(drain1.lastSyncedCheckpoint).toBeNull();
    const stageDir1 = path.join(outDir1, CHECKPOINT_STAGE_DIR_NAME);
    expect(fs.existsSync(stageDir1) ? fs.readdirSync(stageDir1) : []).toEqual([]);
    expect(rig.events.filter((e) => e.type === 'train.checkpoint.saved')).toHaveLength(0);

    const rec1 = await triggerDisconnectRecovery({
      ctx: rig.trainerCtx,
      run: rig.runs.get(run1.id)!,
      failureKind: classifyRunFailure({ error: new Error('ECONNRESET: session disconnected') }),
    });
    expect(rec1.triggered).toBe(false);
    expect(rec1.mode).toBe('skipped');
    await rig.emitRunFailed(run1.id, { message: 'disconnect-no-verified' });

    await vi.waitFor(async () => {
      const st = await rig.getWorkflowState();
      expect(st.items.find((i) => i.id === qNoVerified.id)?.status).toBe('failed');
    }, { timeout: 5_000, interval: 15 });

    const st1 = await rig.getWorkflowState();
    const item1After = st1.items.find((i) => i.id === qNoVerified.id)!;
    expect(item1After.status).toBe('failed');
    expect(item1After.relayCount).toBe(0);
    expect(rig.dispatchedPayloads).toHaveLength(1);

    // Fault 2 -> Normal: step 200 verified, step 300 writes half .part & disconnects -> relays ONCE using ONLY step 200
    const qPartial = ((await rig.invokeWorkflow('POST', '/queue', {
      title: 'drop-after-s200',
      kind: 'train_single',
      payload: { engineId: 'stelaxis.engine-mock', profileId: 'mock-profile', datasetId: 'ds-1' },
      autoRelayOnDisconnect: true,
    })).body as { item: WorkflowQueueItemView }).item;
    expect(rig.dispatchedPayloads).toHaveLength(2);
    const run2 = rig.runs.get(qPartial.activeRunId!)!;
    const outDir2 = String(run2.config.localOutputDir);
    const ctrl2 = makeActiveControl(run2.id, outDir2);
    const valid200Buf = makeMiniSafetensors('step-200-good', 32, 0x2a);
    const valid200Sha = sha256Of(valid200Buf);

    const mixedProvider: ComputeProvider = {
      ...rig.ctx.registry.getComputeProvider()!,
      exec: async (_s, script) => {
        if (script.includes('step-200.safetensors')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: `${REMOTE_CKPT_META_PREFIX}${JSON.stringify({ exists: true, size: valid200Buf.length, mtimeNs: 1000, sha256: valid200Sha })}\n`,
            stderr: '',
          };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      },
      downloadFile: async (_s, remotePath, localPartPath) => {
        if (remotePath.endsWith('step-200.safetensors')) {
          fs.writeFileSync(localPartPath, valid200Buf);
          return;
        }
        fs.writeFileSync(localPartPath, valid200Buf.subarray(0, 12));
        throw new Error('socket hang up during step-300 transfer');
      },
    };
    const syncQ2 = createCheckpointSyncQueue({ ctx: rig.trainerCtx, run: run2, ctrl: ctrl2, provider: mixedProvider, session, localOutputDir: outDir2 });
    syncQ2.enqueue({ step: 200, remotePath: `/content/runs/${run2.id}/output/step-200.safetensors` });
    syncQ2.enqueue({ step: 300, remotePath: `/content/runs/${run2.id}/output/step-300.safetensors` });
    const drain2 = await syncQ2.drain();

    const expected200Path = path.join(outDir2, CHECKPOINT_OUTPUT_DIR_NAME, 'step-200.safetensors');
    expect(drain2.syncedCount).toBe(1);
    expect(drain2.failedCount).toBe(1);
    expect(drain2.lastSyncedCheckpoint?.step).toBe(200);
    expect(drain2.lastSyncedCheckpoint?.localPath).toBe(expected200Path);
    expect(fs.readdirSync(path.join(outDir2, CHECKPOINT_STAGE_DIR_NAME))).toEqual([]);
    expect(fs.readdirSync(path.join(outDir2, CHECKPOINT_OUTPUT_DIR_NAME))).toEqual(['step-200.safetensors']);
    expect(sha256Of(fs.readFileSync(expected200Path))).toBe(valid200Sha);
    expect(rig.events.filter((e) => e.type === 'train.checkpoint.saved')).toHaveLength(1);

    // Trigger recovery twice + duplicate run.updated twice -> queue-managed job MUST relay ONCE (no double-firing!)
    const rec2a = await triggerDisconnectRecovery({ ctx: rig.trainerCtx, run: rig.runs.get(run2.id)!, failureKind: 'disconnect' });
    const rec2b = await triggerDisconnectRecovery({ ctx: rig.trainerCtx, run: rig.runs.get(run2.id)!, failureKind: 'disconnect' });
    expect(rec2a.triggered).toBe(true);
    expect(rec2a.mode).toBe('queue_managed');
    expect(rec2a.resumeSpec?.resumeCheckpointPath).toBe(expected200Path);
    expect(rec2b.triggered).toBe(false);
    expect(rec2b.deduplicated).toBe(true);

    const failedRun2 = rig.runs.get(run2.id)!;
    const updatedFailed2 = rig.ctx.runs.updateRun(run2.id, { status: 'failed', metrics: { message: 'disconnect-after-s200' } })!;
    rig.ctx.events.emit({ type: 'run.updated', run: updatedFailed2 });
    rig.ctx.events.emit({ type: 'run.updated', run: { ...failedRun2, status: 'failed', metrics: updatedFailed2.metrics } });
    await vi.waitFor(async () => {
      const st = await rig.getWorkflowState();
      const item = st.items.find((i) => i.id === qPartial.id);
      expect(item?.relayCount).toBe(1);
      expect(item?.status).toBe('running');
      expect(rig.dispatchedPayloads).toHaveLength(3);
    }, { timeout: 5_000, interval: 15 });
    await flushAsync();

    const st2 = await rig.getWorkflowState();
    expect(st2.items).toHaveLength(2); // NO extra queue item created by trainer-studio!
    const item2After = st2.items.find((i) => i.id === qPartial.id)!;
    expect(item2After.relayCount).toBe(1);
    expect(item2After.status).toBe('running');
    expect(rig.dispatchedPayloads).toHaveLength(3); // 1 (q1) + 1 (q2) + 1 (q2 relay #1)
    expect(rig.dispatchedPayloads[2]!.payload.resumeCheckpointPath).toBe(expected200Path);

    await rig.disposeAll();
  });

  it('deduplicates concurrent, sequential, and post-restart standalone recovery triggers to exactly 1 enqueue & start', async () => {
    const rig = await createIntegratedRig();
    const outDir = path.join(makeTmpDir(), 'standalone-out');
    const ckptDir = path.join(outDir, CHECKPOINT_OUTPUT_DIR_NAME);
    fs.mkdirSync(ckptDir, { recursive: true });
    const ckptBuf = makeMiniSafetensors('standalone-s250', 32, 0x3b);
    const ckptPath = path.join(ckptDir, 'step-250.safetensors');
    fs.writeFileSync(ckptPath, ckptBuf);

    const verifiedRecord: SyncedCheckpointRecord = {
      runId: 'standalone-1',
      step: 250,
      remotePath: '/content/runs/standalone-1/output/step-250.safetensors',
      localPath: ckptPath,
      fileName: 'step-250.safetensors',
      sha256: sha256Of(ckptBuf),
      bytes: ckptBuf.length,
      syncedAt: Date.now(),
      verified: true,
    };

    const run = rig.createStandaloneRun('standalone-1', outDir, {
      extraConfig: {
        hfToken: 'hf_MustNeverLeak123456',
        apiKey: 'sk-secret-key-9999',
        max_token_length: 225,
        __stelaxisResumeInputFingerprint: { size: 10, sha256: 'a'.repeat(64), baseName: 'old.safetensors' },
      },
    });
    rig.ctx.runs.updateRun(run.id, { metrics: { lastSyncedCheckpoint: verifiedRecord } as RunRecord['metrics'] });

    // Fault check: corrupted/unverified record rejected before normal recovery
    expect(verifyLastSyncedCheckpointOnDisk({ ...verifiedRecord, verified: false }).ok).toBe(false);
    expect(verifyLastSyncedCheckpointOnDisk({ ...verifiedRecord, sha256: '0'.repeat(64) }).ok).toBe(false);
    expect(verifyLastSyncedCheckpointOnDisk({ ...verifiedRecord, localPath: `${ckptPath}.part` }).ok).toBe(false);

    // Concurrent x3 + sequential + simulated restart (fresh ctx.runs instance reading persisted recoveryTriggeredKey)
    const [r1, r2, r3] = await Promise.all([
      triggerDisconnectRecovery({ ctx: rig.trainerCtx, run, failureKind: 'disconnect' }),
      triggerDisconnectRecovery({ ctx: rig.trainerCtx, run, failureKind: 'disconnect' }),
      triggerDisconnectRecovery({ ctx: rig.trainerCtx, run, failureKind: 'disconnect' }),
    ]);
    const r4 = await triggerDisconnectRecovery({ ctx: rig.trainerCtx, run: rig.runs.get(run.id)!, failureKind: 'disconnect' });
    const restartedCtx = {
      runs: { ...rig.trainerCtx.runs },
      registry: rig.trainerCtx.registry,
    };
    const r5 = await triggerDisconnectRecovery({ ctx: restartedCtx, run: rig.runs.get(run.id)!, failureKind: 'disconnect' });

    const results = [r1, r2, r3, r4, r5];
    expect(results.filter((r) => r.triggered)).toHaveLength(1);
    expect(results.filter((r) => r.deduplicated)).toHaveLength(4);
    expect(results.find((r) => r.triggered)?.mode).toBe('standalone_enqueued');

    expect(rig.dispatchedPayloads).toHaveLength(0);
    await rig.emitRunFailed(run.id, { message: 'confirmed-standalone-disconnect' });
    await vi.waitFor(async () => {
      const st = await rig.getWorkflowState();
      expect(st.items[0]?.status).toBe('running');
      expect(rig.dispatchedPayloads).toHaveLength(1);
    }, { timeout: 5_000, interval: 15 });
    const wfState = await rig.getWorkflowState();
    expect(wfState.items).toHaveLength(1);
    expect(wfState.items[0]!.kind).toBe('train_resume');
    expect(wfState.items[0]!.relayCount).toBe(1);
    expect(rig.dispatchedPayloads).toHaveLength(1);
    const dispatched = rig.dispatchedPayloads[0]!.payload;
    expect(dispatched.resumeCheckpointPath).toBe(ckptPath);
    expect(dispatched.seed).toBe(0);
    expect(dispatched.disableSampling).toBe(false);
    expect(dispatched.cacheTextEmbeddings).toBe(false);
    const serialized = JSON.stringify(buildResumeStartPayload(run, verifiedRecord));
    expect(serialized).not.toContain('hf_MustNeverLeak123456');
    expect(serialized).not.toContain('sk-secret-key-9999');
    expect(serialized).not.toContain('__stelaxisResumeInputFingerprint');
    expect(serialized).toContain('max_token_length');

    await rig.disposeAll();
  });

  it('never relays on OOM crash or user cancellation even when a verified checkpoint exists on disk', async () => {
    const rig = await createIntegratedRig();
    const ckptDir = path.join(makeTmpDir(), CHECKPOINT_OUTPUT_DIR_NAME);
    fs.mkdirSync(ckptDir, { recursive: true });
    const ckptBuf = makeMiniSafetensors('good-ckpt', 32, 0x55);
    const ckptPath = path.join(ckptDir, 'step-200.safetensors');
    fs.writeFileSync(ckptPath, ckptBuf);
    const verifiedRecord: SyncedCheckpointRecord = {
      step: 200, remotePath: '/content/step-200.safetensors', localPath: ckptPath,
      fileName: 'step-200.safetensors', sha256: sha256Of(ckptBuf), bytes: ckptBuf.length, syncedAt: Date.now(), verified: true,
    };

    // 1. Standalone OOM crash -> skipped, zero enqueue
    const oomStandalone = rig.createStandaloneRun('oom-standalone', path.dirname(ckptDir));
    const oomRes = await triggerDisconnectRecovery({
      ctx: rig.trainerCtx,
      run: oomStandalone,
      failureKind: classifyRunFailure({ oomDetected: true, exitCode: 137, message: 'CUDA out of memory' }),
      lastSyncedCheckpoint: verifiedRecord,
    });
    expect(oomRes.triggered).toBe(false);
    expect(oomRes.mode).toBe('skipped');
    expect((rig.runs.get(oomStandalone.id)!.metrics as Record<string, unknown>).oomDetected).toBe(true);
    expect((rig.runs.get(oomStandalone.id)!.metrics as Record<string, unknown>).relayEligible).toBe(false);

    // 2. Standalone user cancel -> skipped, zero enqueue
    const cancelStandalone = rig.createStandaloneRun('cancel-standalone', path.dirname(ckptDir));
    const cancelRes = await triggerDisconnectRecovery({
      ctx: rig.trainerCtx,
      run: cancelStandalone,
      failureKind: classifyRunFailure({ cancelled: true, disconnected: true }),
      lastSyncedCheckpoint: verifiedRecord,
    });
    expect(cancelRes.triggered).toBe(false);
    expect(cancelRes.mode).toBe('skipped');
    expect((await rig.getWorkflowState()).items).toHaveLength(0);

    // The standalone failure handlers classify runs, but the operator owns the terminal transitions.
    await rig.emitRunFailed(oomStandalone.id, { failureKind: 'oom' });
    await rig.emitRunStopped(cancelStandalone.id);
    expect(rig.dispatchedPayloads).toHaveLength(0);

    // 3. Queue-managed OOM crash (with valid verified checkpoint!) -> workflow-automation MUST block relay
    const oomCases: Array<{ title: string; metrics: Record<string, unknown> }> = [
      { title: 'q-oom-flag', metrics: { message: 'oom-flag-1', oomDetected: true, lastSyncedCheckpoint: verifiedRecord } },
      { title: 'q-oom-kind', metrics: { message: 'oom-kind-2', failureKind: 'oom', lastSyncedCheckpoint: verifiedRecord } },
      { title: 'q-ineligible', metrics: { message: 'ineligible-3', relayEligible: false, lastSyncedCheckpoint: verifiedRecord } },
    ];
    for (const tc of oomCases) {
      const beforeDispatches = rig.dispatchedPayloads.length;
      const item = ((await rig.invokeWorkflow('POST', '/queue', {
        title: tc.title,
        kind: 'train_single',
        payload: { engineId: 'stelaxis.engine-mock', profileId: 'mock-profile', datasetId: 'ds-1' },
        autoRelayOnDisconnect: true,
      })).body as { item: WorkflowQueueItemView }).item;
      expect(rig.dispatchedPayloads).toHaveLength(beforeDispatches + 1);
      const runId = item.activeRunId!;
      rig.ctx.events.emit({ type: 'train.checkpoint.saved', runId, step: 200, remotePath: verifiedRecord.remotePath, syncedLocalPath: ckptPath });
      await rig.emitRunFailed(runId, tc.metrics);
      await vi.waitFor(async () => {
        expect((await rig.getWorkflowState()).items.find((i) => i.id === item.id)?.status).toBe('failed');
      }, { timeout: 5_000, interval: 15 });
      const after = (await rig.getWorkflowState()).items.find((i) => i.id === item.id)!;
      expect(after.status, tc.title).toBe('failed');
      expect(after.relayCount, tc.title).toBe(0);
      expect(rig.dispatchedPayloads, tc.title).toHaveLength(beforeDispatches + 1);
    }

    // 4. Queue-managed user cancel (with valid verified checkpoint!) -> cancelled, zero relay
    const beforeCancelDispatches = rig.dispatchedPayloads.length;
    const cancelItem = ((await rig.invokeWorkflow('POST', '/queue', {
      title: 'q-user-cancel',
      kind: 'train_single',
      payload: { engineId: 'stelaxis.engine-mock', profileId: 'mock-profile', datasetId: 'ds-1' },
      autoRelayOnDisconnect: true,
    })).body as { item: WorkflowQueueItemView }).item;
    rig.ctx.events.emit({
      type: 'train.checkpoint.saved', runId: cancelItem.activeRunId!, step: 200,
      remotePath: verifiedRecord.remotePath, syncedLocalPath: ckptPath,
    });
    await rig.invokeWorkflow('POST', '/queue/:id/cancel', { reason: 'user stopped' }, { id: cancelItem.id });
    await vi.waitFor(async () => {
      expect((await rig.getWorkflowState()).items.find((i) => i.id === cancelItem.id)?.status).toBe('cancelled');
    }, { timeout: 5_000, interval: 15 });
    const cancelledAfter = (await rig.getWorkflowState()).items.find((i) => i.id === cancelItem.id)!;
    expect(cancelledAfter.status).toBe('cancelled');
    expect(cancelledAfter.relayCount).toBe(0);
    expect(rig.dispatchedPayloads).toHaveLength(beforeCancelDispatches + 1);

    await rig.disposeAll();
  });

  it('degrades gracefully to manual_only when workflow-automation is absent or enqueue fails', async () => {
    const rig = await createIntegratedRig({ enableWorkflow: false });
    const outDir = path.join(makeTmpDir(), 'no-wf');
    const ckptDir = path.join(outDir, CHECKPOINT_OUTPUT_DIR_NAME);
    fs.mkdirSync(ckptDir, { recursive: true });
    const ckptBuf = makeMiniSafetensors('manual-only', 32, 0x66);
    const ckptPath = path.join(ckptDir, 'step-150.safetensors');
    fs.writeFileSync(ckptPath, ckptBuf);
    const verifiedRecord: SyncedCheckpointRecord = {
      step: 150, remotePath: '/content/step-150.safetensors', localPath: ckptPath,
      fileName: 'step-150.safetensors', sha256: sha256Of(ckptBuf), bytes: ckptBuf.length, syncedAt: Date.now(), verified: true,
    };

    const run = rig.createStandaloneRun('standalone-no-wf', outDir);
    const res = await triggerDisconnectRecovery({
      ctx: rig.trainerCtx,
      run,
      failureKind: 'disconnect',
      lastSyncedCheckpoint: { ...verifiedRecord, runId: run.id },
    });
    expect(res.triggered).toBe(false);
    expect(res.deduplicated).toBe(false);
    expect(res.mode).toBe('manual_only');
    expect(res.resumeSpec?.resumeCheckpointPath).toBe(ckptPath);
    const persistedMetrics = rig.runs.get(run.id)!.metrics as Record<string, unknown>;
    expect(persistedMetrics.relayEligible).toBe(false);
    expect(persistedMetrics.latestCheckpointPath).toBe(ckptPath);

    // Enqueue throw degrades cleanly and redacts secrets
    const runErr = rig.createStandaloneRun('standalone-wf-throw', outDir);
    const failingPort: WorkflowAutomationPort = {
      id: 'stelaxis.workflow-automation',
      enqueue: async () => { throw new Error('enqueue failed with hf_TopSecretToken999'); },
      listQueue: async () => [],
    };
    const errRes = await triggerDisconnectRecovery({
      ctx: rig.trainerCtx,
      run: runErr,
      failureKind: 'disconnect',
      lastSyncedCheckpoint: { ...verifiedRecord, runId: runErr.id },
      workflowPort: failingPort,
    });
    expect(errRes.triggered).toBe(false);
    expect(errRes.mode).toBe('manual_only');
    expect(errRes.reason).not.toContain('hf_TopSecretToken999');

    await rig.disposeAll();
  });

  it('strictly caps auto-relays at MAX_AUTO_RELAYS = 3 across standalone, queue, and standalone-to-queue handoff', async () => {
    const rig = await createIntegratedRig();
    const outDir = path.join(makeTmpDir(), 'cap-test');
    const ckptDir = path.join(outDir, CHECKPOINT_OUTPUT_DIR_NAME);
    fs.mkdirSync(ckptDir, { recursive: true });
    const ckptBuf = makeMiniSafetensors('cap-s200', 32, 0x77);
    const ckptPath = path.join(ckptDir, 'step-200.safetensors');
    fs.writeFileSync(ckptPath, ckptBuf);
    const verifiedRecord: SyncedCheckpointRecord = {
      step: 200, remotePath: '/content/step-200.safetensors', localPath: ckptPath,
      fileName: 'step-200.safetensors', sha256: sha256Of(ckptBuf), bytes: ckptBuf.length, syncedAt: Date.now(), verified: true,
    };

    // 1. Standalone already at MAX_AUTO_RELAYS (3) -> refuses relay even if caller passes maxAutoRelays: 99
    const cappedRun = rig.createStandaloneRun('capped-standalone', outDir);
    const cappedRes = await triggerDisconnectRecovery({
      ctx: rig.trainerCtx,
      run: cappedRun,
      failureKind: 'disconnect',
      lastSyncedCheckpoint: { ...verifiedRecord, runId: cappedRun.id },
      relayCount: MAX_AUTO_RELAYS,
      maxAutoRelays: 99,
    });
    expect(cappedRes.triggered).toBe(false);
    expect(cappedRes.mode).toBe('skipped');
    expect((rig.runs.get(cappedRun.id)!.metrics as Record<string, unknown>).relayEligible).toBe(false);
    expect((await rig.getWorkflowState()).items).toHaveLength(0);

    await rig.emitRunFailed(cappedRun.id, { failureKind:'disconnect', relayEligible:false });
    expect(rig.dispatchedPayloads).toHaveLength(0);

    // 2. Standalone disconnect #1 hands off to workflow-automation -> total relays strictly capped at 3 (not 4!)
    const handoffRun = rig.createStandaloneRun('handoff-0', outDir);
    const handoffRes = await triggerDisconnectRecovery({
      ctx: rig.trainerCtx,
      run: handoffRun,
      failureKind: 'disconnect',
      lastSyncedCheckpoint: { ...verifiedRecord, runId: handoffRun.id },
    });
    expect(handoffRes.triggered).toBe(true);
    expect(handoffRes.mode).toBe('standalone_enqueued');
    expect(handoffRes.queueId).toBeTruthy();

    // Relay #1 is running via queue (item.relayCount === 1); drops -> relay #2 -> drops -> relay #3 -> drops -> CAPPED!
    const qId = handoffRes.queueId!;
    await rig.emitRunFailed(handoffRun.id, { message: 'confirmed-handoff-disconnect' });
    await vi.waitFor(async () => {
      const item = (await rig.getWorkflowState()).items.find((i) => i.id === qId);
      expect(item?.status).toBe('running');
      expect(rig.dispatchedPayloads).toHaveLength(1);
    }, { timeout: 5_000, interval: 15 });
    const sInit = (await rig.getWorkflowState()).items.find((i) => i.id === qId)!;
    expect(sInit.relayCount).toBe(1);
    expect(rig.dispatchedPayloads).toHaveLength(1);

    for (let relayNum = 2; relayNum <= MAX_AUTO_RELAYS; relayNum += 1) {
      const curItem = (await rig.getWorkflowState()).items.find((i) => i.id === qId)!;
      await rig.emitRunFailed(curItem.activeRunId!, {
        message: `handoff-disconnect-${relayNum}`,
        failureKind: 'disconnect',
        relayEligible: true,
        lastSyncedCheckpoint: { ...verifiedRecord, runId: curItem.activeRunId },
      });
      await vi.waitFor(async () => {
        const next = (await rig.getWorkflowState()).items.find((i) => i.id === qId);
        expect(next?.relayCount).toBe(relayNum);
        expect(next?.status).toBe('running');
        expect(rig.dispatchedPayloads).toHaveLength(relayNum);
      }, { timeout: 5_000, interval: 15 });
      const nextItem = (await rig.getWorkflowState()).items.find((i) => i.id === qId)!;
      expect(nextItem.relayCount).toBe(relayNum);
      expect(nextItem.status).toBe('running');
    }
    expect(rig.dispatchedPayloads).toHaveLength(MAX_AUTO_RELAYS);

    // 4th drop must hit cap and mark failed without another dispatch
    const atCapItem = (await rig.getWorkflowState()).items.find((i) => i.id === qId)!;
    await rig.emitRunFailed(atCapItem.activeRunId!, {
      message: 'handoff-disconnect-over-cap',
      failureKind: 'disconnect',
      relayEligible: true,
      lastSyncedCheckpoint: { ...verifiedRecord, runId: atCapItem.activeRunId },
    });
    await vi.waitFor(async () => {
      expect((await rig.getWorkflowState()).items.find((i) => i.id === qId)?.status).toBe('failed');
    }, { timeout: 5_000, interval: 15 });
    const finalItem = (await rig.getWorkflowState()).items.find((i) => i.id === qId)!;
    expect(finalItem.status).toBe('failed');
    expect(finalItem.relayCount).toBe(MAX_AUTO_RELAYS);
    expect(finalItem.lastError).toContain('3');
    expect(rig.dispatchedPayloads).toHaveLength(MAX_AUTO_RELAYS);

    // 3. Verified lastSyncedCheckpoint overrides stale latestCheckpointPath in live workflow-automation relay
    const beforeOverrideDispatches = rig.dispatchedPayloads.length;
    const overrideItem = ((await rig.invokeWorkflow('POST', '/queue', {
      title: 'verified-ckpt-override',
      kind: 'train_single',
      payload: { engineId: 'stelaxis.engine-mock', profileId: 'mock-profile', datasetId: 'ds-1' },
      autoRelayOnDisconnect: true,
    })).body as { item: WorkflowQueueItemView }).item;
    await rig.emitRunFailed(overrideItem.activeRunId!, {
      message: 'disconnect-override-ckpt',
      failureKind: 'disconnect',
      relayEligible: true,
      latestCheckpointPath: '/content/stale-unverified-remote.safetensors',
      lastSyncedCheckpoint: { ...verifiedRecord, runId: overrideItem.activeRunId },
    });
    await vi.waitFor(async () => {
      const after = (await rig.getWorkflowState()).items.find((i) => i.id === overrideItem.id);
      expect(after?.relayCount).toBe(1);
      expect(after?.status).toBe('running');
      expect(rig.dispatchedPayloads).toHaveLength(beforeOverrideDispatches + 2);
    }, { timeout: 5_000, interval: 15 });
    const afterOverride = (await rig.getWorkflowState()).items.find((i) => i.id === overrideItem.id)!;
    expect(afterOverride.relayCount).toBe(1);
    expect(afterOverride.latestCheckpointPath).toBeNull();
    expect(rig.dispatchedPayloads).toHaveLength(beforeOverrideDispatches + 2);
    expect(rig.dispatchedPayloads[rig.dispatchedPayloads.length - 1]!.payload.resumeCheckpointPath).toBe(ckptPath);

    await rig.disposeAll();
  });
});

describe('0036 automatic relay fails closed at the workflow and trainer boundaries', () => {
  const validCkpt = (runId: string, localDir: string) => {
    const original = makeMiniSafetensors('verified-original', 32, 0x31);
    const localPath = path.join(localDir, 'step-200.safetensors');
    fs.writeFileSync(localPath, original);
    const record: SyncedCheckpointRecord = {
      runId, step: 200, remotePath: '/content/output/step-200.safetensors', localPath,
      fileName: 'step-200.safetensors', bytes: original.length, sha256: sha256Of(original),
      syncedAt: Date.now(), verified: true,
    };
    return { record, original };
  };

  it.each(['unknown', 'process', 'prior-run', 'bare-path', 'delivery-failed', 'changed-file', 'missing-file'])(
    'does not redispatch a %s terminal outcome',
    async (scenario) => {
      const rig = await createIntegratedRig();
      const queued = ((await rig.invokeWorkflow('POST', '/queue', {
        kind: 'train_single', title: scenario, autoRelayOnDisconnect: true,
        payload: { engineId: 'stelaxis.engine-mock', profileId: 'mock-profile', datasetId: 'ds-1' },
      })).body as { item: WorkflowQueueItemView }).item;
      const run = rig.runs.get(queued.activeRunId!)!;
      const { record, original } = validCkpt(run.id, String(run.config.localOutputDir));
      rig.ctx.events.emit({
        type: 'train.checkpoint.saved', runId: run.id, step: record.step,
        remotePath: record.remotePath, syncedLocalPath: record.localPath,
      });
      const completeEvidence = { failureKind: 'disconnect', relayEligible: true, lastSyncedCheckpoint: record };
      const variants: Record<string, Record<string, unknown>> = {
        unknown: { relayEligible: true, lastSyncedCheckpoint: record },
        process: { ...completeEvidence, failureKind: classifyRunFailure({ exitCode: 1, message: 'session disconnected' }) },
        'prior-run': { ...completeEvidence, lastSyncedCheckpoint: { ...record, runId: 'prior-run' } },
        'bare-path': { failureKind: 'disconnect', relayEligible: true, latestCheckpointPath: record.localPath },
        'delivery-failed': { ...completeEvidence, failureKind: 'delivery_failed' },
      };
      if (scenario === 'changed-file') {
        const replacement = Buffer.from(original);
        replacement[replacement.length - 1] = replacement[replacement.length - 1]! ^ 1;
        fs.writeFileSync(record.localPath, replacement);
      } else if (scenario === 'missing-file') {
        fs.rmSync(record.localPath);
      }
      await rig.emitRunFailed(run.id, { message: scenario, ...(variants[scenario] ?? completeEvidence) });
      await vi.waitFor(async () => {
        expect((await rig.getWorkflowState()).items.find((item) => item.id === queued.id)?.status).toBe('failed');
      }, { timeout: 5_000, interval: 15 });
      const after = (await rig.getWorkflowState()).items.find((item) => item.id === queued.id)!;
      expect(after.status).toBe('failed');
      expect(rig.dispatchedPayloads).toHaveLength(1);
      expect(classifyRunFailure({ error: 'ECONNRESET', consecutivePollErrs: 15, maxPollErrs: 3 })).toBe('other');
      await rig.disposeAll();
    },
  );

  it('rechecks the approved record at the actual start controller before provider lookup', async () => {
    const rig = await createIntegratedRig({ enableWorkflow: false });
    const run = rig.createStandaloneRun('startup-source', makeTmpDir());
    const { record, original } = validCkpt(run.id, String(run.config.localOutputDir));
    await rig.emitRunFailed(run.id, { failureKind: 'disconnect', relayEligible: true, lastSyncedCheckpoint: record });
    const relayCheckpoint = { runId: run.id, localPath: record.localPath, sha256: record.sha256, bytes: record.bytes };
    expect(verifyApprovedRelayCheckpoint(rig.trainerCtx, relayCheckpoint)).toEqual({ state: 'ready' });
    const changed = Buffer.from(original);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    fs.writeFileSync(record.localPath, changed);
    let providerLookups = 0;
    const ctx = {
      ...rig.trainerCtx,
      registry: { ...rig.trainerCtx.registry, getComputeProvider: () => { providerLookups++; return null; } },
    };
    const ctl = createTrainStartController(ctx, new Map(), () => {}, () => String(run.config.localOutputDir));
    const payload = { ...buildResumeStartPayload(run, record), queueId: 'queue-relay', attempt: 2 };
    const noEvidence = await ctl.startTraining(payload);
    expect(noEvidence).toMatchObject({ ok: false, error: expect.stringContaining('已核验检查点') });
    const res = await ctl.startTraining(payload, { relayCheckpoint });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('SHA-256') });
    expect(providerLookups).toBe(0);
    await rig.disposeAll();
  });

  it('rejects mismatched cloud upload against the same approved checkpoint before launch', async () => {
    const rig = await createIntegratedRig({ enableWorkflow: false });
    const run = rig.createStandaloneRun('upload-source', makeTmpDir());
    const outputDir = String(run.config.localOutputDir);
    const { record } = validCkpt(run.id, outputDir);
    const ctrl = makeActiveControl(run.id, outputDir);
    let uploads = 0;
    let observedCommand = '';
    const provider: ComputeProvider = {
      ...rig.ctx.registry.getComputeProvider()!,
      uploadFile: async () => { uploads++; },
      exec: async (_session, command) => {
        observedCommand = command;
        return { ok: true, exitCode: 0, stdout: '0'.repeat(64), stderr: '' };
      },
    };
    await expect(uploadResumeIfNeeded({
      ctx: rig.trainerCtx, run, ctrl, provider, remoteOutputDir: '/content/output', resumePath: record.localPath,
      relayCheckpoint: { runId: run.id, localPath: record.localPath, sha256: record.sha256, bytes: record.bytes },
    }, makeSession(), '/content/resume')).rejects.toThrow('批准的摘要不一致');
    expect(uploads).toBe(1);
    expect(observedCommand).toContain('sha256sum --');
    await rig.disposeAll();
  });
});
