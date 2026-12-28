import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { REDACTED_SECRET_PLACEHOLDER } from '@stelaxis/core';
import type { PluginManifest, SettingsField } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

interface PluginBrief { manifest: { id: string }; status: string; lastError: string | null }
interface PluginRow { status: string; last_error: string | null }
interface SettingRow { key: string; value_json: string; is_secret: number }
interface ScopeEntry { scope: string; values: Record<string, unknown> }
interface SseFrame { raw: string; plugins: PluginBrief[] }
interface SseWaiter { after: number; match: (f: SseFrame) => boolean; resolve: (f: SseFrame) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
interface SseCapture { count: () => number; nextFrame: (after: number, match: (f: SseFrame) => boolean) => Promise<SseFrame>; close: () => void }
interface SurfaceCheck { ctx: StelaxisServerContext; id: string; frame: SseFrame; expectedStage: '激活' | '加载'; expectedCategory: string | readonly string[]; secretKey: string; forbidden: string[]; expectedNote: string }

const HOST = { host: '127.0.0.1:8675' };
const BASE_LEAK_MARKERS = ['at activate', 'at ModuleJob', 'server.mjs', 'file://', 'Unexpected token', 'Unexpected end'];
const tmpDirs: string[] = [];
const servers: StelaxisServerContext[] = [];
const sseClients: SseCapture[] = [];
const mkTmp = (prefix: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
const mkManifest = (id: string, secretField: SettingsField, serverFile: string): PluginManifest => ({
  id, name: id, version: '1.0.0', apiVersion: '1', category: 'utility', description: '',
  entry: { server: serverFile }, permissions: [],
  contributes: { group: 'system', navItems: [], topbarWidget: false, settings: [secretField, { key: 'note', label: 'Note', type: 'text' }] },
});
function writePlugin(parentDir: string, manifest: PluginManifest, serverCode: string): void {
  const dir = path.join(parentDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, manifest.entry.server ?? './dist/server.mjs'), serverCode, 'utf8');
}
const rawPluginRow = (ctx: StelaxisServerContext, id: string): PluginRow | undefined =>
  ctx.db.db.prepare('SELECT status, last_error FROM plugins WHERE id = ?').get(id) as PluginRow | undefined;
const rawSettingRow = (ctx: StelaxisServerContext, scope: string, key: string): SettingRow | undefined =>
  ctx.db.db.prepare('SELECT key, value_json, is_secret FROM settings WHERE scope = ? AND key = ?').get(scope, key) as SettingRow | undefined;
async function startServer(rootDir: string, dataDir: string, builtinDir: string, userDir: string, autoLoad: boolean): Promise<StelaxisServerContext> {
  const ctx = await createStelaxisServer({ rootDir, dataDir, builtinPluginsDir: builtinDir, userPluginsDir: userDir });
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
    const drain = (err: Error): void => { while (waiters.length > 0) { const w = waiters.pop()!; clearTimeout(w.timer); w.reject(err); } };
    const req = http.get(`${baseUrl}/api/core/events`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        for (let idx = buffer.indexOf('\n\n'); idx !== -1; idx = buffer.indexOf('\n\n')) {
          const raw = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
          if (!raw.trim() || raw.startsWith(':')) continue;
          const lines = raw.split('\n');
          const evName = lines.find((l) => l.startsWith('event: '))?.slice(7).trim() ?? '';
          const dataLine = lines.find((l) => l.startsWith('data: '));
          if (evName === 'connected' && !ready) { ready = true; sseClients.push(capture); resolve(capture); continue; }
          if (evName !== 'stelaxis' || !dataLine) continue;
          const data = JSON.parse(dataLine.slice(6)) as { type?: string; plugins?: PluginBrief[] };
          if (data.type !== 'plugin.changed' || !Array.isArray(data.plugins)) continue;
          const frame: SseFrame = { raw, plugins: data.plugins };
          const pos = frames.length; frames.push(frame);
          for (let i = waiters.length - 1; i >= 0; i -= 1) { const w = waiters[i]!; if (pos >= w.after && w.match(frame)) { clearTimeout(w.timer); waiters.splice(i, 1); w.resolve(frame); } }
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
const assertNoTokens = (text: string, forbidden: string[]): void => {
  for (const token of forbidden) expect(text, `unexpected token leaked: ${token}`).not.toContain(token);
};
const stripPluginEntryServers = (raw: string): string => {
  const scrub = (obj: unknown): void => {
    if (!obj || typeof obj !== 'object') return;
    const rec = obj as { plugin?: { manifest?: { entry?: { server?: string } } }; plugins?: { manifest?: { entry?: { server?: string } } }[]; groups?: { plugins?: { manifest?: { entry?: { server?: string } } }[] }[] };
    for (const item of [rec.plugin, ...(rec.plugins ?? []), ...(rec.groups ?? []).flatMap((g) => g.plugins ?? [])]) {
      const srv = item?.manifest?.entry?.server;
      if (typeof srv === 'string' && /^\.\/dist\/[a-z0-9-]+\.mjs$/.test(srv)) item!.manifest!.entry!.server = '';
    }
  };
  const scrubJson = (s: string): string => { const p: unknown = JSON.parse(s); scrub(p); return JSON.stringify(p); };
  if (!raw.includes('data: ')) return scrubJson(raw);
  return raw.split('\n').map((l) => (l.startsWith('data: ') ? `data: ${scrubJson(l.slice(6))}` : l)).join('\n');
};
async function assertSettingsMasked(ctx: StelaxisServerContext, id: string, secretKey: string, forbidden: string[], note: string): Promise<void> {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/core/settings', headers: HOST });
  expect(res.statusCode).toBe(200);
  assertNoTokens(res.body, forbidden);
  const scope = (res.json() as { scopes: ScopeEntry[] }).scopes.find((s) => s.scope === id);
  expect(scope?.values).toMatchObject({ [secretKey]: REDACTED_SECRET_PLACEHOLDER, note });
}
async function assertSafeErrorAllSurfaces(opts: SurfaceCheck): Promise<void> {
  const { ctx, id, frame, expectedStage, expectedCategory, secretKey, forbidden, expectedNote } = opts;
  const pluginsRes = await ctx.app.inject({ method: 'GET', url: '/api/core/plugins', headers: HOST });
  expect(pluginsRes.statusCode).toBe(200);
  const apiPlugin = (pluginsRes.json() as { plugins: PluginBrief[] }).plugins.find((p) => p.manifest.id === id);
  const dbRow = rawPluginRow(ctx, id);
  const ssePlugin = frame.plugins.find((p) => p.manifest.id === id);
  expect([apiPlugin?.status, dbRow?.status, ssePlugin?.status]).toEqual(['error', 'error', 'error']);
  expect(typeof apiPlugin?.lastError).toBe('string');
  expect([dbRow?.last_error, ssePlugin?.lastError]).toEqual([apiPlugin?.lastError, apiPlugin?.lastError]);
  const categories = typeof expectedCategory === 'string' ? [expectedCategory] : expectedCategory;
  for (const text of [apiPlugin?.lastError ?? '', stripPluginEntryServers(pluginsRes.body), dbRow?.last_error ?? '', ssePlugin?.lastError ?? '', stripPluginEntryServers(frame.raw)]) {
    assertNoTokens(text, forbidden); expect(text).toContain(expectedStage);
    expect(categories.some((c) => text.includes(`异常类别：${c}）`)), `expected category in [${categories.join(', ')}], got: ${text}`).toBe(true);
  }
  await assertSettingsMasked(ctx, id, secretKey, forbidden, expectedNote);
}

afterEach(async () => {
  while (sseClients.length > 0) sseClients.pop()?.close();
  while (servers.length > 0) await servers.pop()?.close();
  while (tmpDirs.length > 0) { const d = tmpDirs.pop(); if (d) fs.rmSync(d, { recursive: true, force: true }); }
});

describe('P02 activation & load error safety boundary with recovery', () => {
  it('sanitizes activate failures for password and secret:true plugins across API, settings, DB and SSE', async () => {
    const rootDir = mkTmp('stelaxis-p02-act-safe-');
    const dataDir = path.join(rootDir, 'data');
    const builtinDir = mkTmp('stelaxis-p02-act-builtin-');
    const userDir = path.join(dataDir, 'user-plugins');
    const pwdField: SettingsField = { key: 'cred', label: 'Credential', type: 'password', defaultValue: '{}' };
    const secField: SettingsField = { key: 'apiKey', label: 'API Key', type: 'text', secret: true, defaultValue: '{}' };
    const idPwd = 'ext.act-pwd-errors';
    const idSec = 'ext.act-sec-flag';
    const credSecret = 'DEMO_ACT_RAW_CRED_7710';
    const flagSecret = 'DEMO_ACT_FLAG_KEY_8820';

    writePlugin(userDir, mkManifest(idPwd, pwdField, './dist/server-init.mjs'), 'export default { activate() {} };\n');
    writePlugin(userDir, mkManifest(idSec, secField, './dist/server-flag-init.mjs'), 'export default { activate() {} };\n');
    const ctx = await startServer(rootDir, dataDir, builtinDir, userDir, true);
    const sse = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
    const putPwd = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${idPwd}`, headers: HOST, payload: { cred: credSecret, note: 'safe-a' } });
    const putSec = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${idSec}`, headers: HOST, payload: { apiKey: flagSecret, note: 'safe-b' } });
    expect([putPwd.statusCode, putSec.statusCode]).toEqual([200, 200]);
    assertNoTokens(putPwd.body, [credSecret]); assertNoTokens(putSec.body, [flagSecret]);

    const cases: { target: string; field: SettingsField; key: string; secret: string; note: string; file: string; code: string; category: string; extra: string[] }[] = [
      { target: idPwd, field: pwdField, key: 'cred', secret: credSecret, note: 'safe-a', file: './dist/server-syn.mjs', code: `export default { activate(ctx) { JSON.parse(ctx.settings.get('cred')); } };\n`, category: 'SyntaxError', extra: ['server-syn.mjs'] },
      { target: idPwd, field: pwdField, key: 'cred', secret: credSecret, note: 'safe-a', file: './dist/server-err.mjs', code: `export default { activate(ctx) { throw new Error('bad-cred-msg-' + ctx.settings.get('cred')); } };\n`, category: 'Error', extra: ['bad-cred-msg-', 'server-err.mjs'] },
      { target: idPwd, field: pwdField, key: 'cred', secret: credSecret, note: 'safe-a', file: './dist/server-type.mjs', code: `export default { activate(ctx) { throw new TypeError('type-cred-msg-' + ctx.settings.get('cred')); } };\n`, category: 'TypeError', extra: ['type-cred-msg-', 'server-type.mjs'] },
      { target: idPwd, field: pwdField, key: 'cred', secret: credSecret, note: 'safe-a', file: './dist/server-null.mjs', code: `export default { activate(ctx) { const o = Object.create(null); o.name = 'SyntaxError'; o.message = 'null-obj-' + ctx.settings.get('cred'); o.stack = 'at activate (server.mjs:9:1)'; throw o; } };\n`, category: 'UnknownError', extra: ['null-obj-', 'SyntaxError', 'server-null.mjs'] },
      { target: idPwd, field: pwdField, key: 'cred', secret: credSecret, note: 'safe-a', file: './dist/server-custom.mjs', code: `class CustomAuthErr extends Error { constructor(s) { super('custom-msg-' + s); this.name = 'CustomAuthErr-' + s; } }\nexport default { activate(ctx) { throw new CustomAuthErr(ctx.settings.get('cred')); } };\n`, category: 'UnknownError', extra: ['custom-msg-', 'CustomAuthErr-', 'server-custom.mjs'] },
      { target: idSec, field: secField, key: 'apiKey', secret: flagSecret, note: 'safe-b', file: './dist/server-flag-fail.mjs', code: `export default { activate(ctx) { throw new Error('flag-leak-' + ctx.settings.get('apiKey')); } };\n`, category: 'Error', extra: ['flag-leak-', 'server-flag-fail.mjs'] },
    ];
    for (const tc of cases) {
      const cursor = sse.count();
      writePlugin(userDir, mkManifest(tc.target, tc.field, tc.file), tc.code);
      expect((await ctx.plugins.reloadPlugin(tc.target)).status).toBe('error');
      const frame = await sse.nextFrame(cursor, (f) => f.plugins.some((p) => p.manifest.id === tc.target && p.status === 'error'));
      await assertSafeErrorAllSurfaces({
        ctx, id: tc.target, frame, expectedStage: '激活', expectedCategory: tc.category, secretKey: tc.key,
        forbidden: [tc.secret, ...BASE_LEAK_MARKERS, ...tc.extra], expectedNote: tc.note,
      });
    }
    closeSse(sse);
  });

  it('prevents old/new secret leaks across rotation & restarts and recovers cleanly after valid JSON fix', async () => {
    const rootDir = mkTmp('stelaxis-p02-act-rot-'); const dataDir = path.join(rootDir, 'data');
    const builtinDir = mkTmp('stelaxis-p02-rot-builtin-'); const userDir = path.join(dataDir, 'user-plugins');
    const id = 'ext.act-rotate-recover';
    const pwdField: SettingsField = { key: 'cred', label: 'JSON Credential', type: 'password', defaultValue: '{}' };
    const secretAlpha = 'SECRET_ALPHA_DEMO_1001'; const secretBeta = 'SECRET_BETA_DEMO_2002'; const validKey = 'RECOVERY_TOKEN_DEMO_3003';
    const validJson = JSON.stringify({ mode: 'ok', key: validKey });
    const forbidden = [secretAlpha, secretBeta, validKey, ...BASE_LEAK_MARKERS, 'server-rot.mjs'];

    writePlugin(
      userDir, mkManifest(id, pwdField, './dist/server-rot.mjs'),
      `export default { activate(ctx) { const raw = ctx.settings.get('cred', '{}'); const parsed = JSON.parse(raw); ctx.registerRoute({ method: 'GET', path: '/info', handler: () => ({ body: { parsed, raw } }) }); } };\n`,
    );
    let ctx = await startServer(rootDir, dataDir, builtinDir, userDir, true);
    expect(ctx.plugins.getPlugin(id)?.status).toBe('active');
    const putAlpha = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { cred: secretAlpha, note: 'rot-1' } });
    expect(putAlpha.statusCode).toBe(200);
    assertNoTokens(putAlpha.body, forbidden);
    await closeServer(ctx);

    for (const step of [
      { secret: secretAlpha, note: 'rot-1', next: secretBeta, nextNote: 'rot-2' },
      { secret: secretBeta, note: 'rot-2', next: null as string | null, nextNote: '' },
    ]) {
      ctx = await startServer(rootDir, dataDir, builtinDir, userDir, false);
      const sse = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
      const cursor = sse.count();
      await ctx.plugins.discoverAndLoadAll();
      const frame = await sse.nextFrame(cursor, (f) => f.plugins.some((p) => p.manifest.id === id && p.status === 'error'));
      expect(rawSettingRow(ctx, id, 'cred')).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
      expect(JSON.stringify(ctx.db.getSetting(id,'cred'))).toBe(JSON.stringify(step.secret));
      await assertSafeErrorAllSurfaces({ ctx, id, frame, expectedStage: '激活', expectedCategory: 'SyntaxError', secretKey: 'cred', forbidden, expectedNote: step.note });
      if (step.next !== null) {
        const putNext = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { cred: step.next, note: step.nextNote } });
        expect(putNext.statusCode).toBe(200);
        assertNoTokens(putNext.body, forbidden);
        closeSse(sse);
        await closeServer(ctx);
        continue;
      }
      const badEnable = await ctx.app.inject({ method: 'POST', url: `/api/core/plugins/${id}/enable`, headers: HOST });
      expect(badEnable.statusCode).toBe(200);
      assertNoTokens(stripPluginEntryServers(badEnable.body), forbidden);
      expect((badEnable.json() as { plugin: PluginBrief }).plugin.status).toBe('error');
      const fixRes = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { cred: validJson, note: 'rot-fixed' } });
      expect(fixRes.statusCode).toBe(200);
      assertNoTokens(fixRes.body, forbidden);
      const okCursor = sse.count();
      const enRes = await ctx.app.inject({ method: 'POST', url: `/api/core/plugins/${id}/enable`, headers: HOST });
      expect(enRes.statusCode).toBe(200);
      const activeFrame = await sse.nextFrame(okCursor, (f) => f.plugins.some((p) => p.manifest.id === id && p.status === 'active'));
      expect((enRes.json() as { plugin: PluginBrief }).plugin).toMatchObject({ status: 'active', lastError: null });
      expect(activeFrame.plugins.find((p) => p.manifest.id === id)).toMatchObject({ status: 'active', lastError: null });
      expect(rawPluginRow(ctx, id)).toMatchObject({ status: 'active', last_error: null });
      expect(rawSettingRow(ctx, id, 'cred')).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
      expect(JSON.stringify(ctx.db.getSetting(id,'cred'))).toBe(JSON.stringify(validJson));
      await assertSettingsMasked(ctx, id, 'cred', forbidden, 'rot-fixed');
      const pluginsRes = await ctx.app.inject({ method: 'GET', url: '/api/core/plugins', headers: HOST });
      expect((pluginsRes.json() as { plugins: PluginBrief[] }).plugins.find((p) => p.manifest.id === id)).toMatchObject({ status: 'active', lastError: null });
      const infoRes = await ctx.app.inject({ method: 'GET', url: `/api/plugins/${id}/info`, headers: HOST });
      expect(infoRes.statusCode).toBe(200);
      expect(infoRes.json()).toEqual({ parsed: { mode: 'ok', key: validKey }, raw: validJson });
      closeSse(sse);
      await closeServer(ctx);
    }

    ctx = await startServer(rootDir, dataDir, builtinDir, userDir, true);
    expect(ctx.plugins.getPlugin(id)).toMatchObject({ status: 'active', lastError: null });
    expect(rawPluginRow(ctx, id)).toMatchObject({ status: 'active', last_error: null });
    await assertSettingsMasked(ctx, id, 'cred', forbidden, 'rot-fixed');
    const infoAfter = await ctx.app.inject({ method: 'GET', url: `/api/plugins/${id}/info`, headers: HOST });
    expect(infoAfter.statusCode).toBe(200);
    expect(infoAfter.json()).toEqual({ parsed: { mode: 'ok', key: validKey }, raw: validJson });
  });

  it('sanitizes module top-level load errors for password and secret:true plugins and recovers', async () => {
    const rootDir = mkTmp('stelaxis-p02-load-safe-'); const dataDir = path.join(rootDir, 'data');
    const builtinDir = mkTmp('stelaxis-p02-load-builtin-'); const userDir = path.join(dataDir, 'user-plugins');
    const id = 'ext.load-top-errors'; const idFlag = 'ext.load-flag-error';
    const pwdField: SettingsField = { key: 'cred', label: 'Credential', type: 'password' };
    const flagField: SettingsField = { key: 'apiKey', label: 'API Key', type: 'text', secret: true };
    const savedSecret = 'DEMO_LOAD_SAVED_SECRET_4401'; const flagSecret = 'DEMO_LOAD_FLAG_SECRET_5502';

    writePlugin(userDir, mkManifest(id, pwdField, './dist/server-load-ok.mjs'), 'export default { activate() {} };\n');
    writePlugin(userDir, mkManifest(idFlag, flagField, './dist/server-load-flag-ok.mjs'), 'export default { activate() {} };\n');
    const ctx = await startServer(rootDir, dataDir, builtinDir, userDir, true);
    const sse = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
    expect((await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { cred: savedSecret, note: 'load-note' } })).statusCode).toBe(200);
    expect((await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${idFlag}`, headers: HOST, payload: { apiKey: flagSecret, note: 'flag-note' } })).statusCode).toBe(200);

    const loadCases: { target: string; field: SettingsField; key: string; saved: string; note: string; file: string; code: string; category: string | readonly string[]; extra: string[] }[] = [
      { target: id, field: pwdField, key: 'cred', saved: savedSecret, note: 'load-note', file: './dist/server-load-syn.mjs', code: `JSON.parse('{broken-top-DEMO_LOAD_SYN_901');\nexport default { activate() {} };\n`, category: 'SyntaxError', extra: ['DEMO_LOAD_SYN_901', 'server-load-syn.mjs'] },
      { target: id, field: pwdField, key: 'cred', saved: savedSecret, note: 'load-note', file: './dist/server-load-err.mjs', code: `throw new Error('top-level-secret-DEMO_LOAD_ERR_902');\n`, category: 'Error', extra: ['top-level-secret-', 'DEMO_LOAD_ERR_902', 'server-load-err.mjs'] },
      // Pure Node throws SyntaxError; Vitest vite-node wraps parse errors as plain objects -> fail-closed UnknownError.
      { target: id, field: pwdField, key: 'cred', saved: savedSecret, note: 'load-note', file: './dist/server-load-js.mjs', code: 'export default { activate( {\n', category: ['SyntaxError', 'UnknownError'], extra: ['server-load-js.mjs'] },
      { target: id, field: pwdField, key: 'cred', saved: savedSecret, note: 'load-note', file: './dist/server-load-null.mjs', code: `const o = Object.create(null); o.name = 'SyntaxError'; o.message = 'load-null-DEMO_LOAD_NULL_903'; throw o;\n`, category: 'UnknownError', extra: ['load-null-', 'DEMO_LOAD_NULL_903', 'SyntaxError', 'server-load-null.mjs'] },
      { target: idFlag, field: flagField, key: 'apiKey', saved: flagSecret, note: 'flag-note', file: './dist/server-load-flag-syn.mjs', code: `JSON.parse('{broken-flag-DEMO_LOAD_FLAG_904');\nexport default { activate() {} };\n`, category: 'SyntaxError', extra: ['DEMO_LOAD_FLAG_904', 'server-load-flag-syn.mjs'] },
    ];
    for (const tc of loadCases) {
      const cursor = sse.count();
      writePlugin(userDir, mkManifest(tc.target, tc.field, tc.file), tc.code);
      await ctx.plugins.reloadPlugin(tc.target);
      const frame = await sse.nextFrame(cursor, (f) => f.plugins.some((p) => p.manifest.id === tc.target && p.status === 'error'));
      await assertSafeErrorAllSurfaces({
        ctx, id: tc.target, frame, expectedStage: '加载', expectedCategory: tc.category, secretKey: tc.key,
        forbidden: [tc.saved, ...BASE_LEAK_MARKERS, ...tc.extra], expectedNote: tc.note,
      });
    }
    writePlugin(userDir, mkManifest(id, pwdField, './dist/server-load-fixed.mjs'), 'export default { activate() {} };\n');
    expect(await ctx.plugins.reloadPlugin(id)).toMatchObject({ status: 'active', lastError: null });
    expect(rawPluginRow(ctx, id)).toMatchObject({ status: 'active', last_error: null });
    closeSse(sse);
  });
});
