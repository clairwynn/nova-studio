import { webhookDelivery } from '../src/webhookDelivery.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ComputeOverview,
  ComputeProvider,
  DatasetProvider,
  Disposable,
  StelaxisEvent,
  PluginContext,
  PluginDiagnosticItem,
  PluginHttpRequest,
  PluginHttpResponse,
  PluginManifest,
  PluginRouteDefinition,
  PluginServerModule,
  RunEventRecord,
  RunRecord,
  StorageCloudProvider,
  TrainingEngine,
  TrainingWorkloadPort,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import trainerPlugin from '../../trainer-studio/src/server.js';

function confirmedTrainingSessionFixture(provider:ComputeProvider) {
  const sessions=new Map<string,Awaited<ReturnType<ComputeProvider['acquire']>>>();
  const acquire=provider.acquire.bind(provider);
  const overview=provider.getOverview.bind(provider);
  provider.acquire=async(...args)=>{
    const session=await acquire(...args);
    sessions.set(session.id,session);
    return session;
  };
  provider.getOverview=async options=>({...await overview(options),sessions:[...sessions.values()]});
  provider.releaseConfirmedSession=async request=>{
    const live=sessions.get(request.session.id);
    if(!live||live.endpoint!==request.session.endpoint||live.startedAt!==request.session.startedAt||
        live.accountId!==request.expectedActiveAccountId)throw new Error('fixture identity changed');
    await provider.release(live);
    sessions.delete(live.id);
  };
}
import headlessPlugin from '../../training-engine/tests/compatibility/headless/src/server.js';
import { expandGridSweep, GridValidationError, validateGridSweepRequest } from '../src/gridExpander.js';
import { makeTrainingPayload, readTrainerDraft } from '../src/trainerDraft.js';
import {
  createWorkflowNotifier,
  detectWebhookFormat,
  formatWebhookPayload,
  redactSensitiveText,
  validateWebhookUrl,
} from '../src/notifier.js';
import { WorkflowQueueStore } from '../src/queueStore.js';
import { WorkflowScheduler } from '../src/scheduler.js';
import { createWorkflowPlugin } from '../src/server.js';
import {
  CONSECUTIVE_FAILURE_WINDOW_MS,
  MAX_AUTO_RELAYS,
  MAX_GRID_COMBINATIONS,
  WORKFLOW_PLUGIN_ID,
  type DispatchJobContext,
  type WebhookTransportRequest,
  type WorkflowJobExecutor,
  type WorkflowQueueItem,
  type WorkflowSettings,
  type WorkflowStateSnapshot,
} from '../src/types.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');
const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-wf-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSettings(overrides: Partial<WorkflowSettings> = {}): WorkflowSettings {
  return {
    webhookUrl: '',
    webhookSecret: '',
    webhookFormat: 'auto',
    maxTotalCuBudget: 50,
    minBalanceCu: 5,
    defaultAutoRelay: false,
    ...overrides,
  };
}

