import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type {
  CapabilityRegistry,
  ComputeProvider,
  ComputeSession,
  ExecOptions,
  ExecResult,
  PluginContext,
  PluginHttpRequest,
  PluginHttpResponse,
  PluginManifest,
  PluginRouteDefinition,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  ScopedEventBus,
  TrainingEngine,
} from '@stelaxis/plugin-sdk';
import { monitorRemoteAndFinish, type ActiveRunControl } from '../src/monitor.js';
import { finishCancelledRun } from '../src/monitorFinish.js';
import {
  isProtectedGpu,
  shouldAutoStopAfterFinish,
  shouldReleaseOnPrelaunchFailure,
  type AutoStopDecisionInput,
} from '../src/policy.js';
import { createCancelTrainingInternal, registerInterventionRoutes } from '../src/runIntervention.js';
import { createG4GuardedProvider, evaluateCatchSessionRelease, resolveMonitorSession } from '../src/sessionReleaseGuard.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(THIS_DIR, '../src');

interface MockRuntimeHarness {
  ctx: PluginContext;
  provider: ComputeProvider;
  engine: TrainingEngine;
  routes: Map<string, PluginRouteDefinition>;
  execCalls: Array<{ session: ComputeSession; script: string; opts?: ExecOptions }>;
  releasedSessions: ComputeSession[];
  getRun: (id: string) => RunRecord | null;
  waitUntilPollStarted: () => Promise<void>;
}

