import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeProvider, ComputeSession, RunRecord, RunStatus } from '@stelaxis/plugin-sdk';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';
import {
  createQuitGuardController,
  type AggregatedSessionsResponse,
  type CoreHealthResponse,
  type QuitGuardState,
} from '../../web/src/components/quitGuardCheck.js';

const HOST_HEADER = { host: '127.0.0.1:8675' };
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createIsolatedServer(): Promise<StelaxisServerContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p01-health-'));
  tmpDirs.push(dir);
  const dataDir = path.join(dir, 'data');
  const builtinPluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(builtinPluginsDir, { recursive: true });
  return createStelaxisServer({
    rootDir: dir,
    dataDir,
    builtinPluginsDir,
    userPluginsDir: path.join(dataDir, 'user-plugins'),
    dbPath: path.join(dataDir, 'stelaxis.db'),
  });
}

function seedRun(ctx: StelaxisServerContext, id: string, status: RunStatus): RunRecord {
  return ctx.runs.createRun({
    id, pluginId: 'ext.trainer', kind: 'train', title: `Run ${id}`, status,
    providerId: 'ext.mock-compute', session: null, config: {}, metrics: {}, autoStop: true,
  });
}

async function waitForNewerTimestamp(referenceTs: number): Promise<void> {
  while (Date.now() <= referenceTs) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createMockComputeProvider(
  sessions: ComputeSession[],
  onGetOverview?: (bypassCache: boolean) => void,
): ComputeProvider {
  const providerId = 'ext.mock-compute';
  return {
    id: providerId,
    displayName: 'Mock Compute Provider',
    getOverview: async (opts) => {
      onGetOverview?.(Boolean(opts?.bypassCache));
      return { providerId, connected: true, canMutate: true, sessionsFresh: true, accounts: [], sessions, forwards: [] };
    },
    acquire: async () => { throw new Error('acquire not used in health-history test'); },
    release: async () => {},
    extend: async () => ({ ok: true }),
    exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
    uploadFile: async () => {},
    downloadFile: async () => {},
    openPortForward: async (_s, remotePort, localPort) => ({
      localPort, remotePort, sessionName: 'mock-session', url: `http://127.0.0.1:${localPort}`,
    }),
    closePortForward: async () => {},
  };
}

interface MountedQuitGuard {
  triggerQuit: () => Promise<void>;
  confirmQuit: ReturnType<typeof vi.fn<() => Promise<void>>>;
  onPrompt: ReturnType<typeof vi.fn<(state: QuitGuardState) => void>>;
  unlisten: ReturnType<typeof vi.fn<() => void>>;
  unmount: () => void;
}

async function mountQuitGuard(ctx: StelaxisServerContext): Promise<MountedQuitGuard> {
  let quitHandler: (() => void) | null = null;
  const confirmQuit = vi.fn<() => Promise<void>>(async () => {});
  const onPrompt = vi.fn<(state: QuitGuardState) => void>();
  const onCheckStart = vi.fn<() => void>();
  const unlisten = vi.fn<() => void>();

  const controller = createQuitGuardController({
    fetchJson: async <T>(reqPath: string): Promise<T> => {
      const res = await ctx.app.inject({ method: 'GET', url: reqPath, headers: HOST_HEADER });
      if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`HTTP ${res.statusCode}: ${res.body}`);
      return res.json<T>();
    },
    confirmQuit,
    onDesktopQuitRequested: async (handler) => { quitHandler = handler; return unlisten; },
    onCheckStart,
    onPrompt,
  });

  const unmount = controller.mount();
  await Promise.resolve();

  const triggerQuit = async (): Promise<void> => {
    if (!quitHandler) throw new Error('Desktop quit listener was not registered');
    const prevStarts = onCheckStart.mock.calls.length;
    quitHandler();
    expect(onCheckStart).toHaveBeenCalledTimes(prevStarts + 1);
    expect(controller.isChecking()).toBe(true);
    await vi.waitFor(() => { expect(controller.isChecking()).toBe(false); });
  };

  return { triggerQuit, confirmQuit, onPrompt, unlisten, unmount };
}

async function getHealth(ctx: StelaxisServerContext): Promise<CoreHealthResponse> {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/core/health', headers: HOST_HEADER });
  expect(res.statusCode).toBe(200);
  return res.json<CoreHealthResponse>();
}

async function withServerAndGuard(fn: (ctx: StelaxisServerContext, guard: MountedQuitGuard) => Promise<void>): Promise<void> {
  const ctx = await createIsolatedServer();
  const guard = await mountQuitGuard(ctx);
  try {
    await fn(ctx, guard);
  } finally {
    guard.unmount();
    expect(guard.unlisten).toHaveBeenCalledTimes(1);
    await ctx.close();
  }
}

