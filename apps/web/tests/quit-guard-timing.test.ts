import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeProvider, ComputeSession, RunRecord, RunStatus } from '@stelaxis/plugin-sdk';
import { createStelaxisServer, type StelaxisServerContext } from '../../server/src/app.js';
import {
  createQuitGuardController, runQuitGuardCheck,
  type CoreHealthResponse, type QuitGuardResult, type QuitGuardState,
} from '../src/components/quitGuardCheck.js';

const HOST_HEADER = { host: '127.0.0.1:8675' };
const SESSIONS_URL = '/api/core/compute/sessions?fresh=1';
const HEALTH_URL = '/api/core/health';
const STOP_URL = '/api/core/compute/stop';
const PROMPT_ORDER = ['sessions:start', 'sessions:end', 'health:start', 'health:end', 'onPrompt'];
const QUIT_ORDER = ['sessions:start', 'sessions:end', 'health:start', 'health:end', 'confirmQuit'];
const SAMPLE_SESSION: ComputeSession = {
  id: 'sess-l4-timing', name: 'stelaxis-l4-timing', providerId: 'ext.mock-compute', hardware: 'L4',
  gpuName: 'NVIDIA L4', vramMib: 23034, status: 'running', watchdogArmed: false, estimatedRateCuPerHour: 1.96,
};

const activeTmpDirs = new Set<string>();
const nextTick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));
const stateOf = (activeRunsCount: number | null, extra: Partial<QuitGuardState> = {}): QuitGuardState => ({
  billingSessions: [], providerErrors: [], activeRunsCount, checkError: null, ...extra,
});

afterEach(() => {
  for (const dir of Array.from(activeTmpDirs)) { fs.rmSync(dir, { recursive: true, force: true }); activeTmpDirs.delete(dir); }
});

async function withIsolatedServer(fn: (ctx: StelaxisServerContext, serverUrls: string[]) => Promise<void>): Promise<void> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p11-timing-'));
  activeTmpDirs.add(rootDir);
  const dataDir = path.join(rootDir, 'data');
  const builtinPluginsDir = path.join(rootDir, 'plugins');
  fs.mkdirSync(builtinPluginsDir, { recursive: true });
  const ctx = await createStelaxisServer({
    rootDir, dataDir, builtinPluginsDir, userPluginsDir: path.join(dataDir, 'user-plugins'), dbPath: path.join(dataDir, 'stelaxis.db'),
  });
  const serverUrls: string[] = [];
  ctx.app.addHook('onRequest', async (req) => { serverUrls.push(req.url); });
  ctx.app.get('/__test/health-500', async (_req, reply) => reply.code(500).send({ ok: false, error: 'db_locked' }));
  try { await fn(ctx, serverUrls); } finally {
    await ctx.close(); fs.rmSync(rootDir, { recursive: true, force: true }); activeTmpDirs.delete(rootDir);
  }
}

async function injectJson<T>(ctx: StelaxisServerContext, url: string): Promise<T> {
  const res = await ctx.app.inject({ method: 'GET', url, headers: HOST_HEADER });
  if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`HTTP ${res.statusCode}: ${res.body}`);
  return res.json<T>();
}

const seedRun = (ctx: StelaxisServerContext, id: string, status: RunStatus): RunRecord =>
  ctx.runs.createRun({
    id, pluginId: 'ext.trainer', kind: 'train', title: `Run ${id}`, status,
    providerId: 'ext.mock-compute', session: null, config: {}, metrics: {}, autoStop: false,
  });

