import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { REDACTED_SECRET_PLACEHOLDER } from '@stelaxis/core';
import type { PluginManifest } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

interface RawRow { key: string; value_json: string; is_secret: number }
interface ScopeEntry { scope: string; values: Record<string, unknown> }
interface PluginBrief { manifest: { id: string }; status: string; lastError: string | null }
interface SseFrame { raw: string; plugins: PluginBrief[] }
interface SseWaiter { after: number; match: (f: SseFrame) => boolean; resolve: (f: SseFrame) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
interface SseCapture { count: () => number; nextFrame: (after: number, match: (f: SseFrame) => boolean) => Promise<SseFrame>; close: () => void }
interface Deferred { promise: Promise<void>; resolve: () => void }
interface ConflictState { entered: Deferred; release: Deferred; pauseOnce: boolean; activateCount: number }

const HOST = { host: '127.0.0.1:8675' };
const tmpDirs: string[] = [];
const servers: StelaxisServerContext[] = [];
const sseClients: SseCapture[] = [];
const globalKeys: symbol[] = [];
const g = globalThis as Record<symbol, unknown>;

const deferred = (): Deferred => { let resolve!: () => void; return { promise: new Promise<void>((res) => { resolve = res; }), resolve }; };
const mkTmp = (prefix: string): string => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(dir); return dir; };
const mkManifest = (id: string, version: string, schemaVersion: number, secretType: 'password' | 'text', serverFile = './dist/server.mjs'): PluginManifest => ({
  id, name: id, version, apiVersion: '1', category: 'utility', description: '',
  settingsSchemaVersion: schemaVersion, entry: { server: serverFile }, permissions: [],
  contributes: {
    group: 'system', navItems: [], topbarWidget: false,
    settings: [{ key: 'plain', label: 'Plain', type: 'text' }, { key: 'legacySecret', label: 'Legacy Secret', type: secretType }],
  },
});
function writePlugin(parentDir: string, manifest: PluginManifest, serverCode: string): void {
  const dir = path.join(parentDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, manifest.entry.server ?? './dist/server.mjs'), serverCode, 'utf8');
}
const rawRowMap = (ctx: StelaxisServerContext, scope: string): Record<string, RawRow> => {
  const rows = ctx.db.db.prepare('SELECT key, value_json, is_secret FROM settings WHERE scope = ? ORDER BY key').all(scope) as unknown as RawRow[];
  return Object.fromEntries(rows.map((r) => [r.key, r]));
};
const rawLastError = (ctx: StelaxisServerContext, id: string): string | null =>
  (ctx.db.db.prepare('SELECT last_error FROM plugins WHERE id = ?').get(id) as { last_error: string | null } | undefined)?.last_error ?? null;
