import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeProvider, PluginDiagnosticItem, StorageCloudProvider, WorkflowAutomationPort } from '@stelaxis/plugin-sdk';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DISCOVERY_ROUTE_FILE = path.join(REPO_ROOT, 'apps', 'server', 'src', 'coreDiscoveryRoutes.ts');
const HOST = { host: '127.0.0.1:8675' };
const MAX_SAFE_DETAIL_LEN = 243;
const tmpDirs: string[] = [];

interface DiagnosticsResponse {
  ok: boolean;
  checks: PluginDiagnosticItem[];
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

async function withServer(run: (ctx: StelaxisServerContext) => Promise<void>): Promise<void> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p02-diag-'));
  tmpDirs.push(rootDir);
  const ctx = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'data') });
  try {
    await ctx.plugins.discoverAndLoadAll();
    await run(ctx);
  } finally {
    await ctx.close();
  }
}

const mkStorage = (id: string, listCachedModels: StorageCloudProvider['listCachedModels']): StorageCloudProvider => ({
  id, displayName: `Storage ${id}`, listCachedModels,
  ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 0 }),
  evictCacheEntry: async () => true, archiveArtifacts: async () => ({ ok: true, destinations: [] }),
  checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
});

const mkWorkflow = (id: string, listQueue: WorkflowAutomationPort['listQueue']): WorkflowAutomationPort => ({
  id, enqueue: async () => ({ queueId: `${id}-q1` }), listQueue,
});

const mkCompute = (id: string, checkHealth: ComputeProvider['checkHealth']): ComputeProvider => ({
  id, displayName: `Compute ${id}`, checkHealth,
  getOverview: async () => ({ providerId: id, connected: true, canMutate: false, accounts: [], sessions: [], forwards: [] }),
  acquire: async () => { throw new Error('unused'); }, release: async () => {}, extend: async () => ({ ok: true }),
  exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
  uploadFile: async () => {}, downloadFile: async () => {},
  openPortForward: async () => { throw new Error('unused'); }, closePortForward: async () => {},
});

const makeCircularReason = (): Record<string, unknown> => {
  const obj: Record<string, unknown> = { tag: 'circular-demo' };
  obj.self = obj;
  return obj;
};

const makeThrowingMessageObj = (nullProto: boolean): object => {
  const obj = (nullProto ? Object.create(null) : {}) as Record<string, unknown>;
  Object.defineProperty(obj, 'message', { enumerable: true, get() { throw new Error('getter exploded'); } });
  return obj;
};

const makeThrowingCoercionObj = (): object => ({
  toString(): string { throw new Error('toString exploded'); },
  valueOf(): number { throw new Error('valueOf exploded'); },
});

