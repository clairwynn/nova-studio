import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AcquireGpuRequest,
  CachedModelEntry,
  ComputeOverview,
  ComputeProvider,
  ComputeSession,
  Disposable,
  EnsureAssetsRequest,
  EnsureAssetsResult,
  ExecOptions,
  ExecResult,
  ModelAssetSource,
  StelaxisEvent,
  PluginClientHost,
  PluginContext,
  PluginHttpResponse,
  PluginManifest,
  PluginRouteDefinition,
  PortForwardInfo,
  ProvisionEvent,
  RunEventRecord,
  RunRecord,
  StorageCloudProvider,
} from '@stelaxis/plugin-sdk';
import { ColabLedgerStore } from '../../provider-colab/src/ledger.js';
import { ColabProvisioner, type ProvisionerDeps } from '../../provider-colab/src/provisioner.js';
import { G4ReleaseProtectedError } from '../../provider-colab/src/server.js';
import type { RemoteAssignment } from '../../provider-colab/src/usageTracker.js';
import {
  BUILTIN_COMFY_PRESETS,
  ComfyLaunchRequestSchema,
  ComfyPresetSchema,
  type ComfyPreset,
} from '../src/comfyPresets.js';
import {
  buildInstallScript,
} from '../src/comfyScripts.js';
import {
  buildRemoteLoraPath,
  validateGitRef,
  validateHttpsRepoUrl,
} from '../src/helpers.js';
import {
  readInstallationsJsonReadOnly,
  resolveLocalLoraFile,
  scanLocalDesktopAssets,
} from '../src/localDesktopReader.js';
import {
  checkPortAvailability,
  suggestAvailablePort,
  validateForwardPort,
} from '../src/portProbe.js';
import { Button } from '@stelaxis/ui';
import { createComfyServerPlugin, type ComfyServerDeps } from '../src/server.js';
import {
  isCrossTaskControlResponse,
  resolveRestartFeedback,
  resolveStopFeedback,
  shouldAcceptRunSnapshot,
  STALE_RUN_FEEDBACK_TITLE,
  startComfyRun,
} from '../src/ui/comfyActions.js';
import { ComfyRunningPanel, type ComfyRunningPanelProps } from '../src/ui/ComfyRunningPanel.js';
import { ComfySyncStopModals, type ComfySyncStopModalsProps } from '../src/ui/ComfySyncStopModals.js';
import {
  buildCloudModelOptions,
  makeIdempotencyKey,
  validateLocalPortInput,
} from '../src/ui/comfyTypes.js';
import { useComfyState } from '../src/ui/useComfyState.js';

interface HookEffectSlot {
  deps?: readonly unknown[];
  cleanup?: () => void;
}

interface HookRuntime {
  states: unknown[];
  refs: { current: unknown }[];
  effects: HookEffectSlot[];
  memos: { deps?: readonly unknown[]; value: unknown }[];
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
  memoIdx: number;
  pendingEffects: { slotIdx: number; fn: () => void | (() => void); deps?: readonly unknown[] }[];
  onStateChange?: () => void;
}

const reactHookHarness = vi.hoisted(() => {
  let current: HookRuntime | null = null;
  const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]): boolean => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };
  return {
    createRuntime(onStateChange?: () => void): HookRuntime {
      return {
        states: [],
        refs: [],
        effects: [],
        memos: [],
        stateIdx: 0,
        refIdx: 0,
        effectIdx: 0,
        memoIdx: 0,
        pendingEffects: [],
        onStateChange,
      };
    },
    render<T>(rt: HookRuntime, fn: () => T): T {
      rt.stateIdx = 0;
      rt.refIdx = 0;
      rt.effectIdx = 0;
      rt.memoIdx = 0;
      rt.pendingEffects = [];
      const prev = current;
      current = rt;
      let result: T;
      try {
        result = fn();
      } finally {
        current = prev;
      }
      for (const eff of rt.pendingEffects) {
        const slot = rt.effects[eff.slotIdx];
        if (slot?.cleanup) {
          const oldCleanup = slot.cleanup;
          slot.cleanup = undefined;
          oldCleanup();
        }
        const cleanup = eff.fn();
        rt.effects[eff.slotIdx] = {
          deps: eff.deps ? [...eff.deps] : undefined,
          cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        };
      }
      return result;
    },
    unmount(rt: HookRuntime): void {
      rt.onStateChange = undefined;
      for (const slot of rt.effects) {
        if (slot?.cleanup) {
          const fn = slot.cleanup;
          slot.cleanup = undefined;
          fn();
        }
      }
    },
    hooks: {
      useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
        if (!current) throw new Error('useState called outside HookRuntime');
        const rt = current;
        const idx = rt.stateIdx++;
        if (!(idx in rt.states)) {
          rt.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          const prevVal = rt.states[idx] as T;
          const nextVal = typeof next === 'function' ? (next as (p: T) => T)(prevVal) : next;
          if (!Object.is(prevVal, nextVal)) {
            rt.states[idx] = nextVal;
            rt.onStateChange?.();
          }
        };
        return [rt.states[idx] as T, setState];
      },
      useRef<T>(initial: T): { current: T } {
        if (!current) throw new Error('useRef called outside HookRuntime');
        const rt = current;
        const idx = rt.refIdx++;
        if (!(idx in rt.refs)) {
          rt.refs[idx] = { current: initial };
        }
        return rt.refs[idx] as { current: T };
      },
      useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
        if (!current) return fn;
        const rt = current;
        const idx = rt.memoIdx++;
        const prevSlot = rt.memos[idx];
        if (!prevSlot || depsChanged(prevSlot.deps, deps)) {
          rt.memos[idx] = { deps: deps ? [...deps] : undefined, value: fn };
          return fn;
        }
        return prevSlot.value as T;
      },
      useMemo<T>(fn: () => T, deps?: readonly unknown[]): T {
        if (!current) throw new Error('useMemo called outside HookRuntime');
        const rt = current;
        const idx = rt.memoIdx++;
        const prevSlot = rt.memos[idx];
        if (!prevSlot || depsChanged(prevSlot.deps, deps)) {
          const value = fn();
          rt.memos[idx] = { deps: deps ? [...deps] : undefined, value };
          return value;
        }
        return prevSlot.value as T;
      },
      useEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void {
        if (!current) throw new Error('useEffect called outside HookRuntime');
        const rt = current;
        const idx = rt.effectIdx++;
        const prevSlot = rt.effects[idx];
        if (!prevSlot || depsChanged(prevSlot.deps, deps)) {
          rt.pendingEffects.push({ slotIdx: idx, fn, deps });
        }
      },
    },
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    default: { ...actual, ...reactHookHarness.hooks },
    ...reactHookHarness.hooks,
  };
});

const PLUGIN_ID = 'stelaxis.workload-comfyui';
const tmpDirs: string[] = [];
const activeDisposables: Disposable[] = [];

function makeTmpDir(prefix = 'stelaxis-p10-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

afterEach(async () => {
  while (activeDisposables.length > 0) {
    const item = activeDisposables.pop();
    if (item) await item.dispose();
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockRouteCallOpts {
  body?: unknown;
  query?: Record<string, string | undefined>;
}

interface MockHarnessOptions {
  pluginSettings?: Record<string, unknown>;
  coreSettings?: Record<string, unknown>;
  computeProviders?: ComputeProvider[];
  storageProviders?: StorageCloudProvider[];
  getTrainingWorkload?: PluginContext['registry']['getTrainingWorkload'];
  deps?: ComfyServerDeps;
}

interface MockHarness {
  rootDir: string;
  dataDir: string;
  appDataRoot: string;
  ctx: PluginContext;
  emittedEvents: StelaxisEvent[];
  emitEvent(event: StelaxisEvent): void;
  onAnyEvent(listener: (event: StelaxisEvent) => void): () => void;
  getRun(id: string): RunRecord | null;
  listLogs(runId: string): RunEventRecord[];
  reattach(run: RunRecord): Promise<void>;
  call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', reqPath: string, opts?: MockRouteCallOpts): Promise<{ status: number; body: Record<string, unknown> }>;
  waitForRun(runId: string, predicate: (run: RunRecord) => boolean, timeoutMs?: number): Promise<RunRecord>;
  dispose(): Promise<void>;
}

function matchRoutePath(pattern: string, actual: string): Record<string, string> | null {
  const patSegs = pattern.split('/').filter(Boolean);
  const actSegs = actual.split('/').filter(Boolean);
  if (patSegs.length !== actSegs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patSegs.length; i++) {
    const p = patSegs[i] ?? '';
    const a = actSegs[i] ?? '';
    if (p.startsWith(':')) {
      params[p.slice(1)] = decodeURIComponent(a);
    } else if (p !== a) {
      return null;
    }
  }
  return params;
}

function createHarness(options: MockHarnessOptions = {}): MockHarness {
  const baseDir = makeTmpDir('stelaxis-p10-harness-');
  const rootDir = path.join(baseDir, 'plugin');
  const dataDir = path.join(baseDir, 'data');
  const appDataRoot = path.join(baseDir, 'appdata');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDataRoot, { recursive: true });

  const pluginSettings = new Map<string, unknown>(Object.entries(options.pluginSettings ?? {}));
  const coreSettings = new Map<string, unknown>(Object.entries(options.coreSettings ?? {}));
  const computeProviders: ComputeProvider[] = [...(options.computeProviders ?? [])];
  const storageProviders: StorageCloudProvider[] = [...(options.storageProviders ?? [])];
  const routes: PluginRouteDefinition[] = [];
  const emittedEvents: StelaxisEvent[] = [];
  const listeners = new Map<string, Set<(ev: StelaxisEvent) => void>>();
  const anyListeners = new Set<(ev: StelaxisEvent) => void>();
  const runs = new Map<string, RunRecord>();
  const runOrder: string[] = [];
  const logs = new Map<string, RunEventRecord[]>();
  const subscriptions: Disposable[] = [];
  let grabLockOwner: string | null = null;
  let reattachHandler: ((run: RunRecord) => Promise<void>) | null = null;
  let logIdSeq = 1;

  const manifest: PluginManifest = {
    id: PLUGIN_ID,
    name: 'ComfyUI',
    version: '2.0.0',
    apiVersion: '1',
    category: 'workload',
    description: 'test',
    author: 'Stelaxis',
    entry: { server: './dist/server.mjs', client: './dist/client.mjs' },
    contributes: { group: 'comfyui', navItems: [], topbarWidget: false, settings: [] },
    permissions: ['process.exec', 'network.local', 'network.remote', 'fs.output'],
  };

  const emitEvent = (event: StelaxisEvent): void => {
    emittedEvents.push(event);
    const set = listeners.get(event.type);
    if (set) {
      for (const fn of set) fn(event);
    }
    for (const fn of anyListeners) fn(event);
  };

  const ctx: PluginContext = {
    pluginId: PLUGIN_ID,
    manifest,
    rootDir,
    dataDir,
    appDataRoot,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    events: {
      emit: emitEvent,
      on: (type, handler) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        const wrapped = (ev: StelaxisEvent) => handler(ev as Extract<StelaxisEvent, { type: typeof type }>);
        set.add(wrapped);
        return { dispose: () => { set?.delete(wrapped); } };
      },
    },
    settings: {
      getAll: () => Object.fromEntries(pluginSettings.entries()),
      get: <T = unknown>(key: string, fallback?: T): T =>
        (pluginSettings.has(key) ? pluginSettings.get(key) : fallback) as T,
      set: (key: string, value: unknown) => { pluginSettings.set(key, value); },
      getCore: <T = unknown>(key: string, fallback?: T): T =>
        (coreSettings.has(key) ? coreSettings.get(key) : fallback) as T,
    },
    registry: {
      registerComputeProvider: (p) => {
        computeProviders.push(p);
        return { dispose: () => { const idx = computeProviders.indexOf(p); if (idx >= 0) computeProviders.splice(idx, 1); } };
      },
      getComputeProvider: (id) => (id ? computeProviders.find((p) => p.id === id) ?? null : computeProviders[0] ?? null),
      listComputeProviders: () => [...computeProviders],
      registerTrainingEngine: () => ({ dispose: () => {} }),
      getTrainingEngine: () => null,
      listTrainingEngines: () => [],
      ...(options.getTrainingWorkload ? { getTrainingWorkload: options.getTrainingWorkload } : {}),
      registerDatasetProvider: () => ({ dispose: () => {} }),
      getDatasetProvider: () => null,
      listDatasetProviders: () => [],
      registerStorageProvider: (p) => {
        storageProviders.push(p);
        return { dispose: () => { const idx = storageProviders.indexOf(p); if (idx >= 0) storageProviders.splice(idx, 1); } };
      },
      getStorageProvider: (id) => (id ? storageProviders.find((p) => p.id === id) ?? null : storageProviders[0] ?? null),
      listStorageProviders: () => [...storageProviders],
      registerWorkflowPort: () => ({ dispose: () => {} }),
      getWorkflowPort: () => null,
      listWorkflowPorts: () => [],
    },
    runs: {
      createRun: (input) => {
        const now = Date.now();
        const rec: RunRecord = {
          ...input,
          logOffset: 0,
          startedAt: now,
          updatedAt: now,
          finishedAt: null,
        };
        runs.set(rec.id, rec);
        runOrder.unshift(rec.id);
        logs.set(rec.id, []);
        emitEvent({ type: 'run.updated', run: { ...rec, metrics: { ...rec.metrics } } });
        return rec;
      },
      getRun: (id) => runs.get(id) ?? null,
      listRuns: (filter) => {
        const out: RunRecord[] = [];
        for (const id of runOrder) {
          const r = runs.get(id);
          if (!r) continue;
          if (filter?.kind && r.kind !== filter.kind) continue;
          if (filter?.pluginId && r.pluginId !== filter.pluginId) continue;
          out.push(r);
          if (filter?.limit && out.length >= filter.limit) break;
        }
        return out;
      },
      updateRun: (id, patch) => {
        const cur = runs.get(id);
        if (!cur) return null;
        const next: RunRecord = {
          ...cur,
          ...patch,
          metrics: patch.metrics ? { ...cur.metrics, ...patch.metrics } : cur.metrics,
          updatedAt: Date.now(),
        };
        runs.set(id, next);
        emitEvent({ type: 'run.updated', run: { ...next, metrics: { ...next.metrics } } });
        return next;
      },
      appendLog: (runId, level, message, metric) => {
        const arr = logs.get(runId) ?? [];
        const rec: RunEventRecord = {
          id: logIdSeq++,
          runId,
          seq: arr.length + 1,
          level,
          message,
          step: metric?.step ?? null,
          loss: metric?.loss ?? null,
          createdAt: Date.now(),
        };
        arr.push(rec);
        logs.set(runId, arr);
        emitEvent({ type: 'run.log', runId, entry: rec });
        return rec;
      },
      listLogs: (runId) => [...(logs.get(runId) ?? [])],
      acquireGlobalGrabLock: (ownerId) => {
        if (grabLockOwner && grabLockOwner !== ownerId) return null;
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
    },
    subscriptions,
    registerRoute: (route) => {
      routes.push(route);
      return { dispose: () => { const idx = routes.indexOf(route); if (idx >= 0) routes.splice(idx, 1); } };
    },
    registerInterval: () => ({ dispose: () => {} }),
    registerDiagnostic: () => ({ dispose: () => {} }),
  };

  const plugin = createComfyServerPlugin({
    isPortOccupied: async () => false,
    probeLocal: async () => true,
    probeAttempts: 3,
    probeDelayMs: 5,
    ...options.deps,
  });
  void plugin.activate(ctx);

  const dispose = async () => {
    for (const sub of subscriptions.splice(0)) {
      await sub.dispose();
    }
    if (plugin.deactivate) await plugin.deactivate();
  };
  activeDisposables.push({ dispose });

  const call = async (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    reqPath: string,
    opts?: MockRouteCallOpts,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const [pathname, queryStr] = reqPath.split('?');
    const query: Record<string, string | undefined> = { ...(opts?.query ?? {}) };
    if (queryStr) {
      const sp = new URLSearchParams(queryStr);
      sp.forEach((v, k) => { query[k] = v; });
    }
    for (const r of routes) {
      if (r.method !== method) continue;
      const params = matchRoutePath(r.path, pathname ?? reqPath);
      if (!params) continue;
      const resp: PluginHttpResponse = await r.handler({
        method,
        path: pathname ?? reqPath,
        query,
        params,
        body: opts?.body,
        headers: {},
        signal: new AbortController().signal,
      });
      return {
        status: resp.status ?? 200,
        body: (resp.body ?? {}) as Record<string, unknown>,
      };
    }
    throw new Error(`No route matched ${method} ${reqPath}`);
  };

  const waitForRun = async (
    runId: string,
    predicate: (run: RunRecord) => boolean,
    timeoutMs = 3_000,
  ): Promise<RunRecord> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const cur = runs.get(runId);
      if (cur && predicate(cur)) return cur;
      await new Promise((r) => setTimeout(r, 10));
    }
    const last = runs.get(runId);
    throw new Error(`Timed out waiting for run ${runId} (last status=${last?.status ?? 'missing'}, msg=${last?.metrics.message ?? ''})`);
  };

  return {
    rootDir,
    dataDir,
    appDataRoot,
    ctx,
    emittedEvents,
    emitEvent,
    onAnyEvent: (listener) => {
      anyListeners.add(listener);
      return () => { anyListeners.delete(listener); };
    },
    getRun: (id) => runs.get(id) ?? null,
    listLogs: (runId) => [...(logs.get(runId) ?? [])],
    reattach: async (run) => {
      if (!reattachHandler) throw new Error('No reattach handler registered');
      await reattachHandler(run);
    },
    call,
    waitForRun,
    dispose,
  };
}

interface MockComputeSpy {
  provider: ComputeProvider;
  acquireCalls: number;
  acquireReqs: (AcquireGpuRequest & { idempotencyKey?: string })[];
  releaseCalls: number;
  releasedSessions: string[];
  execScripts: string[];
  uploadedFiles: { localPath: string; remotePath: string }[];
  uploadedDirs: { localDir: string; remoteDir: string; fileCount: number }[];
  openedForwards: { sessionName: string; remotePort: number; localPort: number }[];
  closedForwards: number[];
  activeForwards: PortForwardInfo[];
  sessions: ComputeSession[];
}

interface MockComputeHooks {
  onAcquire?: (req: AcquireGpuRequest & { idempotencyKey?: string }, callIndex: number, signal: AbortSignal) => Promise<ComputeSession>;
  onExec?: (session: ComputeSession, script: string, opts?: ExecOptions) => Promise<ExecResult>;
  onOpenForward?: (session: ComputeSession, remotePort: number, localPort: number) => Promise<PortForwardInfo>;
}

function createMockComputeProvider(hooks: MockComputeHooks = {}): MockComputeSpy {
  const spy: MockComputeSpy = {
    provider: null as unknown as ComputeProvider,
    acquireCalls: 0,
    acquireReqs: [],
    releaseCalls: 0,
    releasedSessions: [],
    execScripts: [],
    uploadedFiles: [],
    uploadedDirs: [],
    openedForwards: [],
    closedForwards: [],
    activeForwards: [],
    sessions: [],
  };

  const provider: ComputeProvider = {
    id: 'mock-compute',
    displayName: 'Mock Compute Pool',
    getOverview: async (): Promise<ComputeOverview> => ({
      providerId: 'mock-compute',
      connected: true,
      canMutate: true,
      accounts: [],
      sessions: [...spy.sessions],
      forwards: [...spy.activeForwards],
    }),
    acquire: async (req, onEvent: (e: ProvisionEvent) => void, signal: AbortSignal): Promise<ComputeSession> => {
      spy.acquireCalls += 1;
      const typedReq = req as AcquireGpuRequest & { idempotencyKey?: string };
      spy.acquireReqs.push({ ...typedReq });
      onEvent({ stage: 'allocating', message: 'allocating mock GPU' });
      if (hooks.onAcquire) {
        const s = await hooks.onAcquire(typedReq, spy.acquireCalls, signal);
        if (!spy.sessions.some((x) => x.name === s.name)) spy.sessions.push(s);
        return s;
      }
      const session: ComputeSession = {
        id: `sess-${spy.acquireCalls}`,
        name: typedReq.reuseSession || `stelaxis-comfy-mock-${spy.acquireCalls}`,
        providerId: 'mock-compute',
        hardware: typedReq.hardware,
        gpuName: `NVIDIA ${typedReq.hardware}`,
        status: 'running',
        reused: Boolean(typedReq.reuseSession),
      };
      if (!spy.sessions.some((x) => x.name === session.name)) spy.sessions.push(session);
      return session;
    },
    release: async (session: ComputeSession) => {
      spy.releaseCalls += 1;
      spy.releasedSessions.push(session.name);
      spy.sessions = spy.sessions.filter((s) => s.name !== session.name);
    },
    extend: async () => ({ ok: true }),
    exec: async (session: ComputeSession, script: string, opts?: ExecOptions): Promise<ExecResult> => {
      spy.execScripts.push(script);
      if (hooks.onExec) return hooks.onExec(session, script, opts);
      return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
    },
    uploadFile: async (_session, localPath, remotePath) => {
      spy.uploadedFiles.push({ localPath, remotePath });
    },
    downloadFile: async () => {},
    packAndUploadDir: async (_session, localDir, remoteDir) => {
      let fileCount = 0;
      const countFiles = (d: string) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, ent.name);
          if (ent.isDirectory()) countFiles(full);
          else if (ent.isFile()) fileCount += 1;
        }
      };
      countFiles(localDir);
      spy.uploadedDirs.push({ localDir, remoteDir, fileCount });
      return { fileCount, archiveBytes: fileCount * 128 };
    },
    openPortForward: async (session, remotePort, localPort, healthPath): Promise<PortForwardInfo> => {
      spy.openedForwards.push({ sessionName: session.name, remotePort, localPort });
      const info: PortForwardInfo = hooks.onOpenForward
        ? await hooks.onOpenForward(session, remotePort, localPort)
        : {
            localPort,
            remotePort,
            sessionName: session.name,
            url: `http://127.0.0.1:${localPort}`,
            healthPath,
            health: 'healthy',
            state: 'up',
          };
      spy.activeForwards = spy.activeForwards.filter((f) => f.localPort !== localPort);
      spy.activeForwards.push(info);
      return info;
    },
    closePortForward: async (localPort) => {
      spy.closedForwards.push(localPort);
      spy.activeForwards = spy.activeForwards.filter((f) => f.localPort !== localPort);
    },
  };

  spy.provider = provider;
  return spy;
}

interface MockStorageSpy {
  provider: StorageCloudProvider;
  ensureCalls: EnsureAssetsRequest[];
}

function createMockStorageProvider(opts?: {
  failWithError?: string;
  cachedModels?: CachedModelEntry[];
}): MockStorageSpy {
  const spy: MockStorageSpy = {
    provider: null as unknown as StorageCloudProvider,
    ensureCalls: [],
  };
  spy.provider = {
    id: 'mock-storage-cloud',
    displayName: 'Mock Storage Cloud',
    ensureAssetsOnSession: async (req: EnsureAssetsRequest): Promise<EnsureAssetsResult> => {
      spy.ensureCalls.push(req);
      if (opts?.failWithError) {
        return {
          ok: false,
          resolvedPaths: {},
          cacheHits: 0,
          downloadedBytes: 0,
          elapsedMs: 12,
          error: opts.failWithError,
        };
      }
      const resolvedPaths: Record<string, string> = {};
      for (const a of req.assets) {
        resolvedPaths[a.role] = `${req.remoteTargetDir}/${a.targetSubdir || a.role}/${a.filename || 'model.safetensors'}`;
      }
      return {
        ok: true,
        resolvedPaths,
        cacheHits: req.assets.length,
        downloadedBytes: 0,
        elapsedMs: 25,
      };
    },
    listCachedModels: async () => opts?.cachedModels ?? [
      { key: 'flux-schnell', repoOrUrl: 'black-forest-labs/FLUX.1-schnell', sizeBytes: 1024, location: 'drive', updatedAt: 1700000000000 },
    ],
    evictCacheEntry: async () => true,
    archiveArtifacts: async () => ({ ok: true, destinations: [] }),
    checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
  };
  return spy;
}

const SAMPLE_CLOUD_ASSET: ModelAssetSource = {
  role: 'transformer',
  sourceType: 'huggingface',
  repoOrUrl: 'black-forest-labs/FLUX.1-schnell',
  revision: 'main',
  filename: 'flux1-schnell.safetensors',
  targetSubdir: 'diffusion_models',
  requiresAuth: false,
};

