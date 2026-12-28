import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { REDACTED_SECRET_PLACEHOLDER } from '@stelaxis/core';
import type { PluginCategory, PluginManifest, SettingsField } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

interface RawSettingRow { key: string; value_json: string; is_secret: number }
interface ScopeEntry { scope: string; values: Record<string, unknown> }
interface PluginBrief { manifest: { id: string }; status: string; lastError: string | null }
interface SseFrame { raw: string; plugins: PluginBrief[] }
interface SseWaiter { after: number; match: (f: SseFrame) => boolean; resolve: (f: SseFrame) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
interface SseCapture { count: () => number; nextFrame: (after: number, match: (f: SseFrame) => boolean) => Promise<SseFrame>; close: () => void }
interface ErrorSurfaces { memErr: string; dbErr: string; httpErr: string; sseErr: string; httpBody: string; sseRaw: string }

const HOST = { host: '127.0.0.1:8675' };
const tmpDirs: string[] = [];
const servers: StelaxisServerContext[] = [];
const sseClients: SseCapture[] = [];

const mkWorkspace = (prefix: string): { rootDir: string; dataDir: string; userDir: string } => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(rootDir);
  const dataDir = path.join(rootDir, 'data');
  return { rootDir, dataDir, userDir: path.join(dataDir, 'user-plugins') };
};
const mkManifest = (id: string, opts: { version?: string; category?: PluginCategory; settings?: SettingsField[]; serverFile?: string } = {}): PluginManifest => ({
  id, name: id, version: opts.version ?? '1.0.0', apiVersion: '1', category: opts.category ?? 'utility', description: '',
  entry: { server: opts.serverFile ?? './dist/server.mjs' }, permissions: [],
  contributes: { group: 'system', navItems: [], topbarWidget: false, settings: opts.settings ?? [] },
});
function writePlugin(parentDir: string, manifest: PluginManifest, serverCode: string): void {
  const dir = path.join(parentDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, manifest.entry.server ?? './dist/server.mjs'), serverCode, 'utf8');
}
const rawSetting = (ctx: StelaxisServerContext, scope: string, key: string): RawSettingRow | undefined =>
  ctx.db.db.prepare('SELECT key, value_json, is_secret FROM settings WHERE scope = ? AND key = ?').get(scope, key) as unknown as RawSettingRow | undefined;
const rawLastError = (ctx: StelaxisServerContext, id: string): string | null =>
  (ctx.db.db.prepare('SELECT last_error FROM plugins WHERE id = ?').get(id) as { last_error: string | null } | undefined)?.last_error ?? null;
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
    const drain = (err: Error): void => { while (waiters.length > 0) { const w = waiters.pop()!; clearTimeout(w.timer); w.reject(err); } };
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

const assertNoTokens = (text: string, forbidden: readonly string[]): void => { for (const token of forbidden) expect(text).not.toContain(token); };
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

async function collectErrorSurfaces(ctx: StelaxisServerContext, id: string, frame: SseFrame): Promise<ErrorSurfaces> {
  const mem = ctx.plugins.getPlugin(id);
  expect(mem?.status).toBe('error');
  const dbErr = rawLastError(ctx, id);
  const pluginsRes = await ctx.app.inject({ method: 'GET', url: '/api/core/plugins', headers: HOST });
  expect(pluginsRes.statusCode).toBe(200);
  const httpItem = (pluginsRes.json() as { plugins: PluginBrief[] }).plugins.find((p) => p.manifest.id === id);
  const sseItem = frame.plugins.find((p) => p.manifest.id === id);
  expect(httpItem?.status).toBe('error');
  expect(sseItem?.status).toBe('error');
  const memErr = mem?.lastError ?? '';
  expect(memErr.length).toBeGreaterThan(0);
  expect(dbErr).toBe(memErr);
  expect(httpItem?.lastError).toBe(memErr);
  expect(sseItem?.lastError).toBe(memErr);
  return { memErr, dbErr: dbErr ?? '', httpErr: httpItem?.lastError ?? '', sseErr: sseItem?.lastError ?? '', httpBody: pluginsRes.body, sseRaw: frame.raw };
}

