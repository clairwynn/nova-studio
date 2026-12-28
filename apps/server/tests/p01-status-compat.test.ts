import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StelaxisEventV2Additions, RunStatus, StorageCloudProvider, WorkflowAutomationPort } from '@stelaxis/plugin-sdk';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

const HOST_HEADER = { host: '127.0.0.1:8675' };
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface ConflictDisableBody {
  ok: boolean;
  code: string;
  activeRuns: { id: string; status: string; pluginId: string }[];
}

async function createIsolatedServer(): Promise<{ builtinPluginsDir: string; ctx: StelaxisServerContext }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p01-srv-'));
  tmpDirs.push(dir);
  const dataDir = path.join(dir, 'data');
  const builtinPluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(builtinPluginsDir, { recursive: true });
  const ctx = await createStelaxisServer({
    rootDir: dir,
    dataDir,
    builtinPluginsDir,
    userPluginsDir: path.join(dataDir, 'user-plugins'),
    dbPath: path.join(dataDir, 'stelaxis.db'),
  });
  return { builtinPluginsDir, ctx };
}

function writeMinimalPlugin(parentDir: string, id: string): void {
  const pluginDir = path.join(parentDir, id);
  fs.mkdirSync(path.join(pluginDir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, 'stelaxis.plugin.json'),
    JSON.stringify({
      id,
      name: `Fixture ${id}`,
      version: '1.0.0',
      apiVersion: '2',
      category: 'utility',
      description: 'P01 status guard fixture',
      entry: { server: './dist/server.mjs' },
      contributes: { navItems: [], topbarWidget: false, settings: [] },
      permissions: [],
    }),
  );
  fs.writeFileSync(path.join(pluginDir, 'dist', 'server.mjs'), 'export default { activate() {} };\n');
}

function seedRun(ctx: StelaxisServerContext, id: string, pluginId: string, status: RunStatus): void {
  ctx.runs.createRun({
    id, pluginId, kind: 'train', title: `Run ${id}`, status,
    providerId: 'ext.mock-provider', session: null, config: {}, metrics: {}, autoStop: true,
  });
}

function parseSseStelaxisEvents(raw: string): unknown[] {
  const parsed: unknown[] = [];
  for (const frame of raw.split('\n\n')) {
    const lines = frame.split('\n');
    if (!lines.some((line) => line.trim() === 'event: stelaxis')) continue;
    const dataLine = lines.find((line) => line.startsWith('data: '));
    if (dataLine) parsed.push(JSON.parse(dataLine.slice(6)));
  }
  return parsed;
}

