import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StelaxisEvent, PluginDescriptor } from '@stelaxis/plugin-sdk';
import { createStelaxisServer } from '../src/app.js';

const execFileAsync = promisify(execFile);

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const hostHeaders = { host: '127.0.0.1:8675' };
const ids = [
  'provider-colab', 'storage-cloud', 'dataset-studio', 'dataset-collector', 'dataset-tagger',
  'training-engine', 'trainer-studio', 'workload-comfyui', 'workflow-automation',
] as const;
type PluginName = typeof ids[number];
const related = ['provider-colab', 'training-engine', 'trainer-studio'] as const;
const topologies: Array<[string, readonly PluginName[]]> = [
  ['zero plugins', []],
  ['trainer only', ['trainer-studio']],
  ['without tagger', ['dataset-studio','dataset-collector']],
  ['without collector', ['dataset-studio','dataset-tagger']],
  ['training and compute only', related],
  ['ComfyUI and compute only', ['provider-colab', 'workload-comfyui']],
  ['without storage', ids.filter((id) => id !== 'storage-cloud')],
  ['without automation', ids.filter((id) => id !== 'workflow-automation')],
  ['all nine', ids],
];
const routes: Record<PluginName, string> = {
  'dataset-studio': '/list', 'trainer-studio': '/catalog', 'workload-comfyui': '/meta',
  'workflow-automation': '/state', 'storage-cloud': '/sources', 'provider-colab': '/defaults',
  'dataset-collector':'/jobs', 'dataset-tagger':'/backends', 'training-engine':'/model-packs',
};

const fq = (name: string) => 'stelaxis.' + name;
const requireLocal = createRequire(import.meta.url);
const cp: typeof import('node:child_process') = requireLocal('node:child_process');
let temporary = '';
let products = '';

