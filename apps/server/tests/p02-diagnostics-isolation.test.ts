import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreCapabilityRegistry } from '@stelaxis/core';
import type { ComputeProvider, PluginDiagnosticItem, StorageCloudProvider, WorkflowAutomationPort } from '@stelaxis/plugin-sdk';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

const HOST = { host: '127.0.0.1:8675' };
const MAX_SAFE_DETAIL_LEN = 243;
const VALID_SEVERITIES = new Set<string>(['ok', 'info', 'warning', 'error']);
const DEMO_SECRET = 'DEMO_ISO_SENTINEL_ALPHA_901';
const DEMO_SECRET_ALT = 'DEMO_ISO_SENTINEL_BETA_902';
const DEMO_HEADER_VAL = 'DEMO_ISO_HDR_GAMMA_903';
const DEMO_CUSTOM_AUTH = 'DEMO_ISO_AUTH_DELTA_904';
const DEMO_COOKIE_VAL = 'DEMO_ISO_COOKIE_EPS_905';
const DEMO_HF_VAL = 'DEMO_ISO_HF_ZETA_906';
const DEMO_ERR_NAME = 'DEMO_ISO_ERRNAME_ETA_907';
const ALL_SENTINELS = [DEMO_SECRET, DEMO_SECRET_ALT, DEMO_HEADER_VAL, DEMO_CUSTOM_AUTH, DEMO_COOKIE_VAL, DEMO_HF_VAL, DEMO_ERR_NAME] as const;
const LONG_PAD = 'a'.repeat(5000);
const tmpDirs: string[] = [];

interface DiagnosticsResponse { ok: boolean; checks: PluginDiagnosticItem[]; }
interface PayloadCase { key: string; structured: boolean; expectRedacted: boolean; buildReason: () => unknown; }

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

async function withServer(run: (ctx: StelaxisServerContext) => Promise<void>): Promise<void> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p02-diag-iso-'));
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

const makeStructuredSecretWithThrowingGetter = (): object => {
  const obj: Record<string, unknown> = { password: DEMO_SECRET_ALT };
  Object.defineProperty(obj, 'message', { enumerable: true, get() { throw new Error(`getter boom ${DEMO_SECRET}`); } });
  return obj;
};

const makeCustomNameError = (): Error => { const err = new Error(''); err.name = DEMO_ERR_NAME; return err; };

const makeCircularSecretObject = (): Record<string, unknown> => {
  const obj: Record<string, unknown> = { password: DEMO_SECRET, headers: { 'X-API-Key': DEMO_HEADER_VAL } };
  obj.self = obj;
  return obj;
};

const PAYLOAD_CASES: readonly PayloadCase[] = [
  { key: 'obj-pwd', structured: true, expectRedacted: false, buildReason: () => ({ password: DEMO_SECRET }) },
  { key: 'obj-pwd-long', structured: true, expectRedacted: false, buildReason: () => ({ password: `${DEMO_SECRET}${LONG_PAD}` }) },
  { key: 'obj-headers', structured: true, expectRedacted: false, buildReason: () => ({ headers: { 'X-API-Key': DEMO_HEADER_VAL, 'X-Custom-Auth': DEMO_CUSTOM_AUTH } }) },
  { key: 'obj-nested-auth', structured: true, expectRedacted: false, buildReason: () => ({ req: { headers: { authorization: `Bearer ${DEMO_SECRET_ALT}` } } }) },
  { key: 'obj-circular', structured: true, expectRedacted: false, buildReason: makeCircularSecretObject },
  { key: 'obj-throw-getter', structured: true, expectRedacted: false, buildReason: makeStructuredSecretWithThrowingGetter },
  { key: 'err-json-long', structured: false, expectRedacted: true, buildReason: () => new Error(`upstream payload {"password":"${DEMO_SECRET}${LONG_PAD}"}`) },
  { key: 'err-token-long', structured: false, expectRedacted: true, buildReason: () => new Error(`download failed ?token=${DEMO_SECRET_ALT}${LONG_PAD}`) },
  { key: 'err-cookie', structured: false, expectRedacted: true, buildReason: () => new Error(`Cookie: demo=${DEMO_COOKIE_VAL}`) },
  { key: 'err-hf-token', structured: false, expectRedacted: true, buildReason: () => new Error(`HF_TOKEN=${DEMO_HF_VAL}`) },
  { key: 'err-x-api-key', structured: false, expectRedacted: true, buildReason: () => new Error(`X-API-Key: ${DEMO_HEADER_VAL}`) },
  { key: 'err-custom-name', structured: false, expectRedacted: false, buildReason: makeCustomNameError },
];

