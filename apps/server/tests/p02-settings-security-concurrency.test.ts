import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REDACTED_SECRET_PLACEHOLDER } from '@stelaxis/core';
import type { PluginManifest } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

interface RawRow { key: string; value_json: string; is_secret: number }
interface Deferred { promise: Promise<void>; resolve: () => void }
interface RaceState { entered: Deferred; release: Deferred; pauseOnce: boolean; activateCount: number }
interface ScopeEntry { scope: string; pluginStatus?: string; values: Record<string, unknown> }

const HOST = { host: '127.0.0.1:8675' };
const tmpDirs: string[] = [];
const servers: StelaxisServerContext[] = [];
const globalKeys: symbol[] = [];
const g = globalThis as Record<symbol, unknown>;

const deferred = (): Deferred => {
  let resolve!: () => void;
  return { promise: new Promise<void>((res) => { resolve = res; }), resolve };
};

const mkTmp = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

const mkManifest = (id: string, extra?: Partial<PluginManifest>): PluginManifest => ({
  id, name: id, version: '2.0.0', apiVersion: '1', category: 'utility', description: '',
  settingsSchemaVersion: 2, entry: { server: './dist/server.mjs' },
  contributes: { group: 'system', navItems: [], topbarWidget: false, settings: [] }, permissions: [], ...extra,
});

function writePlugin(parentDir: string, manifest: PluginManifest, serverCode: string): void {
  const dir = path.join(parentDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), serverCode, 'utf8');
}

const rawRowMap = (ctx: StelaxisServerContext, scope: string): Record<string, RawRow> => {
  const rows = ctx.db.db.prepare('SELECT key, value_json, is_secret FROM settings WHERE scope = ? ORDER BY key').all(scope) as unknown as RawRow[];
  return Object.fromEntries(rows.map((r) => [r.key, r]));
};

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close();
  while (globalKeys.length > 0) { const k = globalKeys.pop(); if (k) delete g[k]; }
  while (tmpDirs.length > 0) { const d = tmpDirs.pop(); if (d) fs.rmSync(d, { recursive: true, force: true }); }
});

