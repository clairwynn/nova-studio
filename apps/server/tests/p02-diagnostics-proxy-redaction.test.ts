import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ComputeProvider, PluginDiagnosticItem, StorageCloudProvider, WorkflowAutomationPort } from '@stelaxis/plugin-sdk';
import { createStelaxisServer, type StelaxisServerContext } from '../src/app.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DISCOVERY_ROUTE_FILE = path.join(REPO_ROOT, 'apps', 'server', 'src', 'coreDiscoveryRoutes.ts');
const SERVER_PKG_FILE = path.join(REPO_ROOT, 'apps', 'server', 'package.json');
const HOST = { host: '127.0.0.1:8675' };
const MAX_SAFE_DETAIL_LEN = 240;
const PROXY_SCHEMES = ['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h'] as const;
const tmpDirs: string[] = [];

interface DiagnosticsResponse { ok: boolean; checks: PluginDiagnosticItem[]; }
interface VariantCase { key: string; rawDetail: string; secrets: readonly string[]; expectedParts: readonly string[]; expectRedacted: boolean; }

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

async function withServer(run: (ctx: StelaxisServerContext) => Promise<void>): Promise<void> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p02-diag-proxy-'));
  tmpDirs.push(rootDir);
  const ctx = await createStelaxisServer({ rootDir, dataDir: path.join(rootDir, 'data') });
  try { await ctx.plugins.discoverAndLoadAll(); await run(ctx); } finally { await ctx.close(); }
}

const mkCompute = (id: string, checkHealth: ComputeProvider['checkHealth']): ComputeProvider => ({
  id, displayName: `Compute ${id}`, checkHealth,
  getOverview: async () => ({ providerId: id, connected: true, canMutate: false, accounts: [], sessions: [], forwards: [] }),
  acquire: async () => { throw new Error('unused'); }, release: async () => {}, extend: async () => ({ ok: true }),
  exec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
  uploadFile: async () => {}, downloadFile: async () => {},
  openPortForward: async () => { throw new Error('unused'); }, closePortForward: async () => {},
});

const mkStorage = (id: string, listCachedModels: StorageCloudProvider['listCachedModels']): StorageCloudProvider => ({
  id, displayName: `Storage ${id}`, listCachedModels,
  ensureAssetsOnSession: async () => ({ ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 0 }),
  evictCacheEntry: async () => true, archiveArtifacts: async () => ({ ok: true, destinations: [] }),
  checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
});

const mkWorkflow = (id: string, listQueue: WorkflowAutomationPort['listQueue']): WorkflowAutomationPort => ({
  id, enqueue: async () => ({ queueId: `${id}-q1` }), listQueue,
});

const failWith = (msg: string, syncThrow: boolean): never | Promise<never> => {
  const err = new Error(msg);
  if (syncThrow) throw err;
  return Promise.reject(err);
};

const assertZeroLeaks = (raw: string, secrets: readonly string[], label: string): void => {
  for (const secret of secrets) expect(raw, `${label} leaked ${secret}`).not.toContain(secret);
};

const assertWarning = (item: PluginDiagnosticItem | undefined, expectedId: string): PluginDiagnosticItem => {
  expect(item, `missing warning check ${expectedId}`).toBeDefined();
  expect(item).toMatchObject({ id: expectedId, ok: false, severity: 'warning' });
  expect(typeof item!.detail).toBe('string');
  expect(item!.detail.length).toBeGreaterThan(0);
  expect(item!.detail.length).toBeLessThanOrEqual(MAX_SAFE_DETAIL_LEN);
  return item!;
};

