import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PluginHttpRequest, PluginManifestInput } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoreCapabilityRegistry, EventBus, StelaxisDatabase,
  PluginManager, RunOrchestrator, SETTINGS_SCHEMA_VERSION_KEY,
} from '../src/index.js';

interface RawSettingRow { key: string; value_json: string; is_secret: number }
interface TraceEntry { kind: 'migrate' | 'activate'; pluginId: string; from?: number; to?: number; values?: Record<string, unknown>; ctxId?: string }
interface Harness { root: string; builtinDir: string; dbPath: string; traceFile: string; db: StelaxisDatabase; events: EventBus; pm: PluginManager }

const tmpDirs: string[] = [];
const openDbs: StelaxisDatabase[] = [];
const activeManagers: PluginManager[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p02-migrate-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeManagers.length > 0) await activeManagers.pop()?.shutdownAll();
  while (openDbs.length > 0) {
    try { openDbs.pop()?.close(); } catch { /* already closed */ }
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function openHarness(root: string, dbPath = path.join(root, 'stelaxis.db')): Harness {
  const builtinDir = path.join(root, 'builtin');
  fs.mkdirSync(builtinDir, { recursive: true });
  const db = new StelaxisDatabase(dbPath);
  const events = new EventBus();
  const pm = new PluginManager(
    { builtinPluginsDir: builtinDir, userPluginsDir: path.join(root, 'user'), appDataRoot: root },
    db, events, new CoreCapabilityRegistry(), new RunOrchestrator(db, events),
  );
  openDbs.push(db);
  activeManagers.push(pm);
  return { root, builtinDir, dbPath, traceFile: path.join(root, 'trace.jsonl'), db, events, pm };
}

function mkManifest(id: string, extra?: Partial<PluginManifestInput>): PluginManifestInput {
  return {
    id, name: id, version: '2.0.0', apiVersion: '1', category: 'utility',
    settingsSchemaVersion: 2, entry: { server: './dist/server.mjs' }, ...extra,
  };
}

function writePlugin(builtinDir: string, manifest: PluginManifestInput, serverCode: string): void {
  const dir = path.join(builtinDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), serverCode, 'utf8');
}

function traceHeader(traceFile: string): string {
  return `import fs from 'node:fs';const rec=(e)=>fs.appendFileSync(${JSON.stringify(traceFile)},JSON.stringify(e)+'\\n','utf8');\n`;
}

function readTrace(traceFile: string): TraceEntry[] {
  if (!fs.existsSync(traceFile)) return [];
  return fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as TraceEntry);
}

function readRawRows(db: StelaxisDatabase, scope: string): RawSettingRow[] {
  return db.db.prepare('SELECT key, value_json, is_secret FROM settings WHERE scope = ? ORDER BY key').all(scope) as unknown as RawSettingRow[];
}

function readRawVersion(db: StelaxisDatabase, scope: string): number | null {
  const row = db.db.prepare('SELECT value_json FROM settings WHERE scope = ? AND key = ?').get(scope, SETTINGS_SCHEMA_VERSION_KEY) as { value_json: string } | undefined;
  return row ? (JSON.parse(row.value_json) as number) : null;
}

async function callRoute(pm: PluginManager, pluginId: string, method: string, subPath: string) {
  const matched = pm.matchRoute(pluginId, method, subPath);
  expect(matched).not.toBeNull();
  const req: PluginHttpRequest = {
    method, path: subPath, query: {}, params: matched!.params,
    body: undefined, headers: {}, signal: new AbortController().signal,
  };
  return matched!.route.handler(req);
}