describe('workload-comfyui helpers & security invariants', () => {
  it('blocks reserved Colab port 8080 and out-of-range/non-integer ports', () => {
    expect(validateForwardPort(8080).ok).toBe(false);
    expect(validateForwardPort(80).ok).toBe(false);
    expect(validateForwardPort(1023).ok).toBe(false);
    expect(validateForwardPort(70000).ok).toBe(false);
    expect(validateForwardPort(Number.NaN).ok).toBe(false);
    expect(validateForwardPort(8188.5).ok).toBe(false);
    expect(validateForwardPort(1024).ok).toBe(true);
    expect(validateForwardPort(8188).ok).toBe(true);
    expect(validateForwardPort(8189).ok).toBe(true);
  });

  it('preserves job subfolder hierarchy and rejects traversal/option-injection/metachar LoRA paths', () => {
    const a = buildRemoteLoraPath('anima_job_a/step_1000.safetensors');
    const b = buildRemoteLoraPath('moss_job_b\\step_1000.safetensors');
    expect(a).toBe('/content/ComfyUI/models/loras/stelaxis/anima_job_a/step_1000.safetensors');
    expect(b).toBe('/content/ComfyUI/models/loras/stelaxis/moss_job_b/step_1000.safetensors');
    expect(a).not.toBe(b);

    expect(() => buildRemoteLoraPath('../escape.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('../../evil.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('/etc/passwd')).toThrow();
    expect(() => buildRemoteLoraPath('C:\\Windows\\evil.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('-evil/model.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('-bad.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('.hidden/model.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('a\0b.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('a;rm.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('a$(id).safetensors')).toThrow();
  });

  it('validates Git refs and HTTPS repo URLs against flag injection, traversal, and SSRF', () => {
    expect(validateGitRef('master')).toBe('master');
    expect(validateGitRef('v0.3.10')).toBe('v0.3.10');
    expect(validateGitRef('release/v1.2')).toBe('release/v1.2');

    const badRefs = [
      '--upload-pack=id',
      '-c core.sshCommand=id',
      'main..HEAD',
      'main..evil',
      'a@{0}',
      'bad.lock',
      'a/b.lock',
      'main branch',
      "main'evil",
      'main"evil',
      'main;id',
      'main$(id)',
      'main`id`',
      'a/-flag',
      'a/.dot',
    ];
    for (const ref of badRefs) {
      expect(() => validateGitRef(ref)).toThrow();
    }

    expect(validateHttpsRepoUrl('https://github.com/ltdrdata/ComfyUI-Manager.git')).toBe(
      'https://github.com/ltdrdata/ComfyUI-Manager.git',
    );
    const badUrls = [
      'http://github.com/ltdrdata/ComfyUI-Manager.git',
      'http://127.0.0.1/repo.git',
      'https://127.0.0.1/repo.git',
      'https://localhost/repo.git',
      'https://10.0.0.1/repo.git',
      'https://169.254.169.254/latest/meta-data',
      'https://172.16.0.1/repo.git',
      'https://192.168.1.1/repo.git',
      'https://[::1]/repo.git',
      'https://2130706433/repo.git',
      'https://0x7f000001/repo.git',
      'https://metadata.google.internal/computeMetadata',
      'file:///etc/passwd',
      'https://user:pass@github.com/a/b.git',
      'https://github.com:8443/a/b.git',
      'https://github.com/a/b.git;id',
      'https://github.com/a/b.git$(id)',
      'https://github.com/a/b.git`id`',
      'https://github.com/a/b.git?x=1',
      'https://github.com/-evil/repo.git',
      'https://github.com/a/../b.git',
      'https://github.com/a/%2e%2e/b.git',
    ];
    for (const url of badUrls) {
      expect(() => validateHttpsRepoUrl(url)).toThrow();
    }

    // buildInstallScript must use git checkout FETCH_HEAD and never invalid `git checkout -- <ref>`
    const script = buildInstallScript('v0.3.10', [
      { name: 'ComfyUI-Manager', repoUrl: 'https://github.com/ltdrdata/ComfyUI-Manager.git', ref: 'main', installRequirements: true },
    ], []);
    expect(script).toContain('git checkout FETCH_HEAD');
    expect(script).not.toContain('git checkout -- ');
  });
});

describe('workload-comfyui standalone routes with zero other plugins', () => {
  it('serves GET /meta, GET /presets, GET /port-check, and custom preset CRUD as 200 OK with zero other plugins', async () => {
    const h = createHarness();

    const meta = await h.call('GET', '/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.hasComputeProvider).toBe(false);
    expect(meta.body.providers).toEqual([]);
    expect(meta.body.hasStorageCloud).toBe(false);
    expect(meta.body.storageProviders).toEqual([]);
    expect(meta.body.cachedCloudModels).toEqual([]);
    expect(meta.body.defaultPort).toBe(8188);

    const presets = await h.call('GET', '/presets');
    expect(presets.status).toBe(200);
    expect(presets.body.ok).toBe(true);
    const list = presets.body.presets as ComfyPreset[];
    expect(list.map((p) => p.id)).toEqual(['standard-image', 'flux-anima', 'custom']);
    expect(list.every((p) => p.isBuiltin)).toBe(true);

    const portCheck = await h.call('GET', '/port-check?port=8188');
    expect(portCheck.status).toBe(200);
    expect(portCheck.body).toMatchObject({
      ok: true,
      port: 8188,
      valid: true,
      occupied: false,
      available: true,
      suggestedPort: null,
    });

    const created = await h.call('POST', '/presets', {
      body: {
        id: 'my-anime-pack',
        name: '二次元测试包',
        description: '仅用于单元测试',
        recommendedHardware: 'L4',
        customNodes: [
          {
            name: 'ComfyUI-Manager',
            repoUrl: 'https://github.com/ltdrdata/ComfyUI-Manager.git',
            ref: 'main',
            installRequirements: true,
          },
        ],
      },
    });
    expect(created.status).toBe(200);
    expect(created.body.ok).toBe(true);
    expect((created.body.presets as ComfyPreset[]).some((p) => p.id === 'my-anime-pack')).toBe(true);

    const presetFile = path.join(h.dataDir, 'comfy-presets.json');
    expect(fs.existsSync(presetFile)).toBe(true);
    const rawBuf = fs.readFileSync(presetFile);
    expect(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf).toBe(false);

    const deleted = await h.call('DELETE', '/presets/my-anime-pack');
    expect(deleted.status).toBe(200);
    expect(deleted.body.ok).toBe(true);
    expect((deleted.body.presets as ComfyPreset[]).map((p) => p.id)).toEqual([
      'standard-image',
      'flux-anima',
      'custom',
    ]);

    // POST /start without any compute provider returns clean 400
    const noComputeStart = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(noComputeStart.status).toBe(400);
    expect(noComputeStart.body.ok).toBe(false);
  });
});

describe('workload-comfyui port probing, conflict suggestion, and 8080 ban', () => {
  it('rejects 8080, suggests 8189 when 8188 is occupied, skips 8080 when scanning, and blocks /start with 409 before acquire', async () => {
    // suggestAvailablePort skips reserved 8080 automatically
    const skipped8080 = await suggestAvailablePort(8079, async (p) => p === 8079);
    expect(skipped8080).toBe(8081);

    const direct8080 = await checkPortAvailability(8080, { isPortOccupied: async () => false });
    expect(direct8080.valid).toBe(false);
    expect(direct8080.available).toBe(false);
    expect(direct8080.suggestedPort).toBe(8188);

    const compute = createMockComputeProvider();
    const h = createHarness({
      computeProviders: [compute.provider],
      deps: {
        isPortOccupied: async (p) => p === 8188,
      },
    });

    const check8080 = await h.call('GET', '/port-check?port=8080');
    expect(check8080.status).toBe(200);
    expect(check8080.body).toMatchObject({ ok: true, port: 8080, valid: false, available: false, suggestedPort: 8189 });

    const check8188 = await h.call('GET', '/port-check?port=8188');
    expect(check8188.status).toBe(200);
    expect(check8188.body).toMatchObject({
      ok: true,
      port: 8188,
      valid: true,
      occupied: true,
      available: false,
      suggestedPort: 8189,
    });

    const startOccupied = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(startOccupied.status).toBe(409);
    expect(startOccupied.body.ok).toBe(false);
    expect(startOccupied.body.suggestedPort).toBe(8189);
    expect(compute.acquireCalls).toBe(0);
    expect(compute.releaseCalls).toBe(0);

    const start8080 = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8080 },
    });
    expect(start8080.status).toBe(400);
    expect(compute.acquireCalls).toBe(0);
  });
});

describe('workload-comfyui localDesktopReader strict read-only and symlink isolation', () => {
  it('scans temp workflows/LoRAs, skips out-of-root symlinks/junctions, keeps installations.json byte-identical, and never probes host %APPDATA%', async () => {
    const sandbox = makeTmpDir('stelaxis-p10-desktop-');
    const wfDir = path.join(sandbox, 'workflows');
    const outDir = path.join(sandbox, 'output');
    const localLorasDir = path.join(sandbox, 'comfy-loras');
    const outsideDir = path.join(sandbox, 'outside-secret');

    fs.mkdirSync(path.join(wfDir, 'flux'), { recursive: true });
    fs.mkdirSync(path.join(outDir, 'job_alpha'), { recursive: true });
    fs.mkdirSync(path.join(localLorasDir, 'pack1'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(wfDir, 'basic.json'), '{"nodes":[]}\n', 'utf8');
    fs.writeFileSync(path.join(wfDir, 'flux', 'anima_v1.json'), '{"nodes":[1]}\n', 'utf8');
    fs.writeFileSync(path.join(wfDir, 'notes.txt'), 'ignored', 'utf8');
    fs.writeFileSync(path.join(outDir, 'job_alpha', 'step_1000.safetensors'), Buffer.alloc(64, 1));
    fs.writeFileSync(path.join(localLorasDir, 'pack1', 'style.safetensors'), Buffer.alloc(64, 2));

    // Outside files linked via junction/symlink MUST be skipped
    fs.writeFileSync(path.join(outsideDir, 'escaped_workflow.json'), '{"secret":true}\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'escaped_lora.safetensors'), Buffer.alloc(64, 9));
    const linkType: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outsideDir, path.join(wfDir, 'escaped_link'), linkType);
    fs.symlinkSync(outsideDir, path.join(outDir, 'escaped_link'), linkType);
    fs.symlinkSync(outsideDir, path.join(localLorasDir, 'escaped_link'), linkType);

    // Mock installations.json inside temp sandbox (NEVER host %APPDATA%)
    const instPath = path.join(sandbox, 'installations.json');
    const instContent = `${JSON.stringify([{ basePath: 'D:\\MockComfy', version: '0.4.12' }], null, 2)}\n`;
    fs.writeFileSync(instPath, instContent, 'utf8');
    const fixedTime = new Date('2025-01-15T08:30:00.000Z');
    fs.utimesSync(instPath, fixedTime, fixedTime);
    const beforeStat = fs.statSync(instPath);
    const beforeSha = sha256File(instPath);

    const scanned = scanLocalDesktopAssets({
      workflowsDir: wfDir,
      outputDir: outDir,
      localLorasDir,
      installationsJsonPath: instPath,
    });

    expect(scanned.workflowCount).toBe(2);
    expect(scanned.workflows.map((w) => w.relPath).sort()).toEqual(['basic.json', 'flux/anima_v1.json']);
    expect(scanned.workflows.some((w) => w.relPath.includes('escaped'))).toBe(false);

    expect(scanned.loras.map((l) => l.relPath).sort()).toEqual([
      'job_alpha/step_1000.safetensors',
      'local/pack1/style.safetensors',
    ]);
    expect(scanned.loras.some((l) => l.relPath.includes('escaped'))).toBe(false);
    expect(scanned.loras.find((l) => l.relPath.startsWith('job_alpha/'))?.source).toBe('output');
    expect(scanned.loras.find((l) => l.relPath.startsWith('local/'))?.source).toBe('comfy_local');

    // resolveLocalLoraFile also blocks junction/symlink escape
    expect(resolveLocalLoraFile('escaped_link/escaped_lora.safetensors', { outputDir: outDir, localLorasDir })).toBeNull();
    expect(resolveLocalLoraFile('local/escaped_link/escaped_lora.safetensors', { outputDir: outDir, localLorasDir })).toBeNull();

    expect(scanned.installations).toEqual({
      valid: true,
      entryCount: 1,
      basePath: 'D:\\MockComfy',
      version: '0.4.12',
    });

    // Strict read-only proof: mtimeMs and SHA-256 unchanged byte-for-byte
    const afterStat = fs.statSync(instPath);
    const afterSha = sha256File(instPath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterSha).toBe(beforeSha);

    // Corrupt / BOM installations.json degrades safely without throwing
    const badInstPath = path.join(sandbox, 'bad-installations.json');
    fs.writeFileSync(badInstPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]));
    expect(readInstallationsJsonReadOnly(badInstPath).valid).toBe(false);

    // When installationsJsonPath is NOT configured, installations is null and never probes %APPDATA%
    const unconfigured = scanLocalDesktopAssets({ outputDir: outDir });
    expect(unconfigured.installations).toBeNull();

    // Static safeguard: localDesktopReader.ts must contain zero APPDATA/USERPROFILE refs and zero write APIs
    const readerSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/localDesktopReader.ts'),
      'utf8',
    );
    expect(readerSrc).not.toMatch(/APPDATA|USERPROFILE|LOCALAPPDATA/);
    expect(readerSrc).not.toMatch(/\b(writeFile|appendFile|mkdir|rename|unlink|rmSync|rm\(|openSync)\b/);
  });
});

describe('workload-comfyui presets & security validation', () => {
  it('enforces 3 complete builtin presets, blocks builtin deletion/overwrite, and rejects Git Ref & repoUrl injections', async () => {
    expect(BUILTIN_COMFY_PRESETS.length).toBe(3);
    expect(BUILTIN_COMFY_PRESETS.map((p) => p.id)).toEqual(['standard-image', 'flux-anima', 'custom']);

    const compute = createMockComputeProvider();
    const h = createHarness({ computeProviders: [compute.provider] });

    // Builtin deletion forbidden
    for (const id of ['standard-image', 'flux-anima', 'custom']) {
      const del = await h.call('DELETE', `/presets/${id}`);
      expect(del.status).toBe(400);
      expect(del.body.ok).toBe(false);

      const overwrite = await h.call('POST', '/presets', {
        body: { id, name: 'tampered', customNodes: [] },
      });
      expect(overwrite.status).toBe(400);
    }

    // Non-existent delete -> 404
    const delMissing = await h.call('DELETE', '/presets/does-not-exist');
    expect(delMissing.status).toBe(404);

    // Malicious Git refs rejected in preset save and in /start
    const injectedRefs = ['main..evil', 'a@{0}', '--upload-pack=id', '-c core.sshCommand=id', 'main branch', "a'b", 'a"b'];
    for (const badRef of injectedRefs) {
      const saveRes = await h.call('POST', '/presets', {
        body: {
          id: 'bad-ref-preset',
          name: 'bad',
          customNodes: [{ name: 'NodeA', repoUrl: 'https://github.com/org/node.git', ref: badRef }],
        },
      });
      expect(saveRes.status).toBe(400);

      const startRes = await h.call('POST', '/start', {
        body: {
          hardware: 'L4',
          presetId: 'custom',
          localPort: 8188,
          customNodes: [{ name: 'NodeA', repoUrl: 'https://github.com/org/node.git', ref: badRef }],
        },
      });
      expect(startRes.status).toBe(400);
    }

    // Malicious non-https / SSRF / shell-metachar repoUrls rejected
    const injectedUrls = [
      'http://github.com/org/node.git',
      'http://127.0.0.1/node.git',
      'https://127.0.0.1/node.git',
      'https://169.254.169.254/latest',
      'https://localhost/node.git',
      'file:///etc/passwd',
      'https://github.com/org/node.git;touch /tmp/pwn',
      'https://github.com/org/node.git$(whoami)',
    ];
    for (const badUrl of injectedUrls) {
      const parsed = ComfyPresetSchema.safeParse({
        id: 'bad-url-preset',
        name: 'bad',
        customNodes: [{ name: 'NodeA', repoUrl: badUrl, ref: 'main' }],
      });
      expect(parsed.success).toBe(false);

      const launchParsed = ComfyLaunchRequestSchema.safeParse({
        hardware: 'L4',
        presetId: 'custom',
        localPort: 8188,
        customNodes: [{ name: 'NodeA', repoUrl: badUrl, ref: 'main' }],
      });
      expect(launchParsed.success).toBe(false);
    }

    expect(compute.acquireCalls).toBe(0);
    expect(compute.releaseCalls).toBe(0);
  });
});

describe('P17 ComfyUI cross-plugin selections', () => {
  it('uses the verified selected LoRA for launch and hot sync, and blocks changed files before acquiring', async () => {
    const outputDir = makeTmpDir('stelaxis-p17-comfy-delivery-');
    const jobDir = path.join(outputDir, 'job-45');
    fs.mkdirSync(jobDir);
    const runId = 'train-p17-delivery';
    const artifacts = ['early.safetensors', 'final.safetensors'].map((file, index) => {
      const value = Buffer.alloc(64, index + 1);
      fs.writeFileSync(path.join(jobDir, file), value);
      return { file, bytes: value.length, sha256: crypto.createHash('sha256').update(value).digest('hex') };
    });
    const manifest = JSON.stringify({ schemaVersion: 2, runId, artifacts });
    fs.writeFileSync(path.join(jobDir, 'run_manifest.json'), manifest);
    const compute = createMockComputeProvider();
    const uploadedWeights: { path: string; sha256: string }[] = [];
    const originalUpload = compute.provider.uploadFile.bind(compute.provider);
    compute.provider.uploadFile = async (session, local, remote, opts) => {
      if (remote.includes('/loras/stelaxis/')) {
        uploadedWeights.push({ path: remote, sha256: crypto.createHash('sha256').update(fs.readFileSync(local)).digest('hex') });
      }
      await originalUpload(session, local, remote, opts);
    };
    let trainerEnabled = true;
    const trainer = {
      id: 'stelaxis.trainer-studio',
      startTraining: async () => { throw new Error('training should not start'); },
      cancelTraining: async () => { throw new Error('training should not cancel'); },
      findRunByIdempotencyKey: () => null,
    };
    const h = createHarness({
      computeProviders: [compute.provider], coreSettings: { outputDir },
      getTrainingWorkload: (id) => trainerEnabled && id === trainer.id ? trainer : null,
    });
    h.ctx.runs.createRun({
      id: runId, pluginId: trainer.id, kind: 'train', status: 'completed', title: '交付测试',
      providerId: 'mock-compute', config: {}, session: null, autoStop: false,
      metrics: { ...{ localOutputPath: jobDir, deliveryState: {
        deliveryVerified: true, archivedAllRequiredTargets: true,
        loraFiles: artifacts.map((item) => 'job-45/' + item.file),
        primaryWeight: artifacts[1], manifestSha256: crypto.createHash('sha256').update(manifest).digest('hex'),
      } } },
    });
    const defaultPick = { deliverySelection: { runId } };
    const earlyPick = { deliverySelection: { runId, index: 0 } };
    const launch = { hardware: 'L4', presetId: 'standard-image', localPort: 8188 };
    const preview = await h.call('POST', '/launch-selection', { body: defaultPick });
    expect(preview.body).toEqual({ ok: true, delivery: { label: '训练交付', fileName: 'final.safetensors' } });
    expect(compute.acquireCalls).toBe(0);
    expect((await h.call('GET', '/meta')).body.recentTrainedLoras).toEqual([
      expect.objectContaining({ runId, index: 1, primary: true }),
      expect.objectContaining({ runId, index: 0, primary: false }),
    ]);

    fs.writeFileSync(path.join(jobDir, 'early.safetensors'), Buffer.alloc(64, 9));
    expect((await h.call('POST', '/start', { body: { ...launch, ...earlyPick } })).status).toBe(400);
    expect(compute.acquireCalls).toBe(0);
    expect(uploadedWeights).toEqual([]);

    const start = await h.call('POST', '/start', { body: { ...launch, ...defaultPick } });
    expect(start.status).toBe(200);
    const comfyRunId = (start.body.run as RunRecord).id;
    await h.waitForRun(comfyRunId, (run) => run.status === 'running');
    expect(uploadedWeights).toEqual([{ path: '/content/ComfyUI/models/loras/stelaxis/job-45/final.safetensors', sha256: artifacts[1]?.sha256 }]);

    const hot = (pick: typeof earlyPick | typeof defaultPick) => h.call('POST', '/sync-lora', { body: { runId: comfyRunId, ...pick } });
    expect((await hot(earlyPick)).status).toBe(400);
    fs.writeFileSync(path.join(jobDir, 'early.safetensors'), Buffer.alloc(64, 1));
    expect((await hot(earlyPick)).body).toMatchObject({ ok: true, syncedCount: 1 });
    expect(uploadedWeights).toHaveLength(2);
    expect(uploadedWeights[1]).toEqual({ path: '/content/ComfyUI/models/loras/stelaxis/job-45/early.safetensors', sha256: artifacts[0]?.sha256 });

    trainerEnabled = false;
    expect((await h.call('GET', '/meta')).body.recentTrainedLoras).toEqual([]);
    expect((await h.call('POST', '/launch-selection', { body: defaultPick })).body.ok).toBe(false);
    expect((await hot(defaultPick)).status).toBe(400);
    expect(uploadedWeights).toHaveLength(2);
    expect(compute.acquireCalls).toBe(1);
    expect(compute.releaseCalls).toBe(0);
  });

  it('fails before allocation for vanished manual LoRAs and an explicitly chosen reuse session', async () => {
    const outputDir = makeTmpDir('stelaxis-p17-comfy-retained-selection-');
    const selectedPath = path.join(outputDir, 'picked.safetensors');
    fs.writeFileSync(selectedPath, Buffer.alloc(64, 1));
    const compute = createMockComputeProvider();
    const h = createHarness({ computeProviders: [compute.provider], coreSettings: { outputDir } });
    const initial = await h.call('GET', '/meta');
    expect(initial.body.loras).toEqual([expect.objectContaining({ relPath: 'picked.safetensors' })]);
    fs.unlinkSync(selectedPath);
    const launch = { hardware: 'L4', presetId: 'standard-image', localPort: 8188 };
    const missingFile = await h.call('POST', '/start', { body: { ...launch, syncLocalLoras: ['picked.safetensors'] } });
    expect(missingFile.status).toBe(400);
    expect(missingFile.body.error).toContain('已选本机 LoRA 不可用');
    const missingSession = await h.call('POST', '/start', { body: { ...launch, reuseSession: 'removed', requireVisibleSession: true } });
    expect(missingSession.status).toBe(400);
    expect(missingSession.body.error).toContain('已选复用会话不可用');
    expect(compute.acquireCalls).toBe(0);
    const cleared = await h.call('POST', '/start', { body: launch });
    expect(cleared.status).toBe(200);
    await h.waitForRun((cleared.body.run as RunRecord).id, (run) => run.status === 'running');
    expect(compute.acquireCalls).toBe(1);
  });

  it('loads an opaque uncached storage favorite as the exact selected file and rejects it after storage disappears', async () => {
    const compute = createMockComputeProvider();
    const storage = createMockStorageProvider({ cachedModels: [] });
    const asset: ModelAssetSource = {
      role: 'lora_base', sourceType: 'huggingface', repoOrUrl: 'model-owner/same-repo',
      revision: 'second', filename: 'variants/second.safetensors', targetSubdir: 'unrelated',
      requiresAuth: false,
    };
    const originalIdentity = 'a'.repeat(64);
    let replacement = false;
    storage.provider.resolveStorageFavorite = async (id) => {
      if (id === 'selected-second') return {
        id, name: '第二个变体', category: 'lora', identity: replacement ? 'b'.repeat(64) : originalIdentity,
        asset: replacement ? { ...asset, revision: 'replacement' } : asset,
      };
      if (id === 'wrong-category') return { id, name: '不匹配的底模', category: 'base_model', identity: originalIdentity, asset };
      return null;
    };
    const ensure = storage.provider.ensureAssetsOnSession.bind(storage.provider);
    storage.provider.ensureAssetsOnSession = async (req) => {
      const result = await ensure(req);
      return { ...result, resolvedPaths: { lora_base: req.remoteTargetDir + '/' + req.assets[0]?.filename } };
    };
    const h = createHarness({ computeProviders: [compute.provider] });
    const registration = h.ctx.registry.registerStorageProvider(storage.provider);
    const pick = { storageFavorite: 'selected-second', storageFavoriteIdentity: originalIdentity };
    const launch = { hardware: 'L4', presetId: 'standard-image', localPort: 8188 };
    const preview = await h.call('POST', '/launch-selection', { body: pick });
    expect(preview.body).toEqual({ ok: true, storage: { label: '第二个变体', category: 'lora', identity: originalIdentity } });
    expect((await h.call('POST', '/start', { body: { ...launch, storageFavorite: 'selected-second' } })).status).toBe(400);
    expect((await h.call('POST', '/start', { body: { ...launch, ...pick, storageFavorite: 'wrong-category' } })).status).toBe(400);
    replacement = true;
    expect((await h.call('POST', '/launch-selection', { body: pick })).body.ok).toBe(false);
    expect((await h.call('POST', '/start', { body: { ...launch, ...pick } })).status).toBe(400);
    replacement = false;
    expect(compute.acquireCalls).toBe(0);
    expect(storage.ensureCalls).toEqual([]);
    const start = await h.call('POST', '/start', { body: { ...launch, ...pick, __stelaxisStorageProviderId: 'spoofed-input' } });
    expect(start.status).toBe(200);
    const comfyRun = start.body.run as RunRecord;
    expect(comfyRun.config.__stelaxisStorageProviderId).toBe(storage.provider.id);
    await h.waitForRun(comfyRun.id, (run) => run.status === 'running');
    expect(storage.ensureCalls).toHaveLength(1);
    expect(storage.ensureCalls[0]?.remoteTargetDir).toBe('/content/ComfyUI/models/loras');
    expect(storage.ensureCalls[0]?.assets).toEqual([{ ...asset, targetSubdir: '' }]);
    expect(JSON.stringify(h.getRun(comfyRun.id))).not.toContain(asset.repoOrUrl);
    expect((await h.call('POST', '/stop', { body: { runId: comfyRun.id, stopSession: false } })).body.ok).toBe(true);
    await registration.dispose();
    expect((await h.call('POST', '/launch-selection', { body: pick })).body.ok).toBe(false);
    expect((await h.call('POST', '/start', { body: { ...launch, ...pick } })).status).toBe(400);
    expect(compute.acquireCalls).toBe(1);
    expect(storage.ensureCalls).toHaveLength(1);
  });
});

describe('workload-comfyui optional storage-cloud absent & present modes', () => {
  it('blocks selected cloud models while storage is absent and permits explicit launch without them', async () => {
    const compute = createMockComputeProvider();
    const h = createHarness({ computeProviders: [compute.provider] });
    const storage = h.ctx.registry.registerStorageProvider(createMockStorageProvider().provider);
    expect((await h.call('GET', '/meta')).body.hasStorageCloud).toBe(true);
    await storage.dispose();
    const meta = await h.call('GET', '/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.hasStorageCloud).toBe(false);

    const start = await h.call('POST', '/start', {
      body: {
        hardware: 'L4',
        presetId: 'flux-anima',
        localPort: 8188,
        cloudModelAssets: [SAMPLE_CLOUD_ASSET],
      },
    });
    expect(start.status).toBe(400);
    expect(start.body.error).toContain('已选云端模型不可用');
    expect(compute.acquireCalls).toBe(0);
    const cleared = await h.call('POST', '/start', { body: { hardware: 'L4', presetId: 'flux-anima', localPort: 8188 } });
    expect(cleared.status).toBe(200);
    const runId = (cleared.body.run as RunRecord).id;
    const done = await h.waitForRun(runId, (r) => r.status === 'running');
    expect(done.metrics.forwardUrl).toBe('http://127.0.0.1:8188');
    expect(h.emittedEvents.some((e) => e.type === 'comfyui.ready' && e.runId === runId)).toBe(true);
    expect(compute.releaseCalls).toBe(0);
  });

  it('invokes StorageCloudProvider.ensureAssetsOnSession(..., /content/ComfyUI/models) when storage-cloud is present', async () => {
    const compute = createMockComputeProvider();
    const storage = createMockStorageProvider();
    const h = createHarness({
      computeProviders: [compute.provider],
      storageProviders: [storage.provider],
    });

    const meta = await h.call('GET', '/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.hasStorageCloud).toBe(true);
    expect((meta.body.cachedCloudModels as CachedModelEntry[]).length).toBe(1);

    const start = await h.call('POST', '/start', {
      body: {
        hardware: 'L4',
        presetId: 'flux-anima',
        localPort: 8188,
        cloudModelAssets: [SAMPLE_CLOUD_ASSET],
      },
    });
    expect(start.status).toBe(200);
    const runId = (start.body.run as RunRecord).id;
    await h.waitForRun(runId, (r) => r.status === 'running');

    expect(storage.ensureCalls.length).toBe(1);
    expect(storage.ensureCalls[0]?.remoteTargetDir).toBe('/content/ComfyUI/models');
    expect(storage.ensureCalls[0]?.assets).toEqual([SAMPLE_CLOUD_ASSET]);
    expect(compute.releaseCalls).toBe(0);
  });

  it('keeps session alive (releaseCalls === 0) if storage-cloud asset download fails mid-deploy', async () => {
    const compute = createMockComputeProvider();
    const storage = createMockStorageProvider({ failWithError: 'mirror timeout' });
    const h = createHarness({
      computeProviders: [compute.provider],
      storageProviders: [storage.provider],
    });

    const start = await h.call('POST', '/start', {
      body: {
        hardware: 'L4',
        presetId: 'flux-anima',
        localPort: 8188,
        cloudModelAssets: [SAMPLE_CLOUD_ASSET],
      },
    });
    expect(start.status).toBe(200);
    const runId = (start.body.run as RunRecord).id;
    const failed = await h.waitForRun(runId, (r) => r.status === 'failed');
    expect(failed.metrics.message).toContain('mirror timeout');
    expect(failed.metrics.autoStopped).toBe(false);
    expect(compute.releaseCalls).toBe(0);
  });
});

describe('workload-comfyui lifecycle: failure retry, reuseSession, concurrency, hot sync/restart, events & explicit stop', () => {
  it('cleans temp secrets on start failure, closes port forward on probe failure, NEVER auto-releases (releaseCalls === 0), and retries cleanly', async () => {
    let failStartExec = true;
    let probeReady = false;

    const compute = createMockComputeProvider({
      onExec: async (_session, script) => {
        if (failStartExec && (script.includes('_start_comfy.sh')||script.startsWith('curl -fsS --max-time 4 '))) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'COMFY_TIMEOUT', error: 'COMFY_TIMEOUT' };
        }
        return { ok: true, exitCode: 0, stdout: 'COMFY_READY', stderr: '' };
      },
    });

    const h = createHarness({
      computeProviders: [compute.provider],
      coreSettings: { hfToken: 'hf_mock_secret_token_do_not_leak' },
      deps: {
        probeLocal: async () => probeReady,
        probeAttempts: 2,
        probeDelayMs: 5,
      },
    });

    // Attempt 1: uploadComfySecrets runs, then ComfyUI start script fails -> must clean /content/comfy_secrets.env, releaseCalls === 0
    const r1 = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(r1.status).toBe(200);
    const run1Id = (r1.body.run as RunRecord).id;
    const failed1 = await h.waitForRun(run1Id, (r) => r.status === 'failed');
    expect(failed1.metrics.autoStopped).toBe(false);
    expect(compute.uploadedFiles.some((u) => u.remotePath === '/content/comfy_secrets.env')).toBe(true);
    expect(compute.execScripts.some((s) => s.includes('rm -f /content/comfy_secrets.env'))).toBe(true);
    expect(compute.releaseCalls).toBe(0);

    // Attempt 2: start script succeeds, port forward opens, but /system_stats probe fails -> must close port forward, releaseCalls === 0
    failStartExec = false;
    probeReady = false;
    const r2 = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188, reuseSession: 'stelaxis-comfy-mock-1' },
    });
    expect(r2.status).toBe(200);
    const run2Id = (r2.body.run as RunRecord).id;
    const failed2 = await h.waitForRun(run2Id, (r) => r.status === 'failed');
    expect(failed2.metrics.message).toContain('/system_stats');
    expect(compute.closedForwards).toContain(8188);
    expect(compute.releaseCalls).toBe(0);

    // Attempt 3: clean retry with probeReady = true succeeds and emits comfyui.ready, still releaseCalls === 0
    probeReady = true;
    const r3 = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188, reuseSession: 'stelaxis-comfy-mock-1' },
    });
    expect(r3.status).toBe(200);
    const run3Id = (r3.body.run as RunRecord).id;
    const running = await h.waitForRun(run3Id, (r) => r.status === 'running');
    expect(running.metrics.forwardUrl).toBe('http://127.0.0.1:8188');
    expect(compute.releaseCalls).toBe(0);

    const readyEvents = h.emittedEvents.filter((e) => e.type === 'comfyui.ready');
    expect(readyEvents.length).toBe(1);
    expect(readyEvents[0]).toEqual({
      type: 'comfyui.ready',
      runId: run3Id,
      localUrl: 'http://127.0.0.1:8188',
      sessionName: 'stelaxis-comfy-mock-1',
    });
  });

  it('blocks concurrent double-click /start with 409 and acquireCalls === 1', async () => {
    let releaseAcquire!: (s: ComputeSession) => void;
    const acquireGate = new Promise<ComputeSession>((resolve) => {
      releaseAcquire = resolve;
    });

    const compute = createMockComputeProvider({
      onAcquire: async () => acquireGate,
    });
    const h = createHarness({ computeProviders: [compute.provider] });

    const [first, second] = await Promise.all([
      h.call('POST', '/start', { body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 } }),
      h.call('POST', '/start', { body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 } }),
    ]);

    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    // A third call while still deploying in grabbing state must also return 409
    const third = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(third.status).toBe(409);

    releaseAcquire({
      id: 'sess-concurrent-1',
      name: 'stelaxis-comfy-single',
      providerId: 'mock-compute',
      hardware: 'L4',
      status: 'running',
    });

    const winner = first.status === 200 ? first : second;
    const runId = (winner.body.run as RunRecord).id;
    await h.waitForRun(runId, (r) => r.status === 'running');
    expect(compute.acquireCalls).toBe(1);
    expect(compute.releaseCalls).toBe(0);
  });

  it('passes reuseSession & idempotencyKey to acquire and never releases old session when switching', async () => {
    const compute = createMockComputeProvider();
    const h = createHarness({ computeProviders: [compute.provider] });

    const first = await h.call('POST', '/start', {
      body: {
        hardware: 'L4',
        presetId: 'standard-image',
        localPort: 8188,
        reuseSession: 'existing-gpu-01',
        idempotencyKey: 'idem-001',
      },
    });
    expect(first.status).toBe(200);
    const run1Id = (first.body.run as RunRecord).id;
    await h.waitForRun(run1Id, (r) => r.status === 'running');

    expect(compute.acquireCalls).toBe(1);
    expect(compute.acquireReqs[0]?.reuseSession).toBe('existing-gpu-01');
    expect(compute.acquireReqs[0]?.idempotencyKey).toBe('idem-001');
    expect(compute.releaseCalls).toBe(0);

    // Switching to another session closes old forward ONLY and NEVER calls provider.release()
    const second = await h.call('POST', '/start', {
      body: {
        hardware: 'L4',
        presetId: 'standard-image',
        localPort: 8188,
        reuseSession: 'existing-gpu-02',
        idempotencyKey: 'idem-002',
      },
    });
    expect(second.status).toBe(200);
    const run2Id = (second.body.run as RunRecord).id;
    await h.waitForRun(run2Id, (r) => r.status === 'running');

    expect(h.getRun(run1Id)?.status).toBe('stopped');
    expect(compute.closedForwards).toContain(8188);
    expect(compute.acquireCalls).toBe(2);
    expect(compute.acquireReqs[1]?.reuseSession).toBe('existing-gpu-02');
    expect(compute.releaseCalls).toBe(0);
  });

  it('supports hot POST /sync-lora (subfolder isolation, no restart, rejects traversal), POST /restart-service (releaseCalls === 0), train.artifact.delivered caching, and explicit POST /stop', async () => {
    const sandbox = makeTmpDir('stelaxis-p10-lora-');
    const outputDir = path.join(sandbox, 'output');
    const localLorasDir = path.join(sandbox, 'comfy-loras');
    fs.mkdirSync(path.join(outputDir, 'job_a'), { recursive: true });
    fs.mkdirSync(path.join(outputDir, 'job_b'), { recursive: true });
    fs.mkdirSync(localLorasDir, { recursive: true });

    fs.writeFileSync(path.join(outputDir, 'job_a', 'step_500.safetensors'), Buffer.alloc(32, 3));
    fs.writeFileSync(path.join(outputDir, 'job_b', 'step_500.safetensors'), Buffer.alloc(32, 4));
    fs.writeFileSync(path.join(localLorasDir, 'desk.safetensors'), Buffer.alloc(32, 5));

    const compute = createMockComputeProvider();
    const h = createHarness({
      computeProviders: [compute.provider],
      coreSettings: { outputDir },
      pluginSettings: { comfyLocalLorasDir: localLorasDir },
    });

    // Subscribe to train.artifact.delivered and cache recent trained LoRAs
    h.emitEvent({
      type: 'train.artifact.delivered',
      runId: 'train-run-99',
      jobName: 'anima_style',
      loraFiles: [
        'job_a/step_500.safetensors',
        '../../evil.safetensors',
        'ignore.txt',
      ],
      comfyImported: false,
    });
    const metaAfterTrain = await h.call('GET', '/meta');
    expect(metaAfterTrain.status).toBe(200);
    const recentLoras = metaAfterTrain.body.recentTrainedLoras as { runId: string; jobName: string; relPath: string }[];
    expect(recentLoras.length).toBe(1);
    expect(recentLoras[0]).toMatchObject({
      runId: 'train-run-99',
      jobName: 'anima_style',
      relPath: 'job_a/step_500.safetensors',
    });

    // Launch ComfyUI
    const started = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(started.status).toBe(200);
    const runId = (started.body.run as RunRecord).id;
    await h.waitForRun(runId, (r) => r.status === 'running');

    // Hot sync two identically-named LoRAs from different jobs + local Comfy LoRA without restarting ComfyUI
    const execCountBeforeSync = compute.execScripts.length;
    const syncRes = await h.call('POST', '/sync-lora', {
      body: {
        runId,
        loras: ['job_a/step_500.safetensors', 'job_b/step_500.safetensors', 'local/desk.safetensors'],
      },
    });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.ok).toBe(true);
    expect(syncRes.body.syncedCount).toBe(3);
    expect(compute.execScripts.length).toBe(execCountBeforeSync); // zero remote restart!
    expect(compute.uploadedFiles.map((u) => u.remotePath)).toEqual([
      '/content/ComfyUI/models/loras/stelaxis/job_a/step_500.safetensors',
      '/content/ComfyUI/models/loras/stelaxis/job_b/step_500.safetensors',
      '/content/ComfyUI/models/loras/stelaxis/local/desk.safetensors',
    ]);

    // Path traversal / option-like / non-safetensors / missing file rejected with 400
    for (const badLora of ['../../evil.safetensors', '-bad.safetensors', 'job_a/bad.txt', 'job_a/missing.safetensors']) {
      const badSync = await h.call('POST', '/sync-lora', { body: { runId, loras: [badLora] } });
      expect(badSync.status).toBe(400);
    }

    // Hot restart service: restarts ComfyUI process, emits comfyui.ready, releaseCalls === 0
    const readyCountBeforeRestart = h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length;
    const restartRes = await h.call('POST', '/restart-service', { body: { runId } });
    expect(restartRes.status).toBe(200);
    expect(restartRes.body).toMatchObject({
      ok: true,
      runId,
      localUrl: 'http://127.0.0.1:8188',
    });
    expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(readyCountBeforeRestart + 1);
    expect(compute.releaseCalls).toBe(0);

    // Explicit POST /stop { stopSession: false } closes tunnel ONLY and keeps GPU alive
    const stopKeep = await h.call('POST', '/stop', { body: { runId, stopSession: false } });
    expect(stopKeep.status).toBe(200);
    expect(stopKeep.body).toEqual({ ok: true, stopSession: false, released: false });
    expect(compute.closedForwards).toContain(8188);
    expect(compute.releaseCalls).toBe(0);

    // Omitting stopSession in POST /stop {} MUST ALSO default to keeping GPU alive (zero auto-release!)
    const stopDefault = await h.call('POST', '/stop', { body: { runId } });
    expect(stopDefault.status).toBe(200);
    expect(stopDefault.body).toEqual({ ok: true, stopSession: false, released: false });
    expect(compute.releaseCalls).toBe(0);

    // Explicit POST /stop { stopSession: true } releases the GPU session
    const stopRelease = await h.call('POST', '/stop', { body: { runId, stopSession: true } });
    expect(stopRelease.status).toBe(200);
    expect(stopRelease.body).toEqual({ ok: true, stopSession: true, released: true });
    expect(compute.releaseCalls).toBe(1);
    expect(compute.releasedSessions).toEqual(['stelaxis-comfy-mock-1']);
  });

  it('recovers cleanly after mid-install exec failure with releaseCalls === 0', async () => {
    let failInstall = true;
    const compute = createMockComputeProvider({
      onExec: async (_session, script) => {
        if (failInstall && script.includes('pip install -q -r requirements.txt')) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'pip network error', error: 'pip network error' };
        }
        return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
      },
    });
    const h = createHarness({ computeProviders: [compute.provider] });

    const first = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(first.status).toBe(200);
    const run1Id = (first.body.run as RunRecord).id;
    const failed = await h.waitForRun(run1Id, (r) => r.status === 'failed');
    expect(failed.metrics.message).toContain('pip network error');
    expect(compute.releaseCalls).toBe(0);

    // Retry cleanly after transient install error
    failInstall = false;
    const second = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188, reuseSession: 'stelaxis-comfy-mock-1' },
    });
    expect(second.status).toBe(200);
    const run2Id = (second.body.run as RunRecord).id;
    const running = await h.waitForRun(run2Id, (r) => r.status === 'running');
    expect(running.metrics.forwardUrl).toBe('http://127.0.0.1:8188');
    expect(compute.releaseCalls).toBe(0);
  });

  it('supports POST /sync-assets workflow staging (skipping symlinks), corrupt preset store recovery, reattach without release, and UI helper parity', async () => {
    const sandbox = makeTmpDir('stelaxis-p10-compat-');
    const wfDir = path.join(sandbox, 'workflows');
    const outsideDir = path.join(sandbox, 'outside');
    const outDir = path.join(sandbox, 'output');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(outDir, 'run_c'), { recursive: true });

    fs.writeFileSync(path.join(wfDir, 'safe_flow.json'), '{"ok":true}\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'evil_flow.json'), '{"evil":true}\n', 'utf8');
    fs.writeFileSync(path.join(outDir, 'run_c', 'w.safetensors'), Buffer.alloc(16, 7));
    fs.symlinkSync(outsideDir, path.join(wfDir, 'escape_dir'), process.platform === 'win32' ? 'junction' : 'dir');

    let probeOk = true;
    const compute = createMockComputeProvider();
    const h = createHarness({
      computeProviders: [compute.provider],
      coreSettings: { outputDir: outDir },
      pluginSettings: { comfyWorkflowsDir: wfDir },
      deps: {
        probeLocal: async () => probeOk,
        probeAttempts: 2,
        probeDelayMs: 5,
      },
    });

    // Corrupt comfy-presets.json on disk degrades cleanly without breaking builtins
    fs.writeFileSync(path.join(h.dataDir, 'comfy-presets.json'), '{not-valid-json', 'utf8');
    const presetsRes = await h.call('GET', '/presets');
    expect(presetsRes.status).toBe(200);
    expect((presetsRes.body.presets as ComfyPreset[]).map((p) => p.id)).toEqual([
      'standard-image',
      'flux-anima',
      'custom',
    ]);

    // Launch and test legacy POST /sync-assets with workflow + LoRA sync
    const started = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(started.status).toBe(200);
    const runId = (started.body.run as RunRecord).id;
    const running = await h.waitForRun(runId, (r) => r.status === 'running');

    const syncAssets = await h.call('POST', '/sync-assets', {
      body: { runId, syncWorkflows: ['safe_flow.json'], syncLoras: ['run_c/w.safetensors'] },
    });
    expect(syncAssets.status).toBe(200);
    expect(syncAssets.body).toEqual({ ok: true, workflowFiles: 1, loraFiles: 1 });
    expect(compute.uploadedDirs.some((d) => d.remoteDir === '/content/ComfyUI/user/default/workflows' && d.fileCount === 1)).toBe(true);

    // Reattach path after simulated host restart: rebuilds tunnel if missing, fails cleanly if probe fails, ZERO release()
    const freshHarness = createHarness({
      computeProviders: [compute.provider],
      deps: {
        probeLocal: async () => probeOk,
        probeAttempts: 2,
        probeDelayMs: 5,
      },
    });
    compute.activeForwards = [];
    await expect(freshHarness.reattach(running)).resolves.toBeUndefined();
    expect(compute.releaseCalls).toBe(0);

    // Reattach failure when probe is unhealthy must reject without calling provider.release()
    const failHarness = createHarness({
      computeProviders: [compute.provider],
      deps: {
        probeLocal: async () => false,
        probeAttempts: 2,
        probeDelayMs: 5,
      },
    });
    probeOk = false;
    compute.activeForwards = [];
    await expect(failHarness.reattach(running)).rejects.toThrow(/探活失败/);
    expect(compute.releaseCalls).toBe(0);

    // UI helper parity with backend schemas
    expect(validateLocalPortInput('8080').ok).toBe(false);
    expect(validateLocalPortInput('8188')).toEqual({ ok: true, port: 8188 });
    const opts = buildCloudModelOptions(BUILTIN_COMFY_PRESETS[1] ?? null, []);
    expect(opts).toHaveLength(11);
    const cloudModelAssets = opts.map(({ asset }) => asset);
    expect(new Set(cloudModelAssets.map(asset => asset.sha256)).size).toBe(11);
    expect(cloudModelAssets.filter(a => a.role === 'transformer')).toHaveLength(6);
    expect(cloudModelAssets.filter(a => a.role === 'text_encoder')).toHaveLength(3);
    expect(cloudModelAssets.filter(a => a.role === 'vae')).toHaveLength(2);
    for (const asset of cloudModelAssets) {
      expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(asset.approxBytes).toBeGreaterThan(0);
      expect(asset.revision).toMatch(/^[a-f0-9]{40}$/);
      expect(asset.filename).toMatch(/^[\w.-]+\.safetensors$/);
      expect(asset.repoOrUrl).toMatch(/^https:\/\/huggingface\.co\/(Comfy-Org\/(Krea-2|MOSS-Image)|circlestone-labs\/Anima)\/resolve\//);
      expect(asset.repoOrUrl.endsWith('/' + asset.targetSubdir + '/' + asset.filename)).toBe(true);
    }
    const key = makeIdempotencyKey();
    expect(
      ComfyLaunchRequestSchema.safeParse({
        hardware: 'L4',
        presetId: 'standard-image',
        localPort: 8188,
        cloudModelAssets,
        idempotencyKey: key,
      }).success,
    ).toBe(true);
  });

  it('prevents POST /stop during acquire() from leaving run stuck in deploying state or emitting comfyui.ready', async () => {
    let resolveAcquire!: (s: ComputeSession) => void;
    let attempt = 0;
    const compute = createMockComputeProvider({
      onAcquire: async (req) => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<ComputeSession>((resolve) => {
            resolveAcquire = resolve;
          });
        }
        return {
          id: 'sess-after-stop',
          name: req.reuseSession || 'stelaxis-comfy-after-stop',
          providerId: 'mock-compute',
          hardware: req.hardware,
          status: 'running',
        };
      },
    });
    const h = createHarness({ computeProviders: [compute.provider] });

    const r1 = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(r1.status).toBe(200);
    const run1Id = (r1.body.run as RunRecord).id;

    // Stop while acquire() is still pending
    const stopRes = await h.call('POST', '/stop', { body: { runId: run1Id, stopSession: false } });
    expect(stopRes.status).toBe(200);
    expect(h.getRun(run1Id)?.status).toBe('stopped');

    // Now resolve the stale acquire() (simulating a provider that resolved right as stop arrived)
    resolveAcquire({
      id: 'sess-stale-1',
      name: 'stelaxis-comfy-stale',
      providerId: 'mock-compute',
      hardware: 'L4',
      status: 'running',
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(h.getRun(run1Id)?.status).toBe('stopped');
    expect(compute.openedForwards.length).toBe(0);
    expect(h.emittedEvents.some((e) => e.type === 'comfyui.ready')).toBe(false);
    expect(compute.releaseCalls).toBe(0);

    // Subsequent POST /start must succeed cleanly instead of getting stuck on 409
    const r2 = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(r2.status).toBe(200);
    const run2Id = (r2.body.run as RunRecord).id;
    await h.waitForRun(run2Id, (r) => r.status === 'running');
    expect(compute.releaseCalls).toBe(0);
  });

  it('preserves running instance on grab-lock 409, cleans secrets on chmod failure, ignores non-8188 forwards, and guards concurrent/failing restart-service', async () => {
    let failChmod = false;
    let failOpenForwardOnRestart = false;
    let releaseRestartExec: (() => void) | null = null;
    const execCallsWithOpts: { script: string; ignoreCancel?: boolean }[] = [];

    const compute = createMockComputeProvider({
      onExec: async (_session, script, opts) => {
        execCallsWithOpts.push({ script, ignoreCancel: opts?.ignoreCancel });
        if (failChmod && script.includes('chmod 600 /content/comfy_secrets.env')) {
          return Promise.reject(new Error('chmod failed'));
        }
        if (releaseRestartExec && (script.includes('_start_comfy.sh')||script.startsWith('curl -fsS --max-time 4 '))) {
          await new Promise<void>((resolve) => {
            const prev = releaseRestartExec;
            releaseRestartExec = () => {
              resolve();
              if (prev) prev();
            };
          });
        }
        return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
      },
      onOpenForward: async (session, remotePort, localPort) => {
        if (failOpenForwardOnRestart) throw new Error('tunnel bind failed');
        return {
          localPort,
          remotePort,
          sessionName: session.name,
          url: `http://127.0.0.1:${localPort}`,
          healthPath: '/system_stats',
          health: 'healthy',
          state: 'up',
        };
      },
    });

    let probeOk = true;
    const h = createHarness({
      computeProviders: [compute.provider],
      coreSettings: { hfToken: 'hf_partial_secret_cleanup_test' },
      deps: {
        isPortOccupied: async (p) => p === 8188 && compute.activeForwards.some((f) => f.localPort === 8188),
        probeLocal: async () => probeOk,
        probeAttempts: 2,
        probeDelayMs: 5,
      },
    });

    // 1. Non-ComfyUI forward (remotePort 6006 -> localPort 8188) must NOT be treated as managedByComfy
    compute.activeForwards.push({
      localPort: 8188,
      remotePort: 6006,
      sessionName: 'other-tensorboard',
      url: 'http://127.0.0.1:8188',
      state: 'up',
    });
    const nonComfyCheck = await h.call('GET', '/port-check?port=8188');
    expect(nonComfyCheck.status).toBe(200);
    expect(nonComfyCheck.body).toMatchObject({
      managedByComfy: false,
      occupied: true,
      available: false,
      suggestedPort: 8189,
    });
    const blockedByNonComfy = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(blockedByNonComfy.status).toBe(409);
    expect(compute.acquireCalls).toBe(0);
    compute.activeForwards = [];

    // 2. Partial uploadComfySecrets failure (uploadFile succeeded, chmod 600 failed) must rm -f secrets with ignoreCancel:true
    failChmod = true;
    const secretFail = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(secretFail.status).toBe(200);
    const secretFailRunId = (secretFail.body.run as RunRecord).id;
    await h.waitForRun(secretFailRunId, (r) => r.status === 'failed');
    expect(execCallsWithOpts.some((c) => c.script.includes('rm -f /content/comfy_secrets.env') && c.ignoreCancel === true)).toBe(true);
    expect(compute.releaseCalls).toBe(0);

    // 3. Start cleanly so we have an active running ComfyUI
    failChmod = false;
    const okStart = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188, reuseSession: 'stelaxis-comfy-mock-1' },
    });
    expect(okStart.status).toBe(200);
    const runningId = (okStart.body.run as RunRecord).id;
    await h.waitForRun(runningId, (r) => r.status === 'running');

    // 4. Global grab-lock contention returns 409 WITHOUT tearing down the running ComfyUI or closing its forward
    const otherLock = h.ctx.runs.acquireGlobalGrabLock('trainer-other-run');
    expect(otherLock).not.toBeNull();
    const closedBeforeContention = compute.closedForwards.length;
    const contended = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(contended.status).toBe(409);
    expect(h.getRun(runningId)?.status).toBe('running');
    expect(compute.closedForwards.length).toBe(closedBeforeContention);
    expect(compute.releaseCalls).toBe(0);
    otherLock?.dispose();

    // 5. Concurrent POST /restart-service returns 409 even when activeCtrl is absent (simulating post-restart state)
    const freshH = createHarness({
      computeProviders: [compute.provider],
      deps: {
        probeLocal: async () => probeOk,
        probeAttempts: 2,
        probeDelayMs: 5,
      },
    });
    const persistedRun = freshH.ctx.runs.createRun({
      id: 'comfy-restarted-host',
      pluginId: PLUGIN_ID,
      kind: 'comfyui',
      title: 'ComfyUI (L4 · :8188)',
      status: 'running',
      providerId: 'mock-compute',
      session: {
        id: 'sess-1',
        name: 'stelaxis-comfy-mock-1',
        providerId: 'mock-compute',
        hardware: 'L4',
        status: 'running',
      },
      config: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
      metrics: { localPort: 8188, forwardUrl: 'http://127.0.0.1:8188' },
      autoStop: false,
    });
    let gateDone = false;
    releaseRestartExec = () => { gateDone = true; };
    const p1 = freshH.call('POST', '/restart-service', { body: { runId: persistedRun.id } });
    await new Promise((r) => setTimeout(r, 15));
    const p2 = await freshH.call('POST', '/restart-service', { body: { runId: persistedRun.id } });
    expect(p2.status).toBe(409);
    if (!gateDone && releaseRestartExec) releaseRestartExec();
    releaseRestartExec = null;
    const p1Res = await p1;
    expect(p1Res.status).toBe(200);

    // 6. openPortForward failure during restart-service returns clean 502 and ZERO release()
    probeOk = false;
    failOpenForwardOnRestart = true;
    const restartTunnelFail = await freshH.call('POST', '/restart-service', { body: { runId: persistedRun.id } });
    expect(restartTunnelFail.status).toBe(502);
    expect(compute.releaseCalls).toBe(0);
  });
});