function createMockRuntimeHarness(opts: {
  gracefulStopResult?: ExecResult;
  holdPollUntilAbort?: boolean;
} = {}): MockRuntimeHarness {
  const runMap = new Map<string, RunRecord>();
  const logs = new Map<string, RunEventRecord[]>();
  const routes = new Map<string, PluginRouteDefinition>();
  const execCalls: Array<{ session: ComputeSession; script: string; opts?: ExecOptions }> = [];
  const releasedSessions: ComputeSession[] = [];
  let pollStartedResolve: (() => void) | null = null;
  const pollStartedPromise = new Promise<void>((resolve) => {
    pollStartedResolve = resolve;
  });

  const provider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Mock Compute',
    getOverview: async () => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      accounts: [],
      sessions: [],
      forwards: [],
    }),
    acquire: async () => {
      throw new Error('acquire should not be called in policy guard tests');
    },
    release: async (session) => {
      releasedSessions.push(session);
    },
    extend: async () => ({ ok: true }),
    exec: async (session, script, execOpts): Promise<ExecResult> => {
      execCalls.push({ session, script, opts: execOpts });
      if (script.includes('STELAXIS_POLL:')) {
        pollStartedResolve?.();
        pollStartedResolve = null;
        if (opts.holdPollUntilAbort) {
          await new Promise<void>((resolve) => {
            if (execOpts?.signal?.aborted) {
              resolve();
              return;
            }
            execOpts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { ok: false, exitCode: null, stdout: '', stderr: '', error: 'aborted' };
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: `STELAXIS_POLL:${JSON.stringify({ offset: 0, size: 0, alive: false, rc: 0, chunk: '', partial: false })}`,
          stderr: '',
        };
      }
      if (script.includes('kill -TERM')) {
        if (execOpts?.ignoreCancel !== true || execOpts?.signal?.aborted) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'cancel gate rejected kill -TERM', error: 'cancelled' };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (script.includes('STELAXIS_GRACEFUL_STOP')) {
        if (execOpts?.ignoreCancel !== true || execOpts?.signal?.aborted) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'cancel gate rejected graceful stop', error: 'cancelled' };
        }
        return opts.gracefulStopResult ?? { ok: true, exitCode: 0, stdout: 'STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully', stderr: '' };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    uploadFile: async () => undefined,
    downloadFile: async () => undefined,
    openPortForward: async () => {
      throw new Error('unused');
    },
    closePortForward: async () => undefined,
  };

  const engine: TrainingEngine = {
    id: 'mock.engine',
    displayName: 'Mock Engine',
    description: 'Offline mock engine for policy guard tests',
    getVersionInfo: async () => ({ pinnedRef: 'v1', mode: 'pinned' }),
    listRecipes: async () => [],
    importRecipe: async (recipe) => recipe,
    buildInstallScript: () => 'echo install',
    buildJobFiles: () => [],
    buildLaunchScript: () => 'echo start',
    parseLogLine: () => null,
    parseTelemetryLine: () => null,
    buildGracefulStopScript: () => 'echo STELAXIS_GRACEFUL_STOP && kill -USR1 123',
  };

  const registry: CapabilityRegistry = {
    registerComputeProvider: () => ({ dispose: () => undefined }),
    getComputeProvider: (id) => (!id || id === provider.id ? provider : null),
    listComputeProviders: () => [provider],
    registerTrainingEngine: () => ({ dispose: () => undefined }),
    getTrainingEngine: (id) => (id === engine.id ? engine : null),
    listTrainingEngines: () => [engine],
    registerDatasetProvider: () => ({ dispose: () => undefined }),
    getDatasetProvider: () => null,
    listDatasetProviders: () => [],
    registerStorageProvider: () => ({ dispose: () => undefined }),
    getStorageProvider: () => null,
    listStorageProviders: () => [],
    registerWorkflowPort: () => ({ dispose: () => undefined }),
    getWorkflowPort: () => null,
    listWorkflowPorts: () => [],
  };

  const events: ScopedEventBus = {
    emit: () => undefined,
    on: () => ({ dispose: () => undefined }),
  };

  const runs: RunOrchestratorPort = {
    createRun(input) {
      const now = Date.now();
      const rec: RunRecord = { ...structuredClone(input), logOffset: 0, startedAt: now, updatedAt: now, finishedAt: null };
      runMap.set(rec.id, rec);
      logs.set(rec.id, []);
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
      const updated: RunRecord = {
        ...existing,
        status: patch.status ?? existing.status,
        session: patch.session !== undefined ? structuredClone(patch.session) : existing.session,
        remoteRunDir: patch.remoteRunDir !== undefined ? patch.remoteRunDir : existing.remoteRunDir,
        logOffset: patch.logOffset !== undefined ? patch.logOffset : existing.logOffset,
        config: patch.config ? { ...existing.config, ...structuredClone(patch.config) } : existing.config,
        metrics: patch.metrics ? { ...existing.metrics, ...structuredClone(patch.metrics) } : existing.metrics,
        updatedAt: Date.now(),
        finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : existing.finishedAt,
      };
      runMap.set(id, updated);
      return structuredClone(updated);
    },
    appendLog(runId, level, message, metric) {
      const list = logs.get(runId) ?? [];
      const entry: RunEventRecord = {
        id: list.length + 1,
        runId,
        seq: list.length + 1,
        level,
        message,
        step: metric?.step ?? null,
        loss: metric?.loss ?? null,
        createdAt: Date.now(),
      };
      list.push(entry);
      logs.set(runId, list);
      return structuredClone(entry);
    },
    listLogs: (runId) => (logs.get(runId) ?? []).map((e) => structuredClone(e)),
    acquireGlobalGrabLock: () => ({ dispose: () => undefined }),
    registerReattachHandler: () => ({ dispose: () => undefined }),
  };

  const manifest: PluginManifest = {
    id: 'stelaxis.trainer-studio',
    name: 'Trainer Studio',
    version: '2.0.0',
    description: 'test',
    apiVersion: '2',
    category: 'workload',
    entry: { server: 'dist/server.mjs' },
    contributes: { navItems: [], topbarWidget: false, settings: [] },
    permissions: [],
  };

  const ctx: PluginContext = {
    pluginId: manifest.id,
    manifest,
    rootDir: path.resolve(THIS_DIR, '..'),
    dataDir: os.tmpdir(),
    appDataRoot: os.tmpdir(),
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    events,
    settings: {
      getAll: () => ({}),
      get: <T = unknown>(_k: string, fb?: T): T => fb as T,
      set: () => undefined,
      getCore: <T = unknown>(_k: string, fb?: T): T => fb as T,
    },
    registry,
    runs,
    subscriptions: [],
    registerRoute(route) {
      routes.set(`${route.method} ${route.path}`, route);
      return { dispose: () => { routes.delete(`${route.method} ${route.path}`); } };
    },
    registerInterval: () => ({ dispose: () => undefined }),
    registerDiagnostic: () => ({ dispose: () => undefined }),
  };

  return {
    ctx,
    provider,
    engine,
    routes,
    execCalls,
    releasedSessions,
    getRun: (id) => runs.getRun(id),
    waitUntilPollStarted: () => pollStartedPromise,
  };
}

