import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PluginManifestSchema, type PluginCategory, type PluginDescriptor, type PluginGroup,
  type PluginGroupDependencySummary, type PluginGroupSummary, type PluginManifestInput, type PluginNavItem,
} from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoreCapabilityRegistry, EventBus, StelaxisDatabase, PLUGIN_GROUP_DEFINITIONS, PluginManager,
  RunOrchestrator, buildPluginGroupsView, buildSidebarNavigation, resolvePluginGroup,
} from '../src/index.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p02-group-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkNav(pluginId: string, id: string, order = 20, extra: Partial<PluginNavItem> = {}): PluginNavItem {
  return { id, label: id, path: extra.path ?? `/p/${pluginId}/${id}`, icon: 'Box', order, section: 'workspace', ...extra };
}

function mkDesc(
  input: PluginManifestInput,
  status: PluginDescriptor['status'] = 'active',
  sourceType: PluginDescriptor['sourceType'] = 'user',
): PluginDescriptor {
  const manifest = PluginManifestSchema.parse(input);
  return {
    manifest, sourceType, sourcePath: `/virtual/${manifest.id}`, enabled: status !== 'disabled',
    status, lastError: status === 'error' ? 'boom' : null, loadedAt: status === 'active' ? 1 : null,
  };
}

function grp(groups: PluginGroupSummary[], id: PluginGroup): PluginGroupSummary {
  const found = groups.find((g) => g.id === id);
  expect(found).toBeDefined();
  return found!;
}

function dep(group: PluginGroup, activeProviders: string[] = []): PluginGroupDependencySummary {
  return { group, optional: true, satisfied: activeProviders.length > 0, activeProviders };
}

function writePlugin(
  parentDir: string,
  manifest: PluginManifestInput,
  serverCode = 'export default { activate() {} };',
  clientCode?: string,
): void {
  const dir = path.join(parentDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), serverCode);
  if (clientCode !== undefined) fs.writeFileSync(path.join(dir, 'dist', 'client.mjs'), clientCode);
}

function createPm(root: string): { pm: PluginManager; db: StelaxisDatabase } {
  const db = new StelaxisDatabase(':memory:');
  const events = new EventBus();
  const pm = new PluginManager(
    { builtinPluginsDir: path.join(root, 'builtin'), userPluginsDir: path.join(root, 'user'), appDataRoot: root },
    db, events, new CoreCapabilityRegistry(), new RunOrchestrator(db, events),
  );
  return { pm, db };
}

function mockReq(reqPath: string) {
  return {
    method: 'GET', path: reqPath, query: {}, params: {}, body: undefined,
    headers: {}, rawRequest: {}, rawReply: {}, signal: new AbortController().signal,
  };
}

