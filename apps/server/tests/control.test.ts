import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ComputeProvider,
  DatasetProvider,
  StorageCloudProvider,
  TrainingEngine,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { createStelaxisServer } from '../src/app.js';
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-srv-test-'));
    tmpDirs.push(dir);
    const dataDir = path.join(dir, 'data');
    const ctx = await createStelaxisServer({ rootDir: dir, dataDir });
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

      // Untrusted Origin (including unrelated localhost ports) with Sec-Fetch-Site: cross-site MUST be blocked
      for (const evilOrigin of ['https://evil.example.com', 'http://localhost:3000']) {
        const res = await ctx.app.inject({
          method: 'POST',
          url: '/api/core/plugins/scan',
          headers: { host: '127.0.0.1:8675', origin: evilOrigin, 'sec-fetch-site': 'cross-site' },
          payload: {},
        });
        expect(res.statusCode).toBe(403);
      }

      // Trusted Tauri Desktop & Vite dev origins with Sec-Fetch-Site: cross-site MUST be allowed for POST/PUT/DELETE
      for (const appOrigin of [
        'http://tauri.localhost',
        'https://tauri.localhost',
        'tauri://localhost',
        'http://localhost:5173',
      ]) {
        const postRes = await ctx.app.inject({
          method: 'POST',
          url: '/api/core/plugins/scan',
          headers: { host: '127.0.0.1:8675', origin: appOrigin, 'sec-fetch-site': 'cross-site' },
          payload: {},
        });
        expect(postRes.statusCode).toBe(200);
        expect(postRes.headers['access-control-allow-origin']).toBe(appOrigin);

        const putRes = await ctx.app.inject({
          method: 'PUT',
          url: '/api/core/settings/core',
          headers: { host: '127.0.0.1:8675', origin: appOrigin, 'sec-fetch-site': 'cross-site' },
          payload: { theme: 'light' },
        });
        expect(putRes.statusCode).toBe(200);
      }

      // Private Network Access preflight for Tauri WebView2
      const pnaPreflight = await ctx.app.inject({
        method: 'OPTIONS',
        url: '/api/core/plugins/scan',
        headers: {
          host: '127.0.0.1:8675',
          origin: 'https://tauri.localhost',
          'access-control-request-method': 'POST',
          'access-control-request-private-network': 'true',
        },
      });
      expect(pnaPreflight.statusCode).toBe(204);
      expect(pnaPreflight.headers['access-control-allow-private-network']).toBe('true');

      // application/x-zip-compressed MIME type accepted (fails validation on empty/non-zip buffer, not 415 Unsupported Media Type)
      const winZipRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/core/plugins/install-zip',
        headers: {
          host: '127.0.0.1:8675',
          origin: 'http://tauri.localhost',
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/x-zip-compressed',
        },
        payload: Buffer.from('not-a-real-zip'),
      });
      expect(winZipRes.statusCode).toBe(400);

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

      // 2. When 0 compute providers are loaded:
      //    - /api/control/status MUST return 200 OK with empty plugins & computeProviders
      //    - /api/core/diagnostics MUST return 200 OK with ok: true (zero 404/error checks)
      //    - /api/core/compute/sessions MUST return 200 OK with empty sessions
      //    - compute-specific /api/control/* endpoints return 503 provider_unavailable
      ctx.db.setSetting('core', 'externalControlEnabled', true);

      const ctrlStatus = await ctx.app.inject({
        method: 'GET',
        url: '/api/control/status',
        headers: { host: '127.0.0.1:8675', authorization: `Bearer ${token}` },
      });
      expect(ctrlStatus.statusCode).toBe(200);
      const ctrlStatusBody = ctrlStatus.json() as { ok: boolean; plugins: unknown[]; computeProviders: unknown[] };
      expect(ctrlStatusBody.ok).toBe(true);
      expect(ctrlStatusBody.plugins).toEqual([]);
      expect(ctrlStatusBody.computeProviders).toEqual([]);

      const diagRes = await ctx.app.inject({
        method: 'GET',
        url: '/api/core/diagnostics',
        headers: { host: '127.0.0.1:8675' },
      });
      expect(diagRes.statusCode).toBe(200);
      expect((diagRes.json() as { ok: boolean }).ok).toBe(true);

      const zeroSessions = await ctx.app.inject({
        method: 'GET',
        url: '/api/core/compute/sessions?fresh=1',
        headers: { host: '127.0.0.1:8675' },
      });
      expect(zeroSessions.statusCode).toBe(200);
      expect(zeroSessions.json()).toEqual({ providersCount: 0, sessions: [], errors: [], complete: true });

      for (const [method, ep] of [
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

      // 2b. Multi-provider aggregation (/api/core/compute/sessions, /stop, and /api/control/sessions?providerId=)
      const released: string[] = [];
      const mkProvider = (id: string, sessName: string) => ({
        id,
        displayName: `Mock ${id}`,
        getOverview: async () => ({
          providerId: id,
          connected: true,
          canMutate: true,
          sessionsFresh: true,
          accounts: [],
          sessions: [{
            id: sessName, name: sessName, providerId: id, hardware: 'L4' as const, status: 'running' as const,
            accountId: 'offline-fixture', endpoint: 'endpoint-' + sessName, startedAt: '2026-12-27T06:10:00.000Z',
          }],
          forwards: [],
        }),
        acquire: async () => {
          throw new Error('not used');
        },
        release: async () => { throw new Error('Expected the confirmed path'); },
        releaseConfirmedSession: async ({ session: s }: { session: { name: string } }) => {
          released.push(`${id}:${s.name}`);
        },
        extend: async () => ({ ok: true }),
        exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
        uploadFile: async () => {},
        downloadFile: async () => {},
        openPortForward: async () => {
          throw new Error('not used');
        },
        closePortForward: async () => {},
      });
      const dispA = ctx.registry.registerComputeProvider(mkProvider('ext.prov-a', 'gpu-a1'));
      const dispB = ctx.registry.registerComputeProvider(mkProvider('ext.prov-b', 'gpu-b1'));

      const aggRes = await ctx.app.inject({
        method: 'GET',
        url: '/api/core/compute/sessions?fresh=1',
        headers: { host: '127.0.0.1:8675' },
      });
      const agg = aggRes.json() as { providersCount: number; sessions: { providerId: string; name: string }[] };
      expect(agg.providersCount).toBe(2);
      expect(agg.sessions.map((s) => `${s.providerId}:${s.name}`)).toEqual(['ext.prov-a:gpu-a1', 'ext.prov-b:gpu-b1']);

      const stopB = await ctx.app.inject({
        method: 'POST',
        url: '/api/core/compute/stop',
        headers: { host: '127.0.0.1:8675' },
        payload: { providerId: 'ext.prov-b', session: agg.sessions[1] },
      });
      expect(stopB.statusCode).toBe(200);
      expect(released).toEqual(['ext.prov-b:gpu-b1']);

      const ctrlSessB = await ctx.app.inject({
        method: 'GET',
        url: '/api/control/sessions?providerId=ext.prov-b',
        headers: { host: '127.0.0.1:8675', authorization: `Bearer ${token}` },
      });
      expect(ctrlSessB.statusCode).toBe(200);
      expect((ctrlSessB.json() as { providerId: string; data: { sessions: { name: string }[] } }).providerId).toBe(
        'ext.prov-b',
      );
      dispA.dispose();
      dispB.dispose();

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

  it('stelaxis-mcp.mjs complies with JSON-RPC 2.0 (ping, notifications, id:0, -32601, isError)', async () => {
    const emptyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-mcp-test-'));
    tmpDirs.push(emptyDataDir);
    const mcpScript = path.resolve(process.cwd(), 'scripts', 'stelaxis-mcp.mjs');

    const responses = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const child = spawn(process.execPath, [mcpScript], {
        env: { ...process.env, STELAXIS_DATA_DIR: emptyDataDir },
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
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'stelaxis_status', arguments: {} } },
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

describe('P02 /api/core/capabilities discovery contract (0 plugins & multi-plugin)', () => {
  it('returns complete capability schema for 0 plugins, multi-provider setups, and post-dispose teardown', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-cap-gate-'));
    tmpDirs.push(dir);
    const ctx = await createStelaxisServer({ rootDir: dir, dataDir: path.join(dir, 'data') });
    const headers = { host: '127.0.0.1:8675' };
    try {
      const zeroRes = await ctx.app.inject({ method: 'GET', url: '/api/core/capabilities', headers });
      expect(zeroRes.statusCode).toBe(200);
      expect(zeroRes.json()).toEqual({
        datasetTaggers: [], datasetCollectors: [], comfyWorkloads: [],
        computeProviders: [],
        trainingEngines: [],
        datasetProviders: [],
        storageProviders: [],
        workflowPorts: [],
        hasDatasetProvider: false,
        hasStorageProvider: false,
        hasWorkflowPort: false,
      });

      const mkCompute = (id: string, withExtras: boolean): ComputeProvider => ({
        id,
        displayName: `Compute ${id}`,
        getOverview: async () => ({
          providerId: id,
          connected: true,
          canMutate: false,
          accounts: [],
          sessions: [],
          forwards: [],
        }),
        acquire: async () => {
          throw new Error('not used');
        },
        release: async () => {},
        extend: async () => ({ ok: true }),
        exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
        uploadFile: async () => {},
        downloadFile: async () => {},
        openPortForward: async () => {
          throw new Error('not used');
        },
        closePortForward: async () => {},
        ...(withExtras
          ? {
              mountStorage: async () => ({ ok: true, mountPath: '/mnt/drive' }),
              packAndUploadDir: async () => ({ fileCount: 1, archiveBytes: 10 }),
              downloadAndExtractDir: async () => ({ downloadedBytes: 10, fileCount: 1 }),
            }
          : {}),
      });

      const mkEngine = (id: string, withProfiles: boolean): TrainingEngine => ({
        id,
        displayName: `Engine ${id}`,
        description: `Desc ${id}`,
        getVersionInfo: async () => ({ pinnedRef: 'v1', mode: 'pinned' }),
        listRecipes: async () => [],
        importRecipe: async (r) => r,
        buildInstallScript: () => '',
        buildJobFiles: () => [],
        buildLaunchScript: () => '',
        parseLogLine: () => null,
        ...(withProfiles ? { listModelProfiles: async () => [] } : {}),
      });

      const mkDataset = (id: string): DatasetProvider => ({
        id,
        listDatasets: async () => [],
        getDataset: async () => null,
      });

      const mkStorage = (id: string): StorageCloudProvider => ({
        id,
        displayName: `Storage ${id}`,
        ensureAssetsOnSession: async () => ({
          ok: true,
          resolvedPaths: {},
          cacheHits: 0,
          downloadedBytes: 0,
          elapsedMs: 1,
        }),
        listCachedModels: async () => [],
        evictCacheEntry: async () => true,
        archiveArtifacts: async () => ({ ok: true, destinations: [] }),
        checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
      });

      const mkWorkflow = (id: string): WorkflowAutomationPort => ({
        id,
        enqueue: async () => ({ queueId: `q-${id}` }),
        listQueue: async () => [],
      });

      const disposables = [
        ctx.registry.registerComputeProvider(mkCompute('ext.cp-full', true)),
        ctx.registry.registerComputeProvider(mkCompute('ext.cp-basic', false)),
        ctx.registry.registerTrainingEngine(mkEngine('ext.eng-v2', true)),
        ctx.registry.registerTrainingEngine(mkEngine('ext.eng-v1', false)),
        ctx.registry.registerDatasetProvider(mkDataset('ext.ds-main')),
        ctx.registry.registerStorageProvider(mkStorage('ext.st-a')),
        ctx.registry.registerStorageProvider(mkStorage('ext.st-b')),
        ctx.registry.registerWorkflowPort(mkWorkflow('ext.wf-a')),
        ctx.registry.registerWorkflowPort(mkWorkflow('ext.wf-b')),
      ];

      const multiRes = await ctx.app.inject({ method: 'GET', url: '/api/core/capabilities', headers });
      expect(multiRes.statusCode).toBe(200);
      expect(multiRes.json()).toEqual({
        datasetTaggers: [], datasetCollectors: [], comfyWorkloads: [],
        computeProviders: [
          { id: 'ext.cp-full', displayName: 'Compute ext.cp-full', supportsStorageMount: true, supportsDirTransfer: true },
          { id: 'ext.cp-basic', displayName: 'Compute ext.cp-basic', supportsStorageMount: false, supportsDirTransfer: false },
        ],
        trainingEngines: [
          {
            id: 'ext.eng-v2',
            displayName: 'Engine ext.eng-v2',
            description: 'Desc ext.eng-v2',
            versionInfo: { pinnedRef: 'v1', mode: 'pinned' },
            supportsModelProfiles: true,
            supportsModelPacks: false, supportsLiveControl: false,
          },
          {
            id: 'ext.eng-v1',
            displayName: 'Engine ext.eng-v1',
            description: 'Desc ext.eng-v1',
            versionInfo: { pinnedRef: 'v1', mode: 'pinned' },
            supportsModelProfiles: false,
            supportsModelPacks: false, supportsLiveControl: false,
          },
        ],
        datasetProviders: [{ id: 'ext.ds-main' }],
        storageProviders: [
          { id: 'ext.st-a', displayName: 'Storage ext.st-a' },
          { id: 'ext.st-b', displayName: 'Storage ext.st-b' },
        ],
        workflowPorts: [{ id: 'ext.wf-a' }, { id: 'ext.wf-b' }],
        hasDatasetProvider: true,
        hasStorageProvider: true,
        hasWorkflowPort: true,
      });

      for (const d of disposables) d.dispose();

      const afterRes = await ctx.app.inject({ method: 'GET', url: '/api/core/capabilities', headers });
      expect(afterRes.statusCode).toBe(200);
      expect(afterRes.json()).toEqual({
        datasetTaggers: [], datasetCollectors: [], comfyWorkloads: [],
        computeProviders: [],
        trainingEngines: [],
        datasetProviders: [],
        storageProviders: [],
        workflowPorts: [],
        hasDatasetProvider: false,
        hasStorageProvider: false,
        hasWorkflowPort: false,
      });
    } finally {
      await ctx.close();
    }
  });
});
