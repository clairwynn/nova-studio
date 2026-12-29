import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeProvider } from '@stelaxis/plugin-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createStelaxisServer } from '../src/app.js';

const host = '127.0.0.1:18765';
const coreSettingsRoute = '/api/core/settings/core';

async function withRuntime(exercise: (dataDir: string) => Promise<void>) {
  const parent = fs.realpathSync(os.tmpdir());
  const temporary = fs.mkdtempSync(path.join(parent, 'stelaxis-p20-loopback-test-'));
  try {
    await exercise(temporary);
  } finally {
    const real = fs.realpathSync(temporary);
    if (path.dirname(real) === parent && path.basename(real).startsWith('stelaxis-p20-loopback-test-')) {
      fs.rmSync(real, { recursive: true, force: true });
    }
  }
}

describe('P20 local runtime ownership', () => {
  it('publishes its health identity only once ready and blocks all early writes', async () => {
    await withRuntime(async (rootDir) => {
      const ctx = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'data'), deferReady: true });
      try {
        expect((await ctx.app.inject({ url: '/api/core/health', headers: { host } })).statusCode).toBe(503);
        const forbidden = await ctx.app.inject({
          method: 'PUT', url: coreSettingsRoute, headers: { host, origin: 'https://tauri.localhost' },
          payload: { theme: 'light' },
        });
        expect(forbidden.statusCode).toBe(503);
        expect(ctx.db.getSetting('core', 'theme', 'unset')).toBe('unset');
        expect(fs.existsSync(ctx.controlTokenFile)).toBe(false);

        ctx.publishControlToken(18765);
        const health = await ctx.app.inject({ url: '/api/core/health', headers: { host } });
        expect(health.statusCode).toBe(200);
        expect(health.json()).toMatchObject({ ok: true, product: 'Stelaxis', version: '3.0.0', instance: ctx.instance });
        expect(ctx.instance).toEqual({ protocol: 1, pid: process.pid, launchId: expect.stringMatching(/^[0-9a-f]{32}$/) });
        expect(health.payload).not.toContain(ctx.controlToken);
        const published = JSON.parse(fs.readFileSync(ctx.controlTokenFile, 'utf8'));
        expect(published).toMatchObject({ pid: ctx.instance.pid, launchId: ctx.instance.launchId, port: 18765 });
      } finally {
        const closing = ctx.close();
        expect(ctx.close()).toBe(closing);
        await closing;
      }
      expect(fs.existsSync(ctx.controlTokenFile)).toBe(false);
    });
  });

  it('scopes trusted origin and PNA responses and rejects unauthorized writes carrying a bearer header', async () => {
    await withRuntime(async (rootDir) => {
      const ctx = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'data') });
      try {
        const request = (origin: string) => ctx.app.inject({
          method: 'OPTIONS', url: coreSettingsRoute,
          headers: {
            host, origin, 'access-control-request-method': 'PUT',
            'access-control-request-private-network': 'true',
          },
        });
        const sameOrigin = await request('http://' + host);
        expect(sameOrigin.statusCode).toBe(204);
        expect(sameOrigin.headers['access-control-allow-origin']).toBe('http://' + host);
        expect(sameOrigin.headers['access-control-allow-private-network']).toBe('true');
        for (const origin of ['http://127.0.0.1:18766', 'http://127.0.0.1:8675', 'https://tauri.localhost.offline.invalid', 'null']) {
          const rejected = await request(origin);
          expect(rejected.statusCode).toBe(403);
          expect(rejected.headers['access-control-allow-origin']).toBeUndefined();
          expect(rejected.headers['access-control-allow-private-network']).toBeUndefined();
        }
        const forged = await ctx.app.inject({
          method: 'PUT', url: coreSettingsRoute,
          headers: { host, 'sec-fetch-site': 'cross-site', authorization: 'Bearer fake-offline-token' },
          payload: { theme: 'light' },
        });
        expect(forged.statusCode).toBe(403);
        expect(ctx.db.getSetting('core', 'theme', 'unset')).toBe('unset');
      } finally {
        await ctx.close();
      }
    });
  });

  it('does not clear a different control token even if its process ID matches', async () => {
    await withRuntime(async (rootDir) => {
      const dataDir = path.join(rootDir, 'data');
      const original = await createStelaxisServer({ rootDir, dataDir });
      const replacement = await createStelaxisServer({ rootDir, dataDir });
      try {
        original.publishControlToken(18765);
        expect(replacement.instance.launchId).not.toBe(original.instance.launchId);
        replacement.publishControlToken(18766);
        const tokenData = fs.readFileSync(replacement.controlTokenFile, 'utf8');
        await original.close();
        expect(fs.readFileSync(replacement.controlTokenFile, 'utf8')).toBe(tokenData);
      } finally {
        await original.close();
        await replacement.close();
      }
      expect(fs.existsSync(replacement.controlTokenFile)).toBe(false);
    });
  });
  it('returns known sessions with bounded, redacted failures from other providers', async () => {
    await withRuntime(async (rootDir) => {
      const ctx = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'data') });
      const stalled = vi.fn(() => new Promise<never>(() => {}));
      const errored = vi.fn(async () => { throw new Error('fake credential marker'); });
      const healthy = vi.fn(async () => ({
        providerId: 'offline.known', connected: true, canMutate: true, sessionsFresh: true, accounts: [], forwards: [],
        sessions: [{ id: 'fixture-a', name: 'fixture-a', providerId: 'offline.known', hardware: 'L4', status: 'running' as const }],
      }));
      const register = (id: string, getOverview: ComputeProvider['getOverview']) => ctx.registry.registerComputeProvider({
        id, displayName: id, getOverview,
      } as ComputeProvider);
      const registrations = [register('offline.hung', stalled), register('offline.failed', errored), register('offline.known', healthy)];
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const pending = ctx.app.inject({ url: '/api/core/compute/sessions?fresh=1', headers: { host } });
        await vi.advanceTimersByTimeAsync(5_001);
        const result = await pending;
        expect(result.statusCode).toBe(200);
        expect(result.json()).toEqual({
          providersCount: 3,
          complete: false,
          sessions: [{ id: 'fixture-a', name: 'fixture-a', providerId: 'offline.known', hardware: 'L4', status: 'running' }],
          errors: [
            { providerId: 'offline.hung', error: '读取算力会话超时' },
            { providerId: 'offline.failed', error: '无法读取算力会话' },
          ],
        });
        for (const provider of [stalled, errored, healthy]) expect(provider).toHaveBeenCalledWith({ bypassCache: true });
      } finally {
        vi.useRealTimers();
        for (const registration of registrations) registration.dispose();
        await ctx.close();
      }
    });
  });
});