interface RecordedToast {
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail?: string;
}

interface RecordedHttpCall {
  method: string;
  url: string;
  requestBody: Record<string, unknown> | undefined;
  status: number;
  responseBody: Record<string, unknown>;
}

interface ClientHostBridge {
  host: PluginClientHost;
  toasts: RecordedToast[];
  httpCalls: RecordedHttpCall[];
}

function createClientHostBridge(h: MockHarness): ClientHostBridge {
  const toasts: RecordedToast[] = [];
  const httpCalls: RecordedHttpCall[] = [];
  const prefix = `/api/plugins/${PLUGIN_ID}`;

  const host: PluginClientHost = {
    apiBase: '',
    toast: (level, title, detail) => {
      toasts.push({ level, title, detail });
    },
    pickDirectory: async () => null,
    pickFile: async () => null,
    openExternal: async () => {},
    navigate: () => {},
    subscribe: (listener) => h.onAnyEvent(listener),
    fetchJson: async <T = unknown>(url: string, init?: RequestInit): Promise<T> => {
      const method = (init?.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE';
      const parsedBody =
        typeof init?.body === 'string' && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      const [pathname, queryStr] = url.split('?');
      const params = new URLSearchParams(queryStr ?? '');

      if (pathname === '/api/core/runs') {
        const limitRaw = Number(params.get('limit'));
        const runs = h.ctx.runs.listRuns({
          kind: (params.get('kind') as RunRecord['kind'] | null) ?? undefined,
          pluginId: params.get('pluginId') ?? undefined,
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
        });
        const body = { runs };
        httpCalls.push({ method, url, requestBody: parsedBody, status: 200, responseBody: body });
        return body as unknown as T;
      }

      const logsMatch = (pathname ?? '').match(/^\/api\/core\/runs\/([^/]+)\/logs$/);
      if (logsMatch) {
        const runId = decodeURIComponent(logsMatch[1] ?? '');
        const body = { logs: h.listLogs(runId) };
        httpCalls.push({ method, url, requestBody: parsedBody, status: 200, responseBody: body });
        return body as unknown as T;
      }

      if (!(pathname ?? '').startsWith(prefix)) {
        throw new Error(`Unexpected client fetchJson URL: ${url}`);
      }
      const relPath = (pathname ?? '').slice(prefix.length) + (queryStr ? `?${queryStr}` : '');
      const res = await h.call(method, relPath, { body: parsedBody });
      httpCalls.push({ method, url, requestBody: parsedBody, status: res.status, responseBody: res.body });
      if (res.status >= 400) {
        throw new Error(typeof res.body.error === 'string' ? res.body.error : `HTTP ${res.status}`);
      }
      return res.body as unknown as T;
    },
  };

  return { host, toasts, httpCalls };
}

function mountComfyHook(host: PluginClientHost) {
  let mounted = true;
  let scheduled = false;
  let latestState!: ReturnType<typeof useComfyState>;
  const rt = reactHookHarness.createRuntime(() => {
    if (!mounted || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (mounted) latestState = reactHookHarness.render(rt, () => useComfyState(host, PLUGIN_ID));
    });
  });

  const render = (): ReturnType<typeof useComfyState> => {
    latestState = reactHookHarness.render(rt, () => useComfyState(host, PLUGIN_ID));
    return latestState;
  };
  const flush = async (rounds = 4): Promise<ReturnType<typeof useComfyState>> => {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (mounted) render();
    }
    return latestState;
  };
  const unmount = (): void => {
    if (!mounted) return;
    mounted = false;
    reactHookHarness.unmount(rt);
  };

  render();
  activeDisposables.push({ dispose: unmount });
  return { render, flush, unmount, get current() { return latestState; } };
}

interface RealP04ColabFixtureOpts {
  exposePendingOnOverview?: boolean;
  exposeSessionsOnOverview?: boolean;
  onRelease?: (session: ComputeSession) => Promise<void>;
  onExec?: (session: ComputeSession, script: string, opts?: ExecOptions) => Promise<ExecResult>;
  onOpenForward?: (session: ComputeSession, remotePort: number, localPort: number) => Promise<PortForwardInfo>;
}

