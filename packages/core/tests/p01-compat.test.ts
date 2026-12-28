import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES, PARAM_CONFLICT_MESSAGE_MAX_LENGTH,
  ModelProfileSchema, PluginManifestSchema, estimateModelProfileVram,
  isActiveRunStatus, isTerminalRunStatus,
  type StelaxisEvent, type PluginManifestInput, type RunStatus,
  type StorageCloudProvider, type WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoreCapabilityRegistry, EventBus, StelaxisDatabase,
  PluginInUseError, PluginManager, RunOrchestrator,
} from '../src/index.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p01-compat-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

function createStorageProvider(id: string, tag: string): StorageCloudProvider {
  return {
    id, displayName: `Storage ${tag}`,
    async ensureAssetsOnSession(req) { return { ok: true, resolvedPaths: { transformer: `${req.remoteTargetDir}/${tag}` }, cacheHits: 1, downloadedBytes: 0, elapsedMs: 5 }; },
    async listCachedModels() { return [{ key: `${id}:k1`, repoOrUrl: `org/${tag}`, sizeBytes: 128, location: `/cache/${tag}`, updatedAt: 1 }]; },
    async evictCacheEntry(key) { return key === `${id}:k1`; },
    async archiveArtifacts(req) { return { ok: true, destinations: [{ target: 'local', path: `${req.localArtifactDir}/${tag}` }] }; },
    async checkSourceAccess(opts) { return { ok: opts.repoOrUrl.length > 0, detail: `${tag}:${opts.sourceType}` }; },
  };
}

function createWorkflowPort(id: string, prefix: string): WorkflowAutomationPort {
  const items: { id: string; title: string; status: 'queued'; createdAt: number }[] = [];
  return {
    id,
    async enqueue(req) { const queueId = `${prefix}-${items.length + 1}`; items.push({ id: queueId, title: req.title, status: 'queued', createdAt: 10 }); return { queueId }; },
    async listQueue() { return [...items]; },
  };
}

function createFixturePlugin(parentDir: string, manifest: Record<string, unknown>, serverCode: string): string {
  const id = String(manifest.id);
  const dir = path.join(parentDir, id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), serverCode);
  return dir;
}