const VARIANT_CASES: readonly VariantCase[] = [
  { key: 'user-only', rawDetail: 'WSL2 已通过自定义代理连通 Google（socks5://onlyUserDemo01@localhost:7890）', secrets: ['onlyUserDemo01'], expectedParts: ['socks5://[REDACTED]@localhost:7890）'], expectRedacted: true },
  { key: 'pct-encoded', rawDetail: '无法通过代理 socks5h://u%40xDemo02:p%2FsecretDemo03@localhost:7890 访问 Google', secrets: ['u%40xDemo02', 'p%2FsecretDemo03', 'xDemo02', 'secretDemo03'], expectedParts: ['socks5h://[REDACTED]@localhost:7890 访问 Google'], expectRedacted: true },
  { key: 'multi-at', rawDetail: '已自动桥接代理（socks4a://acctDemo04@corpDemo05:p@ssDemo06@localhost:7890）', secrets: ['acctDemo04', 'corpDemo05', 'p@ssDemo06', 'ssDemo06'], expectedParts: ['socks4a://[REDACTED]@localhost:7890）'], expectRedacted: true },
  { key: 'proxy-query', rawDetail: '检测到代理（socks5h://qUsrDemo07:qPwdDemo08@localhost:7890/gate?token=qTokDemo09%2Fv1&access%5Ftoken=qAccDemo10#sig=qSigDemo11）不可达', secrets: ['qUsrDemo07', 'qPwdDemo08', 'qTokDemo09', 'qAccDemo10', 'qSigDemo11'], expectedParts: ['socks5h://[REDACTED]@localhost:7890/gate', 'token=[REDACTED]', 'access%5Ftoken=[REDACTED]', 'sig=[REDACTED]', '）不可达'], expectRedacted: true },
  { key: 'query-only', rawDetail: '代理查询失败 http://proxy.example.invalid:7890/api?token=qPlainTok12&access%5Ftoken=qPlainAcc13 请重试', secrets: ['qPlainTok12', 'qPlainAcc13'], expectedParts: ['http://proxy.example.invalid:7890/api', 'token=[REDACTED]', 'access%5Ftoken=[REDACTED]', '请重试'], expectRedacted: true },
  { key: 'trunc-no-at', rawDetail: '代理截断（socks5h://truncUsrDemo14:truncPwdDemo15）不可达', secrets: ['truncUsrDemo14', 'truncPwdDemo15'], expectedParts: ['socks5h://[REDACTED]', '）不可达'], expectRedacted: true },
  { key: 'clean-http', rawDetail: '已自动复用本机系统代理（http://127.0.0.1:7890）', secrets: [], expectedParts: ['已自动复用本机系统代理（http://127.0.0.1:7890）'], expectRedacted: false },
  { key: 'clean-https', rawDetail: '健康检查 https://status.example.invalid/health 正常', secrets: [], expectedParts: ['健康检查 https://status.example.invalid/health 正常'], expectRedacted: false },
  { key: 'clean-socks', rawDetail: '已自动桥接代理（socks5h://localhost:7890 -> socks5://[::1]:7890）', secrets: [], expectedParts: ['已自动桥接代理（socks5h://localhost:7890 -> socks5://[::1]:7890）'], expectRedacted: false },
];

