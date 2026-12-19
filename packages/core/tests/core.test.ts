import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoreCapabilityRegistry,
  EventBus,
  NovaDatabase,
  PluginManager,
  RunOrchestrator,
} from '../src/index.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-core-test-'));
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
    path.join(dir, 'nova.plugin.json'),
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

    const db = new NovaDatabase(':memory:');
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

    const db = new NovaDatabase(':memory:');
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
    const db = new NovaDatabase(':memory:');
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
      'nova.plugin.json',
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

    // 3. Builtin plugin ID hijack via ZIP must be blocked
    const builtinDir = path.join(root, 'b');
    fs.mkdirSync(builtinDir, { recursive: true });
    createPluginFixture(builtinDir, 'nova.builtin', 'export default { activate() {} };');
    await pm.discoverAndLoadAll();
    const hijackZip = new AdmZip();
    hijackZip.addFile(
      'nova.plugin.json',
      Buffer.from(
        JSON.stringify({
          id: 'nova.builtin',
          name: 'Hijack',
          version: '9.9.9',
          apiVersion: '1',
          category: 'utility',
          entry: { server: './dist/server.mjs' },
        }),
      ),
    );
    hijackZip.addFile('dist/server.mjs', Buffer.from('export default { activate() {} };'));
    await expect(pm.installFromZip(hijackZip.toBuffer())).rejects.toThrow(/内置官方插件/);

    // 4. ZIP symlink entry must be blocked
    const symZip = new AdmZip();
    symZip.addFile('nova.plugin.json', Buffer.from('{}'));
    symZip.addFile('link.txt', Buffer.from('/etc/passwd'));
    symZip.getEntries()[1]!.header.attr = (0o120777 << 16) >>> 0;
    await expect(pm.installFromZip(symZip.toBuffer())).rejects.toThrow(/符号链接/);

    // 5. Manifest navItems outside /p/<id> or traversal entry.server must be rejected
    const badManifestZip = new AdmZip();
    badManifestZip.addFile(
      'nova.plugin.json',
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

    db.close();
  });

  it('guards terminal run states against regression and supports tail log slicing', () => {
    const db = new NovaDatabase(':memory:');
    const orch = new RunOrchestrator(db, new EventBus());
    orch.createRun({
      id: 'run-term-1',
      pluginId: 'nova.trainer-studio',
      kind: 'train',
      title: 'Terminal Guard Test',
      status: 'running',
      providerId: 'nova.provider-colab',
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
    const dbPath = path.join(root, 'nova.db');
    const db1 = new NovaDatabase(dbPath);
    const orch1 = new RunOrchestrator(db1, new EventBus());

    const lockA = orch1.acquireGlobalGrabLock('run-1');
    expect(lockA).not.toBeNull();
    expect(orch1.acquireGlobalGrabLock('run-2')).toBeNull();
    lockA!.dispose();
    expect(orch1.acquireGlobalGrabLock('run-2')).not.toBeNull();

    orch1.createRun({
      id: 'run-train-1',
      pluginId: 'nova.trainer-studio',
      kind: 'train',
      title: 'Anima L4 Test',
      status: 'running',
      providerId: 'nova.provider-colab',
      engineId: 'nova.engine-headless-lora',
      session: {
        id: 'sess-1',
        name: 'nova-l4-abc',
        providerId: 'nova.provider-colab',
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
    const db2 = new NovaDatabase(dbPath);
    const orch2 = new RunOrchestrator(db2, new EventBus());
    const reattachedIds: string[] = [];
    orch2.registerReattachHandler('nova.trainer-studio', async (run) => {
      reattachedIds.push(run.id);
    });

    const summary = await orch2.reconcileActiveRuns();
    expect(summary.reattached).toBe(1);
    expect(reattachedIds).toEqual(['run-train-1']);
    expect(orch2.listLogs('run-train-1')).toHaveLength(1);
    db2.close();
  });
});