describe('Phase 01 health full-history counting and real quit guard integration', () => {
  it('calls confirmQuit once when there are 0 active runs and no cloud sessions', async () => {
    await withServerAndGuard(async (ctx, guard) => {
      expect(ctx.runs.countActiveRuns()).toBe(0);
      expect(await getHealth(ctx)).toMatchObject({ ok: true, runsActive: 0 });
      await guard.triggerQuit();
      expect(guard.confirmQuit).toHaveBeenCalledTimes(1);
      expect(guard.onPrompt).not.toHaveBeenCalled();
    });
  });

  it.each(['preflight', 'downloading'] as const)(
    'blocks silent quit for a single %s run without fabricating cloud sessions',
    async (status) => {
      await withServerAndGuard(async (ctx, guard) => {
        seedRun(ctx, `run-single-${status}`, status);
        expect(ctx.runs.countActiveRuns()).toBe(1);
        expect(await getHealth(ctx)).toMatchObject({ ok: true, runsActive: 1 });
        await guard.triggerQuit();
        expect(guard.confirmQuit).toHaveBeenCalledTimes(0);
        expect(guard.onPrompt).toHaveBeenCalledTimes(1);
        expect(guard.onPrompt).toHaveBeenLastCalledWith({
          billingSessions: [], providerErrors: [], activeRunsCount: 1, checkError: null,
        });
      });
    },
  );

  it('reports runsActive === 2 and blocks silent quit for mixed preflight + downloading runs', async () => {
    await withServerAndGuard(async (ctx, guard) => {
      seedRun(ctx, 'run-mix-preflight', 'preflight');
      seedRun(ctx, 'run-mix-downloading', 'downloading');
      expect(ctx.runs.countActiveRuns()).toBe(2);
      expect(await getHealth(ctx)).toMatchObject({ ok: true, runsActive: 2 });
      await guard.triggerQuit();
      expect(guard.confirmQuit).toHaveBeenCalledTimes(0);
      expect(guard.onPrompt).toHaveBeenCalledTimes(1);
      expect(guard.onPrompt).toHaveBeenLastCalledWith({
        billingSessions: [], providerErrors: [], activeRunsCount: 2, checkError: null,
      });
    });
  });

  it('keeps runsActive === 2 and blocks quit when >50 newer completed runs exist', async () => {
    await withServerAndGuard(async (ctx, guard) => {
      const preflight = seedRun(ctx, 'run-old-preflight', 'preflight');
      const downloading = seedRun(ctx, 'run-old-downloading', 'downloading');
      await waitForNewerTimestamp(Math.max(preflight.startedAt, downloading.startedAt));
      for (let i = 0; i < 55; i += 1) seedRun(ctx, `run-newer-completed-${i}`, 'completed');

      const top50 = ctx.runs.listRuns({ limit: 50 });
      expect(top50).toHaveLength(50);
      expect(top50.every((r) => r.status === 'completed')).toBe(true);
      expect(ctx.runs.countActiveRuns()).toBe(2);
      expect(await getHealth(ctx)).toMatchObject({ ok: true, runsActive: 2 });

      await guard.triggerQuit();
      expect(guard.confirmQuit).toHaveBeenCalledTimes(0);
      expect(guard.onPrompt).toHaveBeenCalledTimes(1);
      expect(guard.onPrompt).toHaveBeenLastCalledWith({
        billingSessions: [], providerErrors: [], activeRunsCount: 2, checkError: null,
      });
    });
  });

  it('calls confirmQuit once when 60 history runs are all terminal or idle', async () => {
    await withServerAndGuard(async (ctx, guard) => {
      const nonActive: readonly RunStatus[] = ['completed', 'stopped', 'failed', 'idle'];
      for (let i = 0; i < 60; i += 1) seedRun(ctx, `run-nonactive-${i}`, nonActive[i % nonActive.length]!);

      expect(ctx.runs.countActiveRuns()).toBe(0);
      expect(await getHealth(ctx)).toMatchObject({ ok: true, runsActive: 0 });
      await guard.triggerQuit();
      expect(guard.confirmQuit).toHaveBeenCalledTimes(1);
      expect(guard.onPrompt).not.toHaveBeenCalled();
    });
  });

  it('preserves real billingSessions from ComputeProvider when runsActive is 0 or 2', async () => {
    await withServerAndGuard(async (ctx, guard) => {
      const billingSession: ComputeSession = {
        id: 'sess-l4-01', name: 'stelaxis-l4-session', providerId: 'ext.mock-compute',
        hardware: 'L4', gpuName: 'NVIDIA L4', vramMib: 23034, status: 'running',
        watchdogArmed: false, estimatedRateCuPerHour: 1.96,
      };
      const bypassCalls: boolean[] = [];
      const providerReg = ctx.registry.registerComputeProvider(
        createMockComputeProvider([billingSession], (bypass) => bypassCalls.push(bypass)),
      );
      try {
        const sessionsRes = await ctx.app.inject({
          method: 'GET', url: '/api/core/compute/sessions?fresh=1', headers: HOST_HEADER,
        });
        expect(sessionsRes.statusCode).toBe(200);
        expect(sessionsRes.json<AggregatedSessionsResponse>()).toEqual({
          providersCount: 1, sessions: [billingSession], errors: [], complete: true,
        });

        expect(await getHealth(ctx)).toMatchObject({ ok: true, runsActive: 0 });
        await guard.triggerQuit();
        expect(guard.confirmQuit).toHaveBeenCalledTimes(0);
        expect(guard.onPrompt).toHaveBeenLastCalledWith({
          billingSessions: [billingSession], providerErrors: [], activeRunsCount: 0, checkError: null,
        });

        seedRun(ctx, 'run-cloud-preflight', 'preflight');
        seedRun(ctx, 'run-cloud-downloading', 'downloading');
        expect(await getHealth(ctx)).toMatchObject({ ok: true, runsActive: 2 });
        await guard.triggerQuit();
        expect(guard.confirmQuit).toHaveBeenCalledTimes(0);
        expect(guard.onPrompt).toHaveBeenCalledTimes(2);
        expect(guard.onPrompt).toHaveBeenLastCalledWith({
          billingSessions: [billingSession], providerErrors: [], activeRunsCount: 2, checkError: null,
        });
        expect(bypassCalls.every((v) => v === true)).toBe(true);
        expect(bypassCalls.length).toBeGreaterThanOrEqual(3);
      } finally {
        providerReg.dispose();
      }
    });
  });
});