const assertNoSentinels = (raw: string, label: string): void => {
  for (const s of ALL_SENTINELS) expect(raw, `${label} leaked ${s}`).not.toContain(s);
  expect(raw, `${label} leaked long padding`).not.toContain('a'.repeat(60));
};

const assertWarningShape = (item: PluginDiagnosticItem | undefined, expectedId: string): PluginDiagnosticItem => {
  expect(item, `missing warning ${expectedId}`).toBeDefined();
  expect(item).toMatchObject({ id: expectedId, ok: false, severity: 'warning' });
  expect(typeof item!.label).toBe('string');
  expect(item!.label.length).toBeGreaterThan(0);
  expect(typeof item!.detail).toBe('string');
  expect(item!.detail.length).toBeGreaterThan(0);
  expect(item!.detail.length).toBeLessThanOrEqual(MAX_SAFE_DETAIL_LEN);
  return item!;
};

const assertDiagnosticItemsShape = (items: readonly PluginDiagnosticItem[]): void => {
  for (const item of items) {
    expect(typeof item.id).toBe('string');
    expect(item.id.length).toBeGreaterThan(0);
    expect(typeof item.label).toBe('string');
    expect(typeof item.ok).toBe('boolean');
    expect(typeof item.detail).toBe('string');
    expect(item.detail.length).toBeLessThanOrEqual(MAX_SAFE_DETAIL_LEN);
    if (item.severity !== undefined) expect(VALID_SEVERITIES.has(item.severity)).toBe(true);
  }
};