describe('P01 external @stelaxis/plugin-sdk consumption & CoreCapabilityRegistry v2 slots', () => {
  it('consumes @stelaxis/plugin-sdk v2 exports cleanly from external package @stelaxis/core', () => {
    expect(PARAM_CONFLICT_MESSAGE_MAX_LENGTH).toBe(60);
    expect(ACTIVE_RUN_STATUSES).toContain('preflight');
    expect(ACTIVE_RUN_STATUSES).toContain('downloading');
    expect(TERMINAL_RUN_STATUSES).toEqual(['completed', 'stopped', 'failed']);
    expect(isActiveRunStatus('preflight')).toBe(true);
    expect(isTerminalRunStatus('completed')).toBe(true);

    const profile = ModelProfileSchema.parse({
      id: 'ext.model-v2', name: 'Ext Model', family: 'dit', engineAdapter: 'headless',
      assets: [{ role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'org/ext' }],
      vram: { baseModelGb: 14, quantizedModelGb: 8, minSupportedVramGb: 12, recommendedVramGb: 24 },
      capabilities: {}, defaults: {},
    });
    expect(estimateModelProfileVram(profile).modelGb).toBe(8);
    const manifestInput: PluginManifestInput = {
      id: 'ext.storage-check', name: 'Storage Check', version: '2.0.0', apiVersion: '2',
      category: 'storage', entry: { server: './dist/server.mjs' }, contributes: { group: 'storage' },
    };
    expect(PluginManifestSchema.parse(manifestInput).apiVersion).toBe('2');
  });

  it('handles absent, multi-slot, duplicate-ID, dispose, and same-reference guard for storage & workflow slots', async () => {
    const reg = new CoreCapabilityRegistry();
    expect(reg.getStorageProvider()).toBeNull();
    expect(reg.getStorageProvider('missing')).toBeNull();
    expect(reg.listStorageProviders()).toEqual([]);
    expect(reg.getWorkflowPort()).toBeNull();
    expect(reg.getWorkflowPort('missing')).toBeNull();
    expect(reg.listWorkflowPorts()).toEqual([]);

    const stA1 = createStorageProvider('ext.storage-a', 'a1');
    const stB = createStorageProvider('ext.storage-b', 'b1');
    const stA2 = createStorageProvider('ext.storage-a', 'a2');
    const dStA1 = reg.registerStorageProvider(stA1);
    const dStB = reg.registerStorageProvider(stB);

    expect(reg.getStorageProvider()).toBe(stA1);
    expect(reg.getStorageProvider('ext.storage-b')).toBe(stB);
    expect(reg.getStorageProvider('unknown')).toBeNull();
    expect(reg.listStorageProviders().map((p) => p.id)).toEqual(['ext.storage-a', 'ext.storage-b']);
    expect(() => reg.registerStorageProvider(stA2)).toThrow(/已被其他活跃插件占用/);

    // Dispose stA1, re-register stA2 under same ID; stale dStA1.dispose() must NOT delete stA2
    dStA1.dispose();
    expect(reg.getStorageProvider('ext.storage-a')).toBeNull();
    expect(reg.getStorageProvider()).toBe(stB);
    const dStA2 = reg.registerStorageProvider(stA2);
    dStA1.dispose();
    const activeSt = reg.getStorageProvider('ext.storage-a');
    expect(activeSt).toBe(stA2);
    expect((await activeSt?.listCachedModels())?.[0]?.location).toBe('/cache/a2');
    dStA2.dispose();
    dStB.dispose();
    expect(reg.getStorageProvider()).toBeNull();
    expect(reg.listStorageProviders()).toEqual([]);

    const wfA1 = createWorkflowPort('ext.wf-a', 'a1');
    const wfB = createWorkflowPort('ext.wf-b', 'b1');
    const wfA2 = createWorkflowPort('ext.wf-a', 'a2');
    const dWfA1 = reg.registerWorkflowPort(wfA1);
    const dWfB = reg.registerWorkflowPort(wfB);

    expect(reg.getWorkflowPort()).toBe(wfA1);
    expect(reg.getWorkflowPort('ext.wf-b')).toBe(wfB);
    expect(reg.getWorkflowPort('unknown')).toBeNull();
    expect(reg.listWorkflowPorts().map((p) => p.id)).toEqual(['ext.wf-a', 'ext.wf-b']);
    expect(() => reg.registerWorkflowPort(wfA2)).toThrow(/已被其他活跃插件占用/);

    dWfA1.dispose();
    expect(reg.getWorkflowPort('ext.wf-a')).toBeNull();
    expect(reg.getWorkflowPort()).toBe(wfB);
    const dWfA2 = reg.registerWorkflowPort(wfA2);
    dWfA1.dispose();
    const activeWf = reg.getWorkflowPort('ext.wf-a');
    expect(activeWf).toBe(wfA2);
    expect((await activeWf?.enqueue({ kind: 'train_single', title: 'Job', payload: {} }))?.queueId).toBe('a2-1');
    dWfA2.dispose();
    dWfB.dispose();
    expect(reg.getWorkflowPort()).toBeNull();
    expect(reg.listWorkflowPorts()).toEqual([]);
  });
});