async function assertSafeActivationSummary(
  ctx: StelaxisServerContext, id: string, frame: SseFrame, expectedCategory: string, forbidden: readonly string[],
): Promise<void> {
  const s = await collectErrorSurfaces(ctx, id, frame);
  for (const errText of [s.memErr, s.dbErr, s.httpErr, s.sseErr]) {
    expect(errText).toContain(id);
    expect(errText).toContain('激活');
    expect(errText).toContain(expectedCategory);
    expect(errText).not.toMatch(/[\r\n]/);
  }
  for (const text of [s.memErr, s.dbErr, s.httpErr, s.sseErr, stripPluginEntryServers(s.httpBody), stripPluginEntryServers(s.sseRaw)]) assertNoTokens(text, forbidden);
}

async function assertSettingMasked(ctx: StelaxisServerContext, scope: string, key: string, secret: string): Promise<void> {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/core/settings', headers: HOST });
  expect(res.statusCode).toBe(200);
  expect(res.body).not.toContain(secret);
  const entry = (res.json() as { scopes: ScopeEntry[] }).scopes.find((s) => s.scope === scope);
  expect(entry?.values[key]).toBe(REDACTED_SECRET_PLACEHOLDER);
}

afterEach(async () => {
  while (sseClients.length > 0) sseClients.pop()?.close();
  while (servers.length > 0) await servers.pop()?.close();
  while (tmpDirs.length > 0) { const d = tmpDirs.pop(); if (d) fs.rmSync(d, { recursive: true, force: true }); }
});

