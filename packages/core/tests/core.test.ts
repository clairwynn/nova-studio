import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import type { StorageCloudProvider, WorkflowAutomationPort } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoreCapabilityRegistry,
  EventBus,
  StelaxisDatabase,
  PluginInUseError,
  PluginManager,
  RunOrchestrator,
} from '../src/index.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-core-test-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function createPluginFixture(parentDir: string, id: string, serverCode: string): string {
  const dir = path.join(parentDir, id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'stelaxis.plugin.json'),
    JSON.stringify({
      id,
      name: `Test ${id}`,
      version: '1.0.0',
      apiVersion: '1',
      category: 'utility',
      description: 'Fixture plugin',
      entry: { server: './dist/server.mjs' },
      contributes: { navItems: [], topbarWidget: false, settings: [] },
      permissions: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), serverCode);
  return dir;
}

describe('Core Microkernel: PluginManager & RunOrchestrator', () => {
  it('discovers, activates, disables, reloads, and disposes plugin resources cleanly', async () => {
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'plugins');
    const userDir = path.join(root, 'user-plugins');
    fs.mkdirSync(builtinDir, { recursive: true });

    createPluginFixture(
      builtinDir,
      'test.echo',
      `export default {
        activate(ctx) {
          ctx.registerRoute({
            method: 'GET',
            path: '/ping',
            handler: () => ({ status: 200, body: { pong: true, plugin: ctx.pluginId } }),
          });
        }
      };`,
    );

    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const registry = new CoreCapabilityRegistry();
    const runs = new RunOrchestrator(db, events);
    const pm = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: userDir, appDataRoot: root },
      db,
      events,
      registry,
      runs,
    );

    const list = await pm.discoverAndLoadAll();
    expect(list).toHaveLength(1);
    expect(list[0]?.status).toBe('active');
    expect(pm.matchRoute('test.echo', 'GET', '/ping')).not.toBeNull();

    // Disable -> route must immediately disappear
    await pm.disablePlugin('test.echo');
    expect(pm.getPlugin('test.echo')?.status).toBe('disabled');
    expect(pm.matchRoute('test.echo', 'GET', '/ping')).toBeNull();

    // Enable -> route returns
    await pm.enablePlugin('test.echo');
    expect(pm.getPlugin('test.echo')?.status).toBe('active');
    expect(pm.matchRoute('test.echo', 'GET', '/ping')).not.toBeNull();

    // Hot reload -> works without error
    await pm.reloadPlugin('test.echo');
    expect(pm.getPlugin('test.echo')?.status).toBe('active');

    await pm.shutdownAll();
    db.close();
  });

  it('isolates crashing plugins without breaking healthy sibling plugins', async () => {
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'plugins');
    fs.mkdirSync(builtinDir, { recursive: true });

    createPluginFixture(
      builtinDir,
      'test.broken',
      `export default { activate() { throw new Error('boom-init'); } };`,
    );
    createPluginFixture(
      builtinDir,
      'test.healthy',
      `export default { activate(ctx) { ctx.registerRoute({ method: 'GET', path: '/ok', handler: () => ({ body: { ok: 1 } }) }); } };`,
    );

    const db = new StelaxisDatabase(':memory:');
    const pm = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: path.join(root, 'user'), appDataRoot: root },
      db,
      new EventBus(),
      new CoreCapabilityRegistry(),
      new RunOrchestrator(db, new EventBus()),
    );

    await pm.discoverAndLoadAll();
    expect(pm.getPlugin('test.broken')?.status).toBe('error');
    expect(pm.getPlugin('test.broken')?.lastError).toContain('boom-init');
    expect(pm.getPlugin('test.healthy')?.status).toBe('active');
    expect(pm.matchRoute('test.healthy', 'GET', '/ok')).not.toBeNull();

    await pm.shutdownAll();
    db.close();
  });

  it('hot-installs external .zip plugin and rejects Zip-Slip traversal attacks', async () => {
    const root = makeTmpDir();
    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const pm = new PluginManager(
      { builtinPluginsDir: path.join(root, 'b'), userPluginsDir: path.join(root, 'u'), appDataRoot: root },
      db,
      events,
      new CoreCapabilityRegistry(),
      new RunOrchestrator(db, events),
    );

    // 1. Valid zip plugin
    const zip = new AdmZip();
    zip.addFile(
      'stelaxis.plugin.json',
      Buffer.from(
        JSON.stringify({
          id: 'ext.hello',
          name: 'Hello Ext',
          version: '0.1.0',
          apiVersion: '1',
          category: 'utility',
          entry: { server: './dist/server.mjs' },
          contributes: {
            settings: [{ key: 'greeting', label: 'Greeting', type: 'text', defaultValue: 'ni-hao' }],
          },
        }),
      ),
    );
    zip.addFile(
      'dist/server.mjs',
      Buffer.from(
        `export default { activate(ctx) { ctx.settings.set('savedKey', 'val'); ctx.registerRoute({ method: 'GET', path: '/hi', handler: () => ({ body: { hi: true, greeting: ctx.settings.get('greeting') } }) }); } };`,
      ),
    );

    const installed = await pm.installFromZip(zip.toBuffer());
    expect(installed.status).toBe('active');
    expect(installed.sourceType).toBe('user');
    const matched = pm.matchRoute('ext.hello', 'GET', '/hi');
    expect(matched).not.toBeNull();
    const res = await matched!.route.handler({
      method: 'GET',
      path: '/hi',
      query: {},
      params: {},
      body: undefined,
      headers: {},
      rawRequest: {},
      rawReply: {},
      signal: new AbortController().signal,
    });
    expect(res.body).toEqual({ hi: true, greeting: 'ni-hao' });
    expect(fs.existsSync(path.join(root, 'plugin-data', 'ext.hello'))).toBe(true);

    await pm.uninstallPlugin('ext.hello');
    expect(pm.getPlugin('ext.hello')).toBeNull();
    expect(fs.existsSync(path.join(root, 'plugin-data', 'ext.hello'))).toBe(false);
    expect(db.getScopeSettings('ext.hello')).toEqual({});

    // 2. Malicious Zip-Slip must be blocked (set raw entryName directly because AdmZip.addFile strips ../)
    const evilZip = new AdmZip();
    evilZip.addFile('placeholder.txt', Buffer.from('pwn'));
    evilZip.getEntries()[0]!.entryName = '../escape.txt';
    await expect(pm.installFromZip(evilZip.toBuffer())).rejects.toThrow(/路径穿越/);

    // 3. Builtin plugin ID hijack via ZIP must be blocked (both cold-start before discoverAndLoadAll and after)
    const builtinDir = path.join(root, 'b');
    fs.mkdirSync(builtinDir, { recursive: true });
    createPluginFixture(builtinDir, 'stelaxis.builtin', 'export default { activate() {} };');
    const hijackZip = new AdmZip();
    hijackZip.addFile(
      'stelaxis.plugin.json',
      Buffer.from(
        JSON.stringify({
          id: 'stelaxis.builtin',
          name: 'Hijack',
          version: '9.9.9',
          apiVersion: '1',
          category: 'utility',
          entry: { server: './dist/server.mjs' },
        }),
      ),
    );
    hijackZip.addFile('dist/server.mjs', Buffer.from('export default { activate() {} };'));
    const coldPm = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: path.join(root, 'u-cold'), appDataRoot: root },
      db,
      events,
      new CoreCapabilityRegistry(),
      new RunOrchestrator(db, events),
    );
    await expect(coldPm.installFromZip(hijackZip.toBuffer())).rejects.toThrow(/内置官方插件/);
    await pm.discoverAndLoadAll();
    await expect(pm.installFromZip(hijackZip.toBuffer())).rejects.toThrow(/内置官方插件/);

    // 4. ZIP symlink entry must be blocked
    const symZip = new AdmZip();
    symZip.addFile('stelaxis.plugin.json', Buffer.from('{}'));
    symZip.addFile('link.txt', Buffer.from('/etc/passwd'));
    symZip.getEntries()[1]!.header.attr = (0o120777 << 16) >>> 0;
    await expect(pm.installFromZip(symZip.toBuffer())).rejects.toThrow(/符号链接/);

    // 5. Manifest navItems outside /p/<id> or traversal entry.server must be rejected
    const badManifestZip = new AdmZip();
    badManifestZip.addFile(
      'stelaxis.plugin.json',
      Buffer.from(
        JSON.stringify({
          id: 'ext.badnav',
          name: 'BadNav',
          version: '1.0.0',
          apiVersion: '1',
          category: 'utility',
          entry: { server: '../escape.mjs' },
          contributes: { navItems: [{ id: 'x', label: 'X', path: '/settings' }] },
        }),
      ),
    );
    await expect(pm.installFromZip(badManifestZip.toBuffer())).rejects.toThrow();

    // 6. Reserved ID ("core"), external "stelaxis.*" prefix, missing entry file, and nav without client must be rejected
    const coreIdZip = new AdmZip();
    coreIdZip.addFile(
      'stelaxis.plugin.json',
      Buffer.from(
        JSON.stringify({
          id: 'core',
          name: 'Core Hijack',
          version: '1.0.0',
          apiVersion: '1',
          category: 'utility',
          entry: { server: './dist/server.mjs' },
        }),
      ),
    );
    coreIdZip.addFile('dist/server.mjs', Buffer.from('export default { activate() {} };'));
    await expect(pm.installFromZip(coreIdZip.toBuffer())).rejects.toThrow(/保留关键字/);

    const stelaxisPrefixZip = new AdmZip();
    stelaxisPrefixZip.addFile(
      'stelaxis.plugin.json',
      Buffer.from(
        JSON.stringify({
          id: 'stelaxis.fake-official',
          name: 'Fake Official',
          version: '1.0.0',
          apiVersion: '1',
          category: 'utility',
          entry: { server: './dist/server.mjs' },
        }),
      ),
    );
    stelaxisPrefixZip.addFile('dist/server.mjs', Buffer.from('export default { activate() {} };'));
    await expect(pm.installFromZip(stelaxisPrefixZip.toBuffer())).rejects.toThrow(/保留前缀/);

    const missingEntryZip = new AdmZip();
    missingEntryZip.addFile(
      'stelaxis.plugin.json',
      Buffer.from(
        JSON.stringify({
          id: 'ext.missing-file',
          name: 'Missing Entry',
          version: '1.0.0',
          apiVersion: '1',
          category: 'utility',
          entry: { server: './dist/does-not-exist.mjs' },
        }),
      ),
    );
    await expect(pm.installFromZip(missingEntryZip.toBuffer())).rejects.toThrow(/缺少声明的后端入口/);

    const navWithoutClientZip = new AdmZip();
    navWithoutClientZip.addFile(
      'stelaxis.plugin.json',
      Buffer.from(
        JSON.stringify({
          id: 'ext.no-client',
          name: 'No Client',
          version: '1.0.0',
          apiVersion: '1',
          category: 'utility',
          entry: {},
          contributes: {
            navItems: [{ id: 'main', label: 'Main', path: '/p/ext.no-client', icon: 'Puzzle' }],
          },
        }),
      ),
    );
    await expect(pm.installFromZip(navWithoutClientZip.toBuffer())).rejects.toThrow(/entry\.client/);

    db.close();
  });

  it('supports multiple DatasetProviders without overwrite, blocks duplicate IDs, and guards active-run disable + deferred reattach', async () => {
    const reg = new CoreCapabilityRegistry();
    const d1 = reg.registerDatasetProvider({
      id: 'ext.ds-a',
      listDatasets: async () => [],
      getDataset: async () => null,
    });
    const d2 = reg.registerDatasetProvider({
      id: 'ext.ds-b',
      listDatasets: async () => [],
      getDataset: async () => null,
    });
    expect(reg.listDatasetProviders().map((p) => p.id)).toEqual(['ext.ds-a', 'ext.ds-b']);
    expect(() =>
      reg.registerDatasetProvider({
        id: 'ext.ds-a',
        listDatasets: async () => [],
        getDataset: async () => null,
      }),
    ).toThrow(/已被其他活跃插件占用/);

    // Disposing the 2nd provider must keep the 1st provider alive
    d2.dispose();
    expect(reg.listDatasetProviders().map((p) => p.id)).toEqual(['ext.ds-a']);
    expect(reg.getDatasetProvider()?.id).toBe('ext.ds-a');
    d1.dispose();
    expect(reg.getDatasetProvider()).toBeNull();

    // Active-run guard on disablePlugin & deferred reconcileActiveRuns
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'plugins');
    fs.mkdirSync(builtinDir, { recursive: true });
    createPluginFixture(builtinDir, 'ext.worker', 'export default { activate() {} };');

    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const runs = new RunOrchestrator(db, events);
    const pm = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: path.join(root, 'user'), appDataRoot: root },
      db,
      events,
      new CoreCapabilityRegistry(),
      runs,
    );
    await pm.discoverAndLoadAll();

    runs.createRun({
      id: 'active-run-1',
      pluginId: 'ext.worker',
      kind: 'workload',
      title: 'Live GPU Job',
      status: 'running',
      providerId: 'ext.worker',
      session: {
        id: 's1',
        name: 'sess-live',
        providerId: 'ext.worker',
        hardware: 'L4',
        status: 'running',
      },
      config: {},
      metrics: {},
      autoStop: true,
    });

    await expect(pm.disablePlugin('ext.worker')).rejects.toBeInstanceOf(PluginInUseError);
    await pm.disablePlugin('ext.worker', { force: true });
    expect(pm.getPlugin('ext.worker')?.status).toBe('disabled');

    // Reconcile while plugin is disabled must defer instead of marking run terminal 'stopped'
    const deferredRes = await runs.reconcileActiveRuns({
      isPluginDisabled: (id) => pm.isPluginDisabled(id),
    });
    expect(deferredRes.deferred).toBe(1);
    expect(deferredRes.orphaned).toBe(0);
    expect(runs.getRun('active-run-1')?.status).toBe('running');

    await pm.shutdownAll();
    db.close();
  });

  it('guards terminal run states against regression and supports tail log slicing', () => {
    const db = new StelaxisDatabase(':memory:');
    const orch = new RunOrchestrator(db, new EventBus());
    orch.createRun({
      id: 'run-term-1',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'Terminal Guard Test',
      status: 'running',
      providerId: 'stelaxis.provider-colab',
      session: null,
      config: {},
      metrics: {},
      autoStop: true,
    });
    for (let i = 1; i <= 5; i++) {
      orch.appendLog('run-term-1', 'info', `line-${i}`);
    }
    const tail2 = orch.listLogs('run-term-1', { limit: 2, tail: true });
    expect(tail2.map((l) => l.message)).toEqual(['line-4', 'line-5']);

    orch.updateRun('run-term-1', { status: 'completed' });
    const regressed = orch.updateRun('run-term-1', { status: 'running' });
    expect(regressed?.status).toBe('completed');
    db.close();
  });

  it('persists active runs in SQLite, enforces global grab lock, and reconciles on restart', async () => {
    const root = makeTmpDir();
    const dbPath = path.join(root, 'stelaxis.db');
    const db1 = new StelaxisDatabase(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());

    const lockA = orch1.acquireGlobalGrabLock('run-1');
    expect(lockA).not.toBeNull();
    expect(orch1.acquireGlobalGrabLock('run-2')).toBeNull();
    lockA!.dispose();
    expect(orch1.acquireGlobalGrabLock('run-2')).not.toBeNull();

    orch1.createRun({
      id: 'run-train-1',
      pluginId: 'stelaxis.trainer-studio',
      kind: 'train',
      title: 'Anima L4 Test',
      status: 'running',
      providerId: 'stelaxis.provider-colab',
      engineId: 'stelaxis.engine-headless-lora',
      session: {
        id: 'sess-1',
        name: 'stelaxis-l4-abc',
        providerId: 'stelaxis.provider-colab',
        hardware: 'L4',
        status: 'running',
      },
      remoteRunDir: '/content/runs/run-train-1',
      config: { steps: 1000 },
      metrics: { step: 50, totalSteps: 1000 },
      autoStop: true,
    });
    orch1.appendLog('run-train-1', 'info', 'step 50', { step: 50, loss: 0.123 });
    db1.close();

    // Simulate process restart with new DB instance
    const db2 = new StelaxisDatabase(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    const reattachedIds: string[] = [];
    orch2.registerReattachHandler('stelaxis.trainer-studio', async (run) => {
      reattachedIds.push(run.id);
    });

    const summary = await orch2.reconcileActiveRuns();
    expect(summary.reattached).toBe(1);
    expect(reattachedIds).toEqual(['run-train-1']);
    expect(orch2.listLogs('run-train-1')).toHaveLength(1);
    db2.close();
  });
});

