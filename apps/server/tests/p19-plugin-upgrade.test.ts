import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

interface FixtureZip { addFile(name: string, content: Buffer): void; toBuffer(): Buffer; }
const AdmZip = createRequire(new URL('../../../packages/core/package.json', import.meta.url))('adm-zip') as new () => FixtureZip;
const scope = 'ext.p19-fixture';
const secret = 'local-fixture-private-value';
const writtenByCandidate = 'local-fixture-private-candidate';
const host = { host: '127.0.0.1:8675' };
const fixtureKey = Symbol.for('stelaxis.test.p19-upgrade');
const globalFixture = globalThis as Record<symbol, unknown>;

interface Deferred { promise: Promise<void>; resolve: () => void; }
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

interface Counters {
  loads: string[]; starts: string[]; stops: string[]; seenSettings: string[]; migrations: string[];
  entered: Deferred; release: Deferred; replayStartupWrites: boolean; writeOnceOnPublish?: boolean; late?: () => string[];
}

function makeArchive(version: string, settingsSchemaVersion: number, opts: {
  id?: string; computeAlias?: string; waitBeforeCrash?: boolean; phase?: 'throw' | 'empty' | 'array' | 'activate' | 'wait'; permissions?: string[];
} = {}): Buffer {
  const v = JSON.stringify(version);
  const migrate = opts.phase === 'throw' ? `throw new Error(${JSON.stringify(secret)});`
    : opts.phase === 'empty' ? 'return {};' : opts.phase === 'array' ? 'return [];'
      : 'return { ...current, plain: "migrated" };';
  const wait = opts.phase === 'wait' || opts.waitBeforeCrash ? 'state.entered.resolve(); await state.release.promise;' : '';
  const crash = opts.phase === 'activate'
    ? `ctx.settings.set('privateValue', ${JSON.stringify(writtenByCandidate)}, { secret: true });
      state.late = () => [
        () => ctx.runs.createRun({ id: 'p19-late-create', pluginId: ctx.pluginId, kind: 'train', title: 'Late fixture',
          status: 'completed', providerId: 'ext.mock', config: {}, metrics: {}, autoStop: false }),
        () => ctx.runs.updateRun('p19-existing', { status: 'failed' }),
        () => ctx.runs.appendLog('p19-existing', 'info', 'late fixture log'),
      ].map(operation => {
        try { operation(); return 'unblocked'; }
        catch (error) { return error.code; }
      });
      throw new Error(${JSON.stringify(writtenByCandidate)});`
    : '';
  const registerCompute = opts.computeAlias ? `ctx.registry.registerComputeProvider({
    id: ${JSON.stringify(opts.computeAlias)}, displayName: 'Local compute fixture',
    async getOverview() { throw new Error('Unused in this fixture'); },
    async acquire() { throw new Error('Unused in this fixture'); }, async release() {}, async extend() { return { ok: false }; },
    async exec() { throw new Error('Unused in this fixture'); }, async uploadFile() {}, async downloadFile() {},
    async openPortForward() { throw new Error('Unused in this fixture'); }, async closePortForward() {},
  });` : '';
  const id = opts.id ?? scope;
  const manifest = {
    id, name: 'Upgrade fixture', version, apiVersion: '2', category: 'utility', description: '',
    settingsSchemaVersion, entry: { server: 'dist/server.mjs' }, permissions: opts.permissions ?? [],
    contributes: { group: 'system', settings: [
      { key: 'privateValue', label: 'Private', type: 'password' },
      { key: 'plain', label: 'Plain', type: 'text' },
    ] },
  };
  const server = `
    import { runtimeVersion } from './status.mjs';
    const state = globalThis[Symbol.for('stelaxis.test.p19-upgrade')];
    state.loads.push(${v});
    export default {
      onMigrateSettings(from, to, current) {
        state.migrations.push(${v});
        if (from === 0) return current;
        ${migrate}
      },
      async activate(ctx) {
        state.starts.push(${v});
        if (${v} === '1.0.0' && state.replayStartupWrites) ctx.settings.set('plain', 'old-init');
        ctx.events.on('settings.changed', event => {
          if (event.scope === ctx.pluginId) state.seenSettings.push(${v});
        });
        ${registerCompute}
        ctx.registerDiagnostic(() => []);
        ctx.events.on('plugin.changed', () => {
          if (${v} === '2.0.0' && state.writeOnceOnPublish) {
            state.writeOnceOnPublish = false;
            ctx.settings.set('afterPublish', 'saved-by-active-handler');
          }
        });
        ctx.registerRoute({ method: 'GET', path: '/version', handler: () => ({ body: { version: runtimeVersion, plain: ctx.settings.get('plain') } }) });
        ${wait}
        ${crash}
      },
      deactivate() { state.stops.push(${v}); },
    };
  `;
  const zip = new AdmZip();
  zip.addFile('stelaxis.plugin.json', Buffer.from(JSON.stringify(manifest)));
  zip.addFile('dist/server.mjs', Buffer.from(server));
  zip.addFile('dist/status.mjs', Buffer.from('export const runtimeVersion = ' + v + ';'));
  return zip.toBuffer();
}

