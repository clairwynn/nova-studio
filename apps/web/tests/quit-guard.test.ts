import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeSession } from '@stelaxis/plugin-sdk';
import { apiFetch } from '../src/lib/api.js';
import { QuitGuardModal } from '../src/components/QuitGuardModal.js';
import { createQuitGuardController, type QuitGuardState } from '../src/components/quitGuardCheck.js';

type RouteReply = { status?: number; json: unknown } | { status?: number; raw: string } | { drop: true };
type RouteHandler = () => RouteReply | Promise<RouteReply>;

const nativeFetch = globalThis.fetch;
const closers: (() => Promise<void>)[] = [];
const EMPTY_SESSIONS = { providersCount: 1, complete: true, sessions: [], errors: [] };
const SAMPLE_SESSION: ComputeSession = {
  id: 'sess-colab-01', name: 'colab-l4-01', providerId: 'stelaxis.provider-colab',
  accountId: 'acct-demo', accountEmail: 'demo@example.test', hardware: 'L4',
  gpuName: 'NVIDIA L4', vramMib: 23034, status: 'running', endpoint: 'm-s-demo', watchdogArmed: true,
};

async function startLoopbackServer() {
  let healthHandler: RouteHandler = () => ({ json: { ok: true, runsActive: 0 } });
  let sessionsHandler: RouteHandler = () => ({ json: EMPTY_SESSIONS });
  const requests: { method: string; url: string }[] = [];
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '';
    requests.push({ method: req.method ?? 'GET', url });
    const reply: RouteReply =
      url === '/api/core/health'
        ? await healthHandler()
        : url === '/api/core/compute/sessions?fresh=1'
          ? await sessionsHandler()
          : { status: 404, json: { error: 'unexpected_route' } };
    if ('drop' in reply) {
      req.socket.destroy();
      return;
    }
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', connection: 'close' });
    res.end('raw' in reply ? reply.raw : JSON.stringify(reply.json));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    typeof input === 'string' && input.startsWith('/') ? nativeFetch(`${baseUrl}${input}`, init) : nativeFetch(input, init),
  );
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    requests,
    setHealth: (fn: RouteHandler) => { healthHandler = fn; },
    setSessions: (fn: RouteHandler) => { sessionsHandler = fn; },
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  while (closers.length > 0) await closers.pop()?.();
});

async function mountController(fetchJson: <T>(path: string) => Promise<T> = apiFetch) {
  let activeHandler: (() => void) | null = null;
  let capturedHandler: (() => void) | null = null;
  const unlisten = vi.fn(() => { activeHandler = null; });
  const confirmQuit = vi.fn<() => Promise<void>>(async () => {});
  const onCheckStart = vi.fn<() => void>();
  const onPrompt = vi.fn<(state: QuitGuardState) => void>();
  const onClose = vi.fn<() => void>();
  const controller = createQuitGuardController({
    fetchJson,
    confirmQuit,
    onDesktopQuitRequested: async (handler) => {
      activeHandler = handler;
      capturedHandler = handler;
      return unlisten;
    },
    onCheckStart,
    onPrompt,
    onClose,
  });
  const unmount = controller.mount();
  await Promise.resolve();
  await Promise.resolve();
  const triggerAndSettle = async () => {
    const targetStarts = onCheckStart.mock.calls.length + 1;
    activeHandler?.();
    await vi.waitFor(() => {
      expect(onCheckStart.mock.calls.length).toBeGreaterThanOrEqual(targetStarts);
      expect(controller.isChecking()).toBe(false);
    });
  };
  return {
    controller, confirmQuit, onCheckStart, onPrompt, onClose, unlisten, unmount, triggerAndSettle,
    emitQuit: () => activeHandler?.(),
    invokeRawHandler: () => capturedHandler?.(),
  };
}