describe('P02 diagnostics degradation, redaction, isolation, and native Node compatibility', () => {
  it('degrades adversarial non-stringifiable and oversized rejection values to HTTP 200 warnings', async () => {
    await withServer(async (ctx) => {
      const longSecret = 'tokDemoLong99887766';
      const cases: readonly { id: string; reason: unknown; mode: 'reject' | 'throw' }[] = [
        { id: 'ext.null-proto', reason: Object.create(null) as unknown, mode: 'reject' },
        { id: 'ext.null-proto-throw-msg', reason: makeThrowingMessageObj(true), mode: 'throw' },
        { id: 'ext.throw-msg-getter', reason: makeThrowingMessageObj(false), mode: 'reject' },
        { id: 'ext.throw-coercion', reason: makeThrowingCoercionObj(), mode: 'reject' },
        { id: 'ext.circular', reason: makeCircularReason(), mode: 'reject' },
        { id: 'ext.symbol', reason: Symbol('demo-sym'), mode: 'reject' },
        { id: 'ext.null', reason: null, mode: 'reject' },
        { id: 'ext.undefined', reason: undefined, mode: 'reject' },
        { id: 'ext.bigint', reason: 123n, mode: 'reject' },
        { id: 'ext.bigint-huge', reason: 10n ** 500n, mode: 'reject' },
        { id: 'ext.long', reason: new Error(`boom ?token=${longSecret} ${'x'.repeat(5000)} tail`), mode: 'reject' },
      ];

      for (const tc of cases) {
        ctx.registry.registerStorageProvider(mkStorage(tc.id, async () => {
          if (tc.mode === 'throw') throw tc.reason;
          return Promise.reject(tc.reason);
        }));
      }

      const res = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(longSecret);
      const body = res.json() as DiagnosticsResponse;
      expect(body.ok).toBe(false);

      for (const tc of cases) {
        const item = body.checks.find((c) => c.id === `${tc.id}:error`);
        expect(item, `missing warning check for ${tc.id}`).toBeDefined();
        expect(item).toMatchObject({ ok: false, severity: 'warning' });
        expect(typeof item!.detail).toBe('string');
        expect(item!.detail.length).toBeGreaterThan(0);
        expect(item!.detail.length).toBeLessThanOrEqual(MAX_SAFE_DETAIL_LEN);
      }

      expect(body.checks.find((c) => c.id === 'ext.symbol:error')!.detail).toContain('demo-sym');
      expect(body.checks.find((c) => c.id === 'ext.bigint:error')!.detail).toContain('123');
      const longItem = body.checks.find((c) => c.id === 'ext.long:error')!;
      expect(longItem.detail).toContain('[REDACTED]');
      expect(longItem.detail.endsWith('...')).toBe(true);
    });
  });

  it('redacts sensitive URL params, fragments, credentials, headers, and tokens without erasing normal context', async () => {
    await withServer(async (ctx) => {
      const secrets = [
        'demoUserAlpha', 'demoPassBeta', 'tokDemoQuery001', 'accDemoQuery002', 'keyDemoQuery003',
        'pwdDemoQuery004', 'sigDemoQuery005', 'authDemoQuery006', 'ckDemoQuery007', 'fragDemoHash008',
        'bearerDemoTok009', 'ZGVtbzpmYWtlMDEw', 'authHdrDemoVal011', 'hf_DemoFakePlaceholder000011112222',
        'cpHealthSecret012', 'demoLeadUser', 'demoLeadPass', 'demoLeadP',
      ];
      const urlErrors: readonly [string, string][] = [
        ['ext.st-url1', 'sync failed https://demoUserAlpha:demoPassBeta@files.example.invalid/path?token=tokDemoQuery001&access_token=accDemoQuery002#token=fragDemoHash008'],
        ['ext.st-url2', 'fetch https://cdn.example.invalid/a?api_key=keyDemoQuery003'],
        ['ext.st-url3', 'fetch https://cdn.example.invalid/b?password=pwdDemoQuery004'],
        ['ext.st-url4', 'fetch https://cdn.example.invalid/c?sig=sigDemoQuery005'],
        ['ext.st-url5', 'fetch https://cdn.example.invalid/d?auth=authDemoQuery006'],
        ['ext.st-url6', 'fetch https://cdn.example.invalid/e?cookie=ckDemoQuery007'],
        ['ext.st-lead-pad', `${' '.repeat(4080)}https://demoLeadUser:demoLeadPass@lead.example.invalid/x`],
        ['ext.st-hf', 'hub auth failed hf_DemoFakePlaceholder000011112222 on download'],
        ['ext.st-normal', 'storage cache offline'],
      ];
      for (const [id, msg] of urlErrors) {
        ctx.registry.registerStorageProvider(mkStorage(id, async () => { throw new Error(msg); }));
      }
      ctx.registry.registerWorkflowPort(mkWorkflow('ext.wf-hdr', async () => {
        throw new Error('gateway 401 Bearer bearerDemoTok009 Basic ZGVtbzpmYWtlMDEw Authorization: Token authHdrDemoVal011');
      }));
      ctx.registry.registerComputeProvider(mkCompute('ext.cp-detail', async () => ({
        ok: false,
        checks: [
          { id: 'probe', label: 'Probe', ok: false, detail: 'storage cache offline at https://status.example.invalid/health' },
          { id: 'tok', label: 'Tok', ok: false, detail: 'upstream denied ?token=cpHealthSecret012' },
        ],
      })));

      const res = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(res.statusCode).toBe(200);
      for (const secret of secrets) {
        expect(res.body, `secret leaked: ${secret}`).not.toContain(secret);
      }

      const body = res.json() as DiagnosticsResponse;
      expect(body.ok).toBe(false);
      const url1 = body.checks.find((c) => c.id === 'ext.st-url1:error')!.detail;
      expect(url1).toContain('files.example.invalid/path');
      expect(url1).toContain('[REDACTED]');
      expect(body.checks.find((c) => c.id === 'ext.st-normal:error')!.detail).toBe('storage cache offline');
      expect(body.checks.find((c) => c.id === 'ext.st-hf:error')!.detail).toContain('[REDACTED]');
      expect(body.checks.find((c) => c.id === 'ext.st-lead-pad:error')!.detail).toContain('lead.example.invalid/x');
      expect(body.checks.find((c) => c.id === 'ext.cp-detail:probe')!.detail).toBe(
        'storage cache offline at https://status.example.invalid/health',
      );
      expect(body.checks.find((c) => c.id === 'ext.cp-detail:tok')!.detail).toContain('[REDACTED]');
    });
  });

  it('isolates healthy summaries from failing providers and thrown registry.collectDiagnostics()', async () => {
    await withServer(async (ctx) => {
      ctx.registry.registerComputeProvider(mkCompute('ext.cp-ok', async () => ({
        ok: true,
        checks: [{ id: 'alive', label: 'Compute Alive', ok: true, detail: 'gpu ready' }],
      })));
      ctx.registry.registerComputeProvider(mkCompute('ext.cp-bad', async () => {
        throw new Error('compute down ?token=tokComputeDemo77');
      }));
      ctx.registry.registerStorageProvider(mkStorage('ext.st-ok', async () => [
        { key: 'm1', repoOrUrl: 'demo/a', sizeBytes: 1, location: '/c', updatedAt: 1 },
        { key: 'm2', repoOrUrl: 'demo/b', sizeBytes: 1, location: '/c', updatedAt: 1 },
      ]));
      ctx.registry.registerStorageProvider(mkStorage('ext.st-bad', async () => Promise.reject(Object.create(null))));
      ctx.registry.registerWorkflowPort(mkWorkflow('ext.wf-ok', async () => [
        { id: 'q1', title: 'Job 1', status: 'running', createdAt: 1 },
        { id: 'q2', title: 'Job 2', status: 'queued', createdAt: 2 },
      ]));
      ctx.registry.registerWorkflowPort(mkWorkflow('ext.wf-bad', async () => Promise.reject(new Error('queue offline ?api_key=keyWfDemo88'))));

      for (const mode of ['sync-throw', 'async-reject'] as const) {
        vi.restoreAllMocks();
        vi.spyOn(ctx.registry, 'collectDiagnostics').mockImplementation(() => {
          if (mode === 'sync-throw') throw Object.create(null);
          return Promise.reject(new Error('diag bus failed ?token=tokDiagDemo99'));
        });

        const res = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
        expect(res.statusCode).toBe(200);
        for (const leaked of ['tokComputeDemo77', 'keyWfDemo88', 'tokDiagDemo99']) {
          expect(res.body).not.toContain(leaked);
        }
        const body = res.json() as DiagnosticsResponse;
        expect(body.ok).toBe(false);
        expect(body.checks.find((c) => c.id === 'ext.cp-ok:alive')).toMatchObject({ ok: true, severity: 'ok', detail: 'gpu ready' });
        expect(body.checks.find((c) => c.id === 'ext.cp-bad:error')).toMatchObject({ ok: false, severity: 'warning' });
        expect(body.checks.find((c) => c.id === 'ext.st-bad:error')).toMatchObject({ ok: false, severity: 'warning' });
        expect(body.checks.find((c) => c.id === 'ext.wf-bad:error')).toMatchObject({ ok: false, severity: 'warning' });
        expect(body.checks.find((c) => c.id === 'storage:summary')).toMatchObject({ ok: true, severity: 'ok', detail: expect.stringContaining('2') });
        expect(body.checks.find((c) => c.id === 'automation:summary')).toMatchObject({ ok: true, severity: 'ok', detail: expect.stringContaining('2') });
        expect(body.checks.some((c) => !c.ok && c.severity === 'warning' && c.id.includes('diagnostic'))).toBe(true);
      }
    });
  });

  it('keeps coreDiscoveryRoutes.ts type-only imports and native Node load compatible', () => {
    const src = fs.readFileSync(DISCOVERY_ROUTE_FILE, 'utf8');
    expect(src.startsWith('\uFEFF')).toBe(false);
    expect(src.includes('\r')).toBe(false);
    expect(src.endsWith('\n')).toBe(true);

    const importLines = src.split('\n').filter((line) => /^\s*import\b/.test(line));
    expect(importLines.length).toBeGreaterThan(0);
    for (const line of importLines) {
      expect(line, `non-type import found: ${line}`).toMatch(/^\s*import\s+type\b/);
    }
    expect(src).not.toMatch(/\bimport\s*\(/);
    expect(src).not.toMatch(/\brequire\s*\(/);
    expect(src).not.toMatch(/\benum\s+[A-Za-z_]/);
    expect(src).not.toMatch(/\bnamespace\s+[A-Za-z_]/);

    const url = pathToFileURL(DISCOVERY_ROUTE_FILE).href;
    const probe = [
      `const m = await import(${JSON.stringify(url)});`,
      `if (typeof m.registerCoreDiscoveryRoutes !== 'function') process.exit(2);`,
      `if (typeof m.formatErrorDetail !== 'function') process.exit(3);`,
      `const s = m.formatErrorDetail(Object.create(null));`,
      `if (typeof s !== 'string' || s.length === 0) process.exit(4);`,
      `if (m.formatErrorDetail('https://example.invalid/x?token=tokNodeDemo001').includes('tokNodeDemo001')) process.exit(5);`,
      `console.log('NATIVE_NODE_OK');`,
    ].join(' ');
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' });
    expect(stdout.trim()).toBe('NATIVE_NODE_OK');
  });
});