beforeAll(async () => {
  temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'stelaxis-p17-real-linkage-'));
  products = path.join(temporary, 'products');
  await execFileAsync(process.execPath, ['scripts/build-plugins.mjs', '--output-root', products], {
    cwd: workspace, timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
  });
  for (const name of ids) {
    const source = path.join(workspace, 'plugins', name);
    const out = path.join(products, name);
    expect((await fs.promises.stat(path.join(out, 'dist/server.mjs'))).size).toBeGreaterThan(100);
    await fs.promises.copyFile(path.join(source, 'stelaxis.plugin.json'), path.join(out, 'stelaxis.plugin.json'));
    if (name === 'training-engine') await fs.promises.cp(path.join(source, 'runtime'), path.join(out, 'runtime'),
      { recursive: true, filter: (file) => !file.includes('__pycache__') && !file.endsWith('.pyc') });
    if (fs.existsSync(path.join(source, 'scripts'))) await fs.promises.cp(path.join(source, 'scripts'), path.join(out, 'scripts'), { recursive: true });
  }

  const noExternal = () => { throw new Error('External process or network unavailable in P17 topology tests'); };
  const identity = path.join(temporary, 'profile');
  await fs.promises.mkdir(identity);
  for (const env of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) vi.stubEnv(env, identity);
  vi.stubEnv('STELAXIS_DISABLE_OS_OPEN', '1');
  vi.stubGlobal('fetch', noExternal);
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync'] as const) {
    vi.spyOn(cp, method).mockImplementation(noExternal);
  }
  syncBuiltinESMExports();
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (temporary) {
    if (path.dirname(temporary)!==path.resolve(os.tmpdir()) || !path.basename(temporary).startsWith('stelaxis-p17-real-linkage-') ||
        fs.realpathSync.native(temporary)!==path.join(fs.realpathSync.native(os.tmpdir()),path.basename(temporary))) {
      throw new Error('unexpected linkage test directory');
    }
    await fs.promises.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

async function world(label: string, enabled: readonly PluginName[]): Promise<string> {
  const root = path.join(temporary, label.replace(/[^\w]+/g, '-'));
  const pluginRoot = path.join(root, 'plugins');
  await fs.promises.mkdir(pluginRoot, { recursive: true });
  // Use independent files just like the desktop payload. Model packs reject multi-link files.
  for (const name of enabled) await fs.promises.cp(path.join(products, name), path.join(pluginRoot, name), {
    recursive: true, force: false, errorOnExist: true,
  });
  return root;
}

async function boot(label: string, enabled: readonly PluginName[]) {
  const root = await world(label, enabled);
  const ctx = await createStelaxisServer({ rootDir: root, dataDir: path.join(root, 'data') });
  await ctx.plugins.discoverAndLoadAll();
  const call = (url: string, method: 'GET' | 'POST' = 'GET') =>
    ctx.app.inject({ url, method, headers: hostHeaders, ...(method === 'POST' ? { payload: {} } : {}) });
  return { root, ctx, call };
}

describe('P17 real plugin artifact linkage and lifecycle', () => {
  it.each(topologies)('loads and routes %s through the real host', async (label, enabled) => {
    const started = performance.now();
    const { root, ctx, call } = await boot(label, enabled);
    const afterBoot = performance.now();
    try {
      const response = await call('/api/core/plugins');
      expect(response.statusCode).toBe(200);
      const { plugins, navigation } = response.json<{ plugins: PluginDescriptor[]; navigation: Array<{ pluginId: string }> }>();
      const installed = enabled.map(fq).sort();
      expect(plugins.map((plugin) => plugin.manifest.id)).toEqual(installed);
      expect(plugins.every((plugin) => plugin.enabled && plugin.status === 'active' && (plugin.loadedAt ?? 0) > 0)).toBe(true);
      expect(navigation.every((nav) => installed.includes(nav.pluginId))).toBe(true);
      const caps = (await call('/api/core/capabilities')).json();
      expect(caps.computeProviders.map((port: { id: string }) => port.id)).toEqual(enabled.includes('provider-colab') ? [fq('provider-colab')] : []);
      expect(caps.trainingEngines.map((port: { id: string }) => port.id).sort()).toEqual(enabled.includes('training-engine')?[fq('training-engine')]:[]);
      expect(caps.datasetTaggers.map((port:{id:string})=>port.id)).toEqual(enabled.includes('dataset-tagger')?[fq('dataset-tagger')]:[]);
      expect(caps.datasetCollectors.map((port:{id:string})=>port.id)).toEqual(enabled.includes('dataset-collector')?[fq('dataset-collector')]:[]);
      expect(caps.hasDatasetProvider).toBe(enabled.includes('dataset-studio'));
      expect(caps.hasStorageProvider).toBe(enabled.includes('storage-cloud'));
      expect(caps.hasWorkflowPort).toBe(enabled.includes('workflow-automation'));
      expect(Boolean(ctx.registry.getTrainingWorkload(fq('trainer-studio')))).toBe(enabled.includes('trainer-studio'));
      if (label === 'all nine') {
        const empty = await call('/api/plugins/stelaxis.provider-colab/pool-summary');
        expect(empty.statusCode).toBe(200);
        expect(empty.json()).toMatchObject({
          ready:false, balanceState:'unknown', totalBalanceCu:null, proxyMode:'unchecked', accountsCount:0,
        });
        const trainer=ctx.registry.getTrainingWorkload(fq('trainer-studio'))!;
        for (const retired of ['engine-headless-lora','engine-custom-script']) {
          const result=await trainer.startTraining({
            providerId:fq('provider-colab'),engineId:fq(retired),profileId:'retired',
            datasetId:'unavailable',datasetProviderId:fq('dataset-studio'),jobName:'retired',hardware:'L4',
          });
          expect(result.accepted).toBe(false);
          expect(result.error).toContain('未启用训练器引擎');
        }
        expect(ctx.runs.countActiveRuns()).toBe(0);
      }
      for (const [name, route] of Object.entries(routes)) {
        const found = await call(`/api/plugins/${fq(name)}${route}`);
        expect(found.statusCode, label + ' ' + name).toBe(installed.includes(fq(name)) ? 200 : 404);
        if (name === 'training-engine' && enabled.includes(name)) {
          const result = found.json<{ packs: {id: string}[] }>();
          expect(result.packs.map(pack => pack.id).sort()).toEqual(['anima', 'krea2', 'moss_image']);
        }
      }
      for (const plugin of plugins.filter((item) => item.manifest.entry.client)) {
        const client = await call(`/api/core/plugins/${plugin.manifest.id}/client.mjs?v=${plugin.loadedAt}`);
        expect(client.statusCode).toBe(200);
        expect(client.body).toContain('Stelaxis Plugin Client Bundle');
      }
    } finally {
      const beforeClose = performance.now();
      await ctx.close();
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }).catch(() => undefined);
      console.info(`[P17 topology] ${label}: boot=${Math.round(afterBoot - started)}ms routes=${Math.round(beforeClose - afterBoot)}ms close=${Math.round(performance.now() - beforeClose)}ms`);
    }
  }, 20_000);

  it('aborts an outstanding request and suppresses its old-generation response after disable', async () => {
    const root = await world('request-lifecycle', []);
    const id = 'test.p17-request';
    const folder = path.join(root, 'plugins', id);
    const dataDir = path.join(root, 'data');
    const started = path.join(dataDir, 'request-started');
    const retired = path.join(dataDir, 'request-retired');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'stelaxis.plugin.json'), JSON.stringify({
      id, name: 'P17 request lifecycle', version: '1.0.0', apiVersion: '2', category: 'utility',
      entry: { server: 'server.mjs', client: 'client.mjs' }, contributes: { group: 'system' }, permissions: [],
    }));
    fs.writeFileSync(path.join(folder, 'client.mjs'), 'export default { Page() {} };');
    fs.writeFileSync(path.join(folder, 'server.mjs'), [
      "import fs from 'node:fs';",
      "export default { activate(ctx) { ctx.registerRoute({ method:'GET', path:'/delayed', async handler(req) {",
      `fs.writeFileSync(${JSON.stringify(started)}, 'yes');`,
      "await new Promise(resolve => req.signal.addEventListener('abort', resolve, {once:true}));",
      `fs.writeFileSync(${JSON.stringify(retired)}, 'yes');`,
      "return { body: { data: 'previous generation' } };",
      "} }); } };",
    ].join('\n'));
    const ctx = await createStelaxisServer({ rootDir: root, dataDir });
    try {
      await ctx.plugins.discoverAndLoadAll();
      const previous = ctx.plugins.getPlugin(id)?.loadedAt;
      expect(previous).toBeTruthy();
      const headers = { ...hostHeaders, 'x-stelaxis-plugin-activation': String(previous) };
      const request = ctx.app.inject({ url: `/api/plugins/${id}/delayed`, headers }).then((res) => res);
      await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true));
      await ctx.plugins.disablePlugin(id);
      const response = await request;
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED' });
      expect(response.body).not.toContain('previous generation');
      expect(fs.existsSync(retired)).toBe(true);
      // An old client can still be sending requests while its SSE delivery is delayed.
      const stale = await ctx.app.inject({ url: `/api/plugins/${id}/delayed`, headers });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe('PLUGIN_LIFECYCLE_CHANGED');
      const obsolete = await ctx.app.inject({ url: `/api/core/plugins/${id}/client.mjs?v=${previous}`, headers: hostHeaders });
      expect(obsolete.statusCode).toBe(200);
      expect(obsolete.body).toContain('retired: true');
      expect((await ctx.app.inject({ url: `/api/plugins/${id}/missing`, headers })).statusCode).toBe(404);
      expect((await ctx.app.inject({ url: `/api/core/plugins/${id}/client.mjs?v=1`, headers: hostHeaders })).statusCode).toBe(404);
      await ctx.plugins.enablePlugin(id);
      expect(ctx.plugins.getPlugin(id)?.loadedAt).not.toBe(previous);
      const staleDuringNewActivation = await ctx.app.inject({ url: `/api/plugins/${id}/delayed`, headers });
      expect(staleDuringNewActivation.json().code).toBe('PLUGIN_LIFECYCLE_CHANGED');
    } finally { await ctx.close(); }
  });

  it('hot-stops all real plugins, keeps a disabled reload inactive, and re-enables each once', async () => {
    const { ctx, call } = await boot('hot-stop', ids);
    const events: Array<Extract<StelaxisEvent, { type: 'plugin.changed' }>> = [];
    const listener = ctx.events.subscribeAll((event) => {
      if (event.type === 'plugin.changed') events.push(event);
    });
    try {
      for (const name of ids) {
        const id = fq(name);
        const at = ctx.plugins.listPlugins().find((plugin) => plugin.manifest.id === id)?.loadedAt;
        const url = `/api/core/plugins/${id}`;
        expect((await call(url + '/disable', 'POST')).json().plugin).toMatchObject({ enabled: false, status: 'disabled' });
        expect(ctx.registry.listComputeProviders().some((provider) => provider.id === id)).toBe(false);
        expect(ctx.registry.listStorageProviders().some((provider) => provider.id === id)).toBe(false);
        expect(ctx.registry.listWorkflowPorts().some((port) => port.id === id)).toBe(false);
        expect(ctx.registry.listTrainingEngines().some((engine) => engine.id === id)).toBe(false);
        expect(ctx.registry.listDatasetProviders().some((provider) => provider.id === id)).toBe(false);
        expect(ctx.registry.listTrainingWorkloads().some((port) => port.id === id)).toBe(false);
        expect((await call(url + '/reload', 'POST')).json().plugin).toMatchObject({ enabled: false, status: 'disabled' });
        expect(events.at(-1)?.plugins.find((plugin) => plugin.manifest.id === id)?.status).toBe('disabled');
        const active = (await call(url + '/enable', 'POST')).json().plugin as PluginDescriptor;
        expect(active.status).toBe('active');
        expect(active.loadedAt).not.toBe(at);
        const count = events.length;
        expect((await call(url + '/enable', 'POST')).json().plugin.loadedAt).toBe(active.loadedAt);
        expect(events).toHaveLength(count);
      }
      expect(events).toHaveLength(ids.length * 2);
      expect(new Set(events.map((event) => event.revision)).size).toBe(events.length);
    } finally { listener.dispose(); await ctx.close(); }
  }, 40_000);

  describe('active training references', () => {
    let fixture: Awaited<ReturnType<typeof boot>>;
    let booting: ReturnType<typeof boot> | undefined;
    beforeAll(async () => {
      const started = performance.now();
      booting = boot('running-task', [...related, 'storage-cloud']);
      fixture = await booting;
      console.info('[P17 topology] active references: boot=' + Math.round(performance.now()-started) + 'ms');
    }, 20_000);
    afterAll(async () => {
      const owner = await booting?.catch(() => undefined);
      await owner?.ctx.close();
    });

    it('does not reload or deactivate an active training workload or its selected storage provider', async () => {
      const { ctx, call } = fixture;
      const started = performance.now();
      const trainer = fq('trainer-studio');
      const activeRevision = ctx.plugins.listPlugins().find((plugin) => plugin.manifest.id === trainer)?.loadedAt;
      ctx.runs.createRun({
        id: 'p17-active-run', kind: 'train', title: 'P17 local mock active task',
        status: 'running', pluginId: trainer, providerId: fq('provider-colab'), engineId: fq('training-engine'),
        session: null, config: { __stelaxisStorageProviderId: fq('storage-cloud') }, metrics: {}, autoStop: false,
      });
      for (const id of [trainer, fq('storage-cloud')]) {
        for (const action of ['reload', 'disable'] as const) {
          const blocked = await call(`/api/core/plugins/${id}/${action}`, 'POST');
          expect(blocked.statusCode).toBe(409);
          expect(blocked.json()).toMatchObject({ code: 'PLUGIN_IN_USE', activeRuns: [{ id: 'p17-active-run' }] });
        }
      }
      expect(ctx.plugins.listPlugins().find((plugin) => plugin.manifest.id === trainer)?.loadedAt).toBe(activeRevision);
      expect(ctx.runs.getRun('p17-active-run')?.status).toBe('running');
      console.info('[P17 active references] guarded routes=' + Math.round(performance.now()-started) + 'ms');
    });
  });
});