const registerState = (state: ConflictState): string => {
  const key = Symbol.for(`stelaxis.p02.secret.lifecycle.${Date.now()}.${Math.random()}`); g[key] = state; globalKeys.push(key);
  return `Symbol.for(${JSON.stringify(Symbol.keyFor(key))})`;
};
async function startServer(rootDir: string, dataDir: string, userPluginsDir: string, autoLoad: boolean): Promise<StelaxisServerContext> {
  const ctx = await createStelaxisServer({ rootDir, dataDir, userPluginsDir });
  servers.push(ctx);
  if (autoLoad) await ctx.plugins.discoverAndLoadAll();
  return ctx;
}
async function closeServer(ctx: StelaxisServerContext): Promise<void> { const idx = servers.indexOf(ctx); if (idx !== -1) servers.splice(idx, 1); await ctx.close(); }
function closeSse(sse: SseCapture): void { const idx = sseClients.indexOf(sse); if (idx !== -1) sseClients.splice(idx, 1); sse.close(); }
function openPluginSse(baseUrl: string): Promise<SseCapture> {
  return new Promise<SseCapture>((resolve, reject) => {
    const frames: SseFrame[] = [];
    const waiters: SseWaiter[] = [];
    let buffer = '';
    let ready = false;
    const drain = (err: Error) => { while (waiters.length > 0) { const w = waiters.pop()!; clearTimeout(w.timer); w.reject(err); } };
    const req = http.get(`${baseUrl}/api/core/events`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        for (let idx = buffer.indexOf('\n\n'); idx !== -1; idx = buffer.indexOf('\n\n')) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!raw.trim() || raw.startsWith(':')) continue;
          const lines = raw.split('\n');
          const evName = lines.find((l) => l.startsWith('event: '))?.slice(7).trim() ?? '';
          const dataLine = lines.find((l) => l.startsWith('data: '));
          if (evName === 'connected' && !ready) { ready = true; sseClients.push(capture); resolve(capture); continue; }
          if (evName !== 'stelaxis' || !dataLine) continue;
          const data = JSON.parse(dataLine.slice(6)) as { type?: string; plugins?: PluginBrief[] };
          if (data.type !== 'plugin.changed' || !Array.isArray(data.plugins)) continue;
          const frame: SseFrame = { raw, plugins: data.plugins };
          const pos = frames.length;
          frames.push(frame);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            const w = waiters[i]!;
            if (pos >= w.after && w.match(frame)) { clearTimeout(w.timer); waiters.splice(i, 1); w.resolve(frame); }
          }
        }
      });
      res.on('error', () => {});
    });
    req.on('error', (err) => { if (!ready) { ready = true; reject(err); } drain(err); });
    const capture: SseCapture = {
      count: () => frames.length,
      nextFrame: (after, match) => {
        for (let i = after; i < frames.length; i += 1) if (match(frames[i]!)) return Promise.resolve(frames[i]!);
        return new Promise<SseFrame>((resWait, rejWait) => {
          const timer = setTimeout(() => rejWait(new Error('SSE plugin.changed wait timeout')), 5_000);
          waiters.push({ after, match, resolve: resWait, reject: rejWait, timer });
        });
      },
      close: () => { drain(new Error('SSE client closed')); req.destroy(); },
    };
  });
}
const assertNoTokens = (text: string, forbidden: string[]): void => { for (const token of forbidden) expect(text).not.toContain(token); };
async function assertSettingsMasked(ctx: StelaxisServerContext, scope: string, secrets: string[], expectedPlain: string): Promise<void> {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/core/settings', headers: HOST });
  expect(res.statusCode).toBe(200);
  assertNoTokens(res.body, secrets);
  const entry = (res.json() as { scopes: ScopeEntry[] }).scopes.find((s) => s.scope === scope);
  expect(entry?.values).toMatchObject({ legacySecret: REDACTED_SECRET_PLACEHOLDER, plain: expectedPlain });
}
async function assertSafeMigError(
  ctx: StelaxisServerContext, id: string, frame: SseFrame, expectedCategory: string,
  expectedSecret: string, forbidden: string[], extraForbidden: string[] = [],
): Promise<void> {
  const desc = ctx.plugins.getPlugin(id);
  expect(desc?.status).toBe('error');
  expect(ctx.db.getScopeSchemaVersion(id)).toBe(2);
  expect(rawRowMap(ctx, id).legacySecret).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
  expect(JSON.stringify(ctx.db.getSetting(id,'legacySecret'))).toBe(JSON.stringify(expectedSecret));
  expect(rawRowMap(ctx, id).plain).toMatchObject({ value_json: '"http-updated"', is_secret: 0 });
  const pluginsRes = await ctx.app.inject({ method: 'GET', url: '/api/core/plugins', headers: HOST });
  expect(pluginsRes.statusCode).toBe(200);
  const sseDesc = frame.plugins.find((p) => p.manifest.id === id);
  expect(sseDesc?.status).toBe('error');
  for (const text of [desc?.lastError ?? '', pluginsRes.body, rawLastError(ctx, id) ?? '', frame.raw, sseDesc?.lastError ?? '']) {
    assertNoTokens(text, [...forbidden, ...extraForbidden]);
    expect(text).toContain(expectedCategory);
    expect(text).toContain('迁移');
  }
  await assertSettingsMasked(ctx, id, forbidden, 'http-updated');
}

