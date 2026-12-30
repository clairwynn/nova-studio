import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PluginManifestSchema,
  type ComputeProvider,
  type ComputeSession,
  type Disposable,
  type ModelAssetSource,
  type PluginContext,
  type PluginHttpRequest,
  type PluginManifest,
  type PluginRouteDefinition,
} from '@stelaxis/plugin-sdk';
import { writeCacheEntryAtomic } from '../src/cacheIndex.js';
import { registerCatalogRoutes } from '../src/catalogRoutes.js';
import { buildRemoteDownloadScript } from '../src/downloadScript.js';
import { PYTHON_REPO_DOWNLOAD } from '../src/pythonRepoDownload.js';
import { resolveManageableCacheRoot } from '../src/runtimeContext.js';
import serverPlugin from '../src/server.js';
import { checkSourceAccess, resolveModelAssetSource } from '../src/sources.js';
import { DEFAULT_REMOTE_CACHE_DIR, HF_MIRROR_ENDPOINT, type FetchLike, type ListedModelSource } from '../src/types.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDirs: string[] = [];
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const makeTmp = (prefix = 'sx-doc10-') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
const makeSafetensors = (label: string): Buffer => {
  const hdr = Buffer.from(JSON.stringify({ 'w.weight': { dtype: 'BF16', shape: [2], data_offsets: [0, 4] } }));
  const prefix = Buffer.alloc(8); prefix.writeBigUInt64LE(BigInt(hdr.length));
  return Buffer.concat([prefix, hdr, Buffer.from(label.padEnd(4, '0').slice(0, 4))]);
};

function runWorker(opts: {
  plans: ReturnType<typeof resolveModelAssetSource>[]; cwd: string; cacheDir?: string;
  secrets?: Record<string, string>; forceRefresh?: boolean; pyHeader: string;
}) {
  const modelsDir = path.join(opts.cwd, 'models'); fs.mkdirSync(modelsDir, { recursive: true });
  const built = buildRemoteDownloadScript({
    taskId: 'doc10_run_01', plans: opts.plans, remoteTargetDir: '/content/models', concurrency: 1,
    remoteCacheEnabled: Boolean(opts.cacheDir), remoteCacheDir: opts.cacheDir ? '/content/cache' : undefined,
    remoteCacheWriteBack: Boolean(opts.cacheDir), forceRefresh: opts.forceRefresh,
  });
  const b64 = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(built.script)![1]!;
  const tasksJson = Buffer.from(b64, 'base64').toString('utf8').replaceAll('/content/models', modelsDir.replaceAll('\\', '/'));
  const pyBody = /python3 - <<'__STELAXIS_PY_EOF__'\n([\s\S]*?)\n__STELAXIS_PY_EOF__/.exec(built.script)![1]!;
  const secretFile = path.join(opts.cwd, 'secrets.json');
  if (opts.secrets) fs.writeFileSync(secretFile, JSON.stringify(opts.secrets), 'utf8');
  const code = `import sys\ndef _no_net(ev,_a):\n    if ev in ("socket.connect","socket.getaddrinfo"): raise AssertionError("live network forbidden")\nsys.addaudithook(_no_net)\n${opts.pyHeader}\n${pyBody}`;
  const partsRoot = path.join(opts.cwd, 'parts'); fs.mkdirSync(partsRoot, { recursive: true });
  return spawnSync('python', ['-I', '-B', '-X', 'utf8', '-'], {
    cwd: opts.cwd, input: code, encoding: 'utf8', windowsHide: true, timeout: 20_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: opts.cwd, TEMP: opts.cwd, TMP: opts.cwd,
      STELAXIS_DL_TASK_ID: 'doc10_run_01', STELAXIS_DL_TASKS_B64: Buffer.from(tasksJson, 'utf8').toString('base64'),
      STELAXIS_DL_CONCURRENCY: '1', STELAXIS_DL_PARTS_ROOT: partsRoot, STELAXIS_DL_SECRET_FILE: secretFile,
      STELAXIS_DL_ARIA_CONF: path.join(opts.cwd, 'aria.conf'),
      STELAXIS_DL_CACHE_ENABLED: opts.cacheDir ? '1' : '0',
      STELAXIS_DL_CACHE_DIR: opts.cacheDir ?? '', STELAXIS_DL_CACHE_WRITEBACK: opts.cacheDir ? '1' : '0',
    },
  });
}

