import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PluginManifest, PluginManifestInput, PluginServerModule } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoreCapabilityRegistry, EventBus, StelaxisDatabase, PluginManager,
  REDACTED_SECRET_PLACEHOLDER, RunOrchestrator, SETTINGS_SCHEMA_VERSION_KEY,
  SettingsMigrationConflictError, runSettingsMigrationBeforeActivate,
} from '../src/index.js';

interface RawRow { key: string; value_json: string; is_secret: number }
interface Deferred { promise: Promise<void>; resolve: () => void }
interface BarrierState { entered: Deferred; release: Deferred; activateCount: number; seen: Record<string, unknown>[]; pauseOnce: boolean }

const tmpDirs: string[] = [];
const openDbs: StelaxisDatabase[] = [];
const managers: PluginManager[] = [];
const globalKeys: symbol[] = [];
const g = globalThis as Record<symbol, unknown>;

const deferred = (): Deferred => {
  let resolve!: () => void;
  return { promise: new Promise<void>((res) => { resolve = res; }), resolve };
};

function makeBarrier(label: string): { key: symbol; state: BarrierState } {
  const key = Symbol.for(`stelaxis.p02.conc.${label}.${Date.now()}.${Math.random()}`);
  const state: BarrierState = { entered: deferred(), release: deferred(), activateCount: 0, seen: [], pauseOnce: true };
  g[key] = state;
  globalKeys.push(key);
  return { key, state };
}

function openHarness(root = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p02-conc-')), dbPath = path.join(root, 'stelaxis.db')) {
  tmpDirs.push(root);
  const builtinDir = path.join(root, 'builtin');
  fs.mkdirSync(builtinDir, { recursive: true });
  const db = new StelaxisDatabase(dbPath);
  const events = new EventBus();
  const pm = new PluginManager(
    { builtinPluginsDir: builtinDir, userPluginsDir: path.join(root, 'user'), appDataRoot: root },
    db, events, new CoreCapabilityRegistry(), new RunOrchestrator(db, events),
  );
  openDbs.push(db);
  managers.push(pm);
  return { root, builtinDir, dbPath, db, events, pm };
}

const mkManifest = (id: string, extra?: Partial<PluginManifestInput>): PluginManifestInput => ({
  id, name: id, version: '2.0.0', apiVersion: '1', category: 'utility',
  settingsSchemaVersion: 2, entry: { server: './dist/server.mjs' }, ...extra,
});

const mkFull = (id: string, extra?: Partial<PluginManifest>): PluginManifest => ({
  id, name: id, version: '2.0.0', apiVersion: '1', category: 'utility', description: '',
  settingsSchemaVersion: 2, entry: { server: './dist/server.mjs' },
  contributes: { navItems: [], topbarWidget: false, settings: [] }, permissions: [], ...extra,
});

function writePlugin(builtinDir: string, manifest: PluginManifestInput, code: string): void {
  const dir = path.join(builtinDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), code, 'utf8');
}

const rawRows = (db: StelaxisDatabase, scope: string): RawRow[] => db.db
  .prepare('SELECT key, value_json, is_secret FROM settings WHERE scope = ? ORDER BY key')
  .all(scope) as unknown as RawRow[];

const rawRowMap = (db: StelaxisDatabase, scope: string): Record<string, RawRow> => (
  Object.fromEntries(rawRows(db, scope).map((r) => [r.key, r]))
);

afterEach(async () => {
  while (managers.length > 0) await managers.pop()?.shutdownAll();
  while (openDbs.length > 0) {
    try { openDbs.pop()?.close(); } catch { /* already closed */ }
  }
  while (globalKeys.length > 0) { const k = globalKeys.pop(); if (k) delete g[k]; }
  while (tmpDirs.length > 0) { const d = tmpDirs.pop(); if (d) fs.rmSync(d, { recursive: true, force: true }); }
});

