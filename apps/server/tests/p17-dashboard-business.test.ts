import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeOverview, ComputeProvider, StorageCloudProvider, WorkflowAutomationPort } from '@stelaxis/plugin-sdk';
import { expect, it, vi } from 'vitest';
import { createStelaxisServer } from '../src/app.js';

it('P17 dashboard reports business totals, bounds a stalled provider, and rejects incomplete or stale CU', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p17-dashboard-'));
  const ctx = await createStelaxisServer({ rootDir: root, dataDir: path.join(root, 'data') });
  const read = async () => {
    const result = await ctx.app.inject({ url: '/api/core/dashboard', headers: { host: '127.0.0.1:8675' } });
    expect(result.statusCode).toBe(200);
    return result.json();
  };
  const account = { id: 'local-a', label: 'A', active: true, balanceCu: 16.5, usageUpdatedAt: Date.now() };
  const overview: ComputeOverview = {
    providerId: 'local-compute', connected: true, canMutate: false, accounts: [account], sessions: [], forwards: [], totalBalanceCu: 16.5,
  };
  const getOverview = vi.fn(async () => overview);
  const listCachedModels = vi.fn(async () => [{ key: 'a', repoOrUrl: 'local/fixture', sizeBytes: 4096, location: '/offline', updatedAt: 1 }]);
  const listQueue = vi.fn(async () => [
    { id: 'job-1', title: 'First', status: 'queued' as const, createdAt: 1 },
    { id: 'job-2', title: 'Second', status: 'queued' as const, createdAt: 1 },
    { id: 'job-3', title: 'Third', status: 'completed' as const, createdAt: 1 },
  ]);
  try {
    const compute = vi.spyOn(ctx.registry, 'listComputeProviders').mockReturnValue([{ id: 'local-compute', getOverview } as ComputeProvider]);
    vi.spyOn(ctx.registry, 'listStorageProviders').mockReturnValue([{ id: 'local-storage', listCachedModels } as StorageCloudProvider]);
    vi.spyOn(ctx.registry, 'listWorkflowPorts').mockReturnValue([{ id: 'local-automation', listQueue } as WorkflowAutomationPort]);
    expect(await read()).toEqual({ balanceCu: 16.5, cachedBytes: 4096, queuedCount: 2 });
    getOverview.mockResolvedValueOnce({ ...overview, accounts: [account, { id: 'local-b', label: 'B', active: false, balanceCu: null }] });
    expect((await read()).balanceCu).toBeNull();
    getOverview.mockResolvedValueOnce({ ...overview, accounts: [{ ...account, usageStale: true }] });
    expect((await read()).balanceCu).toBeNull();
    getOverview.mockResolvedValueOnce({ ...overview, accounts: [{ ...account, usageUpdatedAt: Date.now() - 20 * 60_000 }] });
    expect((await read()).balanceCu).toBeNull();
    getOverview.mockResolvedValueOnce({ ...overview, totalBalanceCu: null });
    expect((await read()).balanceCu).toBeNull();

    getOverview.mockImplementationOnce(() => new Promise(() => {}));
    const started = performance.now();
    expect(await read()).toEqual({ balanceCu: null, cachedBytes: 4096, queuedCount: 2 });
    expect(performance.now() - started).toBeLessThan(3800);
    listCachedModels.mockRejectedValueOnce(new Error('offline provider issue'));
    expect(await read()).toEqual({ balanceCu: 16.5, cachedBytes: 4096, queuedCount: 2, stale: ['cachedBytes'] });
    let finishStorage!: (value: Awaited<ReturnType<typeof listCachedModels>>) => void;
    const beforeCacheRead = listCachedModels.mock.calls.length;
    listCachedModels.mockImplementationOnce(() => new Promise((resolve) => { finishStorage = resolve; }));
    const requestedBeforeRetirement = read();
    await vi.waitFor(() => expect(listCachedModels).toHaveBeenCalledTimes(beforeCacheRead + 1));
    compute.mockReturnValue([]);
    finishStorage([{ key: 'b', repoOrUrl: 'local/recheck', sizeBytes: 8192, location: '/offline', updatedAt: 1 }]);
    expect(await requestedBeforeRetirement).toEqual({ cachedBytes: 8192, queuedCount: 2 });
    expect(await read()).toEqual({ cachedBytes: 4096, queuedCount: 2 });
  } finally {
    await ctx.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