describe('P01 PluginManager v1/v2 loading, activation priority & auto-dispose', () => {
  it('activates categories in strict priority order (storage:15, automation:45) and disposes slots on disable', async () => {
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'plugins');
    fs.mkdirSync(builtinDir, { recursive: true });

    // Reverse alphabetical IDs relative to activation priority to rule out directory-order coincidence
    const emitNotify = `ctx.events.emit({ type: 'notification', level: 'info', title: ctx.pluginId });`;
    const defs: { id: string; category: string; apiVersion?: string; group?: string; code: string }[] = [
      { id: 'ext.a-util', category: 'utility', code: `export default { activate(ctx) { ctx.events.emit({ type: 'notification', level: 'info', title: ctx.pluginId, body: 'wf=' + (ctx.registry.getWorkflowPort('ext.b-auto') !== null) }); } };` },
      {
        id: 'ext.b-auto', category: 'automation', apiVersion: '2', group: 'automation',
        code: `export default { activate(ctx) { ctx.registry.registerWorkflowPort({ id: 'ext.b-auto', enqueue: async () => ({ queueId: 'q-1' }), listQueue: async () => [{ id: 'q-1', title: 'T', status: 'queued', createdAt: 1 }] }); ctx.events.emit({ type: 'workflow.queue.updated', activeCount: 0, queuedCount: 1 }); ${emitNotify} } };`,
      },
      { id: 'ext.c-work', category: 'workload', apiVersion: '1', code: `export default { activate(ctx) { ${emitNotify} } };` },
      { id: 'ext.d-eng', category: 'training-engine', apiVersion: '1', code: `export default { activate(ctx) { ${emitNotify} } };` },
      { id: 'ext.e-ds', category: 'dataset', apiVersion: '1', code: `export default { activate(ctx) { ctx.events.emit({ type: 'notification', level: 'info', title: ctx.pluginId, body: 'store=' + (ctx.registry.getStorageProvider('ext.f-store') !== null) }); } };` },
      {
        id: 'ext.f-store', category: 'storage', apiVersion: '2', group: 'storage',
        code: `export default { activate(ctx) { ctx.registry.registerStorageProvider({ id: 'ext.f-store', displayName: 'Fixture Store', ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 1 }), listCachedModels: async () => [{ key: 'k', repoOrUrl: 'org/m', sizeBytes: 10, location: '/c', updatedAt: 1 }], evictCacheEntry: async () => true, archiveArtifacts: async () => ({ ok: true, destinations: [] }), checkSourceAccess: async () => ({ ok: true, detail: 'ok' }) }); ctx.events.emit({ type: 'storage.cache.changed' }); ${emitNotify} } };`,
      },
      { id: 'ext.g-comp', category: 'compute-provider', apiVersion: '1', code: `export default { activate(ctx) { ${emitNotify} } };` },
    ];

    for (const d of defs) {
      const manifest: Record<string, unknown> = {
        id: d.id, name: d.id, version: '1.0.0', category: d.category,
        entry: { server: './dist/server.mjs' }, contributes: d.group ? { group: d.group } : {},
      };
      if (d.apiVersion) manifest.apiVersion = d.apiVersion;
      if (d.apiVersion === '2') manifest.settingsSchemaVersion = 2;
      createFixturePlugin(builtinDir, manifest, d.code);
    }

    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const registry = new CoreCapabilityRegistry();
    const runs = new RunOrchestrator(db, events);
    const pm = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: path.join(root, 'user'), appDataRoot: root },
      db, events, registry, runs,
    );

    const order: string[] = [];
    const bodies = new Map<string, string | undefined>();
    const v2Seen: StelaxisEvent['type'][] = [];
    events.on('notification', (ev) => { order.push(ev.title); bodies.set(ev.title, ev.body); });
    events.on('storage.cache.changed', (ev) => v2Seen.push(ev.type));
    events.on('workflow.queue.updated', (ev) => v2Seen.push(ev.type));

    const loaded = await pm.discoverAndLoadAll();
    expect(loaded).toHaveLength(7);
    expect(loaded.every((p) => p.status === 'active')).toBe(true);
    expect(pm.getPlugin('ext.a-util')?.manifest.apiVersion).toBe('1');
    expect(pm.getPlugin('ext.f-store')?.manifest.apiVersion).toBe('2');
    expect(pm.getPlugin('ext.b-auto')?.manifest.apiVersion).toBe('2');
    expect(order).toEqual(['ext.g-comp', 'ext.f-store', 'ext.e-ds', 'ext.d-eng', 'ext.c-work', 'ext.b-auto', 'ext.a-util']);
    expect(bodies.get('ext.e-ds')).toBe('store=true');
    expect(bodies.get('ext.a-util')).toBe('wf=true');
    expect(v2Seen).toEqual(['storage.cache.changed', 'workflow.queue.updated']);
    expect(registry.getStorageProvider('ext.f-store')?.displayName).toBe('Fixture Store');
    expect(await registry.getWorkflowPort('ext.b-auto')?.listQueue()).toHaveLength(1);

    await pm.disablePlugin('ext.f-store');
    expect(registry.getStorageProvider('ext.f-store')).toBeNull();
    expect(registry.getStorageProvider()).toBeNull();
    expect(registry.listStorageProviders()).toEqual([]);

    await pm.disablePlugin('ext.b-auto');
    expect(registry.getWorkflowPort('ext.b-auto')).toBeNull();
    expect(registry.getWorkflowPort()).toBeNull();
    expect(registry.listWorkflowPorts()).toEqual([]);

    await pm.enablePlugin('ext.f-store');
    await pm.enablePlugin('ext.b-auto');
    expect(registry.listStorageProviders().map((p) => p.id)).toEqual(['ext.f-store']);
    expect(registry.listWorkflowPorts().map((p) => p.id)).toEqual(['ext.b-auto']);

    await pm.shutdownAll();
    db.close();
  });
});