function createRealP04ColabFixture(opts: RealP04ColabFixtureOpts = {}) {
  const dir = makeTmpDir('stelaxis-p10-p04-real-');
  const ledger = new ColabLedgerStore(dir);
  const liveAssignments: RemoteAssignment[] = [];
  const state = {
    allocCalls: 0,
    provisionerStopCalls: 0,
    watchdogCancellations: 0,
    releaseCalls: 0,
    closedForwards: [] as number[],
  };

  const accountsStub = {
    listSaved: () => [{ id: 'acct-alpha', email: 'alpha@example.invalid', createdAt: 1, updatedAt: 1 }],
    getActiveAccountId: () => 'acct-alpha',
    slotLock: {
      acquireRead: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    },
    callHelper: async () => ({
      ok: true,
      data: {
        accounts: [{ id: 'acct-alpha', ok: true, assignments: liveAssignments.map((a) => ({ ...a })) }],
      },
    }),
  };

  const provisionerDeps: ProvisionerDeps = {
    providerId: 'stelaxis.provider-colab',
    pluginRootDir: dir,
    getDistro: () => '',
    getColabPath: () => '',
    getPythonPath: () => '',
    keepalive: {} as unknown as ProvisionerDeps['keepalive'],
    accounts: accountsStub as unknown as ProvisionerDeps['accounts'],
    ledger,
    execRunner: {updateWatchdogConfig: async (_name: string, _id: string, patch: {cancelled:boolean}) => {
      if(patch.cancelled)state.watchdogCancellations++;
      return true;
    }} as unknown as ProvisionerDeps['execRunner'],
    onChange: () => {},
    getAccountUsage: () => ({
      accountId: 'acct-alpha',
      balanceCu: 100,
      burnRateCuPerHour: 1,
      assignmentsCount: liveAssignments.length,
      etaHours: 50,
      updatedAt: Date.now(),
      stale: false,
      history: [],
    }),
    runPatchScript: async () => ({ ok: true, degraded: false, summary: 'patched' }),
    orphanReapGraceMs: 0,
    runWslScript: async (_distro, script) => {
      if (script.includes('STELAXIS_STATE_EP:')) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      state.allocCalls += 1;
      liveAssignments.push({
        endpoint: `g4-${state.allocCalls}`,
        accelerator: 'G4',
        variant: 'GPU',
        shape: 'STD',
        proxyHost: null,
      });
      return { ok: false, exitCode: -1, stdout: '', stderr: 'timeout' };
    },
    onStopSession: async () => {
      state.provisionerStopCalls += 1;
    },
  };

  const provisioner = new ColabProvisioner(provisionerDeps);

  const provider: ComputeProvider & { listPendingAllocations?: () => ReturnType<ColabProvisioner['listPendingAllocations']> } = {
    id: 'stelaxis.provider-colab',
    displayName: 'Google Colab (Real P04 Provisioner)',
    getOverview: async (): Promise<ComputeOverview> => {
      const sessions: ComputeSession[] = opts.exposeSessionsOnOverview
        ? ledger.listManaged().map((m) => ({
            id: m.name,
            name: m.name,
            providerId: 'stelaxis.provider-colab',
            accountId: m.accountId,
            accountEmail: 'alpha@example.invalid',
            hardware: m.hardware,
            gpuName: m.gpuName ?? m.hardware,
            endpoint: m.endpoint,
            status: 'running',
            startedAt: new Date(m.startedAtMs).toISOString(),
          }))
        : [];
      const baseOverview: ComputeOverview = {
        providerId: 'stelaxis.provider-colab',
        connected: true,
        canMutate: true,
        activeAccountId: 'acct-alpha', sessionsFresh: true,
        accounts: [{id:'acct-alpha',label:'Alpha',active:true,balanceCu:100}],
        sessions,
        forwards: [],
      };
      if (opts.exposePendingOnOverview) {
        return {
          ...baseOverview,
          pendingAllocations: provisioner.listPendingAllocations(),
        } as ComputeOverview;
      }
      return baseOverview;
    },
    acquire: (req, onEvent, signal) => provisioner.acquire(req, onEvent, signal),
    release: async (session) => {
      state.releaseCalls += 1;
      if (opts.onRelease) return opts.onRelease(session);
      throw new G4ReleaseProtectedError(session);
    },
    extend: async () => ({ ok: true, message: 'extended' }),
    exec: async (session, script, execOpts) => {
      if (opts.onExec) return opts.onExec(session, script, execOpts);
      return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
    },
    uploadFile: async () => {},
    downloadFile: async () => {},
    openPortForward: async (session, remotePort, localPort) => {
      if (opts.onOpenForward) return opts.onOpenForward(session, remotePort, localPort);
      return {
        localPort,
        remotePort,
        sessionName: session.name,
        url: `http://127.0.0.1:${localPort}`,
        healthPath: '/system_stats',
        health: 'healthy',
        state: 'up',
      };
    },
    closePortForward: async (localPort) => {
      state.closedForwards.push(localPort);
    },
  };

  if (opts.exposePendingOnOverview) {
    provider.listPendingAllocations = () => provisioner.listPendingAllocations();
  }

  return { dir, ledger, provisioner, provider, liveAssignments, state };
}