function makeEngine(id = 'stelaxis.engine-mock'): TrainingEngine {
  return {
    id,
    displayName: 'Mock Engine',
    description: 'Offline test engine',
    getVersionInfo: async () => ({ pinnedRef: 'test', mode: 'pinned' }),
    listRecipes: async () => [
      {
        schemaVersion: 1,
        id: 'default-recipe',
        name: 'Default Mock Recipe',
        engineId: id,
        modelArch: 'custom',
        description: 'Offline test recipe',
        minVramGb: 12,
        recommendedGpu: 'L4',
        estimatedSecPerStepL4: 1.5,
        warnings: [],
        advancedFields: [],
        defaultConfig: {
          steps: 100,
          learningRate: 1e-4,
          loraRank: 16,
          resolution: 512,
          batchSize: 1,
          gradAccum: 1,
          saveEvery: 100,
          quantizeMode: 'none',
        },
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

function makeComputeProvider(
  overviewFn: () => Promise<ComputeOverview>,
  switchFn?: (accountId: string) => Promise<{ ok: boolean; message: string }>,
): ComputeProvider {
  return {
    id: 'stelaxis.compute-mock',
    displayName: 'Mock Compute',
    supportsAccountBoundAcquire: true,
    getOverview: overviewFn,
    ...(switchFn ? { switchAccount: switchFn } : {}),
    acquire: async () => {
      throw new Error('unused');
    },
    release: async () => {},
    extend: async () => ({ ok: true }),
    exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
    uploadFile: async () => {},
    downloadFile: async () => {},
    openPortForward: async () => {
      throw new Error('unused');
    },
    closePortForward: async () => {},
  };
}

function makeHealthyOverview(balanceCu: number | null = 20, extra: Partial<ComputeOverview> = {}): ComputeOverview {
  return {
    providerId: 'stelaxis.compute-mock',
    connected: true,
    canMutate: true,
    sessionsFresh: true,
    activeAccountId: 'acct-a',
    accounts: [{ id: 'acct-a', label: 'A', active: true, balanceCu }],
    sessions: [],
    forwards: [],
    totalBalanceCu: balanceCu,
    ...extra,
  };
}

interface FakeHarness {
  ctx: PluginContext;
  events: StelaxisEvent[];
  routes: Map<string, PluginRouteDefinition>;
  diagnostics: Array<() => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[]>;
  intervals: Array<{ fn: () => void | Promise<void>; ms: number }>;
  runs: Map<string, RunRecord>;
  setSetting(key: string, value: unknown): void;
  setEngines(list: TrainingEngine[]): void;
  setComputeProviders(list: ComputeProvider[]): void;
  setDatasetProviders(list: DatasetProvider[]): void;
  setTrainingWorkloads(list: TrainingWorkloadPort[]): void;
  getWorkflowPort(): WorkflowAutomationPort | null;
  getTrainingWorkload(): TrainingWorkloadPort | null;
  emit(event: StelaxisEvent): void;
  activateWorkflow(plugin: PluginServerModule): Promise<void>;
  invoke(method: string, routePath: string, body?: unknown, params?: Record<string, string>): Promise<PluginHttpResponse>;
  disposeAll(): Promise<void>;
}

function createFakeHarness(dataDir: string, initialSettings: Partial<WorkflowSettings> = {}, nowFn: () => number = () => Date.now()): FakeHarness {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8')) as PluginManifest;
  const settingsMap = new Map<string, unknown>(Object.entries(makeSettings(initialSettings)));
  const events: StelaxisEvent[] = [];
  const listeners = new Map<string, Set<(ev: StelaxisEvent) => void | Promise<void>>>();
  const deliver = (event: StelaxisEvent) => Array.from(listeners.get(event.type) ?? [], (handle) => handle(event));
  const routes = new Map<string, PluginRouteDefinition>();
  const diagnostics: Array<() => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[]> = [];
  const intervals: Array<{ fn: () => void | Promise<void>; ms: number }> = [];
  const runs = new Map<string, RunRecord>();
  const locks = new Set<string>();
  const subscriptions: Disposable[] = [];
  let engines: TrainingEngine[] = [makeEngine()];
  let computeProviders: ComputeProvider[] = [];
  let datasetProviders: DatasetProvider[] = [];
  let trainingWorkloads: TrainingWorkloadPort[] = [];
  let workflowPort: WorkflowAutomationPort | null = null;
  let seq = 0;

  const track = (d: Disposable): Disposable => {
    subscriptions.push(d);
    return d;
  };

  const owners=new Map<string,{ownerRunId:string;label:string}>();
  const ctx: PluginContext = {
    pluginId: WORKFLOW_PLUGIN_ID,
    manifest,
    rootDir: PLUGIN_ROOT,
    dataDir,
    appDataRoot: dataDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    events: {
      emit(event) {
        events.push(event);
        deliver(event);
      },
      on(type, handler) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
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
    registry: {
      registerComputeProvider: (p) => { computeProviders.push(p); return track({ dispose: () => { computeProviders = computeProviders.filter((x) => x !== p); } }); },
      getComputeProvider: (id) => (id ? computeProviders.find((p) => p.id === id) ?? null : computeProviders[0] ?? null),
      listComputeProviders: () => [...computeProviders],
      registerTrainingEngine: (e) => { engines.push(e); return track({ dispose: () => { engines = engines.filter((x) => x !== e); } }); },
      getTrainingEngine: (id) => engines.find((e) => e.id === id) ?? null,
      listTrainingEngines: () => [...engines],
      registerDatasetProvider: (dp) => { datasetProviders.push(dp); return track({ dispose: () => { datasetProviders = datasetProviders.filter((x) => x !== dp); } }); },
      getDatasetProvider: (id) => (id ? datasetProviders.find((d) => d.id === id) ?? null : datasetProviders[0] ?? null),
      listDatasetProviders: () => [...datasetProviders],
      registerStorageProvider: () => track({ dispose: () => {} }),
      getStorageProvider: () => null,
      listStorageProviders: () => [],
      registerWorkflowPort: (p) => { workflowPort = p; return track({ dispose: () => { if (workflowPort === p) workflowPort = null; } }); },
      getWorkflowPort: (id) => (workflowPort && (!id || workflowPort.id === id) ? workflowPort : null),
      listWorkflowPorts: () => (workflowPort ? [workflowPort] : []),
      registerTrainingWorkload: (w) => { trainingWorkloads.push(w); return track({ dispose: () => { trainingWorkloads = trainingWorkloads.filter((x) => x !== w); } }); },
      getTrainingWorkload: (id) => (id ? trainingWorkloads.find((w) => w.id === id) ?? null : trainingWorkloads[0] ?? null),
      listTrainingWorkloads: () => [...trainingWorkloads],
    },
    runs: {
      createRun(input) {
        const ts = nowFn();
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
        const ts = nowFn();
        const next: RunRecord = { ...cur, ...patch, config: patch.config ? { ...cur.config, ...patch.config } : cur.config,
          metrics: patch.metrics ? { ...cur.metrics, ...patch.metrics } : cur.metrics, updatedAt: ts };
        if (patch.status && ['completed', 'stopped', 'failed'].includes(patch.status) && next.finishedAt === null) next.finishedAt = ts;
        runs.set(id, next);
        return structuredClone(next);
      },
      appendLog(runId, level, message, metric): RunEventRecord {
        seq += 1;
        return { id: seq, runId, seq, level, message, step: metric?.step ?? null, loss: metric?.loss ?? null, createdAt: nowFn() };
      },
      listLogs: () => [],
      acquireSessionLock(key,ownerRunId,label) {
        if(owners.has(key))return null;
        const token={ownerRunId,label};
        owners.set(key,token);
        return {dispose(){if(owners.get(key)===token)owners.delete(key);}};
      },
      getSessionLockOwner:key=>owners.get(key)??null,
      getSessionReleaseHold:session=>session.releaseHold,
      acquireGlobalGrabLock: (runId) => {
        if (locks.size > 0) return null;
        locks.add(runId);
        return track({ dispose: () => { locks.delete(runId); } });
      },
      registerReattachHandler: () => track({ dispose: () => {} }),
    },
    subscriptions,
    registerRoute(route) {
      const key = `${route.method} ${route.path}`;
      routes.set(key, route);
      return track({ dispose: () => { routes.delete(key); } });
    },
    registerInterval(fn, ms) {
      const entry = { fn, ms };
      intervals.push(entry);
      return track({ dispose: () => { const idx = intervals.indexOf(entry); if (idx >= 0) intervals.splice(idx, 1); } });
    },
    registerDiagnostic(fn) {
      diagnostics.push(fn);
      return track({ dispose: () => { const idx = diagnostics.indexOf(fn); if (idx >= 0) diagnostics.splice(idx, 1); } });
    },
  };

  return {
    ctx,
    events,
    routes,
    diagnostics,
    intervals,
    runs,
    setSetting: (k, v) => { settingsMap.set(k, v); },
    setEngines: (list) => { engines = [...list]; },
    setComputeProviders: (list) => { computeProviders = [...list]; },
    setDatasetProviders: (list) => { datasetProviders = [...list]; },
    setTrainingWorkloads: (list) => { trainingWorkloads = [...list]; },
    getWorkflowPort: () => workflowPort,
    getTrainingWorkload: () => trainingWorkloads[0] ?? null,
    emit: (ev) => ctx.events.emit(ev),
    async activateWorkflow(plugin) {
      await plugin.activate(ctx);
      await Promise.all(deliver({ type: 'plugin.changed', plugins: [{
        manifest, sourceType: 'builtin', sourcePath: PLUGIN_ROOT,
        enabled: true, status: 'active', loadedAt: nowFn(), lastError: null,
      }] }));
    },
    async invoke(method, routePath, body, params = {}) {
      const route = routes.get(`${method} ${routePath}`);
      if (!route) throw new Error(`Route not registered: ${method} ${routePath}`);
      const req: PluginHttpRequest = {
        method, path: routePath, query: {}, params, body, headers: {}, signal: new AbortController().signal,
      };
      return route.handler(req);
    },
    async disposeAll() {
      while (subscriptions.length > 0) await subscriptions.pop()?.dispose();
    },
  };
}

function makeWorkflowTestWeight(): Buffer {
  const header = Buffer.from(JSON.stringify({ w: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }), 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length), 0);
  return Buffer.concat([length, header, Buffer.alloc(4)]);
}

const sha256 = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

function makeRun(id: string, status: RunRecord['status'], extra: Partial<RunRecord> = {}, now = 1_000): RunRecord {
  return {
    id,
    pluginId: WORKFLOW_PLUGIN_ID,
    kind: 'train',
    title: id,
    status,
    providerId: 'stelaxis.compute-mock',
    session: null,
    logOffset: 0,
    config: {},
    metrics: {},
    autoStop: true,
    startedAt: now,
    updatedAt: now,
    finishedAt: ['completed', 'stopped', 'failed'].includes(status) ? now : null,
    ...extra,
  };
}

function createSchedulerRig(initialSettings: Partial<WorkflowSettings> = {}, startTime = 1_700_000_000_000, cancelJob?: WorkflowJobExecutor['cancelJob']) {
  let clock = startTime;
  const now = () => clock;
  const dataDir = makeTmpDir();
  const harness = createFakeHarness(dataDir, initialSettings, now);
  harness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(100))]);
  const sentNotifications: Array<{ title: string; body: string; eventType?: string; level: string }> = [];
  const store = new WorkflowQueueStore(dataDir, now);
  const dispatched: DispatchJobContext[] = [];
  let trainingReady: { available: boolean; reason?: string } = { available: true };
  let activeDispatches = 0;
  let maxConcurrentDispatches = 0;

  const notifier = createWorkflowNotifier({
    emitEvent: (ev) => {
      if (ev.type === 'notification') sentNotifications.push({ level: ev.level, title: ev.title, body: ev.body ?? '' });
      harness.emit(ev);
    },
    getSettings: () => ({
      webhookUrl: harness.ctx.settings.get<string>('webhookUrl', ''),
      webhookSecret: harness.ctx.settings.get<string>('webhookSecret', ''),
      webhookFormat: harness.ctx.settings.get<WorkflowSettings['webhookFormat']>('webhookFormat', 'auto'),
    }),
  });
  const trackedNotifier = {
    ...notifier,
    notify: async (ev: Parameters<typeof notifier.notify>[0], ov?: Parameters<typeof notifier.notify>[1]) => {
      const res = await notifier.notify(ev, ov);
      sentNotifications.push({ level: ev.level, title: ev.title, body: ev.body, eventType: ev.eventType });
      return res;
    },
  };

  const executor: WorkflowJobExecutor = {
    checkTrainingReady: () => trainingReady,
    verifyRelayCheckpoint: () => ({ state: 'ready' }), cancelJob,
    dispatchJob: async (dctx) => {
      activeDispatches += 1;
      maxConcurrentDispatches = Math.max(maxConcurrentDispatches, activeDispatches);
      dispatched.push(dctx);
      const runId = `run-${dispatched.length}`;
      harness.ctx.runs.createRun({
        id: runId, pluginId: WORKFLOW_PLUGIN_ID, kind: 'train', title: dctx.item.title,
        status: 'running', providerId: 'stelaxis.compute-mock', session: null, config: {}, metrics: {}, autoStop: true,
      });
      activeDispatches -= 1;
      return { runId, estimatedCu: dctx.item.estimatedCu };
    },
  };

  const scheduler = new WorkflowScheduler({
    ctx: harness.ctx,
    store,
    notifier: trackedNotifier,
    executor,
    getSettings: () => makeSettings({
      ...initialSettings,
      maxTotalCuBudget: harness.ctx.settings.get<number>('maxTotalCuBudget', initialSettings.maxTotalCuBudget ?? 50),
      minBalanceCu: harness.ctx.settings.get<number>('minBalanceCu', initialSettings.minBalanceCu ?? 5),
      defaultAutoRelay: harness.ctx.settings.get<boolean>('defaultAutoRelay', initialSettings.defaultAutoRelay ?? false),
    }),
    now,
  });

  return {
    dataDir, harness, store, scheduler, dispatched, sentNotifications,
    now,
    advance: (ms: number) => { clock += ms; },
    setTrainingReady: (r: { available: boolean; reason?: string }) => { trainingReady = r; },
    getMaxConcurrentDispatches: () => maxConcurrentDispatches,
    restartScheduler: () => new WorkflowScheduler({
      ctx: harness.ctx,
      store: new WorkflowQueueStore(dataDir, now),
      notifier: trackedNotifier,
      executor,
      getSettings: () => makeSettings(initialSettings),
      now,
    }),
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
}

describe('gridExpander: 12-cap, axis limits, determinism & safety', () => {
  it('accepts exact 12 combinations deterministically with collision-free titles', () => {
    const req = {
      batchName: 'anima-sweep',
      baseJobSpec: { dataset: 'ds1', learningRate: 1e-4 },
      axes: { learningRates: [5e-5, 1e-4], loraRanks: [16, 32], stepsList: [500, 1000, 1500] },
      maxCombinations: MAX_GRID_COMBINATIONS,
      estimatedCuPerJob: 5,
    };
    const p1 = expandGridSweep(req, { maxTotalCuBudget: 50 });
    const p2 = expandGridSweep(req, { maxTotalCuBudget: 50 });
    expect(p1.totalCombinations).toBe(12);
    expect(p1.batchId).toBe(p2.batchId);
    expect(p1.items.map((i) => i.title)).toEqual(p2.items.map((i) => i.title));
    expect(new Set(p1.items.map((i) => i.title)).size).toBe(12);
    expect(p1.estimatedTotalCu).toBe(60);
    expect(p1.exceedsCuBudget).toBe(true);
    expect(req.baseJobSpec.learningRate).toBe(1e-4);
  });

  it('rejects >12 combinations, maxCombinations > 12, and over-limit axes', () => {
    expect(() => validateGridSweepRequest({
      baseJobSpec: {}, axes: { learningRates: [1e-4, 2e-4], loraRanks: [8, 16, 32], stepsList: [500, 1000, 1500] }, maxCombinations: 12,
    })).toThrow(GridValidationError);
    expect(() => validateGridSweepRequest({
      baseJobSpec: {}, axes: { learningRates: [1e-4] }, maxCombinations: 13,
    })).toThrow(/12/);
    expect(() => validateGridSweepRequest({
      baseJobSpec: {}, axes: { learningRates: [1e-4, 2e-4, 3e-4], loraRanks: [8, 16] }, maxCombinations: 4,
    })).toThrow(GridValidationError);
    expect(() => validateGridSweepRequest({
      baseJobSpec: {}, axes: { learningRates: [1e-5, 2e-5, 3e-5, 4e-5, 5e-5] }, maxCombinations: 12,
    })).toThrow(GridValidationError);
    expect(() => validateGridSweepRequest({
      baseJobSpec: {}, axes: { loraRanks: [4, 8, 16, 32, 64] }, maxCombinations: 12,
    })).toThrow(GridValidationError);
    expect(() => validateGridSweepRequest({
      baseJobSpec: {}, axes: { stepsList: [200, 400, 800, 1200] }, maxCombinations: 12,
    })).toThrow(GridValidationError);
    expect(() => validateGridSweepRequest({
      baseJobSpec: {}, axes: { loraRanks: [16.5] }, maxCombinations: 12,
    })).toThrow(GridValidationError);
  });

  it('strips prototype-pollution keys when cloning baseJobSpec', () => {
    const raw = JSON.parse('{"title":"safe","__proto__":{"polluted":true},"constructor":"bad"}') as Record<string, unknown>;
    const preview = expandGridSweep({ baseJobSpec: raw, axes: { learningRates: [1e-4] }, maxCombinations: 12 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(preview.items[0]!.payload, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(preview.items[0]!.payload, 'constructor')).toBe(false);
  });
});

describe('notifier: HTTPS enforcement, SSRF blocking, secret redaction & zero live egress', () => {
  it('accepts public https URLs and rejects http, file, userinfo, and private/loopback SSRF targets', () => {
    expect(validateWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc').ok).toBe(true);
    expect(detectWebhookFormat('https://open.feishu.cn/open-apis/bot/v2/hook/abc')).toBe('feishu');
    expect(detectWebhookFormat('https://oapi.dingtalk.com/robot/send?access_token=abc')).toBe('dingtalk');
    expect(detectWebhookFormat('https://discord.com/api/webhooks/1/x')).toBe('discord');
    expect(detectWebhookFormat('https://hooks.example.com/notify')).toBe('generic');

    const badUrls = [
      '', 'http://hooks.example.com/a', 'file:///etc/passwd', 'ftp://example.com/a',
      'https://user:pass@hooks.example.com/a', 'https://localhost/h', 'https://sub.localhost/h',
      'https://127.0.0.1/h', 'https://127.0.0.2/h', 'https://10.0.0.5/h', 'https://172.16.0.1/h',
      'https://172.31.255.254/h', 'https://192.168.1.10/h', 'https://169.254.169.254/latest/meta-data',
      'https://0.0.0.0/h', 'https://[::1]/h', 'https://[::]/h', 'https://[::ffff:127.0.0.1]/h',
      'https://[::127.0.0.1]/h', 'https://[::169.254.169.254]/latest', 'https://[::10.0.0.1]/h',
      'https://[fc00::1]/h', 'https://[fe80::1]/h', 'https://[fe80::1%25eth0]/h', 'https://[ff02::1]/h',
      'https://foo.internal/h', 'https://ip6-localhost/h', 'https://ip6-loopback/h', 'https://instance-data/h',
    ];
    for (const bad of badUrls) expect(validateWebhookUrl(bad).ok, bad).toBe(false);
  });

  it('rejects a restricted address even among multiple DNS answers, without opening a connection', async () => {
    const resolve = vi.fn(async () => [{ address: '192.0.2.4', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    const deliver = webhookDelivery(url => validateWebhookUrl(url).ok, resolve);
    const opts = { method: 'POST' as const, url: 'https://hooks.example.test/event', body: '{}', headers: {}, timeoutMs: 800 };
    await expect(deliver(opts)).rejects.toThrow('受限');
    expect(resolve).toHaveBeenCalledExactlyOnceWith('hooks.example.test');
    resolve.mockResolvedValueOnce([{ address: '::ffff:10.0.0.1', family: 6 }]);
    await expect(deliver(opts)).rejects.toThrow('受限');
    await expect(deliver({ ...opts, url: 'http://127.0.0.1' })).rejects.toThrow('无效');
    expect(resolve).toHaveBeenCalledTimes(2);
  });
  it('redacts secrets everywhere and performs zero real fetch by default', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('MUST_NOT_CALL_FETCH'));
    const secret = 'super-webhook-secret-999';
    const raw = `secret=${secret} HF_TOKEN=hf_abc123456 Bearer my.jwt.tok Authorization: Token xyz https://hooks.example.com/x?token=qtok123&sig=s9`;
    const cleaned = redactSensitiveText(raw, [secret]);
    for (const leaked of [secret, 'hf_abc123456', 'my.jwt.tok', 'Token xyz', 'qtok123', 's9']) {
      expect(cleaned).not.toContain(leaked);
    }

    const emitted: StelaxisEvent[] = [];
    const offline = createWorkflowNotifier({
      emitEvent: (ev) => emitted.push(ev),
      getSettings: () => ({ webhookUrl: 'https://hooks.example.com/notify', webhookSecret: secret, webhookFormat: 'auto' }),
    });
    const offRes = await offline.notify({ level: 'error', title: `fail ${secret}`, body: 'HF_TOKEN=hf_secret987' });
    expect(offRes.desktopEmitted).toBe(true);
    expect(offRes.webhookAttempted).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(emitted)).not.toContain(secret);
    expect(JSON.stringify(emitted)).not.toContain('hf_secret987');

    const captured: WebhookTransportRequest[] = [];
    const mocked = createWorkflowNotifier({
      emitEvent: () => {},
      getSettings: () => ({ webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc', webhookSecret: secret, webhookFormat: 'auto' }),
      transport: async (req) => {
        captured.push(req);
        throw new Error(`network fail with ${secret} and Bearer topsecret`);
      },
    });
    const failRes = await mocked.notify({ level: 'warning', title: 'Alert', body: `token=${secret}`, metadata: { apiKey: 'plain-api-key-777', note: 'ok' }, timestamp: 123456 });
    expect(failRes.webhookAttempted).toBe(true);
    expect(failRes.webhookOk).toBe(false);
    expect(failRes.webhookFormat).toBe('feishu');
    expect(failRes.error).not.toContain(secret);
    expect(failRes.error).not.toContain('topsecret');
    expect(captured[0]!.body).not.toContain(secret);
    expect(captured[0]!.headers['X-Stelaxis-Signature-256']).toMatch(/^sha256=[0-9a-f]{64}$/);
    const genericMeta = formatWebhookPayload('generic', { level: 'info', title: 'T', body: 'B', metadata: { apiKey: 'plain-api-key-777', count: 2 } }) as { metadata: Record<string, unknown> };
    expect(genericMeta.metadata.apiKey).toBe('[REDACTED]');
    expect(genericMeta.metadata.count).toBe(2);
    const urlLeakNotifier = createWorkflowNotifier({
      emitEvent: () => {},
      getSettings: () => ({ webhookUrl: 'https://discord.com/api/webhooks/12345/super-path-token', webhookSecret: '', webhookFormat: 'auto' }),
      transport: async () => { throw new Error('POST https://discord.com/api/webhooks/12345/super-path-token failed'); },
    });
    const urlLeakRes = await urlLeakNotifier.notify({ level: 'error', title: 'T', body: 'B' });
    expect(urlLeakRes.error).not.toContain('super-path-token');
    expect(formatWebhookPayload('dingtalk', { level: 'info', title: 'T', body: 'B' })).toMatchObject({ msgtype: 'text' });
    expect(formatWebhookPayload('discord', { level: 'info', title: 'T', body: 'B' })).toHaveProperty('content');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('WorkflowScheduler: CU budget, relays, 5-min breaker, cancel, idempotency, balance & degradation', () => {
  it('pauses remaining queue when cumulative CU budget is reached', async () => {
    const rig = createSchedulerRig({ maxTotalCuBudget: 10 });
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'j1', payload: {}, estimatedCu: 6 });
    rig.advance(1);
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'j2', payload: {}, estimatedCu: 6 });
    expect(rig.dispatched).toHaveLength(1);

    await rig.scheduler.handleRunUpdated(makeRun('run-1', 'completed', {
      session: { id: 's-1', name: 's-1', providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'stopped', estimatedSpendCu: 10 },
      metrics: { loss: 0.21 },
    }, rig.now()));
    const snap = rig.scheduler.getSnapshot();
    expect(snap.paused).toBe(true);
    expect(snap.totalSpentCu).toBe(10);
    expect(snap.items.find((i) => i.title === 'j2')!.status).toBe('paused');
    expect(rig.dispatched).toHaveLength(1);
    expect(rig.sentNotifications.some((n) => n.eventType === 'budget_reached')).toBe(true);
  });

  it.each([false, true])('stores a grid diagnosis and preserves the budget gate (budget exhausted: %s)', async (exhausted) => {
    const rig = createSchedulerRig({ maxTotalCuBudget: 20 });
    const request = {
      batchName: 'diagnostic-grid', baseJobSpec: { steps: 100 },
      axes: { learningRates: [1e-3, 1e-4] },
      maxCombinations: 12, estimatedCuPerJob: 2, maxTotalCuBudget: 6,
      autoRelayOnDisconnect: true, notifyOnFinish: false,
    };
    const { items } = await rig.scheduler.enqueueGrid(request, expandGridSweep(request));
    expect(rig.dispatched).toHaveLength(1);
    const firstId = rig.dispatched[0]!.item.id;
    const nextId = items.find((item) => item.id !== firstId)!.id;
    const diagnosis = {
      code: 'NAN_LOSS', title: '损失异常', suggestion: '尝试减少学习率',
      rawEvidence: 'synthetic-secret-sentinel',
    } as const;

    if (!exhausted) {
      const prior = rig.harness.events.filter((event) => event.type === 'workflow.queue.updated').length;
      for (let i = 0; i < 2; i += 1) {
        await rig.scheduler.handleRunUpdated(makeRun('run-1', 'running', { metrics: { trainingDiagnostic: diagnosis } }, rig.now()));
      }
      expect(rig.harness.events.filter((event) => event.type === 'workflow.queue.updated')).toHaveLength(prior + 1);
    }

    const failed = makeRun('run-1', 'failed', {
      session: {
        id: 'mock-grid', name: 'mock-grid', hardware: 'L4', providerId: 'stelaxis.compute-mock',
        status: 'stopped', estimatedSpendCu: exhausted ? 6 : 2,
      },
      metrics: { message: '训练损失异常', trainingDiagnostic: exhausted ? diagnosis : null },
    }, rig.now());
    await rig.scheduler.handleRunUpdated(failed);
    await rig.scheduler.handleRunUpdated(failed);

    const reopened = new WorkflowQueueStore(rig.dataDir, rig.now);
    expect(reopened.buildComparisons().find((row) => row.queueId === firstId))
      .toMatchObject({ status: 'failed', diagnosticCode: 'NAN_LOSS' });
    expect(reopened.buildComparisons().find((row) => row.queueId === nextId)?.diagnosticCode).toBeUndefined();
    expect(fs.readFileSync(reopened.filePath, 'utf8')).not.toContain('synthetic-secret-sentinel');
    expect(reopened.getState().totalSpentCu).toBe(exhausted ? 6 : 2);
    expect(reopened.getItem(firstId)?.relayCount).toBe(0);
    expect(reopened.getItem(nextId)?.status).toBe(exhausted ? 'paused' : 'running');
    expect(rig.dispatched).toHaveLength(exhausted ? 1 : 2);
  });

  it('reopens an older queue and ignores an invalid stored diagnosis without losing the item', async () => {
    const rig = createSchedulerRig();
    const item = await rig.scheduler.enqueue({ kind: 'train_grid_sweep', title: 'legacy-grid', payload: {} });
    const readOlder = new WorkflowQueueStore(rig.dataDir, rig.now);
    expect(readOlder.getItem(item.id)?.metrics.diagnosticCode).toBeUndefined();
    const raw = JSON.parse(fs.readFileSync(rig.store.filePath, 'utf8')) as { items: Array<{ metrics: Record<string, unknown> }> };
    raw.items[0]!.metrics.diagnosticCode = 'invalid-private-input';
    fs.writeFileSync(rig.store.filePath, JSON.stringify(raw));
    const reopened = new WorkflowQueueStore(rig.dataDir, rig.now);
    expect(reopened.getItem(item.id)).toMatchObject({ title: 'legacy-grid', status: 'running' });
    expect(reopened.getItem(item.id)?.metrics.diagnosticCode).toBeUndefined();
  });

  it('caps auto-relay at MAX_AUTO_RELAYS (3) and never relays without checkpoint or on user stop', async () => {
    const rig = createSchedulerRig({ maxTotalCuBudget: 100 });
    const item = await rig.scheduler.enqueue({ kind: 'train_single', title: 'relay-job', payload: {}, autoRelayOnDisconnect: true });
    const disconnect = (id: string) => makeRun(id, 'failed', {
      metrics: {
        message: `disconnect-${id}`, failureKind: 'disconnect', relayEligible: true,
        lastSyncedCheckpoint: {
          runId: id, step: 200, localPath: `/verified/${id}/step-200.safetensors`, remotePath: '/content/ckpt-200',
          fileName: 'step-200.safetensors', verified: true, bytes: 256, sha256: 'a'.repeat(64), syncedAt: rig.now(),
        },
      } as RunRecord['metrics'],
    }, rig.now());
    for (let i = 1; i <= MAX_AUTO_RELAYS; i += 1) {
      await rig.scheduler.handleRunUpdated(disconnect(`run-${i}`));
      expect(rig.dispatched).toHaveLength(i + 1);
      expect(rig.dispatched[i]!.resumeCheckpointPath).toBe(`/verified/run-${i}/step-200.safetensors`);
    }
    await rig.scheduler.handleRunUpdated(disconnect('run-4'));
    const after4 = rig.store.getItem(item.id)!;
    expect(after4.status).toBe('failed');
    expect(after4.relayCount).toBe(MAX_AUTO_RELAYS);
    expect(after4.lastError).toContain('3');
    expect(rig.dispatched).toHaveLength(4);

    // No checkpoint: must NOT auto-relay
    const noCkpt = await rig.scheduler.enqueue({ kind: 'train_single', title: 'no-ckpt', payload: {}, autoRelayOnDisconnect: true });
    await rig.scheduler.handleRunUpdated(makeRun('run-5', 'failed', { metrics: { message: 'gpu-lost' } }, rig.now()));
    expect(rig.store.getItem(noCkpt.id)!.status).toBe('failed');
    expect(rig.store.getItem(noCkpt.id)!.relayCount).toBe(0);
    expect(rig.dispatched).toHaveLength(5);

    // User cancel / stopped (even WITH checkpoint): must NOT auto-relay
    const stoppedJob = await rig.scheduler.enqueue({ kind: 'train_single', title: 'user-stop', payload: {}, autoRelayOnDisconnect: true });
    rig.scheduler.handleCheckpointSaved({ runId: 'run-6', step: 100, remotePath: '/content/ckpt-100' });
    await rig.scheduler.handleRunUpdated(makeRun('run-6', 'stopped', { metrics: { message: 'user stopped' } }, rig.now()));
    expect(rig.store.getItem(stoppedJob.id)!.status).toBe('cancelled');
    expect(rig.store.getItem(stoppedJob.id)!.userCancelled).toBe(true);
    expect(rig.store.getItem(stoppedJob.id)!.relayCount).toBe(0);
    expect(rig.dispatched).toHaveLength(6);
  });

  it('trips after three consecutive matching reasons across scheduling windows and requires explicit reset', async () => {
    const rig = createSchedulerRig({ maxTotalCuBudget: 100 });
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'a', payload: {} });
    rig.advance(1);
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'b', payload: {} });
    rig.advance(1);
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'c', payload: {} });

    // Different reasons within 5 min do NOT trip
    await rig.scheduler.handleRunUpdated(makeRun('run-1', 'failed', { metrics: { message: 'CUDA OOM' } }, rig.now()));
    expect(rig.scheduler.getSnapshot().circuitBreaker.tripped).toBe(false);
    rig.advance(60_000);
    await rig.scheduler.handleRunUpdated(makeRun('run-2', 'failed', { metrics: { message: 'Token invalid' } }, rig.now()));
    expect(rig.scheduler.getSnapshot().circuitBreaker.tripped).toBe(false);

    // The second matching failure alone cannot trip the default threshold.
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'd', payload: {} });
    rig.advance(1);
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'e', payload: {} });
    rig.advance(CONSECUTIVE_FAILURE_WINDOW_MS + 1);
    await rig.scheduler.handleRunUpdated(makeRun('run-3', 'failed', { metrics: { message: '  token   invalid ' } }, rig.now()));
    expect(rig.scheduler.getSnapshot().circuitBreaker.tripped).toBe(false);

    // Three consecutive failures must pause the queue, regardless of job duration.
    rig.advance(CONSECUTIVE_FAILURE_WINDOW_MS);
    await rig.scheduler.handleRunUpdated(makeRun('run-4', 'failed', { metrics: { message: 'TOKEN INVALID' } }, rig.now()));
    const trippedSnap = rig.scheduler.getSnapshot();
    expect(trippedSnap.circuitBreaker.tripped).toBe(true);
    expect(trippedSnap.paused).toBe(true);
    expect(trippedSnap.items.find((i) => i.title === 'e')!.status).toBe('paused');
    expect(rig.dispatched).toHaveLength(4);
    expect(rig.sentNotifications.some((n) => n.eventType === 'circuit_breaker')).toBe(true);

    await expect(rig.scheduler.resume(false)).rejects.toThrow('重置');
    const resumed = await rig.scheduler.resume(true);
    expect(resumed.circuitBreaker.tripped).toBe(false);
    expect(resumed.paused).toBe(false);
    expect(rig.dispatched).toHaveLength(5);
  });

  it('prevents duplicate dispatch on duplicate events, restart recovery, paused state & enforces concurrency=1', async () => {
    const rig = createSchedulerRig({ maxTotalCuBudget: 100 });
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'j1', payload: {}, estimatedCu: 4 });
    rig.advance(1);
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'j2', payload: {}, estimatedCu: 4 });
    expect(rig.dispatched).toHaveLength(1);
    expect(rig.getMaxConcurrentDispatches()).toBe(1);

    // Duplicate terminal run.updated & late non-terminal update must be ignored once terminal
    const done1 = makeRun('run-1', 'completed', {
      session: { id: 's-1', name: 's-1', providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'stopped', estimatedSpendCu: 4 },
      metrics: { loss: 0.3 },
    }, rig.now());
    await Promise.all([rig.scheduler.handleRunUpdated(done1), rig.scheduler.handleRunUpdated(done1)]);
    await rig.scheduler.handleRunUpdated(makeRun('run-1', 'running', { metrics: { loss: 9.9, step: 999 } }, rig.now()));
    expect(rig.store.listItems().find((i) => i.title === 'j1')!.metrics.finalLoss).toBe(0.3);
    expect(rig.store.getState().totalSpentCu).toBe(4);
    expect(rig.dispatched).toHaveLength(2);

    // Restart while run-2 is still active must NOT re-dispatch
    const restarted = rig.restartScheduler();
    await restarted.reconcileOnStartup();
    expect(rig.dispatched).toHaveLength(2);

    // Pausing prevents next job dispatch even after active job completes
    await rig.scheduler.pause('maintenance');
    rig.advance(1);
    await rig.scheduler.enqueue({ kind: 'train_single', title: 'j3', payload: {}, estimatedCu: 4 });
    await rig.scheduler.handleRunUpdated(makeRun('run-2', 'completed', {
      session: { id: 's-2', name: 's-2', providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'stopped', estimatedSpendCu: 4 },
    }, rig.now()));
    expect(rig.dispatched).toHaveLength(2);
    expect(rig.store.getCounts().paused).toBe(1);

    // Cancel running item enters cancelling first; blocks late failed event from relaying after stopped/failed terminal
    await rig.scheduler.resume(true);
    expect(rig.dispatched).toHaveLength(3);
    const j3 = rig.store.listItems().find((i) => i.title === 'j3')!;
    const cancelling = await rig.scheduler.cancelItem(j3.id, 'manual');
    expect(cancelling?.status).toBe('cancelling');
    await rig.scheduler.handleRunUpdated(makeRun('run-3', 'failed', { metrics: { message: 'late-error' } }, rig.now()));
    expect(rig.store.getItem(j3.id)!.status).toBe('cancelled');
    expect(rig.dispatched).toHaveLength(3);
    // Restart with missing local run record preserves activeRunId without converging to terminal or blind re-dispatch
    const ghostRig = createSchedulerRig({ maxTotalCuBudget: 100 });
    const ghostItem = await ghostRig.scheduler.enqueue({ kind: 'train_single', title: 'ghost', payload: {} });
    ghostRig.harness.runs.delete('run-1');
    const ghostRestarted = ghostRig.restartScheduler();
    await ghostRestarted.reconcileOnStartup();
    const ghostAfter = ghostRestarted.getSnapshot().items.find((i) => i.id === ghostItem.id);
    expect(ghostAfter?.status).toBe('running');
    expect(ghostAfter?.activeRunId).toBe('run-1');
    expect(ghostRig.dispatched).toHaveLength(1);
  });

  it('backs off unknown balances, ignores a refresh echo and wakes immediately on a real compute change', async () => {
    const rig = createSchedulerRig();
    let balance:number|null=null;
    const lookup=vi.fn(async()=>{
      void rig.scheduler.computeChanged();
      return makeHealthyOverview(balance);
    });
    rig.harness.setComputeProviders([makeComputeProvider(lookup)]);
    await rig.scheduler.enqueue({ kind: 'train_single', title:'offline', payload:{} });
    for(let i=0;i<12;i++){rig.advance(5_000);await rig.scheduler.tick();}
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(rig.dispatched).toHaveLength(0);
    balance=20;
    await rig.scheduler.computeChanged();
    expect(rig.dispatched).toHaveLength(1);
  });

  it.each(['HTTP 503', 'HTTP 412', '无可用 GPU'])('requeues %s without tripping the training breaker',async message=>{
    const rig=createSchedulerRig({failureThreshold:1});
    const item=await rig.scheduler.enqueue({kind:'train_single',title:'capacity',payload:{}});
    const run=makeRun('run-1','failed',{metrics:{message}},rig.now());
    await rig.scheduler.handleRunUpdated(run);
    const waiting=rig.store.getItem(item.id)!;
    expect(waiting.status).toBe('waiting_schedule');
    expect(waiting.scheduleAt).toBeGreaterThan(rig.now());
    expect(rig.store.getState().circuitBreaker.recentFailures).toHaveLength(0);
    rig.advance(30_000);
    await rig.scheduler.tick();
    expect(rig.dispatched).toHaveLength(2);
    expect(rig.dispatched[0]!.idempotencyKey).not.toBe(rig.dispatched[1]!.idempotencyKey);
  });

  it('blocks blind dispatch when balance is unknown/stale/overview fails and degrades cleanly when providers absent', async () => {
    const rig = createSchedulerRig({ maxTotalCuBudget: 50, minBalanceCu: 5 });
    // Null balanceCu blocks dispatch
    rig.harness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(null))]);
    const item = await rig.scheduler.enqueue({ kind: 'train_single', title: 'gated', payload: {} });
    expect(rig.dispatched).toHaveLength(0);
    expect(rig.store.getItem(item.id)!.blockedReason).toContain('未知');

    // Overview throw blocks dispatch
    rig.harness.setComputeProviders([makeComputeProvider(async () => { throw new Error('overview timeout'); })]);
    await rig.scheduler.tick();
    expect(rig.dispatched).toHaveLength(0);
    expect(rig.store.getItem(item.id)!.blockedReason).toContain('探测失败');

    // Stale balance blocks dispatch
    rig.harness.setComputeProviders([makeComputeProvider(async () => ({
      ...makeHealthyOverview(20), accounts: [{ id: 'acct-a', label: 'A', active: true, balanceCu: 20, usageStale: true }],
    }))]);
    await rig.scheduler.tick();
    expect(rig.dispatched).toHaveLength(0);

    // Active account ID mismatch fails closed instead of falling back to accounts[0]
    rig.harness.setComputeProviders([makeComputeProvider(async () => ({
      ...makeHealthyOverview(20), activeAccountId: 'acct-missing', accounts: [{ id: 'acct-other', label: 'Other', active: false, balanceCu: 99 }],
    }))]);
    await rig.scheduler.tick();
    expect(rig.dispatched).toHaveLength(0);
    expect(rig.store.getItem(item.id)!.blockedReason).toContain('状态不明');

    // Absent ComputeProvider degrades gracefully without crash
    rig.harness.setComputeProviders([]);
    expect(rig.scheduler.getCapabilities().computeAvailable).toBe(false);
    // Absent trainer/training capability retains queue and stays blocked even after training returns while compute is absent
    rig.setTrainingReady({ available: false, reason: '等待训练插件启用' });
    await rig.scheduler.tick();
    expect(rig.dispatched).toHaveLength(0);
    expect(rig.store.getItem(item.id)!.blockedReason).toBe('等待训练插件启用');
    expect(rig.store.listItems()).toHaveLength(1);

    rig.setTrainingReady({ available: true });
    await rig.scheduler.tick();
    expect(rig.dispatched).toHaveLength(0);
    expect(rig.store.getItem(item.id)!.blockedReason).toContain('算力池');

    rig.harness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(20))]);
    await rig.scheduler.tick();
    expect(rig.dispatched).toHaveLength(1);
  });

  it('will not switch using a stale session list or spend the balance floor', async () => {
    const rig = createSchedulerRig({minBalanceCu:5});
    const switchAccount = vi.fn(async () => ({ok:true,message:'ok'}));
    rig.harness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(5,{
      sessionsFresh:false, accounts:[{id:'acct-a',label:'A',active:true,balanceCu:5},
        {id:'acct-b',label:'B',active:false,balanceCu:50}],
    }), switchAccount)]);
    const item=await rig.scheduler.enqueue({kind:'train_single',title:'hold',payload:{},autoSwitchAccountOnLowCu:true});
    expect(switchAccount).not.toHaveBeenCalled();
    expect(rig.store.getItem(item.id)?.blockedReason).toContain('会话状态未核实');
    expect(rig.dispatched).toHaveLength(0);
  });

  it('switches account on low balance when enabled and respects scheduleAt ordering', async () => {
    const switchedTo: string[] = [];
    let activeAccountId = 'acct-low';
    const rig = createSchedulerRig({ maxTotalCuBudget: 50, minBalanceCu: 10 });
    rig.harness.setComputeProviders([makeComputeProvider(
      async () => ({
        providerId: 'stelaxis.compute-mock', connected: true, canMutate: true, sessionsFresh: true, activeAccountId,
        accounts: [
          { id: 'acct-low', label: 'Low', active: activeAccountId === 'acct-low', balanceCu: 2 },
          { id: 'acct-rich', label: 'Rich', active: activeAccountId === 'acct-rich', balanceCu: 40 },
        ],
        sessions: [], forwards: [], totalBalanceCu: 42,
      }),
      async (id) => { switchedTo.push(id); activeAccountId = id; return { ok: true, message: 'switched' }; },
    )]);

    const futureAt = rig.now() + 60_000;
    const scheduled = await rig.scheduler.enqueue({ kind: 'train_single', title: 'later', payload: {}, scheduleAt: futureAt, autoSwitchAccountOnLowCu: true });
    expect(scheduled.status).toBe('waiting_schedule');
    expect(rig.dispatched).toHaveLength(0);
    expect(rig.store.listSdkQueue()[0]!.status).toBe('queued');

    rig.advance(59_999);
    await rig.scheduler.tick();
    expect(rig.dispatched).toHaveLength(0);

    rig.advance(1);
    await rig.scheduler.tick();
    expect(switchedTo).toEqual(['acct-rich']);
    expect(rig.dispatched).toHaveLength(1);
    expect(rig.dispatched[0]!.accountId).toBe('acct-rich');
  });

  it('holds an unconfirmed low-CU switch through repeated events, then issues one bound dispatch', async () => {
    const rig = createSchedulerRig({ maxTotalCuBudget: 50, minBalanceCu: 10 });
    let active = 'acct-low';
    const switchFn = vi.fn(async () => ({ ok: true, message: 'accepted' }));
    const provider = makeComputeProvider(
      async () => ({
        ...makeHealthyOverview(42), activeAccountId: active,
        accounts: [
          { id: 'acct-low', label: 'Low', active: active === 'acct-low', balanceCu: 2 },
          { id: 'acct-rich', label: 'Rich', active: active === 'acct-rich', balanceCu: 40 },
        ],
      }),
      switchFn,
    );
    rig.harness.setComputeProviders([provider]);
    const job = await rig.scheduler.enqueue({ kind: 'train_single', title: 'bound-switch', payload: {}, autoSwitchAccountOnLowCu: true });
    expect(switchFn).toHaveBeenCalledExactlyOnceWith('acct-rich');
    expect(rig.store.getItem(job.id)?.blockedReason).toContain('未核实');
    await Promise.all([rig.scheduler.tick(), rig.scheduler.tick(), rig.scheduler.tick()]);
    expect(switchFn).toHaveBeenCalledTimes(1);
    expect(rig.dispatched).toHaveLength(0);
    active = 'acct-rich';
    await Promise.all([rig.scheduler.computeChanged(), rig.scheduler.tick()]);
    expect(rig.dispatched.map(({ accountId }) => accountId)).toEqual(['acct-rich']);
    expect(switchFn).toHaveBeenCalledTimes(1);

    const bound = createSchedulerRig({ maxTotalCuBudget: 50, minBalanceCu: 10 });
    bound.harness.setComputeProviders([provider]);
    const rejected = await bound.scheduler.enqueue({
      kind: 'train_single', title: 'explicit', payload: { expectedAccountId: 'acct-low' }, autoSwitchAccountOnLowCu: true,
    });
    expect(bound.store.getItem(rejected.id)?.blockedReason).toContain('不一致');
    expect(bound.dispatched).toHaveLength(0);
    expect(switchFn).toHaveBeenCalledTimes(1);
  });

  it('P18 forwards concurrent cancellation once, honors a rejection retry, and persists a successful receipt', async () => {
    let settleFirst: ((result: { accepted: boolean; error?: string }) => void) | undefined;
    let settleRetry: ((result: { accepted: boolean; error?: string }) => void) | undefined;
    const cancel = vi.fn<NonNullable<WorkflowJobExecutor['cancelJob']>>()
      .mockImplementationOnce(() => new Promise((resolve) => { settleFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { settleRetry = resolve; }))
      .mockResolvedValue({ accepted: true });
    const rig = createSchedulerRig({}, 1_700_000_000_000, cancel);
    const item = await rig.scheduler.enqueue({ kind: 'train_single', title: 'p18-cancel', payload: {} });
    const first = rig.scheduler.cancelItem(item.id, '取消');
    const duplicate = rig.scheduler.cancelItem(item.id, '再次取消');
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    settleFirst?.({ accepted: false, error: '训练服务暂未接受' });
    const rejected = await Promise.all([first, duplicate]);
    expect(rejected.every((row) => row?.status === 'cancelling' && row.cancelRequestStatus === 'failed')).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);

    const retry = rig.scheduler.cancelItem(item.id, '重试取消');
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
    const duringRetry = rig.restartScheduler();
    try {
      expect(await duringRetry.cancelItem(item.id, '重启期间的重复取消')).toMatchObject({ status: 'cancelling', cancelRequestStatus: 'pending' });
      expect(cancel).toHaveBeenCalledTimes(2);
    } finally {
      settleRetry?.({ accepted: true });
      duringRetry.dispose();
    }
    expect(await retry).toMatchObject({ status: 'cancelling', cancelRequestStatus: 'accepted' });
    const restarted = rig.restartScheduler();
    expect(await restarted.cancelItem(item.id, '已受理重复取消')).toMatchObject({ cancelRequestStatus: 'accepted' });
    expect(cancel).toHaveBeenCalledTimes(2);

    await restarted.handleRunUpdated(makeRun('run-1', 'stopped', {}, rig.now()));
    expect(await restarted.cancelItem(item.id, '终态重复取消')).toMatchObject({ status: 'cancelled' });
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('P18 keeps an uncertain cancellation closed after restart', async () => {
    const cancel = vi.fn<NonNullable<WorkflowJobExecutor['cancelJob']>>().mockRejectedValue(new Error('transport lost'));
    const rig = createSchedulerRig({}, 1_700_000_000_000, cancel);
    const item = await rig.scheduler.enqueue({ kind: 'train_single', title: 'p18-cancel-unknown', payload: {} });
    expect(await rig.scheduler.cancelItem(item.id, '取消')).toMatchObject({ status: 'cancelling', cancelRequestStatus: 'pending' });
    const restarted = rig.restartScheduler();
    expect(await restarted.cancelItem(item.id, '请求结果待核对')).toMatchObject({ status: 'cancelling', cancelRequestStatus: 'pending' });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('P18 leaves an old cancelling queue item with no receipt untouched', async () => {
    const cancel = vi.fn<NonNullable<WorkflowJobExecutor['cancelJob']>>().mockResolvedValue({ accepted: true });
    const rig = createSchedulerRig({}, 1_700_000_000_000, cancel);
    const item = await rig.scheduler.enqueue({ kind: 'train_single', title: 'p18-legacy-cancelling', payload: {} });
    rig.store.mutateItem(item.id, (saved) => {
      saved.status = 'cancelling';
      saved.cancelRequested = true;
      saved.userCancelled = true;
      delete saved.cancelRequestStatus;
    });
    const restarted = rig.restartScheduler();
    const result = await restarted.cancelItem(item.id, '重复取消');
    expect(result?.status).toBe('cancelling');
    expect(result?.cancelRequestStatus).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('P18 does not forward a cancel when the underlying run is already cancelling', async () => {
    const cancel = vi.fn<NonNullable<WorkflowJobExecutor['cancelJob']>>().mockResolvedValue({ accepted: true });
    const rig = createSchedulerRig({}, 1_700_000_000_000, cancel);
    const item = await rig.scheduler.enqueue({ kind: 'train_single', title: 'p18-trainer-cancelling', payload: {} });
    rig.harness.ctx.runs.updateRun('run-1', { status: 'cancelling' });
    expect(await rig.scheduler.cancelItem(item.id, '取消')).toMatchObject({ status: 'cancelling', cancelRequestStatus: 'accepted' });
    expect(cancel).not.toHaveBeenCalled();
  });

  it('blocks low-CU account switching while a connection or a G4 session is present', async () => {
    const rig = createSchedulerRig({ maxTotalCuBudget: 50, minBalanceCu: 10 });
    const switchFn = vi.fn(async () => ({ ok: true, message: 'unexpected' }));
    let overview: ComputeOverview = {
      ...makeHealthyOverview(42), activeAccountId: 'acct-low',
      accounts: [
        { id: 'acct-low', label: 'Low', active: true, balanceCu: 2 },
        { id: 'acct-rich', label: 'Rich', active: false, balanceCu: 40 },
      ],
      forwards: [{ localPort: 8188, remotePort: 8188, sessionName: 'existing-workload', url: 'http://127.0.0.1:8188', state: 'up' }],
    };
    rig.harness.setComputeProviders([makeComputeProvider(async () => overview, switchFn)]);
    const item = await rig.scheduler.enqueue({ kind: 'train_single', title: 'blocked-switch', payload: {}, autoSwitchAccountOnLowCu: true });
    expect(rig.store.getItem(item.id)?.blockedReason).toContain('端口转发');
    expect(rig.store.getState().circuitBreaker.tripped).toBe(true);
    overview = {
      ...overview, forwards: [],
      sessions: [{ id: 'held', name: 'held', providerId: overview.providerId, hardware: 'unknown', gpuName: 'NVIDIA RTX PRO 6000', status: 'running' }],
    };
    await rig.scheduler.tick();
    expect(rig.store.getItem(item.id)?.blockedReason).toContain('端口转发');
    await rig.scheduler.resume(true);
    expect(rig.store.getItem(item.id)?.blockedReason).toContain('G4');
    expect(rig.store.getState().circuitBreaker.tripped).toBe(true);
    expect(switchFn).not.toHaveBeenCalled();
    expect(rig.dispatched).toHaveLength(0);
  });

  it('recovers corrupt queue store JSON safely without crashing', () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'workflow-queue.json'), '{broken json', 'utf8');
    const store = new WorkflowQueueStore(dir, () => 1000);
    expect(store.listItems()).toEqual([]);
    expect(fs.readdirSync(dir).some((f) => f.includes('.corrupt.'))).toBe(true);
  });
});

describe('Plugin server integration, REST routes, WorkflowAutomationPort, hot reload & client hygiene', () => {
  it('registers port, queue and pipeline routes, diagnostics, handles hot reload & zero setInterval in client', async () => {
    const dataDir = makeTmpDir();
    const harness = createFakeHarness(dataDir, { webhookUrl: 'https://hooks.example.com/ok', webhookSecret: 'top-secret-key' });
    const plugin = createWorkflowPlugin({
      disableInterval: false,
      webhookTransport: async () => ({ ok: true, status: 200 }),
    });
    await harness.activateWorkflow(plugin);
    expect(harness.intervals).toHaveLength(1);
    expect(harness.routes.size).toBe(16);
    const comfyTargetsRes = await harness.invoke('GET', '/comfy-targets');
    expect((comfyTargetsRes.body as { ok: boolean; items: unknown[] })).toEqual({ ok: true, items: [] });

    const port = harness.getWorkflowPort();
    expect(port?.id).toBe(WORKFLOW_PLUGIN_ID);
    const { queueId } = await port!.enqueue({ kind: 'train_single', title: 'via-port', payload: {} });
    expect((await port!.listQueue()).map((q) => q.id)).toContain(queueId);

    const badGrid = await harness.invoke('POST', '/grid-preview', { baseJobSpec: {}, axes: { learningRates: [1e-4] }, maxCombinations: 13 });
    expect(badGrid.status).toBe(400);
    const badHook = await harness.invoke('POST', '/notify-test', { webhookUrl: 'http://127.0.0.1/hook' });
    expect(badHook.status).toBe(400);
    const okHook = await harness.invoke('POST', '/notify-test', { title: 'ping' });
    expect((okHook.body as { ok: boolean }).ok).toBe(true);

    const stateRes = await harness.invoke('GET', '/state');
    const snap = stateRes.body as WorkflowStateSnapshot;
    expect(snap.webhookConfigured).toBe(true);
    expect(JSON.stringify(snap)).not.toContain('top-secret-key');
    const diagText = JSON.stringify(await harness.diagnostics[0]!());
    expect(diagText).not.toContain('top-secret-key');

    const missCancel = await harness.invoke('POST', '/queue/:id/cancel', {}, { id: 'nope' });
    expect(missCancel.status).toBe(404);
    const gridEnq = await harness.invoke('POST', '/grid-enqueue', {
      batchName: 'b1', baseJobSpec: {}, axes: { learningRates: [5e-5, 1e-4], loraRanks: [16] }, maxCombinations: 12,
    });
    const gridItems = (gridEnq.body as { items: WorkflowQueueItem[] }).items;
    expect(gridItems).toHaveLength(2);
    const queueRes = await harness.invoke('GET', '/queue');
    expect((queueRes.body as { ok: boolean; items: WorkflowQueueItem[] }).ok).toBe(true);
    expect((queueRes.body as { items: WorkflowQueueItem[] }).items.length).toBeGreaterThanOrEqual(3);
    const prio = await harness.invoke('POST', '/queue/:id/prioritize', {}, { id: gridItems[1]!.id });
    expect((prio.body as { ok: boolean }).ok).toBe(true);
    const paused = await harness.invoke('POST', '/pause', { reason: 'check' });
    expect((paused.body as { state: WorkflowStateSnapshot }).state.paused).toBe(true);
    const resumed = await harness.invoke('POST', '/resume', { resetCircuitBreaker: true });
    expect((resumed.body as { state: WorkflowStateSnapshot }).state.paused).toBe(false);
    await flushMicrotasks();

    // Hot disable & re-activate on same dataDir preserves queue without losing records
    await harness.disposeAll();
    expect(harness.getWorkflowPort()).toBeNull();
    expect(harness.intervals).toHaveLength(0);
    const harness2 = createFakeHarness(dataDir);
    await harness2.activateWorkflow(createWorkflowPlugin({ disableInterval: true }));
    const q2 = await harness2.getWorkflowPort()!.listQueue();
    expect(q2.length).toBeGreaterThanOrEqual(3);
    await harness2.disposeAll();

    // plugin.changed disabling training workload retains queue and resuming dispatches per intent
    const harness3 = createFakeHarness(makeTmpDir());
    const dsDir3 = makeTmpDir();
    fs.writeFileSync(path.join(dsDir3, 'img.txt'), 'trigger', 'utf8');
    const dsRec3 = { id: 'ds-1', name: 'ds1', localPath: dsDir3, importMode: 'folder' as const, fileCount: 1, totalBytes: 7, createdAt: 1_000 };
    harness3.setDatasetProviders([{ id: 'stelaxis.dataset-mock', listDatasets: async () => [dsRec3], getDataset: async (id) => (id === 'ds-1' ? dsRec3 : null) }]);
    harness3.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    harness3.setTrainingWorkloads([{
      id: 'ext.trainer-mock',
      startTraining: async (_payload, opts) => {
        const id = 'run-recovered';
        harness3.ctx.runs.createRun({
          id, pluginId: 'ext.trainer-mock', kind: 'train', title: 'wait-trainer',
          status: 'running', providerId: 'stelaxis.compute-mock', session: null,
          config: { _idempotencyKey: opts?.idempotencyKey }, metrics: {}, autoStop: true,
        });
        return { accepted: true, runId: id };
      },
      cancelTraining: async () => ({ accepted: true }),
      findRunByIdempotencyKey: async (key) => harness3.ctx.runs.listRuns({ limit: 50 }).find((r) => r.config._idempotencyKey === key) ?? null,
    }]);
    await harness3.activateWorkflow(createWorkflowPlugin({ disableInterval: true }));
    const trainerManifest = {
      id: 'ext.trainer-mock', name: 'Trainer', version: '1.0.0', apiVersion: '2', category: 'workload',
      description: '', entry: {}, contributes: { group: 'training', navItems: [], topbarWidget: false, settings: [] }, permissions: [],
    } as PluginManifest;
    const mkTrainerDesc = (status: 'active' | 'disabled') => ({
      manifest: trainerManifest, sourceType: 'builtin' as const, sourcePath: '/v', enabled: status === 'active', status, lastError: null, loadedAt: 1,
    });
    harness3.emit({ type: 'plugin.changed', plugins: [mkTrainerDesc('disabled')] });
    await flushMicrotasks();
    const blockedJob = await harness3.getWorkflowPort()!.enqueue({ kind: 'train_single', title: 'wait-trainer', payload: { datasetId: 'ds-1' } });
    const blockedState = (await harness3.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    const blockedItem = blockedState.items.find((i) => i.id === blockedJob.queueId)!;
    expect(blockedItem.status).toBe('queued');
    expect(blockedItem.blockedReason).toContain('训练');
    harness3.emit({ type: 'plugin.changed', plugins: [mkTrainerDesc('active')] });
    await flushMicrotasks();
    const recoveredState = (await harness3.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    expect(recoveredState.items.find((i) => i.id === blockedJob.queueId)?.status).toBe('running');
    await harness3.disposeAll();

    // Client static hygiene: zero setInterval, zero runtime zod, P02 exports only
    const clientSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', 'client.tsx'), 'utf8');
    expect(clientSrc).not.toMatch(/\bsetInterval\b/);
    expect(clientSrc).not.toMatch(/from\s+['"]zod['"]/);
    expect(clientSrc).toContain('host.subscribe');
    const buildScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build-plugins.mjs'), 'utf8');
    for (const pkg of ['@stelaxis/ui', 'lucide-react'] as const) {
      const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const allowed = new Set(
        buildScript.match(new RegExp(`args\\.path === '${escaped}'[\\s\\S]*?export const \\{([^}]+)\\} = mod;`))![1]!
          .split(',').map((s) => s.trim()).filter(Boolean),
      );
      const imported = clientSrc.match(new RegExp(`import\\s+\\{([^}]+)\\}\\s+from\\s+['"]${escaped}['"]`))![1]!
        .split(',').map((s) => s.trim()).filter(Boolean);
      for (const name of imported) expect(allowed.has(name), `${pkg}:${name}`).toBe(true);
    }
  });
});

describe('P13 0021 repair: real trainer-studio integration, cancel-wait-terminal, 8 CU once & crash idempotency', () => {
  it('connects default executor straight to real trainer-studio, preserves ignoreCancel and shouldAutoStopAfterFinish', async () => {
    const rootDir = makeTmpDir();
    const datasetDir = path.join(rootDir, 'ds');
    fs.mkdirSync(datasetDir, { recursive: true });
    fs.writeFileSync(path.join(datasetDir, 'caption.txt'), 'trigger', 'utf8');

    const harness = createFakeHarness(path.join(rootDir, 'wf'));
    const execCalls: Array<{ session: string; cmd: string; ignoreCancel: boolean }> = [];
    const released: string[] = [];
    let sessionSeq = 0;
    let forceReused = false;

    const computeProvider: ComputeProvider = {
      ...makeComputeProvider(async () => makeHealthyOverview(30)),
      acquire: async (req) => {
        sessionSeq += 1;
        return {
          id: `s-${sessionSeq}`,
          endpoint:'mock-ep-'+sessionSeq,startedAt:'mock-time-'+sessionSeq,
          name: `gpu-${sessionSeq}`,
          providerId: 'stelaxis.compute-mock',
          accountId: 'acct-a',
          hardware: req.hardware || 'L4',
          status: 'running',
          reused: Boolean(req.reuseSession || forceReused),
          estimatedSpendCu: 0,
        };
      },
      release: async (session) => { released.push(session.name); },
      packAndUploadDir: async () => ({ archiveBytes: 512, fileCount: 1 }),
      downloadAndExtractDir: async () => ({ downloadedBytes: 0, fileCount: 0 }),
      exec: async (session, cmd, execOpts) => {
        execCalls.push({ session: session.name, cmd, ignoreCancel: Boolean(execOpts?.ignoreCancel) });
        const receipt=cmd.match(/STELAXIS_COMPAT_STARTED:[0-9a-f-]{36}/)?.[0];
        if(receipt)return {ok:true,exitCode:0,stdout:receipt,stderr:''};
        if (cmd.includes('STELAXIS_POLL:')) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 200);
            execOpts?.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          return { ok: true, exitCode: 0, stdout: `STELAXIS_POLL:${JSON.stringify({ offset: 0, size: 0, alive: true, rc: null, chunk: '', partial: false })}\n`, stderr: '' };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const datasetRecord = {
      id: 'ds-1',
      name: 'ds1',
      localPath: datasetDir,
      importMode: 'folder' as const,
      fileCount: 1,
      totalBytes: 7,
      createdAt: 1_000,
    };
    const datasetProvider: DatasetProvider = {
      id: 'stelaxis.dataset-mock',
      listDatasets: async () => [datasetRecord],
      getDataset: async (id) => (id === 'ds-1' ? datasetRecord : null),
    };
    confirmedTrainingSessionFixture(computeProvider);
    harness.setComputeProviders([computeProvider]);
    harness.setDatasetProviders([datasetProvider]);

    const origUpdateRun = harness.ctx.runs.updateRun.bind(harness.ctx.runs);
    const syncedCtx: PluginContext = {
      ...harness.ctx,
      pluginId: 'stelaxis.trainer-studio',
      runs: {
        ...harness.ctx.runs,
        updateRun: (id, patch) => {
          const next = origUpdateRun(id, patch);
          if (next) harness.emit({ type: 'run.updated', run: next });
          return next;
        },
      },
    };
    await trainerPlugin.activate(syncedCtx);
    expect(harness.getTrainingWorkload()?.id).toBe('stelaxis.trainer-studio');

    await harness.activateWorkflow(createWorkflowPlugin({ disableInterval: true }));
    const aRes = await harness.invoke('POST', '/queue', { title: 'job-A', kind: 'train_single', payload: { engineId: 'stelaxis.engine-mock', datasetId: 'ds-1' } });
    const bRes = await harness.invoke('POST', '/queue', { title: 'job-B', kind: 'train_single', payload: { engineId: 'stelaxis.engine-mock', datasetId: 'ds-1' } });
    const aItem = (aRes.body as { item: WorkflowQueueItem }).item;
    const bItem = (bRes.body as { item: WorkflowQueueItem }).item;
    expect(aItem.status).toBe('running');
    expect(bItem.status).toBe('queued');
    const runA = harness.runs.get(aItem.activeRunId!)!;
    expect(runA.pluginId).toBe('stelaxis.trainer-studio');
    expect(runA.config._idempotencyKey).toBe(`${aItem.id}:r0`);

    await vi.waitFor(() => {
      expect(execCalls.some((c) => c.session === 'gpu-1' && c.cmd.includes('STELAXIS_POLL:'))).toBe(true);
    }, { timeout: 3000 });

    // Cancel A with stopSession: false -> waits for terminal, ignoreCancel: true, no release
    const cancelA = await harness.invoke('POST', '/queue/:id/cancel', { stopSession: false }, { id: aItem.id });
    expect((cancelA.body as { item: WorkflowQueueItem }).item.status).toBe('cancelling');
    expect(((await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot).items.find((i) => i.id === bItem.id)?.status).toBe('queued');
    await vi.waitFor(() => {
      const snap = harness.runs.get(runA.id);
      expect(snap?.status).toBe('stopped');
    }, { timeout: 3000 });
    await vi.waitFor(async () => {
      const snap = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      expect(snap.items.find((i) => i.id === aItem.id)?.status).toBe('cancelled');
      expect(snap.items.find((i) => i.id === bItem.id)?.status).toBe('running');
    }, { timeout: 3000 });
    expect(execCalls.some((c) => c.session === 'gpu-1' && c.cmd.includes('kill -TERM') && c.ignoreCancel)).toBe(true);
    expect(released).toEqual([]);
    forceReused = false;

    // Cancel B with stopSession: true, then duplicate cancel with stopSession: false -> must NOT downgrade stopSession!
    await vi.waitFor(() => {
      expect(execCalls.some((c) => c.session === 'gpu-2' && c.cmd.includes('STELAXIS_POLL:'))).toBe(true);
    }, { timeout: 3000 });
    await harness.invoke('POST', '/queue/:id/cancel', { stopSession: true }, { id: bItem.id });
    await harness.invoke('POST', '/queue/:id/cancel', { stopSession: false }, { id: bItem.id });
    await vi.waitFor(async () => {
      const snap = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      expect(snap.items.find((i) => i.id === bItem.id)?.status).toBe('cancelled');
    }, { timeout: 3000 });
    expect(execCalls.some((c) => c.session === 'gpu-2' && c.cmd.includes('kill -TERM') && c.ignoreCancel)).toBe(true);
    expect(released).toEqual(['gpu-2']);

    await harness.disposeAll();
  });

  it('fails closed on missing workload, disconnected, non-mutable, missing identity and zero budget', async () => {
    const cases: Array<{ name: string; compute: boolean; workload: boolean; overview?: ComputeOverview; settings?: Partial<WorkflowSettings> }> = [
      { name: 'no-workload', compute: true, workload: false },
      { name: 'no-compute', compute: false, workload: true },
      { name: 'disconnected', compute: true, workload: true, overview: { ...makeHealthyOverview(25), connected: false } },
      { name: 'readonly', compute: true, workload: true, overview: { ...makeHealthyOverview(25), canMutate: false } },
      { name: 'no-identity', compute: true, workload: true, overview: { ...makeHealthyOverview(25), activeAccountId: '', accounts: [] } },
      { name: 'null-total', compute: true, workload: true, overview: { ...makeHealthyOverview(25), totalBalanceCu: null } },
      { name: 'zero-budget', compute: true, workload: true, settings: { maxTotalCuBudget: 0 } },
      { name: 'negative-budget', compute: true, workload: true, settings: { maxTotalCuBudget: -5 } },
    ];
    for (const tc of cases) {
      const harness = createFakeHarness(makeTmpDir(), tc.settings);
      let dispatched = 0;
      if (tc.compute) harness.setComputeProviders([makeComputeProvider(async () => tc.overview ?? makeHealthyOverview(25))]);
      if (tc.workload) {
        harness.setTrainingWorkloads([{
          id: 'mock.wl',
          startTraining: async () => { dispatched += 1; return { accepted: true, runId: 'unexpected' }; },
          cancelTraining: async () => ({ accepted: true }),
          findRunByIdempotencyKey: async () => null,
        }]);
      }
      await harness.activateWorkflow(createWorkflowPlugin({ disableInterval: true }));
      const res = await harness.invoke('POST', '/queue', { title: tc.name, kind: 'train_single', payload: {} });
      const item = (res.body as { item: WorkflowQueueItem }).item;
      const isBudgetPaused = tc.name === 'zero-budget' || tc.name === 'negative-budget';
      expect(dispatched, tc.name).toBe(0);
      expect(item.status, tc.name).toBe(isBudgetPaused ? 'paused' : 'queued');
      if (!isBudgetPaused) expect(item.blockedReason, tc.name).toBeTruthy();
      await harness.disposeAll();
    }
  });

  it('waits for terminal on cancel before dispatching Y and counts late 8 CU exactly once', async () => {
    const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    harness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    const jobs: Array<{ queueId: string; runId: string; key: string }> = [];
    const cancelledRuns: string[] = [];
    const executor: WorkflowJobExecutor = {
      checkTrainingReady: () => ({ available: true }),
      dispatchJob: async ({ item, idempotencyKey }) => {
        const runId = `train-${jobs.length}`;
        jobs.push({ queueId: item.id, runId, key: idempotencyKey });
        harness.ctx.runs.createRun({
          id: runId, pluginId: 'stelaxis.trainer-studio', kind: 'train', title: item.title,
          status: 'running', providerId: 'stelaxis.compute-mock',
          session: { id: `s-${runId}`, name: `s-${runId}`, providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'running', estimatedSpendCu: 0 },
          config: { _idempotencyKey: idempotencyKey }, metrics: {}, autoStop: true,
        });
        return { accepted: true, runId };
      },
      cancelJob: async (runId) => { cancelledRuns.push(runId); return { accepted: true }; },
      findRunByIdempotencyKey: (key) => {
        const hit = jobs.find((j) => j.key === key);
        return hit ? harness.ctx.runs.getRun(hit.runId) : null;
      },
    };
    await harness.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor }));
    const x = ((await harness.invoke('POST', '/queue', { title: 'X', kind: 'train_single', payload: {} })).body as { item: WorkflowQueueItem }).item;
    await harness.invoke('POST', '/queue', { title: 'Y', kind: 'train_single', payload: {} });
    const cancelX = ((await harness.invoke('POST', '/queue/:id/cancel', {}, { id: x.id })).body as { item: WorkflowQueueItem }).item;
    expect(cancelX.status).toBe('cancelling');
    expect(cancelledRuns).toEqual(['train-0']);
    expect(jobs).toHaveLength(1);

    const baseRun = harness.runs.get(x.activeRunId!)!;
    harness.emit({ type: 'run.updated', run: { ...baseRun, status: 'stopped', session: { ...baseRun.session!, estimatedSpendCu: 0 } } });
    await flushMicrotasks();
    expect(jobs).toHaveLength(2);
    expect(((await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot).totalSpentCu).toBe(0);

    harness.emit({ type: 'run.updated', run: { ...baseRun, status: 'stopped', session: { ...baseRun.session!, estimatedSpendCu: 8 } } });
    harness.emit({ type: 'run.updated', run: { ...baseRun, status: 'stopped', session: { ...baseRun.session!, estimatedSpendCu: 8 } } });
    await flushMicrotasks();
    expect(((await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot).totalSpentCu).toBe(8);
    await harness.disposeAll();
  });

  it('persists dispatching intent before dispatchJob and reconciles crash-restart without duplicate dispatch', async () => {
    const incidentDir = makeTmpDir();
    const reopenFoundDir = makeTmpDir();
    const reopenMissDir = makeTmpDir();
    const harness = createFakeHarness(incidentDir, { maxTotalCuBudget: 100 });
    harness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    const jobs: Array<{ runId: string; key: string }> = [];
    const executor: WorkflowJobExecutor = {
      checkTrainingReady: () => ({ available: true }),
      dispatchJob: async ({ item, idempotencyKey }) => {
        const runId = `crash-${jobs.length}`;
        jobs.push({ runId, key: idempotencyKey });
        harness.ctx.runs.createRun({
          id: runId, pluginId: 'stelaxis.trainer-studio', kind: 'train', title: item.title,
          status: 'running', providerId: 'stelaxis.compute-mock', session: null,
          config: { _idempotencyKey: idempotencyKey }, metrics: {}, autoStop: true,
        });
        fs.copyFileSync(path.join(incidentDir, 'workflow-queue.json'), path.join(reopenFoundDir, 'workflow-queue.json'));
        fs.copyFileSync(path.join(incidentDir, 'workflow-queue.json'), path.join(reopenMissDir, 'workflow-queue.json'));
        return { accepted: true, runId };
      },
      findRunByIdempotencyKey: (key) => {
        const hit = jobs.find((j) => j.key === key);
        return hit ? harness.ctx.runs.getRun(hit.runId) : null;
      },
    };
    await harness.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor }));
    const created = ((await harness.invoke('POST', '/queue', { title: 'crash', kind: 'train_single', payload: {} })).body as { item: WorkflowQueueItem }).item;
    const midSnapshot = JSON.parse(fs.readFileSync(path.join(reopenFoundDir, 'workflow-queue.json'), 'utf8')) as { items: WorkflowQueueItem[] };
    expect(midSnapshot.items[0]!.status).toBe('dispatching');
    expect(midSnapshot.items[0]!.pendingDispatchKey).toBe(`${created.id}:r0`);

    // Found in receiver -> adopt, zero duplicate dispatch
    const foundHarness = createFakeHarness(reopenFoundDir, { maxTotalCuBudget: 100 });
    foundHarness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    await foundHarness.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor }));
    const foundSnap = (await foundHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    expect(jobs).toHaveLength(1);
    expect(foundSnap.items[0]!.status).toBe('running');
    expect(foundSnap.items[0]!.activeRunId).toBe('crash-0');
    expect(foundSnap.items[0]!.pendingDispatchKey).toBeNull();

    // Missing / unconfirmed in receiver -> pause safely, zero duplicate dispatch
    const missHarness = createFakeHarness(reopenMissDir, { maxTotalCuBudget: 100 });
    missHarness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    await missHarness.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: { ...executor, findRunByIdempotencyKey: async () => null } }));
    const missSnap = (await missHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    expect(jobs).toHaveLength(1);
    expect(missSnap.items[0]!.status).toBe('paused');
    expect(missSnap.items[0]!.blockedReason).toBe('上次派发中断状态未确认，暂停防重发');
    expect(missSnap.items[0]!.pendingDispatchKey).toBe(`${created.id}:r0`);

    await harness.disposeAll();
    await foundHarness.disposeAll();
    await missHarness.disposeAll();
  });

  it('counts late metrics.spentCu when session.estimatedSpendCu is 0 and pauses unconfirmed dispatch throws without advancing Y', async () => {
    const hSpend = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    hSpend.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    const spendExec: WorkflowJobExecutor = {
      checkTrainingReady: () => ({ available: true }),
      dispatchJob: async ({ item, idempotencyKey }) => {
        hSpend.ctx.runs.createRun({
          id: 'run-m-0', pluginId: 'stelaxis.trainer-studio', kind: 'train', title: item.title,
          status: 'running', providerId: 'stelaxis.compute-mock',
          session: { id: 's-m', name: 's-m', providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'running', estimatedSpendCu: 0 },
          config: { _idempotencyKey: idempotencyKey }, metrics: {}, autoStop: true,
        });
        return { accepted: true, runId: 'run-m-0' };
      },
      findRunByIdempotencyKey: () => hSpend.ctx.runs.getRun('run-m-0'),
    };
    await hSpend.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: spendExec }));
    await hSpend.invoke('POST', '/queue', { title: 'late-metric-cu', kind: 'train_single', payload: {} });
    const runM = hSpend.runs.get('run-m-0')!;
    hSpend.emit({ type: 'run.updated', run: { ...runM, status: 'stopped', session: { ...runM.session!, estimatedSpendCu: 0 }, metrics: { spentCu: 0 } as unknown as RunRecord['metrics'] } });
    hSpend.emit({ type: 'run.updated', run: { ...runM, status: 'stopped', session: { ...runM.session!, estimatedSpendCu: 0 }, metrics: { spentCu: 8 } as unknown as RunRecord['metrics'] } });
    hSpend.emit({ type: 'run.updated', run: { ...runM, status: 'stopped', session: { ...runM.session!, estimatedSpendCu: 0 }, metrics: { spentCu: 8 } as unknown as RunRecord['metrics'] } });
    await flushMicrotasks();
    expect(((await hSpend.invoke('GET', '/state')).body as WorkflowStateSnapshot).totalSpentCu).toBe(8);
    await hSpend.disposeAll();

    // Unknown throw + lookup error must keep pendingDispatchKey, pause X, and block Y
    const hErr = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    hErr.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    const dispatchedTitles: string[] = [];
    const throwExec: WorkflowJobExecutor = {
      checkTrainingReady: () => ({ available: true }),
      dispatchJob: async ({ item }) => {
        dispatchedTitles.push(item.title);
        if (item.title === 'X-timeout') throw new Error('network timeout after send');
        return { accepted: true, runId: 'run-y' };
      },
      findRunByIdempotencyKey: async () => { throw new Error('registry temporarily unreachable'); },
    };
    await hErr.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: throwExec }));
    const xTimeout = ((await hErr.invoke('POST', '/queue', { title: 'X-timeout', kind: 'train_single', payload: {} })).body as { item: WorkflowQueueItem }).item;
    await hErr.invoke('POST', '/queue', { title: 'Y-must-wait', kind: 'train_single', payload: {} });
    const snapErr = (await hErr.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    const xAfter = snapErr.items.find((i) => i.id === xTimeout.id)!;
    expect(dispatchedTitles).toEqual(['X-timeout']);
    expect(xAfter.status).toBe('paused');
    expect(xAfter.pendingDispatchKey).toBe(`${xTimeout.id}:r0`);
    expect(xAfter.blockedReason).toBe('上次派发中断状态未确认，暂停防重发');
    expect(snapErr.items.find((i) => i.title === 'Y-must-wait')?.status).toBe('queued');
    await hErr.disposeAll();

    // Deterministic accepted: false rejection cleanly fails X and advances Y
    const hRej = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    hRej.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    const rejTitles: string[] = [];
    const rejExec: WorkflowJobExecutor = {
      checkTrainingReady: () => ({ available: true }),
      dispatchJob: async ({ item }) => {
        rejTitles.push(item.title);
        if (item.title === 'X-rejected') return { accepted: false, runId: '', error: 'dataset rejected' };
        hRej.ctx.runs.createRun({
          id: 'run-y-ok', pluginId: 'stelaxis.trainer-studio', kind: 'train', title: item.title,
          status: 'running', providerId: 'stelaxis.compute-mock', session: null, config: {}, metrics: {}, autoStop: true,
        });
        return { accepted: true, runId: 'run-y-ok' };
      },
      findRunByIdempotencyKey: async () => null,
    };
    await hRej.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: rejExec }));
    await hRej.invoke('POST', '/queue', { title: 'X-rejected', kind: 'train_single', payload: {} });
    await hRej.invoke('POST', '/queue', { title: 'Y-ok', kind: 'train_single', payload: {} });
    const snapRej = (await hRej.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    expect(rejTitles).toEqual(['X-rejected', 'Y-ok']);
    expect(snapRej.items.find((i) => i.title === 'X-rejected')?.status).toBe('failed');
    expect(snapRej.items.find((i) => i.title === 'Y-ok')?.status).toBe('running');
    await hRej.disposeAll();
  });
});