function makeSession(overrides: Partial<ComputeSession> = {}): ComputeSession {
  return {
    id: 'sess-1',
    name: 'gpu-1',
    providerId: 'mock.compute',
    hardware: 'L4',
    status: 'running',
    reused: false,
    ...overrides,
  };
}

function makeRunRecord(ctx: PluginContext, session: ComputeSession, autoStop = true): RunRecord {
  return ctx.runs.createRun({
    id: `run-${session.name}`,
    pluginId: 'stelaxis.trainer-studio',
    providerId: 'mock.compute',
    engineId: 'mock.engine',
    kind: 'train',
    title: 'policy-guard-test',
    status: 'running',
    autoStop,
    session,
    remoteRunDir: '/content/runs/policy-guard',
    config: { hardware: session.hardware, reuseSession: session.reused ? session.name : '' },
    metrics: { step: 50, totalSteps: 100 },
  });
}

describe('P15 policy guard: shouldAutoStopAfterFinish truth table, fail-closed gates & protected GPUs', () => {
  it('evaluates full 16-row boolean truth table in P15 strict mode (only autoStop && !reused && deliveryVerified && archivedAllRequiredTargets)', () => {
    for (const autoStop of [false, true]) {
      for (const reused of [false, true]) {
        for (const deliveryVerified of [false, true]) {
          for (const archivedAllRequiredTargets of [false, true]) {
            const expected = autoStop && !reused && deliveryVerified && archivedAllRequiredTargets;
            const actual = shouldAutoStopAfterFinish({
              autoStop,
              reused,
              downloadedLocal: true,
              syncedDrive: true,
              cancelledByUser: false,
              stopSessionOnCancel: false,
              hardware: 'L4',
              deliveryVerified,
              archivedAllRequiredTargets,
            });
            expect(
              actual,
              `autoStop=${autoStop} reused=${reused} deliveryVerified=${deliveryVerified} archivedAll=${archivedAllRequiredTargets}`,
            ).toBe(expected);
          }
        }
      }
    }
  });

  it('retains managed sessions on failed preflight and separates manual stop from delivery', () => {
    const base = { autoStop:true, reused:false, cancelledByUser:false, stopSessionOnCancel:false, hardware:'L4' };
    const receipts = { ...base, deliveryVerified:true, archivedAllRequiredTargets:true };
    expect(shouldAutoStopAfterFinish({ ...receipts, cancelledByUser:true, stopSessionOnCancel:true })).toBe(false);
    for (const hardware of [undefined, '', 'UNKNOWN', 'G4']) {
      expect(shouldAutoStopAfterFinish({ ...receipts, hardware })).toBe(false);
    }
    for (const reused of [false, true]) {
      const request = { ...base, trainingLaunched:false, reused };
      expect(shouldReleaseOnPrelaunchFailure(request)).toBe(false);
      expect(shouldReleaseOnPrelaunchFailure({ ...request, cancelledByUser:true, stopSessionOnCancel:true })).toBe(!reused);
      expect(evaluateCatchSessionRelease({
        ...request, session:makeSession({ hardware:'L4', reused }), foreignOrUnverifiedSession:false,
      }).shouldRelease).toBe(false);
    }
  });

  it('blocks auto-stop fail-closed on SHA-256 verification failure, last required target archive failure, or partial/undefined P15 gates', () => {
    const base: AutoStopDecisionInput = {
      autoStop: true,
      reused: false,
      downloadedLocal: true,
      syncedDrive: true,
      cancelledByUser: false,
      stopSessionOnCancel: false,
      hardware: 'L4',
    };

    // SHA-256 verification failed -> MUST NOT auto-stop even though local/drive flags look true
    expect(shouldAutoStopAfterFinish({ ...base, deliveryVerified: false, archivedAllRequiredTargets: true })).toBe(false);

    // Last required archive target failed (e.g., comfyLoraDir / cloudDriveSubdir / Drive flush failed) -> MUST NOT auto-stop
    expect(shouldAutoStopAfterFinish({ ...base, deliveryVerified: true, archivedAllRequiredTargets: false })).toBe(false);

    // Both failed -> MUST NOT auto-stop
    expect(shouldAutoStopAfterFinish({ ...base, deliveryVerified: false, archivedAllRequiredTargets: false })).toBe(false);

    // Explicit partial or undefined P15 gate fields -> MUST fail-closed (false)
    expect(shouldAutoStopAfterFinish({ ...base, deliveryVerified: true })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...base, archivedAllRequiredTargets: true })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...base, deliveryVerified: true, archivedAllRequiredTargets: undefined })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...base, deliveryVerified: undefined, archivedAllRequiredTargets: true })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...base, deliveryVerified: undefined, archivedAllRequiredTargets: undefined })).toBe(false);

    // Both strictly true -> safe to auto-stop (even without legacy downloadedLocal/syncedDrive flags)
    expect(
      shouldAutoStopAfterFinish({
        autoStop: true,
        reused: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        hardware: 'L4',
        deliveryVerified: true,
        archivedAllRequiredTargets: true,
      }),
    ).toBe(true);
  });

  it('blocks legacy transfer flags without both verified delivery receipts', () => {
    const legacyBase: AutoStopDecisionInput = {
      autoStop: true,
      reused: false,
      downloadedLocal: false,
      syncedDrive: false,
      cancelledByUser: false,
      stopSessionOnCancel: false,
      hardware: 'L4',
    };

    expect(shouldAutoStopAfterFinish(legacyBase)).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...legacyBase, downloadedLocal: true })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...legacyBase, syncedDrive: true })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...legacyBase, downloadedLocal: true, autoStop: false })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...legacyBase, downloadedLocal: true, reused: true })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...legacyBase, cancelledByUser: true, stopSessionOnCancel: false })).toBe(false);
    expect(shouldAutoStopAfterFinish({ ...legacyBase, reused: true, cancelledByUser: true, stopSessionOnCancel: true })).toBe(false);
  });

  it('never authorizes auto-stop or pre-launch release for G4 / RTX PRO 6000 under every flag combination', () => {
    const protectedCases: Array<{ label: string; hardware?: string; gpuName?: string }> = [
      { label: 'G4 upper', hardware: 'G4' },
      { label: 'g4 lower', hardware: 'g4' },
      { label: 'G4 token', hardware: 'colab_g4_pro' },
      { label: 'RTX PRO 6000 in hardware', hardware: 'NVIDIA RTX PRO 6000' },
      { label: 'RTX PRO 6000 in gpuName', hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell' },
      { label: 'RTX-PRO-6000 hyphen', hardware: 'L4', gpuName: 'rtx-pro-6000' },
      { label: 'rtx_pro_6000 underscore', hardware: 'T4', gpuName: 'rtx_pro_6000_workstation' },
    ];

    for (const c of protectedCases) {
      expect(isProtectedGpu(c.hardware, c.gpuName), c.label).toBe(true);
      expect(
        shouldAutoStopAfterFinish({
          autoStop: true,
          reused: false,
          downloadedLocal: true,
          syncedDrive: true,
          deliveryVerified: true,
          archivedAllRequiredTargets: true,
          cancelledByUser: false,
          stopSessionOnCancel: false,
          hardware: c.hardware,
          gpuName: c.gpuName,
        }),
        `strict finish: ${c.label}`,
      ).toBe(false);
      expect(
        shouldAutoStopAfterFinish({
          autoStop: true,
          reused: false,
          downloadedLocal: true,
          syncedDrive: true,
          cancelledByUser: true,
          stopSessionOnCancel: true,
          hardware: c.hardware,
          gpuName: c.gpuName,
        }),
        `cancel stopSession: ${c.label}`,
      ).toBe(false);
      expect(
        shouldReleaseOnPrelaunchFailure({
          autoStop: true,
          reused: false,
          trainingLaunched: false,
          cancelledByUser: false,
          stopSessionOnCancel: false,
          hardware: c.hardware,
          gpuName: c.gpuName,
        }),
        `prelaunch fail: ${c.label}`,
      ).toBe(false);
      expect(
        shouldReleaseOnPrelaunchFailure({
          autoStop: true,
          reused: false,
          trainingLaunched: false,
          cancelledByUser: true,
          stopSessionOnCancel: true,
          hardware: c.hardware,
          gpuName: c.gpuName,
        }),
        `prelaunch cancel: ${c.label}`,
      ).toBe(false);
    }

    // Non-protected GPUs must not false-positive
    for (const [hw, name] of [
      ['L4', 'NVIDIA L4'],
      ['T4', 'Tesla T4'],
      ['A100', 'NVIDIA A100-SXM4-40GB'],
      ['H100', 'NVIDIA H100 80GB'],
      ['G40', 'Custom G40'],
      ['L4', 'NVIDIA RTX 4090'],
      ['', ''],
    ] as const) {
      expect(isProtectedGpu(hw, name), `${hw}/${name}`).toBe(false);
    }
  });
});

