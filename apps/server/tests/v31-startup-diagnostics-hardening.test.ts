import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { get, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';
import { listenLoopback } from '../src/listenLoopback.js';
import { createServiceLog, handlerFailure } from '../src/serviceLog.js';

interface ZipArchive {
  readAsText(entry: string): string;
  getEntries(): Array<{ entryName: string }>;
}
const AdmZip = createRequire(new URL('../../../packages/core/package.json', import.meta.url))(
  'adm-zip',
) as new (data?: Buffer) => ZipArchive;

const dirs: string[] = [];
const servers: StelaxisServerContext[] = [];
const hostHeader = { host: '127.0.0.1:8675' };

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Doc 02 & Doc 11 §3 #2 server startup, diagnostics and route hardening', () => {
  it('falls back to a free loopback port when preferred port is occupied, serves health and SSE', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const blockedAddr = blocker.address();
    if (!blockedAddr || typeof blockedAddr === 'string') throw new Error('Failed to bind blocker');

    const root = tempDir('stelaxis-fallback-port-');
    const ctx = await createStelaxisServer({ rootDir: root, dataDir: path.join(root, 'data'), deferReady: true });
    servers.push(ctx);
    try {
      const boundPort = await listenLoopback(ctx.app, '127.0.0.1', blockedAddr.port, true);
      expect(boundPort).not.toBe(blockedAddr.port);
      expect(boundPort).toBeGreaterThan(0);
      expect((await fetch(`http://127.0.0.1:${boundPort}/api/core/health`)).status).toBe(503);

      ctx.publishControlToken(boundPort);
      const tokenMeta = JSON.parse(fs.readFileSync(ctx.controlTokenFile, 'utf8')) as {
        port: number;
        launchId: string;
      };
      expect(tokenMeta).toMatchObject({ port: boundPort, launchId: ctx.instance.launchId });

      const healthRes = await fetch(`http://127.0.0.1:${boundPort}/api/core/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({ ok: true, product: 'Stelaxis', instance: ctx.instance });

      const sseConnected = await new Promise<boolean>((resolve, reject) => {
        const req = get({ host: '127.0.0.1', port: boundPort, path: '/api/core/events' }, (res: IncomingMessage) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            if (chunk.includes('event: connected')) { res.destroy(); resolve(true); }
          });
        });
        req.on('error', reject);
      });
      expect(sseConnected).toBe(true);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('exports tail-500 redacted kernel and server logs in diagnostics ZIP with zero secret leaks', async () => {
    const root = tempDir('stelaxis-diag-logs-');
    const dataDir = path.join(root, 'data');
    const logsDir = path.join(dataDir, 'logs');
    await fsp.mkdir(logsDir, { recursive: true });
    const kernelLog = path.join(logsDir, 'kernel.log');
    const serverLog = path.join(logsDir, 'server.log');
    const authScheme = ['Bear', 'er'].join('');
    const secretMarker = `${['hf', 'syntheticSecretToken9999'].join('_')} hidden@example.invalid ${authScheme} private-cred`;

    await fsp.writeFile(
      kernelLog,
      Array.from({ length: 520 }, (_, i) => JSON.stringify({
        at: 1000 + i, level: 'error', module: 'kernel', code: 'SQLITE_BUSY',
        summary: secretMarker, token: secretMarker,
      })).join('\n') + '\n',
    );
    const logger = createServiceLog(serverLog);
    for (let i = 0; i < 515; i += 1) {
      logger.write(JSON.stringify({
        time: 2000 + i, level: 50, code: 'SERVER_REQUEST_FAILED', msg: secretMarker, secret: secretMarker,
        cause: i === 511 ? 'ENOSPC' : secretMarker,
      }));
    }
    logger.write(JSON.stringify({ time: 9999, level: 50, msg: secretMarker }));
    await logger.close();

    const ctx = await createStelaxisServer({ rootDir: root, dataDir, kernelLogPath: kernelLog });
    servers.push(ctx);
    const res = await ctx.app.inject({
      method: 'POST', url: '/api/core/system/diagnostics', headers: hostHeader, payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/zip');

    const archive = new AdmZip(res.rawPayload);
    const allText = archive.getEntries().map((e) => archive.readAsText(e.entryName)).join('\n');
    expect(allText).not.toMatch(/syntheticSecretToken|hidden@example|private-cred|hf_/i);

    const kernelFacts = JSON.parse(archive.readAsText('kernel-log.json')) as Array<{ at: number; code: string }>;
    const serverFacts = JSON.parse(archive.readAsText('server-log.json')) as Array<{ at: number; code: string }>;
    expect(kernelFacts).toHaveLength(500);
    expect(kernelFacts[0]).toMatchObject({ at: 1020, code: 'SQLITE_BUSY' });
    expect(kernelFacts.at(-1)).toMatchObject({ at: 1519, code: 'SQLITE_BUSY' });
    expect(serverFacts).toHaveLength(500);
    expect(serverFacts[0]).toMatchObject({ at: 2015, code: 'SERVER_REQUEST_FAILED' });
    expect(serverFacts.at(-1)).toMatchObject({ at: 2514, code: 'SERVER_REQUEST_FAILED' });
    expect(serverFacts.at(-4)).toMatchObject({ cause: 'ENOSPC', summary: expect.stringContaining('磁盘') });
    const code = 'PLUGIN_HANDLER_FAILED';
    expect(handlerFailure(code, { code: 'EACCES', message: secretMarker })).toEqual({ code, cause: 'EACCES' });
    expect(handlerFailure(code, { code: secretMarker })).toEqual({ code });
    expect(handlerFailure(code, { get code() { throw new Error(secretMarker); } })).toEqual({ code });
  });

  it('enforces 404 run logs, 4 MiB JSON limit, 409 retired routes, SHA-256 upload and controlApi guards', async () => {
    const root = tempDir('stelaxis-route-guards-');
    const pluginDir = path.join(root, 'plugins', 'guard-provider');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'stelaxis.plugin.json'), JSON.stringify({
      id: 'ext.guard-provider', name: 'Guard Provider', version: '1.0.0', apiVersion: '3',
      category: 'compute-provider', entry: { server: 'server.mjs' }, contributes: { group: 'compute' }, permissions: [],
    }));
    const observedKey = Symbol.for('stelaxis.test.v31-control-observed');
    const observed: { headers?: Record<string, string | undefined>; hasSignal?: boolean; rawExposed?: boolean } = {};
    (globalThis as Record<symbol, unknown>)[observedKey] = observed;

    fs.writeFileSync(path.join(pluginDir, 'server.mjs'), `
      const observed = globalThis[Symbol.for('stelaxis.test.v31-control-observed')];
      export default { activate(ctx) {
        ctx.registry.registerComputeProvider({
          id: 'ext.guard-provider', displayName: 'Guard Provider',
          async getOverview() { return { providerId: 'ext.guard-provider', connected: true, canMutate: true, accounts: [], sessions: [], forwards: [] }; },
          async acquire() { throw new Error('unused'); }, async release() {}, async extend() { return { ok: true }; },
          async closePortForward() { throw new Error('top-secret-leak'); },
          async exec() { return { ok: true, exitCode: 0, stdout: '', stderr: '' }; },
          async uploadFile() {}, async downloadFile() {}, async openPortForward() { throw new Error('unused'); },
        });
        ctx.registerRoute({ method: 'POST', path: '/echo', handler: () => ({ status: 200, body: { ok: true } }) });
        ctx.registerRoute({ method: 'GET', path: '/boom', handler: () => { throw new Error(['Bear', 'er'].join('') + ' top-secret-leak'); } });
        ctx.registerRoute({ method: 'POST', path: '/stop', handler: (req) => {
          observed.headers = req.headers;
          observed.hasSignal = Boolean(req.signal && req.signal.aborted === false);
          const sent = req.rawReply.code(202).send({ ok: true, custom: true });
          observed.rawExposed = Boolean(req.rawRequest || req.rawReply.request || req.rawReply.raw || sent);
          return { handled: true };
        }});
      }};
    `);

    const ctx = await createStelaxisServer({ rootDir: root, dataDir: path.join(root, 'data') });
    servers.push(ctx);
    try {
      await ctx.plugins.discoverAndLoadAll();
      ctx.publishControlToken(8675);
      ctx.db.setSetting('core', 'externalControlEnabled', true);
      ctx.db.setSetting('core', 'externalChangesEnabled', true);

      expect((await ctx.app.inject({ method: 'GET', url: '/api/core/runs/missing-id/logs', headers: hostHeader })).statusCode).toBe(404);

      const boom = await ctx.app.inject({ method: 'GET', url: '/api/plugins/ext.guard-provider/boom', headers: hostHeader });
      expect(boom.statusCode).toBe(500);
      expect(boom.json()).toMatchObject({ ok: false, code: 'PLUGIN_HANDLER_FAILED', message: expect.any(String) });
      expect(boom.body).not.toContain('top-secret-leak');

      const staleVersion = await ctx.app.inject({
        method: 'POST', url: '/api/plugins/ext.guard-provider/echo',
        headers: { ...hostHeader, 'x-stelaxis-plugin-activation': '1' }, payload: {},
      });
      expect(staleVersion.statusCode).toBe(409);
      expect(staleVersion.json()).toMatchObject({ ok: false, code: 'PLUGIN_VERSION_MISMATCH', message: expect.any(String) });

      const oversized = await ctx.app.inject({
        method: 'POST', url: '/api/plugins/ext.guard-provider/echo',
        headers: { ...hostHeader, 'content-type': 'application/json' },
        payload: JSON.stringify({ pad: 'a'.repeat(4 * 1024 * 1024 + 64) }),
      });
      expect(oversized.statusCode).toBe(413);

      const auth = { ...hostHeader, authorization: `Bearer ${ctx.controlToken}`, 'content-type': 'application/json' };
      expect((await ctx.app.inject({ method: 'POST', url: '/api/control/stop', headers: auth, payload: '[]' })).statusCode).toBe(400);
      expect((await ctx.app.inject({ method: 'POST', url: '/api/control/refresh', headers: auth, payload: '[]' })).statusCode).toBe(400);
      expect((await ctx.app.inject({ method: 'POST', url: '/api/core/plugins/install-folder', headers: hostHeader, payload: { folderPath: '   ' } })).statusCode).toBe(400);

      const legacyWrite = await ctx.app.inject({
        method: 'POST', url: '/api/control/stop', headers: auth, payload: { runId: 'legacy:42' },
      });
      expect(legacyWrite.statusCode).toBe(409);
      expect(legacyWrite.json()).toMatchObject({ code: 'LEGACY_RUN_READ_ONLY' });

      const stopRes = await ctx.app.inject({
        method: 'POST', url: '/api/control/stop', headers: auth, payload: { sessionName: 'gpu-1' },
      });
      expect(stopRes.statusCode).toBe(202);
      expect(stopRes.json()).toEqual({ ok: true, custom: true });
      expect(observed.hasSignal).toBe(true);
      expect(observed.rawExposed).toBe(false);
      const failed = await ctx.app.inject({ method: 'POST', url: '/api/control/close-forward', headers: auth, payload: { localPort: 1234 } });
      expect(failed.statusCode).toBe(500);
      expect(failed.body).not.toContain('top-secret-leak');
      expect(observed.headers?.['content-type']).toBe('application/json');
      expect(observed.headers?.authorization).toBeUndefined();

      const wrongSha = createHash('sha256').update('other').digest('hex');
      const badSha = await ctx.app.inject({
        method: 'POST', url: '/api/core/plugins/install-zip',
        headers: { ...hostHeader, 'content-type': 'application/zip', 'x-stelaxis-upload-sha256': wrongSha },
        payload: Buffer.from('fake-zip-stream-bytes'),
      });
      expect(badSha.statusCode).toBe(400);
      expect(badSha.json().error).toContain('SHA-256');

      const prevVersion = ctx.plugins.getPlugin('ext.guard-provider')?.loadedAt;
      await ctx.plugins.disablePlugin('ext.guard-provider');
      const retiredRes = await ctx.app.inject({
        method: 'POST', url: '/api/plugins/ext.guard-provider/echo',
        headers: { ...hostHeader, 'x-stelaxis-plugin-activation': String(prevVersion) }, payload: {},
      });
      expect(retiredRes.statusCode).toBe(409);
      expect(retiredRes.json()).toMatchObject({ ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED', message: expect.any(String) });
    } finally {
      delete (globalThis as Record<symbol, unknown>)[observedKey];
    }
  });
});