describe('P02 structured diagnostic summaries and strict registry callback isolation', () => {
  it('blocks secret leakage for structured, nested, custom-header, and oversized exceptions across all 4 provider types', async () => {
    await withServer(async (ctx) => {
      const expectedChecks: { id: string; tc: PayloadCase }[] = [];
      PAYLOAD_CASES.forEach((tc, idx) => {
        const fail = (): never | Promise<never> => {
          const reason = tc.buildReason();
          if (idx % 2 === 0) throw reason;
          return Promise.reject(reason);
        };
        const [stId, wfId, cpId, regId] = [`iso.st-${tc.key}`, `iso.wf-${tc.key}`, `iso.cp-${tc.key}`, `iso.reg-${tc.key}`];
        ctx.registry.registerStorageProvider(mkStorage(stId, fail));
        ctx.registry.registerWorkflowPort(mkWorkflow(wfId, fail));
        ctx.registry.registerComputeProvider(mkCompute(cpId, fail));
        ctx.registry.registerDiagnostic(regId, fail);
        expectedChecks.push(
          { id: `${stId}:error`, tc },
          { id: `${wfId}:error`, tc },
          { id: `${cpId}:error`, tc },
          { id: `${regId}:diagnostic-error`, tc },
        );
      });

      const res = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(res.statusCode).toBe(200);
      assertNoSentinels(res.body, 'GET /api/core/diagnostics');

      const body = res.json() as DiagnosticsResponse;
      expect(Object.keys(body).sort()).toEqual(['checks', 'ok']);
      expect(body.ok).toBe(false);
      assertDiagnosticItemsShape(body.checks);
      for (const { id, tc } of expectedChecks) {
        const item = assertWarningShape(body.checks.find((c) => c.id === id), id);
        if (tc.structured) expect(item.detail, `${id} serialized object keys`).not.toMatch(/"(?:password|headers|X-API-Key|X-Custom-Auth|authorization)"/i);
        if (tc.expectRedacted) expect(item.detail, `${id} missing [REDACTED]`).toContain('[REDACTED]');
      }
    });
  });

  it('isolates per-callback sync/async failures directly in CoreCapabilityRegistry.collectDiagnostics()', async () => {
    const registry = new CoreCapabilityRegistry();
    registry.registerDiagnostic('fixture.good', () => [{ id: 'ok', label: 'Fixture Healthy', ok: true, severity: 'ok', detail: 'healthy' }]);
    registry.registerDiagnostic('fixture.good', async () => { throw Object.create(null); });
    registry.registerDiagnostic('fixture.good-async', async () => [{ id: 'fixture.good-async:ready', label: 'Async Healthy', ok: true, severity: 'ok', detail: 'async ready' }]);
    registry.registerDiagnostic('fixture.sync-null', () => { throw Object.create(null); });
    registry.registerDiagnostic('fixture.async-null', async () => Promise.reject(Object.create(null)));
    registry.registerDiagnostic('fixture.sync-secret', () => { throw new Error(`boom ?token=${DEMO_SECRET} Cookie: sid=${DEMO_COOKIE_VAL}`); });
    registry.registerDiagnostic('fixture.async-header', async () => Promise.reject({ headers: { 'X-API-Key': DEMO_HEADER_VAL, 'X-Custom-Auth': DEMO_CUSTOM_AUTH } }));
    registry.registerDiagnostic('fixture.normal-err', async () => { throw new Error('normal rejection'); });
    registry.registerDiagnostic('fixture.non-array', () => null as unknown as PluginDiagnosticItem[]);
    registry.registerDiagnostic('fixture.malformed', () => [
      null as unknown as PluginDiagnosticItem,
      42 as unknown as PluginDiagnosticItem,
      'bad-item' as unknown as PluginDiagnosticItem,
      { ok: true, detail: 'missing-meta' } as unknown as PluginDiagnosticItem,
      { id: 'valid-sibling', label: 'Valid Sibling', ok: true, severity: 'ok', detail: 'sibling ok' },
    ]);

    const items = await registry.collectDiagnostics();
    assertNoSentinels(JSON.stringify(items), 'registry.collectDiagnostics()');
    assertDiagnosticItemsShape(items);

    expect(items.find((c) => c.id === 'fixture.good:ok')).toEqual({ id: 'fixture.good:ok', label: 'Fixture Healthy', ok: true, severity: 'ok', detail: 'healthy' });
    expect(items.find((c) => c.id === 'fixture.good-async:ready')).toEqual({ id: 'fixture.good-async:ready', label: 'Async Healthy', ok: true, severity: 'ok', detail: 'async ready' });
    expect(items.find((c) => c.id === 'fixture.malformed:valid-sibling')).toEqual({ id: 'fixture.malformed:valid-sibling', label: 'Valid Sibling', ok: true, severity: 'ok', detail: 'sibling ok' });
    for (const id of [
      'fixture.good:diagnostic-error', 'fixture.sync-null:diagnostic-error', 'fixture.async-null:diagnostic-error',
      'fixture.sync-secret:diagnostic-error', 'fixture.async-header:diagnostic-error',
      'fixture.normal-err:diagnostic-error', 'fixture.non-array:diagnostic-error',
    ]) assertWarningShape(items.find((c) => c.id === id), id);

    expect(items.find((c) => c.id === 'fixture.sync-secret:diagnostic-error')!.detail).toContain('[REDACTED]');
    expect(items.find((c) => c.id === 'fixture.normal-err:diagnostic-error')!.detail).toContain('normal rejection');
    expect(items.some((c) => c.id.startsWith('fixture.malformed:') && c.detail === 'missing-meta')).toBe(true);
  });

  it('keeps healthy registry, storage, automation, and compute summaries intact over HTTP 200 alongside failures', async () => {
    await withServer(async (ctx) => {
      ctx.registry.registerDiagnostic('fixture.good', () => [{ id: 'ok', label: 'Fixture Healthy', ok: true, severity: 'ok', detail: 'healthy' }]);
      ctx.registry.registerDiagnostic('fixture.bad-sync', () => { throw Object.create(null); });
      ctx.registry.registerDiagnostic('fixture.bad-async', async () => Promise.reject(Object.create(null)));
      ctx.registry.registerDiagnostic('fixture.bad-secret', () => { throw new Error(`HF_TOKEN=${DEMO_HF_VAL} ?token=${DEMO_SECRET}`); });
      ctx.registry.registerDiagnostic('fixture.bad-hdr', async () => Promise.reject({ headers: { 'X-API-Key': DEMO_HEADER_VAL } }));
      ctx.registry.registerDiagnostic('fixture.bad-null', () => null as unknown as PluginDiagnosticItem[]);
      ctx.registry.registerDiagnostic('fixture.bad-shape', () => [
        null as unknown as PluginDiagnosticItem,
        { id: 'kept', label: 'Kept Check', ok: true, severity: 'ok', detail: 'kept ok' },
      ]);
      ctx.registry.registerStorageProvider(mkStorage('iso.st-good', async () => [
        { key: 'm1', repoOrUrl: 'demo/a', sizeBytes: 10, location: '/cache', updatedAt: 1 },
        { key: 'm2', repoOrUrl: 'demo/b', sizeBytes: 20, location: '/cache', updatedAt: 2 },
      ]));
      ctx.registry.registerStorageProvider(mkStorage('iso.st-bad', async () => Promise.reject({ password: `${DEMO_SECRET}${LONG_PAD}` })));
      ctx.registry.registerWorkflowPort(mkWorkflow('iso.wf-good', async () => [
        { id: 'q1', title: 'Run 1', status: 'running', createdAt: 1 },
        { id: 'q2', title: 'Run 2', status: 'queued', createdAt: 2 },
      ]));
      ctx.registry.registerWorkflowPort(mkWorkflow('iso.wf-bad', () => { throw { headers: { 'X-API-Key': DEMO_HEADER_VAL } }; }));
      ctx.registry.registerComputeProvider(mkCompute('iso.cp-good', async () => ({
        ok: true, checks: [{ id: 'alive', label: 'Compute Ready', ok: true, detail: 'gpu online' }],
      })));
      ctx.registry.registerComputeProvider(mkCompute('iso.cp-bad', async () => Promise.reject(new Error(`Cookie: s=${DEMO_COOKIE_VAL}`))));

      const res = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(res.statusCode).toBe(200);
      assertNoSentinels(res.body, 'combined GET /api/core/diagnostics');

      const body = res.json() as DiagnosticsResponse;
      expect(Object.keys(body).sort()).toEqual(['checks', 'ok']);
      expect(body.ok).toBe(false);
      assertDiagnosticItemsShape(body.checks);
      expect(body.checks.find((c) => c.id === 'fixture.good:ok')).toMatchObject({ ok: true, severity: 'ok', detail: 'healthy' });
      expect(body.checks.find((c) => c.id === 'fixture.bad-shape:kept')).toMatchObject({ ok: true, severity: 'ok', detail: 'kept ok' });
      expect(body.checks.find((c) => c.id === 'iso.cp-good:alive')).toMatchObject({ ok: true, severity: 'ok', detail: 'gpu online' });
      expect(body.checks.find((c) => c.id === 'storage:summary')).toMatchObject({ ok: true, severity: 'ok', detail: expect.stringContaining('2') });
      expect(body.checks.find((c) => c.id === 'automation:summary')).toMatchObject({ ok: true, severity: 'ok', detail: expect.stringContaining('2') });

      for (const warnId of [
        'fixture.bad-sync:diagnostic-error', 'fixture.bad-async:diagnostic-error',
        'fixture.bad-secret:diagnostic-error', 'fixture.bad-hdr:diagnostic-error',
        'fixture.bad-null:diagnostic-error', 'iso.st-bad:error', 'iso.wf-bad:error', 'iso.cp-bad:error',
      ]) assertWarningShape(body.checks.find((c) => c.id === warnId), warnId);
    });
  });
});