const servers: StelaxisServerContext[] = [];
const temps: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length) await servers.pop()!.close();
  delete globalFixture[fixtureKey];
  while (temps.length) {
    const root = temps.pop()!;
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('stelaxis-p19-upgrade-')) {
      throw new Error('unexpected test directory');
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function boot(computeAlias?: string) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p19-upgrade-'));
  temps.push(rootDir);
  const dataDir = path.join(rootDir, 'data');
  const userPluginsDir = path.join(dataDir, 'user-plugins');
  const options = { rootDir, dataDir, userPluginsDir };
  const counters: Counters = { loads: [], starts: [], stops: [], seenSettings: [], migrations: [], entered: deferred(), release: deferred(), replayStartupWrites: true };
  globalFixture[fixtureKey] = counters;
  const context = await createStelaxisServer(options);
  servers.push(context);
  expect((await upload(context, makeArchive('1.0.0', 1, { computeAlias }), false)).statusCode).toBe(200);
  context.db.setSetting(scope, 'privateValue', secret, true);
  context.db.setSetting(scope, 'plain', 'original');
  context.db.setSetting('other.plugin', 'untouched', 'kept');
  context.runs.createRun({ id: 'p19-existing', pluginId: 'ext.independent', kind: 'train', title: 'Existing fixture',
    status: 'completed', providerId: 'ext.mock', config: {}, metrics: {}, autoStop: false });
  counters.seenSettings.length = 0;
  return { context, counters, options };
}

function upload(ctx: StelaxisServerContext, zip: Buffer, guarded = true) {
  const query = guarded ? '?expectedPluginId=' + scope + '&expectedVersion=1.0.0' : '';
  return ctx.app.inject({
    method: 'POST', url: '/api/core/plugins/install-zip' + query,
    headers: { ...host, 'content-type': 'application/zip' }, payload: zip,
  });
}

function getVersion(ctx: StelaxisServerContext) {
  return ctx.app.inject({ method: 'GET', url: '/api/plugins/' + scope + '/version', headers: host });
}

function assertOnlyInstalledAndActive(userPluginsDir: string): void {
  const names = fs.readdirSync(userPluginsDir);
  expect(names.filter((name) => !name.startsWith('.'))).toEqual([scope]);
  expect(names.filter((name) => name.startsWith('.'))).toHaveLength(1);
  expect(names.find((name) => name.startsWith('.'))).toMatch(/^\.runtime-/);
}

function diskVersion(userPluginsDir: string): string {
  return (JSON.parse(fs.readFileSync(path.join(userPluginsDir, scope, 'stelaxis.plugin.json'), 'utf8')) as { version: string }).version;
}

function assertPrivateConfig(ctx: StelaxisServerContext, version: number, expectedPlain: string): void {
  expect(ctx.db.getScopeSchemaVersion(scope)).toBe(version);
  expect(ctx.db.getSetting(scope, 'plain')).toBe(expectedPlain);
  expect(ctx.db.getSetting(scope, 'privateValue')).toBe(secret);
  expect(ctx.db.getScopeSecretKeys(scope).has('privateValue')).toBe(true);
  expect(ctx.db.getSetting('other.plugin', 'untouched')).toBe('kept');
}