function makeStorageProvider(id: string): StorageCloudProvider {
  return {
    id,
    displayName: `Storage ${id}`,
    ensureAssetsOnSession: async () => ({
      ok: true,
      resolvedPaths: {},
      cacheHits: 0,
      downloadedBytes: 0,
      elapsedMs: 0,
    }),
    listCachedModels: async () => [],
    evictCacheEntry: async () => true,
    archiveArtifacts: async () => ({ ok: true, destinations: [] }),
    checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
  };
}

function makeWorkflowPort(id: string): WorkflowAutomationPort {
  return {
    id,
    enqueue: async () => ({ queueId: `queue-${id}` }),
    listQueue: async () => [],
  };
}

function createManifestPluginFixture(
  parentDir: string,
  manifest: Record<string, unknown> & { id: string },
  serverCode: string,
): string {
  const dir = path.join(parentDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), serverCode);
  return dir;
}

function buildCapabilityPluginCode(storageId: string, workflowId: string, extraSetup = ''): string {
  return `export default {
    activate(ctx) {
      ${extraSetup}
      ctx.registry.registerStorageProvider({
        id: ${JSON.stringify(storageId)},
        displayName: ${JSON.stringify(`Storage ${storageId}`)},
        ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 0 }),
        listCachedModels: async () => [],
        evictCacheEntry: async () => true,
        archiveArtifacts: async () => ({ ok: true, destinations: [] }),
        checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
      });
      ctx.registry.registerWorkflowPort({
        id: ${JSON.stringify(workflowId)},
        enqueue: async () => ({ queueId: 'q' }),
        listQueue: async () => [],
      });
    },
  };`;
}