describe('P02 HTTP settings dual-masking, redacted writeback guard & concurrency', () => {
  it('masks secrets in GET and PUT across core, disabled, old-version, error & no-hook scopes', async () => {
    const rootDir = mkTmp('stelaxis-p02-http-mask-');
    const dataDir = path.join(rootDir, 'data');
    const userDir = path.join(dataDir, 'user-plugins');
    const fields = [
      { key: 'pw', label: 'Password', type: 'password' as const },
      { key: 'tok', label: 'Token', type: 'text' as const, secret: true },
      { key: 'emptyPw', label: 'Empty', type: 'password' as const },
      { key: 'plain', label: 'Plain', type: 'text' as const },
    ];
    const plains = [
      'demo-core-hf-val', 'demo-dis-pw-val', 'demo-dis-tok-val', 'demo-dis-leg-val',
      'demo-err-pw-val', 'demo-err-tok-val', 'demo-err-leg-val',
      'demo-nohook-pw-val', 'demo-nohook-tok-val', 'demo-nohook-leg-val',
    ];
    const contrib = { group: 'system' as const, navItems: [], topbarWidget: false, settings: fields };
    writePlugin(userDir, mkManifest('ext.disabled-old', { contributes: contrib }), 'export default { activate() { throw new Error("disabled-must-not-activate"); } };\n');
    writePlugin(userDir, mkManifest('ext.error-old', { contributes: contrib }), 'export default { onMigrateSettings() { throw new Error("mig-failed"); }, activate() {} };\n');
    writePlugin(userDir, mkManifest('ext.nohook-up', { contributes: contrib }), 'export default { activate() {} };\n');

    const ctx = await createStelaxisServer({ rootDir, dataDir, userPluginsDir: userDir });
    servers.push(ctx);
    ctx.db.setSetting('core', 'hfToken', 'demo-core-hf-val', false);
    ctx.db.setSetting('core', 'theme', 'light', false);
    ctx.db.upsertPluginState({
      id: 'ext.disabled-old', enabled: 0, source_type: 'user',
      source_path: path.join(userDir, 'ext.disabled-old'), version: '1.0.0', status: 'disabled', last_error: null,
    });
    const seed = (id: string, tag: string, withEmpty = false) => {
      ctx.db.setSetting(id, 'pw', `demo-${tag}-pw-val`, false);
      ctx.db.setSetting(id, 'tok', `demo-${tag}-tok-val`, false);
      ctx.db.setSetting(id, 'legacyOnly', `demo-${tag}-leg-val`, true);
      if (withEmpty) ctx.db.setSetting(id, 'emptyPw', '', false);
      ctx.db.setSetting(id, 'plain', `v1-${tag}`, false);
      ctx.db.commitMigratedSettings(id, { targetVersion: 1 });
    };
    seed('ext.disabled-old', 'dis', true);
    seed('ext.error-old', 'err');
    seed('ext.nohook-up', 'nohook');

    await ctx.plugins.discoverAndLoadAll();
    expect(ctx.plugins.getPlugin('ext.disabled-old')?.status).toBe('disabled');
    expect(ctx.plugins.getPlugin('ext.error-old')?.status).toBe('error');
    expect(ctx.plugins.getPlugin('ext.nohook-up')?.status).toBe('active');
    expect(ctx.db.getScopeSchemaVersion('ext.disabled-old')).toBe(1);
    expect(ctx.db.getScopeSchemaVersion('ext.error-old')).toBe(1);
    expect(ctx.db.getScopeSchemaVersion('ext.nohook-up')).toBe(2);
    expect(rawRowMap(ctx, 'ext.nohook-up').pw).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting('ext.nohook-up','pw'))).toBe('"demo-nohook-pw-val"');
    expect(rawRowMap(ctx, 'ext.nohook-up').tok).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting('ext.nohook-up','tok'))).toBe('"demo-nohook-tok-val"');

    const getRes = await ctx.app.inject({ method: 'GET', url: '/api/core/settings', headers: HOST });
    expect(getRes.statusCode).toBe(200);
    for (const s of plains) expect(getRes.body).not.toContain(s);
    const byId = Object.fromEntries((getRes.json() as { scopes: ScopeEntry[] }).scopes.map((s) => [s.scope, s]));
    const masked = { pw: REDACTED_SECRET_PLACEHOLDER, tok: REDACTED_SECRET_PLACEHOLDER, legacyOnly: REDACTED_SECRET_PLACEHOLDER };
    expect(byId.core!.values).toEqual({ hfToken: REDACTED_SECRET_PLACEHOLDER, theme: 'light' });
    expect(byId['ext.disabled-old']!.pluginStatus).toBe('disabled');
    expect(byId['ext.disabled-old']!.values).toEqual({ ...masked, emptyPw: '', plain: 'v1-dis' });
    expect(byId['ext.error-old']!.pluginStatus).toBe('error');
    expect(byId['ext.error-old']!.values).toEqual({ ...masked, plain: 'v1-err' });
    expect(byId['ext.nohook-up']!.values).toEqual({ ...masked, plain: 'v1-nohook' });

    for (const scope of ['core', 'ext.disabled-old', 'ext.error-old', 'ext.nohook-up']) {
      const payload = scope === 'core' ? { theme: 'dark' } : { plain: `updated-${scope}` };
      const putRes = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${scope}`, headers: HOST, payload });
      expect(putRes.statusCode).toBe(200);
      for (const s of plains) expect(putRes.body).not.toContain(s);
      expect(putRes.json()).toMatchObject({ ok: true });
    }
  });

  it('prevents __REDACTED__ writeback on declared, legacy DB, upgraded & core secrets while ctx.settings reads real values', async () => {
    const rootDir = mkTmp('stelaxis-p02-http-redact-');
    const dataDir = path.join(rootDir, 'data');
    const userDir = path.join(dataDir, 'user-plugins');
    const scope = 'ext.redact-guard';
    writePlugin(
      userDir,
      mkManifest(scope, {
        settingsSchemaVersion: undefined,
        contributes: {
          group: 'system', navItems: [], topbarWidget: false,
          settings: [
            { key: 'secretKey', label: 'Secret', type: 'password' },
            { key: 'upgradedSecret', label: 'Upgraded', type: 'text', secret: true },
            { key: 'plain', label: 'Plain', type: 'text' },
          ],
        },
      }),
      `export default { activate(ctx) { ctx.registerRoute({ method: 'GET', path: '/raw', handler: () => ({ body: { all: ctx.settings.getAll(), s: ctx.settings.get('secretKey'), leg: ctx.settings.get('legacyDbSecret'), upg: ctx.settings.get('upgradedSecret') } }) }); } };\n`,
    );

    const ctx = await createStelaxisServer({ rootDir, dataDir, userPluginsDir: userDir });
    servers.push(ctx);
    ctx.db.setSetting('core', 'hfToken', 'demo-core-keep', false);
    ctx.db.setSetting(scope, 'secretKey', 'demo-sec-orig', true);
    ctx.db.setSetting(scope, 'legacyDbSecret', 'demo-leg-orig', true);
    ctx.db.setSetting(scope, 'upgradedSecret', 'demo-upg-orig', false);
    ctx.db.setSetting(scope, 'plain', 'initial', false);
    await ctx.plugins.discoverAndLoadAll();

    const redacted = { secretKey: REDACTED_SECRET_PLACEHOLDER, legacyDbSecret: REDACTED_SECRET_PLACEHOLDER, upgradedSecret: REDACTED_SECRET_PLACEHOLDER, plain: 'updated' };
    const putRes = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${scope}`, headers: HOST, payload: redacted });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json()).toEqual({ ok: true, values: redacted });
    expect(rawRowMap(ctx, scope).secretKey).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting(scope,'secretKey'))).toBe('"demo-sec-orig"');
    expect(rawRowMap(ctx, scope).legacyDbSecret).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting(scope,'legacyDbSecret'))).toBe('"demo-leg-orig"');
    expect(rawRowMap(ctx, scope).upgradedSecret).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting(scope,'upgradedSecret'))).toBe('"demo-upg-orig"');
    expect(rawRowMap(ctx, scope).plain).toMatchObject({ value_json: '"updated"', is_secret: 0 });

    const routeRes = await ctx.app.inject({ method: 'GET', url: `/api/plugins/${scope}/raw`, headers: HOST });
    expect(routeRes.statusCode).toBe(200);
    expect(routeRes.json()).toEqual({
      all: { secretKey: 'demo-sec-orig', legacyDbSecret: 'demo-leg-orig', upgradedSecret: 'demo-upg-orig', plain: 'updated' },
      s: 'demo-sec-orig', leg: 'demo-leg-orig', upg: 'demo-upg-orig',
    });

    const corePut = await ctx.app.inject({ method: 'PUT', url: '/api/core/settings/core', headers: HOST, payload: { hfToken: REDACTED_SECRET_PLACEHOLDER, theme: 'dark' } });
    expect(corePut.statusCode).toBe(200);
    expect(rawRowMap(ctx, 'core').hfToken).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting('core','hfToken'))).toBe('"demo-core-keep"');

    expect((await ctx.app.inject({ method: 'PUT', url: '/api/core/settings/core', headers: HOST, payload: ['bad'] })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: 'PUT', url: '/api/core/settings/core', headers: HOST, payload: { _schemaVersion: 9 } })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: 'PUT', url: '/api/core/settings/ext.missing', headers: HOST, payload: { a: 1 } })).statusCode).toBe(404);
  });

  it('keeps concurrent HTTP PUT during slow migration and merges cleanly on retry', async () => {
    const rootDir = mkTmp('stelaxis-p02-http-race-');
    const dataDir = path.join(rootDir, 'data');
    const userDir = path.join(dataDir, 'user-plugins');
    const scope = 'ext.race-http';
    const key = Symbol.for(`stelaxis.p02.http.race.${Date.now()}.${Math.random()}`);
    const state: RaceState = { entered: deferred(), release: deferred(), pauseOnce: true, activateCount: 0 };
    g[key] = state;
    globalKeys.push(key);
    const keyExpr = `Symbol.for(${JSON.stringify(Symbol.keyFor(key))})`;

    writePlugin(
      userDir,
      mkManifest(scope, {
        contributes: {
          group: 'system', navItems: [], topbarWidget: false,
          settings: [{ key: 'pref', label: 'Pref', type: 'text' }, { key: 'apiKey', label: 'API Key', type: 'password' }],
        },
      }),
      `export default { async onMigrateSettings(_f, _t, cur) { const s = globalThis[${keyExpr}]; if (s.pauseOnce) { s.pauseOnce = false; s.entered.resolve(); await s.release.promise; } return { ...cur, migratedAt: 'v2' }; }, activate(ctx) { globalThis[${keyExpr}].activateCount += 1; ctx.registerRoute({ method: 'GET', path: '/s', handler: () => ({ body: ctx.settings.getAll() }) }); } };\n`,
    );

    const ctx = await createStelaxisServer({ rootDir, dataDir, userPluginsDir: userDir });
    servers.push(ctx);
    const changedScopes: string[] = [];
    ctx.events.on('settings.changed', (ev) => changedScopes.push(ev.scope));
    ctx.db.setSetting(scope, 'pref', 'old', false);
    ctx.db.setSetting(scope, 'apiKey', 'demo-race-secret', true);
    ctx.db.commitMigratedSettings(scope, { targetVersion: 1 });

    const loadPromise = ctx.plugins.discoverAndLoadAll();
    await state.entered.promise;

    const putRes = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${scope}`, headers: HOST, payload: { pref: 'new', extra: true } });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json()).toEqual({ ok: true, values: { pref: 'new', extra: true, apiKey: REDACTED_SECRET_PLACEHOLDER } });

    state.release.resolve();
    await loadPromise;
    expect(ctx.plugins.getPlugin(scope)?.status).toBe('error');
    expect(state.activateCount).toBe(0);
    expect(ctx.db.getScopeSchemaVersion(scope)).toBe(1);
    expect(ctx.db.getScopeSettings(scope, false)).toEqual({ pref: 'new', extra: true, apiKey: 'demo-race-secret' });
    expect(changedScopes).toEqual([scope]);

    const enabled = await ctx.plugins.enablePlugin(scope);
    expect(enabled.status).toBe('active');
    expect(enabled.lastError).toBeNull();
    expect(state.activateCount).toBe(1);
    expect(ctx.db.getScopeSchemaVersion(scope)).toBe(2);
    expect(ctx.db.getScopeSettings(scope, false)).toEqual({ pref: 'new', extra: true, apiKey: 'demo-race-secret', migratedAt: 'v2' });
    expect(ctx.db.getScopeSettings(scope, true)).toEqual({ pref: 'new', extra: true, apiKey: REDACTED_SECRET_PLACEHOLDER, migratedAt: 'v2' });
    expect(changedScopes).toEqual([scope, scope]);

    const routeRes = await ctx.app.inject({ method: 'GET', url: `/api/plugins/${scope}/s`, headers: HOST });
    expect(routeRes.statusCode).toBe(200);
    expect(routeRes.json()).toEqual({ pref: 'new', extra: true, apiKey: 'demo-race-secret', migratedAt: 'v2' });
  });
});