describe('P02 settings secret promotion, CAS concurrency & empty-object guards', () => {
  it('promotes plain rows to is_secret=1 in place during no-hook upgrades (null and hookless module)', async () => {
    const h = openHarness();
    const changed: string[] = [];
    h.events.on('settings.changed', (ev) => changed.push(ev.scope));
    const schema = [
      { key: 'apiPass', label: 'Pass', type: 'password' as const },
      { key: 'apiKey', label: 'Key', type: 'text' as const, secret: true },
      { key: 'emptySec', label: 'Empty', type: 'password' as const },
      { key: 'plain', label: 'Plain', type: 'text' as const },
    ];

    h.db.setSetting('ext.null-mod', 'apiPass', 'demo-null-pw', false);
    h.db.setSetting('ext.null-mod', 'apiKey', 'demo-null-key', false);
    h.db.setSetting('ext.null-mod', 'emptySec', '', false);
    h.db.setSetting('ext.null-mod', 'legacySec', 'demo-null-leg', true);
    h.db.setSetting('ext.null-mod', 'plain', 'keep-me', false);
    h.db.commitMigratedSettings('ext.null-mod', { targetVersion: 1 });
    const nullManifest = mkFull('ext.null-mod', { contributes: { navItems: [], topbarWidget: false, settings: schema } });
    expect(await runSettingsMigrationBeforeActivate({ manifest: nullManifest, pluginMod: null, storage: h.db, events: h.events }))
      .toEqual({ migrated: true, previousVersion: 1, currentVersion: 2 });

    const r1 = rawRowMap(h.db, 'ext.null-mod');
    expect(r1.apiPass).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(h.db.getSetting('ext.null-mod','apiPass'))).toBe('"demo-null-pw"');
    expect(r1.apiKey).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(h.db.getSetting('ext.null-mod','apiKey'))).toBe('"demo-null-key"');
    expect(r1.emptySec).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(h.db.getSetting('ext.null-mod','emptySec'))).toBe('""');
    expect(r1.legacySec).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(h.db.getSetting('ext.null-mod','legacySec'))).toBe('"demo-null-leg"');
    expect(r1.plain).toMatchObject({ value_json: '"keep-me"', is_secret: 0 });
    expect(h.db.getScopeSettings('ext.null-mod', true)).toEqual({
      apiPass: REDACTED_SECRET_PLACEHOLDER, apiKey: REDACTED_SECRET_PLACEHOLDER, emptySec: '', legacySec: REDACTED_SECRET_PLACEHOLDER, plain: 'keep-me',
    });
    expect(h.db.getScopeSettings('ext.null-mod', false)).toEqual({
      apiPass: 'demo-null-pw', apiKey: 'demo-null-key', emptySec: '', legacySec: 'demo-null-leg', plain: 'keep-me',
    });

    h.db.setSetting('ext.no-hook-sec', 'apiPass', 'demo-pm-pw', false);
    h.db.setSetting('ext.no-hook-sec', 'apiKey', 'demo-pm-key', false);
    h.db.setSetting('ext.no-hook-sec', 'plain', 'stay', false);
    h.db.commitMigratedSettings('ext.no-hook-sec', { targetVersion: 1 });
    writePlugin(h.builtinDir, mkManifest('ext.no-hook-sec', { contributes: { settings: schema } }), 'export default { activate() {} };\n');
    await h.pm.discoverAndLoadAll();
    expect(h.pm.getPlugin('ext.no-hook-sec')?.status).toBe('active');
    expect(h.db.getScopeSchemaVersion('ext.no-hook-sec')).toBe(2);
    expect(h.db.getScopeSettings('ext.no-hook-sec', true)).toEqual({ apiPass: REDACTED_SECRET_PLACEHOLDER, apiKey: REDACTED_SECRET_PLACEHOLDER, plain: 'stay' });
    expect(h.db.getScopeSettings('ext.no-hook-sec', false)).toEqual({ apiPass: 'demo-pm-pw', apiKey: 'demo-pm-key', plain: 'stay' });
    expect(rawRowMap(h.db, 'ext.no-hook-sec').apiPass?.is_secret).toBe(1);
    expect(rawRowMap(h.db, 'ext.no-hook-sec').apiKey?.is_secret).toBe(1);
    expect(changed.sort()).toEqual(['ext.no-hook-sec', 'ext.null-mod']);

    expect(await runSettingsMigrationBeforeActivate({ manifest: nullManifest, pluginMod: null, storage: h.db, events: h.events }))
      .toEqual({ migrated: false, previousVersion: 2, currentVersion: 2 });
    expect(changed).toHaveLength(2);
  });

  it('rejects concurrent modify, insert, delete, secret-flag flip & version bump via CAS without holding lock', async () => {
    const cases: { name: string; reason: 'settings_changed' | 'version_changed'; ver: number; mutate: (db: StelaxisDatabase, s: string) => void; verify: (db: StelaxisDatabase, s: string) => void }[] = [
      { name: 'modify', reason: 'settings_changed', ver: 1, mutate: (db, s) => db.setSetting(s, 'pref', 'concurrent-edit'), verify: (db, s) => expect(db.getScopeSettings(s, false)).toEqual({ pref: 'concurrent-edit', dropMe: 'orig' }) },
      { name: 'insert', reason: 'settings_changed', ver: 1, mutate: (db, s) => db.setSetting(s, 'added', true), verify: (db, s) => expect(db.getScopeSettings(s, false)).toEqual({ pref: 'v1', dropMe: 'orig', added: true }) },
      { name: 'delete', reason: 'settings_changed', ver: 1, mutate: (db, s) => db.deleteSetting(s, 'dropMe'), verify: (db, s) => expect(db.getScopeSettings(s, false)).toEqual({ pref: 'v1' }) },
      { name: 'secret-flip', reason: 'settings_changed', ver: 1, mutate: (db, s) => db.setSetting(s, 'pref', 'v1', true), verify: (db,s)=>{expect(rawRowMap(db,s).pref).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});expect(db.getSetting(s,'pref')).toBe('v1');} },
      { name: 'version-bump', reason: 'version_changed', ver: 2, mutate: (db, s) => { db.setSetting(s, 'pref', 'other-v2'); db.commitMigratedSettings(s, { targetVersion: 2 }); }, verify: (db, s) => expect(db.getScopeSettings(s, false)).toEqual({ pref: 'other-v2', dropMe: 'orig' }) },
    ];

    for (const tc of cases) {
      const h = openHarness();
      const writer = new StelaxisDatabase(h.dbPath);
      writer.db.exec('PRAGMA busy_timeout = 200;');
      openDbs.push(writer);
      const scope = `ext.cas-${tc.name}`;
      const changed: string[] = [];
      h.events.on('settings.changed', (ev) => changed.push(ev.scope));
      h.db.setSetting(scope, 'pref', 'v1', false);
      h.db.setSetting(scope, 'dropMe', 'orig', false);
      h.db.commitMigratedSettings(scope, { targetVersion: 1 });

      const entered = deferred();
      const release = deferred();
      const mod: PluginServerModule = {
        activate() {},
        async onMigrateSettings(_f, _t, cur) { entered.resolve(); await release.promise; return { ...cur, pref: 'stale-mig', migratedOnly: true }; },
      };
      const pending = runSettingsMigrationBeforeActivate({ manifest: mkFull(scope), pluginMod: mod, storage: h.db, events: h.events });
      await entered.promise;
      // Separate SQLite connection proves no write lock is held across await.
      tc.mutate(writer, scope);
      release.resolve();

      let caught: unknown;
      try { await pending; } catch (err) { caught = err; }
      expect(caught).toBeInstanceOf(SettingsMigrationConflictError);
      const conflictErr = caught as SettingsMigrationConflictError;
      expect(conflictErr.code).toBe('SETTINGS_MIGRATION_CONFLICT');
      expect(conflictErr.pluginId).toBe(scope);
      expect(conflictErr.reason).toBe(tc.reason);
      expect(h.db.getScopeSchemaVersion(scope)).toBe(tc.ver);
      tc.verify(h.db, scope);
      expect(changed).toEqual([]);
      expect('migratedOnly' in h.db.getScopeSettings(scope, false)).toBe(false);
    }
  });

  it('sets error without activating on PluginManager conflict, then retries safely on enablePlugin', async () => {
    const h = openHarness();
    const changed: string[] = [];
    h.events.on('settings.changed', (ev) => changed.push(ev.scope));
    const scope = 'ext.pm-cas-retry';
    h.db.setSetting(scope, 'pref', 'old');
    h.db.commitMigratedSettings(scope, { targetVersion: 1 });
    const { key, state } = makeBarrier('pm-cas-retry');
    const keyExpr = `Symbol.for(${JSON.stringify(Symbol.keyFor(key))})`;
    writePlugin(
      h.builtinDir, mkManifest(scope),
      `export default { async onMigrateSettings(_f, _t, cur) { const s = globalThis[${keyExpr}]; s.seen.push({ ...cur }); if (s.pauseOnce) { s.pauseOnce = false; s.entered.resolve(); await s.release.promise; } return { ...cur, migrated: true }; }, activate() { globalThis[${keyExpr}].activateCount += 1; } };\n`,
    );

    const loadTask = h.pm.discoverAndLoadAll();
    await state.entered.promise;
    h.db.setSetting(scope, 'pref', 'concurrent-val');
    h.db.setSetting(scope, 'extra', 42);
    state.release.resolve();
    await loadTask;

    expect(h.pm.getPlugin(scope)?.status).toBe('error');
    expect(state.activateCount).toBe(0);
    expect(h.db.getScopeSchemaVersion(scope)).toBe(1);
    expect(h.db.getScopeSettings(scope, false)).toEqual({ pref: 'concurrent-val', extra: 42 });
    expect(changed).toEqual([]);

    const retried = await h.pm.enablePlugin(scope);
    expect(retried.status).toBe('active');
    expect(retried.lastError).toBeNull();
    expect(state.activateCount).toBe(1);
    expect(state.seen).toEqual([{ pref: 'old' }, { pref: 'concurrent-val', extra: 42 }]);
    expect(h.db.getScopeSchemaVersion(scope)).toBe(2);
    expect(h.db.getScopeSettings(scope, false)).toEqual({ pref: 'concurrent-val', extra: 42, migrated: true });
    expect(changed).toEqual([scope]);
  });

  it('rejects empty/meta-only/undefined-only returns when rows exist, and allows {} on empty scope', async () => {
    const h = openHarness();
    const changed: string[] = [];
    h.events.on('settings.changed', (ev) => changed.push(ev.scope));
    const existingId = 'ext.nonempty-guard';
    h.db.setSetting(existingId, 'keep', 'yes');
    h.db.commitMigratedSettings(existingId, { targetVersion: 1 });
    const before = rawRows(h.db, existingId);
    const badReturns = ['{}', '{ _schemaVersion: 2 }', '{ gone: undefined, _schemaVersion: 2 }'];
    for (let i = 0; i < badReturns.length; i++) {
      writePlugin(h.builtinDir, mkManifest(existingId), `export default { onMigrateSettings() { return ${badReturns[i]!}; }, activate() { throw new Error('must-not-activate'); } };\n`);
      if (i === 0) await h.pm.discoverAndLoadAll();
      else await h.pm.enablePlugin(existingId);
      expect(h.pm.getPlugin(existingId)?.status).toBe('error');
      expect(rawRows(h.db, existingId)).toEqual(before);
      expect(h.db.getScopeSchemaVersion(existingId)).toBe(1);
      expect(changed).toEqual([]);
    }
    expect(() => h.db.commitMigratedSettings(existingId, { targetVersion: 2, nextValues: {} })).toThrow();
    expect(rawRows(h.db, existingId)).toEqual(before);

    const emptyId = 'ext.empty-ok';
    writePlugin(h.builtinDir, mkManifest(emptyId), 'export default { onMigrateSettings() { return {}; }, activate() {} };\n');
    await h.pm.discoverAndLoadAll();
    expect(h.pm.getPlugin(emptyId)?.status).toBe('active');
    expect(h.db.getScopeSchemaVersion(emptyId)).toBe(2);
    expect(h.db.getScopeSettings(emptyId, false)).toEqual({});
    expect(SETTINGS_SCHEMA_VERSION_KEY in h.db.getScopeSettings(emptyId, false)).toBe(false);
    expect(changed).toEqual([emptyId]);
  });

  it('keeps legacy v1 plugins without settingsSchemaVersion and higher stored versions untouched', async () => {
    const h = openHarness();
    const changed: string[] = [];
    h.events.on('settings.changed', (ev) => changed.push(ev.scope));
    h.db.setSetting('ext.v1-legacy', 'token', 'demo-v1-tok', true);
    h.db.setSetting('ext.v1-legacy', 'mode', 'classic');
    writePlugin(
      h.builtinDir,
      { id: 'ext.v1-legacy', name: 'v1', version: '1.0.0', apiVersion: '1', category: 'utility', entry: { server: './dist/server.mjs' } },
      'export default { onMigrateSettings() { throw new Error("v1-must-not-migrate"); }, activate() {} };\n',
    );
    h.db.setSetting('ext.v3-newer', 'future', 'stay-v3');
    h.db.setSetting('ext.v3-newer', 'sec', 'demo-v3-sec', true);
    h.db.commitMigratedSettings('ext.v3-newer', { targetVersion: 3 });
    writePlugin(
      h.builtinDir, mkManifest('ext.v3-newer', { version: '1.9.0' }),
      'export default { onMigrateSettings() { throw new Error("downgrade-must-not-migrate"); }, activate() {} };\n',
    );

    await h.pm.discoverAndLoadAll();
    await h.pm.reloadPlugin('ext.v3-newer');
    expect(h.pm.getPlugin('ext.v1-legacy')?.status).toBe('active');
    expect(h.db.getScopeSchemaVersion('ext.v1-legacy')).toBe(0);
    expect(h.db.getScopeSettings('ext.v1-legacy', false)).toEqual({ mode: 'classic', token: 'demo-v1-tok' });
    expect(h.db.getScopeSettings('ext.v1-legacy', true)).toEqual({ mode: 'classic', token: REDACTED_SECRET_PLACEHOLDER });
    expect(h.pm.getPlugin('ext.v3-newer')?.status).toBe('active');
    expect(h.db.getScopeSchemaVersion('ext.v3-newer')).toBe(3);
    expect(h.db.getScopeSettings('ext.v3-newer', false)).toEqual({ future: 'stay-v3', sec: 'demo-v3-sec' });
    expect(changed).toEqual([]);
  });
});