describe('P02 HTTP diagnostics proxy redaction and registry contract consistency', () => {
  it('redacts all 6 proxy schemes across 4 channels simultaneously while preserving healthy summaries', async () => {
    await withServer(async (ctx) => {
      const secrets: string[] = [];
      ctx.registry.registerDiagnostic('healthy', () => [{ id: 'ok', label: 'Healthy Baseline', ok: true, severity: 'ok', detail: 'ok' }]);
      ctx.registry.registerStorageProvider(mkStorage('px.st-ok', async () => [
        { key: 'm1', repoOrUrl: 'demo/a', sizeBytes: 10, location: '/cache', updatedAt: 1 },
        { key: 'm2', repoOrUrl: 'demo/b', sizeBytes: 20, location: '/cache', updatedAt: 2 },
      ]));
      ctx.registry.registerWorkflowPort(mkWorkflow('px.wf-ok', async () => [
        { id: 'q1', title: 'Job 1', status: 'running', createdAt: 1 },
        { id: 'q2', title: 'Job 2', status: 'queued', createdAt: 2 },
      ]));

      PROXY_SCHEMES.forEach((scheme, idx) => {
        const user = `demoUsr_${scheme}_${idx}`;
        const pass = `demoPwd_${scheme}_90${idx}`;
        const proxyUrl = `${scheme}://${user}:${pass}@localhost:7890`;
        const errMsg = `无法通过代理 ${proxyUrl} 访问 Google，请检查代理软件是否运行`;
        secrets.push(user, pass);

        ctx.registry.registerComputeProvider(mkCompute(`px.cp-ok-${scheme}`, async () => ({
          ok: true, checks: [{ id: 'network', label: 'Google 网络与代理桥接', ok: true, detail: `WSL2 已通过自定义代理连通 Google（${proxyUrl}）` }],
        })));
        ctx.registry.registerComputeProvider(mkCompute(`px.cp-err-${scheme}`, () => failWith(errMsg, idx % 2 === 0)));
        ctx.registry.registerDiagnostic(`px.reg-err-${scheme}`, () => failWith(errMsg, idx % 2 === 0));
        ctx.registry.registerDiagnostic(`px.reg-ret-${scheme}`, async () => [
          { id: 'proxy-info', label: `代理检查（${proxyUrl}）`, ok: true, severity: 'ok', detail: `已自动复用本机系统代理（${proxyUrl}）` },
        ]);
        ctx.registry.registerStorageProvider(mkStorage(`px.st-err-${scheme}`, () => failWith(`storage sync failed via ${proxyUrl}`, idx % 2 === 0)));
        ctx.registry.registerWorkflowPort(mkWorkflow(`px.wf-err-${scheme}`, () => failWith(`workflow queue failed via ${proxyUrl}`, idx % 2 === 1)));
      });

      const direct = await ctx.registry.collectDiagnostics();
      assertZeroLeaks(JSON.stringify(direct), secrets, 'registry.collectDiagnostics()');
      expect(direct.find((c) => c.id === 'healthy:ok')).toMatchObject({ ok: true, severity: 'ok', detail: 'ok' });

      const res = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(res.statusCode).toBe(200);
      assertZeroLeaks(res.body, secrets, 'GET /api/core/diagnostics');

      const body = res.json() as DiagnosticsResponse;
      expect(Object.keys(body).sort()).toEqual(['checks', 'ok']);
      expect(body.ok).toBe(false);
      expect(body.checks.find((c) => c.id === 'core')).toMatchObject({ ok: true, severity: 'ok' });
      expect(body.checks.find((c) => c.id === 'healthy:ok')).toMatchObject({ ok: true, severity: 'ok', detail: 'ok' });
      expect(body.checks.find((c) => c.id === 'storage:summary')).toMatchObject({ ok: true, severity: 'ok', detail: expect.stringContaining('2') });
      expect(body.checks.find((c) => c.id === 'automation:summary')).toMatchObject({ ok: true, severity: 'ok', detail: expect.stringContaining('2') });

      for (const scheme of PROXY_SCHEMES) {
        const safeUrl = `${scheme}://[REDACTED]@localhost:7890`;
        expect(body.checks.find((c) => c.id === `px.cp-ok-${scheme}:network`)).toMatchObject({
          ok: true, severity: 'ok', detail: `WSL2 已通过自定义代理连通 Google（${safeUrl}）`,
        });
        const cpErr = assertWarning(body.checks.find((c) => c.id === `px.cp-err-${scheme}:error`), `px.cp-err-${scheme}:error`);
        const regErrHttp = assertWarning(body.checks.find((c) => c.id === `px.reg-err-${scheme}:diagnostic-error`), `px.reg-err-${scheme}:diagnostic-error`);
        const regErrDirect = assertWarning(direct.find((c) => c.id === `px.reg-err-${scheme}:diagnostic-error`), `px.reg-err-${scheme}:diagnostic-error`);
        expect(cpErr.detail).toContain(safeUrl);
        expect(cpErr.detail).toContain('访问 Google');
        expect(regErrHttp.detail).toBe(regErrDirect.detail);
        expect(cpErr.detail).toBe(regErrDirect.detail);

        const regRetHttp = body.checks.find((c) => c.id === `px.reg-ret-${scheme}:proxy-info`);
        const regRetDirect = direct.find((c) => c.id === `px.reg-ret-${scheme}:proxy-info`);
        expect(regRetDirect).toMatchObject({ ok: true, severity: 'ok', detail: `已自动复用本机系统代理（${safeUrl}）` });
        expect(regRetHttp).toEqual(regRetDirect);
        expect(regRetHttp!.label).toContain(safeUrl);

        expect(assertWarning(body.checks.find((c) => c.id === `px.st-err-${scheme}:error`), `px.st-err-${scheme}:error`).detail).toContain(safeUrl);
        expect(assertWarning(body.checks.find((c) => c.id === `px.wf-err-${scheme}:error`), `px.wf-err-${scheme}:error`).detail).toContain(safeUrl);
      }
    });
  });

  it('redacts username-only, percent-encoded, multi-@, query-param, and truncated credentials while keeping clean URLs', async () => {
    await withServer(async (ctx) => {
      const secrets = VARIANT_CASES.flatMap((tc) => tc.secrets);
      for (const tc of VARIANT_CASES) {
        ctx.registry.registerComputeProvider(mkCompute(`var.cp-${tc.key}`, async () => ({
          ok: !tc.expectRedacted, checks: [{ id: 'check', label: tc.key, ok: !tc.expectRedacted, detail: tc.rawDetail }],
        })));
        ctx.registry.registerDiagnostic(`var.reg-${tc.key}`, () => {
          if (!tc.expectRedacted) return [{ id: 'clean', label: tc.key, ok: true, severity: 'ok', detail: tc.rawDetail }];
          throw new Error(tc.rawDetail);
        });
        ctx.registry.registerStorageProvider(mkStorage(`var.st-${tc.key}`, async () => { throw new Error(tc.rawDetail); }));
        ctx.registry.registerWorkflowPort(mkWorkflow(`var.wf-${tc.key}`, async () => { throw new Error(tc.rawDetail); }));
      }

      const direct = await ctx.registry.collectDiagnostics();
      assertZeroLeaks(JSON.stringify(direct), secrets, 'variant registry.collectDiagnostics()');
      const res = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(res.statusCode).toBe(200);
      assertZeroLeaks(res.body, secrets, 'variant GET /api/core/diagnostics');

      const body = res.json() as DiagnosticsResponse;
      expect(body.ok).toBe(false);
      for (const tc of VARIANT_CASES) {
        const regId = tc.expectRedacted ? `var.reg-${tc.key}:diagnostic-error` : `var.reg-${tc.key}:clean`;
        const regDirect = direct.find((c) => c.id === regId);
        const regHttp = body.checks.find((c) => c.id === regId);
        const cpHttp = body.checks.find((c) => c.id === `var.cp-${tc.key}:check`);
        const stHttp = assertWarning(body.checks.find((c) => c.id === `var.st-${tc.key}:error`), `var.st-${tc.key}:error`);
        const wfHttp = assertWarning(body.checks.find((c) => c.id === `var.wf-${tc.key}:error`), `var.wf-${tc.key}:error`);

        expect(regDirect, `missing direct item ${regId}`).toBeDefined();
        expect(regHttp).toEqual(regDirect);
        expect(cpHttp?.detail).toBe(regDirect!.detail);
        expect(stHttp.detail).toBe(regDirect!.detail);
        expect(wfHttp.detail).toBe(regDirect!.detail);

        for (const part of tc.expectedParts) expect(regHttp!.detail, `${tc.key} missing ${part}`).toContain(part);
        if (tc.expectRedacted) {
          assertWarning(regHttp, regId);
          expect(regHttp!.detail).toContain('[REDACTED]');
        } else {
          expect(regHttp).toMatchObject({ ok: true, severity: 'ok', detail: tc.rawDetail });
          expect(regHttp!.detail).not.toContain('[REDACTED]');
        }
      }
    });
  });

  it('returns HTTP 200 ok:true when all diagnostics are healthy and preserves native Node import() compatibility', async () => {
    await withServer(async (ctx) => {
      const secrets = ['okUsrDemo91', 'okPwdDemo92', 'okRegUsr93'];
      ctx.registry.registerComputeProvider(mkCompute('ok.cp', async () => ({
        ok: true,
        checks: [
          { id: 'proxy', label: 'Proxy', ok: true, detail: 'WSL2 已通过自定义代理连通 Google（socks5h://okUsrDemo91:okPwdDemo92@localhost:7890）' },
          { id: 'clean', label: 'Clean', ok: true, detail: '已自动复用本机系统代理（http://127.0.0.1:7890）' },
        ],
      })));
      ctx.registry.registerDiagnostic('healthy', () => [
        { id: 'ok', label: 'OK', ok: true, severity: 'ok', detail: 'ok' },
        { id: 'proxy', label: 'Proxy', ok: true, severity: 'ok', detail: '桥接正常（socks5://okRegUsr93@localhost:7890）' },
      ]);

      const direct = await ctx.registry.collectDiagnostics();
      const res = await ctx.app.inject({ method: 'GET', url: '/api/core/diagnostics', headers: HOST });
      expect(res.statusCode).toBe(200);
      assertZeroLeaks(JSON.stringify(direct), secrets, 'healthy direct');
      assertZeroLeaks(res.body, secrets, 'healthy HTTP');
      const body = res.json() as DiagnosticsResponse;
      expect(body.ok).toBe(true);
      expect(body.checks.find((c) => c.id === 'ok.cp:proxy')!.detail).toBe('WSL2 已通过自定义代理连通 Google（socks5h://[REDACTED]@localhost:7890）');
      expect(body.checks.find((c) => c.id === 'ok.cp:clean')!.detail).toBe('已自动复用本机系统代理（http://127.0.0.1:7890）');
      expect(body.checks.find((c) => c.id === 'healthy:proxy')).toEqual(direct.find((c) => c.id === 'healthy:proxy'));
    });

    const src = fs.readFileSync(DISCOVERY_ROUTE_FILE, 'utf8');
    expect(src.startsWith('\uFEFF')).toBe(false);
    expect(src.includes('\r')).toBe(false);
    expect(src.endsWith('\n')).toBe(true);
    expect(src.split('\n').length - 1).toBeLessThanOrEqual(300);
    for (const line of src.split('\n').filter((l) => /^\s*import\b/.test(l))) expect(line).toMatch(/^\s*import\s+type\b/);
    expect(src).not.toMatch(/\bimport\s*\(|\brequire\s*\(|\benum\s+[A-Za-z_]|\bnamespace\s+[A-Za-z_]/);

    const routeUrl = pathToFileURL(DISCOVERY_ROUTE_FILE).href;
    const pkgUrl = pathToFileURL(SERVER_PKG_FILE).href;
    const probe = [
      `import { createRequire } from 'node:module';`,
      `const { registerCoreDiscoveryRoutes, formatErrorDetail } = await import(${JSON.stringify(routeUrl)});`,
      `const app = createRequire(${JSON.stringify(pkgUrl)})('fastify')();`,
      `const schemes = ${JSON.stringify(PROXY_SCHEMES)}; const mark = 'DEMO_NATIVE_NODE_MARK_99';`,
      `const fakeRegistry = {`,
      `  listComputeProviders: () => schemes.map((s) => ({ id: 'cp.' + s, displayName: s, checkHealth: async () => ({ ok: true, checks: [{ id: 'net', label: 'net', ok: true, detail: '代理（' + s + '://u:' + mark + '@localhost:7890?token=' + mark + '）' }] }) })),`,
      `  collectDiagnostics: async () => [{ id: 'healthy:ok', label: 'OK', ok: true, detail: 'socks5h://localhost:7890' }],`,
      `  listDatasetProviders: () => [], listStorageProviders: () => [], listWorkflowPorts: () => [], listTrainingEngines: () => [],`,
      `};`,
      `registerCoreDiscoveryRoutes({ app, plugins: { listPlugins: () => [] }, registry: fakeRegistry });`,
      `try {`,
      `  const res = await app.inject('/api/core/diagnostics');`,
      `  if (res.statusCode !== 200 || res.body.includes(mark)) process.exit(2);`,
      `  if (!res.json().checks.some((c) => c.id === 'healthy:ok' && c.detail === 'socks5h://localhost:7890')) process.exit(3);`,
      `  for (const s of schemes) { const d = formatErrorDetail(new Error('fail ' + s + '://onlyUser_' + mark + '@localhost:7890')); if (d.includes(mark) || !d.includes(s + '://[REDACTED]@localhost:7890')) process.exit(4); }`,
      `  console.log('NATIVE_NODE_PROXY_OK');`,
      `} finally { await app.close(); }`,
    ].join('\n');
    expect(execFileSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' }).trim()).toBe('NATIVE_NODE_PROXY_OK');
  });
});