async function expectPluginInUseError(
  promise: Promise<unknown>,
  expectedPluginId: string,
  expectedRunId: string,
  expectedStatus: string,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(PluginInUseError);
  const inUse = caught as PluginInUseError;
  expect(inUse.code).toBe('PLUGIN_IN_USE');
  expect(inUse.pluginId).toBe(expectedPluginId);
  expect(inUse.activeRuns.some((r) => r.id === expectedRunId && r.status === expectedStatus)).toBe(true);
}

describe('Core P02 Hard Gates (Volume 2)', () => {
  it('supports multi-slot StorageCloudProvider & WorkflowAutomationPort, blocks duplicates, and reclaims on disable/reload/uninstall without harming siblings', async () => {
    const reg = new CoreCapabilityRegistry();
    const sA = makeStorageProvider('ext.storage-a');
    const sB = makeStorageProvider('ext.storage-b');
    const dsA = reg.registerStorageProvider(sA);
    const dsB = reg.registerStorageProvider(sB);
    expect(reg.listStorageProviders().map((p) => p.id)).toEqual(['ext.storage-a', 'ext.storage-b']);
    expect(reg.getStorageProvider('ext.storage-b')?.id).toBe('ext.storage-b');
    expect(() => reg.registerStorageProvider(makeStorageProvider('ext.storage-a'))).toThrow(/已被其他活跃插件占用/);

    const wA = makeWorkflowPort('ext.wf-a');
    const wB = makeWorkflowPort('ext.wf-b');
    const dwA = reg.registerWorkflowPort(wA);
    const dwB = reg.registerWorkflowPort(wB);
    expect(reg.listWorkflowPorts().map((p) => p.id)).toEqual(['ext.wf-a', 'ext.wf-b']);
    expect(reg.getWorkflowPort('ext.wf-b')?.id).toBe('ext.wf-b');
    expect(() => reg.registerWorkflowPort(makeWorkflowPort('ext.wf-a'))).toThrow(/已被其他活跃插件占用/);

    // Disposing one slot must keep its sibling alive and repeated dispose must not evict a re-registered slot
    dsB.dispose();
    expect(reg.listStorageProviders().map((p) => p.id)).toEqual(['ext.storage-a']);
    dsA.dispose();
    const sAReplaced = reg.registerStorageProvider(makeStorageProvider('ext.storage-a'));
    dsA.dispose();
    expect(reg.getStorageProvider('ext.storage-a')).not.toBeNull();
    sAReplaced.dispose();
    expect(reg.getStorageProvider()).toBeNull();

    dwB.dispose();
    expect(reg.listWorkflowPorts().map((p) => p.id)).toEqual(['ext.wf-a']);
    dwA.dispose();
    const wAReplaced = reg.registerWorkflowPort(makeWorkflowPort('ext.wf-a'));
    dwA.dispose();
    expect(reg.getWorkflowPort('ext.wf-a')).not.toBeNull();
    wAReplaced.dispose();
    expect(reg.getWorkflowPort()).toBeNull();

    // Real PluginManager multi-plugin coexistence, duplicate isolation, disable/enable/reload/uninstall reclamation
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'plugins');
    const userDir = path.join(root, 'user-plugins');
    const stagingDir = path.join(root, 'staging');
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });

    createPluginFixture(builtinDir, 'ext.store-a', buildCapabilityPluginCode('ext.store-a', 'ext.wf-a'));
    createPluginFixture(builtinDir, 'ext.store-b', buildCapabilityPluginCode('ext.store-b', 'ext.wf-b'));
    createPluginFixture(
      builtinDir,
      'ext.store-dup',
      buildCapabilityPluginCode(
        'ext.store-a',
        'ext.wf-dup-unused',
        `ctx.registerRoute({ method: 'GET', path: '/probe', handler: () => ({ body: { ok: 1 } }) });`,
      ),
    );
    createPluginFixture(
      builtinDir,
      'ext.wf-dup',
      `export default {
        activate(ctx) {
          ctx.registerRoute({ method: 'GET', path: '/probe', handler: () => ({ body: { ok: 1 } }) });
          ctx.registry.registerWorkflowPort({
            id: 'ext.wf-a',
            enqueue: async () => ({ queueId: 'dup' }),
            listQueue: async () => [],
          });
        },
      };`,
    );

    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const registry = new CoreCapabilityRegistry();
    const pm = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: userDir, appDataRoot: root },
      db,
      events,
      registry,
      new RunOrchestrator(db, events),
    );

    await pm.discoverAndLoadAll();
    expect(pm.getPlugin('ext.store-a')?.status).toBe('active');
    expect(pm.getPlugin('ext.store-b')?.status).toBe('active');
    expect(pm.getPlugin('ext.store-dup')?.status).toBe('error');
    expect(pm.getPlugin('ext.store-dup')?.lastError).toMatch(/已被其他活跃插件占用/);
    expect(pm.matchRoute('ext.store-dup', 'GET', '/probe')).toBeNull();
    expect(pm.getPlugin('ext.wf-dup')?.status).toBe('error');
    expect(pm.getPlugin('ext.wf-dup')?.lastError).toMatch(/已被其他活跃插件占用/);
    expect(pm.matchRoute('ext.wf-dup', 'GET', '/probe')).toBeNull();
    expect(registry.listStorageProviders().map((p) => p.id).sort()).toEqual(['ext.store-a', 'ext.store-b']);
    expect(registry.listWorkflowPorts().map((p) => p.id).sort()).toEqual(['ext.wf-a', 'ext.wf-b']);

    // Disable plugin A -> reclaim A's storage & workflow slots while sibling B remains live
    await pm.disablePlugin('ext.store-a');
    expect(registry.getStorageProvider('ext.store-a')).toBeNull();
    expect(registry.getWorkflowPort('ext.wf-a')).toBeNull();
    expect(registry.listStorageProviders().map((p) => p.id)).toEqual(['ext.store-b']);
    expect(registry.listWorkflowPorts().map((p) => p.id)).toEqual(['ext.wf-b']);

    // Re-enable A -> both slots return cleanly alongside B
    await pm.enablePlugin('ext.store-a');
    expect(registry.listStorageProviders().map((p) => p.id).sort()).toEqual(['ext.store-a', 'ext.store-b']);
    expect(registry.listWorkflowPorts().map((p) => p.id).sort()).toEqual(['ext.wf-a', 'ext.wf-b']);

    // Reload B -> old subscriptions reclaimed before re-register (no duplicate error), A untouched
    await pm.reloadPlugin('ext.store-b');
    expect(pm.getPlugin('ext.store-b')?.status).toBe('active');
    expect(registry.listStorageProviders().map((p) => p.id).sort()).toEqual(['ext.store-a', 'ext.store-b']);
    expect(registry.listWorkflowPorts().map((p) => p.id).sort()).toEqual(['ext.wf-a', 'ext.wf-b']);

    // Hot-install user plugin and uninstall -> automatically reclaims its slots without harming A or B
    const userSrc = createPluginFixture(
      stagingDir,
      'ext.store-user',
      buildCapabilityPluginCode('ext.store-user', 'ext.wf-user'),
    );
    const installed = await pm.installFromFolder(userSrc);
    expect(installed.status).toBe('active');
    expect(registry.listStorageProviders().map((p) => p.id).sort()).toEqual([
      'ext.store-a',
      'ext.store-b',
      'ext.store-user',
    ]);
    expect(registry.listWorkflowPorts().map((p) => p.id).sort()).toEqual(['ext.wf-a', 'ext.wf-b', 'ext.wf-user']);

    await pm.uninstallPlugin('ext.store-user');
    expect(registry.getStorageProvider('ext.store-user')).toBeNull();
    expect(registry.getWorkflowPort('ext.wf-user')).toBeNull();
    expect(registry.listStorageProviders().map((p) => p.id).sort()).toEqual(['ext.store-a', 'ext.store-b']);
    expect(registry.listWorkflowPorts().map((p) => p.id).sort()).toEqual(['ext.wf-a', 'ext.wf-b']);

    await pm.shutdownAll();
    db.close();
  });

  it('runs settings migration exactly once across first activation, disable, enable, reload, and restart', async () => {
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'plugins');
    const userDir = path.join(root, 'user-plugins');
    const dbPath = path.join(root, 'stelaxis.db');
    const migrationLogPath = path.join(root, 'migrations.jsonl');
    fs.mkdirSync(builtinDir, { recursive: true });

    const pluginId = 'ext.migrate-v2';
    createManifestPluginFixture(
      builtinDir,
      {
        id: pluginId,
        name: 'Migrate V2 Fixture',
        version: '2.0.0',
        apiVersion: '1',
        category: 'utility',
        settingsSchemaVersion: 2,
        entry: { server: './dist/server.mjs' },
        contributes: {
          navItems: [],
          topbarWidget: false,
          settings: [
            { key: 'endpoint', label: 'Endpoint', type: 'text' },
            { key: 'apiKey', label: 'API Key', type: 'password', secret: true },
          ],
        },
        permissions: [],
      },
      `import fs from 'node:fs';
      const LOG_PATH = ${JSON.stringify(migrationLogPath)};
      export default {
        onMigrateSettings(fromVersion, toVersion, currentValues) {
          fs.appendFileSync(LOG_PATH, JSON.stringify({ fromVersion, toVersion, currentValues }) + '\\n');
          const next = { ...currentValues };
          if (typeof next.oldEndpoint === 'string') {
            next.endpoint = next.oldEndpoint;
            delete next.oldEndpoint;
          }
          next.migrated = true;
          return next;
        },
        activate(ctx) {
          ctx.registerRoute({
            method: 'GET',
            path: '/settings',
            handler: () => ({ body: ctx.settings.getAll() }),
          });
        },
      };`,
    );

    const readMigrations = (): { fromVersion: number; toVersion: number; currentValues: Record<string, unknown> }[] => {
      if (!fs.existsSync(migrationLogPath)) return [];
      return fs
        .readFileSync(migrationLogPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { fromVersion: number; toVersion: number; currentValues: Record<string, unknown> });
    };

    const db1 = new StelaxisDatabase(dbPath);
    db1.setSetting(pluginId, 'oldEndpoint', 'https://legacy.example.com');
    db1.setSetting(pluginId, 'apiKey', 'secret-token', true);

    const events1 = new EventBus();
    const pm1 = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: userDir, appDataRoot: root },
      db1,
      events1,
      new CoreCapabilityRegistry(),
      new RunOrchestrator(db1, events1),
    );

    await pm1.discoverAndLoadAll();
    expect(pm1.getPlugin(pluginId)?.status).toBe('active');
    const firstMigrations = readMigrations();
    expect(firstMigrations).toHaveLength(1);
    expect(firstMigrations[0]?.fromVersion).toBe(0);
    expect(firstMigrations[0]?.toVersion).toBe(2);
    expect(firstMigrations[0]?.currentValues.oldEndpoint).toBe('https://legacy.example.com');

    // _schemaVersion=2 is persisted in SQLite and hidden from ordinary settings snapshots
    const rawVersionRow = db1.db
      .prepare('SELECT value_json FROM settings WHERE scope = ? AND key = ?')
      .get(pluginId, '_schemaVersion') as { value_json: string } | undefined;
    expect(rawVersionRow?.value_json).toBe('2');
    expect(db1.getScopeSchemaVersion(pluginId)).toBe(2);
    expect(db1.getScopeSettings(pluginId)).toEqual({
      endpoint: 'https://legacy.example.com',
      apiKey: 'secret-token',
      migrated: true,
    });
    expect(db1.getScopeSettings(pluginId, true)).toEqual({
      endpoint: 'https://legacy.example.com',
      apiKey: '__REDACTED__',
      migrated: true,
    });

    const routeMatch = pm1.matchRoute(pluginId, 'GET', '/settings');
    expect(routeMatch).not.toBeNull();
    const settingsRes = await routeMatch!.route.handler({
      method: 'GET',
      path: '/settings',
      query: {},
      params: {},
      body: undefined,
      headers: {},
      signal: new AbortController().signal,
    });
    expect(Object.hasOwn(settingsRes.body as Record<string, unknown>, '_schemaVersion')).toBe(false);

    // Disable -> enable -> reload must remain strictly idempotent (migrationsCount === 1)
    await pm1.disablePlugin(pluginId);
    expect(pm1.getPlugin(pluginId)?.status).toBe('disabled');
    await pm1.enablePlugin(pluginId);
    expect(pm1.getPlugin(pluginId)?.status).toBe('active');
    await pm1.reloadPlugin(pluginId);
    expect(pm1.getPlugin(pluginId)?.status).toBe('active');
    expect(readMigrations()).toHaveLength(1);
    expect(db1.getScopeSchemaVersion(pluginId)).toBe(2);

    await pm1.shutdownAll();
    db1.close();

    // Restart with fresh StelaxisDatabase & PluginManager against the same SQLite file
    const db2 = new StelaxisDatabase(dbPath);
    const events2 = new EventBus();
    const pm2 = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: userDir, appDataRoot: root },
      db2,
      events2,
      new CoreCapabilityRegistry(),
      new RunOrchestrator(db2, events2),
    );
    await pm2.discoverAndLoadAll();
    expect(pm2.getPlugin(pluginId)?.status).toBe('active');
    expect(readMigrations()).toHaveLength(1);
    expect(db2.getScopeSchemaVersion(pluginId)).toBe(2);
    expect(db2.getScopeSettings(pluginId)).toEqual({
      endpoint: 'https://legacy.example.com',
      apiKey: 'secret-token',
      migrated: true,
    });
    await pm2.shutdownAll();
    db2.close();
  });

  it('blocks disablePlugin and uninstallPlugin with PluginInUseError (PLUGIN_IN_USE) for preflight and downloading runs across pluginId/providerId/engineId', async () => {
    const root = makeTmpDir();
    const builtinDir = path.join(root, 'plugins');
    const userDir = path.join(root, 'user-plugins');
    const stagingDir = path.join(root, 'staging');
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });

    const db = new StelaxisDatabase(':memory:');
    const events = new EventBus();
    const runs = new RunOrchestrator(db, events);
    const pm = new PluginManager(
      { builtinPluginsDir: builtinDir, userPluginsDir: userDir, appDataRoot: root },
      db,
      events,
      new CoreCapabilityRegistry(),
      runs,
    );

    const statuses: readonly ('preflight' | 'downloading')[] = ['preflight', 'downloading'];
    const roles: readonly { field: 'pluginId' | 'providerId' | 'engineId'; slug: string }[] = [
      { field: 'pluginId', slug: 'plugin' },
      { field: 'providerId', slug: 'provider' },
      { field: 'engineId', slug: 'engine' },
    ];

    for (const status of statuses) {
      for (const role of roles) {
        const pluginId = `ext.busy-${status}-${role.slug}`;
        const srcDir = createPluginFixture(stagingDir, pluginId, 'export default { activate() {} };');
        const installed = await pm.installFromFolder(srcDir);
        expect(installed.sourceType).toBe('user');
        expect(installed.status).toBe('active');

        const runId = `run-${status}-${role.slug}`;
        runs.createRun({
          id: runId,
          pluginId: role.field === 'pluginId' ? pluginId : 'ext.other-app',
          kind: 'train',
          title: `Active ${status} via ${role.field}`,
          status,
          providerId: role.field === 'providerId' ? pluginId : 'ext.other-provider',
          engineId: role.field === 'engineId' ? pluginId : 'ext.other-engine',
          session: null,
          config: {},
          metrics: {},
          autoStop: true,
        });

        await expectPluginInUseError(pm.disablePlugin(pluginId), pluginId, runId, status);
        expect(pm.getPlugin(pluginId)?.status).toBe('active');

        await expectPluginInUseError(pm.uninstallPlugin(pluginId), pluginId, runId, status);
        expect(pm.getPlugin(pluginId)?.status).toBe('active');

        // Once the run reaches a terminal state, uninstall succeeds cleanly
        runs.updateRun(runId, { status: 'stopped' });
        await pm.uninstallPlugin(pluginId);
        expect(pm.getPlugin(pluginId)).toBeNull();
      }
    }

    await pm.shutdownAll();
    db.close();
  });
});