describe('QuitGuardModal and createQuitGuardController over real apiFetch loopback', () => {
  it('exposes QuitGuardModal and calls confirmQuit once without prompt when idle', async () => {
    expect(typeof QuitGuardModal).toBe('function');
    const srv = await startLoopbackServer();
    const h = await mountController();
    await h.triggerAndSettle();
    expect(h.confirmQuit).toHaveBeenCalledTimes(1);
    expect(h.onPrompt).toHaveBeenCalledTimes(0);
    expect(srv.requests.map((r) => r.url)).toEqual(['/api/core/compute/sessions?fresh=1', '/api/core/health']);
    expect(srv.requests.some((r) => r.url === '/api/core/compute/stop')).toBe(false);
    h.unmount();
  });

  it('blocks silent quit for activeRunsCount 1, mixed 2, and billing cloud session only', async () => {
    const srv = await startLoopbackServer();
    const h = await mountController();
    const cases: { health: RouteReply; sessions: RouteReply; expected: QuitGuardState }[] = [
      { health: { json: { ok: true, runsActive: 1 } }, sessions: { json: EMPTY_SESSIONS }, expected: { billingSessions: [], providerErrors: [], activeRunsCount: 1, checkError: null } },
      { health: { json: { ok: true, runsActive: 2 } }, sessions: { json: EMPTY_SESSIONS }, expected: { billingSessions: [], providerErrors: [], activeRunsCount: 2, checkError: null } },
      { health: { json: { ok: true, runsActive: 0 } }, sessions: { json: { providersCount: 1, complete: true, sessions: [SAMPLE_SESSION], errors: [] } }, expected: { billingSessions: [SAMPLE_SESSION], providerErrors: [], activeRunsCount: 0, checkError: null } },
    ];
    for (const c of cases) {
      srv.setHealth(() => c.health);
      srv.setSessions(() => c.sessions);
      await h.triggerAndSettle();
      expect(h.confirmQuit).toHaveBeenCalledTimes(0);
      expect(h.onPrompt).toHaveBeenLastCalledWith(c.expected);
    }
    expect(srv.requests.some((r) => r.url === '/api/core/compute/stop')).toBe(false);
    h.unmount();
  });

  it('forbids silent quit when health or sessions fails with HTTP 500 or socket drop', async () => {
    const srv = await startLoopbackServer();
    const h = await mountController();
    const cases: { health: RouteReply; sessions: RouteReply; expectedRuns: number | null }[] = [
      { health: { status: 500, json: { error: 'db_locked' } }, sessions: { json: EMPTY_SESSIONS }, expectedRuns: null },
      { health: { drop: true }, sessions: { json: EMPTY_SESSIONS }, expectedRuns: null },
      { health: { json: { ok: true, runsActive: 0 } }, sessions: { status: 500, json: { error: 'provider_down' } }, expectedRuns: 0 },
      { health: { json: { ok: true, runsActive: 0 } }, sessions: { drop: true }, expectedRuns: 0 },
    ];
    for (const c of cases) {
      const startIdx = srv.requests.length;
      srv.setHealth(() => c.health);
      srv.setSessions(() => c.sessions);
      await h.triggerAndSettle();
      const state = h.onPrompt.mock.calls.at(-1)?.[0];
      expect(h.confirmQuit).toHaveBeenCalledTimes(0);
      expect(state?.checkError).toBeTruthy();
      expect(state?.activeRunsCount).toBe(c.expectedRuns);
      expect(srv.requests.slice(startIdx).map((r) => r.url)).toEqual([
        '/api/core/compute/sessions?fresh=1',
        '/api/core/health',
      ]);
    }
    h.unmount();
  });

  it('forbids silent quit on health ok:false or malformed/unknown runsActive values', async () => {
    const srv = await startLoopbackServer();
    const h = await mountController();
    const badHealth: RouteReply[] = [
      { json: { ok: false, runsActive: 0 } },
      { json: { ok: true } },
      { json: { ok: true, runsActive: null } },
      { raw: '{"ok":true,"runsActive":NaN}' },
      { json: { ok: true, runsActive: -1 } },
      { json: { ok: true, runsActive: 1.5 } },
      { json: { ok: true, runsActive: '0' } },
    ];
    for (const reply of badHealth) {
      srv.setHealth(() => reply);
      await h.triggerAndSettle();
      const state = h.onPrompt.mock.calls.at(-1)?.[0];
      expect(h.confirmQuit).toHaveBeenCalledTimes(0);
      expect(state?.checkError).toBeTruthy();
      expect(state?.activeRunsCount).toBeNull();
    }
    h.unmount();
    const nanH = await mountController(async <T>(p: string): Promise<T> =>
      p === '/api/core/health' ? ({ ok: true, runsActive: Number.NaN } as T) : apiFetch<T>(p),
    );
    await nanH.triggerAndSettle();
    expect(nanH.confirmQuit).toHaveBeenCalledTimes(0);
    expect(nanH.onPrompt.mock.calls.at(-1)?.[0]?.activeRunsCount).toBeNull();
    expect(nanH.onPrompt.mock.calls.at(-1)?.[0]?.checkError).toBeTruthy();
    nanH.unmount();
  });

  it('forbids silent quit when sessions returns provider errors or malformed payloads', async () => {
    const srv = await startLoopbackServer();
    const h = await mountController();
    srv.setSessions(() => ({
      json: { providersCount: 1, complete: true, sessions: [], errors: [{ providerId: 'stelaxis.provider-colab', error: 'wsl_unavailable' }] },
    }));
    await h.triggerAndSettle();
    expect(h.confirmQuit).toHaveBeenCalledTimes(0);
    expect(srv.requests.map((r) => r.url)).toEqual(['/api/core/compute/sessions?fresh=1', '/api/core/health']);
    expect(h.onPrompt).toHaveBeenLastCalledWith({
      billingSessions: [],
      providerErrors: [{ providerId: 'stelaxis.provider-colab', error: 'wsl_unavailable' }],
      activeRunsCount: 0,
      checkError: null,
    });
    for (const bad of [
      { json: { providersCount: 1, sessions: 'bad', errors: [] } },
      { json: { providersCount: 1, complete: true, sessions: [] } },
      { raw: 'not-json' },
    ] satisfies RouteReply[]) {
      srv.setSessions(() => bad);
      await h.triggerAndSettle();
      expect(h.confirmQuit).toHaveBeenCalledTimes(0);
      expect(h.onPrompt.mock.calls.at(-1)?.[0]?.checkError).toBeTruthy();
    }
    h.unmount();
  });

  it('calls confirmQuit once only on confirmExplicitQuit without sending compute/stop', async () => {
    const srv = await startLoopbackServer();
    srv.setHealth(() => ({ json: { ok: true, runsActive: 1 } }));
    const h = await mountController();
    await h.triggerAndSettle();
    expect(h.confirmQuit).toHaveBeenCalledTimes(0);
    expect(h.onPrompt).toHaveBeenCalledTimes(1);
    await h.controller.confirmExplicitQuit();
    expect(h.onClose).toHaveBeenCalledTimes(1);
    expect(h.confirmQuit).toHaveBeenCalledTimes(1);
    expect(srv.requests.some((r) => r.url === '/api/core/compute/stop')).toBe(false);
    h.unmount();
  });

  it('single-flights concurrent quit triggers and stops handling after unmount', async () => {
    const srv = await startLoopbackServer();
    let releaseHealth!: () => void;
    let markHealthEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseHealth = resolve; });
    const healthEntered = new Promise<void>((resolve) => { markHealthEntered = resolve; });
    srv.setHealth(async () => {
      markHealthEntered();
      await gate;
      return { json: { ok: true, runsActive: 0 } };
    });
    const h = await mountController();
    h.emitQuit();
    expect(h.controller.isChecking()).toBe(true);
    h.emitQuit();
    await healthEntered;
    expect(srv.requests.map((r) => r.url)).toEqual(['/api/core/compute/sessions?fresh=1', '/api/core/health']);
    expect(h.controller.isChecking()).toBe(true);
    h.emitQuit();
    expect(await h.controller.checkBeforeQuit()).toBeNull();
    releaseHealth();
    await vi.waitFor(() => expect(h.controller.isChecking()).toBe(false));
    expect(srv.requests.filter((r) => r.url === '/api/core/health')).toHaveLength(1);
    expect(srv.requests.filter((r) => r.url === '/api/core/compute/sessions?fresh=1')).toHaveLength(1);
    expect(srv.requests.map((r) => r.url)).toEqual(['/api/core/compute/sessions?fresh=1', '/api/core/health']);
    expect(h.onCheckStart).toHaveBeenCalledTimes(1);
    expect(h.confirmQuit).toHaveBeenCalledTimes(1);

    srv.requests.length = 0;
    h.onCheckStart.mockClear();
    h.onPrompt.mockClear();
    h.confirmQuit.mockClear();
    h.unmount();
    expect(h.unlisten).toHaveBeenCalledTimes(1);
    h.emitQuit();
    h.invokeRawHandler();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(srv.requests).toHaveLength(0);
    expect(h.onCheckStart).toHaveBeenCalledTimes(0);
    expect(h.onPrompt).toHaveBeenCalledTimes(0);
    expect(h.confirmQuit).toHaveBeenCalledTimes(0);
  });
});