describe('P02 plugin grouping, legacy compatibility, visibility & determinism', () => {
  it('distinguishes dual workload plugins strictly by contributes.group without ID/copy/order guessing', () => {
    const beta = mkDesc({
      id: 'ext.canvas-beta', name: 'LoRA 炼丹训练台', version: '1.0.0', category: 'workload',
      description: 'training lora studio', entry: { client: './dist/client.mjs' },
      contributes: { group: 'comfyui', navItems: [mkNav('ext.canvas-beta', 'entry-b', 10, { label: '炼丹假名', path: '/p/ext.canvas-beta/canvas', icon: 'Sparkles' })] },
    });
    const alpha = mkDesc({
      id: 'ext.train-alpha', name: 'ComfyUI 画布工作台', version: '1.0.0', category: 'workload',
      description: 'comfyui node workflow', entry: { client: './dist/client.mjs' },
      contributes: { group: 'training', navItems: [mkNav('ext.train-alpha', 'entry-a', 40, { label: 'ComfyUI 假名', path: '/p/ext.train-alpha/studio', icon: 'Flame' })] },
    });
    expect(resolvePluginGroup(beta.manifest)).toBe('comfyui');
    expect(resolvePluginGroup(alpha.manifest)).toBe('training');
    const groups = buildPluginGroupsView([beta, alpha]);
    expect(grp(groups, 'training').pluginIds).toEqual(['ext.train-alpha']);
    expect(grp(groups, 'comfyui').pluginIds).toEqual(['ext.canvas-beta']);
    expect(grp(groups, 'system').totalCount).toBe(0);
    expect(buildSidebarNavigation([beta, alpha]).map((n) => ({ pluginId: n.pluginId, group: n.group, path: n.path, category: n.category }))).toEqual([
      { pluginId: 'ext.canvas-beta', group: 'comfyui', path: '/p/ext.canvas-beta/canvas', category: 'workload' },
      { pluginId: 'ext.train-alpha', group: 'training', path: '/p/ext.train-alpha/studio', category: 'workload' },
    ]);
  });

  it('verifies all real built-in plugin manifests align to SDK v3 and canonical groups', () => {
    const pluginsDir = fileURLToPath(new URL('../../../plugins', import.meta.url));
    const descriptors = fs.readdirSync(pluginsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(pluginsDir, d.name, 'stelaxis.plugin.json')))
      .map((d) => mkDesc(JSON.parse(fs.readFileSync(path.join(pluginsDir, d.name, 'stelaxis.plugin.json'), 'utf8')) as PluginManifestInput, 'active', 'builtin'));
    expect(descriptors).toHaveLength(11);
    for (const desc of descriptors) {
      expect(desc.manifest.apiVersion).toBe('3');
    }
    expect(Object.fromEntries(descriptors.map((d) => [d.manifest.id, resolvePluginGroup(d.manifest)]))).toEqual({
      'stelaxis.provider-colab': 'compute', 'stelaxis.storage-cloud': 'storage', 'stelaxis.dataset-studio': 'training', 'stelaxis.trainer-studio': 'training',
      'stelaxis.dataset-collector':'training', 'stelaxis.dataset-tagger':'training', 'stelaxis.training-engine':'training',
      'stelaxis.engine-headless-lora': 'training', 'stelaxis.engine-custom-script': 'training', 'stelaxis.workload-comfyui': 'comfyui',
      'stelaxis.workflow-automation': 'automation',
    });
    expect(PLUGIN_GROUP_DEFINITIONS.map((d) => d.id)).toEqual(['compute', 'storage', 'training', 'comfyui', 'automation', 'system']);
    const groups = buildPluginGroupsView(descriptors);
    expect(grp(groups, 'compute').pluginIds).toEqual(['stelaxis.provider-colab']);
    expect(grp(groups, 'storage').pluginIds).toEqual(['stelaxis.storage-cloud']);
    expect(grp(groups, 'training').pluginIds).toEqual([
      'stelaxis.dataset-collector','stelaxis.dataset-studio','stelaxis.dataset-tagger',
      'stelaxis.engine-custom-script','stelaxis.engine-headless-lora','stelaxis.trainer-studio','stelaxis.training-engine',
    ]);
    expect(grp(groups, 'comfyui').pluginIds).toEqual(['stelaxis.workload-comfyui']);
    expect(grp(groups, 'automation').pluginIds).toEqual(['stelaxis.workflow-automation']);
    expect(grp(groups, 'system').totalCount).toBe(0);
    expect(buildSidebarNavigation(descriptors).map((n) => ({ pluginId: n.pluginId, group: n.group, order: n.order }))).toEqual([
      { pluginId: 'stelaxis.provider-colab', group: 'compute', order: 10 },
      { pluginId: 'stelaxis.dataset-studio', group: 'training', order: 20 },
      { pluginId: 'stelaxis.storage-cloud', group: 'storage', order: 25 },
      { pluginId: 'stelaxis.trainer-studio', group: 'training', order: 30 },
      { pluginId: 'stelaxis.workflow-automation', group: 'automation', order: 35 },
      { pluginId: 'stelaxis.workload-comfyui', group: 'comfyui', order: 40 },
    ]);
  });

  it('compatibly maps legacy v1 manifests across all 7 categories and places ungrouped workloads in system', () => {
    const cases: [string, string, PluginCategory, PluginGroup][] = [
      ['ext.trainer-lora', '云端炼丹训练', 'workload', 'system'],
      ['ext.comfyui-node', 'ComfyUI 跑图', 'workload', 'system'],
      ['ext.legacy-comp', 'Comp', 'compute-provider', 'compute'],
      ['ext.legacy-store', 'Store', 'storage', 'storage'],
      ['ext.legacy-ds', 'DS', 'dataset', 'training'],
      ['ext.legacy-eng', 'Eng', 'training-engine', 'training'],
      ['ext.legacy-auto', 'Auto', 'automation', 'automation'],
      ['ext.legacy-util', 'Util', 'utility', 'system'],
    ];
    const descriptors = cases.map(([id, name, category]) => mkDesc({ id, name, version: '1.0.0', category, entry: {} }));
    for (let i = 0; i < cases.length; i++) {
      expect(descriptors[i]!.manifest.apiVersion).toBe('1');
      expect(descriptors[i]!.manifest.contributes.group).toBeUndefined();
      expect(resolvePluginGroup(descriptors[i]!.manifest)).toBe(cases[i]![3]);
    }
    const groups = buildPluginGroupsView(descriptors);
    expect(grp(groups, 'training').pluginIds).toEqual(['ext.legacy-ds', 'ext.legacy-eng']);
    expect(grp(groups, 'comfyui').pluginIds).toEqual([]);
    expect(grp(groups, 'system').pluginIds).toEqual(['ext.comfyui-node', 'ext.legacy-util', 'ext.trainer-lora']);
  });

  it('excludes hiddenInSidebar items from sidebar navigation while keeping details and routes queryable', async () => {
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'builtin');
    fs.mkdirSync(builtinDir, { recursive: true });
    writePlugin(builtinDir, {
      id: 'ext.mixed-nav', name: 'Mixed', version: '1.0.0', category: 'workload',
      entry: { server: './dist/server.mjs', client: './dist/client.mjs' },
      contributes: { group: 'training', navItems: [
        mkNav('ext.mixed-nav', 'main', 10, { path: '/p/ext.mixed-nav', hiddenInSidebar: false }),
        mkNav('ext.mixed-nav', 'secret', 11, { path: '/p/ext.mixed-nav/hidden', hiddenInSidebar: true }),
      ] },
    }, `export default { activate(ctx) {
      ctx.registerRoute({ method: 'GET', path: '/visible-ok', handler: () => ({ status: 200, body: { ok: 'visible' } }) });
      ctx.registerRoute({ method: 'GET', path: '/hidden-ok', handler: () => ({ status: 200, body: { ok: 'hidden' } }) });
    } };`, 'export default {};');
    writePlugin(builtinDir, {
      id: 'ext.hidden-only', name: 'HiddenOnly', version: '1.0.0', category: 'workload',
      entry: { server: './dist/server.mjs', client: './dist/client.mjs' },
      contributes: { group: 'comfyui', navItems: [mkNav('ext.hidden-only', 'only', 20, { hiddenInSidebar: true })] },
    }, `export default { activate(ctx) { ctx.registerRoute({ method: 'GET', path: '/panel', handler: () => ({ status: 200, body: { ok: 'panel' } }) }); } };`, 'export default {};');

    const { pm, db } = createPm(root);
    try {
      await pm.discoverAndLoadAll();
      expect(pm.listSidebarNavigation().map((n) => `${n.pluginId}:${n.id}`)).toEqual(['ext.mixed-nav:main']);
      expect(pm.listPlugins().find((p) => p.manifest.id === 'ext.mixed-nav')?.manifest.contributes.navItems).toHaveLength(2);
      expect(pm.getPlugin('ext.mixed-nav')?.manifest.contributes.navItems.find((n) => n.id === 'secret')?.hiddenInSidebar).toBe(true);
      expect(pm.getPlugin('ext.hidden-only')?.manifest.contributes.navItems).toHaveLength(1);
      expect(grp(pm.listPluginGroups(), 'comfyui').plugins[0]?.manifest.contributes.navItems[0]?.hiddenInSidebar).toBe(true);
      expect((await pm.matchRoute('ext.mixed-nav', 'GET', '/visible-ok')!.route.handler(mockReq('/visible-ok'))).body).toEqual({ ok: 'visible' });
      expect((await pm.matchRoute('ext.mixed-nav', 'GET', '/hidden-ok')!.route.handler(mockReq('/hidden-ok'))).body).toEqual({ ok: 'hidden' });
      expect((await pm.matchRoute('ext.hidden-only', 'GET', '/panel')!.route.handler(mockReq('/panel'))).body).toEqual({ ok: 'panel' });
      expect(pm.getClientBundlePath('ext.hidden-only')).not.toBeNull();
    } finally {
      await pm.shutdownAll();
      db.close();
    }
  });

  it('produces identical group views and sidebar navigation across arbitrary scan permutations', () => {
    const items: PluginDescriptor[] = [
      mkDesc({ id: 'ext.nav-b', name: 'B', version: '1.0.0', category: 'workload', entry: { client: './c.mjs' }, contributes: { group: 'comfyui', navItems: [mkNav('ext.nav-b', 'b-main', 20)] } }),
      mkDesc({ id: 'ext.nav-a', name: 'A', version: '1.0.0', category: 'workload', entry: { client: './c.mjs' }, contributes: { group: 'training', navItems: [mkNav('ext.nav-a', 'z-tab', 20), mkNav('ext.nav-a', 'a-tab', 20), mkNav('ext.nav-a', 'skip', 1, { hiddenInSidebar: true })] } }),
      mkDesc({ id: 'ext.comp-z', name: 'CZ', version: '1.0.0', category: 'compute-provider', entry: {}, contributes: { group: 'compute' } }),
      mkDesc({ id: 'ext.comp-a', name: 'CA', version: '1.0.0', category: 'compute-provider', entry: {}, contributes: { group: 'compute' } }),
      mkDesc({ id: 'ext.store-off', name: 'SO', version: '1.0.0', category: 'storage', entry: { client: './c.mjs' }, contributes: { group: 'storage', navItems: [mkNav('ext.store-off', 'off', 5)] } }, 'disabled'),
      mkDesc({ id: 'ext.auto-err', name: 'AE', version: '1.0.0', category: 'automation', entry: { client: './c.mjs' }, contributes: { group: 'automation', navItems: [mkNav('ext.auto-err', 'err', 6)] } }, 'error'),
      mkDesc({ id: 'ext.util-1', name: 'U', version: '1.0.0', category: 'utility', entry: { client: './c.mjs' }, contributes: { navItems: [mkNav('ext.util-1', 'u', 30)] } }),
    ];
    const baseGroups = buildPluginGroupsView(items);
    const baseNav = buildSidebarNavigation(items);
    expect(baseNav.map((n) => `${n.pluginId}:${n.id}`)).toEqual(['ext.nav-a:a-tab', 'ext.nav-a:z-tab', 'ext.nav-b:b-main', 'ext.util-1:u']);
    for (const perm of [
      [...items].reverse(),
      [items[3]!, items[6]!, items[0]!, items[4]!, items[1]!, items[5]!, items[2]!],
      [...items.slice(4), ...items.slice(0, 4)],
      [items[5]!, items[2]!, items[4]!, items[0]!, items[6]!, items[3]!, items[1]!],
    ]) {
      expect(buildPluginGroupsView(perm)).toEqual(baseGroups);
      expect(buildSidebarNavigation(perm)).toEqual(baseNav);
    }
  });

  it('updates activeCount and group dependencies across zero, single, dual, disabled, and error states', async () => {
    const empty = buildPluginGroupsView([]);
    expect(buildSidebarNavigation([])).toEqual([]);
    expect(empty.every((g) => g.totalCount === 0 && g.activeCount === 0 && g.pluginIds.length === 0)).toBe(true);
    expect((['compute', 'storage', 'system'] as const).every((id) => grp(empty, id).dependencies.length === 0)).toBe(true);
    expect(grp(empty, 'training').dependencies).toEqual([dep('compute'), dep('storage'), dep('automation')]);
    expect(grp(empty, 'comfyui').dependencies).toEqual([dep('compute'), dep('storage')]);
    expect(grp(empty, 'automation').dependencies).toEqual([dep('compute'), dep('training')]);

    const root = makeTmpDir();
    const userDir = path.join(root, 'user');
    fs.mkdirSync(userDir, { recursive: true });
    const add = (id: string, category: PluginCategory, group: PluginGroup, code?: string) =>
      writePlugin(userDir, { id, name: id, version: '1.0.0', category, entry: { server: './dist/server.mjs' }, contributes: { group } }, code);

    add('ext.compute-a', 'compute-provider', 'compute');
    add('ext.train-a', 'workload', 'training');
    const { pm, db } = createPm(root);
    try {
      await pm.discoverAndLoadAll();
      let groups = pm.listPluginGroups();
      expect(grp(groups, 'training').activeCount).toBe(1);
      expect(grp(groups, 'comfyui').activeCount).toBe(0);
      expect(grp(groups, 'training').dependencies).toEqual([dep('compute', ['ext.compute-a']), dep('storage'), dep('automation')]);

      add('ext.compute-b', 'compute-provider', 'compute');
      add('ext.comfy-a', 'workload', 'comfyui');
      add('ext.store-a', 'storage', 'storage');
      add('ext.auto-a', 'automation', 'automation');
      add('ext.broken-store', 'storage', 'storage', 'export default { activate() { throw new Error("fail"); } };');
      await pm.discoverAndLoadAll();

      groups = pm.listPluginGroups();
      expect(grp(groups, 'storage').totalCount).toBe(2);
      expect(grp(groups, 'storage').activeCount).toBe(1);
      expect(grp(groups, 'comfyui').activeCount).toBe(1);
      expect(grp(groups, 'training').dependencies).toEqual([
        dep('compute', ['ext.compute-a', 'ext.compute-b']), dep('storage', ['ext.store-a']), dep('automation', ['ext.auto-a']),
      ]);

      await pm.disablePlugin('ext.store-a');
      await pm.disablePlugin('ext.compute-a');
      groups = pm.listPluginGroups();
      expect(grp(groups, 'storage').activeCount).toBe(0);
      expect(grp(groups, 'comfyui').dependencies).toEqual([dep('compute', ['ext.compute-b']), dep('storage')]);

      await pm.disablePlugin('ext.compute-b');
      await pm.disablePlugin('ext.train-a');
      groups = pm.listPluginGroups();
      expect(grp(groups, 'compute').activeCount).toBe(0);
      expect(grp(groups, 'automation').dependencies).toEqual([dep('compute'), dep('training')]);
    } finally {
      await pm.shutdownAll();
      db.close();
    }
  });
});
