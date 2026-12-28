import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  PluginDescriptor, PluginDiagnosticItem, PluginGroupSummary, PluginManifest,
  SidebarNavItem, StorageCloudProvider, TrainingEngine, WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { createStelaxisServer } from '../src/app.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HOST = { host: '127.0.0.1:8675' };
const GROUPS = ['compute', 'storage', 'training', 'comfyui', 'automation', 'system'];
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const mkTmp = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

function readBuiltinManifests(): { manifest: PluginManifest; raw: string }[] {
  const dir = path.join(REPO_ROOT, 'plugins');
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(dir, d.name, 'stelaxis.plugin.json'))
    .filter((f) => fs.existsSync(f))
    .map((f) => { const raw = fs.readFileSync(f, 'utf8'); return { manifest: JSON.parse(raw) as PluginManifest, raw }; })
    .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
}

function writePluginDir(parentDir: string, manifest: PluginManifest, serverCode = 'export default { activate() {} };\n', rawJson?: string): void {
  const dir = path.join(parentDir, manifest.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), rawJson ?? `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  for (const [rel, code] of [[manifest.entry.server, serverCode], [manifest.entry.client, 'export default {};\n']] as const) {
    if (!rel) continue;
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), code, 'utf8');
  }
}

const stubServer = (category: PluginManifest['category'],id?:string): string => {
  if (id === 'stelaxis.dataset-tagger') return "export default { activate(ctx) { ctx.registry.registerDatasetTaggerProvider({id:ctx.pluginId}); } };";
  if (id === 'stelaxis.dataset-collector') return "export default { activate(ctx) { ctx.registry.registerDatasetCollectorProvider({id:ctx.pluginId}); } };";
  if (id === 'stelaxis.workload-comfyui') return "export default { activate(ctx) { ctx.registry.registerComfyWorkload({id:ctx.pluginId}); } };";
  if (category === 'compute-provider') return "export default { activate(ctx) { ctx.registry.registerComputeProvider({ id: ctx.pluginId, displayName: ctx.manifest.name, getOverview: async () => ({ providerId: ctx.pluginId, connected: false, canMutate: false, accounts: [], sessions: [], forwards: [] }), acquire: async () => { throw new Error('unused'); }, release: async () => {}, extend: async () => ({ ok: true }), exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }), uploadFile: async () => {}, downloadFile: async () => {}, openPortForward: async () => { throw new Error('unused'); }, closePortForward: async () => {} }); } };\n";
  if (category === 'dataset') return "export default { activate(ctx) { ctx.registry.registerDatasetProvider({ id: ctx.pluginId, listDatasets: async () => [], getDataset: async () => null }); } };\n";
  if (category === 'training-engine') return "export default { activate(ctx) { ctx.registry.registerTrainingEngine({ id: ctx.pluginId, displayName: ctx.manifest.name, description: ctx.manifest.description, getVersionInfo: async () => ({ pinnedRef: 'stub', mode: 'pinned' }), listRecipes: async () => [], importRecipe: async (r) => r, buildInstallScript: () => '', buildJobFiles: () => [], buildLaunchScript: () => '', parseLogLine: () => null }); } };\n";
  if (category === 'storage') return "export default { activate(ctx) { ctx.registry.registerStorageProvider({ id: ctx.pluginId, displayName: ctx.manifest.name, ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 0 }), listCachedModels: async () => [], evictCacheEntry: async () => false, archiveArtifacts: async () => ({ ok: false, destinations: [], error: 'Phase 12' }), checkSourceAccess: async () => ({ ok: true, detail: 'ok' }) }); } };\n";
  if (category === 'automation') return "export default { activate(ctx) { ctx.registry.registerWorkflowPort({ id: ctx.pluginId, enqueue: async () => ({ queueId: 'stub' }), listQueue: async () => [] }); } };\n";
  return 'export default { activate() {} };\n';
};

const mkStorage = (id: string, count: number, err?: string): StorageCloudProvider => ({
  id, displayName: `Storage ${id}`,
  ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 0 }),
  listCachedModels: async () => { if (err) throw new Error(err); return Array.from({ length: count }, (_, i) => ({ key: `${id}-${i}`, repoOrUrl: `o/m-${i}`, sizeBytes: 1, location: '/c', updatedAt: 1 })); },
  evictCacheEntry: async () => true, archiveArtifacts: async () => ({ ok: true, destinations: [] }), checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
});

const mkWorkflow = (id: string, count: number, err?: string): WorkflowAutomationPort => ({
  id, enqueue: async () => ({ queueId: `${id}-q1` }),
  listQueue: async () => { if (err) throw new Error(err); return Array.from({ length: count }, (_, i) => ({ id: `${id}-q${i}`, title: `J${i}`, status: 'queued' as const, createdAt: 1 })); },
});

const mkEngine = (id: string, profiles: boolean): TrainingEngine => ({
  id, displayName: `Engine ${id}`, description: `Desc ${id}`,
  getVersionInfo: async () => ({ pinnedRef: 'main', mode: 'branch' }),
  listRecipes: async () => [], importRecipe: async (r) => r,
  buildInstallScript: () => '', buildJobFiles: () => [], buildLaunchScript: () => '', parseLogLine: () => null,
  ...(profiles ? { listModelProfiles: async () => [] } : {}),
});

function walkSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkSourceFiles(full));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name)) out.push(full);
  }
  return out;
}

describe('P02 discovery API, 0/multi-plugin matrix, 409 guards, and zero hardcodes', () => {
  it('degrades gracefully with 200 OK when zero plugins are loaded', async () => {
    const rootDir = mkTmp('stelaxis-p02-zero-');
    const ctx = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'data') });
    try {
      await ctx.plugins.discoverAndLoadAll();
      const capRes = await ctx.app.inject({ method: 'GET', url: '/api/core/capabilities', headers: HOST });
      expect(capRes.statusCode).toBe(200);
      expect(capRes.json()).toEqual({
        datasetTaggers: [], datasetCollectors: [], comfyWorkloads: [],
        computeProviders: [], trainingEngines: [], datasetProviders: [], storageProviders: [], workflowPorts: [],
        hasDatasetProvider: false, hasStorageProvider: false, hasWorkflowPort: false,
      });

      const diagRes = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(diagRes.statusCode).toBe(200);
      const diag = diagRes.json() as { ok: boolean; checks: PluginDiagnosticItem[] };
      expect(diag.ok).toBe(true);
      expect(diag.checks.find((c) => c.id === 'storage:none')).toMatchObject({ ok: true, severity: 'info' });
      expect(diag.checks.find((c) => c.id === 'automation:none')).toMatchObject({ ok: true, severity: 'info' });

      const plugRes = await ctx.app.inject({ method: 'GET', url: '/api/core/plugins', headers: HOST });
      expect(plugRes.statusCode).toBe(200);
      const plugs = plugRes.json() as { plugins: PluginDescriptor[]; groups: PluginGroupSummary[]; navigation: SidebarNavItem[] };
      expect(plugs.plugins).toEqual([]);
      expect(plugs.navigation).toEqual([]);
      expect(plugs.groups.map((g) => g.id)).toEqual(GROUPS);
      expect(plugs.groups.every((g) => g.totalCount === 0 && g.activeCount === 0 && g.pluginIds.length === 0)).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('loads all official plugins with accurate group separation, navigation, and capabilities', async () => {
    const entries = readBuiltinManifests();
    const manifests = entries.map((e) => e.manifest);
    expect(manifests).toHaveLength(11);
    expect(manifests.every((m) => m.apiVersion === '3')).toBe(true);
    expect(manifests.find((m) => m.id === 'stelaxis.storage-cloud')).toMatchObject({
      apiVersion: '3',
      category: 'storage',
      contributes: expect.objectContaining({ group: 'storage' }),
    });
    expect(manifests.find((m) => m.id === 'stelaxis.workflow-automation')).toMatchObject({
      apiVersion: '3',
      category: 'automation',
      contributes: expect.objectContaining({ group: 'automation' }),
    });
    const stageRoot = mkTmp('stelaxis-p02-official-');
    const builtinPluginsDir = path.join(stageRoot, 'plugins');
    for (const e of entries) writePluginDir(builtinPluginsDir, e.manifest, stubServer(e.manifest.category,e.manifest.id), e.raw);
    const ctx = await createStelaxisServer({ rootDir: stageRoot, dataDir: path.join(stageRoot, 'data'), builtinPluginsDir });
    try {
      await ctx.plugins.discoverAndLoadAll();
      const plugRes = await ctx.app.inject({ method: 'GET', url: '/api/core/plugins', headers: HOST });
      expect(plugRes.statusCode).toBe(200);
      const body = plugRes.json() as { plugins: PluginDescriptor[]; groups: PluginGroupSummary[]; navigation: SidebarNavItem[] };
      expect(body.plugins.map((p) => p.manifest.id)).toEqual(manifests.map((m) => m.id));
      expect(body.groups.map((g) => g.id)).toEqual(GROUPS);
      for (const gid of GROUPS) {
        const expected = manifests.filter((m) => m.contributes.group === gid).map((m) => m.id);
        const grp = body.groups.find((g) => g.id === gid)!;
        expect(grp.pluginIds).toEqual(expected);
        expect(grp.totalCount).toBe(expected.length);
        expect(grp.activeCount).toBe(expected.length);
      }
      const workloads = manifests.filter((m) => m.category === 'workload').map((m) => m.id);
      expect(workloads).toHaveLength(2);
      expect(body.groups.find((g) => g.id === 'storage')!.pluginIds).toEqual(['stelaxis.storage-cloud']);
      expect(body.groups.find((g) => g.id === 'training')!.pluginIds.filter((id) => workloads.includes(id))).toHaveLength(1);
      expect(body.groups.find((g) => g.id === 'comfyui')!.pluginIds.filter((id) => workloads.includes(id))).toHaveLength(1);
      const expectedNavKeys = manifests
        .flatMap((m) => m.contributes.navItems.filter((n) => !n.hiddenInSidebar).map((n) => ({ ...n, pluginId: m.id })))
        .sort((a, b) => (a.order - b.order) || a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id))
        .map((n) => `${n.pluginId}:${n.id}`);
      expect(body.navigation.map((n) => `${n.pluginId}:${n.id}`)).toEqual(expectedNavKeys);

      const capRes = await ctx.app.inject({ method: 'GET', url: '/api/core/capabilities', headers: HOST });
      expect(capRes.statusCode).toBe(200);
      expect(capRes.json()).toMatchObject({
        hasDatasetProvider: true, hasStorageProvider: true, hasWorkflowPort: true,
        storageProviders: [{ id: 'stelaxis.storage-cloud', displayName: '模型与存储' }],
        workflowPorts: [{ id: 'stelaxis.workflow-automation' }],
        datasetTaggers:[{id:'stelaxis.dataset-tagger'}],
        datasetCollectors:[{id:'stelaxis.dataset-collector'}],
        comfyWorkloads:[{id:'stelaxis.workload-comfyui'}],
      });
      const caps = capRes.json() as {
        computeProviders: { id: string }[];
        trainingEngines: { id: string; supportsModelProfiles: boolean }[];
        datasetProviders: { id: string }[];
      };
      expect(caps.computeProviders).toHaveLength(1);
      expect(caps.datasetProviders).toHaveLength(1);
      expect(caps.trainingEngines).toHaveLength(3);
      expect(caps.trainingEngines.map(e=>e.id)).toContain('stelaxis.training-engine');
      expect(caps.trainingEngines.every((e) => e.supportsModelProfiles === false)).toBe(true);
    } finally {
      await ctx.close();
    }
  }, 30_000);

  it('filters hiddenInSidebar while retaining details, exposes storage/workflow capabilities, and degrades thrown diagnostics to warning', async () => {
    const rootDir = mkTmp('stelaxis-p02-multi-');
    const dataDir = path.join(rootDir, 'data');
    writePluginDir(path.join(dataDir, 'user-plugins'), {
      id: 'ext.sample-canvas', name: 'Sample Canvas', version: '1.0.0', apiVersion: '1', category: 'workload', description: 'Hidden nav check',
      entry: { server: './dist/server.mjs', client: './dist/client.mjs' },
      contributes: {
        group: 'comfyui',
        navItems: [
          { id: 'main', label: 'Main', path: '/p/ext.sample-canvas', icon: 'Sparkles', order: 10, section: 'workspace' },
          { id: 'secret', label: 'Hidden', path: '/p/ext.sample-canvas/internal', icon: 'Wrench', order: 20, section: 'workspace', hiddenInSidebar: true },
        ],
        topbarWidget: false, settings: [],
      },
      permissions: [],
    });

    const ctx = await createStelaxisServer({ rootDir, dataDir });
    try {
      await ctx.plugins.discoverAndLoadAll();
      ctx.registry.registerTrainingEngine(mkEngine('ext.eng-profiles', true));
      ctx.registry.registerTrainingEngine(mkEngine('ext.eng-legacy', false));
      ctx.registry.registerStorageProvider(mkStorage('ext.st-ok', 2));
      ctx.registry.registerWorkflowPort(mkWorkflow('ext.wf-ok', 3));

      const plugs = (await ctx.app.inject({ method: 'GET', url: '/api/core/plugins', headers: HOST })).json() as {
        plugins: PluginDescriptor[]; navigation: SidebarNavItem[]; groups: PluginGroupSummary[];
      };
      expect(plugs.navigation.map((n) => `${n.pluginId}:${n.id}`)).toEqual(['ext.sample-canvas:main']);
      expect(plugs.plugins[0]!.manifest.contributes.navItems.map((n) => n.id)).toEqual(['main', 'secret']);
      expect(plugs.groups.find((g) => g.id === 'comfyui')!.plugins[0]!.manifest.contributes.navItems).toHaveLength(2);

      const caps = (await ctx.app.inject({ method: 'GET', url: '/api/core/capabilities', headers: HOST })).json() as {
        trainingEngines: { id: string; supportsModelProfiles: boolean }[];
        storageProviders: { id: string; displayName: string }[];
        workflowPorts: { id: string }[];
        hasStorageProvider: boolean;
        hasWorkflowPort: boolean;
      };
      expect(caps.trainingEngines.map((e) => [e.id, e.supportsModelProfiles])).toEqual([['ext.eng-profiles', true], ['ext.eng-legacy', false]]);
      expect(caps.storageProviders).toEqual([{ id: 'ext.st-ok', displayName: 'Storage ext.st-ok' }]);
      expect(caps.workflowPorts).toEqual([{ id: 'ext.wf-ok' }]);
      expect(caps.hasStorageProvider).toBe(true);
      expect(caps.hasWorkflowPort).toBe(true);

      const okRes = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(okRes.statusCode).toBe(200);
      const okDiag = okRes.json() as { ok: boolean; checks: PluginDiagnosticItem[] };
      expect(okDiag.ok).toBe(true);
      expect(okDiag.checks.find((c) => c.id === 'storage:summary')).toMatchObject({ ok: true, severity: 'ok', detail: expect.stringContaining('2') });
      expect(okDiag.checks.find((c) => c.id === 'automation:summary')).toMatchObject({ ok: true, severity: 'ok', detail: expect.stringContaining('3') });

      ctx.registry.registerStorageProvider(mkStorage('ext.st-fail', 0, 'storage cache offline'));
      ctx.registry.registerWorkflowPort(mkWorkflow('ext.wf-fail', 0, 'workflow queue offline'));
      const warnRes = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(warnRes.statusCode).toBe(200);
      const warnDiag = warnRes.json() as { ok: boolean; checks: PluginDiagnosticItem[] };
      expect(warnDiag.ok).toBe(false);
      expect(warnDiag.checks.some((c) => !c.ok && c.severity === 'warning' && c.detail.includes('storage cache offline'))).toBe(true);
      expect(warnDiag.checks.some((c) => !c.ok && c.severity === 'warning' && c.detail.includes('workflow queue offline'))).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('returns HTTP 409 PLUGIN_IN_USE for preflight/downloading runs and blocks _schemaVersion tampering', async () => {
    const rootDir = mkTmp('stelaxis-p02-guards-');
    const dataDir = path.join(rootDir, 'data');
    const pluginId = 'ext.guard-target';
    writePluginDir(path.join(dataDir, 'user-plugins'), {
      id: pluginId, name: 'Guard Target', version: '1.0.0', apiVersion: '1', category: 'workload', description: '',
      entry: { server: './dist/server.mjs' }, contributes: { group: 'training', navItems: [], topbarWidget: false, settings: [] }, permissions: [],
    });

    const ctx = await createStelaxisServer({ rootDir, dataDir });
    try {
      await ctx.plugins.discoverAndLoadAll();
      for (const status of ['preflight', 'downloading'] as const) {
        const runId = `run-${status}`;
        ctx.runs.createRun({ id: runId, pluginId, kind: 'train', title: `Job ${status}`, status, providerId: 'ext.none', session: null, config: {}, metrics: {}, autoStop: true });
        for (const action of ['disable', 'uninstall'] as const) {
          const res = await ctx.app.inject({ method: 'POST', url: `/api/core/plugins/${pluginId}/${action}`, headers: HOST, payload: {} });
          expect(res.statusCode).toBe(409);
          expect(res.json()).toMatchObject({ ok: false, code: 'PLUGIN_IN_USE', activeRuns: [expect.objectContaining({ id: runId, status, pluginId })] });
        }
        ctx.runs.updateRun(runId, { status: 'completed' });
      }
      expect((await ctx.app.inject({ method: 'POST', url: `/api/core/plugins/${pluginId}/disable`, headers: HOST, payload: {} })).statusCode).toBe(200);
      expect((await ctx.app.inject({ method: 'POST', url: `/api/core/plugins/${pluginId}/uninstall`, headers: HOST, payload: {} })).statusCode).toBe(200);

      ctx.db.commitMigratedSettings('core', { targetVersion: 2 });
      const badVer = await ctx.app.inject({ method: 'PUT', url: '/api/core/settings/core', headers: HOST, payload: { theme: 'dark', _schemaVersion: 999 } });
      expect(badVer.statusCode).toBe(400);
      expect(ctx.db.getScopeSchemaVersion('core')).toBe(2);
      expect(ctx.db.getSetting('core', 'theme', 'unset')).toBe('unset');
      const settingsList = (await ctx.app.inject({ method: 'GET', url: '/api/core/settings', headers: HOST })).json() as {
        scopes: { scope: string; values: Record<string, unknown> }[];
      };
      expect(Object.prototype.hasOwnProperty.call(settingsList.scopes.find((s) => s.scope === 'core')!.values, '_schemaVersion')).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  it('keeps zero hardcoded official plugin IDs across web, server, and pluginGrouping (HOST_PLUGIN_ID_HARDCODES=0)', () => {
    const officialIds = readBuiltinManifests().map((e) => e.manifest.id);
    expect(officialIds).toHaveLength(11);
    expect(officialIds).toContain('stelaxis.storage-cloud');
    expect(officialIds).toContain('stelaxis.workflow-automation');
    const files = [
      ...walkSourceFiles(path.join(REPO_ROOT, 'apps', 'web', 'src')),
      ...walkSourceFiles(path.join(REPO_ROOT, 'apps', 'server', 'src')),
      path.join(REPO_ROOT, 'packages', 'core', 'src', 'plugins', 'pluginGrouping.ts'),
    ].filter((f) => fs.existsSync(f));
    expect(files.length).toBeGreaterThan(0);
    const hits = files.flatMap((file) =>
      officialIds.filter((id) => fs.readFileSync(file, 'utf8').includes(id)).map((id) => `${path.relative(REPO_ROOT, file)} -> ${id}`),
    );
    expect(hits).toEqual([]);
  });
});