describe('P15 runtime guard: G4 / RTX PRO 6000 / reused zero-release & ignoreCancel: true invariants', () => {
  it('enforces kill -TERM with ignoreCancel: true and zero release on G4, RTX PRO 6000, and reused sessions', async () => {
    const scenarios = [
      { label: 'G4 force cancel stopSession=true', session: makeSession({ name: 'g4-1', hardware: 'G4' }), stopSession: true, expectRelease: 0, expectProtected: true, reason: 'protected_gpu' as const },
      { label: 'RTX PRO 6000 force cancel stopSession=true', session: makeSession({ name: 'rtx-1', hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell' }), stopSession: true, expectRelease: 0, expectProtected: true, reason: 'protected_gpu' as const },
      { label: 'reused L4 force cancel stopSession=true', session: makeSession({ name: 'reused-1', hardware: 'L4', reused: true }), stopSession: true, expectRelease: 0, expectProtected: true, reason: 'reused_session' as const },
      { label: 'fresh L4 force cancel stopSession=false', session: makeSession({ name: 'l4-keep', hardware: 'L4', reused: false }), stopSession: false, expectRelease: 0, expectProtected: false, reason: undefined },
      { label: 'fresh L4 force cancel stopSession=true', session: makeSession({ name: 'l4-stop', hardware: 'L4', reused: false }), stopSession: true, expectRelease: 1, expectProtected: false, reason: undefined },
    ];

    for (const sc of scenarios) {
      const h = createMockRuntimeHarness({ holdPollUntilAbort: true });
      const run = makeRunRecord(h.ctx, sc.session, true);
      const ctrl: ActiveRunControl = {
        runId: run.id,
        abort: new AbortController(),
        cancelled: false,
        stopSessionRequested: false,
        provider: h.provider,
        engine: h.engine,
        session: sc.session,
        remoteRunDir: '/content/runs/policy-guard',
        remoteOutputDir: '/content/runs/policy-guard/output',
        localOutputDir: path.join(os.tmpdir(), 'unused-policy-out'),
      };
      const controls = new Map<string, ActiveRunControl>([[run.id, ctrl]]);
      const cancelInternal = createCancelTrainingInternal(h.ctx, controls);

      const monitorPromise = monitorRemoteAndFinish({
        ctx: h.ctx,
        run,
        ctrl,
        provider: h.provider,
        engine: h.engine,
        session: sc.session,
        remoteRunDir: '/content/runs/policy-guard',
        remoteOutputDir: '/content/runs/policy-guard/output',
        useDrive: false,
        localOutputDir: path.join(os.tmpdir(), 'unused-policy-out'),
        pollIntervalMs: 50,
      });

      await h.waitUntilPollStarted();
      const cancelRes = cancelInternal(run.id, { stopSession: sc.stopSession });
      expect(cancelRes.ok, sc.label).toBe(true);
      if (cancelRes.ok) {
        expect(cancelRes.sessionProtected, sc.label).toBe(sc.expectProtected);
        expect(cancelRes.protectedReason, sc.label).toBe(sc.reason);
      }

      await monitorPromise;
      const killCall = h.execCalls.find((c) => c.script.includes('kill -TERM'));
      expect(killCall, `kill -TERM call missing: ${sc.label}`).toBeDefined();
      expect(killCall?.opts?.ignoreCancel, `ignoreCancel must be true: ${sc.label}`).toBe(true);
      expect(killCall?.opts?.signal, `kill -TERM must not pass aborted signal: ${sc.label}`).toBeUndefined();
      expect(h.releasedSessions.length, `releaseCalls mismatch: ${sc.label}`).toBe(sc.expectRelease);

      const finalRun = h.getRun(run.id);
      expect(finalRun?.status, sc.label).toBe('stopped');
      expect(finalRun?.metrics.autoStopped, sc.label).toBe(sc.expectRelease === 1);
    }
  });

  it('enforces graceful-stop ignoreCancel: true on both normal exit and forced_kill timeout with zero release', async () => {
    for (const mode of ['ok', 'forced_kill'] as const) {
      const h = createMockRuntimeHarness({
        gracefulStopResult:
          mode === 'ok'
            ? { ok: true, exitCode: 0, stdout: 'STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully', stderr: '' }
            : { ok: false, exitCode: 124, stdout: 'STELAXIS_GRACEFUL_STOP_STATUS=forced_kill', stderr: 'timeout' },
      });
      const session = makeSession({ name: `gs-${mode}`, hardware: 'L4' });
      const run = makeRunRecord(h.ctx, session, true);
      const ctrl: ActiveRunControl = {
        runId: run.id,
        abort: new AbortController(),
        cancelled: false,
        stopSessionRequested: false,
        provider: h.provider,
        engine: h.engine,
        session,
        remoteRunDir: '/content/runs/policy-guard',
        remoteOutputDir: '/content/runs/policy-guard/output',
      };
      const controls = new Map<string, ActiveRunControl>([[run.id, ctrl]]);
      registerInterventionRoutes(h.ctx, controls);

      const route = h.routes.get('POST /runs/:id/graceful-stop');
      expect(route).toBeDefined();
      const req: PluginHttpRequest = {
        method: 'POST',
        path: `/runs/${run.id}/graceful-stop`,
        params: { id: run.id },
        query: {},
        headers: {},
        body: {},
        signal: new AbortController().signal,
      };
      const res: PluginHttpResponse = await route!.handler(req);

      const gsCall = h.execCalls.find((c) => c.script.includes('STELAXIS_GRACEFUL_STOP'));
      expect(gsCall, mode).toBeDefined();
      expect(gsCall?.opts?.ignoreCancel, `graceful-stop ignoreCancel: ${mode}`).toBe(true);
      expect(gsCall?.opts?.signal, `graceful-stop must not pass signal: ${mode}`).toBeUndefined();
      expect(h.releasedSessions.length, `graceful-stop must not release GPU directly: ${mode}`).toBe(0);

      if (mode === 'ok') {
        expect(res.status).toBe(200);
        expect(ctrl.gracefulStopOutcome).toBe('exited_gracefully');
      } else {
        expect(res.status).toBe(504);
        expect(ctrl.gracefulStopOutcome).toBe('forced_kill');
        expect(h.getRun(run.id)?.status).toBe('failed');
        expect(h.getRun(run.id)?.metrics.autoStopped).toBe(false);
      }
    }
  });

  it('maintains defense-in-depth zero release in finishCancelledRun, evaluateCatchSessionRelease, and createG4GuardedProvider', async () => {
    const protectedSessions = [
      makeSession({ name: 'g4-direct', hardware: 'G4', reused: false }),
      makeSession({ name: 'rtx-direct', hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000', reused: false }),
      makeSession({ name: 'reused-direct', hardware: 'L4', reused: true }),
    ];

    for (const session of protectedSessions) {
      const h = createMockRuntimeHarness();
      const run = makeRunRecord(h.ctx, session, true);
      const ctrl: ActiveRunControl = {
        runId: run.id,
        abort: new AbortController(),
        cancelled: true,
        stopSessionRequested: true,
      };
      await finishCancelledRun({
        ctx: h.ctx,
        run,
        ctrl,
        provider: h.provider,
        session,
        remoteOutputDir: '/content/runs/policy-guard/output',
        useDrive: false,
        localOutputDir: path.join(os.tmpdir(), 'unused-policy-out'),
      });
      expect(h.releasedSessions.length, `finishCancelledRun must block ${session.name}`).toBe(0);
      expect(h.getRun(run.id)?.metrics.autoStopped, session.name).toBe(false);
    }

    // evaluateCatchSessionRelease: G4, RTX PRO 6000, reused, foreign session -> all blocked
    expect(
      evaluateCatchSessionRelease({
        session: makeSession({ hardware: 'G4' }),
        foreignOrUnverifiedSession: false,
        cancelledByUser: true,
        stopSessionOnCancel: true,
        autoStop: true,
        trainingLaunched: false,
      }),
    ).toMatchObject({ shouldRelease: false, blockedByG4Guard: true });

    expect(
      evaluateCatchSessionRelease({
        session: makeSession({ hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000 Blackwell' }),
        foreignOrUnverifiedSession: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        autoStop: true,
        trainingLaunched: false,
      }),
    ).toMatchObject({ shouldRelease: false, blockedByG4Guard: true });

    expect(
      evaluateCatchSessionRelease({
        session: makeSession({ hardware: 'L4', reused: true }),
        foreignOrUnverifiedSession: false,
        cancelledByUser: false,
        stopSessionOnCancel: false,
        autoStop: true,
        trainingLaunched: false,
      }),
    ).toMatchObject({ shouldRelease: false, blockedByG4Guard: false });

    // createG4GuardedProvider: hard-blocks release() at provider proxy layer
    const h = createMockRuntimeHarness();
    const blocked: string[] = [];
    const g4Sess = makeSession({ name: 'g4-proxy', hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000' });
    const guarded = createG4GuardedProvider(h.provider, { session: g4Sess }, (_s, label) => {
      blocked.push(label);
    });
    await expect(guarded.release(g4Sess)).rejects.toThrow(/G4 保护/);
    expect(h.releasedSessions.length).toBe(0);
    expect(blocked).toEqual(['NVIDIA RTX PRO 6000']);
  });

  it('retains a saved G4 guard when an overview and the release target both say L4', async () => {
    const h = createMockRuntimeHarness();
    const session = makeSession();
    for (const saved of [makeSession({ hardware: 'G4' }), makeSession({ gpuName: 'NVIDIA RTX PRO 6000' })]) {
      const wrapped = createG4GuardedProvider(h.provider, { session, fallbackSession: saved });
      await expect(wrapped.release(session)).rejects.toThrow(/G4 保护/);
    }
    expect(h.releasedSessions).toHaveLength(0);
    const ordinary = createG4GuardedProvider(h.provider, { session, fallbackSession: session });
    await ordinary.release(session);
    expect(h.releasedSessions).toHaveLength(1);
  });

  it('requires unique matching identity for old monitors and preserves reuse on either side', () => {
    const saved = makeSession({ accountId: 'sample', endpoint: 'local-only', startedAt: 't1' });
    const attach = (patch: Partial<ComputeSession>) => resolveMonitorSession(saved, [{ ...saved, ...patch }]);
    for (const field of ['accountId', 'endpoint', 'startedAt', 'id', 'providerId', 'hardware']) {
      expect(() => attach({ [field]: 'changed' })).toThrow(/未接管/);
    }
    expect(() => resolveMonitorSession(saved, [saved, saved])).toThrow(/未接管/);
    expect(() => attach({ status: 'stopped' })).toThrow(/未接管/);
    expect(attach({ reused: true }).reused).toBe(true);
    expect(resolveMonitorSession({ ...saved, reused: true }, [saved]).reused).toBe(true);
    expect(attach({ unmanaged: true }).unmanaged).toBe(true);
    expect(resolveMonitorSession({ ...saved, unmanaged: true }, [saved]).unmanaged).toBe(true);
    expect(resolveMonitorSession(makeSession(), [saved]).unmanaged).toBe(true);
    expect(attach({})).toMatchObject({ reused: false, unmanaged: false });
  });

  it('keeps ignoreCancel: true present on kill -TERM in monitor.ts and graceful-stop in runIntervention.ts', () => {
    const monitorSrc = fs.readFileSync(path.join(SRC_DIR, 'monitor.ts'), 'utf8');
    const interventionSrc = fs.readFileSync(path.join(SRC_DIR, 'runIntervention.ts'), 'utf8');

    expect(monitorSrc).toContain('kill -TERM');
    expect(monitorSrc).toMatch(/buildForceKillScript\([^)]*\)[^;\n]*ignoreCancel:\s*true/);
    expect(interventionSrc).toContain('buildGracefulStopScript');
    expect(interventionSrc).toMatch(/provider\.exec\(\s*session,\s*script,\s*\{[^}]*ignoreCancel:\s*true[^}]*\}\s*\)/);
  });
});