describe('P13 0022 repair: datasetId gate, account binding & unconfirmed cancel safety', () => {
  function attachRealTrainer(
    harness: FakeHarness,
    opts: {
      datasets?: Array<{ id: string; name: string; localPath: string }>;
      sessionAccountId?: string;
      omitAccountId?: boolean;
      captureLaunch?: (datasetId: string) => void;
      storageProvider?: StorageCloudProvider;
    } = {},
  ) {
    const execCalls: Array<{ session: string; cmd: string; ignoreCancel: boolean }> = [];
    const acquireCalls: Array<{ name: string; accountId?: string }> = [];
    const launchCalls: Array<{ datasetId: string; jobName: string }> = [];
    const releaseCalls: string[] = [];
    let sessionSeq = 0;

    const engine: TrainingEngine = {
      ...makeEngine('engine'),
      ...(opts.storageProvider ? { supportsStorageFavorite: true as const } : {}),
      buildInstallScript: () => 'echo install',
      buildLaunchScript: (spec) => {
        launchCalls.push({ datasetId: spec.datasetId, jobName: spec.jobName });
        opts.captureLaunch?.(spec.datasetId);
        return 'echo launch';
      },
    };
    const computeProvider: ComputeProvider = {
      ...makeComputeProvider(async () => makeHealthyOverview(50)),
      acquire: async (req) => {
        sessionSeq += 1;
        const session = {
          id: `s-${sessionSeq}`,
          endpoint:'mock-ep-'+sessionSeq,startedAt:'mock-time-'+sessionSeq,
          name: `gpu-${sessionSeq}`,
          providerId: 'stelaxis.compute-mock',
          ...(opts.omitAccountId ? {} : { accountId: opts.sessionAccountId ?? 'acct-a' }),
          hardware: req.hardware || 'L4',
          status: 'running' as const,
          reused: Boolean(req.reuseSession),
          estimatedSpendCu: 0,
        };
        acquireCalls.push({ name: session.name, accountId: session.accountId });
        return session;
      },
      release: async (session) => { releaseCalls.push(session.name); },
      packAndUploadDir: async () => ({ archiveBytes: 512, fileCount: 1 }),
      downloadAndExtractDir: async () => ({ downloadedBytes: 0, fileCount: 0 }),
      exec: async (session, cmd, execOpts) => {
        execCalls.push({ session: session.name, cmd, ignoreCancel: Boolean(execOpts?.ignoreCancel) });
        const receipt=cmd.match(/STELAXIS_COMPAT_STARTED:[0-9a-f-]{36}/)?.[0];
        if(receipt)return {ok:true,exitCode:0,stdout:receipt,stderr:''};
        if (cmd.includes('STELAXIS_POLL:')) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 150);
            execOpts?.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          return { ok: true, exitCode: 0, stdout: `STELAXIS_POLL:${JSON.stringify({ offset: 0, size: 0, alive: true, rc: null, chunk: '', partial: false })}\n`, stderr: '' };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      },
    };

    const records = (opts.datasets ?? []).map((d) => ({
      ...d,
      importMode: 'folder' as const,
      fileCount: 1,
      totalBytes: 7,
      createdAt: 1_000,
    }));
    harness.setEngines([makeEngine('other-engine'), engine]);
    confirmedTrainingSessionFixture(computeProvider);
    harness.setComputeProviders([computeProvider]);
    harness.setDatasetProviders(
      records.length > 0
        ? [{
            id: 'stelaxis.dataset-mock',
            listDatasets: async () => records,
            getDataset: async (id) => records.find((r) => r.id === id) ?? null,
          }]
        : [],
    );

    const origUpdateRun = harness.ctx.runs.updateRun.bind(harness.ctx.runs);
    const trainerCtx: PluginContext = {
      ...harness.ctx,
      pluginId: 'stelaxis.trainer-studio',
      registry: opts.storageProvider ? { ...harness.ctx.registry, getStorageProvider: (id) => !id || id === opts.storageProvider?.id ? opts.storageProvider ?? null : null } : harness.ctx.registry,
      runs: {
        ...harness.ctx.runs,
        updateRun: (id, patch) => {
          const next = origUpdateRun(id, patch);
          if (next) harness.emit({ type: 'run.updated', run: next });
          return next;
        },
      },
    };
    return {
      execCalls,
      acquireCalls,
      launchCalls,
      releaseCalls,
      activate: async () => {
        await trainerPlugin.activate(trainerCtx);
        await harness.activateWorkflow(createWorkflowPlugin({ disableInterval: true }));
      },
    };
  }

  it('exposes GET /datasets and blocks missing/invalid datasetId on single and grid without undefined errors', async () => {
    const emptyHarness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const emptyRig = attachRealTrainer(emptyHarness, { datasets: [] });
    await emptyRig.activate();
    const emptyDs = await emptyHarness.invoke('GET', '/datasets');
    expect(emptyDs.status ?? 200).toBe(200);
    expect((emptyDs.body as { ok: boolean; datasets: unknown[] }).ok).toBe(true);
    expect((emptyDs.body as { datasets: unknown[] }).datasets).toEqual([]);
    await emptyHarness.disposeAll();

    const dsDir = makeTmpDir();
    fs.writeFileSync(path.join(dsDir, 'img.txt'), 'trigger', 'utf8');
    const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const rig = attachRealTrainer(harness, { datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }] });
    await rig.activate();

    const dsRes = await harness.invoke('GET', '/datasets');
    expect(dsRes.status ?? 200).toBe(200);
    const dsBody = dsRes.body as { ok: boolean; datasets: Array<{ id: string; providerId?: string }> };
    expect(dsBody.ok).toBe(true);
    expect(dsBody.datasets.map((d) => d.id)).toEqual(['ds-1']);
    expect(dsBody.datasets[0]?.providerId).toBe('stelaxis.dataset-mock');

    const badCases = [
      { title: 'single-missing', kind: 'train_single', payload: { engineId: 'engine', learningRate: 1e-4, loraRank: 16, steps: 100 } },
      { title: 'single-invalid', kind: 'train_single', payload: { engineId: 'engine', datasetId: 'ds-nope' } },
    ];
    for (const tc of badCases) {
      const res = await harness.invoke('POST', '/queue', tc);
      const item = (res.body as { item?: WorkflowQueueItem }).item;
      expect(item?.status, tc.title).toBe('queued');
      expect(item?.blockedReason, tc.title).toBeTruthy();
      expect(String(item?.blockedReason), tc.title).not.toContain('undefined');
      expect(String(item?.lastError ?? ''), tc.title).not.toContain('undefined');
    }

    for (const spec of [
      { batchName: 'grid-missing', baseJobSpec: { title: 'grid-missing', engineId: 'engine' } },
      { batchName: 'grid-invalid', baseJobSpec: { title: 'grid-invalid', engineId: 'engine', datasetId: 'ds-nope' } },
    ]) {
      const res = await harness.invoke('POST', '/grid-enqueue', {
        ...spec,
        axes: { learningRates: [1e-4], loraRanks: [16] },
        maxCombinations: 12,
      });
      const items = (res.body as { items?: WorkflowQueueItem[] }).items ?? [];
      expect(items.length, spec.batchName).toBe(1);
      expect(items[0]?.status, spec.batchName).toBe('queued');
      expect(items[0]?.blockedReason, spec.batchName).toBeTruthy();
      expect(String(items[0]?.blockedReason), spec.batchName).not.toContain('undefined');
    }

    expect(rig.acquireCalls).toHaveLength(0);
    expect(rig.launchCalls).toHaveLength(0);
    await harness.disposeAll();
  });

  it('dispatches valid datasetId for both single and grid sweeps straight into real trainer-studio', async () => {
    const dsDir = makeTmpDir();
    fs.writeFileSync(path.join(dsDir, 'img.txt'), 'trigger', 'utf8');
    const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const rig = attachRealTrainer(harness, { datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }] });
    await rig.activate();

    const draft = {
      jobName: 'pinned_draft', datasetId: 'ds-1', datasetProviderId: 'stelaxis.dataset-mock', engineId: 'engine',
      profileId: 'default-recipe', recipeId: 'default-recipe', providerId: 'stelaxis.compute-mock',
      learningRate: 0.00013, loraRank: 24, steps: 100, saveEvery: 50, hardware: 'A100', dtype: 'fp16',
      autoRetry: false, autoStopOnFinish: false, minVramMib: 15013, seed: 0, extraConfig: { optimizerWarmup: 11 },
    };
    const source = readTrainerDraft({ id: 1, kind: 'trainer.workflow-draft', payload: { mode: 'queue', draft, autoRelayOnDisconnect: true } });
    expect(source?.draft).toEqual(draft);
    const payload = makeTrainingPayload(source, { id: 'ds-1', name: 'offline', providerId: 'stelaxis.dataset-mock' }, 'engine', {});
    const singleRes = await harness.invoke('POST', '/queue', {
      title: 'single-ok',
      kind: 'train_single',
      payload, autoRelayOnDisconnect: true,
    });
    const singleItem = (singleRes.body as { item: WorkflowQueueItem }).item;
    expect(singleItem.status).toBe('running');
    expect(singleItem.payload).toMatchObject(draft);
    expect(harness.runs.get(singleItem.activeRunId!)?.config).toMatchObject({ ...draft, expectedAccountId: 'acct-a' });

    const gridRes = await harness.invoke('POST', '/grid-enqueue', {
      batchName: 'grid-ok',
      baseJobSpec: { ...payload, title: 'grid-ok' },
      axes: { learningRates: [5e-5, 1e-4], loraRanks: [16] },
      maxCombinations: 12,
    });
    const gridItems = (gridRes.body as { items: WorkflowQueueItem[] }).items;
    expect(gridItems).toHaveLength(2);
    expect(gridItems.every((i) => i.payload.datasetId === 'ds-1')).toBe(true);
    expect(gridItems[0]?.payload).toMatchObject({ ...draft, learningRate: 5e-5, loraRank: 16 });

    await vi.waitFor(() => {
      expect(rig.execCalls.some((c) => c.session === 'gpu-1' && c.cmd.includes('STELAXIS_POLL:'))).toBe(true);
    }, { timeout: 3000 });
    expect(rig.launchCalls[0]?.datasetId).toBe('ds-1');

    await harness.invoke('POST', '/queue/:id/cancel', { stopSession: false }, { id: singleItem.id });
    await vi.waitFor(() => {
      expect(rig.execCalls.some((c) => c.session === 'gpu-2' && c.cmd.includes('STELAXIS_POLL:'))).toBe(true);
    }, { timeout: 3000 });
    expect(rig.launchCalls).toHaveLength(2);
    expect(rig.launchCalls[1]?.datasetId).toBe('ds-1');
    const gridRun = [...harness.runs.values()].find((run) => run.session?.name === 'gpu-2');
    const dispatched = gridItems.find((item) => item.id === gridRun?.config.queueId);
    expect(dispatched).toBeDefined();
    expect(gridRun?.config).toMatchObject({ ...draft, learningRate: dispatched?.payload.learningRate, loraRank: 16 });
    await harness.disposeAll();
  });

  it('P17 rejects a favorite replaced under the same ID after enqueue, before real trainer acquire', async () => {
    const dsDir = makeTmpDir();
    const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const identityA = 'a'.repeat(64), identityB = 'b'.repeat(64);
    let identity = identityA;
    const resolve = vi.fn<NonNullable<StorageCloudProvider['resolveStorageFavorite']>>(async (id) => ({
      id, identity, category: 'base_model', name: 'Offline favorite',
      asset: { role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'local-fixture/base', targetSubdir: 'models', requiresAuth: false, revision: identity === identityA ? 'v1' : 'v2', filename: 'weight.safetensors' },
    }));
    const storageProvider: StorageCloudProvider = {
      id: 'stelaxis.storage-cloud', displayName: 'Offline favorite store',
      resolveStorageFavorite: resolve,
      ensureAssetsOnSession: vi.fn(async () => { throw new Error('stale favorite reached preparation'); }),
      listCachedModels: async () => [], evictCacheEntry: async () => false,
      archiveArtifacts: async () => ({ ok: true, destinations: [] }), checkSourceAccess: async () => ({ ok: true, detail: 'offline fixture' }),
    };
    const rig = attachRealTrainer(harness, { datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }], storageProvider });
    await rig.activate();
    await harness.invoke('POST', '/pause', { reason: 'fixture paused' });
    const result = await harness.invoke('POST', '/queue', {
      title: 'pinned-source', kind: 'train_single',
      payload: { engineId: 'engine', datasetId: 'ds-1', storageFavorite: 'same-id', storageFavoriteIdentity: identityA },
    });
    const item = (result.body as { item: WorkflowQueueItem }).item;
    expect(item.status).toBe('paused');
    expect(item.payload.storageFavoriteIdentity).toBe(identityA);
    identity = identityB;
    await harness.invoke('POST', '/resume');
    await vi.waitFor(async () => {
      const snapshot = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      expect(snapshot.items.find((entry) => entry.id === item.id)).toMatchObject({ status: 'failed', lastError: expect.stringContaining('收藏模型的来源已更改') });
    });
    expect(resolve).toHaveBeenCalledExactlyOnceWith('same-id');
    expect(rig.acquireCalls).toHaveLength(0);
    expect(rig.launchCalls).toHaveLength(0);
    expect(storageProvider.ensureAssetsOnSession).not.toHaveBeenCalled();
    await harness.disposeAll();
  });

  it('rejects launch and never releases foreign session when session.accountId mismatches or is missing', async () => {
    const cases: Array<{ name: string; opts: { sessionAccountId?: string; omitAccountId?: boolean } }> = [
      { name: 'mismatch-unverified', opts: { sessionAccountId: 'acct-unverified' } },
      { name: 'missing-account-id', opts: { omitAccountId: true } },
    ];
    for (const tc of cases) {
      const dsDir = makeTmpDir();
      fs.writeFileSync(path.join(dsDir, 'img.txt'), 'trigger', 'utf8');
      const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
      const rig = attachRealTrainer(harness, {
        datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }],
        ...tc.opts,
      });
      await rig.activate();

      const res = await harness.invoke('POST', '/queue', {
        title: tc.name,
        kind: 'train_single',
        payload: { engineId: 'engine', datasetId: 'ds-1' },
      });
      const item = (res.body as { item: WorkflowQueueItem }).item;
      await vi.waitFor(async () => {
        const snap = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
        expect(snap.items.find((i) => i.id === item.id)?.status, tc.name).toBe('failed');
      }, { timeout: 3000 });
      await flushMicrotasks();

      const snap = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      const itemAfter = snap.items.find((i) => i.id === item.id)!;
      const runAfter = harness.runs.get(itemAfter.runHistoryIds[0]!)!;
      expect(rig.acquireCalls, tc.name).toHaveLength(1);
      expect(runAfter.status, tc.name).toBe('failed');
      expect(String(itemAfter.lastError ?? ''), tc.name).toMatch(/(账号|account)/i);
      expect(String(runAfter.metrics.message ?? ''), tc.name).toMatch(/(账号|account)/i);
      expect(rig.launchCalls, tc.name).toHaveLength(0);
      expect(rig.execCalls, tc.name).toHaveLength(0);
      expect(rig.releaseCalls, tc.name).toEqual([]);
      await harness.disposeAll();
    }
  });

  it('preserves pendingDispatchKey on unconfirmed cancel, blocks resume/new-job, counts late 8 CU once, and dispatches normally on terminal', async () => {
    const incidentDir = makeTmpDir();
    const reopenMissDir = makeTmpDir();
    const incidentHarness = createFakeHarness(incidentDir, { maxTotalCuBudget: 100 });
    incidentHarness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    const dispatched: Array<{ title: string; runId: string; key: string }> = [];

    const makeExec = (h: FakeHarness, found: boolean): WorkflowJobExecutor => ({
      checkTrainingReady: () => ({ available: true }),
      dispatchJob: async ({ item, idempotencyKey }) => {
        const runId = `rec-${dispatched.length}`;
        dispatched.push({ title: item.title, runId, key: idempotencyKey });
        h.ctx.runs.createRun({
          id: runId, pluginId: 'stelaxis.trainer-studio', kind: 'train', title: item.title,
          status: 'running', providerId: 'stelaxis.compute-mock',
          session: { id: `s-${runId}`, name: `s-${runId}`, providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'running', estimatedSpendCu: 0 },
          config: { _idempotencyKey: idempotencyKey }, metrics: {}, autoStop: true,
        });
        if (h === incidentHarness) {
          fs.copyFileSync(path.join(incidentDir, 'workflow-queue.json'), path.join(reopenMissDir, 'workflow-queue.json'));
        }
        return { accepted: true, runId };
      },
      findRunByIdempotencyKey: async (key) => {
        if (!found) return null;
        const hit = dispatched.find((d) => d.key === key);
        return hit ? h.ctx.runs.getRun(hit.runId) : null;
      },
    });

    await incidentHarness.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: makeExec(incidentHarness, true) }));
    const first = ((await incidentHarness.invoke('POST', '/queue', { title: 'unknown-orig', kind: 'train_single', payload: { datasetId: 'ds-1' } })).body as { item: WorkflowQueueItem }).item;
    await incidentHarness.disposeAll();

    const missHarness = createFakeHarness(reopenMissDir, { maxTotalCuBudget: 100 });
    missHarness.setComputeProviders([makeComputeProvider(async () => makeHealthyOverview(50))]);
    await missHarness.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: makeExec(missHarness, false) }));

    await missHarness.invoke('POST', '/queue', { title: 'new-job', kind: 'train_single', payload: { datasetId: 'ds-1' } });
    await missHarness.invoke('POST', '/queue', { title: 'third-job', kind: 'train_single', payload: { datasetId: 'ds-1' } });

    // Cancel twice + resume must all preserve pendingDispatchKey and never dispatch new-job
    await missHarness.invoke('POST', '/queue/:id/cancel', {}, { id: first.id });
    await missHarness.invoke('POST', '/queue/:id/cancel', {}, { id: first.id });
    await missHarness.invoke('POST', '/resume', { resetCircuitBreaker: true });
    await flushMicrotasks();

    const snapBlocked = (await missHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    const origBlocked = snapBlocked.items.find((i) => i.id === first.id)!;
    expect(dispatched).toHaveLength(1);
    expect(origBlocked.status).toBe('paused');
    expect(origBlocked.pendingDispatchKey).toBe(`${first.id}:r0`);
    expect(snapBlocked.items.find((i) => i.title === 'new-job')?.status).toBe('queued');

    // Disk persistence check
    const disk = JSON.parse(fs.readFileSync(path.join(reopenMissDir, 'workflow-queue.json'), 'utf8')) as { items: WorkflowQueueItem[] };
    expect(disk.items.find((i) => i.id === first.id)?.pendingDispatchKey).toBe(`${first.id}:r0`);
    expect(disk.items.find((i) => i.id === first.id)?.status).toBe('paused');

    // Late terminal event with matching _idempotencyKey settles CU once and unlocks new-job
    const lateBase = makeRun('rec-0', 'stopped', {
      pluginId: 'stelaxis.trainer-studio',
      config: { _idempotencyKey: `${first.id}:r0` },
      session: { id: 's-rec-0', name: 's-rec-0', providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'stopped', estimatedSpendCu: 0 },
    });
    missHarness.emit({ type: 'run.updated', run: lateBase });
    await flushMicrotasks();
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]?.title).toBe('new-job');

    missHarness.emit({ type: 'run.updated', run: { ...lateBase, session: { ...lateBase.session!, estimatedSpendCu: 8 } } });
    missHarness.emit({ type: 'run.updated', run: { ...lateBase, session: { ...lateBase.session!, estimatedSpendCu: 8 } } });
    await flushMicrotasks();
    expect(((await missHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot).totalSpentCu).toBe(8);

    // Normal terminal completion of new-job dispatches third-job
    const newRun = missHarness.runs.get(dispatched[1]!.runId)!;
    missHarness.emit({ type: 'run.updated', run: { ...newRun, status: 'completed', session: { ...newRun.session!, estimatedSpendCu: 2 } } });
    await flushMicrotasks();
    expect(dispatched).toHaveLength(3);
    expect(dispatched[2]?.title).toBe('third-job');
    expect(((await missHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot).totalSpentCu).toBe(10);
    await missHarness.disposeAll();
  });
});