describe('Phase 01 server HTTP status guard, capabilities boundary, and v2 event bus', () => {
  it('counts preflight and downloading in /api/core/health runsActive and excludes terminal states', async () => {
    const { ctx } = await createIsolatedServer();
    try {
      const initial = await ctx.app.inject({ method: 'GET', url: '/api/core/health', headers: HOST_HEADER });
      expect(initial.statusCode).toBe(200);
      expect(initial.json<{ ok: boolean; runsActive: number }>().runsActive).toBe(0);

      seedRun(ctx, 'run-preflight', 'ext.trainer', 'preflight');
      seedRun(ctx, 'run-downloading', 'ext.trainer', 'downloading');
      seedRun(ctx, 'run-completed', 'ext.trainer', 'completed');
      seedRun(ctx, 'run-stopped', 'ext.trainer', 'stopped');
      seedRun(ctx, 'run-failed', 'ext.trainer', 'failed');
      seedRun(ctx, 'run-idle', 'ext.trainer', 'idle');

      const withActive = await ctx.app.inject({ method: 'GET', url: '/api/core/health', headers: HOST_HEADER });
      expect(withActive.statusCode).toBe(200);
      expect(withActive.json<{ ok: boolean; runsActive: number }>()).toMatchObject({ ok: true, runsActive: 2 });

      ctx.runs.updateRun('run-preflight', { status: 'completed' });
      ctx.runs.updateRun('run-downloading', { status: 'failed' });

      const afterTerminal = await ctx.app.inject({ method: 'GET', url: '/api/core/health', headers: HOST_HEADER });
      expect(afterTerminal.statusCode).toBe(200);
      expect(afterTerminal.json<{ runsActive: number }>().runsActive).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it('blocks plugin disable with HTTP 409 during preflight/downloading and allows force: true', async () => {
    const { builtinPluginsDir, ctx } = await createIsolatedServer();
    try {
      const pluginId = 'ext.p01-guard';
      writeMinimalPlugin(builtinPluginsDir, pluginId);
      await ctx.plugins.discoverAndLoadAll();
      expect(ctx.plugins.getPlugin(pluginId)?.status).toBe('active');

      for (const [runId, status] of [['run-guard-pre', 'preflight'], ['run-guard-dl', 'downloading']] as const) {
        seedRun(ctx, runId, pluginId, status);
        const res = await ctx.app.inject({
          method: 'POST', url: `/api/core/plugins/${pluginId}/disable`, headers: HOST_HEADER, payload: {},
        });
        expect(res.statusCode).toBe(409);
        const body = res.json<ConflictDisableBody>();
        expect(body.ok).toBe(false);
        expect(body.code).toBe('PLUGIN_IN_USE');
        expect(body.activeRuns).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: runId, status, pluginId })]),
        );
        expect(ctx.plugins.getPlugin(pluginId)?.status).toBe('active');
        if (status === 'preflight') ctx.runs.updateRun(runId, { status: 'completed' });
      }

      const forceRes = await ctx.app.inject({
        method: 'POST', url: `/api/core/plugins/${pluginId}/disable`, headers: HOST_HEADER, payload: { force: true },
      });
      expect(forceRes.statusCode).toBe(200);
      expect(forceRes.json<{ ok: boolean; plugin: { status: string; enabled: boolean } }>()).toMatchObject({
        ok: true,
        plugin: { status: 'disabled', enabled: false },
      });
    } finally {
      await ctx.close();
    }
  });

  it('exposes P02 /api/core/capabilities fields and streams StelaxisEventV2Additions over event bus + SSE', async () => {
    const { ctx } = await createIsolatedServer();
    const abortCtrl = new AbortController();
    const timeout = setTimeout(() => abortCtrl.abort(), 4000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const mockStorage: StorageCloudProvider = {
        id: 'ext.mock-storage',
        displayName: 'Mock Storage',
        ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 1 }),
        listCachedModels: async () => [],
        evictCacheEntry: async () => false,
        archiveArtifacts: async () => ({ ok: true, destinations: [] }),
        checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
      };
      const mockWorkflow: WorkflowAutomationPort = {
        id: 'ext.mock-workflow',
        enqueue: async () => ({ queueId: 'q-1' }),
        listQueue: async () => [],
      };
      const dispStorage = ctx.registry.registerStorageProvider(mockStorage);
      const dispWorkflow = ctx.registry.registerWorkflowPort(mockWorkflow);

      const capRes = await ctx.app.inject({ method: 'GET', url: '/api/core/capabilities', headers: HOST_HEADER });
      expect(capRes.statusCode).toBe(200);
      const capBody = capRes.json<Record<string, unknown>>();
      expect(Object.keys(capBody).sort()).toEqual([
        'comfyWorkloads',
        'computeProviders',
        'datasetCollectors',
        'datasetProviders',
        'datasetTaggers',
        'hasDatasetProvider',
        'hasStorageProvider',
        'hasWorkflowPort',
        'storageProviders',
        'trainingEngines',
        'workflowPorts',
      ]);
      expect(capBody).toMatchObject({
        storageProviders: [{ id: 'ext.mock-storage', displayName: 'Mock Storage' }],
        workflowPorts: [{ id: 'ext.mock-workflow' }],
        hasStorageProvider: true,
        hasWorkflowPort: true,
      });
      dispStorage.dispose();
      dispWorkflow.dispose();

      const busReceived: StelaxisEventV2Additions[] = [];
      const subCache = ctx.events.on('storage.cache.changed', (ev) => busReceived.push(ev));
      const subCkpt = ctx.events.on('train.checkpoint.saved', (ev) => busReceived.push(ev));

      const baseUrl = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
      const sseRes = await fetch(`${baseUrl}/api/core/events`, { signal: abortCtrl.signal });
      expect(sseRes.status).toBe(200);
      reader = sseRes.body?.getReader();
      if (!reader) throw new Error('SSE response body reader is unavailable');

      const activeReader = reader;
      const decoder = new TextDecoder();
      let sseBuffer = '';
      const readUntil = async (predicate: (buf: string) => boolean): Promise<void> => {
        while (!predicate(sseBuffer)) {
          const chunk = await activeReader.read();
          if (chunk.done) break;
          sseBuffer += decoder.decode(chunk.value, { stream: true });
        }
      };

      await readUntil((buf) => buf.includes('event: connected'));

      const evCache: StelaxisEventV2Additions = { type: 'storage.cache.changed' };
      const evCkpt: StelaxisEventV2Additions = {
        type: 'train.checkpoint.saved',
        runId: 'run-v2-ckpt',
        step: 250,
        remotePath: '/content/output/step-250.safetensors',
        syncedLocalPath: '/local/output/step-250.safetensors',
      };
      ctx.events.emit(evCache);
      ctx.events.emit(evCkpt);

      await readUntil((buf) => parseSseStelaxisEvents(buf).length >= 2);
      expect(busReceived).toEqual([evCache, evCkpt]);
      expect(parseSseStelaxisEvents(sseBuffer)).toEqual([evCache, evCkpt]);

      subCache.dispose();
      subCkpt.dispose();
    } finally {
      clearTimeout(timeout);
      abortCtrl.abort();
      await reader?.cancel().catch(() => {});
      await ctx.close();
    }
  });

  it('blocks disable with HTTP 409 PLUGIN_IN_USE for preflight/downloading despite >50 newer completed runs', async () => {
    const { builtinPluginsDir, ctx } = await createIsolatedServer();
    try {
      const pluginId = 'ext.p01-history-guard';
      writeMinimalPlugin(builtinPluginsDir, pluginId);
      await ctx.plugins.discoverAndLoadAll();

      seedRun(ctx, 'run-hist-pre', pluginId, 'preflight');
      seedRun(ctx, 'run-hist-dl', pluginId, 'downloading');
      ctx.db.db
        .prepare('UPDATE runs SET started_at = started_at - 60000, updated_at = updated_at - 60000 WHERE id IN (?, ?)')
        .run('run-hist-pre', 'run-hist-dl');
      for (let i = 0; i < 60; i += 1) seedRun(ctx, `run-hist-done-${i}`, pluginId, 'completed');

      const recentIds = new Set(ctx.runs.listRuns({ limit: 50 }).map((r) => r.id));
      expect(recentIds.has('run-hist-pre')).toBe(false);
      expect(recentIds.has('run-hist-dl')).toBe(false);

      const healthRes = await ctx.app.inject({ method: 'GET', url: '/api/core/health', headers: HOST_HEADER });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json<{ ok: boolean; runsActive: number }>()).toMatchObject({ ok: true, runsActive: 2 });

      const summarize = (runs: ConflictDisableBody['activeRuns']) =>
        runs.map(({ id, status, pluginId: pId }) => ({ id, status, pluginId: pId })).sort((a, b) => a.id.localeCompare(b.id));
      const assertConflict = async (expected: { id: string; status: string; pluginId: string }[]): Promise<void> => {
        const res = await ctx.app.inject({
          method: 'POST', url: `/api/core/plugins/${pluginId}/disable`, headers: HOST_HEADER, payload: {},
        });
        expect(res.statusCode).toBe(409);
        const body = res.json<ConflictDisableBody>();
        expect(body.ok).toBe(false);
        expect(body.code).toBe('PLUGIN_IN_USE');
        expect(summarize(body.activeRuns)).toEqual(expected);
        expect(ctx.plugins.getPlugin(pluginId)?.status).toBe('active');
      };

      await assertConflict([
        { id: 'run-hist-dl', status: 'downloading', pluginId },
        { id: 'run-hist-pre', status: 'preflight', pluginId },
      ]);
      ctx.runs.updateRun('run-hist-pre', { status: 'completed' });
      await assertConflict([{ id: 'run-hist-dl', status: 'downloading', pluginId }]);
    } finally {
      await ctx.close();
    }
  });
});