async function waitForNewerTimestamp(referenceTs: number): Promise<void> {
  while (Date.now() <= referenceTs) await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

async function withProvider(
  ctx: StelaxisServerContext,
  onGetOverview: (bypassCache: boolean) => Promise<ComputeSession[]>,
  fn: (release: ReturnType<typeof vi.fn<ComputeProvider['release']>>) => Promise<void>,
): Promise<void> {
  const providerId = 'ext.mock-compute';
  const release = vi.fn<ComputeProvider['release']>(async () => {});
  const reg = ctx.registry.registerComputeProvider({
    id: providerId, displayName: 'Mock Compute Provider',
    getOverview: async (opts) => ({
      providerId, connected: true, canMutate: true, accounts: [], forwards: [], sessionsFresh: true,
      sessions: await onGetOverview(Boolean(opts?.bypassCache)),
    }),
    acquire: async () => { throw new Error('acquire unused'); },
    release, extend: async () => ({ ok: true }),
    exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
    uploadFile: async () => {}, downloadFile: async () => {}, closePortForward: async () => {},
    openPortForward: async (_s, remotePort, localPort) => ({
      localPort, remotePort, sessionName: 'mock-session', url: `http://127.0.0.1:${localPort}`,
    }),
  });
  try { await fn(release); } finally { reg.dispose(); }
}

type TrackedFetchOptions = { onSlowSessions?: () => Promise<void>; healthOverride?: () => Promise<unknown> };
type GuardHarness = {
  controller: ReturnType<typeof createQuitGuardController>;
  confirmQuit: ReturnType<typeof vi.fn<() => Promise<void>>>;
  onPrompt: ReturnType<typeof vi.fn<(state: QuitGuardState) => void>>;
  events: string[];
  requests: string[];
};

function createTrackedFetch(ctx: StelaxisServerContext, opts: TrackedFetchOptions = {}) {
  const events: string[] = [];
  const requests: string[] = [];
  const fetchJson = async <T>(url: string): Promise<T> => {
    requests.push(url);
    if (url === SESSIONS_URL) {
      events.push('sessions:start');
      try { await opts.onSlowSessions?.(); return await injectJson<T>(ctx, url); } finally { events.push('sessions:end'); }
    }
    if (url === HEALTH_URL) {
      events.push('health:start');
      try { return opts.healthOverride ? ((await opts.healthOverride()) as T) : await injectJson<T>(ctx, url); } finally { events.push('health:end'); }
    }
    return injectJson<T>(ctx, url);
  };
  return { fetchJson, events, requests };
}

async function withTrackedGuard(ctx: StelaxisServerContext, opts: TrackedFetchOptions, fn: (h: GuardHarness) => Promise<void>) {
  const tracked = createTrackedFetch(ctx, opts);
  const confirmQuit = vi.fn<() => Promise<void>>(async () => { tracked.events.push('confirmQuit'); });
  const onPrompt = vi.fn<(state: QuitGuardState) => void>(() => { tracked.events.push('onPrompt'); });
  const unlisten = vi.fn<() => void>();
  const controller = createQuitGuardController({
    fetchJson: tracked.fetchJson, confirmQuit, onPrompt, onDesktopQuitRequested: async () => unlisten,
  });
  const unmount = controller.mount();
  await Promise.resolve();
  try { await fn({ controller, confirmQuit, onPrompt, events: tracked.events, requests: tracked.requests }); }
  finally { unmount(); expect(unlisten).toHaveBeenCalledTimes(1); }
}

function expectPromptBlocked(h: GuardHarness, decision: QuitGuardResult | null, expected: QuitGuardState): void {
  expect(h.confirmQuit).toHaveBeenCalledTimes(0);
  expect(h.onPrompt).toHaveBeenCalledTimes(1);
  expect(h.onPrompt).toHaveBeenLastCalledWith(expected);
  expect(decision).toEqual({ action: 'prompt', state: expected });
  expect(h.requests).toEqual([SESSIONS_URL, HEALTH_URL]);
  expect(h.events).toEqual(PROMPT_ORDER);
}

async function runDirectCheck(ctx: StelaxisServerContext, opts: TrackedFetchOptions = {}) {
  const tracked = createTrackedFetch(ctx, opts);
  const confirmQuit = vi.fn<() => Promise<void>>(async () => { tracked.events.push('confirmQuit'); });
  const result = await runQuitGuardCheck({ fetchJson: tracked.fetchJson, confirmQuit });
  return { result, confirmQuit, ...tracked };
}

describe('quit guard sessions-first timing against real createStelaxisServer', () => {
  it('catches a new job after early health while the desktop refreshes providers in parallel', async () => {
    await withIsolatedServer(async (ctx, urls) => {
      let finishHealth!: () => void;
      const early = new Promise<void>((resolve) => { finishHealth = resolve; });
      const requests: string[] = [];
      const confirmQuit = vi.fn(async () => {});
      const fetchJson = async <T>(url: string): Promise<T> => {
        requests.push(url);
        const value = await injectJson<T>(ctx, url);
        if (url === HEALTH_URL) { expect(value).toMatchObject({ runsActive: 0 }); finishHealth(); }
        return value;
      };
      await withProvider(ctx, async () => {
        await early;
        seedRun(ctx, 'late-during-parallel-refresh', 'preflight');
        return [];
      }, async (release) => {
        const pending = runQuitGuardCheck({ withRunSnapshot: true, fetchJson, confirmQuit });
        expect(requests).toEqual([SESSIONS_URL + '&includeRuns=1', HEALTH_URL]);
        expect(await pending).toEqual({ action: 'prompt', state: stateOf(1) });
        expect(confirmQuit).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
        expect(urls).not.toContain(STOP_URL);
      });
    });
  });

  it('blocks silent quit when a preflight run starts during a slow sessions response', async () => {
    await withIsolatedServer(async (ctx, serverUrls) => {
      expect((await injectJson<CoreHealthResponse>(ctx, HEALTH_URL)).runsActive).toBe(0);
      await withTrackedGuard(
        ctx,
        { onSlowSessions: async () => { await nextTick(); seedRun(ctx, 'late-preflight', 'preflight'); } },
        async (h) => expectPromptBlocked(h, await h.controller.checkBeforeQuit(), stateOf(1)),
      );
      expect(serverUrls.includes(STOP_URL)).toBe(false);
    });
  });

  it('blocks silent quit when downloading starts during slow sessions even with >50 completed runs', async () => {
    await withIsolatedServer(async (ctx, serverUrls) => {
      for (let i = 0; i < 55; i += 1) seedRun(ctx, `hist-completed-${i}`, 'completed');
      expect((await injectJson<CoreHealthResponse>(ctx, HEALTH_URL)).runsActive).toBe(0);
      await withTrackedGuard(ctx, {
        onSlowSessions: async () => {
          await nextTick();
          const late = seedRun(ctx, 'late-downloading', 'downloading');
          await waitForNewerTimestamp(late.startedAt);
          for (let i = 0; i < 55; i += 1) seedRun(ctx, `newer-completed-${i}`, 'completed');
        },
      }, async (h) => {
        const decision = await h.controller.checkBeforeQuit();
        const top50 = ctx.runs.listRuns({ limit: 50 });
        expect(top50).toHaveLength(50);
        expect(top50.every((r) => r.status === 'completed')).toBe(true);
        expect(ctx.runs.countActiveRuns()).toBe(1);
        expectPromptBlocked(h, decision, stateOf(1));
      });
      expect(serverUrls.includes(STOP_URL)).toBe(false);
    });
  });

  it('reports activeRunsCount === 2 when both preflight and downloading start during slow sessions', async () => {
    await withIsolatedServer(async (ctx) => {
      await withTrackedGuard(ctx, {
        onSlowSessions: async () => {
          await nextTick();
          seedRun(ctx, 'late-mix-preflight', 'preflight');
          seedRun(ctx, 'late-mix-downloading', 'downloading');
        },
      }, async (h) => expectPromptBlocked(h, await h.controller.checkBeforeQuit(), stateOf(2)));
      const direct = await runDirectCheck(ctx, { onSlowSessions: nextTick });
      expect(direct.confirmQuit).toHaveBeenCalledTimes(0);
      expect(direct.result).toEqual({ action: 'prompt', state: stateOf(2) });
      expect(direct.requests).toEqual([SESSIONS_URL, HEALTH_URL]);
    });
  });

  it('forbids silent quit when /api/core/health throws, returns HTTP 500, or returns unknown runsActive', async () => {
    await withIsolatedServer(async (ctx, serverUrls) => {
      const modes: (() => Promise<unknown>)[] = [
        async () => { throw new Error('health_socket_closed'); }, async () => injectJson(ctx, '/__test/health-500'),
        async () => ({ ok: true, runsActive: Number.NaN }), async () => ({ ok: true }),
      ];
      for (const healthOverride of modes) {
        await withTrackedGuard(ctx, { onSlowSessions: nextTick, healthOverride }, async (h) => {
          const decision = await h.controller.checkBeforeQuit();
          expect(h.confirmQuit).toHaveBeenCalledTimes(0);
          expect(h.onPrompt).toHaveBeenCalledTimes(1);
          expect(decision?.action).toBe('prompt');
          expect(decision?.state.activeRunsCount).toBeNull();
          expect(decision?.state.checkError).toBeTruthy();
          expect(h.requests).toEqual([SESSIONS_URL, HEALTH_URL]);
          expect(h.events).toEqual(PROMPT_ORDER);
        });
      }
      expect(serverUrls.includes(STOP_URL)).toBe(false);
    });
  });

  it('runs sessions then health once each and confirms quit once when only idle or terminal runs exist', async () => {
    await withIsolatedServer(async (ctx, serverUrls) => {
      (['completed', 'stopped', 'failed', 'idle'] as const).forEach((s, i) => seedRun(ctx, `nonactive-${i}`, s));
      await withTrackedGuard(ctx, {
        onSlowSessions: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 15));
          seedRun(ctx, 'late-completed', 'completed'); seedRun(ctx, 'late-idle', 'idle');
        },
      }, async (h) => {
        expect(await h.controller.checkBeforeQuit()).toEqual({ action: 'quit', state: stateOf(0) });
        expect(h.confirmQuit).toHaveBeenCalledTimes(1); expect(h.onPrompt).toHaveBeenCalledTimes(0);
        expect(h.requests).toEqual([SESSIONS_URL, HEALTH_URL]); expect(h.events).toEqual(QUIT_ORDER);
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(h.requests).toHaveLength(2); expect(h.confirmQuit).toHaveBeenCalledTimes(1);
      });
      const direct = await runDirectCheck(ctx, { onSlowSessions: nextTick });
      expect(direct.result).toEqual({ action: 'quit', state: stateOf(0) });
      expect(direct.confirmQuit).toHaveBeenCalledTimes(1);
      expect(direct.requests).toEqual([SESSIONS_URL, HEALTH_URL]); expect(direct.events).toEqual(QUIT_ORDER);
      expect(serverUrls.includes(STOP_URL)).toBe(false);
    });
  });

  it('still reads latest health and blocks quit with zero compute/stop on slow cloud sessions or providerErrors', async () => {
    await withIsolatedServer(async (ctx, serverUrls) => {
      await withProvider(ctx, async (bypass) => {
        expect(bypass).toBe(true);
        await nextTick();
        seedRun(ctx, 'cloud-slow-preflight', 'preflight');
        return [SAMPLE_SESSION];
      }, async (release) => withTrackedGuard(ctx, {}, async (h) => {
        expectPromptBlocked(h, await h.controller.checkBeforeQuit(), stateOf(1, { billingSessions: [SAMPLE_SESSION] }));
        expect(release).toHaveBeenCalledTimes(0);
      }));
      await withProvider(ctx, async (bypass) => {
        expect(bypass).toBe(true);
        await nextTick();
        seedRun(ctx, 'err-slow-downloading', 'downloading');
        throw new Error('wsl_unavailable');
      }, async (release) => withTrackedGuard(ctx, {}, async (h) => {
        const expected = stateOf(2, { sessionsIncomplete: true, providerErrors: [{ providerId: 'ext.mock-compute', error: '无法读取算力会话' }] });
        expectPromptBlocked(h, await h.controller.checkBeforeQuit(), expected);
        expect(release).toHaveBeenCalledTimes(0);
      }));
      expect(serverUrls.includes(STOP_URL)).toBe(false);
    });
  });
});