afterEach(() => {
  serverPlugin.deactivate?.();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 3 });
});

describe('Doc 10 & Doc 11 §3 #4 cloud model selection and transfer regressions', () => {
  it('keeps public HF tasks on hf-mirror even when global HF_TOKEN is present alongside a gated HF task', () => {
    const cwd = makeTmp(), pubBytes = makeSafetensors('pub1'), privBytes = makeSafetensors('prv2');
    const pubPlan = resolveModelAssetSource(
      { role: 'vae', sourceType: 'huggingface', repoOrUrl: 'org/public-repo', revision: 'main', filename: 'vae.safetensors', targetSubdir: '', requiresAuth: false },
      { hfEndpoint: HF_MIRROR_ENDPOINT, preferMirror: true },
    );
    const privPlan = resolveModelAssetSource(
      { role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'org/gated-repo', revision: 'main', filename: 'base.safetensors', targetSubdir: '', requiresAuth: true },
      { hfEndpoint: HF_MIRROR_ENDPOINT, preferMirror: true },
    );
    const pyHeader = `
import atexit, base64 as _b64, io, os, urllib.request
seen = []
payloads = {"vae.safetensors": ${JSON.stringify(pubBytes.toString('base64'))}, "base.safetensors": ${JSON.stringify(privBytes.toString('base64'))}}
def _fake_open(req, timeout=60):
    seen.append((req.full_url, req.get_header("Authorization"), os.environ.get("HF_ENDPOINT")))
    raw = _b64.b64decode(payloads[req.full_url.rsplit("/", 1)[-1]])
    res = io.BytesIO(raw); res.headers = {"Content-Length": str(len(raw)), "Content-Type": "application/octet-stream", "ETag": '"v1"'}
    return res
urllib.request.urlopen = _fake_open
atexit.register(lambda: print("SEEN:" + str(seen)))
`;
    const res = runWorker({ plans: [pubPlan, privPlan], cwd, secrets: { HF_TOKEN: 'hf_fixture_tok' }, pyHeader });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("'https://hf-mirror.com/org/public-repo/resolve/main/vae.safetensors', None, 'https://hf-mirror.com'");
    expect(res.stdout).toContain("'https://huggingface.co/org/gated-repo/resolve/main/base.safetensors', 'Bearer hf_fixture_tok'");
  }, 30_000);

  it('rejects HTTP 200 HTML poisoning before publish and never writes it into cache', () => {
    for (const mime of ['text/html; charset=utf-8', 'application/octet-stream']) {
      const cwd = makeTmp(), cacheDir = path.join(cwd, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
      const plan = resolveModelAssetSource({ role: 'lora_base', sourceType: 'civitai', repoOrUrl: 'civitai:4242', revision: 'main', targetSubdir: '', requiresAuth: false });
      const pyHeader = `import io, urllib.request
def _html_open(req, timeout=60):
    raw = b"<!DOCTYPE html><html><body>sign in</body></html>"
    res = io.BytesIO(raw); res.headers = {"Content-Length": str(len(raw)), "Content-Type": ${JSON.stringify(mime)}}
    return res
urllib.request.urlopen = _html_open`;
      const res = runWorker({ plans: [plan], cwd, cacheDir, pyHeader });
      expect(res.status).not.toBe(0);
      expect(fs.existsSync(path.join(cwd, 'models', 'civitai-4242.safetensors'))).toBe(false);
      expect(fs.existsSync(path.join(cacheDir, 'models'))).toBe(false);
    }
  }, 30_000);

  it('refreshes mutable main cache on commit change (via 302 + HEAD 405 fallback), new expectedSha256, and forceRefresh', () => {
    const cwd = makeTmp(), cacheDir = path.join(cwd, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
    const v1 = makeSafetensors('ver1'), v2 = makeSafetensors('ver2'), v3 = makeSafetensors('ver3');
    const makeHeader = (body: Buffer, commit: string) => `
import atexit, base64 as _b64, io, urllib.error, urllib.request
DATA = _b64.b64decode(${JSON.stringify(body.toString('base64'))}); COMMIT = ${JSON.stringify(commit)}; FETCHES = [0]
def _open(req, timeout=60):
    if req.get_method() == "HEAD": raise urllib.error.HTTPError(req.full_url, 405, "Method Not Allowed", {}, io.BytesIO(b""))
    if req.get_header("Range") == "bytes=0-0":
        hops = getattr(req, "_hop_headers", None)
        if isinstance(hops, list): hops.append(("hf-mirror.com", {"X-Repo-Commit": COMMIT}))
        res = io.BytesIO(DATA[:1]); res.headers = {"Content-Range": f"bytes 0-0/{len(DATA)}", "Content-Length": "1", "Content-Type": "application/octet-stream"}
        return res
    FETCHES[0] += 1
    res = io.BytesIO(DATA); res.headers = {"Content-Length": str(len(DATA)), "Content-Type": "application/octet-stream", "X-Repo-Commit": COMMIT}
    return res
urllib.request.urlopen = _open
atexit.register(lambda: print("FETCHES:" + str(FETCHES[0])))
`;
    const baseAsset: ModelAssetSource = { role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'org/mutable', revision: 'main', filename: 'model.safetensors', targetSubdir: '', requiresAuth: false };
    const plan = resolveModelAssetSource(baseAsset, { hfEndpoint: HF_MIRROR_ENDPOINT, preferMirror: true });
    const target = path.join(cwd, 'models', 'model.safetensors');

    const r1 = runWorker({ plans: [plan], cwd, cacheDir, pyHeader: makeHeader(v1, 'a'.repeat(40)) });
    expect(r1.status, r1.stderr).toBe(0); expect(r1.stdout).toContain('FETCHES:1'); expect(fs.readFileSync(target).equals(v1)).toBe(true);
    fs.rmSync(target);
    const r2 = runWorker({ plans: [plan], cwd, cacheDir, pyHeader: makeHeader(v1, 'a'.repeat(40)) });
    expect(r2.status, r2.stderr).toBe(0); expect(r2.stdout).toContain('FETCHES:0'); expect(r2.stdout).toContain('"cacheHit": true');
    fs.rmSync(target);
    const r3 = runWorker({ plans: [plan], cwd, cacheDir, pyHeader: makeHeader(v2, 'b'.repeat(40)) });
    expect(r3.status, r3.stderr).toBe(0); expect(r3.stdout).toContain('FETCHES:1'); expect(fs.readFileSync(target).equals(v2)).toBe(true);
    const pinnedPlan = resolveModelAssetSource({ ...baseAsset, sha256: sha256(v3) }, { hfEndpoint: HF_MIRROR_ENDPOINT, preferMirror: true });
    const r4 = runWorker({ plans: [pinnedPlan], cwd, cacheDir, pyHeader: makeHeader(v3, 'b'.repeat(40)) });
    expect(r4.status, r4.stderr).toBe(0); expect(r4.stdout).toContain('FETCHES:1'); expect(fs.readFileSync(target).equals(v3)).toBe(true);
    const r5 = runWorker({ plans: [pinnedPlan], cwd, cacheDir, forceRefresh: true, pyHeader: makeHeader(v3, 'b'.repeat(40)) });
    expect(r5.status, r5.stderr).toBe(0); expect(r5.stdout).toContain('FETCHES:1');
  }, 45_000);

  it('guards Civitai query filenames, sourceProbe 204/ETag carry, hf_transfer fallback, and 64 MiB Range header cap', async () => {
    const bare = resolveModelAssetSource({ role: 'lora_base', sourceType: 'civitai', repoOrUrl: 'civitai:22', revision: 'main', targetSubdir: '', requiresAuth: false });
    const f1 = resolveModelAssetSource({ role: 'lora_base', sourceType: 'civitai', repoOrUrl: 'https://civitai.com/api/download/models/22?fileId=31', revision: 'main', targetSubdir: '', requiresAuth: false });
    const f2 = resolveModelAssetSource({ role: 'lora_base', sourceType: 'civitai', repoOrUrl: 'https://civitai.com/api/download/models/22?fileId=32', revision: 'main', targetSubdir: '', requiresAuth: false });
    expect(bare.targetRelPath).toBe('civitai-22.safetensors');
    expect(f1.targetRelPath).not.toBe(f2.targetRelPath);
    expect(f1.targetRelPath).toMatch(/^civitai-22-[0-9a-f]{8}\.safetensors$/);

    expect((await checkSourceAccess({ sourceType: 'direct_url', repoOrUrl: 'https://cdn.example.test/m.bin', fetchImpl: async () => new Response(null, { status: 204 }) })).ok).toBe(false);
    let hops = 0;
    const carried = await checkSourceAccess({
      sourceType: 'huggingface', repoOrUrl: 'org/repo', filename: 'a.bin',
      fetchImpl: async () => ++hops === 1
        ? new Response(null, { status: 302, headers: { location: 'https://cdn.example.test/blob', 'x-linked-etag': 'W/"weak"', etag: '"strong-hop"' } })
        : new Response(null, { status: 200, headers: { 'content-length': '64' } }),
    });
    expect(carried).toMatchObject({ ok: true, metadata: { etag: '"strong-hop"', contentLength: 64 } });

    const hfPy = `import importlib.util, sys, types, time, concurrent.futures
${PYTHON_REPO_DOWNLOAD.join('\n')}
conc = 2; m = types.ModuleType("huggingface_hub"); c = types.SimpleNamespace(HF_HUB_ENABLE_HF_TRANSFER=False); m.constants = c; calls = []
def snap(**kw):
    calls.append(c.HF_HUB_ENABLE_HF_TRANSFER)
    if c.HF_HUB_ENABLE_HF_TRANSFER: raise RuntimeError("Error while downloading using hf-transfer: rust failure")
    return "fallback-ok"
m.snapshot_download = snap; sys.modules["huggingface_hub"] = m; importlib.util.find_spec = lambda name: object() if name == "hf_transfer" else None
assert hf_snapshot({"hfRepoId": "o/r", "revision": "main", "hfEndpoint": "https://huggingface.co"}, "/tmp/p", None) == "fallback-ok"
assert calls == [True, False] and c.HF_HUB_ENABLE_HF_TRANSFER is False
def deny(**kw): e = RuntimeError("denied"); e.response = types.SimpleNamespace(status_code=403); raise e
m.snapshot_download = deny; calls.clear()
try: hf_snapshot({"hfRepoId": "o/r", "revision": "main", "hfEndpoint": "https://huggingface.co"}, "/tmp/p", "tok")
except RuntimeError: pass
else: raise AssertionError("403 must not fall back")`;
    const pyRes = spawnSync('python', ['-I', '-B', '-X', 'utf8', '-'], { input: hfPy, encoding: 'utf8', windowsHide: true });
    expect(pyRes.status, pyRes.stderr).toBe(0);

    const routes = new Map<string, PluginRouteDefinition>();
    const ctx = {
      registerRoute: (r: PluginRouteDefinition) => routes.set(r.path, r), events: {}, subscriptions: [],
      settings: { get: (_: string, fb: unknown) => fb, getCore: (_: string, fb: unknown) => fb },
    } as unknown as PluginContext;
    const hdr = Buffer.from(JSON.stringify({ 'blocks.0.lora_A.weight': { dtype: 'F8_E4M3', shape: [4], data_offsets: [0, 4] } }));
    const okLen = Buffer.alloc(8); okLen.writeBigUInt64LE(BigInt(hdr.length));
    const hugeLen = Buffer.alloc(8); hugeLen.writeBigUInt64LE(BigInt(64 * 1024 * 1024 + 1));
    const commit = 'e'.repeat(40);
    const fetcher: FetchLike = async (input, init) => {
      const u = new URL(input);
      if (u.pathname === '/api/models/org/lora') return new Response(JSON.stringify({ sha: commit }));
      if (u.pathname.endsWith('/refs')) return new Response(JSON.stringify({ branches: [{ name: 'main', targetCommit: commit }] }));
      if (u.pathname.includes('/tree/')) return new Response(JSON.stringify([
        { type: 'file', path: 'ok.safetensors', size: 8 + hdr.length + 4 }, { type: 'file', path: 'huge.safetensors', size: 128 * 1024 * 1024 },
      ]));
      if (u.pathname.endsWith('huge.safetensors')) return new Response(hugeLen, { status: 206, headers: { 'content-range': `bytes 0-7/${128 * 1024 * 1024}` } });
      return new Headers(init?.headers).get('Range') === 'bytes=0-7'
        ? new Response(okLen, { status: 206, headers: { 'content-range': `bytes 0-7/${8 + hdr.length + 4}`, etag: '"a"' } })
        : new Response(hdr, { status: 206, headers: { 'content-range': `bytes 8-${7 + hdr.length}/${8 + hdr.length + 4}`, etag: '"a"' } });
    };
    registerCatalogRoutes(ctx, fetcher);
    const callInspect = (filename: string) => routes.get('/catalog/inspect')!.handler({
      method: 'GET', path: '/catalog/inspect', params: {}, headers: {}, body: undefined,
      query: { source: 'hf', repo: 'org/lora', filename }, signal: new AbortController().signal,
    });
    expect((await callInspect('ok.safetensors')).body).toMatchObject({
      header: { architecture: 'adapter', precision: 'F8_E4M3', layers: 1, precisionBreakdown: [{ dtype: 'F8_E4M3', tensors: 1, bytes: 4 }] },
    });
    expect((await callInspect('huge.safetensors')).status).toBe(422);
  });

  it('exposes 4-state badges, ephemeral cache root without Drive leak, fileCount persistence, and controlled upload paths', async () => {
    const root = makeTmp(), localCache = path.join(root, 'local-cache'), localFile = path.join(root, 'ckpt.safetensors');
    fs.writeFileSync(localFile, makeSafetensors('loc1'));
    const asset: ModelAssetSource = { role: 'transformer', sourceType: 'huggingface', repoOrUrl: 'org/four', revision: 'main', filename: 'ckpt.safetensors', targetSubdir: '', requiresAuth: false };
    const written = await writeCacheEntryAtomic({ cacheRoot: localCache, keyInput: asset, mode: 'file', sourcePath: localFile });
    const manifest = PluginManifestSchema.parse(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8'))) as PluginManifest;
    const routes: PluginRouteDefinition[] = [], listeners = new Map<string, (() => void)[]>();
    const pluginSettings = new Map<string, unknown>([['cacheMode', 'ephemeral']]);
    const noop: Disposable = { dispose: () => {} };
    const sess: ComputeSession = { id: 's1', name: 'gpu1', providerId: 'mock.c', hardware: 'L4', status: 'running', driveMounted: true };
    let remoteItems: Record<string, unknown>[] = [];
    const compute: ComputeProvider = {
      id: 'mock.c', displayName: 'Mock',
      getOverview: async () => ({ providerId: 'mock.c', connected: true, sessionsFresh: true, canMutate: true, accounts: [], sessions: [sess], forwards: [] }),
      acquire: async () => { throw new Error('unused'); }, release: async () => {}, extend: async () => ({ ok: true }),
      exec: async (_s, script) => ({
        ok: true, exitCode: 0, stderr: '',
        stdout: script.includes('STELAXIS_TRANSFER') ? 'STELAXIS_TRANSFER:{"ready":true,"parts":{}}\n' : `STELAXIS_CACHE:${JSON.stringify({ mounted: true, items: remoteItems })}\n`,
      }),
      uploadFile: async () => {}, downloadFile: async () => {}, openPortForward: async () => { throw new Error('unused'); }, closePortForward: async () => {},
    };
    const fire = (type: string) => { for (const fn of listeners.get(type) ?? []) fn(); };
    const ctx: PluginContext = {
      pluginId: manifest.id, manifest, rootDir: PLUGIN_ROOT, dataDir: root, appDataRoot: root,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      events: { emit: (ev) => fire(ev.type), on: (type, fn) => { const list = listeners.get(type) ?? []; list.push(fn as () => void); listeners.set(type, list); return noop; } },
      settings: { getAll: () => Object.fromEntries(pluginSettings), get: <T = unknown>(k: string, fb?: T) => (pluginSettings.has(k) ? pluginSettings.get(k) as T : fb as T), set: (k, v) => { pluginSettings.set(k, v); }, getCore: <T = unknown>(_k: string, fb?: T) => fb as T },
      registry: {
        listResourceRefs: async () => [], registerComputeProvider: () => noop, getComputeProvider: () => compute, listComputeProviders: () => [compute],
        registerTrainingEngine: () => noop, getTrainingEngine: () => null, listTrainingEngines: () => [],
        registerDatasetProvider: () => noop, getDatasetProvider: () => null, listDatasetProviders: () => [],
        registerStorageProvider: () => noop, getStorageProvider: () => null, listStorageProviders: () => [],
        registerWorkflowPort: () => noop, getWorkflowPort: () => null, listWorkflowPorts: () => [],
      },
      runs: { createRun: () => { throw new Error('unused'); }, getRun: () => null, listRuns: () => [], updateRun: () => null, appendLog: () => { throw new Error('unused'); }, listLogs: () => [], acquireGlobalGrabLock: () => noop, registerReattachHandler: () => noop },
      subscriptions: [], registerRoute: (r) => { routes.push(r); return noop; }, registerInterval: () => noop, registerDiagnostic: () => noop,
    };
    const req = (o: Partial<PluginHttpRequest> = {}): PluginHttpRequest => ({ method: 'GET', path: '/', query: {}, params: {}, headers: {}, body: undefined, signal: new AbortController().signal, ...o });
    serverPlugin.activate(ctx);
    const route = (m: PluginRouteDefinition['method'], p: string) => routes.find((r) => r.method === m && r.path === p)!;

    expect(resolveManageableCacheRoot({
      cacheMode: 'ephemeral', hfEndpoint: 'https://huggingface.co', civitaiToken: '', modelscopeToken: '', downloadConcurrency: 4,
      remoteCacheEnabled: false, remoteCacheDir: DEFAULT_REMOTE_CACHE_DIR, remoteCacheWriteBack: false, localCacheVolumeDir: '', cloudArchiveRootDir: '', comfyLoraDir: '',
    }).cacheDir).toBe('/content/.stelaxis/model-cache');

    expect((await route('POST', '/sources').handler(req({ method: 'POST', body: { id: 'one', name: 'One', sourceType: 'huggingface', repoOrUrl: 'org/four', filename: 'ckpt.safetensors' } }))).status).toBe(201);
    const repoRes = await route('POST', '/sources').handler(req({ method: 'POST', body: { id: 'whole', name: 'Whole', role: 'repo', sourceType: 'huggingface', repoOrUrl: 'org/full', fileCount: 14, approxBytes: 1024 } }));
    expect(repoRes.status).toBe(201); expect((repoRes.body as { source: { fileCount: number } }).source.fileCount).toBe(14);

    expect(((await route('GET', '/sources').handler(req())).body as { sources: ListedModelSource[] }).sources.find((s) => s.id === 'one')?.place).toBe('仅云端链接');
    remoteItems = [{ key: written.cacheKey, name: 'ckpt.safetensors', source: 'org/four', sourceType: 'huggingface', revision: 'main', filename: 'ckpt.safetensors', mode: 'file', size: written.marker.bytes, updated: Date.now(), count: 1, valid: true }];
    fire('storage.cache.changed'); await route('GET', '/cache').handler(req({ query: { live: '1', refresh: '1' } }));
    expect(((await route('GET', '/sources').handler(req())).body as { sources: ListedModelSource[] }).sources.find((s) => s.id === 'one')?.place).toBe('会话临时盘');
    pluginSettings.set('cacheMode', 'remote_drive'); fire('settings.changed'); await route('GET', '/cache').handler(req({ query: { live: '1', refresh: '1' } }));
    expect(((await route('GET', '/sources').handler(req())).body as { sources: ListedModelSource[] }).sources.find((s) => s.id === 'one')?.place).toBe('云盘缓存');
    pluginSettings.set('cacheMode', 'local'); pluginSettings.set('localCacheVolumeDir', localCache); fire('settings.changed');
    expect(((await route('GET', '/sources').handler(req())).body as { sources: ListedModelSource[] }).sources.find((s) => s.id === 'one')?.place).toBe('本机缓存');

    expect((await route('POST', '/upload-to-session').handler(req({ method: 'POST', body: { sessionId: 's1', providerId: 'mock.c', localPath: localFile, remoteTargetPath: '/content/drive/MyDrive/ckpt.safetensors' } }))).status).toBe(409);
    expect((await route('POST', '/upload-to-session').handler(req({ method: 'POST', body: { sessionId: 's1', providerId: 'mock.c', localPath: localFile, remoteTargetPath: '/content/.stelaxis/parts/ckpt.safetensors' } }))).status).toBe(409);
    expect((await route('POST', '/upload-to-session').handler(req({ method: 'POST', body: { sessionId: 's1', providerId: 'mock.c', localPath: localFile, remoteTargetPath: '/root/.stelaxis/resume/ckpt.safetensors' } }))).status).toBe(200);
  });
});