describe('P02 atomic settings migration & isolation', () => {
  it('migrates empty (0->2) and existing (1->2) configs atomically without leaking _schemaVersion', async () => {
    const h = openHarness(makeTmpDir());
    const changedScopes: string[] = [];
    h.events.on('settings.changed', (ev) => changedScopes.push(ev.scope));

    writePlugin(
      h.builtinDir,
      mkManifest('ext.empty-v2', { contributes: { settings: [{ key: 'mode', label: 'Mode', type: 'text', defaultValue: 'safe' }] } }),
      `${traceHeader(h.traceFile)}export default { onMigrateSettings(from, to, cur, ctx) { rec({ kind: 'migrate', pluginId: ctx.pluginId, from, to, values: cur, ctxId: ctx.manifest.id }); return { mode: 'turbo', retries: 3, _schemaVersion: 99 }; }, activate(ctx) { rec({ kind: 'activate', pluginId: ctx.pluginId }); ctx.registerRoute({ method: 'GET', path: '/s', handler: () => ({ body: { all: ctx.settings.getAll(), ver: ctx.settings.get('_schemaVersion', 'hidden') } }) }); } };`,
    );

    h.db.setSetting('ext.upgrade-v2', 'oldEndpoint', 'https://legacy.invalid');
    h.db.setSetting('ext.upgrade-v2', 'deprecatedFlag', true);
    h.db.setSetting('ext.upgrade-v2', 'keepMe', 'yes');
    h.db.commitMigratedSettings('ext.upgrade-v2', { targetVersion: 1 });
    writePlugin(
      h.builtinDir,
      mkManifest('ext.upgrade-v2'),
      `${traceHeader(h.traceFile)}export default { onMigrateSettings(from, to, cur, ctx) { rec({ kind: 'migrate', pluginId: ctx.pluginId, from, to, values: cur, ctxId: ctx.manifest.id }); const next = { ...cur, endpoint: cur.oldEndpoint + '/v2', addedInV2: true }; delete next.oldEndpoint; delete next.deprecatedFlag; return next; }, activate(ctx) { rec({ kind: 'activate', pluginId: ctx.pluginId }); ctx.registerRoute({ method: 'GET', path: '/s', handler: () => ({ body: { all: ctx.settings.getAll() } }) }); } };`,
    );

    h.db.setSetting('ext.no-hook-v2', 'userPref', 'stay');
    writePlugin(h.builtinDir, mkManifest('ext.no-hook-v2'), 'export default { activate() {} };');

    await h.pm.discoverAndLoadAll();
    expect(h.pm.getPlugin('ext.empty-v2')?.status).toBe('active');
    expect(h.pm.getPlugin('ext.upgrade-v2')?.status).toBe('active');
    expect(h.pm.getPlugin('ext.no-hook-v2')?.status).toBe('active');

    expect(readRawVersion(h.db, 'ext.empty-v2')).toBe(2);
    expect(h.db.getScopeSchemaVersion('ext.empty-v2')).toBe(2);
    expect(h.db.getScopeSettings('ext.empty-v2')).toEqual({ mode: 'turbo', retries: 3 });
    expect(SETTINGS_SCHEMA_VERSION_KEY in h.db.getScopeSettings('ext.empty-v2')).toBe(false);
    expect((await callRoute(h.pm, 'ext.empty-v2', 'GET', '/s')).body).toEqual({ all: { mode: 'turbo', retries: 3 }, ver: 'hidden' });

    expect(readRawVersion(h.db, 'ext.upgrade-v2')).toBe(2);
    expect(h.db.getScopeSettings('ext.upgrade-v2')).toEqual({ keepMe: 'yes', endpoint: 'https://legacy.invalid/v2', addedInV2: true });
    expect(SETTINGS_SCHEMA_VERSION_KEY in h.db.getScopeSettings('ext.upgrade-v2')).toBe(false);
    expect((await callRoute(h.pm, 'ext.upgrade-v2', 'GET', '/s')).body).toEqual({ all: { keepMe: 'yes', endpoint: 'https://legacy.invalid/v2', addedInV2: true } });

    expect(readRawVersion(h.db, 'ext.no-hook-v2')).toBe(2);
    expect(h.db.getScopeSettings('ext.no-hook-v2')).toEqual({ userPref: 'stay' });

    const migrates = readTrace(h.traceFile).filter((e) => e.kind === 'migrate').sort((a, b) => a.pluginId.localeCompare(b.pluginId));
    expect(migrates).toEqual([
      { kind: 'migrate', pluginId: 'ext.empty-v2', from: 0, to: 2, values: {}, ctxId: 'ext.empty-v2' },
      { kind: 'migrate', pluginId: 'ext.upgrade-v2', from: 1, to: 2, values: { deprecatedFlag: true, keepMe: 'yes', oldEndpoint: 'https://legacy.invalid' }, ctxId: 'ext.upgrade-v2' },
    ]);
    expect([...changedScopes].sort()).toEqual(['ext.empty-v2', 'ext.no-hook-v2', 'ext.upgrade-v2']);
  });

  it('rolls back entire transaction and skips activate on throw, non-plain, or unserializable returns, then recovers', async () => {
    const h = openHarness(makeTmpDir());
    const changedScopes: string[] = [];
    h.events.on('settings.changed', (ev) => changedScopes.push(ev.scope));

    const manifest = mkManifest('ext.fail-mig', { contributes: { settings: [{ key: 'apiSecret', label: 'Secret', type: 'password' }] } });
    h.db.setSetting('ext.fail-mig', 'keepKey', 'orig');
    h.db.setSetting('ext.fail-mig', 'apiSecret', 'top-secret', true);
    h.db.commitMigratedSettings('ext.fail-mig', { targetVersion: 1 });
    const baselineRows = readRawRows(h.db, 'ext.fail-mig');

    const failBodies = [
      `throw new Error('migrate-boom');`,
      `return null;`,
      `return ['not', 'an', 'object'];`,
      `return 'bad-string';`,
      `const c = {}; c.self = c; return { keepKey: 'partial', bad: c };`,
      `return { keepKey: 'partial', bad: 123n };`,
      `return { keepKey: 'partial', bad: Number.NaN };`,
    ];

    for (let i = 0; i < failBodies.length; i++) {
      writePlugin(h.builtinDir, manifest, `${traceHeader(h.traceFile)}export default { onMigrateSettings(from, to) { rec({ kind: 'migrate', pluginId: 'ext.fail-mig', from, to }); ${failBodies[i]!} }, activate() { rec({ kind: 'activate', pluginId: 'ext.fail-mig' }); } };`);
      if (i === 0) await h.pm.discoverAndLoadAll();
      else await h.pm.enablePlugin('ext.fail-mig');

      const desc = h.pm.getPlugin('ext.fail-mig');
      expect(desc?.status).toBe('error');
      expect(desc?.lastError).toBeTruthy();
      expect(readTrace(h.traceFile).filter((e) => e.kind === 'activate')).toHaveLength(0);
      expect(readRawRows(h.db, 'ext.fail-mig')).toEqual(baselineRows);
      expect(h.db.getScopeSchemaVersion('ext.fail-mig')).toBe(1);
      expect(changedScopes).toEqual([]);
    }

    writePlugin(h.builtinDir, manifest, `${traceHeader(h.traceFile)}export default { onMigrateSettings(from, to, cur) { rec({ kind: 'migrate', pluginId: 'ext.fail-mig', from, to }); return { ...cur, keepKey: 'migrated', fresh: true }; }, activate() { rec({ kind: 'activate', pluginId: 'ext.fail-mig' }); } };`);
    const recovered = await h.pm.enablePlugin('ext.fail-mig');
    expect(recovered.status).toBe('active');
    expect(recovered.lastError).toBeNull();
    expect(readTrace(h.traceFile).filter((e) => e.kind === 'activate')).toHaveLength(1);
    expect(readRawVersion(h.db, 'ext.fail-mig')).toBe(2);
    expect(h.db.getScopeSettings('ext.fail-mig', true)).toEqual({ apiSecret: '__REDACTED__', fresh: true, keepKey: 'migrated' });
    expect(changedScopes).toEqual(['ext.fail-mig']);
  });

  it('runs migration strictly once across enablePlugin, reloadPlugin, and full DB restart', async () => {
    const root = makeTmpDir();
    const h1 = openHarness(root);
    h1.db.setSetting('ext.idem', 'legacy', 'v1');
    writePlugin(h1.builtinDir, mkManifest('ext.idem'), `${traceHeader(h1.traceFile)}export default { onMigrateSettings(from, to, cur) { rec({ kind: 'migrate', pluginId: 'ext.idem', from, to }); return { current: cur.legacy + '->v2' }; }, activate() { rec({ kind: 'activate', pluginId: 'ext.idem' }); } };`);

    await h1.pm.discoverAndLoadAll();
    const firstActivation = h1.pm.getPlugin('ext.idem')?.loadedAt;
    expect(firstActivation).toBeDefined();
    expect((await h1.pm.enablePlugin('ext.idem')).loadedAt).toBe(firstActivation);
    expect(readTrace(h1.traceFile).filter((e) => e.kind === 'activate')).toHaveLength(1);

    await h1.pm.disablePlugin('ext.idem');
    expect((await h1.pm.enablePlugin('ext.idem')).status).toBe('active');
    await h1.pm.reloadPlugin('ext.idem');
    await h1.pm.shutdownAll();
    h1.db.close();

    const h2 = openHarness(root, h1.dbPath);
    await h2.pm.discoverAndLoadAll();
    expect(h2.pm.getPlugin('ext.idem')?.status).toBe('active');
    expect(readRawVersion(h2.db, 'ext.idem')).toBe(2);
    expect(h2.db.getScopeSettings('ext.idem')).toEqual({ current: 'v1->v2' });

    const trace = readTrace(h1.traceFile);
    expect(trace.filter((e) => e.kind === 'migrate')).toHaveLength(1);
    expect(trace.filter((e) => e.kind === 'activate')).toHaveLength(4);
  });

  it('refuses to migrate or downgrade stored _schemaVersion 3 when manifest declares 2', async () => {
    const h = openHarness(makeTmpDir());
    h.db.setSetting('ext.downgrade', 'futureField', 'v3-value');
    h.db.setSetting('ext.downgrade', 'token', 'v3-secret', true);
    h.db.commitMigratedSettings('ext.downgrade', { targetVersion: 3 });

    writePlugin(h.builtinDir, mkManifest('ext.downgrade', { version: '1.9.0' }), `${traceHeader(h.traceFile)}export default { onMigrateSettings(from, to) { rec({ kind: 'migrate', pluginId: 'ext.downgrade', from, to }); throw new Error('must-not-run'); }, activate() { rec({ kind: 'activate', pluginId: 'ext.downgrade' }); } };`);

    await h.pm.discoverAndLoadAll();
    await h.pm.reloadPlugin('ext.downgrade');
    expect(h.pm.getPlugin('ext.downgrade')?.status).toBe('active');
    expect(readTrace(h.traceFile).filter((e) => e.kind === 'migrate')).toHaveLength(0);
    expect(readTrace(h.traceFile).filter((e) => e.kind === 'activate')).toHaveLength(2);
    expect(readRawVersion(h.db, 'ext.downgrade')).toBe(3);
    expect(h.db.getScopeSettings('ext.downgrade', false)).toEqual({ futureField: 'v3-value', token: 'v3-secret' });
    expect(h.db.getScopeSettings('ext.downgrade', true)).toEqual({ futureField: 'v3-value', token: '__REDACTED__' });
  });

  it('preserves is_secret flags and isolates migration and rollback across plugins and core scope', async () => {
    const h = openHarness(makeTmpDir());
    h.db.setSetting('core', 'hostTheme', 'dark');
    h.db.setSetting('core', 'coreSecret', 'core-s', true);
    h.db.commitMigratedSettings('core', { targetVersion: 1 });
    const coreBefore = readRawRows(h.db, 'core');

    h.db.setSetting('ext.alpha', 'apiToken', 'tok-1', false);
    h.db.setSetting('ext.alpha', 'loginPass', 'pw-1', false);
    h.db.setSetting('ext.alpha', 'legacySecret', 'leg-1', true);
    h.db.setSetting('ext.alpha', 'plain', 'old');
    h.db.commitMigratedSettings('ext.alpha', { targetVersion: 1 });

    h.db.setSetting('ext.beta', 'plain', 'beta-orig');
    h.db.setSetting('ext.beta', 'betaSecret', 'beta-s', true);
    h.db.commitMigratedSettings('ext.beta', { targetVersion: 1 });
    const betaBefore = readRawRows(h.db, 'ext.beta');

    writePlugin(
      h.builtinDir,
      mkManifest('ext.alpha', { contributes: { settings: [{ key: 'apiToken', label: 'Token', type: 'text', secret: true }, { key: 'loginPass', label: 'Pass', type: 'password' }] } }),
      `export default { onMigrateSettings(_f, _t, cur) { return { ...cur, plain: 'alpha-v2' }; }, activate() {} };`,
    );
    writePlugin(h.builtinDir, mkManifest('ext.beta'), `export default { onMigrateSettings() { throw new Error('beta-fail'); }, activate() {} };`);

    await h.pm.discoverAndLoadAll();
    expect(h.pm.getPlugin('ext.alpha')?.status).toBe('active');
    expect(h.pm.getPlugin('ext.beta')?.status).toBe('error');

    expect(h.db.getScopeSettings('ext.alpha', true)).toEqual({ apiToken: '__REDACTED__', legacySecret: '__REDACTED__', loginPass: '__REDACTED__', plain: 'alpha-v2' });
    expect(readRawRows(h.db, 'ext.alpha').filter((r) => r.is_secret === 1).map((r) => r.key)).toEqual(['apiToken', 'legacySecret', 'loginPass']);
    expect(readRawVersion(h.db, 'ext.alpha')).toBe(2);
    expect(readRawRows(h.db, 'ext.beta')).toEqual(betaBefore);
    expect(readRawRows(h.db, 'core')).toEqual(coreBefore);
  });

  it('blocks tampering with _schemaVersion via ctx.settings and StelaxisDatabase APIs', async () => {
    const h = openHarness(makeTmpDir());
    writePlugin(
      h.builtinDir,
      mkManifest('ext.guard'),
      `export default { activate(ctx) { ctx.registerRoute({ method: 'POST', path: '/tamper', handler: () => { let threw = ''; try { ctx.settings.set('_schemaVersion', 999); } catch (e) { threw = e instanceof Error ? e.message : String(e); } return { body: { threw, get: ctx.settings.get('_schemaVersion', 'fb'), hasKey: '_schemaVersion' in ctx.settings.getAll() } }; } }); } };`,
    );

    await h.pm.discoverAndLoadAll();
    expect((await callRoute(h.pm, 'ext.guard', 'POST', '/tamper')).body).toEqual({
      threw: expect.stringContaining('_schemaVersion'), get: 'fb', hasKey: false,
    });
    expect(readRawVersion(h.db, 'ext.guard')).toBe(2);
    expect(() => h.db.setSetting('ext.guard', SETTINGS_SCHEMA_VERSION_KEY, 999)).toThrow(/_schemaVersion/);
    expect(() => h.db.deleteSetting('ext.guard', SETTINGS_SCHEMA_VERSION_KEY)).toThrow(/_schemaVersion/);
    expect(h.db.getSetting('ext.guard', SETTINGS_SCHEMA_VERSION_KEY, 'fb')).toBe('fb');
    expect(h.db.getScopeSchemaVersion('ext.guard')).toBe(2);
  });
});