describe('P19 real ZIP upgrade and rollback', () => {
  it.each(['throw', 'empty', 'array', 'activate'] as const)('keeps original disk, config, routes and subscriptions on %s failure', async (phase) => {
    const { context, counters, options } = await boot();
    const before = context.db.getScopeSettingsBaseline(scope);
    const changes: string[] = [];
    const observer = context.events.subscribeAll((e) => changes.push(e.type));
    try {
      const res = await upload(context, makeArchive('2.0.0', 2, { phase }));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({
        ok: false, code: 'PLUGIN_UPGRADE_ROLLED_BACK', stage: phase === 'activate' ? 'activate' : 'migrate',
        rolledBack: true, restoredVersion: '1.0.0',
      });
      expect(res.body).not.toContain(secret);
      expect(res.body).not.toContain(writtenByCandidate);
      if (phase === 'activate') {
        expect(counters.late?.()).toEqual(Array(3).fill('PLUGIN_SCOPE_ENDED'));
        expect(context.runs.getRun('p19-late-create')).toBeNull();
        expect(context.runs.getRun('p19-existing')?.status).toBe('completed');
        expect(context.runs.listLogs('p19-existing')).toEqual([]);
      }
      expect(changes).toEqual(['plugin.changed']);
      expect(context.db.getScopeSettingsBaseline(scope)).toEqual(before);
      expect(context.plugins.getPlugin(scope)).toMatchObject({ enabled: true, status: 'active' });
      expect(context.db.getPluginState(scope)).toMatchObject({ enabled: 1, version: '1.0.0', status: 'active' });
      expect(diskVersion(options.userPluginsDir)).toBe('1.0.0');
      assertOnlyInstalledAndActive(options.userPluginsDir);
      expect((await getVersion(context)).json()).toEqual({ version: '1.0.0', plain: 'original' });
      context.events.emit({ type: 'settings.changed', scope });
      expect(counters.seenSettings).toEqual(['1.0.0']);
      const history = context.plugins.getUpgradeHistory(scope);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ previousVersion: '1.0.0', targetVersion: '2.0.0', outcome: 'rolled_back' });
      const recordPath = path.join(options.dataDir, 'plugin-backups', scope, history[0]!.backupId + '.json');
      const recorded = fs.readFileSync(recordPath, 'utf8');
      expect(recorded).not.toContain(secret);
      expect(recorded).not.toContain(writtenByCandidate);
      expect(recorded).not.toContain(options.dataDir);
    } finally { await observer.dispose(); }
    await servers.pop()!.close();
    expect(fs.readdirSync(options.userPluginsDir)).toEqual([scope]);
    counters.replayStartupWrites = false;
    const reopened = await createStelaxisServer(options);
    servers.push(reopened);
    await reopened.plugins.discoverAndLoadAll();
    expect((await getVersion(reopened)).json()).toEqual({ version: '1.0.0', plain: 'original' });
    assertPrivateConfig(reopened, 1, 'original');
  });

  it('restores the old version when installing the staged directory fails', async () => {
    const { context, options, counters } = await boot();
    const rename = fs.renameSync.bind(fs);
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).includes('.zip-stage-') && String(to) === path.join(options.userPluginsDir, scope)) {
        throw new Error('fake replacement failure');
      }
      return rename(from, to);
    });
    const res = await upload(context, makeArchive('2.0.0', 2));
    spy.mockRestore();
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ stage: 'swap', restoredVersion: '1.0.0' });
    assertPrivateConfig(context, 1, 'original');
    expect(counters.starts).toEqual(['1.0.0', '1.0.0']);
    expect(diskVersion(options.userPluginsDir)).toBe('1.0.0');
    assertOnlyInstalledAndActive(options.userPluginsDir);
    expect((await getVersion(context)).json()).toMatchObject({ version: '1.0.0' });
  });

  it('keeps a concurrent settings save and never exposes the replacement while activation is pending', async () => {
    const { context, counters } = await boot();
    const pending = upload(context, makeArchive('2.0.0', 2, { phase: 'wait' }));
    try {
      await counters.entered.promise;
      expect(context.plugins.getPlugin(scope)?.manifest.version).toBe('1.0.0');
      expect((await getVersion(context)).json()).toMatchObject({ ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED' });
      const saved = await context.app.inject({ method: 'PUT', url: '/api/core/settings/' + scope, headers: host, payload: { plain: 'new-user-save' } });
      expect(saved.statusCode).toBe(200);
      expect(context.db.getSetting(scope, 'plain')).toBe('new-user-save');
      expect(context.db.getScopeSchemaVersion(scope)).toBe(1);
    } finally { counters.release.resolve(); }
    const result = await pending;
    expect(result.statusCode).toBe(422);
    expect(result.json()).toMatchObject({ stage: 'commit', restoredVersion: '1.0.0' });
    assertPrivateConfig(context, 1, 'new-user-save');
    expect((await getVersion(context)).json()).toMatchObject({ version: '1.0.0', plain: 'new-user-save' });
  });

  it('serializes overlapping requests, emits a single setting event, and does not repeat migration on reload or reopen', async () => {
    const { context, counters, options } = await boot();
    counters.writeOnceOnPublish = true;
    const events: string[] = [];
    const observer = context.events.subscribeAll((event) => events.push(event.type));
    const archive = makeArchive('2.0.0', 2, { phase: 'wait' });
    const first = upload(context, archive);
    await counters.entered.promise;
    const second = upload(context, archive);
    counters.release.resolve();
    const [upgraded, stale] = await Promise.all([first, second]);
    if (upgraded.statusCode !== 200) throw new Error(upgraded.body);
    expect(upgraded.json()).toMatchObject({ ok: true, upgrade: { previousVersion: '1.0.0', targetVersion: '2.0.0' } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'PLUGIN_UPGRADE_VERSION_CHANGED' });
    expect(events).toEqual(['plugin.changed', 'settings.changed']);
    await observer.dispose();
    expect(counters.seenSettings).toEqual(['2.0.0']);
    expect(context.db.getSetting(scope, 'afterPublish')).toBe('saved-by-active-handler');
    assertPrivateConfig(context, 2, 'migrated');
    expect((await getVersion(context)).json()).toMatchObject({ version: '2.0.0' });
    await context.plugins.reloadPlugin(scope);
    expect(counters.migrations).toEqual(['1.0.0', '2.0.0']);
    expect(diskVersion(options.userPluginsDir)).toBe('2.0.0');
    assertOnlyInstalledAndActive(options.userPluginsDir);
    await servers.pop()!.close();
    const reopened = await createStelaxisServer(options);
    servers.push(reopened);
    await reopened.plugins.discoverAndLoadAll();
    assertPrivateConfig(reopened, 2, 'migrated');
    expect((await getVersion(reopened)).json()).toMatchObject({ version: '2.0.0' });
    expect(counters.migrations).toEqual(['1.0.0', '2.0.0']);
  });

  it('upgrades without loading a disabled plugin, and migrates once on explicit enable', async () => {
    const { context, counters } = await boot();
    await context.plugins.disablePlugin(scope);
    const result = await upload(context, makeArchive('2.0.0', 2));
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ plugin: { enabled: false, status: 'disabled', manifest: { version: '2.0.0' } } });
    expect(counters.loads).toEqual(['1.0.0']);
    expect(counters.migrations).toEqual(['1.0.0']);
    assertPrivateConfig(context, 1, 'original');
    await context.plugins.reloadPlugin(scope);
    expect(counters.loads).toEqual(['1.0.0']);
    await context.plugins.enablePlugin(scope);
    await context.plugins.enablePlugin(scope);
    assertPrivateConfig(context, 2, 'migrated');
    expect(counters.migrations).toEqual(['1.0.0', '2.0.0']);
  });

  it('rejects cross-ID, expanded permissions, package downgrade and schema downgrade before writing a backup', async () => {
    const { context, options, counters } = await boot();
    const cases = [
      [makeArchive('2.0.0', 2, { id: 'ext.different' }), 'PLUGIN_UPGRADE_ID_MISMATCH'],
      [makeArchive('2.0.0', 2, { permissions: ['network.local'] }), 'PLUGIN_UPGRADE_PERMISSION_EXPANDED'],
      [makeArchive('0.5.0', 2), 'PLUGIN_UPGRADE_VERSION_NOT_NEWER'],
    ] as const;
    for (const [zip, code] of cases) {
      const result = await upload(context, zip);
      expect(result.statusCode).toBe(409);
      expect(result.json()).toMatchObject({ code });
    }
    context.db.commitMigratedSettings(scope, { targetVersion: 3 });
    const schemaDowngrade = await upload(context, makeArchive('2.0.0', 2));
    expect(schemaDowngrade.statusCode).toBe(409);
    expect(schemaDowngrade.json()).toMatchObject({ code: 'PLUGIN_UPGRADE_SCHEMA_DOWNGRADE' });
    expect(context.plugins.getUpgradeHistory(scope)).toEqual([]);
    expect(counters.starts).toEqual(['1.0.0']);
    expect(diskVersion(options.userPluginsDir)).toBe('1.0.0');
  });

  it('retains a pending disabled upgrade across restart and rolls back a failing first enable to the disabled old version', async () => {
    const { context, counters, options } = await boot();
    await context.plugins.disablePlugin(scope);
    const upgraded = await upload(context, makeArchive('2.0.0', 2, { phase: 'activate', waitBeforeCrash: true }));
    expect(upgraded.statusCode).toBe(200);
    expect(context.plugins.getUpgradeHistory(scope)[0]?.outcome).toBe('pending');
    const chained = await context.app.inject({
      method: 'POST', url: '/api/core/plugins/install-zip?expectedPluginId=' + scope + '&expectedVersion=2.0.0',
      headers: { ...host, 'content-type': 'application/zip' }, payload: makeArchive('3.0.0', 3),
    });
    expect(chained.statusCode).toBe(409);
    expect(chained.json()).toMatchObject({ code: 'PLUGIN_UPGRADE_PENDING_ENABLE' });
    await servers.pop()!.close();

    const reopened = await createStelaxisServer(options);
    servers.push(reopened);
    await reopened.plugins.discoverAndLoadAll();
    expect(reopened.plugins.getPlugin(scope)).toMatchObject({ enabled: false, status: 'disabled', manifest: { version: '2.0.0' } });
    expect(counters.loads).toEqual(['1.0.0']);
    const enabling = reopened.app.inject({ method: 'POST', url: '/api/core/plugins/' + scope + '/enable', headers: host, payload: {} });
    try {
      await counters.entered.promise;
      const save = await reopened.app.inject({ method: 'PUT', url: '/api/core/settings/' + scope, headers: host, payload: { plain: 'saved-while-disabled' } });
      expect(save.statusCode).toBe(200);
      expect(reopened.db.getScopeSchemaVersion(scope)).toBe(1);
    } finally { counters.release.resolve(); }
    const failed = await enabling;
    expect(failed.statusCode).toBe(422);
    expect(failed.json()).toMatchObject({
      code: 'PLUGIN_UPGRADE_ROLLED_BACK', restoredVersion: '1.0.0', stage: 'activate', rolledBack: true,
    });
    expect(failed.body).not.toContain(writtenByCandidate);
    expect(reopened.plugins.getPlugin(scope)).toMatchObject({ enabled: false, status: 'disabled', manifest: { version: '1.0.0' } });
    expect(reopened.db.getPluginState(scope)).toMatchObject({ enabled: 0, status: 'disabled', version: '1.0.0' });
    expect(reopened.plugins.getUpgradeHistory(scope)[0]?.outcome).toBe('rolled_back');
    expect(diskVersion(options.userPluginsDir)).toBe('1.0.0');
    expect(fs.readdirSync(options.userPluginsDir)).toEqual([scope]);
    expect((await getVersion(reopened)).statusCode).toBe(404);
    assertPrivateConfig(reopened, 1, 'saved-while-disabled');
    await servers.pop()!.close();

    counters.replayStartupWrites = false;
    const old = await createStelaxisServer(options);
    servers.push(old);
    await old.plugins.discoverAndLoadAll();
    await old.plugins.enablePlugin(scope);
    expect((await getVersion(old)).json()).toEqual({ version: '1.0.0', plain: 'saved-while-disabled' });
    expect(counters.migrations).toEqual(['1.0.0', '2.0.0']);
  });

  it('uninstalls a pending disabled upgrade without executing either package or retaining the rollback directory', async () => {
    const { context, counters, options } = await boot();
    await context.plugins.disablePlugin(scope);
    expect((await upload(context, makeArchive('2.0.0', 2))).statusCode).toBe(200);
    const response = await context.app.inject({ method: 'POST', url: '/api/core/plugins/' + scope + '/uninstall', headers: host, payload: {} });
    expect(response.statusCode).toBe(200);
    expect(counters.loads).toEqual(['1.0.0']);
    expect(context.db.getPluginState(scope)).toBeNull();
    expect(context.db.getScopeSettingsBaseline(scope)).toEqual({ version: 0, entries: [] });
    expect(fs.readdirSync(options.userPluginsDir)).toEqual([]);
    await context.plugins.discoverAndLoadAll();
    expect(context.plugins.getPlugin(scope)).toBeNull();
  });

  it('cleans partially re-registered old handlers when even rollback activation cannot finish', async () => {
    const { context, counters, options } = await boot();
    const spy = vi.spyOn(context.registry, 'registerDiagnostic').mockImplementationOnce(() => { throw new Error('fake failed registration'); });
    const result = await upload(context, makeArchive('2.0.0', 2, { phase: 'throw' }));
    spy.mockRestore();
    expect(result.statusCode).toBe(500);
    expect(result.json()).toMatchObject({ code: 'PLUGIN_UPGRADE_ROLLBACK_FAILED', rolledBack: false });
    context.events.emit({ type: 'settings.changed', scope });
    expect(counters.seenSettings).toEqual([]);
    expect(diskVersion(options.userPluginsDir)).toBe('1.0.0');
    assertPrivateConfig(context, 1, 'original');
    counters.replayStartupWrites = false;
    await context.plugins.discoverAndLoadAll();
    expect((await getVersion(context)).json()).toEqual({ version: '1.0.0', plain: 'original' });
    expect(context.plugins.getUpgradeHistory(scope)[0]?.outcome).toBe('rolled_back');
  });

  it('blocks upgrades used by an active local fixture before backup or unload', async () => {
    const { context, counters } = await boot();
    context.runs.createRun({ id: 'p19-active-fixture', pluginId: scope, kind: 'train', title: 'Active fixture',
      status: 'preflight', providerId: 'ext.mock', config: {}, metrics: {}, autoStop: false });
    const result = await upload(context, makeArchive('2.0.0', 2));
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'PLUGIN_IN_USE' });
    expect(counters.stops).toEqual([]);
    expect(context.plugins.getUpgradeHistory(scope)).toEqual([]);
    expect((await getVersion(context)).json()).toMatchObject({ version: '1.0.0' });
  });


  it('guards the actual typed capability alias across ZIP upgrade and uninstall, including after restart', async () => {
    const alias = 'ext.compute-alias';
    const { context, counters, options } = await boot(alias);
    const create = (id: string, providerId: string, engineId: string) => context.runs.createRun({
      id, providerId, engineId, pluginId: 'ext.independent', kind: 'train', title: 'Alias fixture',
      status: 'preflight', config: {}, metrics: {}, autoStop: false,
    });
    create('p19-correct-compute', alias, 'ext.unknown-engine');
    create('p19-wrong-engine-kind', 'ext.unknown-compute', alias);
    const uninstall = (ctx: StelaxisServerContext) => ctx.app.inject({
      method: 'POST', url: '/api/core/plugins/' + scope + '/uninstall', headers: host, payload: {},
    });
    for (const response of [await upload(context, makeArchive('2.0.0', 2)), await uninstall(context)]) {
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'PLUGIN_IN_USE', activeRuns: [{ id: 'p19-correct-compute' }] });
    }
    expect(counters.stops).toEqual([]);
    expect(context.plugins.getUpgradeHistory(scope)).toEqual([]);
    expect(context.registry.getComputeProvider(alias)?.id).toBe(alias);
    expect((await getVersion(context)).json()).toMatchObject({ version: '1.0.0' });

    // Legacy force-disable is explicit. It must not erase ownership while this run is still active.
    await context.plugins.disablePlugin(scope, { force: true });
    await servers.pop()!.close();
    const reopened = await createStelaxisServer(options);
    servers.push(reopened);
    await reopened.plugins.discoverAndLoadAll();
    expect(reopened.registry.getComputeProvider(alias)).toBeNull();
    expect(reopened.plugins.getPlugin(scope)?.status).toBe('disabled');
    expect((await uninstall(reopened)).json()).toMatchObject({ code: 'PLUGIN_IN_USE', activeRuns: [{ id: 'p19-correct-compute' }] });
    reopened.runs.updateRun('p19-correct-compute', { status: 'completed' });
    expect(reopened.runs.getRun('p19-wrong-engine-kind')?.status).toBe('preflight');
    expect((await uninstall(reopened)).statusCode).toBe(200);
  });

});