describe('P01 RunOrchestrator preflight/downloading 409 lock & terminal anti-regression guard', () => {
  it('blocks plugin disable with PluginInUseError on preflight/downloading and rejects terminal regression', async () => {
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'plugins');
    fs.mkdirSync(builtinDir, { recursive: true });
    createFixturePlugin(builtinDir, { id: 'ext.runner', name: 'Runner', version: '2.0.0', apiVersion: '2', category: 'workload', entry: { server: './dist/server.mjs' } }, 'export default { activate() {} };');
    createFixturePlugin(builtinDir, { id: 'ext.prov', name: 'Prov', version: '1.0.0', apiVersion: '1', category: 'compute-provider', entry: { server: './dist/server.mjs' } }, 'export default { activate() {} };');

    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const runs = new RunOrchestrator(db, events);
    const pm = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: path.join(root, 'user'), appDataRoot: root },
      db, events, new CoreCapabilityRegistry(), runs,
    );
    await pm.discoverAndLoadAll();

    const mkRun = (id: string, status: RunStatus) => runs.createRun({
      id, pluginId: 'ext.runner', kind: 'train', title: `Run ${status}`,
      status, providerId: 'ext.prov', session: null, config: {}, metrics: {}, autoStop: true,
    });
    mkRun('r-pre', 'preflight');
    mkRun('r-dl', 'downloading');
    mkRun('r-idle', 'idle');

    // Matches /api/core/health active-run filter logic (HTTP endpoint itself is verified in apps/server/tests)
    const activeRuns = runs.listRuns({ limit: 50 }).filter((r) => isActiveRunStatus(r.status));
    expect(activeRuns.map((r) => r.status).sort()).toEqual(['downloading', 'preflight']);
    expect(runs.listActiveRunsForPlugin('ext.runner').map((r) => r.status).sort()).toEqual(['downloading', 'preflight']);

    for (const targetPlugin of ['ext.runner', 'ext.prov']) {
      let caught: unknown = null;
      try { await pm.disablePlugin(targetPlugin); } catch (err) { caught = err; }
      expect(caught).toBeInstanceOf(PluginInUseError);
      if (caught instanceof PluginInUseError) {
        expect(caught.code).toBe('PLUGIN_IN_USE');
        expect(caught.activeRuns.map((r) => r.status).sort()).toEqual(['downloading', 'preflight']);
      }
    }

    mkRun('r-fail-src', 'running');
    const terminalTargets: readonly { id: string; terminal: 'completed' | 'stopped' | 'failed' }[] = [
      { id: 'r-pre', terminal: 'completed' },
      { id: 'r-dl', terminal: 'stopped' },
      { id: 'r-fail-src', terminal: 'failed' },
    ];
    for (const { id, terminal } of terminalTargets) {
      const done = runs.updateRun(id, { status: terminal });
      expect(done?.status).toBe(terminal);
      expect(done?.finishedAt).not.toBeNull();
      for (const regressTo of ['preflight', 'downloading'] as const) {
        const guarded = runs.updateRun(id, { status: regressTo });
        expect(guarded?.status).toBe(terminal);
        expect(guarded?.finishedAt).toBe(done?.finishedAt);
      }
    }

    expect(runs.listActiveRunsForPlugin('ext.runner')).toEqual([]);
    expect((await pm.disablePlugin('ext.runner')).status).toBe('disabled');
    await pm.shutdownAll();
    db.close();
  });
});