afterEach(async () => {
  while (sseClients.length > 0) sseClients.pop()?.close();
  while (servers.length > 0) await servers.pop()?.close();
  while (globalKeys.length > 0) { const k = globalKeys.pop(); if (k) delete g[k]; }
  while (tmpDirs.length > 0) { const d = tmpDirs.pop(); if (d) fs.rmSync(d, { recursive: true, force: true }); }
});

describe('P02 monotonic secret lifecycle across restarts & safe migration errors', () => {
  it('keeps is_secret=1 across V1->V2->V3 restarts and sanitizes migration errors in API, DB and SSE', async () => {
    const rootDir = mkTmp('stelaxis-p02-sec-life-');
    const dataDir = path.join(rootDir, 'data');
    const userDir = path.join(dataDir, 'user-plugins');
    const id = 'ext.secret-lifecycle';
    const v1Secret = 'DEMO-V1-NONJSON-SECRET-9182';
    const rotatedSecret = 'ROTATED-DEMO-SECRET';
    const httpSecret = 'HTTP-ROTATED-DEMO-SECRET-4401';
    const allSecrets = [v1Secret, rotatedSecret, httpSecret];
    const leakMarkers = ['at onMigrateSettings', 'server.mjs', 'file://', 'Unexpected token', 'CustomLeak-', 'custom-msg-', 'obj-msg-'];
    const rawRoute = `ctx.registerRoute({ method: 'GET', path: '/raw', handler: () => ({ body: { all: ctx.settings.getAll(), value: ctx.settings.get('legacySecret') } }) });`;

    writePlugin(userDir, mkManifest(id, '1.0.0', 1, 'password', './dist/server-v1.mjs'), `export default { activate(ctx) { ${rawRoute} } };\n`);
    let ctx = await startServer(rootDir, dataDir, userDir, true);
    const saveV1 = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { legacySecret: v1Secret, plain: 'v1-init' } });
    expect(saveV1.statusCode).toBe(200);
    assertNoTokens(saveV1.body, allSecrets);
    expect(ctx.plugins.getPlugin(id)?.status).toBe('active');
    expect(ctx.db.getScopeSchemaVersion(id)).toBe(1);
    expect(rawRowMap(ctx, id).legacySecret).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting(id,'legacySecret'))).toBe(JSON.stringify(v1Secret));
    await assertSettingsMasked(ctx, id, allSecrets, 'v1-init');
    await closeServer(ctx);

    writePlugin(
      userDir, mkManifest(id, '2.0.0', 2, 'text', './dist/server-v2.mjs'),
      `export default { onMigrateSettings(_f, _t, v) { return { ...v, plain: 'upgraded' }; }, activate(ctx) { ctx.settings.set('legacySecret', ctx.settings.get('legacySecret')); ${rawRoute} ctx.registerRoute({ method: 'POST', path: '/set', handler: (req) => { ctx.settings.set('legacySecret', req.body?.value); return { body: { ok: true } }; } }); } };\n`,
    );
    ctx = await startServer(rootDir, dataDir, userDir, true);
    const checkV2 = async (expected: string, plain: string): Promise<void> => {
      expect(rawRowMap(ctx, id).legacySecret).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
      expect(JSON.stringify(ctx.db.getSetting(id,'legacySecret'))).toBe(JSON.stringify(expected));
      await assertSettingsMasked(ctx, id, allSecrets, plain);
      const r = await ctx.app.inject({ method: 'GET', url: `/api/plugins/${id}/raw`, headers: HOST });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ value: expected, all: { legacySecret: expected, plain } });
    };
    expect(ctx.plugins.getPlugin(id)?.status).toBe('active');
    expect(ctx.db.getScopeSchemaVersion(id)).toBe(2);
    await checkV2(v1Secret, 'upgraded');
    expect((await ctx.app.inject({ method: 'POST', url: `/api/plugins/${id}/set`, headers: HOST, payload: { value: rotatedSecret } })).statusCode).toBe(200);
    await checkV2(rotatedSecret, 'upgraded');
    expect((await ctx.app.inject({ method: 'POST', url: `/api/plugins/${id}/set`, headers: HOST, payload: { value: REDACTED_SECRET_PLACEHOLDER } })).statusCode).toBe(200);
    await checkV2(rotatedSecret, 'upgraded');
    const putHttp = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { legacySecret: httpSecret } });
    expect(putHttp.statusCode).toBe(200);
    assertNoTokens(putHttp.body, allSecrets);
    await checkV2(httpSecret, 'upgraded');
    const putRedacted = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { legacySecret: REDACTED_SECRET_PLACEHOLDER, plain: 'http-updated' } });
    expect(putRedacted.statusCode).toBe(200);
    assertNoTokens(putRedacted.body, allSecrets);
    await checkV2(httpSecret, 'http-updated');
    await closeServer(ctx);

    const actState: ConflictState = { entered: deferred(), release: deferred(), pauseOnce: false, activateCount: 0 };
    const actExpr = registerState(actState);
    ctx = await startServer(rootDir, dataDir, userDir, false);
    const sse = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
    const failCases: { file: string; code: string; category: string; extra?: string[]; run: () => Promise<unknown> }[] = [
      { file: './dist/server-v3a.mjs', code: `export default { onMigrateSettings(_f, _t, v) { JSON.parse(v.legacySecret); return v; }, activate() { globalThis[${actExpr}].activateCount += 1; } };\n`, category: 'SyntaxError', run: () => ctx.plugins.discoverAndLoadAll() },
      { file: './dist/server-v3b.mjs', code: `class CustomLeak extends Error { constructor(s) { super('custom-msg-' + s); this.name = 'CustomLeak-' + s; } }\nexport default { onMigrateSettings(_f, _t, v) { throw new CustomLeak(v.legacySecret); }, activate() { globalThis[${actExpr}].activateCount += 1; } };\n`, category: 'UnknownError', run: () => ctx.plugins.reloadPlugin(id) },
      { file: './dist/server-v3c.mjs', code: `export default { onMigrateSettings(_f, _t, v) { throw { name: 'SyntaxError', message: 'obj-msg-' + v.legacySecret, value: v.legacySecret, stack: 'at onMigrateSettings (server.mjs:1:1)' }; }, activate() { globalThis[${actExpr}].activateCount += 1; } };\n`, category: 'UnknownError', extra: ['SyntaxError'], run: () => ctx.plugins.reloadPlugin(id) },
    ];
    for (const fc of failCases) {
      const cursor = sse.count();
      writePlugin(userDir, mkManifest(id, '3.0.0', 3, 'password', fc.file), fc.code);
      await fc.run();
      const frame = await sse.nextFrame(cursor, (f) => f.plugins.some((p) => p.manifest.id === id && p.status === 'error'));
      await assertSafeMigError(ctx, id, frame, fc.category, httpSecret, allSecrets, [...leakMarkers, ...(fc.extra ?? [])]);
      expect(actState.activateCount).toBe(0);
    }

    writePlugin(userDir, mkManifest(id, '3.0.0', 3, 'password', './dist/server-v3d.mjs'), `export default { onMigrateSettings(_f, _t, v) { return { ...v, plain: 'v3-recovered' }; }, activate(ctx) { globalThis[${actExpr}].activateCount += 1; ${rawRoute} } };\n`);
    const recovered = await ctx.plugins.reloadPlugin(id);
    expect(recovered.status).toBe('active');
    expect(recovered.lastError).toBeNull();
    expect(rawLastError(ctx, id)).toBeNull();
    expect(actState.activateCount).toBe(1);
    expect(ctx.db.getScopeSchemaVersion(id)).toBe(3);
    await checkV2(httpSecret, 'v3-recovered');
    closeSse(sse);
    await closeServer(ctx);

    ctx = await startServer(rootDir, dataDir, userDir, true);
    expect(ctx.plugins.getPlugin(id)?.status).toBe('active');
    expect(ctx.plugins.getPlugin(id)?.lastError).toBeNull();
    expect(ctx.db.getScopeSchemaVersion(id)).toBe(3);
    await checkV2(httpSecret, 'v3-recovered');
  });

  it('preserves actionable conflict hints without leaking plaintext on settings_changed and version_changed', async () => {
    const cases = [
      { tag: 'content', id: 'ext.conflict-content', target: 2, expectedReason: 'settings_changed', expectedZh: /配置内容/, expectedVer: 1, expectedPlain: 'concurrent-plain-note', mutate: async (ctx: StelaxisServerContext, id: string) => { expect((await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { plain: 'concurrent-plain-note' } })).statusCode).toBe(200); } },
      { tag: 'version', id: 'ext.conflict-version', target: 3, expectedReason: 'version_changed', expectedZh: /版本/, expectedVer: 2, expectedPlain: 'v1-plain-note', mutate: async (ctx: StelaxisServerContext, id: string) => { ctx.db.commitMigratedSettings(id, { targetVersion: 2 }); } },
    ];
    for (const c of cases) {
      const rootDir = mkTmp(`stelaxis-p02-conflict-${c.tag}-`);
      const dataDir = path.join(rootDir, 'data');
      const userDir = path.join(dataDir, 'user-plugins');
      const secretVal = `CONFLICT-DEMO-SECRET-${c.tag}`;
      const state: ConflictState = { entered: deferred(), release: deferred(), pauseOnce: true, activateCount: 0 };
      const keyExpr = registerState(state);
      writePlugin(
        userDir, mkManifest(c.id, `${c.target}.0.0`, c.target, 'password'),
        `export default { async onMigrateSettings(_f, _t, v) { const s = globalThis[${keyExpr}]; if (s.pauseOnce) { s.pauseOnce = false; s.entered.resolve(); await s.release.promise; } return { ...v, migrated: true }; }, activate() { globalThis[${keyExpr}].activateCount += 1; } };\n`,
      );
      const ctx = await startServer(rootDir, dataDir, userDir, false);
      ctx.db.setSetting(c.id, 'plain', 'v1-plain-note', false);
      ctx.db.setSetting(c.id, 'legacySecret', secretVal, true);
      ctx.db.commitMigratedSettings(c.id, { targetVersion: 1 });
      const sse = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
      const cursor = sse.count();
      const loadPromise = ctx.plugins.discoverAndLoadAll();
      await state.entered.promise;
      await c.mutate(ctx, c.id);
      state.release.resolve();
      await loadPromise;
      const frame = await sse.nextFrame(cursor, (f) => f.plugins.some((p) => p.manifest.id === c.id && p.status === 'error'));
      const pluginsRes = await ctx.app.inject({ method: 'GET', url: '/api/core/plugins', headers: HOST });
      expect(ctx.plugins.getPlugin(c.id)?.status).toBe('error');
      expect(state.activateCount).toBe(0);
      expect(ctx.db.getScopeSchemaVersion(c.id)).toBe(c.expectedVer);
      expect(rawRowMap(ctx, c.id).legacySecret).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
      expect(JSON.stringify(ctx.db.getSetting(c.id,'legacySecret'))).toBe(JSON.stringify(secretVal));
      for (const text of [ctx.plugins.getPlugin(c.id)?.lastError ?? '', rawLastError(ctx, c.id) ?? '', frame.plugins.find((p) => p.manifest.id === c.id)?.lastError ?? '', pluginsRes.body, frame.raw]) {
        assertNoTokens(text, [secretVal, 'v1-plain-note', 'concurrent-plain-note']);
        expect(text).toContain('并发冲突');
        expect(text).toContain(c.expectedReason);
        expect(text).toMatch(c.expectedZh);
      }
      const retried = await ctx.plugins.enablePlugin(c.id);
      expect(retried.status).toBe('active');
      expect(retried.lastError).toBeNull();
      expect(ctx.db.getScopeSchemaVersion(c.id)).toBe(c.target);
      expect(ctx.db.getScopeSettings(c.id, false)).toEqual({ plain: c.expectedPlain, legacySecret: secretVal, migrated: true });
      closeSse(sse);
      await closeServer(ctx);
    }
  });
});