describe('P02 activation error boundaries for secret history, getCore, and non-sensitive compatibility', () => {
  it('enforces safe activation summaries across restart when DB keeps historical is_secret=1 after field changes to text', async () => {
    const { rootDir, dataDir, userDir } = mkWorkspace('stelaxis-p02-hist-sec-');
    const id = 'ext.hist-secret-act';
    const histSecret = 'HIST-DEMO-SECRET-7391-NONJSON';

    writePlugin(userDir, mkManifest(id, { version: '1.0.0', settings: [{ key: 'legacyCred', label: 'Legacy Cred', type: 'password' }, { key: 'note', label: 'Note', type: 'text' }], serverFile: './dist/server-v1.mjs' }), 'export default { activate() {} };\n');
    let ctx = await startServer(rootDir, dataDir, userDir, true);
    const saveV1 = await ctx.app.inject({ method: 'PUT', url: `/api/core/settings/${id}`, headers: HOST, payload: { legacyCred: histSecret, note: 'v1-plain' } });
    expect(saveV1.statusCode).toBe(200);
    expect(saveV1.body).not.toContain(histSecret);
    expect(rawSetting(ctx, id, 'legacyCred')).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting(id,'legacyCred'))).toBe(JSON.stringify(histSecret));
    await assertSettingMasked(ctx, id, 'legacyCred', histSecret);
    await closeServer(ctx);

    const v2TextFields: SettingsField[] = [{ key: 'legacyCred', label: 'Legacy Cred', type: 'text' }, { key: 'note', label: 'Note', type: 'text' }];
    writePlugin(userDir, mkManifest(id, { version: '2.0.0', settings: v2TextFields, serverFile: './dist/server-v2a.mjs' }), `export default { activate(ctx) { const v = ctx.settings.get('legacyCred'); throw new Error('hist-err-raw-marker:' + String(v)); } };\n`);
    ctx = await startServer(rootDir, dataDir, userDir, false);
    const sse = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
    const cursorA = sse.count();
    await ctx.plugins.discoverAndLoadAll();
    const frameA = await sse.nextFrame(cursorA, (f) => f.plugins.some((p) => p.manifest.id === id && p.status === 'error'));
    expect(rawSetting(ctx, id, 'legacyCred')).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting(id,'legacyCred'))).toBe(JSON.stringify(histSecret));
    expect(ctx.db.getScopeSecretKeys(id).has('legacyCred')).toBe(true);
    await assertSafeActivationSummary(ctx, id, frameA, 'Error', [histSecret, 'hist-err-raw-marker', 'at activate', 'server-v2a.mjs', 'file://']);
    await assertSettingMasked(ctx, id, 'legacyCred', histSecret);

    writePlugin(userDir, mkManifest(id, { version: '2.0.1', settings: v2TextFields, serverFile: './dist/server-v2b.mjs' }), `export default { activate(ctx) { JSON.parse(String(ctx.settings.get('legacyCred'))); } };\n`);
    const cursorB = sse.count();
    const reloadRes = await ctx.app.inject({ method: 'POST', url: `/api/core/plugins/${id}/reload`, headers: HOST });
    expect(reloadRes.statusCode).toBe(200);
    const frameB = await sse.nextFrame(cursorB, (f) => f.plugins.some((p) => p.manifest.id === id && p.status === 'error'));
    const syntaxForbidden = [histSecret, 'Unexpected token', 'is not valid JSON', 'at activate', 'server-v2b.mjs', 'file://'];
    assertNoTokens(stripPluginEntryServers(reloadRes.body), syntaxForbidden);
    expect(reloadRes.body).toContain('SyntaxError');
    await assertSafeActivationSummary(ctx, id, frameB, 'SyntaxError', syntaxForbidden);
    closeSse(sse);
    await closeServer(ctx);

    ctx = await startServer(rootDir, dataDir, userDir, false);
    const sse2 = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
    const cursorC = sse2.count();
    await ctx.plugins.discoverAndLoadAll();
    const frameC = await sse2.nextFrame(cursorC, (f) => f.plugins.some((p) => p.manifest.id === id && p.status === 'error'));
    await assertSafeActivationSummary(ctx, id, frameC, 'SyntaxError', syntaxForbidden);
    await assertSettingMasked(ctx, id, 'legacyCred', histSecret);
    closeSse(sse2);
    await closeServer(ctx);
  });

  it('forces safe error summary when a settings-free plugin reads core.hfToken via ctx.settings.getCore', async () => {
    const { rootDir, dataDir, userDir } = mkWorkspace('stelaxis-p02-core-read-');
    const readerId = 'ext.core-token-reader';
    const siblingId = 'ext.core-plain-sibling';
    const coreHfSecret = 'CORE-CRED-MOCK-8420-NO-PREFIX';

    writePlugin(userDir, mkManifest(readerId, { settings: [], serverFile: './dist/server-core.mjs' }), `export default { activate(ctx) { const tok = ctx.settings.getCore('hfToken', ''); throw new Error('core-read-raw-msg:' + String(tok)); } };\n`);
    writePlugin(userDir, mkManifest(siblingId, { settings: [], serverFile: './dist/server-sibling.mjs' }), `export default { activate() { throw new Error('sibling-unrelated-notice'); } };\n`);

    const ctx = await startServer(rootDir, dataDir, userDir, false);
    const putCore = await ctx.app.inject({ method: 'PUT', url: '/api/core/settings/core', headers: HOST, payload: { hfToken: coreHfSecret } });
    expect(putCore.statusCode).toBe(200);
    expect(putCore.body).not.toContain(coreHfSecret);
    expect(rawSetting(ctx, 'core', 'hfToken')).toMatchObject({value_json:expect.stringMatching(/^sx3:aes-gcm:/),is_secret:1});
    expect(JSON.stringify(ctx.db.getSetting('core','hfToken'))).toBe(JSON.stringify(coreHfSecret));

    const sse = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
    const cursor = sse.count();
    await ctx.plugins.discoverAndLoadAll();
    const frame = await sse.nextFrame(cursor, (f) => f.plugins.some((p) => p.manifest.id === readerId && p.status === 'error'));

    await assertSafeActivationSummary(ctx, readerId, frame, 'Error', [coreHfSecret, 'core-read-raw-msg', 'at activate', 'server-core.mjs', 'file://']);
    const sibling = await collectErrorSurfaces(ctx, siblingId, frame);
    expect(sibling.memErr).toBe('sibling-unrelated-notice');
    assertNoTokens(sibling.httpBody, [coreHfSecret, 'core-read-raw-msg']);
    await assertSettingMasked(ctx, 'core', 'hfToken', coreHfSecret);
    closeSse(sse);
    await closeServer(ctx);
  });

  it('preserves sanitized messages for non-sensitive plugins and trusted host conflict hints without secret leaks', async () => {
    const { rootDir, dataDir, userDir } = mkWorkspace('stelaxis-p02-plain-compat-');
    const harmlessId = 'ext.plain-harmless';
    const urlStackId = 'ext.plain-url-stack';
    const ownerId = 'ext.cap-owner';
    const conflictId = 'ext.cap-conflict';
    const conflictSecret = 'CONFLICT-CRED-5502-DEMO';
    const storageStub = (slotId: string, nameExpr: string): string =>
      `ctx.registry.registerStorageProvider({ id: ${JSON.stringify(slotId)}, displayName: ${nameExpr}, ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 0 }), listCachedModels: async () => [], evictCacheEntry: async () => true, archiveArtifacts: async () => ({ ok: true, destinations: [] }), checkSourceAccess: async () => ({ ok: true, detail: 'ok' }) });`;

    writePlugin(userDir, mkManifest(harmlessId, { settings: [], serverFile: './dist/server-harmless.mjs' }), `export default { activate() { throw new Error('custom-harmless-failure'); } };\n`);
    writePlugin(userDir, mkManifest(urlStackId, { settings: [], serverFile: './dist/server-url.mjs' }), `export default { activate() { throw new Error('proxy dial failed via socks5://demoProxyUser:DEMO_SOCKS_PASS_9921@127.0.0.1:7890/relay\\n    at dialProxy (file:///fake/server-url.mjs:12:4)\\n    at activate (file:///fake/server-url.mjs:4:2)'); } };\n`);
    writePlugin(userDir, mkManifest(ownerId, { category: 'storage', settings: [], serverFile: './dist/server-owner.mjs' }), `export default { activate(ctx) { ${storageStub('shared.demo.storage', "'Owner Storage'")} } };\n`);
    writePlugin(userDir, mkManifest(conflictId, { category: 'utility', settings: [{ key: 'conflictCred', label: 'Conflict Cred', type: 'password' }], serverFile: './dist/server-conflict.mjs' }), `export default { activate(ctx) { const s = String(ctx.settings.get('conflictCred', '')); ${storageStub('shared.demo.storage', "'Dup ' + s")} } };\n`);

    const ctx = await startServer(rootDir, dataDir, userDir, false);
    ctx.db.setSetting(conflictId, 'conflictCred', conflictSecret, true);
    const sse = await openPluginSse(await ctx.app.listen({ port: 0, host: '127.0.0.1' }));
    const cursor = sse.count();
    await ctx.plugins.discoverAndLoadAll();
    const frame = await sse.nextFrame(cursor, (f) => f.plugins.some((p) => p.manifest.id === conflictId && p.status === 'error'));

    const harmless = await collectErrorSurfaces(ctx, harmlessId, frame);
    expect(harmless.memErr).toBe('custom-harmless-failure');

    const urlStack = await collectErrorSurfaces(ctx, urlStackId, frame);
    expect(urlStack.memErr).toContain('proxy dial failed via');
    expect(urlStack.memErr).toContain('socks5://[REDACTED]@127.0.0.1:7890/relay');
    expect(urlStack.memErr).not.toMatch(/[\r\n]/);
    for (const text of [urlStack.memErr, urlStack.dbErr, stripPluginEntryServers(urlStack.httpBody), stripPluginEntryServers(urlStack.sseRaw)]) {
      assertNoTokens(text, ['demoProxyUser', 'DEMO_SOCKS_PASS_9921', 'at dialProxy', 'at activate', 'server-url.mjs', 'file://']);
    }

    expect(ctx.plugins.getPlugin(ownerId)?.status).toBe('active');
    expect(ctx.registry.getStorageProvider('shared.demo.storage')?.displayName).toBe('Owner Storage');
    const conflict = await collectErrorSurfaces(ctx, conflictId, frame);
    for (const errText of [conflict.memErr, conflict.dbErr, conflict.httpErr, conflict.sseErr]) {
      expect(errText).toContain(conflictId);
      expect(errText).toContain('已被其他活跃插件占用');
    }
    for (const text of [conflict.memErr, conflict.dbErr, stripPluginEntryServers(conflict.httpBody), stripPluginEntryServers(conflict.sseRaw)]) {
      assertNoTokens(text, [conflictSecret, 'at activate', 'server-conflict.mjs', 'file://']);
    }
    closeSse(sse);
    await closeServer(ctx);
  });
});
