import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNovaServer } from '../src/app.js';
import { checkExternalControlPermission } from '../src/controlApi.js';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('External CLI / MCP two-stage permission gate', () => {
  const token = 'test-secret-token-123';

  it('rejects missing or invalid Bearer token with 401', () => {
    const res = checkExternalControlPermission({
      expectedToken: token,
      authHeader: undefined,
      controlEnabled: true,
      changesEnabled: true,
      mutating: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(401);
  });

  it('blocks read requests with 403 when externalControlEnabled is false', () => {
    const res = checkExternalControlPermission({
      expectedToken: token,
      authHeader: `Bearer ${token}`,
      controlEnabled: false,
      changesEnabled: true,
      mutating: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(403);
      expect(res.code).toBe('control_not_allowed');
    }
  });

  it('allows read but blocks mutating requests when only read-only toggle is enabled', () => {
    const readRes = checkExternalControlPermission({
      expectedToken: token,
      authHeader: `Bearer ${token}`,
      controlEnabled: true,
      changesEnabled: false,
      mutating: false,
    });
    expect(readRes.ok).toBe(true);

    const writeRes = checkExternalControlPermission({
      expectedToken: token,
      authHeader: `Bearer ${token}`,
      controlEnabled: true,
      changesEnabled: false,
      mutating: true,
    });
    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) {
      expect(writeRes.status).toBe(403);
      expect(writeRes.code).toBe('changes_not_allowed');
    }
  });

  it('allows mutating requests only when both toggles and Bearer token pass', () => {
    const res = checkExternalControlPermission({
      expectedToken: token,
      authHeader: `Bearer ${token}`,
      controlEnabled: true,
      changesEnabled: true,
      mutating: true,
    });
    expect(res.ok).toBe(true);
  });
});

describe('Server security, CORS, DNS rebinding, 503 propagation, token lifecycle, and MCP protocol', () => {
  it('enforces Host/Origin/CSRF gates, publishes token post-listen, propagates 503, and cleans up on close', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-srv-test-'));
    tmpDirs.push(dir);
    const dataDir = path.join(dir, 'data');
    const ctx = await createNovaServer({ rootDir: dir, dataDir });
    const tokenFile = path.join(dataDir, 'control-token.json');
    let closed = false;
    try {
      // Token file must NOT exist before listen() / publishControlToken()
      expect(fs.existsSync(tokenFile)).toBe(false);
      ctx.publishControlToken(8675);
      expect(fs.existsSync(tokenFile)).toBe(true);
      const { token } = JSON.parse(fs.readFileSync(tokenFile, 'utf8')) as { token: string };

      // 1. DNS rebinding & untrusted Origin/Sec-Fetch-Site are blocked with 403
      const badHost = await ctx.app.inject({
        method: 'GET',
        url: '/api/core/health',
        headers: { host: 'evil.rebind.example:8675' },
      });
      expect(badHost.statusCode).toBe(403);

      const blockedOrigin = await ctx.app.inject({
        method: 'GET',
        url: '/api/core/health',
        headers: { host: '127.0.0.1:8675', origin: 'https://evil.example.com' },
      });
      expect(blockedOrigin.statusCode).toBe(403);
      expect(blockedOrigin.headers['access-control-allow-origin']).toBeUndefined();

      const blockedCsrf = await ctx.app.inject({
        method: 'POST',
        url: '/api/core/plugins/scan',
        headers: { host: '127.0.0.1:8675', 'sec-fetch-site': 'cross-site' },
        payload: {},
      });
      expect(blockedCsrf.statusCode).toBe(403);

      const allowedCors = await ctx.app.inject({
        method: 'GET',
        url: '/api/core/health',
        headers: { host: '127.0.0.1:8675', origin: 'http://tauri.localhost' },
      });
      expect(allowedCors.statusCode).toBe(200);
      expect(allowedCors.headers['access-control-allow-origin']).toBe('http://tauri.localhost');

      const customPortSameOrigin = await ctx.app.inject({
        method: 'GET',
        url: '/api/core/health',
        headers: { host: '127.0.0.1:18676', origin: 'http://127.0.0.1:18676/' },
      });
      expect(customPortSameOrigin.statusCode).toBe(200);

      // 2. When provider-colab is not loaded, /api/control/* returns HTTP 503 with ok: false
      // Including /api/control/refresh which only requires read-only externalControlEnabled
      ctx.db.setSetting('core', 'externalControlEnabled', true);
      for (const [method, ep] of [
        ['GET', '/api/control/status'],
        ['GET', '/api/control/accounts'],
        ['GET', '/api/control/sessions'],
        ['GET', '/api/control/usage'],
        ['POST', '/api/control/refresh'],
      ] as const) {
        const res = await ctx.app.inject({
          method,
          url: ep,
          headers: { host: '127.0.0.1:8675', authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(503);
        const body = res.json() as { ok: boolean; error?: { code: string } };
        expect(body.ok).toBe(false);
        expect(body.error?.code).toBe('provider_unavailable');
      }

      // 3. Settings scope & body validation + null deletion works cleanly
      const badScope = await ctx.app.inject({
        method: 'PUT',
        url: '/api/core/settings/invalid%20scope',
        headers: { host: '127.0.0.1:8675' },
        payload: { foo: 1 },
      });
      expect(badScope.statusCode).toBe(404);

      const badBody = await ctx.app.inject({
        method: 'PUT',
        url: '/api/core/settings/core',
        headers: { host: '127.0.0.1:8675', 'content-type': 'application/json' },
        payload: '[]',
      });
      expect(badBody.statusCode).toBe(400);

      ctx.db.setSetting('core', 'sampleNum', 42);
      expect(ctx.db.getSetting('core', 'sampleNum')).toBe(42);
      await ctx.app.inject({
        method: 'PUT',
        url: '/api/core/settings/core',
        headers: { host: '127.0.0.1:8675' },
        payload: { sampleNum: null },
      });
      expect(ctx.db.getSetting('core', 'sampleNum', 'unset')).toBe('unset');

      // 4. Graceful close unlinks control-token.json
      await ctx.close();
      closed = true;
      expect(fs.existsSync(tokenFile)).toBe(false);
    } finally {
      if (!closed) await ctx.close().catch(() => {});
    }
  });

  it('nova-mcp.mjs complies with JSON-RPC 2.0 (ping, notifications, id:0, -32601, isError)', async () => {
    const emptyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-mcp-test-'));
    tmpDirs.push(emptyDataDir);
    const mcpScript = path.resolve(process.cwd(), 'scripts', 'nova-mcp.mjs');

    const responses = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const child = spawn(process.execPath, [mcpScript], {
        env: { ...process.env, NOVA_DATA_DIR: emptyDataDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', () => {
        const lines = out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        resolve(lines);
      });

      const msgs = [
        { jsonrpc: '2.0', id: 0, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'resources/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nova_status', arguments: {} } },
      ];
      for (const m of msgs) child.stdin.write(`${JSON.stringify(m)}\n`);
      child.stdin.end();
    });

    // Notification must produce NO response -> exactly 3 responses
    expect(responses.length).toBe(3);
    expect(responses[0]).toEqual({ jsonrpc: '2.0', id: 0, result: {} });
    expect((responses[1]?.error as { code: number })?.code).toBe(-32601);
    expect((responses[2]?.result as { isError?: boolean })?.isError).toBe(true);
  });
});
