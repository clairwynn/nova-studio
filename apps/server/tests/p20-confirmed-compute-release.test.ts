import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeOverview, ComputeProvider, ComputeSession } from '@stelaxis/plugin-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createStelaxisServer } from '../src/app.js';

const id = 'offline.compute';
const approved: ComputeSession = {
  id: 'job', name: 'job', providerId: id, accountId: 'account-a', endpoint: 'm-s-fixture-1',
  hardware: 'L4', gpuName: 'NVIDIA L4', status: 'running', startedAt: '2026-12-27T08:22:00.000Z',
};

async function withProvider(exercise: (fixture: {
  ctx: Awaited<ReturnType<typeof createStelaxisServer>>;
  submitted: (session: unknown) => Promise<{ statusCode: number; json: () => unknown }>;
  overview: ComputeOverview;
  provider: ComputeProvider;
}) => Promise<void>) {
  const parent = fs.realpathSync(os.tmpdir());
  const prefix = 'stelaxis-p20-release-test-';
  const rootDir = fs.mkdtempSync(path.join(parent, prefix));
  const ctx = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'data') });
  const overview: ComputeOverview = {
    providerId: id, connected: true, canMutate: true, sessionsFresh: true, activeAccountId: 'account-a',
    accounts: [], forwards: [], sessions: [{ ...approved }],
  };
  const provider = {
    id, displayName: id,
    getOverview: vi.fn(async () => overview),
    release: vi.fn(async () => {}),
    releaseConfirmedSession: vi.fn(async () => {}),
  } as ComputeProvider;
  const registration = ctx.registry.registerComputeProvider(provider);
  try {
    await exercise({
      ctx, provider, overview,
      submitted: async (session) => ctx.app.inject({
        method: 'POST', url: '/api/core/compute/stop', payload: { providerId: id, session },
      }),
    });
  } finally {
    registration.dispose();
    await ctx.close();
    const real = fs.realpathSync(rootDir);
    if (path.dirname(real) === parent && path.basename(real).startsWith(prefix)) fs.rmSync(real, { recursive: true, force: true });
  }
}

describe('P20 confirmed compute release', () => {
  it('matches canonical time and hardware and calls only the fresh, identity-bound release path', async () => {
    await withProvider(async ({ submitted, provider }) => {
      const response = await submitted({ ...approved, hardware: 'l4', startedAt: '2026-12-27T16:22:00+08:00' });
      expect(response.statusCode).toBe(200);
      expect(provider.getOverview).toHaveBeenCalledOnce();
      expect(provider.getOverview).toHaveBeenCalledWith({ bypassCache: true });
      expect(provider.release).not.toHaveBeenCalled();
      expect(provider.releaseConfirmedSession).toHaveBeenCalledExactlyOnceWith({
        session: approved, expectedActiveAccountId: 'account-a',
        deadlineMs: expect.any(Number), signal: expect.any(AbortSignal),
      });
    });
  });

  it.each([
    { endpoint: 'm-s-replaced' }, { accountId: 'account-b' }, { startedAt: '2026-12-27T08:23:00Z' },
    { hardware: 'G4' }, { gpuName: 'RTX PRO 6000' }, { hardware: 'UNKNOWN' }, { unmanaged: true }, { reused: true },
    { startedAt: undefined }, { accountId: undefined },
  ])('declines changed, unknown or protected live identity (%j)', async (changes) => {
    await withProvider(async ({ submitted, overview, provider }) => {
      overview.sessions = [{ ...approved, ...changes }];
      const response = await submitted(approved);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ ok: false, code: 'compute_session_changed' });
      expect(provider.release).not.toHaveBeenCalled();
      expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
    });
  });

  it('declines duplicate, stale and timed-out lookups, and keeps unverified sessions visible', async () => {
    await withProvider(async ({ ctx, submitted, overview, provider }) => {
      overview.sessions = [approved, { ...approved, endpoint: 'm-s-second' }];
      expect((await submitted(approved)).statusCode).toBe(409);
      overview.sessions = [approved];
      overview.sessionsFresh = false;
      expect((await submitted(approved)).statusCode).toBe(409);
      const cached = await ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' });
      expect(cached.json()).toMatchObject({ complete: false, sessions: [approved], errors: [{ providerId: id }] });
      overview.sessions = [];
      expect((await ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' })).json()).toMatchObject({
        complete: false, sessions: [], errors: [{ providerId: id }],
      });
      const entered = Promise.withResolvers<void>();
      vi.mocked(provider.getOverview).mockImplementationOnce(() => {
        entered.resolve();
        return new Promise(() => {});
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = submitted(approved);
        await entered.promise;
        await vi.advanceTimersByTimeAsync(5_001);
        expect((await pending).statusCode).toBe(409);
      } finally { vi.useRealTimers(); }
      expect(provider.release).not.toHaveBeenCalled();
      expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
    });
  });

  it('distinguishes explicitly known no accounts from empty unverified output', async () => {
    await withProvider(async ({ ctx, overview }) => {
      overview.connected = false;
      overview.canMutate = false;
      overview.sessions = [];
      const read = () => ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' });
      expect((await read()).json()).toMatchObject({ complete: true, sessions: [], errors: [] });
      delete overview.sessionsFresh;
      expect((await read()).json()).toMatchObject({ complete: false, sessions: [], errors: [{ providerId: id }] });
    });
  });

  it('locks out a session reused by an active run, and declines providers without conditional release', async () => {
    await withProvider(async ({ ctx, submitted, provider }) => {
      ctx.runs.createRun({
        id: 'offline-reuse', pluginId: 'offline.trainer', kind: 'train', title: 'Offline reuse',
        providerId: id, status: 'running', session: { ...approved, reused: true }, config: {}, metrics: {}, autoStop: false,
      });
      expect((await submitted(approved)).statusCode).toBe(409);
      const visible = await ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1' });
      expect(visible.json()).toMatchObject({ complete: true, sessions: [{ ...approved, reused: true }] });
      ctx.runs.updateRun('offline-reuse', { status: 'completed' });
      expect(provider.releaseConfirmedSession).not.toHaveBeenCalled();
      provider.releaseConfirmedSession = undefined;
      expect((await submitted(approved)).statusCode).toBe(409);
      expect(provider.release).not.toHaveBeenCalled();
    });
  });
});