describe('P10 0027 real P04+P10 integration: retry key preservation, refresh recovery, reuse, release rejection, and restart health', () => {
  it('preserves idempotencyKey across retries and page refresh/reopen with real ColabProvisioner+ColabLedgerStore (calls === 1), while fresh launch generates a new key', async () => {
    const p04 = createRealP04ColabFixture({ exposePendingOnOverview: false });
    const h = createHarness({
      computeProviders: [p04.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });

    // Direct comfyActions.startComfyRun preserves explicit idempotencyKey (does not overwrite)
    const directBridge = createClientHostBridge(h);
    const explicitKey = 'comfy-explicit-preserve-key-01';
    const directRun = await startComfyRun(directBridge.host, PLUGIN_ID, {
      hardware: 'G4',
      presetId: 'standard-image',
      localPort: 8188,
      idempotencyKey: explicitKey,
    });
    expect(directRun.config.idempotencyKey).toBe(explicitKey);
    await h.waitForRun(directRun.id, (r) => r.status === 'failed');
    expect(p04.state.allocCalls).toBe(1);
    expect(p04.ledger.listPendingAllocations().length).toBe(1);
    expect(p04.liveAssignments.length).toBe(1);
    expect(p04.state.releaseCalls).toBe(0);
    expect(p04.state.provisionerStopCalls).toBe(0);

    // Now test the full real frontend useComfyState + real backend + real P04 on a clean fixture
    const p04Main = createRealP04ColabFixture({ exposePendingOnOverview: true });
    const hMain = createHarness({
      computeProviders: [p04Main.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    const bridge1 = createClientHostBridge(hMain);
    const ui1 = mountComfyHook(bridge1.host);
    await ui1.flush();

    // User configures G4 + flux-anima + port 8189 and starts (test does NOT inject idempotencyKey!)
    ui1.render().setHardware('G4');
    ui1.render().setPresetId('flux-anima');
    ui1.render().setLocalPort('8189');
    ui1.render().handleStart([]);
    await ui1.flush();

    const firstRunId = ui1.render().activeRun?.id;
    expect(firstRunId).toBeTruthy();
    const settledFirst = await hMain.waitForRun(firstRunId!, (r) => r.status === 'failed');
    await ui1.flush();

    const keyA = String(settledFirst.config.idempotencyKey ?? '');
    expect(keyA).toMatch(/^comfy-/);
    expect(settledFirst.status).toBe('failed');
    expect(settledFirst.session).toBeNull();
    expect(settledFirst.metrics.forwardUrl).toBeUndefined();
    expect(ui1.render().readyUrl).toBeNull();
    expect(p04Main.state.allocCalls).toBe(1);
    expect(p04Main.ledger.listPendingAllocations().length).toBe(1);
    expect(p04Main.liveAssignments.length).toBe(1);
    expect(p04Main.state.releaseCalls).toBe(0);
    expect(p04Main.state.provisionerStopCalls).toBe(0);
    expect(bridge1.toasts.some((t) => t.title.includes('已停卡') || t.title.includes('已就绪'))).toBe(false);

    // GET /meta surfaces pendingAllocations and latestRetryableRun for refresh verification
    const metaBeforeRefresh = await hMain.call('GET', '/meta');
    expect(metaBeforeRefresh.status).toBe(200);
    const metaPending = metaBeforeRefresh.body.pendingAllocations as { idempotencyKey?: string }[];
    expect(metaPending.length).toBe(1);
    expect(metaPending[0]?.idempotencyKey).toBe(keyA);
    expect(metaBeforeRefresh.body.latestRetryableRun).toMatchObject({
      runId: firstRunId,
      status: 'failed',
      idempotencyKey: keyA,
      localPort: 8189,
      pendingVerification: true,
    });

    // Click handleRetry() 3 consecutive times in the same UI session: strictly 1 remote allocation & 1 key
    const seenRunIds = new Set<string>([firstRunId!]);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      ui1.render().handleRetry();
      await ui1.flush();
      const retryRun = ui1.render().activeRun;
      expect(retryRun).not.toBeNull();
      expect(seenRunIds.has(retryRun!.id)).toBe(false);
      seenRunIds.add(retryRun!.id);
      const settledRetry = await hMain.waitForRun(retryRun!.id, (r) => r.status === 'failed');
      await ui1.flush();
      expect(settledRetry.config.idempotencyKey).toBe(keyA);
      expect(settledRetry.config.hardware).toBe('G4');
      expect(settledRetry.config.presetId).toBe('flux-anima');
      expect(settledRetry.config.localPort).toBe(8189);
      expect(ui1.render().readyUrl).toBeNull();
    }
    expect(p04Main.state.allocCalls).toBe(1);
    expect(p04Main.ledger.listPendingAllocations().length).toBe(1);
    expect(p04Main.liveAssignments.length).toBe(1);
    expect(p04Main.state.releaseCalls).toBe(0);

    // Simulate page refresh / reopen: unmount ui1 completely, mount brand-new useComfyState (empty in-memory lastPayload)
    ui1.unmount();
    const bridge2 = createClientHostBridge(hMain);
    const ui2 = mountComfyHook(bridge2.host);
    await ui2.flush(6);

    // Hydrated from /api/core/runs with original launch params and NO ready green light
    expect(ui2.render().activeRun?.status).toBe('failed');
    expect(ui2.render().readyUrl).toBeNull();
    expect(ui2.render().hardware).toBe('G4');
    expect(ui2.render().presetId).toBe('flux-anima');
    expect(ui2.render().localPort).toBe('8189');

    // Click handleRetry() after page refresh: MUST reuse the EXACT SAME keyA and STILL calls === 1
    ui2.render().handleRetry();
    await ui2.flush();
    const afterRefreshRun = ui2.render().activeRun;
    expect(afterRefreshRun).not.toBeNull();
    expect(seenRunIds.has(afterRefreshRun!.id)).toBe(false);
    const settledAfterRefresh = await hMain.waitForRun(afterRefreshRun!.id, (r) => r.status === 'failed');
    await ui2.flush();
    expect(settledAfterRefresh.config.idempotencyKey).toBe(keyA);
    expect(settledAfterRefresh.config.hardware).toBe('G4');
    expect(settledAfterRefresh.config.presetId).toBe('flux-anima');
    expect(settledAfterRefresh.config.localPort).toBe(8189);
    expect(p04Main.state.allocCalls).toBe(1);
    expect(p04Main.ledger.listPendingAllocations().length).toBe(1);
    expect(p04Main.liveAssignments.length).toBe(1);
    expect(p04Main.state.releaseCalls).toBe(0);

    // Also verify all 5 runs so far share strictly 1 unique idempotencyKey
    const runsBeforeNew = hMain.ctx.runs.listRuns({ kind: 'comfyui', pluginId: PLUGIN_ID, limit: 20 });
    expect(runsBeforeNew.length).toBe(5);
    expect(new Set(runsBeforeNew.map((r) => String(r.config.idempotencyKey))).size).toBe(1);

    // Return to launcher and explicitly start a NEW launch: MUST generate a brand-new keyB !== keyA
    ui2.render().handleBackToLauncher();
    await ui2.flush();
    expect(ui2.render().showRunningPanel).toBe(false);
    expect(ui2.render().dismissedFailedRun?.id).toBe(settledAfterRefresh.id);

    ui2.render().handleStart([]);
    await ui2.flush();
    const freshLaunchRun = ui2.render().activeRun;
    expect(freshLaunchRun).not.toBeNull();
    const settledFresh = await hMain.waitForRun(freshLaunchRun!.id, (r) => r.status === 'failed');
    await ui2.flush();
    const keyB = String(settledFresh.config.idempotencyKey ?? '');
    expect(keyB).toMatch(/^comfy-/);
    expect(keyB).not.toBe(keyA);
    expect(p04Main.state.allocCalls).toBe(2);
    expect(p04Main.ledger.listPendingAllocations().length).toBe(2);

    // Retrying keyB preserves keyB (does not fall back to keyA and does not allocate a 3rd time)
    ui2.render().handleRetry();
    await ui2.flush();
    const retryKeyBRun = ui2.render().activeRun;
    const settledRetryKeyB = await hMain.waitForRun(retryKeyBRun!.id, (r) => r.status === 'failed');
    await ui2.flush();
    expect(settledRetryKeyB.config.idempotencyKey).toBe(keyB);
    expect(p04Main.state.allocCalls).toBe(2);
    expect(p04Main.state.releaseCalls).toBe(0);
    expect(p04Main.state.provisionerStopCalls).toBe(0);
  });

  it('refuses an unverified ledger entry and protects a visible managed session without allocating', async () => {
    // A ledger entry cannot prove that the selected session is still live.
    const p04Ledger = createRealP04ColabFixture({ exposeSessionsOnOverview: false });
    p04Ledger.ledger.upsertManaged({
      name: 'protected',
      accountId: 'acct-alpha',
      endpoint: 'g4-existing',
      hardware: 'G4',
      gpuName: 'NVIDIA RTX PRO 6000',
      highMem: false,
      startedAtMs: Date.now(),
      policy: { maxRuntimeSec: null, idleTimeoutSec: null, maxSpendCu: null, minBalanceCu: null, winddownGraceSec: 60 },
      autoStopAtMs: null,
      watchdogArmed: false,
      driveMounted: false,
      estimatedSpendCu: 0,
      lastSpendTickMs: Date.now(),
      guardWarnings: [],
    });
    const hLedger = createHarness({
      computeProviders: [p04Ledger.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    const res1 = await hLedger.call('POST', '/start', {
      body: { hardware: 'G4', reuseSession: 'protected', presetId: 'standard-image', localPort: 8188 },
    });
    expect(res1.status).toBe(200);
    const run1 = await hLedger.waitForRun((res1.body.run as RunRecord).id, (r) => r.status === 'failed');
    expect(run1.metrics.message).toContain('复用会话不可用');
    expect(run1.session).toBeNull();
    expect(p04Ledger.state.allocCalls).toBe(0);
    expect(p04Ledger.state.releaseCalls).toBe(0);

    // A live managed session must still pass through provisioner protection.
    const p04Overview = createRealP04ColabFixture({ exposeSessionsOnOverview: true });
    p04Overview.ledger.upsertManaged({
      name: 'protected-ov',
      accountId: 'acct-alpha',
      endpoint: 'g4-overview-1',
      hardware: 'G4',
      gpuName: 'G4',
      highMem: false,
      startedAtMs: Date.now(),
      policy: { maxRuntimeSec: null, idleTimeoutSec: null, maxSpendCu: null, minBalanceCu: null, winddownGraceSec: 60 },
      autoStopAtMs: Date.now() + 3600000,
      watchdogArmed: true,
      driveMounted: false,
      estimatedSpendCu: 0,
      lastSpendTickMs: Date.now(),
      guardWarnings: [],
    });
    const hOverview = createHarness({
      computeProviders: [p04Overview.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    const bridge = createClientHostBridge(hOverview);
    const ui = mountComfyHook(bridge.host);
    await ui.flush();
    ui.render().setHardware('G4');
    ui.render().setReuseSession('protected-ov');
    ui.render().handleStart([]);
    await ui.flush();

    const run2Id = ui.render().activeRun?.id;
    expect(run2Id).toBeTruthy();
    const run2 = await hOverview.waitForRun(run2Id!, (r) => r.status === 'running');
    await ui.flush();
    expect(run2.session?.name).toBe('protected-ov');
    expect(run2.session?.reused).toBe(true);
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');
    expect(p04Overview.state.allocCalls).toBe(0);
    expect(p04Overview.state.watchdogCancellations).toBe(1);
    expect(p04Overview.ledger.getManaged('protected-ov','acct-alpha')).toMatchObject({
      reused:true,watchdogArmed:false,autoStopAtMs:null,
    });
    expect(p04Overview.state.releaseCalls).toBe(0);
  });

  it('rejects POST /stop { stopSession: true } cleanly on G4 protection (409) and network error (502), never fakes released/stopped-card, and allows full session recovery', async () => {
    let releaseMode: 'g4-protected' | 'network-error' | 'allow' = 'g4-protected';
    const p04 = createRealP04ColabFixture({
      exposeSessionsOnOverview: true,
      onRelease: async (session) => {
        if (releaseMode === 'g4-protected') throw new G4ReleaseProtectedError(session);
        if (releaseMode === 'network-error') throw new Error('ECONNRESET: upstream socket hang up');
      },
    });
    p04.ledger.upsertManaged({
      name: 'protected-g4',
      accountId: 'acct-alpha',
      endpoint: 'g4-keep-1',
      hardware: 'G4',
      gpuName: 'NVIDIA RTX PRO 6000',
      highMem: false,
      startedAtMs: Date.now(),
      policy: { maxRuntimeSec: null, idleTimeoutSec: null, maxSpendCu: null, minBalanceCu: null, winddownGraceSec: 60 },
      autoStopAtMs: null,
      watchdogArmed: false,
      driveMounted: false,
      estimatedSpendCu: 0,
      lastSpendTickMs: Date.now(),
      guardWarnings: [],
    });

    const h = createHarness({
      computeProviders: [p04.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    const bridge = createClientHostBridge(h);
    const ui = mountComfyHook(bridge.host);
    await ui.flush();

    ui.render().setHardware('G4');
    ui.render().setReuseSession('protected-g4');
    ui.render().handleStart([]);
    await ui.flush();
    const runId = ui.render().activeRun!.id;
    await h.waitForRun(runId, (r) => r.status === 'running');
    await ui.flush();
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    // 1. G4 protection rejects release via real useComfyState.handleStop(true)
    await ui.render().handleStop(true);
    await ui.flush();

    const stopCall409 = [...bridge.httpCalls].reverse().find((c) => c.url.endsWith('/stop'));
    expect(stopCall409?.status).toBe(409);
    expect(stopCall409?.responseBody).toMatchObject({ok:false,stopSession:true,released:false,
      tunnelClosed:false,sessionPreserved:true,sessionName:'protected-g4'});
    expect(p04.state.releaseCalls).toBe(0);
    const afterG4Reject=h.getRun(runId)!;
    expect(afterG4Reject.status).toBe('running');
    expect(afterG4Reject.metrics.forwardUrl).toBe('http://127.0.0.1:8188');
    expect(afterG4Reject.session?.name).toBe('protected-g4');
    expect(bridge.toasts.some(t=>t.title.includes('已释放云卡'))).toBe(false);

    // 2. Preserved session recovers cleanly via handleRestartService()
    const readyCountBefore = h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length;
    await ui.render().handleRestartService();
    await ui.flush();
    const recovered = h.getRun(runId)!;
    expect(recovered.status).toBe('running');
    expect(recovered.finishedAt).toBeNull();
    expect(recovered.metrics.forwardUrl).toBe('http://127.0.0.1:8188');
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');
    expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(readyCountBefore + 1);

    // 3. General network failure on release -> 502, ok: false, released: false, sessionPreserved: true
    // The failure injector is exercised on a separate, explicitly owned L4.
    const testL4:ComputeSession={...recovered.session!,reused:false,hardware:'L4',gpuName:'L4',name:'owned-l4',endpoint:'l4-owned'};
    h.ctx.runs.updateRun(runId,{session:testL4});
    releaseMode = 'network-error';
    bridge.toasts.length = 0;
    await ui.render().handleStop(true);
    await ui.flush();
    const stopCall502 = [...bridge.httpCalls].reverse().find((c) => c.url.endsWith('/stop'));
    expect(stopCall502?.status).toBe(502);
    expect(stopCall502?.responseBody).toMatchObject({
      ok: false,
      stopSession: true,
      released: false,
      tunnelClosed: true,
      sessionPreserved: true,
      sessionName: 'owned-l4',
    });
    expect(ui.render().readyUrl).toBeNull();
    expect(h.getRun(runId)?.session?.name).toBe('owned-l4');
    expect(bridge.toasts.some((t) => t.title.includes('已关闭并停卡'))).toBe(false);
    expect(bridge.toasts.some((t) => t.level === 'error' && t.title.includes('云卡未释放'))).toBe(true);

    // 4. Preserved session can also be reused via POST /start { reuseSession } with ZERO new allocations
    const reuseRes = await h.call('POST', '/start', {
      body: { hardware: 'G4', reuseSession: 'protected-g4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(reuseRes.status).toBe(200);
    const reusedRunId = (reuseRes.body.run as RunRecord).id;
    await h.waitForRun(reusedRunId, (r) => r.status === 'running');
    await ui.flush();
    expect(p04.state.allocCalls).toBe(0);

    // 5. Control: stopSession: false keeps card without calling release(); real successful release() returns 200 released: true
    const releasesBeforeKeep = p04.state.releaseCalls;
    bridge.toasts.length = 0;
    await ui.render().handleStop(false);
    await ui.flush();
    expect(p04.state.releaseCalls).toBe(releasesBeforeKeep);
    expect(h.getRun(reusedRunId)?.status).toBe('stopped');
    expect(h.getRun(reusedRunId)?.session?.name).toBe('protected-g4');
    expect(bridge.toasts.some((t) => t.level === 'info' && t.title.includes('保留云卡'))).toBe(true);

    h.ctx.runs.updateRun(reusedRunId,{session:testL4});
    releaseMode = 'allow';
    bridge.toasts.length = 0;
    await ui.render().handleStop(true);
    await ui.flush();
    expect(p04.state.releaseCalls).toBe(releasesBeforeKeep + 1);
    expect(h.getRun(reusedRunId)?.status).toBe('stopped');
    expect(h.getRun(reusedRunId)?.session).toBeNull();
    expect(bridge.toasts.some((t) => t.level === 'info' && t.title.includes('已关闭并停卡'))).toBe(true);
  });

  it('revokes running/ready green light on all 3 POST /restart-service failure paths without releasing GPU, then restores running + forwardUrl + comfyui.ready on recovery', async () => {
    let alive = true;
    let execShouldFail = false;
    let openForwardShouldFail = false;

    const p04 = createRealP04ColabFixture({
      exposeSessionsOnOverview: true,
      onExec: async () => {
        if (execShouldFail) return { ok: false, exitCode: 1, stdout: '', stderr: 'comfy start crash' };
        return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
      },
      onOpenForward: async (session, remotePort, localPort) => {
        if (openForwardShouldFail) throw new Error('local forward bind failed');
        return {
          localPort,
          remotePort,
          sessionName: session.name,
          url: `http://127.0.0.1:${localPort}`,
          healthPath: '/system_stats',
          health: 'healthy',
          state: 'up',
        };
      },
    });
    p04.ledger.upsertManaged({
      name: 'restart-g4',
      accountId: 'acct-alpha',
      endpoint: 'g4-restart-1',
      hardware: 'G4',
      gpuName: 'G4',
      highMem: false,
      startedAtMs: Date.now(),
      policy: { maxRuntimeSec: null, idleTimeoutSec: null, maxSpendCu: null, minBalanceCu: null, winddownGraceSec: 60 },
      autoStopAtMs: null,
      watchdogArmed: false,
      driveMounted: false,
      estimatedSpendCu: 0,
      lastSpendTickMs: Date.now(),
      guardWarnings: [],
    });

    const h = createHarness({
      computeProviders: [p04.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => alive, probeAttempts: 1, probeDelayMs: 0 },
    });
    const bridge = createClientHostBridge(h);
    const ui = mountComfyHook(bridge.host);
    await ui.flush();

    ui.render().setHardware('G4');
    ui.render().setReuseSession('restart-g4');
    ui.render().handleStart([]);
    await ui.flush();
    const runId = ui.render().activeRun!.id;
    await h.waitForRun(runId, (r) => r.status === 'running');
    await ui.flush();
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    const assertRevokedAndRecover = async (
      triggerFailure: () => void,
      clearFailure: () => void,
      expectedErrPattern: RegExp,
    ) => {
      triggerFailure();
      bridge.toasts.length = 0;
      const readyEventsBeforeFail = h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length;
      await ui.render().handleRestartService();
      await ui.flush();

      const failHttp = [...bridge.httpCalls].reverse().find((c) => c.url.endsWith('/restart-service'));
      expect(failHttp?.status).toBe(502);
      expect(failHttp?.responseBody).toMatchObject({
        ok: false,
        runId,
        sessionPreserved: true,
        sessionName: 'restart-g4',
      });
      expect(String(failHttp?.responseBody.error ?? '')).toMatch(expectedErrPattern);

      const failedRun = h.getRun(runId)!;
      expect(failedRun.status).toBe('failed');
      expect(failedRun.status).not.toBe('running');
      expect(failedRun.metrics.forwardUrl).toBeUndefined();
      expect(failedRun.metrics.autoStopped).toBe(false);
      expect(failedRun.metrics.message).not.toContain('已就绪');
      expect(failedRun.metrics.message).toContain('已保留');
      expect(failedRun.session?.name).toBe('restart-g4');
      expect(ui.render().readyUrl).toBeNull();
      expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(readyEventsBeforeFail);
      expect(bridge.toasts.some((t) => t.level === 'error' && t.title.includes('热重启失败'))).toBe(true);
      expect(p04.state.releaseCalls).toBe(0);

      // Recovery: once fault clears, calling handleRestartService() on the same failed run restores ready green light
      clearFailure();
      await ui.render().handleRestartService();
      await ui.flush();

      const okHttp = [...bridge.httpCalls].reverse().find((c) => c.url.endsWith('/restart-service'));
      expect(okHttp?.status).toBe(200);
      expect(okHttp?.responseBody).toMatchObject({
        ok: true,
        runId,
        localUrl: 'http://127.0.0.1:8188',
        sessionName: 'restart-g4',
      });
      const recoveredRun = h.getRun(runId)!;
      expect(recoveredRun.status).toBe('running');
      expect(recoveredRun.finishedAt).toBeNull();
      expect(recoveredRun.metrics.forwardUrl).toBe('http://127.0.0.1:8188');
      expect(recoveredRun.metrics.message).toBe('已就绪 · http://127.0.0.1:8188');
      expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');
      expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(readyEventsBeforeFail + 1);
      expect(p04.state.releaseCalls).toBe(0);
    };

    // Failure 1: /system_stats probe fails -> 502, revokes green light -> probe recovers -> running + comfyui.ready
    await assertRevokedAndRecover(
      () => { alive = false; },
      () => { alive = true; },
      /探活失败/,
    );

    // Failure 2: remote exec command fails -> 502, revokes green light -> exec recovers -> running + comfyui.ready
    await assertRevokedAndRecover(
      () => { execShouldFail = true; },
      () => { execShouldFail = false; },
      /comfy start crash/,
    );

    // Failure 3: tunnel openPortForward fails -> 502, revokes green light -> forward recovers -> running + comfyui.ready
    await assertRevokedAndRecover(
      () => { alive = false; openForwardShouldFail = true; },
      () => { openForwardShouldFail = false; alive = true; },
      /local forward bind failed/,
    );

    expect(p04.state.allocCalls).toBe(0);
    expect(p04.state.releaseCalls).toBe(0);
    expect(p04.state.provisionerStopCalls).toBe(0);
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RaceProviderSpy {
  provider: ComputeProvider;
  acquireCalls: number;
  execCalls: number;
  extendCalls: number;
  openForwardCalls: number;
  closeForwardCalls: number;
  releaseCalls: number;
  lastExecSignal: AbortSignal | undefined;
  activeForwards: PortForwardInfo[];
  sessions: ComputeSession[];
}

interface RaceProviderHooks {
  onExec?: (session: ComputeSession, script: string, opts?: ExecOptions) => Promise<ExecResult>;
  onOpenForward?: (session: ComputeSession, remotePort: number, localPort: number) => Promise<PortForwardInfo>;
  onCloseForward?: (localPort: number) => Promise<void>;
  onRelease?: (session: ComputeSession) => Promise<void>;
}

function createRaceComputeProvider(hooks: RaceProviderHooks = {}): RaceProviderSpy {
  const spy: RaceProviderSpy = {
    provider: null as unknown as ComputeProvider,
    acquireCalls: 0,
    execCalls: 0,
    extendCalls: 0,
    openForwardCalls: 0,
    closeForwardCalls: 0,
    releaseCalls: 0,
    lastExecSignal: undefined,
    activeForwards: [],
    sessions: [],
  };

  spy.provider = {
    id: 'mock-race-compute',
    displayName: 'Mock Race Compute',
    getOverview: async (): Promise<ComputeOverview> => ({
      providerId: 'mock-race-compute',
      connected: true,
      canMutate: true,
      accounts: [],
      sessions: [...spy.sessions],
      forwards: [...spy.activeForwards],
    }),
    acquire: async (req): Promise<ComputeSession> => {
      spy.acquireCalls += 1;
      const session: ComputeSession = {
        id: `race-sess-${spy.acquireCalls}`,
        name: req.reuseSession || `stelaxis-comfy-race-${spy.acquireCalls}`,
        providerId: 'mock-race-compute',
        hardware: req.hardware,
        gpuName: req.hardware === 'G4' ? 'NVIDIA RTX PRO 6000' : `NVIDIA ${req.hardware}`,
        status: 'running',
        reused: Boolean(req.reuseSession),
      };
      if (!spy.sessions.some((s) => s.name === session.name)) spy.sessions.push(session);
      return session;
    },
    release: async (session) => {
      spy.releaseCalls += 1;
      if (hooks.onRelease) {
        await hooks.onRelease(session);
      }
      spy.sessions = spy.sessions.filter((s) => s.name !== session.name);
    },
    extend: async () => {
      spy.extendCalls += 1;
      return { ok: true };
    },
    exec: async (session, script, opts) => {
      spy.execCalls += 1;
      spy.lastExecSignal = opts?.signal;
      if (hooks.onExec) return hooks.onExec(session, script, opts);
      return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
    },
    uploadFile: async () => {},
    downloadFile: async () => {},
    openPortForward: async (session, remotePort, localPort, healthPath) => {
      spy.openForwardCalls += 1;
      const info: PortForwardInfo = hooks.onOpenForward
        ? await hooks.onOpenForward(session, remotePort, localPort)
        : {
            localPort,
            remotePort,
            sessionName: session.name,
            url: `http://127.0.0.1:${localPort}`,
            healthPath,
            health: 'healthy',
            state: 'up',
          };
      spy.activeForwards = spy.activeForwards.filter((f) => f.localPort !== localPort);
      spy.activeForwards.push(info);
      return info;
    },
    closePortForward: async (localPort) => {
      spy.closeForwardCalls += 1;
      if (hooks.onCloseForward) {
        await hooks.onCloseForward(localPort);
      }
      spy.activeForwards = spy.activeForwards.filter((f) => f.localPort !== localPort);
    },
  };
  return spy;
}

interface ReactLikeElement {
  type: unknown;
  props?: Record<string, unknown>;
}

function isReactLikeElement(node: unknown): node is ReactLikeElement {
  return typeof node === 'object' && node !== null && 'type' in node;
}

function extractElementText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractElementText).join('');
  if (isReactLikeElement(node)) return extractElementText(node.props?.children);
  return '';
}

function collectReactElements(node: unknown, out: ReactLikeElement[] = []): ReactLikeElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectReactElements(child, out);
    return out;
  }
  if (!isReactLikeElement(node)) return out;
  out.push(node);
  if (node.props && 'children' in node.props) {
    collectReactElements(node.props.children, out);
  }
  return out;
}

function createApiErrorClientHostBridge(
  h: MockHarness,
  opts?: {
    interceptRoute?: (
      method: 'GET' | 'POST' | 'PUT' | 'DELETE',
      relPath: string,
      body: Record<string, unknown> | undefined,
      proceed: () => Promise<{ status: number; body: Record<string, unknown> }>,
    ) => Promise<{ status: number; body: Record<string, unknown> }>;
  },
): ClientHostBridge {
  const toasts: RecordedToast[] = [];
  const httpCalls: RecordedHttpCall[] = [];
  const prefix = `/api/plugins/${PLUGIN_ID}`;

  const host: PluginClientHost = {
    apiBase: '',
    toast: (level, title, detail) => {
      toasts.push({ level, title, detail });
    },
    pickDirectory: async () => null,
    pickFile: async () => null,
    openExternal: async () => {},
    navigate: () => {},
    subscribe: (listener) => h.onAnyEvent(listener),
    fetchJson: async <T = unknown>(url: string, init?: RequestInit): Promise<T> => {
      const method = (init?.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE';
      const parsedBody =
        typeof init?.body === 'string' && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      const [pathname, queryStr] = url.split('?');
      const params = new URLSearchParams(queryStr ?? '');

      if (pathname === '/api/core/runs') {
        const limitRaw = Number(params.get('limit'));
        const runs = h.ctx.runs.listRuns({
          kind: (params.get('kind') as RunRecord['kind'] | null) ?? undefined,
          pluginId: params.get('pluginId') ?? undefined,
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
        });
        const body = { runs };
        httpCalls.push({ method, url, requestBody: parsedBody, status: 200, responseBody: body });
        return body as unknown as T;
      }

      const logsMatch = (pathname ?? '').match(/^\/api\/core\/runs\/([^/]+)\/logs$/);
      if (logsMatch) {
        const runId = decodeURIComponent(logsMatch[1] ?? '');
        const body = { logs: h.listLogs(runId) };
        httpCalls.push({ method, url, requestBody: parsedBody, status: 200, responseBody: body });
        return body as unknown as T;
      }

      if (!(pathname ?? '').startsWith(prefix)) {
        throw new Error(`Unexpected client fetchJson URL: ${url}`);
      }
      const relPath = (pathname ?? '').slice(prefix.length) + (queryStr ? `?${queryStr}` : '');
      const proceed = () => h.call(method, relPath, { body: parsedBody });
      const res = opts?.interceptRoute
        ? await opts.interceptRoute(method, relPath, parsedBody, proceed)
        : await proceed();
      httpCalls.push({ method, url, requestBody: parsedBody, status: res.status, responseBody: res.body });
      if (res.status >= 400) {
        const apiErr = new Error(
          typeof res.body.error === 'string' ? res.body.error : `HTTP ${res.status}`,
        ) as Error & { status: number; payload: Record<string, unknown> };
        apiErr.status = res.status;
        apiErr.payload = res.body;
        throw apiErr;
      }
      return res.body as unknown as T;
    },
  };

  return { host, toasts, httpCalls };
}

describe('P10 0028 concurrency, stale-op preemption, tunnel close errors, and UI mutual exclusion', () => {
  it('Order A: preempts in-flight restartService on stop(false) and stop(true, releaseDenied) without blocking, yielding 409 stale, zero openPortForward, zero comfyui.ready, zero watchdog renewals, and rollback on mid-open stop', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let execGate: Deferred<ExecResult> | null = null;
      let openGate: Deferred<PortForwardInfo> | null = null;
      let probeAlive = true;
      let denyRelease = false;

      const compute = createRaceComputeProvider({
        onExec: async (_session, script) => {
          if (execGate && (script.includes('_start_comfy.sh')||script.startsWith('curl -fsS --max-time 4 '))) {
            return execGate.promise;
          }
          return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
        },
        onOpenForward: async (session, remotePort, localPort) => {
          if (openGate) return openGate.promise;
          return {
            localPort,
            remotePort,
            sessionName: session.name,
            url: `http://127.0.0.1:${localPort}`,
            healthPath: '/system_stats',
            health: 'healthy',
            state: 'up',
          };
        },
        onRelease: async (session) => {
          if (denyRelease) throw new G4ReleaseProtectedError(session);
        },
      });

      const h = createHarness({
        computeProviders: [compute.provider],
        deps: {
          isPortOccupied: async () => false,
          probeLocal: async () => probeAlive,
          probeAttempts: 1,
          probeDelayMs: 0,
        },
      });

      const startRes = await h.call('POST', '/start', {
        body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
      });
      expect(startRes.status).toBe(200);
      const runId = (startRes.body.run as RunRecord).id;
      await h.waitForRun(runId, (r) => r.status === 'running');

      // A1: restartService blocked in exec -> stop(stopSession: false) returns immediately; delayed exec returns 409 stale
      execGate = createDeferred<ExecResult>();
      probeAlive = false;
      const opensBeforeA1 = compute.openForwardCalls;
      const readyBeforeA1 = h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length;
      const extendBeforeA1 = compute.extendCalls;

      const restartA1 = h.call('POST', '/restart-service', { body: { runId } });
      await new Promise<void>((r) => setImmediate(r));

      const stopA1 = await h.call('POST', '/stop', { body: { runId, stopSession: false } });
      expect(stopA1.status).toBe(200);
      expect(stopA1.body).toEqual({ ok: true, stopSession: false, released: false });
      expect(compute.lastExecSignal?.aborted).toBe(true);
      expect(h.getRun(runId)?.status).toBe('stopped');
      expect(h.getRun(runId)?.metrics.forwardUrl).toBeUndefined();
      expect(compute.releaseCalls).toBe(0);

      // Now release stale exec after stop already succeeded
      const gateA1 = execGate;
      execGate = null;
      gateA1.resolve({ ok: true, exitCode: 0, stdout: 'COMFY_READY', stderr: '' });
      const restartA1Res = await restartA1;
      expect(restartA1Res.status).toBe(409);
      expect(restartA1Res.body).toMatchObject({ ok: false, stale: true, runId });
      expect(compute.openForwardCalls).toBe(opensBeforeA1);
      expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(readyBeforeA1);
      expect(h.getRun(runId)?.status).toBe('stopped');
      expect(h.getRun(runId)?.metrics.forwardUrl).toBeUndefined();

      // Advance fake interval timers by 20 minutes -> ZERO watchdog renewals on stopped/stale run
      vi.advanceTimersByTime(20 * 60 * 1000);
      await new Promise<void>((r) => setImmediate(r));
      expect(compute.extendCalls).toBe(extendBeforeA1);

      // Recover cleanly to running and verify real watchdog actually fires once after 15m (non-vacuous proof)
      probeAlive = true;
      const recover1 = await h.call('POST', '/restart-service', { body: { runId } });
      expect(recover1.status).toBe(200);
      expect(h.getRun(runId)?.status).toBe('running');
      vi.advanceTimersByTime(15 * 60 * 1000 + 50);
      await new Promise<void>((r) => setImmediate(r));
      expect(compute.extendCalls).toBe(extendBeforeA1 + 1);

      // A2: restartService blocked in exec -> stop(stopSession: true, G4 releaseDenied 409) -> stale exec does NOT overwrite 409 failed
      execGate = createDeferred<ExecResult>();
      probeAlive = false;
      denyRelease = true;
      const opensBeforeA2 = compute.openForwardCalls;
      const readyBeforeA2 = h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length;
      const extendBeforeA2 = compute.extendCalls;

      const restartA2 = h.call('POST', '/restart-service', { body: { runId } });
      await new Promise<void>((r) => setImmediate(r));

      const stopA2 = await h.call('POST', '/stop', { body: { runId, stopSession: true } });
      expect(stopA2.status).toBe(409);
      expect(stopA2.body).toMatchObject({
        ok: false,
        stopSession: true,
        released: false,
        tunnelClosed: true,
        sessionPreserved: true,
      });
      const failedAtStop = h.getRun(runId)!;
      expect(failedAtStop.status).toBe('failed');
      expect(failedAtStop.session?.name).toBe('stelaxis-comfy-race-1');
      expect(failedAtStop.metrics.forwardUrl).toBeUndefined();
      expect(failedAtStop.metrics.message).toContain('云卡释放失败');

      const gateA2 = execGate;
      execGate = null;
      gateA2.resolve({ ok: true, exitCode: 0, stdout: 'COMFY_READY', stderr: '' });
      const restartA2Res = await restartA2;
      expect(restartA2Res.status).toBe(409);
      expect(restartA2Res.body).toMatchObject({ ok: false, stale: true, runId });
      expect(compute.openForwardCalls).toBe(opensBeforeA2);
      expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(readyBeforeA2);
      expect(h.getRun(runId)?.status).toBe('failed');
      expect(h.getRun(runId)?.metrics.message).toContain('云卡释放失败');
      expect(h.getRun(runId)?.metrics.forwardUrl).toBeUndefined();
      expect(h.getRun(runId)?.session?.name).toBe('stelaxis-comfy-race-1');

      vi.advanceTimersByTime(20 * 60 * 1000);
      await new Promise<void>((r) => setImmediate(r));
      expect(compute.extendCalls).toBe(extendBeforeA2);

      // A3: stop preempts restartService mid-openPortForward -> late openPortForward rolls back via closePortForward
      denyRelease = false;
      probeAlive = false;
      openGate = createDeferred<PortForwardInfo>();
      const readyBeforeA3 = h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length;
      const restartA3 = h.call('POST', '/restart-service', { body: { runId } });
      await new Promise<void>((r) => setImmediate(r));
      await new Promise<void>((r) => setImmediate(r));
      expect(compute.openForwardCalls).toBe(opensBeforeA2 + 1);

      const stopA3 = await h.call('POST', '/stop', { body: { runId, stopSession: false } });
      expect(stopA3.status).toBe(200);
      const closesAfterStopA3 = compute.closeForwardCalls;

      const gateA3 = openGate;
      openGate = null;
      gateA3.resolve({
        localPort: 8188,
        remotePort: 8188,
        sessionName: 'stelaxis-comfy-race-1',
        url: 'http://127.0.0.1:8188',
        healthPath: '/system_stats',
        health: 'healthy',
        state: 'up',
      });
      const restartA3Res = await restartA3;
      expect(restartA3Res.status).toBe(409);
      expect(restartA3Res.body).toMatchObject({ ok: false, stale: true, runId });
      expect(compute.closeForwardCalls).toBe(closesAfterStopA3 + 1);
      expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(readyBeforeA3);
      expect(h.getRun(runId)?.status).toBe('stopped');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Order B: rejects concurrent restartService, second stop, and start with immediate 409 while stop is blocked in closePortForward or release, and allows immediate recovery once stop settles', async () => {
    let closeGate: Deferred<void> | null = null;
    let releaseGate: Deferred<void> | null = null;

    const compute = createRaceComputeProvider({
      onCloseForward: async () => {
        if (closeGate) return closeGate.promise;
      },
      onRelease: async () => {
        if (releaseGate) return releaseGate.promise;
      },
    });

    const h = createHarness({
      computeProviders: [compute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });

    const started = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(started.status).toBe(200);
    const runId = (started.body.run as RunRecord).id;
    await h.waitForRun(runId, (r) => r.status === 'running');

    // B1: stop blocked in closePortForward -> concurrent restartService / second stop / start all return 409 immediately
    closeGate = createDeferred<void>();
    const execBeforeB1 = compute.execCalls;
    const acquireBeforeB1 = compute.acquireCalls;
    const closeBeforeB1 = compute.closeForwardCalls;

    const stopB1 = h.call('POST', '/stop', { body: { runId, stopSession: false } });
    await new Promise<void>((r) => setImmediate(r));
    expect(compute.closeForwardCalls).toBe(closeBeforeB1 + 1);

    const [concurrentRestart1, concurrentStop1, concurrentStart1] = await Promise.all([
      h.call('POST', '/restart-service', { body: { runId } }),
      h.call('POST', '/stop', { body: { runId, stopSession: false } }),
      h.call('POST', '/start', { body: { hardware: 'L4', presetId: 'standard-image', localPort: 8189 } }),
    ]);
    expect(concurrentRestart1.status).toBe(409);
    expect(concurrentStop1.status).toBe(409);
    expect(concurrentStart1.status).toBe(409);
    expect(compute.execCalls).toBe(execBeforeB1);
    expect(compute.acquireCalls).toBe(acquireBeforeB1);
    expect(compute.closeForwardCalls).toBe(closeBeforeB1 + 1);

    const gateB1 = closeGate;
    closeGate = null;
    gateB1.resolve();
    const stopB1Res = await stopB1;
    expect(stopB1Res.status).toBe(200);
    expect(stopB1Res.body).toEqual({ ok: true, stopSession: false, released: false });
    expect(h.getRun(runId)?.status).toBe('stopped');

    // Immediate recovery after stop finishes
    const recoveredB1 = await h.call('POST', '/restart-service', { body: { runId } });
    expect(recoveredB1.status).toBe(200);
    expect(h.getRun(runId)?.status).toBe('running');
    expect(h.getRun(runId)?.metrics.forwardUrl).toBe('http://127.0.0.1:8188');

    // B2: stop(stopSession: true) blocked in release -> concurrent restart / stop / start return 409; release fails 409 -> lock released -> immediate restart & subsequent stop(true) succeed
    releaseGate = createDeferred<void>();
    const releaseBeforeB2 = compute.releaseCalls;
    const stopB2 = h.call('POST', '/stop', { body: { runId, stopSession: true } });
    await new Promise<void>((r) => setImmediate(r));
    expect(compute.releaseCalls).toBe(releaseBeforeB2 + 1);

    const [concurrentRestart2, concurrentStop2, concurrentStart2] = await Promise.all([
      h.call('POST', '/restart-service', { body: { runId } }),
      h.call('POST', '/stop', { body: { runId, stopSession: true } }),
      h.call('POST', '/start', { body: { hardware: 'L4', presetId: 'standard-image', localPort: 8189 } }),
    ]);
    expect(concurrentRestart2.status).toBe(409);
    expect(concurrentStop2.status).toBe(409);
    expect(concurrentStart2.status).toBe(409);
    expect(compute.releaseCalls).toBe(releaseBeforeB2 + 1);

    const gateB2 = releaseGate;
    releaseGate = null;
    gateB2.reject(new G4ReleaseProtectedError(h.getRun(runId)!.session!));
    const stopB2Res = await stopB2;
    expect(stopB2Res.status).toBe(409);
    expect(stopB2Res.body).toMatchObject({ ok: false, released: false, sessionPreserved: true });
    expect(h.getRun(runId)?.status).toBe('failed');

    // Lock is released in finally: user can immediately recover to running and then stop(true) cleanly
    const recoveredB2 = await h.call('POST', '/restart-service', { body: { runId } });
    expect(recoveredB2.status).toBe(200);
    expect(h.getRun(runId)?.status).toBe('running');

    const finalStop = await h.call('POST', '/stop', { body: { runId, stopSession: true } });
    expect(finalStop.status).toBe(200);
    expect(finalStop.body).toEqual({ ok: true, stopSession: true, released: true });
    expect(h.getRun(runId)?.status).toBe('stopped');
    expect(h.getRun(runId)?.session).toBeNull();
  });

  it('guards double-click restartService/stop and isolates zombie restart callbacks from clearing a newer restart lock or overwriting state', async () => {
    const execGates: Deferred<ExecResult>[] = [];
    let closeGate: Deferred<void> | null = null;

    const compute = createRaceComputeProvider({
      onExec: async (_session, script) => {
        if ((script.includes('_start_comfy.sh')||script.startsWith('curl -fsS --max-time 4 ')) && execGates.length > 0) {
          return execGates.shift()!.promise;
        }
        return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
      },
      onCloseForward: async () => {
        if (closeGate) return closeGate.promise;
      },
    });

    const h = createHarness({
      computeProviders: [compute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });

    const started = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    const runId = (started.body.run as RunRecord).id;
    await h.waitForRun(runId, (r) => r.status === 'running');

    // 1. Concurrent double restartService -> second gets 409 immediately
    const doubleRestartGate = createDeferred<ExecResult>();
    execGates.push(doubleRestartGate);
    const execBeforeDouble = compute.execCalls;
    const [rFirst, rSecond] = await Promise.all([
      h.call('POST', '/restart-service', { body: { runId } }),
      (async () => {
        await new Promise<void>((r) => setImmediate(r));
        return h.call('POST', '/restart-service', { body: { runId } });
      })(),
      (async () => {
        await new Promise<void>((r) => setImmediate(r));
        await new Promise<void>((r) => setImmediate(r));
        doubleRestartGate.resolve({ ok: true, exitCode: 0, stdout: 'OK', stderr: '' });
      })(),
    ]);
    expect(rFirst.status).toBe(200);
    expect(rSecond.status).toBe(409);
    expect(compute.execCalls).toBe(execBeforeDouble + 1);

    // 2. Concurrent double stop -> second gets 409 immediately
    closeGate = createDeferred<void>();
    const closeBeforeDouble = compute.closeForwardCalls;
    const sFirst = h.call('POST', '/stop', { body: { runId, stopSession: false } });
    await new Promise<void>((r) => setImmediate(r));
    const sSecond = await h.call('POST', '/stop', { body: { runId, stopSession: false } });
    expect(sSecond.status).toBe(409);
    expect(compute.closeForwardCalls).toBe(closeBeforeDouble + 1);
    const cg = closeGate;
    closeGate = null;
    cg.resolve();
    expect((await sFirst).status).toBe(200);

    // 3. Zombie restart#1 resolves AFTER stop + new restart#2 started -> MUST NOT clear restart#2's lock or overwrite state
    const zombieGate1 = createDeferred<ExecResult>();
    const freshGate2 = createDeferred<ExecResult>();
    execGates.push(zombieGate1, freshGate2);

    const restart1 = h.call('POST', '/restart-service', { body: { runId } });
    await new Promise<void>((r) => setImmediate(r));
    expect((await h.call('POST', '/stop', { body: { runId, stopSession: false } })).status).toBe(200);

    // Immediately launch restart#2 while zombie restart#1 is still pending
    const restart2 = h.call('POST', '/restart-service', { body: { runId } });
    await new Promise<void>((r) => setImmediate(r));

    // Zombie restart#1 settles now -> must return 409 stale and MUST NOT unlock restart#2
    zombieGate1.resolve({ ok: true, exitCode: 0, stdout: 'ZOMBIE_OK', stderr: '' });
    const restart1Res = await restart1;
    expect(restart1Res.status).toBe(409);
    expect(restart1Res.body).toMatchObject({ ok: false, stale: true, runId });

    // A concurrent restart#3 MUST still be rejected with 409 because restart#2 still owns the lock!
    const restart3While2Active = await h.call('POST', '/restart-service', { body: { runId } });
    expect(restart3While2Active.status).toBe(409);

    // Finish restart#2 -> succeeds and restores running cleanly
    freshGate2.resolve({ ok: true, exitCode: 0, stdout: 'FRESH_OK', stderr: '' });
    const restart2Res = await restart2;
    expect(restart2Res.status).toBe(200);
    expect(h.getRun(runId)?.status).toBe('running');
    expect(h.getRun(runId)?.metrics.forwardUrl).toBe('http://127.0.0.1:8188');

    // 4. Zombie restart#A REJECTS after stop + new restart#B started -> still returns 409 stale, zero corruption of restart#B
    const zombieRejectGate = createDeferred<ExecResult>();
    const freshGateB = createDeferred<ExecResult>();
    execGates.push(zombieRejectGate, freshGateB);

    const restartA = h.call('POST', '/restart-service', { body: { runId } });
    await new Promise<void>((r) => setImmediate(r));
    expect((await h.call('POST', '/stop', { body: { runId, stopSession: false } })).status).toBe(200);

    const restartB = h.call('POST', '/restart-service', { body: { runId } });
    await new Promise<void>((r) => setImmediate(r));

    zombieRejectGate.reject(new Error('zombie transport dropped'));
    const restartARes = await restartA;
    expect(restartARes.status).toBe(409);
    expect(restartARes.body).toMatchObject({ ok: false, stale: true, runId });
    expect((await h.call('POST', '/restart-service', { body: { runId } })).status).toBe(409);

    freshGateB.resolve({ ok: true, exitCode: 0, stdout: 'FRESH_B', stderr: '' });
    expect((await restartB).status).toBe(200);
    expect(h.getRun(runId)?.status).toBe('running');
    expect(compute.releaseCalls).toBe(0);
  });

  it('reports truthful status/payload on all closePortForward throw combinations (stopSession false, stopSession true + release ok, stopSession true + release denied/error) while preserving recovery paths', async () => {
    let closeShouldThrow: Error | null = null;
    let releaseErrMode: 'none' | 'g4' | 'network' = 'none';

    const compute = createRaceComputeProvider({
      onCloseForward: async () => {
        if (closeShouldThrow) throw closeShouldThrow;
      },
      onRelease: async (session) => {
        if (releaseErrMode === 'g4') throw new G4ReleaseProtectedError(session);
        if (releaseErrMode === 'network') throw new Error('ECONNRESET upstream release');
      },
    });

    const h = createHarness({
      computeProviders: [compute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });

    const started = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    const runId = (started.body.run as RunRecord).id;
    await h.waitForRun(runId, (r) => r.status === 'running');

    // 1. stopSession: false + closePortForward throws -> 502, ok: false, tunnelClosed: false, sessionPreserved: true, status: 'failed', releaseCalls === 0
    closeShouldThrow = new Error('cannot close local forward 8188');
    const stopKeepFail = await h.call('POST', '/stop', { body: { runId, stopSession: false } });
    expect(stopKeepFail.status).toBe(502);
    expect(stopKeepFail.body).toMatchObject({
      ok: false,
      stopSession: false,
      released: false,
      tunnelClosed: false,
      sessionPreserved: true,
      sessionName: 'stelaxis-comfy-race-1',
    });
    expect(String(stopKeepFail.body.error ?? '')).toContain('cannot close local forward 8188');
    expect(compute.releaseCalls).toBe(0);
    const failedKeep = h.getRun(runId)!;
    expect(failedKeep.status).toBe('failed');
    expect(failedKeep.session?.name).toBe('stelaxis-comfy-race-1');
    expect(failedKeep.metrics.forwardUrl).toBeUndefined();
    expect(failedKeep.metrics.autoStopped).toBe(false);

    // Recovery path A: hot restart recovers running cleanly
    closeShouldThrow = null;
    const recoveredAfterCloseErr = await h.call('POST', '/restart-service', { body: { runId } });
    expect(recoveredAfterCloseErr.status).toBe(200);
    expect(h.getRun(runId)?.status).toBe('running');
    expect(compute.releaseCalls).toBe(0);

    // Recovery path B: after another closePortForward error, retrying stop(false) once fault clears succeeds 200 stopped
    closeShouldThrow = new Error('transient socket busy');
    expect((await h.call('POST', '/stop', { body: { runId, stopSession: false } })).status).toBe(502);
    expect(h.getRun(runId)?.status).toBe('failed');
    closeShouldThrow = null;
    const retryStopKeep = await h.call('POST', '/stop', { body: { runId, stopSession: false } });
    expect(retryStopKeep.status).toBe(200);
    expect(retryStopKeep.body).toEqual({ ok: true, stopSession: false, released: false });
    expect(h.getRun(runId)?.status).toBe('stopped');
    expect(compute.releaseCalls).toBe(0);

    // 2. stopSession: true + closePortForward throws + release G4 protected -> 409, ok: false, tunnelClosed: false, released: false, sessionPreserved: true
    closeShouldThrow = new Error('close failed before g4 release');
    releaseErrMode = 'g4';
    const stopCloseAndG4 = await h.call('POST', '/stop', { body: { runId, stopSession: true } });
    expect(stopCloseAndG4.status).toBe(409);
    expect(stopCloseAndG4.body).toMatchObject({
      ok: false,
      stopSession: true,
      released: false,
      tunnelClosed: false,
      sessionPreserved: true,
      sessionName: 'stelaxis-comfy-race-1',
    });
    expect(h.getRun(runId)?.status).toBe('failed');
    expect(h.getRun(runId)?.session?.name).toBe('stelaxis-comfy-race-1');
    expect(h.getRun(runId)?.metrics.forwardUrl).toBeUndefined();

    // 3. stopSession: true + closePortForward throws + release network error -> 502, ok: false, tunnelClosed: false, released: false, sessionPreserved: true
    releaseErrMode = 'network';
    const stopCloseAndNet = await h.call('POST', '/stop', { body: { runId, stopSession: true } });
    expect(stopCloseAndNet.status).toBe(502);
    expect(stopCloseAndNet.body).toMatchObject({
      ok: false,
      stopSession: true,
      released: false,
      tunnelClosed: false,
      sessionPreserved: true,
      sessionName: 'stelaxis-comfy-race-1',
    });
    expect(h.getRun(runId)?.status).toBe('failed');
    expect(h.getRun(runId)?.session?.name).toBe('stelaxis-comfy-race-1');

    // 4. stopSession: true + closePortForward throws + release succeeds -> 502, ok: false, tunnelClosed: false, released: true, session: null
    releaseErrMode = 'none';
    const releasesBeforeFinal = compute.releaseCalls;
    const stopCloseErrReleaseOk = await h.call('POST', '/stop', { body: { runId, stopSession: true } });
    expect(stopCloseErrReleaseOk.status).toBe(502);
    expect(stopCloseErrReleaseOk.body).toMatchObject({
      ok: false,
      stopSession: true,
      released: true,
      tunnelClosed: false,
      sessionPreserved: false,
      sessionName: 'stelaxis-comfy-race-1',
    });
    expect(compute.releaseCalls).toBe(releasesBeforeFinal + 1);
    expect(h.getRun(runId)?.status).toBe('failed');
    expect(h.getRun(runId)?.session).toBeNull();
    expect(h.getRun(runId)?.metrics.forwardUrl).toBeUndefined();
  });

  it('enforces frontend ComfyRunningPanel/ComfySyncStopModals mutual exclusion while restarting, truthful useComfyState 502 tunnelClosed=false handling, and stale SSE ready guard', async () => {
    // 1. Direct component tree verification: ComfyRunningPanel + ComfySyncStopModals with restarting=true
    const baseSession: ComputeSession = {
      id: 'ui-sess-1',
      name: 'stelaxis-comfy-ui-1',
      providerId: 'mock-race-compute',
      hardware: 'L4',
      gpuName: 'NVIDIA L4',
      status: 'running',
    };
    const runningRun: RunRecord = {
      id: 'comfy-ui-run-1',
      pluginId: PLUGIN_ID,
      kind: 'comfyui',
      title: 'ComfyUI (L4 · :8188)',
      status: 'running',
      providerId: 'mock-race-compute',
      session: baseSession,
      config: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
      metrics: { localPort: 8188, forwardUrl: 'http://127.0.0.1:8188', message: '已就绪 · http://127.0.0.1:8188' },
      autoStop: false,
      logOffset: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: null,
    };

    const renderPanelButtons = (overrides: Partial<ComfyRunningPanelProps>) => {
      const rt = reactHookHarness.createRuntime();
      const props: ComfyRunningPanelProps = {
        run: runningRun,
        meta: null,
        logs: [],
        readyUrl: 'http://127.0.0.1:8188',
        recentTrainedLoras: [
          { runId: 'tr-1', jobName: 'job_a', relPath: 'job_a/step.safetensors', fileName: 'step.safetensors', comfyImported: false, deliveredAt: Date.now() },
        ],
        dismissedBanner: false,
        onDismissBanner: () => {},
        onOpenExternal: () => {},
        onSyncLoras: async () => true,
        onRestartService: async () => {},
        onStop: async () => {},
        onConfirmDrive: async () => {},
        onLaunchDesktop: async () => {},
        onRetry: () => {},
        onBackToLauncher: () => {},
        busy: false,
        restarting: false,
        syncing: false,
        confirmingDrive: false,
        launchingDesktop: false,
        ...overrides,
      };
      const tree = reactHookHarness.render(rt, () => ComfyRunningPanel(props));
      const all = collectReactElements(tree);
      const buttons = all
        .filter((el) => el.type === Button)
        .map((el) => ({ label: extractElementText(el).trim(), disabled: Boolean(el.props?.disabled) }));
      const modalEl = all.find((el) => el.type === ComfySyncStopModals);
      reactHookHarness.unmount(rt);
      return { buttons, modalEl };
    };

    // Running state with restarting=true -> 停卡, 重启中..., 同步 LoRA, 一键同步 MUST all be disabled
    const runningRestarting = renderPanelButtons({ restarting: true, busy: false });
    expect(runningRestarting.buttons.find((b) => b.label === '停卡')?.disabled).toBe(true);
    expect(runningRestarting.buttons.find((b) => b.label === '重启中...')?.disabled).toBe(true);
    expect(runningRestarting.buttons.find((b) => b.label === '同步 LoRA')?.disabled).toBe(true);
    expect(runningRestarting.buttons.find((b) => b.label === '一键同步')?.disabled).toBe(true);
    expect(runningRestarting.modalEl?.props?.restarting).toBe(true);

    // Direct ComfySyncStopModals check with restarting=true & stopModalOpen=true -> all stop modal buttons + sync confirm button disabled
    const modalProps: ComfySyncStopModalsProps = {
      ...(runningRestarting.modalEl!.props as unknown as ComfySyncStopModalsProps),
      syncDrawerOpen: true,
      pickedLoras: ['job_a/step.safetensors'],
      stopModalOpen: true,
      restarting: true,
      busy: false,
    };
    const modalRuntime = reactHookHarness.createRuntime();
    const modalTree = reactHookHarness.render(modalRuntime, () => ComfySyncStopModals(modalProps));
    reactHookHarness.unmount(modalRuntime);
    const modalElements = collectReactElements(modalTree);
    const stopModalEl = modalElements.find((el) => el.props?.title === '停止 ComfyUI');
    expect(stopModalEl).toBeTruthy();
    const stopModalButtons = collectReactElements(stopModalEl)
      .filter((el) => el.type === Button)
      .map((el) => ({ label: extractElementText(el).trim(), disabled: Boolean(el.props?.disabled) }));
    expect(stopModalButtons.find((b) => b.label === '取消')?.disabled).toBe(true);
    expect(stopModalButtons.find((b) => b.label === '仅关隧道保卡')?.disabled).toBe(true);
    expect(stopModalButtons.find((b) => b.label === '关闭并停卡')?.disabled).toBe(true);

    const syncDrawerEl = modalElements.find((el) => el.props?.title === '热同步 LoRA');
    expect(syncDrawerEl).toBeTruthy();
    const syncDrawerButtons = collectReactElements(syncDrawerEl)
      .filter((el) => el.type === Button)
      .map((el) => ({ label: extractElementText(el).trim(), disabled: Boolean(el.props?.disabled) }));
    expect(syncDrawerButtons.find((b) => b.label.startsWith('同步'))?.disabled).toBe(true);

    // Deploying state with restarting=true -> 停止 button disabled
    const deployingRestarting = renderPanelButtons({
      run: { ...runningRun, status: 'installing', metrics: { localPort: 8188, message: '安装中' } },
      readyUrl: null,
      restarting: true,
    });
    expect(deployingRestarting.buttons.find((b) => b.label === '停止')?.disabled).toBe(true);

    // Failed state with preserved session -> provides 停卡 + 热重启恢复 + 重试 + 返回配置; all enabled when idle, all disabled when restarting=true
    const failedPreservedRun: RunRecord = {
      ...runningRun,
      status: 'failed',
      metrics: { localPort: 8188, message: '关闭本地隧道失败（云卡 stelaxis-comfy-ui-1 已保留）' },
    };
    const failedIdle = renderPanelButtons({ run: failedPreservedRun, readyUrl: null, busy: false, restarting: false });
    expect(failedIdle.buttons.find((b) => b.label === '热重启恢复')?.disabled).toBe(false);
    expect(failedIdle.buttons.find((b) => b.label === '停卡')?.disabled).toBe(false);
    expect(failedIdle.buttons.find((b) => b.label === '重试')?.disabled).toBe(false);
    expect(failedIdle.buttons.find((b) => b.label === '返回配置')?.disabled).toBe(false);

    const failedBusy = renderPanelButtons({ run: failedPreservedRun, readyUrl: null, busy: false, restarting: true });
    expect(failedBusy.buttons.find((b) => b.label === '恢复中...')?.disabled).toBe(true);
    expect(failedBusy.buttons.find((b) => b.label === '停卡')?.disabled).toBe(true);
    expect(failedBusy.buttons.find((b) => b.label === '重试')?.disabled).toBe(true);
    expect(failedBusy.buttons.find((b) => b.label === '返回配置')?.disabled).toBe(true);

    // 2. Direct useComfyState hook verification (sync guard, 502 tunnelClosed=false honest toast, recovery, stale SSE guard)
    let closeErr: Error | null = null;
    let restartHttpGate: Deferred<void> | null = null;
    const compute = createRaceComputeProvider({
      onCloseForward: async () => {
        if (closeErr) throw closeErr;
      },
    });
    const h = createHarness({
      computeProviders: [compute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    const bridge = createApiErrorClientHostBridge(h, {
      interceptRoute: async (method, relPath, _body, proceed) => {
        if (method === 'POST' && relPath === '/restart-service' && restartHttpGate) {
          await restartHttpGate.promise;
        }
        return proceed();
      },
    });
    const ui = mountComfyHook(bridge.host);
    await ui.flush();

    ui.render().setHardware('L4');
    ui.render().handleStart([]);
    await ui.flush();
    const runId = ui.render().activeRun!.id;
    await h.waitForRun(runId, (r) => r.status === 'running');
    await ui.flush();
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    // Sync ref guard: calling handleStop + second handleRestartService while first handleRestartService is in-flight sends ZERO /stop and 1 /restart-service
    restartHttpGate = createDeferred<void>();
    const httpCountBeforeLock = bridge.httpCalls.length;
    const restartInFlight = ui.render().handleRestartService();
    await ui.flush(1);
    expect(ui.render().restarting).toBe(true);
    await ui.render().handleStop(false);
    await ui.render().handleRestartService();
    const callsDuringLock = bridge.httpCalls.slice(httpCountBeforeLock);
    expect(callsDuringLock.filter((c) => c.url.endsWith('/stop')).length).toBe(0);

    const rhg = restartHttpGate;
    restartHttpGate = null;
    rhg.resolve();
    await restartInFlight;
    await ui.flush();
    expect(ui.render().restarting).toBe(false);
    expect(bridge.httpCalls.slice(httpCountBeforeLock).filter((c) => c.url.endsWith('/restart-service')).length).toBe(1);

    // 502 tunnelClosed=false on stopSession: false -> NEVER shows success toast, clears readyUrl, preserves session, allows restart recovery & retry stop
    closeErr = new Error('local forward close EACCES');
    bridge.toasts.length = 0;
    await ui.render().handleStop(false);
    await ui.flush();

    expect(bridge.toasts.some((t) => t.title.includes('已关闭隧道并保留云卡') || t.title.includes('已关闭并停卡'))).toBe(false);
    expect(bridge.toasts.some((t) => t.level === 'error' && t.title.includes('关闭本地隧道失败') && t.title.includes('云卡已保留'))).toBe(true);
    expect(ui.render().readyUrl).toBeNull();
    expect(ui.render().activeRun?.status).toBe('failed');
    expect(ui.render().activeRun?.session?.name).toBe('stelaxis-comfy-race-1');
    expect(ui.render().showRunningPanel).toBe(true);

    // Stale SSE comfyui.ready while run is failed MUST NOT turn readyUrl green
    h.emitEvent({ type: 'comfyui.ready', runId, localUrl: 'http://127.0.0.1:8188', sessionName: 'stelaxis-comfy-race-1' });
    await ui.flush();
    expect(ui.render().readyUrl).toBeNull();

    // Recover from preserved failed state via handleRestartService()
    closeErr = null;
    await ui.render().handleRestartService();
    await ui.flush();
    expect(ui.render().activeRun?.status).toBe('running');
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    // 502 tunnelClosed=false + released=true on stopSession: true -> NEVER shows success toast; displays exact released-but-tunnel-failed error
    closeErr = new Error('stale tunnel handle stuck');
    bridge.toasts.length = 0;
    await ui.render().handleStop(true);
    await ui.flush();

    expect(bridge.toasts.some((t) => t.title.includes('已关闭并停卡') || t.title.includes('已关闭隧道并保留云卡'))).toBe(false);
    expect(bridge.toasts.some((t) => t.level === 'error' && t.title === '云卡已释放，但本地隧道关闭失败')).toBe(true);
    expect(ui.render().readyUrl).toBeNull();
    expect(ui.render().activeRun?.status).toBe('failed');
    expect(ui.render().activeRun?.session).toBeNull();

    // Verify pure feedback helpers for 409 conflict & stale restart
    expect(resolveStopFeedback(false, null, { status: 409, message: '当前正在停止 ComfyUI，请稍后重试' })).toMatchObject({
      ok: false,
      title: '操作冲突，暂未停止（请稍候重试）',
    });
    expect(resolveRestartFeedback({ ok: false, stale: true, error: '操作已被停止取代，已忽略过期热重启结果' })).toMatchObject({
      ok: false,
      title: '热重启已取消（已被停止取代，可按需重试）',
    });
  });

  it('prevents stale start() switch-close from overwriting stop() 409/502 failed state and prevents cross-runId stop() during restartService from deadlocking subsequent restart/start', async () => {
    // 1. Stale start() blocked in prevProvider.closePortForward must NOT overwrite stop() 409 failed record
    let firstCloseGate: Deferred<void> | null = null;
    let denyRelease = false;
    const compute1 = createRaceComputeProvider({
      onCloseForward: async () => {
        if (firstCloseGate) {
          const g = firstCloseGate;
          firstCloseGate = null;
          return g.promise;
        }
      },
      onRelease: async (session) => {
        if (denyRelease) throw new G4ReleaseProtectedError(session);
      },
    });
    const h1 = createHarness({
      computeProviders: [compute1.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });

    const start1 = await h1.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(start1.status).toBe(200);
    const run1Id = (start1.body.run as RunRecord).id;
    await h1.waitForRun(run1Id, (r) => r.status === 'running');

    const closeGate = createDeferred<void>();
    firstCloseGate = closeGate;
    denyRelease = true;
    const runCountBeforeRace = h1.ctx.runs.listRuns({ kind: 'comfyui', pluginId: PLUGIN_ID, limit: 20 }).length;

    const staleStartP = h1.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8189 },
    });
    await new Promise<void>((r) => setImmediate(r));

    // Concurrent stop(true) hits G4 409 failed while stale start() is awaiting closePortForward
    const stopG4 = await h1.call('POST', '/stop', { body: { runId: run1Id, stopSession: true } });
    expect(stopG4.status).toBe(409);
    expect(h1.getRun(run1Id)?.status).toBe('failed');
    expect(h1.getRun(run1Id)?.metrics.message).toContain('云卡释放失败');

    // Now resolve closePortForward -> stale start() MUST return 409 stale WITHOUT overwriting run1 to 'stopped'
    closeGate.resolve();
    const staleStartRes = await staleStartP;
    expect(staleStartRes.status).toBe(409);
    expect(staleStartRes.body).toMatchObject({ ok: false, stale: true });
    expect(h1.getRun(run1Id)?.status).toBe('failed');
    expect(h1.getRun(run1Id)?.metrics.message).toContain('云卡释放失败');
    expect(h1.getRun(run1Id)?.metrics.message).not.toContain('已切换至新的 ComfyUI 会话');
    expect(h1.getRun(run1Id)?.session?.name).toBe('stelaxis-comfy-race-1');
    expect(h1.ctx.runs.listRuns({ kind: 'comfyui', pluginId: PLUGIN_ID, limit: 20 }).length).toBe(runCountBeforeRace);

    // 2. Unknown runId stop({ runId: 'some-other-run' }) during in-flight restartService(run2Id) MUST return 404 with zero state mutation (0029 ownership invariant)
    let execGate: Deferred<ExecResult> | null = null;
    const compute2 = createRaceComputeProvider({
      onExec: async (_session, script) => {
        if (execGate && (script.includes('_start_comfy.sh')||script.startsWith('curl -fsS --max-time 4 '))) return execGate.promise;
        return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
      },
    });
    const h2 = createHarness({
      computeProviders: [compute2.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });

    const start2 = await h2.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
    });
    expect(start2.status).toBe(200);
    const run2Id = (start2.body.run as RunRecord).id;
    await h2.waitForRun(run2Id, (r) => r.status === 'running');

    const closesBeforeUnknownStop = compute2.closeForwardCalls;
    execGate = createDeferred<ExecResult>();
    const restartBlocked = h2.call('POST', '/restart-service', { body: { runId: run2Id } });
    await new Promise<void>((r) => setImmediate(r));

    const otherStop = await h2.call('POST', '/stop', { body: { runId: 'some-other-run', stopSession: false } });
    expect(otherStop.status).toBe(404);
    expect(otherStop.body).toMatchObject({ ok: false, stale: true, runId: 'some-other-run' });
    expect(compute2.closeForwardCalls).toBe(closesBeforeUnknownStop);
    expect(compute2.releaseCalls).toBe(0);

    const eg = execGate;
    execGate = null;
    eg.resolve({ ok: true, exitCode: 0, stdout: 'OK', stderr: '' });
    const restartRes = await restartBlocked;
    expect(restartRes.status).toBe(200);
    expect(restartRes.body).toMatchObject({ ok: true, runId: run2Id, localUrl: 'http://127.0.0.1:8188' });
    expect(h2.getRun(run2Id)?.status).toBe('running');
    expect(h2.getRun(run2Id)?.metrics.forwardUrl).toBe('http://127.0.0.1:8188');

    // Both restartService(run2Id) and start() MUST continue to succeed cleanly
    const restartAfterOtherStop = await h2.call('POST', '/restart-service', { body: { runId: run2Id } });
    expect(restartAfterOtherStop.status).toBe(200);
    expect(h2.getRun(run2Id)?.status).toBe('running');

    const startAfterOtherStop = await h2.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8189 },
    });
    expect(startAfterOtherStop.status).toBe(200);
    const run3Id = (startAfterOtherStop.body.run as RunRecord).id;
    await h2.waitForRun(run3Id, (r) => r.status === 'running');
    expect(compute2.releaseCalls).toBe(0);
  });
});

interface OwnershipProviderHooks extends RaceProviderHooks {
  onAcquire?: (req: AcquireGpuRequest, callIdx: number, signal: AbortSignal) => Promise<ComputeSession>;
  onExtend?: (session: ComputeSession) => Promise<{ ok: boolean }>;
}

interface OwnershipProviderSpy extends RaceProviderSpy {
  tunnelOwner: string | null;
  lastAcquireSignal: AbortSignal | undefined;
  releasedSessions: string[];
}

function createOwnershipComputeProvider(hooks: OwnershipProviderHooks = {}): OwnershipProviderSpy {
  const spy: OwnershipProviderSpy = {
    provider: null as unknown as ComputeProvider,
    acquireCalls: 0,
    execCalls: 0,
    extendCalls: 0,
    openForwardCalls: 0,
    closeForwardCalls: 0,
    releaseCalls: 0,
    lastExecSignal: undefined,
    lastAcquireSignal: undefined,
    tunnelOwner: null,
    releasedSessions: [],
    activeForwards: [],
    sessions: [],
  };

  spy.provider = {
    id: 'mock-ownership-compute',
    displayName: 'Mock Ownership Compute',
    getOverview: async (): Promise<ComputeOverview> => ({
      providerId: 'mock-ownership-compute',
      connected: true,
      canMutate: true,
      accounts: [],
      sessions: [...spy.sessions],
      forwards: [...spy.activeForwards],
    }),
    acquire: async (req, _onEvent, signal): Promise<ComputeSession> => {
      spy.acquireCalls += 1;
      spy.lastAcquireSignal = signal;
      const session = hooks.onAcquire
        ? await hooks.onAcquire(req, spy.acquireCalls, signal)
        : {
            id: `own-sess-${spy.acquireCalls}`,
            name: req.reuseSession || `card-${spy.acquireCalls}`,
            providerId: 'mock-ownership-compute',
            hardware: req.hardware,
            gpuName: req.hardware === 'G4' ? 'NVIDIA RTX PRO 6000' : `NVIDIA ${req.hardware}`,
            status: 'running' as const,
            reused: Boolean(req.reuseSession),
          };
      if (!spy.sessions.some((s) => s.name === session.name)) spy.sessions.push(session);
      return session;
    },
    release: async (session) => {
      spy.releaseCalls += 1;
      spy.releasedSessions.push(session.name);
      if (hooks.onRelease) await hooks.onRelease(session);
      spy.sessions = spy.sessions.filter((s) => s.name !== session.name);
    },
    extend: async (session) => {
      spy.extendCalls += 1;
      if (hooks.onExtend) return hooks.onExtend(session);
      return { ok: true };
    },
    exec: async (session, script, opts) => {
      spy.execCalls += 1;
      spy.lastExecSignal = opts?.signal;
      if (hooks.onExec) return hooks.onExec(session, script, opts);
      return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
    },
    uploadFile: async () => {},
    downloadFile: async () => {},
    openPortForward: async (session, remotePort, localPort, healthPath) => {
      spy.openForwardCalls += 1;
      const info: PortForwardInfo = hooks.onOpenForward
        ? await hooks.onOpenForward(session, remotePort, localPort)
        : {
            localPort,
            remotePort,
            sessionName: session.name,
            url: `http://127.0.0.1:${localPort}`,
            healthPath,
            health: 'healthy',
            state: 'up',
          };
      spy.tunnelOwner = session.name;
      spy.activeForwards = spy.activeForwards.filter((f) => f.localPort !== localPort);
      spy.activeForwards.push(info);
      return info;
    },
    closePortForward: async (localPort) => {
      spy.closeForwardCalls += 1;
      if (hooks.onCloseForward) await hooks.onCloseForward(localPort);
      spy.tunnelOwner = null;
      spy.activeForwards = spy.activeForwards.filter((f) => f.localPort !== localPort);
    },
  };

  return spy;
}

describe('P10 0029 cross-run ownership guard, stale request isolation, and frontend readyUrl protection', () => {
  it('blocks stale run A stop/restart with 409 on both warm (restarted B + 15m watchdog) and cold-start (reloaded runner) paths aligned with adjacent.cjs & cross.cjs, and rejects unknown/cross-plugin runIds with 404', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const seedTwoRuns = (h: MockHarness, providerId: string) => {
        const sessionA: ComputeSession = {
          id: 'sess-A',
          name: 'card-A',
          providerId,
          hardware: 'L4',
          gpuName: 'NVIDIA L4',
          status: 'running',
        };
        const sessionB: ComputeSession = {
          id: 'sess-B',
          name: 'card-B',
          providerId,
          hardware: 'L4',
          gpuName: 'NVIDIA L4',
          status: 'running',
        };
        const runA = h.ctx.runs.createRun({
          id: 'run-A',
          pluginId: PLUGIN_ID,
          kind: 'comfyui',
          title: 'ComfyUI A',
          status: 'stopped',
          providerId,
          session: sessionA,
          config: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
          metrics: { localPort: 8188, message: '已关闭隧道（保留云卡）' },
          autoStop: false,
        });
        const runB = h.ctx.runs.createRun({
          id: 'run-B',
          pluginId: PLUGIN_ID,
          kind: 'comfyui',
          title: 'ComfyUI B',
          status: 'running',
          providerId,
          session: sessionB,
          config: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
          metrics: { localPort: 8188, forwardUrl: 'http://127.0.0.1:8188', message: '已就绪 · http://127.0.0.1:8188' },
          autoStop: false,
        });
        return { runA, runB, sessionA, sessionB };
      };

      // Path 1 (warm, aligned with adjacent.cjs): B restarted once -> activeCtrl & 15m watchdog armed
      const warmCompute = createOwnershipComputeProvider();
      warmCompute.tunnelOwner = 'card-B';
      const hWarm = createHarness({
        computeProviders: [warmCompute.provider],
        deps: { isPortOccupied: async () => false, probeLocal: async () => warmCompute.tunnelOwner !== null, probeAttempts: 1, probeDelayMs: 0 },
      });
      const warmRuns = seedTwoRuns(hWarm, warmCompute.provider.id);
      warmCompute.sessions.push(warmRuns.sessionA, warmRuns.sessionB);
      hWarm.ctx.runs.createRun({
        id: 'trainer-foreign-1',
        pluginId: 'stelaxis.trainer-studio',
        kind: 'train',
        title: 'Foreign Trainer Run',
        status: 'running',
        providerId: warmCompute.provider.id,
        session: warmRuns.sessionA,
        config: {},
        metrics: {},
        autoStop: false,
      });

      const warmRestartB = await hWarm.call('POST', '/restart-service', { body: { runId: 'run-B' } });
      expect(warmRestartB.status).toBe(200);

      const snapWarm = {
        close: warmCompute.closeForwardCalls,
        open: warmCompute.openForwardCalls,
        exec: warmCompute.execCalls,
        release: warmCompute.releaseCalls,
        extend: warmCompute.extendCalls,
        ready: hWarm.emittedEvents.filter((e) => e.type === 'comfyui.ready').length,
      };

      const oldStopFalseWarm = await hWarm.call('POST', '/stop', { body: { runId: 'run-A', stopSession: false } });
      const oldStopTrueWarm = await hWarm.call('POST', '/stop', { body: { runId: 'run-A', stopSession: true } });
      const oldRestartWarm = await hWarm.call('POST', '/restart-service', { body: { runId: 'run-A' } });
      expect(oldStopFalseWarm.status).toBe(409);
      expect(oldStopFalseWarm.body).toMatchObject({ ok: false, stale: true, runId: 'run-A' });
      expect(oldStopTrueWarm.status).toBe(409);
      expect(oldStopTrueWarm.body).toMatchObject({ ok: false, stale: true, runId: 'run-A' });
      expect(oldRestartWarm.status).toBe(409);
      expect(oldRestartWarm.body).toMatchObject({ ok: false, stale: true, runId: 'run-A' });

      // Unknown & cross-plugin runIds MUST return 404 with zero side effects
      const unknownStop = await hWarm.call('POST', '/stop', { body: { runId: 'run-missing', stopSession: false } });
      const unknownRestart = await hWarm.call('POST', '/restart-service', { body: { runId: 'run-missing' } });
      const foreignStop = await hWarm.call('POST', '/stop', { body: { runId: 'trainer-foreign-1', stopSession: true } });
      const foreignRestart = await hWarm.call('POST', '/restart-service', { body: { runId: 'trainer-foreign-1' } });
      expect(unknownStop.status).toBe(404);
      expect(unknownStop.body).toMatchObject({ ok: false, stale: true, runId: 'run-missing' });
      expect(unknownRestart.status).toBe(404);
      expect(unknownRestart.body).toMatchObject({ ok: false, stale: true, runId: 'run-missing' });
      expect(foreignStop.status).toBe(404);
      expect(foreignStop.body).toMatchObject({ ok: false, stale: true, runId: 'trainer-foreign-1' });
      expect(foreignRestart.status).toBe(404);
      expect(foreignRestart.body).toMatchObject({ ok: false, stale: true, runId: 'trainer-foreign-1' });

      // Zero provider calls, zero extra comfyui.ready, B intact
      expect(warmCompute.closeForwardCalls).toBe(snapWarm.close);
      expect(warmCompute.openForwardCalls).toBe(snapWarm.open);
      expect(warmCompute.execCalls).toBe(snapWarm.exec);
      expect(warmCompute.releaseCalls).toBe(snapWarm.release);
      expect(hWarm.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(snapWarm.ready);
      expect(warmCompute.tunnelOwner).toBe('card-B');
      expect(hWarm.getRun('run-A')?.status).toBe('stopped');
      expect(hWarm.getRun('run-B')?.status).toBe('running');
      expect(hWarm.getRun('run-B')?.metrics.forwardUrl).toBe('http://127.0.0.1:8188');

      // Advance fake timers by 15m -> B's 15m watchdog MUST STILL fire (proves opEpoch & activeCtrl untouched!)
      vi.advanceTimersByTime(15 * 60 * 1000 + 50);
      await new Promise<void>((r) => setImmediate(r));
      expect(warmCompute.extendCalls).toBe(snapWarm.extend + 1);

      // Path 2 (cold-start, aligned with cross.cjs): no prior restartService(B), activeCtrl === null
      const coldCompute = createOwnershipComputeProvider();
      coldCompute.tunnelOwner = 'card-B';
      const hCold = createHarness({
        computeProviders: [coldCompute.provider],
        deps: { isPortOccupied: async () => false, probeLocal: async () => coldCompute.tunnelOwner !== null, probeAttempts: 1, probeDelayMs: 0 },
      });
      const coldRuns = seedTwoRuns(hCold, coldCompute.provider.id);
      coldCompute.sessions.push(coldRuns.sessionA, coldRuns.sessionB);

      const oldStopFalseCold = await hCold.call('POST', '/stop', { body: { runId: 'run-A', stopSession: false } });
      const oldStopTrueCold = await hCold.call('POST', '/stop', { body: { runId: 'run-A', stopSession: true } });
      const oldRestartCold = await hCold.call('POST', '/restart-service', { body: { runId: 'run-A' } });
      expect(oldStopFalseCold.status).toBe(409);
      expect(oldStopFalseCold.body).toMatchObject({ ok: false, stale: true, runId: 'run-A' });
      expect(oldStopTrueCold.status).toBe(409);
      expect(oldStopTrueCold.body).toMatchObject({ ok: false, stale: true, runId: 'run-A' });
      expect(oldRestartCold.status).toBe(409);
      expect(oldRestartCold.body).toMatchObject({ ok: false, stale: true, runId: 'run-A' });

      expect(coldCompute.closeForwardCalls).toBe(0);
      expect(coldCompute.openForwardCalls).toBe(0);
      expect(coldCompute.execCalls).toBe(0);
      expect(coldCompute.releaseCalls).toBe(0);
      expect(coldCompute.tunnelOwner).toBe('card-B');
      expect(hCold.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(0);
      expect(hCold.getRun('run-A')?.status).toBe('stopped');
      expect(hCold.getRun('run-B')?.status).toBe('running');
      expect(hCold.getRun('run-B')?.metrics.forwardUrl).toBe('http://127.0.0.1:8188');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects old run A stop(false)/stop(true)/restart with 409 while B is grabbing, installing, or hot-restarting without bumping opEpoch or aborting B, while B self-stop still preempts B restart cleanly', async () => {
    let acquireGate: Deferred<ComputeSession> | null = null;
    let installGate: Deferred<ExecResult> | null = null;
    let restartGate: Deferred<ExecResult> | null = null;
    let acquireSignalB: AbortSignal | undefined;
    let installSignalB: AbortSignal | undefined;
    let restartSignalB: AbortSignal | undefined;

    const compute = createOwnershipComputeProvider({
      onAcquire: async (req, callIdx, signal) => {
        if (acquireGate) {
          acquireSignalB = signal;
          return acquireGate.promise;
        }
        return {
          id: `deploy-sess-${callIdx}`,
          name: req.reuseSession || `card-${callIdx}`,
          providerId: 'mock-ownership-compute',
          hardware: req.hardware,
          gpuName: `NVIDIA ${req.hardware}`,
          status: 'running',
          reused: Boolean(req.reuseSession),
        };
      },
      onExec: async (_session, script, opts) => {
        if (installGate && script.includes('pip install -q -r requirements.txt')) {
          installSignalB = opts?.signal;
          return installGate.promise;
        }
        if (restartGate && (script.includes('_start_comfy.sh')||script.startsWith('curl -fsS --max-time 4 '))) {
          restartSignalB = opts?.signal;
          return restartGate.promise;
        }
        return { ok: true, exitCode: 0, stdout: 'OK', stderr: '' };
      },
    });

    const h = createHarness({
      computeProviders: [compute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });

    // Launch A -> running -> stop A(false) so A is stopped with card-1
    const startA = await h.call('POST', '/start', { body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 } });
    expect(startA.status).toBe(200);
    const runAId = (startA.body.run as RunRecord).id;
    await h.waitForRun(runAId, (r) => r.status === 'running');
    expect((await h.call('POST', '/stop', { body: { runId: runAId, stopSession: false } })).status).toBe(200);
    expect(h.getRun(runAId)?.status).toBe('stopped');

    // Launch B blocked in grabbing (acquire) and then in installing (exec)
    acquireGate = createDeferred<ComputeSession>();
    installGate = createDeferred<ExecResult>();
    const startB = await h.call('POST', '/start', { body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 } });
    expect(startB.status).toBe(200);
    const runBId = (startB.body.run as RunRecord).id;
    await h.waitForRun(runBId, (r) => r.status === 'grabbing');
    await new Promise<void>((r) => setImmediate(r));

    const closesBeforeGrabAttack = compute.closeForwardCalls;
    const opensBeforeGrabAttack = compute.openForwardCalls;
    const [grabStopFalse, grabStopTrue, grabRestart] = await Promise.all([
      h.call('POST', '/stop', { body: { runId: runAId, stopSession: false } }),
      h.call('POST', '/stop', { body: { runId: runAId, stopSession: true } }),
      h.call('POST', '/restart-service', { body: { runId: runAId } }),
    ]);
    expect(grabStopFalse.status).toBe(409);
    expect(grabStopFalse.body).toMatchObject({ ok: false, stale: true, runId: runAId });
    expect(grabStopTrue.status).toBe(409);
    expect(grabStopTrue.body).toMatchObject({ ok: false, stale: true, runId: runAId });
    expect(grabRestart.status).toBe(409);
    expect(grabRestart.body).toMatchObject({ ok: false, stale: true, runId: runAId });
    expect(acquireSignalB?.aborted).toBe(false);
    expect(compute.closeForwardCalls).toBe(closesBeforeGrabAttack);
    expect(compute.openForwardCalls).toBe(opensBeforeGrabAttack);
    expect(compute.releaseCalls).toBe(0);

    // Advance B into installing phase and attack again with old A
    const ag = acquireGate;
    acquireGate = null;
    ag.resolve({
      id: 'deploy-sess-2',
      name: 'card-B-deploy',
      providerId: compute.provider.id,
      hardware: 'L4',
      gpuName: 'NVIDIA L4',
      status: 'running',
      reused: false,
    });
    await h.waitForRun(runBId, (r) => r.status === 'installing');
    await new Promise<void>((r) => setImmediate(r));

    const [instStopFalse, instStopTrue, instRestart] = await Promise.all([
      h.call('POST', '/stop', { body: { runId: runAId, stopSession: false } }),
      h.call('POST', '/stop', { body: { runId: runAId, stopSession: true } }),
      h.call('POST', '/restart-service', { body: { runId: runAId } }),
    ]);
    expect(instStopFalse.status).toBe(409);
    expect(instStopTrue.status).toBe(409);
    expect(instRestart.status).toBe(409);
    expect(installSignalB?.aborted).toBe(false);
    expect(compute.releaseCalls).toBe(0);

    // Complete B deployment -> MUST reach running cleanly and emit comfyui.ready for B
    const ig = installGate;
    installGate = null;
    ig.resolve({ ok: true, exitCode: 0, stdout: 'OK', stderr: '' });
    const runBRunning = await h.waitForRun(runBId, (r) => r.status === 'running');
    expect(runBRunning.metrics.forwardUrl).toBe('http://127.0.0.1:8188');
    expect(h.emittedEvents.some((e) => e.type === 'comfyui.ready' && e.runId === runBId)).toBe(true);
    expect(compute.releaseCalls).toBe(0);

    // Now B is hot-restarting (blocked in _start_comfy.sh exec) -> old A attacks MUST all 409 without bumping opEpoch
    restartGate = createDeferred<ExecResult>();
    const readyBeforeRestartB = h.emittedEvents.filter((e) => e.type === 'comfyui.ready' && e.runId === runBId).length;
    const restartBP = h.call('POST', '/restart-service', { body: { runId: runBId } });
    await new Promise<void>((r) => setImmediate(r));

    const [rstStopFalse, rstStopTrue, rstRestart] = await Promise.all([
      h.call('POST', '/stop', { body: { runId: runAId, stopSession: false } }),
      h.call('POST', '/stop', { body: { runId: runAId, stopSession: true } }),
      h.call('POST', '/restart-service', { body: { runId: runAId } }),
    ]);
    expect(rstStopFalse.status).toBe(409);
    expect(rstStopTrue.status).toBe(409);
    expect(rstRestart.status).toBe(409);
    expect(restartSignalB?.aborted).toBe(false);
    expect(compute.releaseCalls).toBe(0);

    const rg = restartGate;
    restartGate = null;
    rg.resolve({ ok: true, exitCode: 0, stdout: 'OK', stderr: '' });
    const restartBRes = await restartBP;
    expect(restartBRes.status).toBe(200);
    expect(restartBRes.body).toMatchObject({ ok: true, runId: runBId, localUrl: 'http://127.0.0.1:8188' });
    expect(h.getRun(runBId)?.status).toBe('running');
    expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready' && e.runId === runBId).length).toBe(readyBeforeRestartB + 1);

    // Same-run B stop(B) MUST still preempt B's own in-flight restartService(B) without deadlocking subsequent restart/start
    restartGate = createDeferred<ExecResult>();
    const restartB2P = h.call('POST', '/restart-service', { body: { runId: runBId } });
    await new Promise<void>((r) => setImmediate(r));
    const selfStopB = await h.call('POST', '/stop', { body: { runId: runBId, stopSession: false } });
    expect(selfStopB.status).toBe(200);
    expect(selfStopB.body).toEqual({ ok: true, stopSession: false, released: false });
    const rg2 = restartGate;
    restartGate = null;
    rg2.resolve({ ok: true, exitCode: 0, stdout: 'OK', stderr: '' });
    const restartB2Res = await restartB2P;
    expect(restartB2Res.status).toBe(409);
    expect(restartB2Res.body).toMatchObject({ ok: false, stale: true, runId: runBId });

    // Recovery after self-preemption works cleanly
    const recoverB = await h.call('POST', '/restart-service', { body: { runId: runBId } });
    expect(recoverB.status).toBe(200);
    expect(h.getRun(runBId)?.status).toBe('running');
    expect(compute.releaseCalls).toBe(0);
  });

  it('protects shared cloud card reused via reuseSession across both same-port and different-port A->B->C switches, and blocks superseded stopped runs while preserving latest-run self stop/restart', async () => {
    const compute = createOwnershipComputeProvider({
      onAcquire: async (req) => ({
        id: 'shared-card-A',
        name: req.reuseSession || 'card-A',
        providerId: 'mock-ownership-compute',
        hardware: req.hardware,
        gpuName: 'NVIDIA L4',
        status: 'running',
        reused: Boolean(req.reuseSession),
      }),
    });
    const h = createHarness({
      computeProviders: [compute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });

    // 1. Start A on :8188 -> acquires card-A
    const startA = await h.call('POST', '/start', { body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 } });
    expect(startA.status).toBe(200);
    const runAId = (startA.body.run as RunRecord).id;
    const runA = await h.waitForRun(runAId, (r) => r.status === 'running');
    expect(runA.session?.name).toBe('card-A');

    // 2. Start B on SAME port :8188 reusing card-A -> switches A to stopped, B runs on card-A
    const startB = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188, reuseSession: 'card-A' },
    });
    expect(startB.status).toBe(200);
    const runBId = (startB.body.run as RunRecord).id;
    const runB = await h.waitForRun(runBId, (r) => r.status === 'running');
    expect(runB.session?.name).toBe('card-A');
    expect(h.getRun(runAId)?.status).toBe('stopped');

    const closesBeforeAttackB = compute.closeForwardCalls;
    const attackAStopTrue = await h.call('POST', '/stop', { body: { runId: runAId, stopSession: true } });
    const attackAStopFalse = await h.call('POST', '/stop', { body: { runId: runAId, stopSession: false } });
    const attackARestart = await h.call('POST', '/restart-service', { body: { runId: runAId } });
    expect(attackAStopTrue.status).toBe(409);
    expect(attackAStopTrue.body).toMatchObject({ ok: false, stale: true, runId: runAId });
    expect(attackAStopFalse.status).toBe(409);
    expect(attackARestart.status).toBe(409);
    expect(compute.releaseCalls).toBe(0);
    expect(compute.closeForwardCalls).toBe(closesBeforeAttackB);
    expect(compute.sessions.some((s) => s.name === 'card-A')).toBe(true);
    expect(h.getRun(runBId)?.status).toBe('running');
    expect(h.getRun(runBId)?.metrics.forwardUrl).toBe('http://127.0.0.1:8188');

    // 3. Start C on DIFFERENT port :8189 reusing card-A -> switches B to stopped, C runs on :8189 with card-A
    const startC = await h.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8189, reuseSession: 'card-A' },
    });
    expect(startC.status).toBe(200);
    const runCId = (startC.body.run as RunRecord).id;
    const runC = await h.waitForRun(runCId, (r) => r.status === 'running');
    expect(runC.session?.name).toBe('card-A');
    expect(runC.metrics.forwardUrl).toBe('http://127.0.0.1:8189');
    expect(h.getRun(runBId)?.status).toBe('stopped');

    const closesBeforeAttackC = compute.closeForwardCalls;
    for (const staleId of [runAId, runBId]) {
      expect((await h.call('POST', '/stop', { body: { runId: staleId, stopSession: true } })).status).toBe(409);
      expect((await h.call('POST', '/stop', { body: { runId: staleId, stopSession: false } })).status).toBe(409);
      expect((await h.call('POST', '/restart-service', { body: { runId: staleId } })).status).toBe(409);
    }
    expect(compute.releaseCalls).toBe(0);
    expect(compute.closeForwardCalls).toBe(closesBeforeAttackC);
    expect(compute.sessions.some((s) => s.name === 'card-A')).toBe(true);
    expect(h.getRun(runCId)?.status).toBe('running');
    expect(h.getRun(runCId)?.metrics.forwardUrl).toBe('http://127.0.0.1:8189');

    // 4. Stop C(false): now zero active runs, but C is newest owner of card-A; A & B remain superseded (409)
    const stopCFalse = await h.call('POST', '/stop', { body: { runId: runCId, stopSession: false } });
    expect(stopCFalse.status).toBe(200);
    expect(stopCFalse.body).toEqual({ ok: true, stopSession: false, released: false });

    const closesWhenIdle = compute.closeForwardCalls;
    for (const staleId of [runAId, runBId]) {
      expect((await h.call('POST', '/stop', { body: { runId: staleId, stopSession: false } })).status).toBe(409);
      expect((await h.call('POST', '/stop', { body: { runId: staleId, stopSession: true } })).status).toBe(409);
      expect((await h.call('POST', '/restart-service', { body: { runId: staleId } })).status).toBe(409);
    }
    expect(compute.releaseCalls).toBe(0);
    expect(compute.closeForwardCalls).toBe(closesWhenIdle);

    // Latest C itself can still repeat stop(false) harmlessly (0 closePortForward), recover via restartService(C), and reject release of a reused session
    const repeatStopC = await h.call('POST', '/stop', { body: { runId: runCId, stopSession: false } });
    expect(repeatStopC.status).toBe(200);
    expect(repeatStopC.body).toEqual({ ok: true, stopSession: false, released: false });
    expect(compute.closeForwardCalls).toBe(closesWhenIdle);

    const restartC = await h.call('POST', '/restart-service', { body: { runId: runCId } });
    expect(restartC.status).toBe(200);
    expect(h.getRun(runCId)?.status).toBe('running');

    const releaseC = await h.call('POST', '/stop', { body: { runId: runCId, stopSession: true } });
    expect(releaseC.status).toBe(409);
    expect(releaseC.body).toMatchObject({ok:false,stopSession:true,released:false,sessionPreserved:true});
    expect(compute.releaseCalls).toBe(0);
    expect(compute.releasedSessions).toEqual([]);
    expect(h.getRun(runCId)?.session?.name).toBe('card-A');
  });

  it('preserves same-key retry (allocCalls === 1), self-task 502 tunnel close recovery (retry stop & restartService), and frontend readyUrl green light against stale 409/404 and refresh/continuous ops', async () => {
    // 1. Same-key retry via real ColabProvisioner + ColabLedgerStore -> total allocations === 1, releaseCalls === 0
    const p04 = createRealP04ColabFixture({ exposePendingOnOverview: true });
    const hRetry = createHarness({
      computeProviders: [p04.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    const retryBridge = createApiErrorClientHostBridge(hRetry);
    const retryUi = mountComfyHook(retryBridge.host);
    await retryUi.flush();

    retryUi.render().setHardware('G4');
    retryUi.render().handleStart([]);
    await retryUi.flush();
    const failedA1 = await hRetry.waitForRun(retryUi.render().activeRun!.id, (r) => r.status === 'failed');
    await retryUi.flush();
    const idemKey = String(failedA1.config.idempotencyKey ?? '');
    expect(idemKey).toMatch(/^comfy-/);
    expect(p04.state.allocCalls).toBe(1);

    retryUi.render().handleRetry();
    await retryUi.flush();
    const failedA2 = await hRetry.waitForRun(retryUi.render().activeRun!.id, (r) => r.status === 'failed');
    await retryUi.flush();
    expect(failedA2.config.idempotencyKey).toBe(idemKey);
    expect(p04.state.allocCalls).toBe(1);
    expect(p04.state.releaseCalls).toBe(0);
    retryUi.unmount();

    // 2. Full frontend + backend continuous flow: A -> stopped -> B running -> stale A late 409/404 -> B green light intact -> B 502 recovery -> refresh -> continuous restart/stop
    let closeShouldFail = false;
    let delayedStaleGate: Deferred<void> | null = null;
    const compute = createOwnershipComputeProvider({
      onCloseForward: async () => {
        if (closeShouldFail) throw new Error('local forward 8188 busy');
      },
    });
    const h = createHarness({
      computeProviders: [compute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    const bridge = createApiErrorClientHostBridge(h, {
      interceptRoute: async (method, relPath, body, proceed) => {
        if (method === 'POST' && (relPath === '/stop' || relPath === '/restart-service') && delayedStaleGate && body?.runId) {
          const g = delayedStaleGate;
          delayedStaleGate = null;
          await g.promise;
        }
        return proceed();
      },
    });
    const ui = mountComfyHook(bridge.host);
    await ui.flush();

    // Start A -> running -> stop A(false)
    ui.render().setHardware('L4');
    ui.render().setLocalPort('8188');
    ui.render().handleStart([]);
    await ui.flush();
    const runAId = ui.render().activeRun!.id;
    await h.waitForRun(runAId, (r) => r.status === 'running');
    await ui.flush();
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    await ui.render().handleStop(false);
    await ui.flush();
    expect(h.getRun(runAId)?.status).toBe('stopped');

    // Start B on same port :8188 -> running with green readyUrl
    ui.render().handleStart([]);
    await ui.flush();
    const runBId = ui.render().activeRun!.id;
    expect(runBId).not.toBe(runAId);
    await h.waitForRun(runBId, (r) => r.status === 'running');
    await ui.flush();
    expect(ui.render().activeRun?.id).toBe(runBId);
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    // Fire stale old A stop(false), delayed stale A stop(true), stale A restartService, and unknown runId 404
    const closesBeforeStaleUi = compute.closeForwardCalls;
    bridge.toasts.length = 0;

    await ui.render().handleStop(false, runAId);
    await ui.flush();
    expect(ui.render().activeRun?.id).toBe(runBId);
    expect(ui.render().activeRun?.status).toBe('running');
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    const lateGate = createDeferred<void>();
    delayedStaleGate = lateGate;
    const lateStopTrueP = ui.render().handleStop(true, runAId);
    await ui.flush(1);
    lateGate.resolve();
    await lateStopTrueP;
    await ui.flush();
    expect(ui.render().activeRun?.id).toBe(runBId);
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    await ui.render().handleRestartService(runAId);
    await ui.flush();
    await ui.render().handleStop(false, 'unknown-stale-id');
    await ui.flush();

    // B's green light MUST NEVER be extinguished, zero false error toasts, warning toast shown, zero provider side effects
    expect(ui.render().activeRun?.id).toBe(runBId);
    expect(ui.render().activeRun?.status).toBe('running');
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');
    expect(compute.releaseCalls).toBe(0);
    expect(compute.closeForwardCalls).toBe(closesBeforeStaleUi);
    expect(bridge.toasts.some((t) => t.level === 'warning' && t.title === STALE_RUN_FEEDBACK_TITLE)).toBe(true);
    expect(bridge.toasts.some((t) => t.title.includes('云卡未释放') || t.title.includes('已关闭'))).toBe(false);

    // Late SSE run.updated / comfyui.ready for superseded run A MUST NOT overwrite B or extinguish readyUrl
    const runASnap = h.getRun(runAId)!;
    h.emitEvent({ type: 'run.updated', run: { ...runASnap, status: 'failed', updatedAt: Date.now() + 10_000 } });
    h.emitEvent({ type: 'comfyui.ready', runId: runAId, localUrl: 'http://127.0.0.1:8999', sessionName: 'card-1' });
    await ui.flush();
    expect(ui.render().activeRun?.id).toBe(runBId);
    expect(ui.render().activeRun?.status).toBe('running');
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    // B's own 502 closePortForward failure -> retry restartService recovers -> 502 again -> retry stop(false) succeeds -> restartService recovers
    closeShouldFail = true;
    await ui.render().handleStop(false);
    await ui.flush();
    expect(h.getRun(runBId)?.status).toBe('failed');
    expect(ui.render().readyUrl).toBeNull();

    closeShouldFail = false;
    await ui.render().handleRestartService();
    await ui.flush();
    expect(h.getRun(runBId)?.status).toBe('running');
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    closeShouldFail = true;
    const stop502Direct = await h.call('POST', '/stop', { body: { runId: runBId, stopSession: false } });
    expect(stop502Direct.status).toBe(502);
    expect(stop502Direct.body).toMatchObject({ ok: false, tunnelClosed: false, sessionPreserved: true });

    closeShouldFail = false;
    const stopRetryOk = await h.call('POST', '/stop', { body: { runId: runBId, stopSession: false } });
    expect(stopRetryOk.status).toBe(200);
    expect(stopRetryOk.body).toEqual({ ok: true, stopSession: false, released: false });
    expect(h.getRun(runBId)?.status).toBe('stopped');

    const restartBackToRunning = await h.call('POST', '/restart-service', { body: { runId: runBId } });
    expect(restartBackToRunning.status).toBe(200);
    expect(h.getRun(runBId)?.status).toBe('running');

    // Simulate full page refresh (unmount & mount new useComfyState) + continuous restart & stop
    ui.unmount();
    const bridgeAfterRefresh = createApiErrorClientHostBridge(h);
    const uiAfterRefresh = mountComfyHook(bridgeAfterRefresh.host);
    await uiAfterRefresh.flush(6);
    expect(uiAfterRefresh.render().activeRun?.id).toBe(runBId);
    expect(uiAfterRefresh.render().activeRun?.status).toBe('running');
    expect(uiAfterRefresh.render().readyUrl).toBe('http://127.0.0.1:8188');

    await uiAfterRefresh.render().handleRestartService();
    await uiAfterRefresh.flush();
    expect(uiAfterRefresh.render().activeRun?.status).toBe('running');
    expect(uiAfterRefresh.render().readyUrl).toBe('http://127.0.0.1:8188');

    await uiAfterRefresh.render().handleStop(false);
    await uiAfterRefresh.flush();
    expect(h.getRun(runBId)?.status).toBe('stopped');
    expect(uiAfterRefresh.render().readyUrl).toBeNull();
    expect(compute.releaseCalls).toBe(0);

    // Pure frontend helper guards for stale/cross-task responses & run snapshot ordering
    expect(resolveStopFeedback(true, { ok: false, stale: true, runId: runAId, error: '已失效' }, { status: 409 })).toMatchObject({
      ok: false,
      stale: true,
      preserveReady: true,
      title: STALE_RUN_FEEDBACK_TITLE,
    });
    expect(resolveRestartFeedback({ ok: false, stale: true, runId: runAId, error: '端口已被更新任务接管' }, { status: 409 })).toMatchObject({
      ok: false,
      stale: true,
      preserveReady: true,
      title: STALE_RUN_FEEDBACK_TITLE,
    });
    expect(isCrossTaskControlResponse(runAId, runBId)).toBe(true);
    expect(isCrossTaskControlResponse(runBId, runBId)).toBe(false);
    expect(shouldAcceptRunSnapshot(h.getRun(runBId), runASnap, new Set([runAId]))).toBe(false);
  });
});

describe('P10 0030 strict control target validation, tunnelClosePending retry & UI honesty regressions', () => {
  it('rejects explicit invalid runId matrix, non-object bodies, and non-boolean stopSession with 400 zero side effects across all 5 routes & direct runner calls while preserving omitted-runId defaults', async () => {
    const [{ createComfyRunner }, { ComfyPresetStore }] = await Promise.all([
      import('../src/comfyRunner.js'),
      import('../src/comfyPresets.js'),
    ]);

    const INVALID_RUN_IDS: readonly unknown[] = ['', '   ', null, 123, true, {}, [], ' run-B ', 'run-B\0', 'run-B\n'];
    const NON_OBJECT_BODIES: readonly unknown[] = [null, [], 'run-B', 123, true];
    const NON_BOOL_STOP_SESSIONS: readonly unknown[] = ['true', 'false', 1, 0, null, {}, []];

    const assetRoot = makeTmpDir('stelaxis-p10-0030-assets-');
    const wfDir = path.join(assetRoot, 'workflows');
    const outDir = path.join(assetRoot, 'output');
    fs.mkdirSync(path.join(outDir, 'job_a'), { recursive: true });
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(path.join(wfDir, 'wf.json'), '{"nodes":[]}', 'utf8');
    fs.writeFileSync(path.join(outDir, 'job_a', 'step.safetensors'), 'mock-lora-bytes', 'utf8');

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      // 1. Route layer: all 5 control endpoints (/stop, /restart-service, /confirm-drive, /sync-lora, /sync-assets)
      const compute = createOwnershipComputeProvider();
      compute.tunnelOwner = 'card-B';
      const uploadSpy = vi.spyOn(compute.provider, 'uploadFile');
      const h = createHarness({
        computeProviders: [compute.provider],
        pluginSettings: { comfyWorkflowsDir: wfDir },
        coreSettings: { outputDir: outDir },
        deps: { isPortOccupied: async () => false, probeLocal: async () => compute.tunnelOwner !== null, probeAttempts: 1, probeDelayMs: 0 },
      });
      const sessionA: ComputeSession = { id: 's-A', name: 'card-A', providerId: compute.provider.id, hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running' };
      const sessionB: ComputeSession = { id: 's-B', name: 'card-B', providerId: compute.provider.id, hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running' };
      compute.sessions.push(sessionA, sessionB);

      h.ctx.runs.createRun({
        id: 'run-A',
        pluginId: PLUGIN_ID,
        kind: 'comfyui',
        title: 'ComfyUI A',
        status: 'stopped',
        providerId: compute.provider.id,
        session: sessionA,
        config: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
        metrics: { localPort: 8188 },
        autoStop: false,
      });
      h.ctx.runs.createRun({
        id: 'run-B',
        pluginId: PLUGIN_ID,
        kind: 'comfyui',
        title: 'ComfyUI B',
        status: 'running',
        providerId: compute.provider.id,
        session: sessionB,
        config: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
        metrics: { localPort: 8188, forwardUrl: 'http://127.0.0.1:8188', message: '已就绪 · http://127.0.0.1:8188' },
        autoStop: false,
      });
      h.ctx.runs.createRun({
        id: 'trainer-foreign-0030',
        pluginId: 'stelaxis.trainer-studio',
        kind: 'train',
        title: 'Foreign Trainer',
        status: 'running',
        providerId: compute.provider.id,
        session: sessionA,
        config: {},
        metrics: {},
        autoStop: false,
      });

      // Warm up B's 15m watchdog via restart-service
      expect((await h.call('POST', '/restart-service', { body: { runId: 'run-B' } })).status).toBe(200);
      const snap = {
        closes: compute.closeForwardCalls,
        opens: compute.openForwardCalls,
        execs: compute.execCalls,
        releases: compute.releaseCalls,
        extends: compute.extendCalls,
        uploads: uploadSpy.mock.calls.length,
        readyEvents: h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length,
      };

      const expectInvalid400 = (res: { status: number; body: Record<string, unknown> }) => {
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ ok: false, stale: true, invalidTarget: true });
        expect(typeof res.body.error).toBe('string');
      };

      for (const badRunId of INVALID_RUN_IDS) {
        expectInvalid400(await h.call('POST', '/stop', { body: { runId: badRunId, stopSession: false } }));
        expectInvalid400(await h.call('POST', '/stop', { body: { runId: badRunId, stopSession: true } }));
        expectInvalid400(await h.call('POST', '/restart-service', { body: { runId: badRunId } }));
        expectInvalid400(await h.call('POST', '/confirm-drive', { body: { runId: badRunId } }));
        expectInvalid400(await h.call('POST', '/sync-lora', { body: { runId: badRunId, loras: ['job_a/step.safetensors'] } }));
        expectInvalid400(await h.call('POST', '/sync-assets', { body: { runId: badRunId, syncWorkflows: ['wf.json'] } }));
      }
      for (const badBody of NON_OBJECT_BODIES) {
        expectInvalid400(await h.call('POST', '/stop', { body: badBody }));
        expectInvalid400(await h.call('POST', '/restart-service', { body: badBody }));
        expectInvalid400(await h.call('POST', '/confirm-drive', { body: badBody }));
        expectInvalid400(await h.call('POST', '/sync-lora', { body: badBody }));
        expectInvalid400(await h.call('POST', '/sync-assets', { body: badBody }));
      }
      for (const badStopSession of NON_BOOL_STOP_SESSIONS) {
        expectInvalid400(await h.call('POST', '/stop', { body: { runId: 'run-B', stopSession: badStopSession } }));
        expectInvalid400(await h.call('POST', '/stop', { body: { stopSession: badStopSession } }));
      }

      // Sync endpoints also reject unknown/foreign runIds with 404 and stale old run-A with 409
      for (const ep of ['/sync-lora', '/sync-assets']) {
        const extra = ep === '/sync-lora' ? { loras: ['job_a/step.safetensors'] } : { syncWorkflows: ['wf.json'] };
        const missingRes = await h.call('POST', ep, { body: { runId: 'missing-0030', ...extra } });
        expect(missingRes.status).toBe(404);
        expect(missingRes.body).toMatchObject({ ok: false, stale: true, runId: 'missing-0030' });
        const foreignRes = await h.call('POST', ep, { body: { runId: 'trainer-foreign-0030', ...extra } });
        expect(foreignRes.status).toBe(404);
        expect(foreignRes.body).toMatchObject({ ok: false, stale: true, runId: 'trainer-foreign-0030' });
        const staleRes = await h.call('POST', ep, { body: { runId: 'run-A', ...extra } });
        expect(staleRes.status).toBe(409);
        expect(staleRes.body).toMatchObject({ ok: false, stale: true, runId: 'run-A' });
      }

      // Zero side effects & watchdog alive on B
      expect(compute.closeForwardCalls).toBe(snap.closes);
      expect(compute.openForwardCalls).toBe(snap.opens);
      expect(compute.execCalls).toBe(snap.execs);
      expect(compute.releaseCalls).toBe(snap.releases);
      expect(uploadSpy.mock.calls.length).toBe(snap.uploads);
      expect(h.emittedEvents.filter((e) => e.type === 'comfyui.ready').length).toBe(snap.readyEvents);
      expect(compute.tunnelOwner).toBe('card-B');
      expect(h.getRun('run-B')?.status).toBe('running');
      expect(h.getRun('run-B')?.metrics.forwardUrl).toBe('http://127.0.0.1:8188');

      vi.advanceTimersByTime(15 * 60 * 1000 + 50);
      await new Promise<void>((r) => setImmediate(r));
      expect(compute.extendCalls).toBe(snap.extends + 1);

      // Omitted runId preserves legitimate default call contracts across routes
      expect((await h.call('POST', '/sync-lora', { body: { loras: ['job_a/step.safetensors'] } })).status).toBe(200);
      expect((await h.call('POST', '/sync-assets', { body: { syncWorkflows: ['wf.json'], syncLocalLoras: ['job_a/step.safetensors'] } })).status).toBe(200);
      expect((await h.call('POST', '/restart-service', { body: {} })).status).toBe(200);
      expect((await h.call('POST', '/stop', { body: { stopSession: false } })).status).toBe(200);
      expect(h.getRun('run-B')?.status).toBe('stopped');
      expect(compute.releaseCalls).toBe(0);
      expect((await h.call('POST', '/restart-service', { body: undefined })).status).toBe(200);
      expect((await h.call('POST', '/stop', { body: undefined })).status).toBe(200);
      expect(h.getRun('run-B')?.status).toBe('stopped');
      expect(compute.releaseCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    // 2. Direct runner layer (aligned with control.cjs): stop, restartService, confirmDrive
    const directCompute = createOwnershipComputeProvider();
    directCompute.tunnelOwner = 'card-B';
    const hDirect = createHarness({ computeProviders: [directCompute.provider] });
    const presetStore = new ComfyPresetStore(hDirect.dataDir);
    const directRunner = createComfyRunner(hDirect.ctx, presetStore, {
      isPortOccupied: async () => false,
      probeLocal: async () => directCompute.tunnelOwner !== null,
      probeAttempts: 1,
      probeDelayMs: 0,
    });
    activeDisposables.push({ dispose: () => directRunner.dispose() });

    const sA: ComputeSession = { id: 'ds-A', name: 'card-A', providerId: directCompute.provider.id, hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running' };
    const sB: ComputeSession = { id: 'ds-B', name: 'card-B', providerId: directCompute.provider.id, hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running' };
    directCompute.sessions.push(sA, sB);
    hDirect.ctx.runs.createRun({
      id: 'A', pluginId: PLUGIN_ID, kind: 'comfyui', title: 'A', status: 'stopped',
      providerId: directCompute.provider.id, session: sA, config: { localPort: 8188 }, metrics: { localPort: 8188 }, autoStop: false,
    });
    hDirect.ctx.runs.createRun({
      id: 'B', pluginId: PLUGIN_ID, kind: 'comfyui', title: 'B', status: 'running',
      providerId: directCompute.provider.id, session: sB, config: { localPort: 8188 },
      metrics: { localPort: 8188, forwardUrl: 'http://127.0.0.1:8188' }, autoStop: false,
    });

    for (const badRunId of ['', '   ', null, 123, true, {}, [], ' B ', 'B\0']) {
      const stopRes = await directRunner.stop({ runId: badRunId, stopSession: true });
      expect(stopRes.status).toBe(400);
      expect(stopRes.body).toMatchObject({ ok: false, stale: true, invalidTarget: true });
      const restartRes = await directRunner.restartService(badRunId);
      expect(restartRes.status).toBe(400);
      expect(restartRes.body).toMatchObject({ ok: false, stale: true, invalidTarget: true });
      const confirmRes = directRunner.confirmDrive(badRunId);
      expect(confirmRes.status).toBe(400);
      expect(confirmRes.body).toMatchObject({ ok: false, stale: true, invalidTarget: true });
    }
    for (const badOpts of [null, [], 'B', 123, { runId: 'B', stopSession: 'yes' }]) {
      const stopRes = await directRunner.stop(badOpts);
      expect(stopRes.status).toBe(400);
      expect(stopRes.body).toMatchObject({ ok: false, stale: true, invalidTarget: true });
    }
    expect(directCompute.closeForwardCalls).toBe(0);
    expect(directCompute.releaseCalls).toBe(0);
    expect(directCompute.execCalls).toBe(0);
    expect(directCompute.tunnelOwner).toBe('card-B');
    expect(hDirect.getRun('B')?.status).toBe('running');

    // Omitted direct runner defaults still succeed
    expect((await directRunner.restartService()).status).toBe(200);
    expect((await directRunner.stop({ stopSession: false })).status).toBe(200);
    expect(directCompute.closeForwardCalls).toBe(1);
    expect(directCompute.releaseCalls).toBe(0);
    expect(hDirect.getRun('B')?.status).toBe('stopped');

    // 3. Active awaiting_auth Drive confirm gate MUST ignore invalid (400), unknown (404), and stale old run-A (409), and only proceed on matching or omitted runId
    let driveGateConfirmed = false;
    const driveCompute = createOwnershipComputeProvider();
    driveCompute.provider.mountStorage = async (_session, _req, hooks) => {
      hooks.onAuthUrl?.('https://accounts.google.com/mock-drive-auth', 'drive@example.invalid');
      await hooks.waitForConfirm?.();
      driveGateConfirmed = true;
      return { ok: true, mountPath: '/content/drive/MyDrive/ai-toolkit' };
    };
    const hDrive = createHarness({
      computeProviders: [driveCompute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    hDrive.ctx.runs.createRun({
      id: 'old-drive-A', pluginId: PLUGIN_ID, kind: 'comfyui', title: 'Old A', status: 'stopped',
      providerId: driveCompute.provider.id, session: null, config: { localPort: 8188 }, metrics: { localPort: 8188 }, autoStop: false,
    });
    const startDrive = await hDrive.call('POST', '/start', {
      body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188, useDrive: true },
    });
    expect(startDrive.status).toBe(200);
    const driveRunId = (startDrive.body.run as RunRecord).id;
    await hDrive.waitForRun(driveRunId, (r) => r.status === 'awaiting_auth');

    expect((await hDrive.call('POST', '/confirm-drive', { body: { runId: '' } })).status).toBe(400);
    expect((await hDrive.call('POST', '/confirm-drive', { body: { runId: null } })).status).toBe(400);
    expect((await hDrive.call('POST', '/confirm-drive', { body: { runId: 123 } })).status).toBe(400);
    expect((await hDrive.call('POST', '/confirm-drive', { body: { runId: 'missing-drive' } })).status).toBe(404);
    expect((await hDrive.call('POST', '/confirm-drive', { body: { runId: 'old-drive-A' } })).status).toBe(409);
    expect(driveGateConfirmed).toBe(false);
    expect(hDrive.getRun(driveRunId)?.status).toBe('awaiting_auth');

    expect((await hDrive.call('POST', '/confirm-drive', { body: {} })).status).toBe(200);
    await hDrive.waitForRun(driveRunId, (r) => r.status === 'running');
    expect(driveGateConfirmed).toBe(true);
  });

  it('persists tunnelClosePending after stop(true) releases card but closePortForward fails (502), retries closePortForward truthfully on stop(false)/stop(true) with zero duplicate release, enforces 409 lock & 400 restartService, and guards ordinary failed/superseded runs', async () => {
    const { isTunnelClosePendingRun } = await import('../src/ui/comfyTypes.js');

    // Path A: stop(true) -> 502 (released:true, tunnelClosePending:true) -> retry stop(false) fails 502 -> restartService 400 -> concurrent 409 during retry -> retry stop(false) succeeds 200 (3 keys, owner=null, releases=1) -> idempotent repeat
    let closeErrorText: string | null = 'busy';
    let closeGate: Deferred<void> | null = null;
    const computeA = createOwnershipComputeProvider({
      onCloseForward: async () => {
        if (closeGate) await closeGate.promise;
        if (closeErrorText) throw new Error(closeErrorText);
      },
    });
    computeA.tunnelOwner = 'card-B';
    const hA = createHarness({
      computeProviders: [computeA.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => computeA.tunnelOwner !== null, probeAttempts: 1, probeDelayMs: 0 },
    });
    const sessA: ComputeSession = { id: 's-pending-A', name: 'card-B', providerId: computeA.provider.id, hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running' };
    computeA.sessions.push(sessA);
    hA.ctx.runs.createRun({
      id: 'run-B', pluginId: PLUGIN_ID, kind: 'comfyui', title: 'B', status: 'running',
      providerId: computeA.provider.id, session: sessA, config: { localPort: 8188 },
      metrics: { localPort: 8188, forwardUrl: 'http://127.0.0.1:8188' }, autoStop: false,
    });

    const firstStop = await hA.call('POST', '/stop', { body: { runId: 'run-B', stopSession: true } });
    expect(firstStop.status).toBe(502);
    expect(firstStop.body).toMatchObject({
      ok: false, stopSession: true, released: true, tunnelClosed: false, sessionPreserved: false, error: 'busy', sessionName: 'card-B',
    });
    expect(computeA.closeForwardCalls).toBe(1);
    expect(computeA.releaseCalls).toBe(1);
    expect(computeA.releasedSessions).toEqual(['card-B']);
    expect(computeA.tunnelOwner).toBe('card-B');
    const afterFirst = hA.getRun('run-B')!;
    expect(afterFirst.status).toBe('failed');
    expect(afterFirst.session).toBeNull();
    expect(afterFirst.metrics.localPort).toBe(8188);
    expect(isTunnelClosePendingRun(afterFirst)).toBe(true);

    // (1) Second stop(false) while closePortForward STILL throws -> MUST remain 502, zero fake 200, zero duplicate release
    closeErrorText = 'still-busy';
    const secondFail = await hA.call('POST', '/stop', { body: { runId: 'run-B', stopSession: false } });
    expect(secondFail.status).toBe(502);
    expect(secondFail.body).toEqual({
      ok: false, stopSession: false, released: false, tunnelClosed: false, sessionPreserved: false, error: 'still-busy',
    });
    expect(computeA.closeForwardCalls).toBe(2);
    expect(computeA.releaseCalls).toBe(1);
    expect(computeA.tunnelOwner).toBe('card-B');
    expect(hA.getRun('run-B')?.status).toBe('failed');
    expect(isTunnelClosePendingRun(hA.getRun('run-B'))).toBe(true);

    // (4) restartService in session: null + tunnelClosePending state MUST return 400 with zero side effects
    const restartNull = await hA.call('POST', '/restart-service', { body: { runId: 'run-B' } });
    expect(restartNull.status).toBe(400);
    expect(computeA.execCalls).toBe(0);
    expect(computeA.openForwardCalls).toBe(0);
    expect(computeA.releaseCalls).toBe(1);
    expect(isTunnelClosePendingRun(hA.getRun('run-B'))).toBe(true);

    // (2) In-flight retry stop(false) enforces 409 lock, then succeeds with strict 3-key 200, closeCount=3, owner=null, releases=1
    closeErrorText = null;
    closeGate = createDeferred<void>();
    const retryPendingP = hA.call('POST', '/stop', { body: { runId: 'run-B', stopSession: false } });
    await new Promise<void>((r) => setImmediate(r));
    expect((await hA.call('POST', '/stop', { body: { runId: 'run-B', stopSession: false } })).status).toBe(409);
    expect((await hA.call('POST', '/restart-service', { body: { runId: 'run-B' } })).status).toBe(409);
    expect((await hA.call('POST', '/start', { body: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 } })).status).toBe(409);

    const g = closeGate;
    closeGate = null;
    g.resolve();
    const retryOk = await retryPendingP;
    expect(retryOk.status).toBe(200);
    expect(retryOk.body).toEqual({ ok: true, stopSession: false, released: false });
    expect(Object.keys(retryOk.body).sort()).toEqual(['ok', 'released', 'stopSession']);
    expect(computeA.closeForwardCalls).toBe(3);
    expect(computeA.tunnelOwner).toBeNull();
    expect(computeA.releaseCalls).toBe(1);
    expect(computeA.releasedSessions).toEqual(['card-B']);
    const afterSuccess = hA.getRun('run-B')!;
    expect(afterSuccess.status).toBe('stopped');
    expect(afterSuccess.session).toBeNull();
    expect(afterSuccess.metrics.message).toBe('已关闭本地隧道（云卡此前已释放）');
    expect(isTunnelClosePendingRun(afterSuccess)).toBe(false);

    // Idempotent repeat stop(false) does NOT invoke closePortForward again
    const idempotentStop = await hA.call('POST', '/stop', { body: { runId: 'run-B', stopSession: false } });
    expect(idempotentStop.status).toBe(200);
    expect(idempotentStop.body).toEqual({ ok: true, stopSession: false, released: false });
    expect(computeA.closeForwardCalls).toBe(3);
    expect(computeA.releaseCalls).toBe(1);

    // Path B: (3) Second stop(true) after tunnelClosePending ALSO closes tunnel with zero duplicate release
    let failB = true;
    const computeB = createOwnershipComputeProvider({
      onCloseForward: async () => { if (failB) throw new Error('busy-b'); },
    });
    computeB.tunnelOwner = 'card-B2';
    const hB = createHarness({
      computeProviders: [computeB.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => computeB.tunnelOwner !== null, probeAttempts: 1, probeDelayMs: 0 },
    });
    const sessB: ComputeSession = { id: 's-pending-B', name: 'card-B2', providerId: computeB.provider.id, hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running' };
    computeB.sessions.push(sessB);
    hB.ctx.runs.createRun({
      id: 'run-B2', pluginId: PLUGIN_ID, kind: 'comfyui', title: 'B2', status: 'running',
      providerId: computeB.provider.id, session: sessB, config: { localPort: 8188 },
      metrics: { localPort: 8188, forwardUrl: 'http://127.0.0.1:8188' }, autoStop: false,
    });
    expect((await hB.call('POST', '/stop', { body: { runId: 'run-B2', stopSession: true } })).status).toBe(502);
    expect(computeB.releaseCalls).toBe(1);
    failB = false;
    const retryTrueOk = await hB.call('POST', '/stop', { body: { runId: 'run-B2', stopSession: true } });
    expect(retryTrueOk.status).toBe(200);
    expect(retryTrueOk.body).toEqual({ ok: true, stopSession: true, released: false });
    expect(computeB.closeForwardCalls).toBe(2);
    expect(computeB.tunnelOwner).toBeNull();
    expect(computeB.releaseCalls).toBe(1);
    expect(computeB.releasedSessions).toEqual(['card-B2']);
    expect(hB.getRun('run-B2')?.status).toBe('stopped');
    expect(isTunnelClosePendingRun(hB.getRun('run-B2'))).toBe(false);

    // Path C: Ordinary failed && session:null run (without tunnelClosePending) never calls closePortForward;
    // and superseded tunnelClosePending B cannot close newer run C's tunnel on :8188
    const computeC = createOwnershipComputeProvider();
    computeC.tunnelOwner = 'card-C';
    const hC = createHarness({
      computeProviders: [computeC.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => computeC.tunnelOwner !== null, probeAttempts: 1, probeDelayMs: 0 },
    });
    hC.ctx.runs.createRun({
      id: 'ordinary-failed', pluginId: PLUGIN_ID, kind: 'comfyui', title: 'Failed', status: 'failed',
      providerId: computeC.provider.id, session: null, config: { localPort: 8190 },
      metrics: { localPort: 8190, message: 'acquire timeout' }, autoStop: false,
    });
    const stopOrdinary = await hC.call('POST', '/stop', { body: { runId: 'ordinary-failed', stopSession: false } });
    expect(stopOrdinary.status).toBe(200);
    expect(computeC.closeForwardCalls).toBe(0);

    hC.ctx.runs.createRun({
      id: 'pending-old-B', pluginId: PLUGIN_ID, kind: 'comfyui', title: 'Old B', status: 'failed',
      providerId: computeC.provider.id, session: null, config: { localPort: 8188 },
      metrics: { localPort: 8188, message: 'pending close', tunnelClosePending: true } as RunRecord['metrics'], autoStop: false,
    });
    const sessC: ComputeSession = { id: 's-C', name: 'card-C', providerId: computeC.provider.id, hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running' };
    computeC.sessions.push(sessC);
    hC.ctx.runs.createRun({
      id: 'newer-C', pluginId: PLUGIN_ID, kind: 'comfyui', title: 'New C', status: 'running',
      providerId: computeC.provider.id, session: sessC, config: { localPort: 8188 },
      metrics: { localPort: 8188, forwardUrl: 'http://127.0.0.1:8188' }, autoStop: false,
    });
    const stalePendingStop = await hC.call('POST', '/stop', { body: { runId: 'pending-old-B', stopSession: false } });
    expect(stalePendingStop.status).toBe(409);
    expect(stalePendingStop.body).toMatchObject({ ok: false, stale: true, runId: 'pending-old-B' });
    expect(computeC.closeForwardCalls).toBe(0);
    expect(computeC.tunnelOwner).toBe('card-C');
  });

  it('verifies frontend comfyActions/ComfyRunningPanel/useComfyState 0030 honesty: omits invalid runId, renders tunnelClosePending retry button without false retained-card copy, toasts truthful secondary 502/200, and keeps B green light intact on 400 invalidTarget', async () => {
    const [{ confirmComfyDrive, normalizeOptionalRunId, restartComfyService, stopComfyRun, syncComfyLoras }, { isTunnelClosePendingRun }] =
      await Promise.all([
        import('../src/ui/comfyActions.js'),
        import('../src/ui/comfyTypes.js'),
      ]);

    // 1. Action helpers NEVER send invalid/empty/null runId keys
    const capturedBodies: { url: string; body: Record<string, unknown> }[] = [];
    const stubHost: PluginClientHost = {
      apiBase: '',
      toast: () => {},
      pickDirectory: async () => null,
      pickFile: async () => null,
      openExternal: async () => {},
      navigate: () => {},
      subscribe: () => () => {},
      fetchJson: async <T = unknown>(url: string, init?: RequestInit): Promise<T> => {
        const parsed = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        capturedBodies.push({ url, body: parsed });
        return { ok: true, syncedCount: 1 } as unknown as T;
      },
    };
    const badUiIds: readonly unknown[] = [undefined, '', '   ', null, 123, ' run-B ', 'run-B\0'];
    for (const bad of badUiIds) {
      expect(normalizeOptionalRunId(bad)).toBeUndefined();
      await stopComfyRun(stubHost, PLUGIN_ID, bad as string | undefined, false);
      await restartComfyService(stubHost, PLUGIN_ID, bad as string | undefined);
      await confirmComfyDrive(stubHost, PLUGIN_ID, bad as string | undefined);
      await syncComfyLoras(stubHost, PLUGIN_ID, bad as string | undefined, ['a/b.safetensors']);
    }
    expect(capturedBodies.length).toBe(badUiIds.length * 4);
    for (const item of capturedBodies) {
      expect(Object.prototype.hasOwnProperty.call(item.body, 'runId')).toBe(false);
    }
    capturedBodies.length = 0;
    await stopComfyRun(stubHost, PLUGIN_ID, 'run-B', true);
    expect(capturedBodies[0]?.body).toEqual({ runId: 'run-B', stopSession: true });

    // 2. resolveStopFeedback & resolveRestartFeedback for 400 invalidTarget & tunnelClosePending
    expect(
      resolveStopFeedback(true, { ok: false, stale: true, invalidTarget: true, error: '无效的任务编号 runId，未影响当前运行中的任务' }, { status: 400 }),
    ).toMatchObject({ ok: false, stale: true, preserveReady: true, title: STALE_RUN_FEEDBACK_TITLE });
    expect(
      resolveRestartFeedback({ ok: false, stale: true, invalidTarget: true, error: '无效的任务编号 runId，未影响当前运行中的任务' }, { status: 400 }),
    ).toMatchObject({ ok: false, stale: true, preserveReady: true, title: STALE_RUN_FEEDBACK_TITLE });
    expect(
      resolveStopFeedback(false, { ok: true, stopSession: false, released: false }, { tunnelClosePending: true }),
    ).toEqual({ ok: true, title: '已关闭本地隧道（云卡此前已释放）' });
    const fbPending502 = resolveStopFeedback(
      false,
      { ok: false, stopSession: false, released: false, tunnelClosed: false, sessionPreserved: false, error: 'still-busy' },
      { status: 502, tunnelClosePending: true },
    );
    expect(fbPending502.ok).toBe(false);
    expect(fbPending502.title).toBe('本地隧道关闭失败（云卡此前已释放，可继续重试关闭隧道）');
    expect(fbPending502.title).not.toContain('云卡已保留');

    // 3. ComfyRunningPanel rendering for tunnelClosePending state: honest retry button, zero false retained/restart copy, mutual exclusion on busy/restarting
    const pendingRun: RunRecord = {
      id: 'comfy-pending-ui-1',
      pluginId: PLUGIN_ID,
      kind: 'comfyui',
      title: 'ComfyUI (L4 · :8188)',
      status: 'failed',
      providerId: 'mock-ownership-compute',
      session: null,
      config: { hardware: 'L4', presetId: 'standard-image', localPort: 8188 },
      metrics: {
        localPort: 8188,
        message: '已释放云卡，但关闭本地隧道失败（请检查本地端口 :8188）：busy',
        tunnelClosePending: true,
      } as RunRecord['metrics'],
      autoStop: false,
      logOffset: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: null,
    };
    expect(isTunnelClosePendingRun(pendingRun)).toBe(true);

    const stopInvocations: boolean[] = [];
    const renderPendingPanel = (overrides: Partial<ComfyRunningPanelProps> = {}) => {
      const rt = reactHookHarness.createRuntime();
      const props: ComfyRunningPanelProps = {
        run: pendingRun,
        meta: null,
        logs: [],
        readyUrl: null,
        recentTrainedLoras: [],
        dismissedBanner: true,
        onDismissBanner: () => {},
        onOpenExternal: () => {},
        onSyncLoras: async () => true,
        onRestartService: async () => {},
        onStop: async (stopSess) => { stopInvocations.push(stopSess); },
        onConfirmDrive: async () => {},
        onLaunchDesktop: async () => {},
        onRetry: () => {},
        onBackToLauncher: () => {},
        busy: false,
        restarting: false,
        syncing: false,
        confirmingDrive: false,
        launchingDesktop: false,
        ...overrides,
      };
      const tree = reactHookHarness.render(rt, () => ComfyRunningPanel(props));
      const text = extractElementText(tree);
      const all = collectReactElements(tree);
      const buttons = all.filter((el) => el.type === Button);
      const modalEl = all.find((el) => el.type === ComfySyncStopModals);
      reactHookHarness.unmount(rt);
      return { text, buttons, modalEl };
    };

    const idlePending = renderPendingPanel();
    expect(idlePending.text).toContain('云卡已释放，但本地隧道关闭失败，请点击「重试关闭隧道」清理本地端口（不会重复扣费或重复释放）');
    expect(idlePending.text).toContain('重试关闭隧道');
    expect(idlePending.text).not.toContain('云端实例');
    expect(idlePending.text).not.toContain('已保留');
    expect(idlePending.text).not.toContain('热重启恢复');
    expect(idlePending.modalEl?.props?.stopModalOpen).toBe(false);
    expect(idlePending.modalEl?.props?.tunnelClosePending).toBe(true);

    const retryTunnelBtn = idlePending.buttons.find((el) => extractElementText(el).trim() === '重试关闭隧道');
    expect(retryTunnelBtn).toBeTruthy();
    expect(Boolean(retryTunnelBtn?.props?.disabled)).toBe(false);
    const onRetryClick = retryTunnelBtn?.props?.onClick as (() => void) | undefined;
    onRetryClick?.();
    expect(stopInvocations).toEqual([false]);

    // Mutual exclusion while busy=true or restarting=true
    const busyPending = renderPendingPanel({ busy: true });
    expect(Boolean(busyPending.buttons.find((el) => extractElementText(el).trim() === '重试关闭隧道')?.props?.disabled)).toBe(true);
    const restartingPending = renderPendingPanel({ restarting: true });
    expect(Boolean(restartingPending.buttons.find((el) => extractElementText(el).trim() === '重试关闭隧道')?.props?.disabled)).toBe(true);

    // 4. End-to-end useComfyState: 400 invalidTarget keeps B green light intact; tunnelClosePending 502 -> 502 -> 200 toasts truthfully
    let closeShouldFail = false;
    let injectInvalidTarget400 = false;
    const compute = createOwnershipComputeProvider({
      onCloseForward: async () => {
        if (closeShouldFail) throw new Error('local-port-8188-busy');
      },
    });
    const h = createHarness({
      computeProviders: [compute.provider],
      deps: { isPortOccupied: async () => false, probeLocal: async () => true, probeAttempts: 1, probeDelayMs: 0 },
    });
    const bridge = createApiErrorClientHostBridge(h, {
      interceptRoute: async (method, relPath, _body, proceed) => {
        if (injectInvalidTarget400 && method === 'POST' && (relPath === '/stop' || relPath === '/restart-service')) {
          return {
            status: 400,
            body: { ok: false, stale: true, invalidTarget: true, error: '无效的任务编号 runId，未影响当前运行中的任务' },
          };
        }
        return proceed();
      },
    });
    const ui = mountComfyHook(bridge.host);
    await ui.flush();

    ui.render().setHardware('L4');
    ui.render().setLocalPort('8188');
    ui.render().handleStart([]);
    await ui.flush();
    const runBId = ui.render().activeRun!.id;
    await h.waitForRun(runBId, (r) => r.status === 'running');
    await ui.flush();
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    // Explicit invalid runId intercepted client-side + server-returned 400 invalidTarget MUST NOT extinguish B green light
    bridge.toasts.length = 0;
    const httpCountBeforeInvalid = bridge.httpCalls.length;
    await ui.render().handleStop(true, '');
    await ui.render().handleStop(false, '   ');
    await ui.render().handleRestartService('');
    await ui.flush();
    expect(bridge.httpCalls.length).toBe(httpCountBeforeInvalid);
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');

    injectInvalidTarget400 = true;
    await ui.render().handleStop(true, runBId);
    await ui.render().handleRestartService(runBId);
    injectInvalidTarget400 = false;
    await ui.flush();
    expect(ui.render().activeRun?.id).toBe(runBId);
    expect(ui.render().activeRun?.status).toBe('running');
    expect(ui.render().readyUrl).toBe('http://127.0.0.1:8188');
    expect(compute.releaseCalls).toBe(0);
    expect(bridge.toasts.every((t) => t.level === 'warning' && t.title === STALE_RUN_FEEDBACK_TITLE)).toBe(true);

    // Trigger stop(true) with closePortForward throwing -> tunnelClosePending state
    bridge.toasts.length = 0;
    closeShouldFail = true;
    await ui.render().handleStop(true);
    await ui.flush();
    expect(compute.releaseCalls).toBe(1);
    expect(isTunnelClosePendingRun(ui.render().activeRun)).toBe(true);
    expect(ui.render().readyUrl).toBeNull();
    expect(bridge.toasts.some((t) => t.level === 'error' && t.title === '云卡已释放，但本地隧道关闭失败')).toBe(true);

    // Retry stop(false) while still failing -> truthful error toast without '云卡已保留'
    bridge.toasts.length = 0;
    await ui.render().handleStop(false);
    await ui.flush();
    expect(compute.releaseCalls).toBe(1);
    expect(isTunnelClosePendingRun(ui.render().activeRun)).toBe(true);
    expect(bridge.toasts.some((t) => t.level === 'error' && t.title === '本地隧道关闭失败（云卡此前已释放，可继续重试关闭隧道）')).toBe(true);
    expect(bridge.toasts.some((t) => t.title.includes('云卡已保留'))).toBe(false);

    // Retry stop(false) succeeds -> truthful info toast '已关闭本地隧道（云卡此前已释放）', zero duplicate release, returns to launcher
    bridge.toasts.length = 0;
    closeShouldFail = false;
    await ui.render().handleStop(false);
    await ui.flush();
    expect(compute.releaseCalls).toBe(1);
    expect(compute.tunnelOwner).toBeNull();
    expect(ui.render().activeRun?.status).toBe('stopped');
    expect(isTunnelClosePendingRun(ui.render().activeRun)).toBe(false);
    expect(ui.render().showRunningPanel).toBe(false);
    expect(bridge.toasts.some((t) => t.level === 'info' && t.title === '已关闭本地隧道（云卡此前已释放）')).toBe(true);
    expect(bridge.toasts.some((t) => t.title.includes('保留云卡') || t.title.includes('关闭并停卡'))).toBe(false);
    ui.unmount();
  });
});