describe('P13 0023 repair: missing-run restart safety, G4 zero-release & control invariants', () => {
  function attachRealTrainer0023(
    harness: FakeHarness,
    opts: {
      datasets?: Array<{ id: string; name: string; localPath: string }>;
      sessionAccountId?: string;
      omitAccountId?: boolean;
      activeAccountAtAllocation?: () => string | undefined;
      packAndUploadDir?: ComputeProvider['packAndUploadDir'];
      uploadFile?: ComputeProvider['uploadFile'];
      downloadAndExtractDir?: ComputeProvider['downloadAndExtractDir'];
      downloadFile?: ComputeProvider['downloadFile'];
      execOverride?: (sessionName: string, command: string) => Awaited<ReturnType<ComputeProvider['exec']>> | undefined;
      parseTelemetryLine?: TrainingEngine['parseTelemetryLine'];
      analyzeTrainingDiagnostic?: TrainingEngine['analyzeTrainingDiagnostic'];
      installResult?: { ok: boolean; exitCode: number; stdout: string; stderr: string; error?: string };
      launchResult?: { ok: boolean; exitCode: number; stdout: string; stderr: string; error?: string };
      pollResponder?: (sessionName: string, execOpts?: { signal?: AbortSignal }) => Promise<{ alive: boolean; rc: number | null }>;
    } = {},
  ) {
    const execCalls: Array<{ session: string; cmd: string; ignoreCancel: boolean }> = [];
    const acquireCalls: Array<{ name: string; accountId?: string; hardware: string }> = [];
    const requestedAccounts: Array<string | undefined> = [];
    const launchCalls: Array<{ datasetId: string; jobName: string }> = [];
    const releaseCalls: string[] = [];
    let sessionSeq = 0;

    const engine: TrainingEngine = {
      ...makeEngine('engine'),
      buildInstallScript: () => 'echo STELAXIS_INSTALL_STEP',
      parseTelemetryLine: opts.parseTelemetryLine,
      analyzeTrainingDiagnostic: opts.analyzeTrainingDiagnostic,
      buildLaunchScript: (spec) => {
        launchCalls.push({ datasetId: spec.datasetId, jobName: spec.jobName });
        return 'echo launch';
      },
    };
    const computeProvider: ComputeProvider = {
      ...makeComputeProvider(async () => makeHealthyOverview(50)),
      acquire: async (req) => {
        requestedAccounts.push(req.expectedAccountId);
        const active = opts.activeAccountAtAllocation?.();
        if (opts.activeAccountAtAllocation && req.expectedAccountId !== active) throw new Error('核准账号与开卡账号不一致或未知');
        sessionSeq += 1;
        const session = {
          id: `s-${sessionSeq}`,
          endpoint:'mock-ep-'+sessionSeq,startedAt:'mock-time-'+sessionSeq,
          name: `gpu-${sessionSeq}`,
          providerId: 'stelaxis.compute-mock',
          ...(opts.omitAccountId ? {} : { accountId: active ?? opts.sessionAccountId ?? 'acct-a' }),
          hardware: req.hardware || 'L4',
          status: 'running' as const,
          reused: Boolean(req.reuseSession),
          estimatedSpendCu: 0,
        };
        acquireCalls.push({ name: session.name, accountId: session.accountId, hardware: session.hardware });
        return session;
      },
      release: async (session) => { releaseCalls.push(session.name); },
      packAndUploadDir: opts.packAndUploadDir ?? (async () => ({ archiveBytes: 512, fileCount: 1 })),
      uploadFile: opts.uploadFile ?? (async () => {}),
      downloadFile: opts.downloadFile ?? (async () => {}),
      downloadAndExtractDir: opts.downloadAndExtractDir ?? (async () => ({ downloadedBytes: 0, fileCount: 0 })),
      exec: async (session, cmd, execOpts) => {
        execCalls.push({ session: session.name, cmd, ignoreCancel: Boolean(execOpts?.ignoreCancel) });
        const receipt=cmd.match(/STELAXIS_COMPAT_STARTED:[0-9a-f-]{36}/)?.[0];
        const override = opts.execOverride?.(session.name, cmd);
        if (override) return override;
        if (cmd.includes('STELAXIS_INSTALL_STEP') && opts.installResult) {
          return opts.installResult;
        }
        if (cmd.includes('setsid bash') && opts.launchResult) {
          const denied=cmd.match(/STELAXIS_COMPAT_REJECTED:[0-9a-f-]{36}/)?.[0];
          return opts.launchResult.exitCode===73 && denied?{...opts.launchResult,stdout:denied}:opts.launchResult;
        }
        if(receipt)return {ok:true,exitCode:0,stdout:receipt,stderr:''};
        if (cmd.includes('STELAXIS_POLL:')) {
          if (opts.pollResponder) {
            const state = await opts.pollResponder(session.name, execOpts);
            return {
              ok: true,
              exitCode: 0,
              stdout: `STELAXIS_POLL:${JSON.stringify({ offset: 0, size: 0, alive: state.alive, rc: state.rc, chunk: '', partial: false })}\n`,
              stderr: '',
            };
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 150);
            execOpts?.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          return {
            ok: true,
            exitCode: 0,
            stdout: `STELAXIS_POLL:${JSON.stringify({ offset: 0, size: 0, alive: true, rc: null, chunk: '', partial: false })}\n`,
            stderr: '',
          };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      },
    };

    const records = (opts.datasets ?? []).map((d) => ({
      ...d,
      importMode: 'folder' as const,
      fileCount: 1,
      totalBytes: 7,
      createdAt: 1_000,
    }));
    harness.setEngines([engine]);
    confirmedTrainingSessionFixture(computeProvider);
    harness.setComputeProviders([computeProvider]);
    harness.setDatasetProviders(
      records.length > 0
        ? [{
            id: 'stelaxis.dataset-mock',
            listDatasets: async () => records,
            getDataset: async (id) => records.find((r) => r.id === id) ?? null,
          }]
        : [],
    );

    const origUpdateRun = harness.ctx.runs.updateRun.bind(harness.ctx.runs);
    const trainerCtx: PluginContext = {
      ...harness.ctx,
      pluginId: 'stelaxis.trainer-studio',
      runs: {
        ...harness.ctx.runs,
        updateRun: (id, patch) => {
          const next = origUpdateRun(id, patch);
          if (next) harness.emit({ type: 'run.updated', run: next });
          return next;
        },
      },
    };
    return {
      execCalls,
      acquireCalls,
      requestedAccounts,
      launchCalls,
      releaseCalls,
      activate: async () => {
        await trainerPlugin.activate(trainerCtx);
        await harness.activateWorkflow(createWorkflowPlugin({ disableInterval: true }));
        harness.emit({
          type: 'plugin.changed',
          plugins: [{
            manifest: {
              id: 'stelaxis.trainer-studio',
              name: 'Trainer Studio',
              version: '1.0.0',
              apiVersion: '2',
              category: 'workload',
              description: '',
              entry: {},
              contributes: { group: 'training', navItems: [], topbarWidget: false, settings: [] },
              permissions: [],
            } as PluginManifest,
            sourceType: 'builtin',
            sourcePath: '/v',
            enabled: true,
            status: 'active',
            lastError: null,
            loadedAt: 1,
          }],
        });
      },
    };
  }

  it('preserves activeRunId and cancel intent on restart when local run is missing and executor is still running, settling once on terminal before dispatching Y', async () => {
    const wfDir = makeTmpDir();
    const h1 = createFakeHarness(wfDir, { maxTotalCuBudget: 100 });
    const provider = makeComputeProvider(async () => makeHealthyOverview(50));
    h1.setComputeProviders([provider]);

    const jobs: Array<{ queueId: string; runId: string; idempotencyKey: string }> = [];
    const cancelledIds: string[] = [];
    const executor: WorkflowJobExecutor = {
      checkTrainingReady: () => ({ available: true }),
      dispatchJob: async ({ item, idempotencyKey }) => {
        const runId = `train-${jobs.length}`;
        jobs.push({ queueId: item.id, runId, idempotencyKey });
        h1.ctx.runs.createRun({
          id: runId,
          pluginId: 'stelaxis.trainer-studio',
          kind: 'train',
          title: item.title,
          status: 'running',
          providerId: 'stelaxis.compute-mock',
          session: { id: `s-${runId}`, name: `s-${runId}`, providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'running', estimatedSpendCu: 0 },
          config: { _idempotencyKey: idempotencyKey },
          metrics: {},
          autoStop: true,
        });
        return { accepted: true, runId };
      },
      cancelJob: async (runId) => { cancelledIds.push(runId); return { accepted: true }; },
      findRunByIdempotencyKey: (key) => {
        const hit = jobs.find((j) => j.idempotencyKey === key);
        return hit ? h1.ctx.runs.getRun(hit.runId) : null;
      },
    };

    await h1.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor }));
    const x = ((await h1.invoke('POST', '/queue', { title: 'X', kind: 'train_single', payload: { engineId: 'engine', datasetId: 'ds-1' } })).body as { item: WorkflowQueueItem }).item;
    const y = ((await h1.invoke('POST', '/queue', { title: 'Y', kind: 'train_single', payload: { engineId: 'engine', datasetId: 'ds-1' } })).body as { item: WorkflowQueueItem }).item;
    expect(x.status).toBe('running');
    expect(x.activeRunId).toBe('train-0');
    expect(y.status).toBe('queued');

    const c1 = ((await h1.invoke('POST', '/queue/:id/cancel', {}, { id: x.id })).body as { item: WorkflowQueueItem }).item;
    const c2 = ((await h1.invoke('POST', '/queue/:id/cancel', {}, { id: x.id })).body as { item: WorkflowQueueItem }).item;
    expect(c1.status).toBe('cancelling');
    expect(c2.status).toBe('cancelling');
    expect(jobs.map((j) => j.runId)).toEqual(['train-0']);
    expect(cancelledIds[0]).toBe('train-0');
    await h1.disposeAll();

    // Restart with empty local runs store while executor still reports train-0 running
    const h2 = createFakeHarness(wfDir, { maxTotalCuBudget: 100 });
    h2.setComputeProviders([provider]);
    await h2.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor }));

    const snapAfterRestart = (await h2.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    const xRestart = snapAfterRestart.items.find((i) => i.id === x.id)!;
    const yRestart = snapAfterRestart.items.find((i) => i.id === y.id)!;
    expect(xRestart.status).toBe('cancelling');
    expect(xRestart.activeRunId).toBe('train-0');
    expect(xRestart.userCancelled).toBe(true);
    expect(xRestart.cancelRequested).toBe(true);
    expect(xRestart.handledTerminalRunIds).not.toContain('train-0');
    expect(yRestart.status).toBe('queued');
    expect(yRestart.activeRunId).toBeNull();
    expect(jobs.map((j) => j.runId)).toEqual(['train-0']);

    const diskAfterRestart = JSON.parse(fs.readFileSync(path.join(wfDir, 'workflow-queue.json'), 'utf8')) as { items: WorkflowQueueItem[] };
    const xDisk = diskAfterRestart.items.find((i) => i.id === x.id)!;
    expect(xDisk.status).toBe('cancelling');
    expect(xDisk.activeRunId).toBe('train-0');

    // Resume or duplicate cancel while executor is still running must still block Y
    await h2.invoke('POST', '/resume', { resetCircuitBreaker: true });
    await h2.invoke('POST', '/queue/:id/cancel', {}, { id: x.id });
    await flushMicrotasks();
    expect(jobs.map((j) => j.runId)).toEqual(['train-0']);

    // Once terminal stopped arrives, X settles and Y dispatches
    const liveRun0 = h1.runs.get('train-0')!;
    const stoppedRun0 = h1.ctx.runs.updateRun('train-0', {
      status: 'stopped',
      session: { ...liveRun0.session!, status: 'stopped', estimatedSpendCu: 0 },
    })!;
    h2.emit({ type: 'run.updated', run: stoppedRun0 });
    await flushMicrotasks();

    const snapAfterTerm = (await h2.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    expect(snapAfterTerm.items.find((i) => i.id === x.id)?.status).toBe('cancelled');
    expect(snapAfterTerm.items.find((i) => i.id === x.id)?.activeRunId).toBeNull();
    expect(snapAfterTerm.items.find((i) => i.id === y.id)?.status).toBe('running');
    expect(snapAfterTerm.items.find((i) => i.id === y.id)?.activeRunId).toBe('train-1');
    expect(jobs.map((j) => j.runId)).toEqual(['train-0', 'train-1']);
    expect(snapAfterTerm.totalSpentCu).toBe(0);

    // Late duplicate 8 CU terminal events must settle exactly once
    h2.emit({ type: 'run.updated', run: { ...stoppedRun0, session: { ...stoppedRun0.session!, estimatedSpendCu: 8 } } });
    h2.emit({ type: 'run.updated', run: { ...stoppedRun0, session: { ...stoppedRun0.session!, estimatedSpendCu: 8 } } });
    await flushMicrotasks();
    expect(((await h2.invoke('GET', '/state')).body as WorkflowStateSnapshot).totalSpentCu).toBe(8);

    // Normal completion of Y settles Y's 3 CU once
    const run1 = h1.runs.get('train-1')!;
    h2.emit({ type: 'run.updated', run: { ...run1, status: 'completed', session: { ...run1.session!, status: 'stopped', estimatedSpendCu: 3 } } });
    await flushMicrotasks();
    const finalSnap = (await h2.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    expect(finalSnap.items.find((i) => i.id === y.id)?.status).toBe('completed');
    expect(finalSnap.totalSpentCu).toBe(11);
    expect(jobs.map((j) => j.runId)).toEqual(['train-0', 'train-1']);
    await h2.disposeAll();
  });

  it('blocks terminal convergence and Y dispatch when missing local run lookup is unknown (null or throws), and converges once when executor confirms terminal', async () => {
    const unknownCases: Array<{ name: string; initialCancel: boolean; lookupMode: 'null' | 'throw' }> = [
      { name: 'cancelling-lookup-null', initialCancel: true, lookupMode: 'null' },
      { name: 'cancelling-lookup-throw', initialCancel: true, lookupMode: 'throw' },
      { name: 'running-lookup-throw', initialCancel: false, lookupMode: 'throw' },
    ];

    for (const tc of unknownCases) {
      const wfDir = makeTmpDir();
      const provider = makeComputeProvider(async () => makeHealthyOverview(50));
      const h1 = createFakeHarness(wfDir, { maxTotalCuBudget: 100 });
      h1.setComputeProviders([provider]);
      const jobs: Array<{ runId: string; idempotencyKey: string }> = [];
      const makeExec = (
        targetHarness: FakeHarness,
        lookupMode: 'live' | 'null' | 'throw',
      ): WorkflowJobExecutor => ({
        checkTrainingReady: () => ({ available: true }),
        dispatchJob: async ({ item, idempotencyKey }) => {
          const runId = `u-${jobs.length}`;
          jobs.push({ runId, idempotencyKey });
          targetHarness.ctx.runs.createRun({
            id: runId,
            pluginId: 'stelaxis.trainer-studio',
            kind: 'train',
            title: item.title,
            status: 'running',
            providerId: 'stelaxis.compute-mock',
            session: { id: `s-${runId}`, name: `s-${runId}`, providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'running', estimatedSpendCu: 0 },
            config: { _idempotencyKey: idempotencyKey },
            metrics: {},
            autoStop: true,
          });
          return { accepted: true, runId };
        },
        cancelJob: async () => ({ accepted: true }),
        findRunByIdempotencyKey: async (key) => {
          if (lookupMode === 'throw') throw new Error('executor query temporarily unreachable');
          if (lookupMode === 'null') return null;
          const hit = jobs.find((j) => j.idempotencyKey === key);
          return hit ? targetHarness.ctx.runs.getRun(hit.runId) : null;
        },
      });

      await h1.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: makeExec(h1, 'live') }));
      const x = ((await h1.invoke('POST', '/queue', { title: `${tc.name}-X`, kind: 'train_single', payload: {} })).body as { item: WorkflowQueueItem }).item;
      const y = ((await h1.invoke('POST', '/queue', { title: `${tc.name}-Y`, kind: 'train_single', payload: {} })).body as { item: WorkflowQueueItem }).item;
      if (tc.initialCancel) {
        await h1.invoke('POST', '/queue/:id/cancel', {}, { id: x.id });
      }
      await h1.disposeAll();

      const h2 = createFakeHarness(wfDir, { maxTotalCuBudget: 100 });
      h2.setComputeProviders([provider]);
      await h2.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: makeExec(h2, tc.lookupMode) }));

      const snap = (await h2.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      const xAfter = snap.items.find((i) => i.id === x.id)!;
      const yAfter = snap.items.find((i) => i.id === y.id)!;
      expect(xAfter.status, tc.name).toBe(tc.initialCancel ? 'cancelling' : 'running');
      expect(xAfter.activeRunId, tc.name).toBe('u-0');
      if (tc.initialCancel) {
        expect(xAfter.userCancelled, tc.name).toBe(true);
        expect(xAfter.cancelRequested, tc.name).toBe(true);
      }
      expect(yAfter.status, tc.name).toBe('queued');
      expect(jobs.map((j) => j.runId), tc.name).toEqual(['u-0']);

      await h2.invoke('POST', '/resume', { resetCircuitBreaker: true });
      if (tc.initialCancel) await h2.invoke('POST', '/queue/:id/cancel', {}, { id: x.id });
      await flushMicrotasks();
      expect(jobs.map((j) => j.runId), `${tc.name}: Y must stay blocked until terminal`).toEqual(['u-0']);

      // Explicit terminal confirmation settles CU exactly once and advances Y
      const terminalRun = makeRun('u-0', tc.initialCancel ? 'stopped' : 'completed', {
        pluginId: 'stelaxis.trainer-studio',
        config: { _idempotencyKey: `${x.id}:r0` },
        session: { id: 's-u-0', name: 's-u-0', providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'stopped', estimatedSpendCu: 6 },
      });
      h2.emit({ type: 'run.updated', run: terminalRun });
      h2.emit({ type: 'run.updated', run: terminalRun });
      await flushMicrotasks();

      const settledSnap = (await h2.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      expect(settledSnap.items.find((i) => i.id === x.id)?.status, tc.name).toBe(tc.initialCancel ? 'cancelled' : 'completed');
      expect(settledSnap.items.find((i) => i.id === x.id)?.activeRunId, tc.name).toBeNull();
      expect(settledSnap.totalSpentCu, tc.name).toBe(6);
      expect(jobs.map((j) => j.runId), tc.name).toEqual(['u-0', 'u-1']);
      expect(settledSnap.items.find((i) => i.id === y.id)?.status, tc.name).toBe('running');
      await h2.disposeAll();
    }

    // Confirmed terminal from executor during startup reconcile settles once and advances Y
    const termDir = makeTmpDir();
    const provider = makeComputeProvider(async () => makeHealthyOverview(50));
    const hInit = createFakeHarness(termDir, { maxTotalCuBudget: 100 });
    hInit.setComputeProviders([provider]);
    const termJobs: Array<{ runId: string; idempotencyKey: string }> = [];
    const termExec: WorkflowJobExecutor = {
      checkTrainingReady: () => ({ available: true }),
      dispatchJob: async ({ item, idempotencyKey }) => {
        const runId = `term-${termJobs.length}`;
        termJobs.push({ runId, idempotencyKey });
        hInit.ctx.runs.createRun({
          id: runId,
          pluginId: 'stelaxis.trainer-studio',
          kind: 'train',
          title: item.title,
          status: 'running',
          providerId: 'stelaxis.compute-mock',
          session: { id: `s-${runId}`, name: `s-${runId}`, providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'running', estimatedSpendCu: 0 },
          config: { _idempotencyKey: idempotencyKey },
          metrics: {},
          autoStop: true,
        });
        return { accepted: true, runId };
      },
      findRunByIdempotencyKey: (key) => {
        const hit = termJobs.find((j) => j.idempotencyKey === key);
        return hit ? hInit.ctx.runs.getRun(hit.runId) : null;
      },
    };
    await hInit.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: termExec }));
    const xTerm = ((await hInit.invoke('POST', '/queue', { title: 'term-X', kind: 'train_single', payload: {} })).body as { item: WorkflowQueueItem }).item;
    const yTerm = ((await hInit.invoke('POST', '/queue', { title: 'term-Y', kind: 'train_single', payload: {} })).body as { item: WorkflowQueueItem }).item;
    await hInit.disposeAll();

    const completedRun = hInit.ctx.runs.updateRun('term-0', {
      status: 'completed',
      session: { id: 's-term-0', name: 's-term-0', providerId: 'stelaxis.compute-mock', hardware: 'L4', status: 'stopped', estimatedSpendCu: 7 },
    })!;
    const hRecover = createFakeHarness(termDir, { maxTotalCuBudget: 100 });
    hRecover.setComputeProviders([provider]);
    await hRecover.activateWorkflow(createWorkflowPlugin({ disableInterval: true, executor: termExec }));
    await flushMicrotasks();

    const recSnap = (await hRecover.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    expect(recSnap.items.find((i) => i.id === xTerm.id)?.status).toBe('completed');
    expect(recSnap.items.find((i) => i.id === xTerm.id)?.activeRunId).toBeNull();
    expect(recSnap.totalSpentCu).toBe(7);
    expect(termJobs.map((j) => j.runId)).toEqual(['term-0', 'term-1']);
    expect(recSnap.items.find((i) => i.id === yTerm.id)?.status).toBe('running');

    // Duplicate late run.updated after startup reconciliation must NOT double-charge
    hRecover.emit({ type: 'run.updated', run: completedRun });
    hRecover.emit({ type: 'run.updated', run: completedRun });
    await flushMicrotasks();
    expect(((await hRecover.invoke('GET', '/state')).body as WorkflowStateSnapshot).totalSpentCu).toBe(7);
    await hRecover.disposeAll();
  });

  it('never releases G4 sessions on upload or startup failures even when autoStop is true', async () => {
    const cases: Array<{
      name: string;
      hardware: string;
      autoStopOnFinish?: boolean;
      failAt: 'pack' | 'uploadFile' | 'install' | 'launch';
    }> = [
      { name: 'g4-upload-fail', hardware: 'G4', failAt: 'pack' },
      { name: 'g4-lowercase-upload-fail', hardware: 'g4', autoStopOnFinish: true, failAt: 'pack' },
      { name: 'g4-labeled-upload-fail', hardware: 'G4-80GB', autoStopOnFinish: true, failAt: 'pack' },
      { name: 'g4-script-upload-fail', hardware: 'G4', autoStopOnFinish: true, failAt: 'uploadFile' },
      { name: 'g4-install-fail', hardware: 'G4', autoStopOnFinish: true, failAt: 'install' },
      { name: 'g4-launch-fail', hardware: 'G4', autoStopOnFinish: true, failAt: 'launch' },
    ];

    for (const tc of cases) {
      const dsDir = makeTmpDir();
      fs.writeFileSync(path.join(dsDir, 'img.txt'), 'trigger', 'utf8');
      const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
      const rig = attachRealTrainer0023(harness, {
        datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }],
        ...(tc.failAt === 'pack'
          ? { packAndUploadDir: async () => { throw new Error('simulated upload failure'); } }
          : {}),
        ...(tc.failAt === 'uploadFile'
          ? { uploadFile: async () => { throw new Error('simulated script upload failure'); } }
          : {}),
        ...(tc.failAt === 'install'
          ? { installResult: { ok: false, exitCode: 1, stdout: '', stderr: 'simulated install failure', error: 'simulated install failure' } }
          : {}),
        ...(tc.failAt === 'launch'
          ? { launchResult: { ok: false, exitCode: 73, stdout: '', stderr: 'simulated launch failure', error: 'simulated launch failure' } }
          : {}),
      });
      await rig.activate();

      const res = await harness.invoke('POST', '/queue', {
        title: tc.name,
        kind: 'train_single',
        payload: {
          engineId: 'engine',
          datasetId: 'ds-1',
          hardware: tc.hardware,
          autoStop: true,
          ...(tc.autoStopOnFinish !== undefined ? { autoStopOnFinish: tc.autoStopOnFinish } : {}),
        },
      });
      const item = (res.body as { item: WorkflowQueueItem }).item;
      await vi.waitFor(async () => {
        const snap = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
        expect(snap.items.find((i) => i.id === item.id)?.status, tc.name).toBe('failed');
      }, { timeout: 3000 });
      await flushMicrotasks();

      const snap = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      const itemAfter = snap.items.find((i) => i.id === item.id)!;
      const runAfter = harness.runs.get(itemAfter.runHistoryIds[0]!)!;
      expect(rig.acquireCalls, tc.name).toHaveLength(1);
      expect(rig.acquireCalls[0]?.hardware.toUpperCase(), tc.name).toBe('G4');
      expect(runAfter.status, tc.name).toBe('failed');
      expect(runAfter.metrics.autoStopped, tc.name).toBe(false);
      expect(rig.releaseCalls, tc.name).toEqual([]);
      expect(rig.execCalls.some((c) => c.cmd.includes('STELAXIS_POLL:')), tc.name).toBe(false);
      if (tc.failAt === 'pack') {
        expect(rig.launchCalls, tc.name).toEqual([]);
      }
      await harness.disposeAll();
    }
  });

  it.each([
    ['manual /start', '/start'],
    ['workflow /queue', '/queue'],
  ] as const)('P16 preserves the approved account through %s before the allocation callback', async (_label, route) => {
    const dsDir = makeTmpDir();
    fs.writeFileSync(path.join(dsDir, 'sample.txt'), 'local sample');
    for (const actualAccount of ['acct-a', 'acct-b', undefined]) {
      const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 50 });
      const rig = attachRealTrainer0023(harness, {
        datasets: [{ id: 'ds-1', name: 'dataset', localPath: dsDir }],
        activeAccountAtAllocation: () => actualAccount,
      });
      try {
        await rig.activate();
        // The overview always reports ready account A. The callback models the
        // account switching after approval and at the point where a card would be allocated.
        const payload = { engineId: 'engine', recipeId: 'default-recipe', datasetId: 'ds-1', hardware: 'L4', expectedAccountId: 'acct-a', _idempotencyKey: 'same-approval' };
        const res = await harness.invoke('POST', route,
          route === '/start' ? payload : { title: 'approved job', kind: 'train_single', payload });
        expect((res.body as { ok: boolean }).ok, JSON.stringify(res.body)).toBe(true);
        await vi.waitFor(() => {
          expect(rig.requestedAccounts).toEqual(['acct-a']);
          if (actualAccount === 'acct-a') {
            expect(rig.launchCalls).toHaveLength(1);
          } else {
            const runs = Array.from(harness.runs.values());
            expect(runs).toHaveLength(1);
            expect(runs[0]?.status).toBe('failed');
          }
        }, { timeout: 3500 });
        expect(rig.acquireCalls).toHaveLength(actualAccount === 'acct-a' ? 1 : 0);
        if (route === '/start') {
          const duplicate = await harness.invoke('POST', route, payload);
          expect(duplicate.body).toMatchObject({ ok: true, deduplicated: true });
          const conflict = await harness.invoke('POST', route, { ...payload, expectedAccountId: 'acct-b' });
          expect(conflict.status).toBe(409);
          expect(rig.requestedAccounts).toEqual(['acct-a']);
        }
        expect(rig.releaseCalls).toEqual([]);
      } finally {
        await harness.disposeAll();
      }
    }
  });

  it('records real headless NaN telemetry on the failed grid row and runs the next experiment offline', async () => {
    const dsDir = makeTmpDir();
    fs.writeFileSync(path.join(dsDir, 'sample.txt'), 'trigger', 'utf8');
    const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 50 });
    const headlessId = 'stelaxis.engine-headless-lora';
    const chunk = 'step 1/100 loss=NaN\nstep 2/100 loss=+Inf\nstep 3/100 loss=NaN\n';
    try {
      await headlessPlugin.activate({ ...harness.ctx, pluginId: headlessId, dataDir: makeTmpDir() });
      const engine = harness.ctx.registry.getTrainingEngine(headlessId)!;
      expect(typeof engine.parseTelemetryLine).toBe('function');
      expect(typeof engine.analyzeTrainingDiagnostic).toBe('function');
      const rig = attachRealTrainer0023(harness, {
        datasets: [{ id: 'ds-1', name: 'dataset', localPath: dsDir }],
        parseTelemetryLine: engine.parseTelemetryLine,
        analyzeTrainingDiagnostic: engine.analyzeTrainingDiagnostic,
        execOverride(session, cmd) {
          if (session !== 'gpu-1' || !cmd.includes('STELAXIS_POLL:')) return undefined;
          return {
            ok: true, exitCode: 0, stderr: '',
            stdout: 'STELAXIS_POLL:' + JSON.stringify({ offset: chunk.length, size: chunk.length, alive: false, rc: 1, chunk }),
          };
        },
      });
      await rig.activate();

      const response = await harness.invoke('POST', '/grid-enqueue', {
        batchName: 'real-loss-grid',
        baseJobSpec: { engineId: 'engine', datasetId: 'ds-1', hardware: 'L4', steps: 100 },
        axes: { learningRates: [1e-3, 1e-4] }, maxCombinations: 12,
        estimatedCuPerJob: 2, autoRelayOnDisconnect: true, notifyOnFinish: false,
      });
      expect(response.status ?? 200).toBe(200);
      await vi.waitFor(async () => {
        const state = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
        expect(state.comparisons).toHaveLength(2);
        expect(state.comparisons.find((row) => row.status === 'failed')?.diagnosticCode).toBe('NAN_LOSS');
        expect(state.comparisons.find((row) => row.status === 'running')?.diagnosticCode).toBeUndefined();
        expect(rig.launchCalls).toHaveLength(2);
      }, { timeout: 4500 });
      const failed = Array.from(harness.runs.values()).find((run) => run.session?.name === 'gpu-1');
      expect(failed).toMatchObject({ status: 'failed', metrics: { trainingDiagnostic: { code: 'NAN_LOSS' }, relayEligible: false } });
      expect(rig.releaseCalls).toEqual([]);
    } finally {
      await harness.disposeAll();
    }
  });

  it('relays exactly once from a real trainer monitor disconnect through the real queue and upload entry', async () => {
    vi.useFakeTimers();
    const dsDir = makeTmpDir();
    fs.writeFileSync(path.join(dsDir, 'img.txt'), 'trigger', 'utf8');
    const harness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const bytes = makeWorkflowTestWeight(), digest = sha256(bytes);
    const uploadedCheckpoints: Buffer[] = [];
    let sourcePolls = 0;
    const rig = attachRealTrainer0023(harness, {
      datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }],
      parseTelemetryLine: (line) => line.startsWith('CKPT ') ? { step: 200, checkpointPath: line.slice(5) } : null,
      execOverride: (session, cmd) => {
        if (cmd.includes('STELAXIS_CKPT_META:')) {
          return {
            ok: true, exitCode: 0, stderr: '',
            stdout: 'STELAXIS_CKPT_META:' + JSON.stringify({ exists: true, size: bytes.length, mtimeNs: 1000, sha256: digest }),
          };
        }
        if (cmd.startsWith('sha256sum -- ')) return { ok: true, exitCode: 0, stdout: digest, stderr: '' };
        if (session !== 'gpu-1' || !cmd.includes('STELAXIS_POLL:')) return undefined;
        if (sourcePolls++ > 0) throw new Error('runtime disconnected');
        const source = Array.from(harness.runs.values()).find((run) => run.session?.name === session)!;
        const chunk = `CKPT ${source.remoteRunDir}/output/step-200.safetensors\n`;
        return {
          ok: true, exitCode: 0, stderr: '',
          stdout: 'STELAXIS_POLL:' + JSON.stringify({ offset: chunk.length, size: chunk.length, alive: true, rc: null, chunk, partial: false }),
        };
      },
      downloadFile: async (_session, _remote, local) => { fs.writeFileSync(local, bytes); },
      uploadFile: async (_session, local, remote) => {
        if (remote.endsWith('/step-200.safetensors')) uploadedCheckpoints.push(fs.readFileSync(local));
      },
    });
    try {
      await rig.activate();
      const queued = ((await harness.invoke('POST', '/queue', {
        title: 'relay-after-confirmed-disconnect', kind: 'train_single', autoRelayOnDisconnect: true,
        payload: { engineId: 'engine', datasetId: 'ds-1', hardware: 'L4', steps: 500 },
      })).body as { item: WorkflowQueueItem }).item;
      const sourceId = queued.activeRunId!;
      await vi.waitFor(() => expect(harness.runs.get(sourceId)?.metrics).toMatchObject({
        lastSyncedCheckpoint: { runId: sourceId, sha256: digest, verified: true },
      }));
      await vi.advanceTimersByTimeAsync(12_000);
      await vi.waitFor(() => expect(rig.launchCalls).toHaveLength(2));
      const failedSource = harness.runs.get(sourceId)!;
      expect(failedSource).toMatchObject({ status: 'failed', metrics: { failureKind: 'disconnect', relayEligible: true } });
      harness.emit({ type: 'run.updated', run: failedSource });
      harness.emit({ type: 'run.updated', run: failedSource });
      await vi.advanceTimersByTimeAsync(0);
      const snapshot = (await harness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      const item = snapshot.items.find((candidate) => candidate.id === queued.id)!;
      expect(item.relayCount).toBe(1);
      expect(item.activeDispatchKey).toBe(`${queued.id}:r1`);
      expect(rig.acquireCalls).toHaveLength(2);
      expect(uploadedCheckpoints).toEqual([bytes]);
      expect(rig.releaseCalls).toEqual([]);
    } finally {
      await harness.disposeAll();
      vi.useRealTimers();
    }
  });

  it('retains sessions on upload failure, allows verified completion, zero-data-loss guard, early stop ignoreCancel and G4 foreign-account zero-release', async () => {
    const dsDir = makeTmpDir();
    fs.writeFileSync(path.join(dsDir, 'img.txt'), 'trigger', 'utf8');

    // 1. Non-G4 (L4) upload failure has no delivery receipt, even with autoStop: true
    const l4FailHarness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const l4FailRig = attachRealTrainer0023(l4FailHarness, {
      datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }],
      packAndUploadDir: async () => { throw new Error('simulated L4 upload failure'); },
    });
    await l4FailRig.activate();
    const l4FailItem = ((await l4FailHarness.invoke('POST', '/queue', {
      title: 'l4-upload-fail',
      kind: 'train_single',
      payload: { engineId: 'engine', datasetId: 'ds-1', hardware: 'L4', autoStop: true, autoStopOnFinish: true },
    })).body as { item: WorkflowQueueItem }).item;
    await vi.waitFor(async () => {
      const snap = (await l4FailHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      expect(snap.items.find((i) => i.id === l4FailItem.id)?.status).toBe('failed');
    }, { timeout: 3000 });
    await flushMicrotasks();
    const l4FailRun = l4FailHarness.runs.get(
      ((await l4FailHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot).items[0]!.runHistoryIds[0]!,
    )!;
    expect(l4FailRig.releaseCalls).toEqual([]);
    expect(l4FailRun.metrics.autoStopped).toBe(false);
    expect(l4FailRun.metrics.message).toContain('会话已保留');
    await l4FailHarness.disposeAll();

    // 2. Complete verified delivery on L4 can release; a missing inventory keeps the session.
    const normHarness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const weight = makeWorkflowTestWeight();
    const log = Buffer.from('training finished\n', 'utf8');
    const normRig = attachRealTrainer0023(normHarness, {
      datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }],
      pollResponder: async () => ({ alive: false, rc: 0 }),
      execOverride: (session, cmd) => {
        if (!cmd.includes('STELAXIS_DELIVERY_INVENTORY:BEGIN')) return undefined;
        const remoteRunDir = cmd.match(/\bR='([^']+)'/)?.[1];
        if (session !== 'gpu-1' || !remoteRunDir) return { ok: false, exitCode: 1, stdout: '', stderr: 'inventory unavailable' };
        const inventory = [
          'BEGIN',
          `FILE:weight:${weight.length}:${sha256(weight)}:model.safetensors`,
          `LOG:${log.length}:${sha256(log)}:${remoteRunDir}/train.log`,
          'END',
        ].map((line) => `STELAXIS_DELIVERY_INVENTORY:${line}`).join('\n');
        return { ok: true, exitCode: 0, stdout: inventory, stderr: '' };
      },
      downloadFile: async (_session, remoteFile, localFile) => {
        fs.writeFileSync(localFile, remoteFile.endsWith('/train.log') ? log : weight);
      },
    });
    await normRig.activate();
    const ok1 = ((await normHarness.invoke('POST', '/queue', {
      title: 'l4-finish-ok',
      kind: 'train_single',
      payload: { engineId: 'engine', datasetId: 'ds-1', hardware: 'L4', autoStop: true },
    })).body as { item: WorkflowQueueItem }).item;
    const ok2 = ((await normHarness.invoke('POST', '/queue', {
      title: 'l4-finish-empty-dl',
      kind: 'train_single',
      payload: { engineId: 'engine', datasetId: 'ds-1', hardware: 'L4', autoStop: true },
    })).body as { item: WorkflowQueueItem }).item;
    await vi.waitFor(async () => {
      const snap = (await normHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      expect(snap.items.find((i) => i.id === ok1.id)?.status).toBe('completed');
      // Missing verified remote inventory keeps this job failed and retains its session.
      expect(snap.items.find((i) => i.id === ok2.id)?.status).toBe('failed');
    }, { timeout: 3000 });
    await flushMicrotasks();
    expect(normRig.releaseCalls).toEqual(['gpu-1']);
    await normHarness.disposeAll();

    // 3. Early stop on L4 preserves ignoreCancel: true, zero release when stopSession: false, and advances next job
    const stopHarness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const stopRig = attachRealTrainer0023(stopHarness, {
      datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }],
    });
    await stopRig.activate();
    const s1 = ((await stopHarness.invoke('POST', '/queue', {
      title: 'early-stop-A',
      kind: 'train_single',
      payload: { engineId: 'engine', datasetId: 'ds-1', hardware: 'L4' },
    })).body as { item: WorkflowQueueItem }).item;
    const s2 = ((await stopHarness.invoke('POST', '/queue', {
      title: 'early-stop-B',
      kind: 'train_single',
      payload: { engineId: 'engine', datasetId: 'ds-1', hardware: 'L4' },
    })).body as { item: WorkflowQueueItem }).item;
    await vi.waitFor(() => {
      expect(stopRig.execCalls.some((c) => c.session === 'gpu-1' && c.cmd.includes('STELAXIS_POLL:'))).toBe(true);
    }, { timeout: 3000 });
    await stopHarness.invoke('POST', '/queue/:id/cancel', { stopSession: false }, { id: s1.id });
    await vi.waitFor(async () => {
      const snap = (await stopHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      expect(snap.items.find((i) => i.id === s1.id)?.status).toBe('cancelled');
      expect(snap.items.find((i) => i.id === s2.id)?.status).toBe('running');
    }, { timeout: 3000 });
    expect(stopRig.execCalls.some((c) => c.session === 'gpu-1' && c.cmd.includes('kill -TERM') && c.ignoreCancel)).toBe(true);
    expect(stopRig.releaseCalls).toEqual([]);
    await stopHarness.disposeAll();

    // 4. G4 foreign account rejection never launches and never releases
    const foreignHarness = createFakeHarness(makeTmpDir(), { maxTotalCuBudget: 100 });
    const foreignRig = attachRealTrainer0023(foreignHarness, {
      datasets: [{ id: 'ds-1', name: 'ds1', localPath: dsDir }],
      sessionAccountId: 'acct-unverified',
    });
    await foreignRig.activate();
    const fItem = ((await foreignHarness.invoke('POST', '/queue', {
      title: 'g4-foreign-account',
      kind: 'train_single',
      payload: { engineId: 'engine', datasetId: 'ds-1', hardware: 'G4', autoStop: true },
    })).body as { item: WorkflowQueueItem }).item;
    await vi.waitFor(async () => {
      const snap = (await foreignHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
      expect(snap.items.find((i) => i.id === fItem.id)?.status).toBe('failed');
    }, { timeout: 3000 });
    await flushMicrotasks();
    const fSnap = (await foreignHarness.invoke('GET', '/state')).body as WorkflowStateSnapshot;
    const fAfter = fSnap.items.find((i) => i.id === fItem.id)!;
    expect(String(fAfter.lastError ?? '')).toMatch(/(账号|account)/i);
    expect(foreignRig.launchCalls).toEqual([]);
    expect(foreignRig.execCalls).toEqual([]);
    expect(foreignRig.releaseCalls).toEqual([]);
    await foreignHarness.disposeAll();
  });
});
