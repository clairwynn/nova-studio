import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PluginManifestSchema,
  type ComputeOverview,
  type ComputeProvider,
  type ComputeSession,
  type Disposable,
  type ExecOptions,
  type ExecResult,
  type ModelAssetSource,
  type StelaxisEvent,
  type PluginContext,
  type PluginDiagnosticItem,
  type PluginHttpRequest,
  type PluginManifest,
  type PluginRouteDefinition,
  type StorageCloudProvider,
} from '@stelaxis/plugin-sdk';
import {
  ARCHIVE_MANIFEST_FILENAME,
  archiveArtifacts,
  sanitizeCloudSubdir,
  sanitizeJobName,
  type ArchiveArtifactDetailedResult,
} from '../src/artifactArchiver.js';
import {
  CACHE_COMPLETE_FILENAME,
  CACHE_INDEX_FILENAME,
  CACHE_MODELS_DIRNAME,
  CacheValidationError,
  computeModelCacheKey,
  evictCacheEntry,
  inspectCacheVolume,
  isCacheVolumeMounted,
  listCachedModels,
  normalizeModelCacheKeyInput,
  touchCacheHit,
  verifyCacheEntry,
  writeCacheEntryAtomic,
} from '../src/cacheIndex.js';
import { buildRemoteDownloadScript, executeRemoteDownload } from '../src/remoteDownloader.js';
import serverPlugin from '../src/server.js';
import { resolveModelAssetSource, SourceValidationError } from '../src/sources.js';
import {
  DEFAULT_REMOTE_CACHE_DIR,
  STORAGE_PLUGIN_ID,
  type CacheStatusResponse,
} from '../src/types.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDirs: string[] = [];

afterEach(() => {
  serverPlugin.deactivate?.();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTmp(prefix = 'stelaxis-p12-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeAsset(overrides: Partial<ModelAssetSource> = {}): ModelAssetSource {
  return {
    role: 'transformer',
    sourceType: 'direct_url',
    repoOrUrl: 'https://example.org/flux-dev.safetensors',
    revision: 'main',
    targetSubdir: '',
    requiresAuth: false,
    ...overrides,
  };
}

function makeSession(overrides: Partial<ComputeSession> = {}): ComputeSession {
  return {
    id: 'sess-p12-1',
    name: 'gpu-p12-box',
    providerId: 'mock.compute',
    hardware: 'L4',
    status: 'running',
    ...overrides,
  };
}

function makeFakeCompute(opts: {
  sessions?: ComputeSession[];
  execImpl?: (script: string, execOpts?: ExecOptions) => Promise<ExecResult>;
} = {}) {
  const execCalls: { script: string; opts?: ExecOptions }[] = [];
  const sessions = opts.sessions ?? [makeSession()];
  const provider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Mock Compute',
    getOverview: async (): Promise<ComputeOverview> => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      accounts: [],
      sessions,
      forwards: [],
    }),
    acquire: async () => { throw new Error('unused'); },
    release: async () => {},
    extend: async () => ({ ok: true }),
    exec: async (_session, script, execOpts) => {
      execCalls.push({ script, opts: execOpts });
      if (opts.execImpl) return opts.execImpl(script, execOpts);
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    uploadFile: async () => {},
    downloadFile: async () => {},
    openPortForward: async () => { throw new Error('unused'); },
    closePortForward: async () => {},
  };
  return { provider, execCalls };
}

function makeReq(overrides: Partial<PluginHttpRequest> = {}): PluginHttpRequest {
  return {
    method: 'GET',
    path: '/',
    query: {},
    params: {},
    body: undefined,
    headers: {},
    signal: new AbortController().signal,
    ...overrides,
  };
}

function createHarness(opts: {
  dataDir: string;
  pluginSettings?: Record<string, unknown>;
  coreSettings?: Record<string, unknown>;
  computeProviders?: ComputeProvider[];
}) {
  const manifest = PluginManifestSchema.parse(
    JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8')),
  ) as PluginManifest;
  const routes: PluginRouteDefinition[] = [];
  const diagnostics: (() => Promise<PluginDiagnosticItem[]> | PluginDiagnosticItem[])[] = [];
  const emitted: StelaxisEvent[] = [];
  const storageProviders = new Map<string, StorageCloudProvider>();
  const computeMap = new Map<string, ComputeProvider>((opts.computeProviders ?? []).map((p) => [p.id, p]));
  const pluginSettings = new Map<string, unknown>(Object.entries(opts.pluginSettings ?? {}));
  const coreSettings = new Map<string, unknown>(Object.entries(opts.coreSettings ?? {}));
  const noopDisp: Disposable = { dispose: () => {} };

  const ctx: PluginContext = {
    pluginId: manifest.id,
    manifest,
    rootDir: PLUGIN_ROOT,
    dataDir: opts.dataDir,
    appDataRoot: opts.dataDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    events: { emit: (ev) => emitted.push(ev), on: () => noopDisp },
    settings: {
      getAll: () => Object.fromEntries(pluginSettings.entries()),
      get: <T = unknown>(k: string, fb?: T) => (pluginSettings.has(k) ? (pluginSettings.get(k) as T) : (fb as T)),
      set: (k, v) => { pluginSettings.set(k, v); },
      getCore: <T = unknown>(k: string, fb?: T) => (coreSettings.has(k) ? (coreSettings.get(k) as T) : (fb as T)),
    },
    registry: {
      listResourceRefs:async()=>[],
      registerComputeProvider: (p) => { computeMap.set(p.id, p); return { dispose: () => { computeMap.delete(p.id); } }; },
      getComputeProvider: (id) => (id ? (computeMap.get(id) ?? null) : (Array.from(computeMap.values())[0] ?? null)),
      listComputeProviders: () => Array.from(computeMap.values()),
      registerTrainingEngine: () => noopDisp,
      getTrainingEngine: () => null,
      listTrainingEngines: () => [],
      registerDatasetProvider: () => noopDisp,
      getDatasetProvider: () => null,
      listDatasetProviders: () => [],
      registerStorageProvider: (p) => {
        storageProviders.set(p.id, p);
        return { dispose: () => { storageProviders.delete(p.id); } };
      },
      getStorageProvider: (id) => (id ? (storageProviders.get(id) ?? null) : (Array.from(storageProviders.values())[0] ?? null)),
      listStorageProviders: () => Array.from(storageProviders.values()),
      registerWorkflowPort: () => noopDisp,
      getWorkflowPort: () => null,
      listWorkflowPorts: () => [],
    },
    runs: {
      createRun: () => { throw new Error('unused'); },
      getRun: () => null,
      listRuns: () => [],
      updateRun: () => null,
      appendLog: () => { throw new Error('unused'); },
      listLogs: () => [],
      acquireGlobalGrabLock: () => noopDisp,
      registerReattachHandler: () => noopDisp,
    },
    subscriptions: [],
    registerRoute: (r) => {
      routes.push(r);
      return { dispose: () => { const i = routes.indexOf(r); if (i >= 0) routes.splice(i, 1); } };
    },
    registerInterval: () => noopDisp,
    registerDiagnostic: (fn) => {
      diagnostics.push(fn);
      return { dispose: () => { const i = diagnostics.indexOf(fn); if (i >= 0) diagnostics.splice(i, 1); } };
    },
  };

  const findRoute = (method: PluginRouteDefinition['method'], routePath: string) => {
    const found = routes.find((r) => r.method === method && r.path === routePath);
    if (!found) throw new Error(`Missing route ${method} ${routePath}`);
    return found;
  };

  return { ctx, manifest, routes, diagnostics, emitted, storageProviders, findRoute };
}

let cachedPythonBin: string | null | undefined;
function findPythonBin(): string | null {
  if (cachedPythonBin !== undefined) return cachedPythonBin;
  for (const bin of ['python3', 'python']) {
    const res = spawnSync(bin, ['-I', '-S', '-c', 'print(1)'], { encoding: 'utf8', timeout: 5000 });
    if (res.status === 0) {
      cachedPythonBin = bin;
      return bin;
    }
  }
  cachedPythonBin = null;
  return null;
}

function spawnPythonAsync(
  pyBin: string,
  cwd: string,
  input: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(pyBin, ['-I', '-S', '-'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => { if (!settled) child.kill(); }, 15_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(err); }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) { settled = true; resolve({ status: code, stdout, stderr }); }
    });
    child.stdin.end(input, 'utf8');
  });
}

function parseEnvVarFromScript(script: string, name: string): string | undefined {
  const sq = new RegExp(`\\b${name}='([^']*)'`).exec(script);
  if (sq) return sq[1]!;
  const dq = new RegExp(`\\b${name}="([^"]*)"`).exec(script);
  if (dq) return dq[1]!;
  const uq = new RegExp(`\\b${name}=([^\\s'"]+)`).exec(script);
  return uq ? uq[1]! : undefined;
}

function listTempLeftovers(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (
        entry.name.includes('.part.') ||
        entry.name.includes('.stage.') ||
        entry.name.includes('.bak.') ||
        entry.name.startsWith('.tmp.') ||
        entry.name.startsWith('.stale.') ||
        entry.name.startsWith('.stelaxis-archive-stage-') ||
        entry.name.endsWith('.aria2')
      ) {
        out.push(path.relative(rootDir, full).split(path.sep).join('/'));
        continue;
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(rootDir);
  return out;
}

interface RemoteCacheSandboxResult {
  result: Awaited<ReturnType<typeof executeRemoteDownload>>;
  stdout: string;
  stderr: string;
  modelsDir: string;
  cacheDir: string;
  urlopenCount: number;
  repoSnapCount: number;
  events: Extract<StelaxisEvent, { type: 'storage.download.progress' }>[];
  modelsLeftovers: string[];
  cacheLeftovers: string[];
}

async function runRemoteCacheSandbox(opts: {
  assets: ModelAssetSource[];
  remoteCacheEnabled?: boolean;
  remoteCacheWriteBack?: boolean;
  useRemoteCache?: boolean;
  remoteCacheDir?: string;
  localCacheDir: string;
  existingModelsDir?: string;
  pyHeader: string;
  taskId?: string;
}): Promise<RemoteCacheSandboxResult | null> {
  const pyBin = findPythonBin();
  if (!pyBin) return null;
  const cwd = makeTmp('stelaxis-p12-py-');
  const modelsDir = opts.existingModelsDir ?? path.join(cwd, 'models');
  fs.mkdirSync(modelsDir, { recursive: true });
  const remoteCacheDir = opts.remoteCacheDir ?? DEFAULT_REMOTE_CACHE_DIR;

  let lastStdout = '';
  let lastStderr = '';
  const events: Extract<StelaxisEvent, { type: 'storage.download.progress' }>[] = [];
  const fake = makeFakeCompute({
    execImpl: async (script, execOpts) => {
      const b64Match = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(script);
      const pyMatch = /python3 - <<'__STELAXIS_PY_EOF__'\n([\s\S]*?)\n__STELAXIS_PY_EOF__/.exec(script);
      expect(b64Match).not.toBeNull();
      expect(pyMatch).not.toBeNull();
      const decoded = Buffer.from(b64Match![1]!, 'base64')
        .toString('utf8')
        .replaceAll('/content/models', modelsDir.replaceAll('\\', '/'));
      const tasksB64 = Buffer.from(decoded, 'utf8').toString('base64');

      const cacheEnabledEnv = parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_ENABLED') ?? '0';
      const cacheWriteBackEnv = parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_WRITEBACK') ?? '0';
      const rawCacheDirEnv = parseEnvVarFromScript(script, 'STELAXIS_DL_CACHE_DIR') ?? '';
      const mappedCacheDir = rawCacheDirEnv === remoteCacheDir ? opts.localCacheDir : rawCacheDirEnv;

      const r = await spawnPythonAsync(pyBin, cwd, `import sys\ndef _offline(event,args):\n    if event in ("socket.connect","socket.getaddrinfo"): raise AssertionError("network blocked in local fixture")\nsys.addaudithook(_offline)\n${opts.pyHeader}\n${pyMatch![1]!}`, {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: cwd,
        TEMP: cwd,
        TMP: cwd,
        STELAXIS_DL_TASK_ID: opts.taskId ?? 'p12_box_01',
        STELAXIS_DL_TASKS_B64: tasksB64,
        STELAXIS_DL_CONCURRENCY: '1',
        STELAXIS_DL_PARTS_ROOT: path.join(cwd, 'parts'),
        STELAXIS_DL_SECRET_FILE: path.join(cwd, 'missing-secrets.json'),
        STELAXIS_DL_ARIA_CONF: path.join(cwd, 'aria.conf'),
        STELAXIS_DL_CACHE_ENABLED: cacheEnabledEnv,
        STELAXIS_DL_CACHE_DIR: mappedCacheDir,
        STELAXIS_DL_CACHE_WRITEBACK: cacheWriteBackEnv,
      });
      lastStdout = r.stdout;
      lastStderr = r.stderr;
      for (let i = 0; i < lastStdout.length; i += 23) {
        execOpts?.onOutput?.(lastStdout.slice(i, i + 23));
      }
      return { ok: r.status === 0, exitCode: r.status, stdout: lastStdout, stderr: lastStderr };
    },
  });

  const result = await executeRemoteDownload({
    computeProvider: fake.provider,
    taskId: opts.taskId ?? 'p12_box_01',
    remoteCacheEnabled: opts.remoteCacheEnabled,
    remoteCacheDir,
    remoteCacheWriteBack: opts.remoteCacheWriteBack,
    onEmitEvent: (ev) => events.push(ev),
    request: {
      session: makeSession(),
      assets: opts.assets,
      remoteTargetDir: '/content/models',
      useRemoteCache: opts.useRemoteCache,
    },
  });

  const urlopenCount = (lastStdout.match(/^__URLOPEN_CALL__ /gm) ?? []).length;
  const repoSnapCount = (lastStdout.match(/^__SNAP_CALL__ /gm) ?? []).length;
  return {
    result,
    stdout: lastStdout,
    stderr: lastStderr,
    modelsDir,
    cacheDir: opts.localCacheDir,
    urlopenCount,
    repoSnapCount,
    events,
    modelsLeftovers: listTempLeftovers(modelsDir),
    cacheLeftovers: listTempLeftovers(opts.localCacheDir),
  };
}

function makeFakeUrlopenHeader(payloadByKeyword: Record<string, string>, forbidNetwork = false): string {
  const tableJson = JSON.stringify(payloadByKeyword);
  return [
    'import io, json, shutil, sys, urllib.request',
    'shutil.which = lambda _x: None',
    `_PAYLOADS = json.loads(${JSON.stringify(tableJson)})`,
    'def _fake_urlopen(req, **kwargs):',
    '    url = req.full_url',
    '    print("__URLOPEN_CALL__ " + url, flush=True)',
    ...(forbidNetwork ? ['    raise AssertionError("cache hit must make 0 network requests: " + url)'] : []),
    '    chosen = b"default-model-weights"',
    '    for k, v in _PAYLOADS.items():',
    '        if k in url:',
    '            chosen = v.encode("utf-8")',
    '            break',
    '    stream = io.BytesIO(chosen)',
    '    stream.headers = {"Content-Length": str(len(chosen))}',
    '    return stream',
    'urllib.request.urlopen = _fake_urlopen',
    'sys.modules["huggingface_hub"] = None',
    'sys.modules["modelscope"] = None',
  ].join('\n');
}

function makeFakeRepoSnapHeader(repoFiles: Record<string, string>, forbidNetwork = false): string {
  const filesJson = JSON.stringify(repoFiles);
  return [
    'import json, os, shutil, sys, types, urllib.request',
    'shutil.which = lambda _x: None',
    'def _boom_url(req, **kwargs):',
    '    print("__URLOPEN_CALL__ " + req.full_url, flush=True)',
    '    raise AssertionError("repo mode must not call urlopen")',
    'urllib.request.urlopen = _boom_url',
    `_REPO_FILES = json.loads(${JSON.stringify(filesJson)})`,
    'm = types.ModuleType("huggingface_hub")',
    'def _snap(repo_id, revision, local_dir, token=None, max_workers=8, endpoint=None):',
    '    print("__SNAP_CALL__ " + repo_id, flush=True)',
    ...(forbidNetwork ? ['    raise AssertionError("repo cache hit must not call snapshot_download")'] : []),
    '    os.makedirs(local_dir, exist_ok=True)',
    '    for rel, content in _REPO_FILES.items():',
    '        fp = os.path.join(local_dir, *rel.split("/"))',
    '        os.makedirs(os.path.dirname(fp), exist_ok=True)',
    '        with open(fp, "wb") as f:',
    '            f.write(content.encode("utf-8"))',
    'm.snapshot_download = _snap',
    'sys.modules["huggingface_hub"] = m',
    'sys.modules["modelscope"] = None',
  ].join('\n');
}

describe('P12-1: deterministic cacheKey computation & script propagation', () => {
  it('computes deterministic 64-hex SHA-256 keys from sourceType|repoOrUrl|revision|filename with strict uniqueness', () => {
    const base = { sourceType: 'huggingface' as const, repoOrUrl: 'Org/Flux-Dev', revision: 'main', filename: 'unet/flux.safetensors' };
    const expected = sha256Text('huggingface|Org/Flux-Dev|main|unet/flux.safetensors');
    const key1 = computeModelCacheKey(base);
    const key2 = computeModelCacheKey({ ...base });
    expect(key1).toBe(expected);
    expect(key2).toBe(key1);
    expect(key1).toMatch(/^[0-9a-f]{64}$/);

    // Mirror & full HF URL normalize to the identical cacheKey
    expect(computeModelCacheKey({ ...base, repoOrUrl: 'https://huggingface.co/Org/Flux-Dev' })).toBe(key1);
    expect(computeModelCacheKey({ ...base, repoOrUrl: 'https://hf-mirror.com/Org/Flux-Dev' })).toBe(key1);

    // ModelScope & Civitai canonical forms match
    expect(computeModelCacheKey({ sourceType: 'modelscope', repoOrUrl: 'ali/demo', filename: 'm.safetensors' }))
      .toBe(computeModelCacheKey({ sourceType: 'modelscope', repoOrUrl: 'https://modelscope.cn/models/ali/demo', revision: 'main', filename: 'm.safetensors' }));
    expect(computeModelCacheKey({ sourceType: 'civitai', repoOrUrl: 'civitai:998877' }))
      .toBe(computeModelCacheKey({ sourceType: 'civitai', repoOrUrl: 'https://civitai.com/api/download/models/998877' }));

    // Changing any of sourceType / repoOrUrl / revision / filename produces a distinct key
    const diffSource = computeModelCacheKey({ ...base, sourceType: 'modelscope' });
    const diffRepo = computeModelCacheKey({ ...base, repoOrUrl: 'Org/Flux-Schnell' });
    const diffRev = computeModelCacheKey({ ...base, revision: 'v2.0' });
    const diffFile = computeModelCacheKey({ ...base, filename: 'unet/other.safetensors' });
    const repoMode = computeModelCacheKey({ sourceType: 'huggingface', repoOrUrl: 'Org/Flux-Dev', revision: 'main' });
    expect(new Set([key1, diffSource, diffRepo, diffRev, diffFile, repoMode]).size).toBe(6);

    // Normalized canonical string & validation failures
    expect(normalizeModelCacheKeyInput({ sourceType: 'direct_url', repoOrUrl: 'HTTPS://CDN.EXAMPLE.ORG:443/w.safetensors#frag' }).canonical)
      .toBe('direct_url|https://cdn.example.org/w.safetensors|main|');
    expect(() => computeModelCacheKey({ sourceType: 'local_path', repoOrUrl: '/tmp/a.safetensors' })).toThrow(CacheValidationError);
    expect(() => computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: 'http://127.0.0.1/a.safetensors' })).toThrow(SourceValidationError);
    expect(() => computeModelCacheKey({ sourceType: 'huggingface', repoOrUrl: 'org/repo', filename: '../escape.safetensors' })).toThrow(SourceValidationError);

    // Remote download script embeds exact matching cacheKey & cache env flags
    const asset = makeAsset({ sourceType: 'huggingface', repoOrUrl: 'Org/Flux-Dev', revision: 'main', filename: 'unet/flux.safetensors' });
    const plan = resolveModelAssetSource(asset);
    const built = buildRemoteDownloadScript({
      taskId: 'p12_key_check',
      plans: [plan],
      remoteTargetDir: '/content/models',
      remoteCacheEnabled: true,
      remoteCacheDir: DEFAULT_REMOTE_CACHE_DIR,
      remoteCacheWriteBack: true,
    } as Parameters<typeof buildRemoteDownloadScript>[0]);
    const b64 = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(built.script);
    expect(b64).not.toBeNull();
    const tasks = JSON.parse(Buffer.from(b64![1]!, 'base64').toString('utf8')) as { cacheKey?: string }[];
    expect(tasks[0]?.cacheKey).toBe(key1);
    expect(parseEnvVarFromScript(built.script, 'STELAXIS_DL_CACHE_ENABLED')).toBe('1');
    expect(parseEnvVarFromScript(built.script, 'STELAXIS_DL_CACHE_WRITEBACK')).toBe('1');
    expect(parseEnvVarFromScript(built.script, 'STELAXIS_DL_CACHE_DIR')).toBe(DEFAULT_REMOTE_CACHE_DIR);
  });
});

describe('P12-2: persistent volume cache hit (0 network), fallback & P11 batch guards', () => {
  it('serves verified single-file & sharded-repo cache hits with 0 network calls, updates lastHitAt, and falls back when disabled or unmounted', async () => {
    const cacheVol = makeTmp('stelaxis-p12-vol-');
    const srcSeed = makeTmp('stelaxis-p12-seed-');

    // Seed single-file weight in temp persistent volume
    const singleContent = 'CACHED_FLUX_SINGLE_WEIGHTS_V1';
    const singleSeedPath = path.join(srcSeed, 'flux-dev.bin');
    fs.writeFileSync(singleSeedPath, singleContent, 'utf8');
    const singleAsset = makeAsset({
      role: 'transformer',
      sourceType: 'direct_url',
      repoOrUrl: 'https://example.org/flux-dev.bin',
      sha256: sha256Text(singleContent),
    });
    const writtenSingle = await writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'direct_url', repoOrUrl: singleAsset.repoOrUrl, revision: 'main' },
      mode: 'file',
      sourcePath: singleSeedPath,
      entryFileRelPath: 'flux-dev.bin',
      name: 'FLUX Dev Cached',
      nowMs: 1_700_000_001_000,
    });
    expect(writtenSingle.written).toBe(true);
    expect(verifyCacheEntry(cacheVol, writtenSingle.cacheKey).valid).toBe(true);

    // 1) Enabled + mounted -> 0 network calls, cacheHits=1, downloadedBytes=0, progress.cacheHit=true, updates lastHitAt
    const hitRun = await runRemoteCacheSandbox({
      assets: [singleAsset],
      remoteCacheEnabled: true,
      remoteCacheWriteBack: false,
      localCacheDir: cacheVol,
      pyHeader: makeFakeUrlopenHeader({ 'flux-dev': 'SHOULD_NOT_DOWNLOAD' }, true),
    });
    if (!hitRun) return;
    expect(hitRun.result.ok).toBe(true);
    expect(hitRun.urlopenCount).toBe(0);
    expect(hitRun.result.cacheHits).toBe(1);
    expect(hitRun.result.downloadedBytes).toBe(0);
    expect(hitRun.events.some((e) => e.progress.stage === 'checking_cache')).toBe(true);
    expect(hitRun.events.some((e) => e.progress.stage === 'linking')).toBe(true);
    expect(hitRun.events.some((e) => e.progress.stage === 'done' && e.progress.cacheHit === true)).toBe(true);
    expect(fs.readFileSync(path.join(hitRun.modelsDir, 'flux-dev.bin'), 'utf8')).toBe(singleContent);
    expect(hitRun.modelsLeftovers).toEqual([]);
    expect(hitRun.cacheLeftovers).toEqual([]);

    const listedAfterHit = listCachedModels(cacheVol);
    expect(listedAfterHit).toHaveLength(1);
    expect(listedAfterHit[0]!.lastHitAt).toBeGreaterThan(1_700_000_001_000);

    // 2) Sharded repo cache hit -> 0 snapshot_download calls, all shards materialized
    const repoSeedDir = path.join(srcSeed, 'repo-sharded');
    fs.mkdirSync(repoSeedDir, { recursive: true });
    fs.writeFileSync(path.join(repoSeedDir, 'model-00001-of-00002.bin'), 'SHARD_1_DATA', 'utf8');
    fs.writeFileSync(path.join(repoSeedDir, 'model-00002-of-00002.bin'), 'SHARD_2_DATA', 'utf8');
    fs.writeFileSync(path.join(repoSeedDir, 'config.json'), '{"arch":"flux"}', 'utf8');
    const repoAsset = makeAsset({
      role: 'repo',
      sourceType: 'huggingface',
      repoOrUrl: 'org/sharded-flux',
      revision: 'b'.repeat(40),
    });
    const writtenRepo = await writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'huggingface', repoOrUrl: 'org/sharded-flux', revision: 'b'.repeat(40) },
      mode: 'repo',
      sourcePath: repoSeedDir,
      name: 'Sharded Flux Repo',
      nowMs: 1_700_000_002_000,
    });
    expect(writtenRepo.written).toBe(true);

    const repoHit = await runRemoteCacheSandbox({
      assets: [repoAsset],
      remoteCacheEnabled: true,
      localCacheDir: cacheVol,
      pyHeader: makeFakeRepoSnapHeader({ 'model-00001-of-00002.bin': 'NOPE' }, true),
    });
    expect(repoHit!.result.ok).toBe(true);
    expect(repoHit!.repoSnapCount).toBe(0);
    expect(repoHit!.result.cacheHits).toBe(1);
    expect(repoHit!.result.downloadedBytes).toBe(0);
    expect(fs.readFileSync(path.join(repoHit!.modelsDir, 'org__sharded-flux', 'model-00002-of-00002.bin'), 'utf8')).toBe('SHARD_2_DATA');

    // 3) Disabled (remoteCacheEnabled=false) -> transparently falls back to P11 download
    const disabledRun = await runRemoteCacheSandbox({
      assets: [makeAsset({ role: 'transformer', sourceType: 'direct_url', repoOrUrl: 'https://example.org/flux-dev.bin' })],
      remoteCacheEnabled: false,
      localCacheDir: cacheVol,
      pyHeader: makeFakeUrlopenHeader({ 'flux-dev': 'FRESH_NETWORK_WEIGHTS' }),
    });
    expect(disabledRun!.result.ok).toBe(true);
    expect(disabledRun!.urlopenCount).toBe(1);
    expect(disabledRun!.result.cacheHits).toBe(0);
    expect(disabledRun!.result.downloadedBytes).toBe('FRESH_NETWORK_WEIGHTS'.length);
    expect(fs.readFileSync(path.join(disabledRun!.modelsDir, 'flux-dev.bin'), 'utf8')).toBe('FRESH_NETWORK_WEIGHTS');

    // 4) Request-level useRemoteCache=false overrides enabled setting
    const optOutRun = await runRemoteCacheSandbox({
      assets: [makeAsset({ role: 'transformer', sourceType: 'direct_url', repoOrUrl: 'https://example.org/flux-dev.bin' })],
      remoteCacheEnabled: true,
      useRemoteCache: false,
      localCacheDir: cacheVol,
      pyHeader: makeFakeUrlopenHeader({ 'flux-dev': 'OPTOUT_NETWORK_WEIGHTS' }),
    });
    expect(optOutRun!.result.ok).toBe(true);
    expect(optOutRun!.urlopenCount).toBe(1);
    expect(optOutRun!.result.cacheHits).toBe(0);

    // 5) Unmounted volume (dir does not exist) -> falls back to P11 download and NEVER auto-creates cache dir
    const unmountedDir = path.join(makeTmp('stelaxis-p12-unmounted-'), 'not-mounted-yet');
    const unmountedRun = await runRemoteCacheSandbox({
      assets: [makeAsset({ role: 'transformer', sourceType: 'direct_url', repoOrUrl: 'https://example.org/flux-dev.bin' })],
      remoteCacheEnabled: true,
      remoteCacheWriteBack: true,
      localCacheDir: unmountedDir,
      pyHeader: makeFakeUrlopenHeader({ 'flux-dev': 'UNMOUNTED_FALLBACK' }),
    });
    expect(unmountedRun!.result.ok).toBe(true);
    expect(unmountedRun!.urlopenCount).toBe(1);
    expect(unmountedRun!.result.cacheHits).toBe(0);
    expect(fs.existsSync(unmountedDir)).toBe(false);

    // 6) Batch integrity guard preserved: cache hit on task 0 must NOT publish if task 1 fails SHA validation
    const existingModels = makeTmp('stelaxis-p12-batch-');
    fs.writeFileSync(path.join(existingModels, 'flux-dev.bin'), 'OLD_TARGET_0', 'utf8');
    fs.writeFileSync(path.join(existingModels, 'vae-bad.bin'), 'OLD_TARGET_1', 'utf8');
    const batchFail = await runRemoteCacheSandbox({
      assets: [
        singleAsset,
        makeAsset({ role: 'vae', sourceType: 'direct_url', repoOrUrl: 'https://example.org/vae-bad.bin', sha256: '0'.repeat(64) }),
      ],
      remoteCacheEnabled: true,
      localCacheDir: cacheVol,
      existingModelsDir: existingModels,
      pyHeader: makeFakeUrlopenHeader({ 'vae-bad': 'WRONG_SHA_BYTES' }),
    });
    expect(batchFail!.result.ok).toBe(false);
    expect(fs.readFileSync(path.join(existingModels, 'flux-dev.bin'), 'utf8')).toBe('OLD_TARGET_0');
    expect(fs.readFileSync(path.join(existingModels, 'vae-bad.bin'), 'utf8')).toBe('OLD_TARGET_1');
  }, 45_000);
});

describe('P12-3: corrupt markers, missing shards, 0B weights & explicit atomic write-back', () => {
  it('rejects all corrupt/incomplete cache entries, isolates bad entries in listCachedModels, and enforces explicit write-back', async () => {
    const cacheVol = makeTmp('stelaxis-p12-corrupt-');
    const seedDir = makeTmp('stelaxis-p12-corrupt-seed-');
    const modelsRoot = path.join(cacheVol, CACHE_MODELS_DIRNAME);
    fs.mkdirSync(modelsRoot, { recursive: true });

    // Healthy entry (must remain listed despite broken peers)
    const healthyFile = path.join(seedDir, 'healthy.bin');
    fs.writeFileSync(healthyFile, 'HEALTHY_BYTES', 'utf8');
    const healthy = await writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'direct_url', repoOrUrl: 'https://example.org/healthy.bin' },
      mode: 'file',
      sourcePath: healthyFile,
      entryFileRelPath: 'healthy.bin',
      name: 'Healthy Model',
    });
    // Preserves existing valid cache on duplicate write
    const dupWrite = await writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'direct_url', repoOrUrl: 'https://example.org/healthy.bin' },
      mode: 'file',
      sourcePath: healthyFile,
      entryFileRelPath: 'healthy.bin',
    });
    expect(dupWrite.written).toBe(false);
    expect(dupWrite.preservedExisting).toBe(true);

    // Corrupt case A: missing .complete.json
    const missMarkerUrl = 'https://example.org/no-marker.bin';
    const missMarkerKey = computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: missMarkerUrl });
    fs.mkdirSync(path.join(modelsRoot, missMarkerKey), { recursive: true });
    fs.writeFileSync(path.join(modelsRoot, missMarkerKey, 'no-marker.bin'), 'DATA_WITHOUT_MARKER', 'utf8');
    expect(verifyCacheEntry(cacheVol, missMarkerKey).valid).toBe(false);

    // Corrupt case B: truncated/corrupt .complete.json
    const badJsonUrl = 'https://example.org/bad-json.bin';
    const badJsonKey = computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: badJsonUrl });
    fs.mkdirSync(path.join(modelsRoot, badJsonKey), { recursive: true });
    fs.writeFileSync(path.join(modelsRoot, badJsonKey, 'bad-json.bin'), 'DATA_BAD_JSON', 'utf8');
    fs.writeFileSync(path.join(modelsRoot, badJsonKey, CACHE_COMPLETE_FILENAME), '{truncated', 'utf8');
    expect(verifyCacheEntry(cacheVol, badJsonKey).valid).toBe(false);

    // Corrupt case C: missing shard in sharded repo
    const shardSeed = path.join(seedDir, 'shard-repo');
    fs.mkdirSync(shardSeed, { recursive: true });
    fs.writeFileSync(path.join(shardSeed, 'model-00001-of-00002.bin'), 'S1', 'utf8');
    fs.writeFileSync(path.join(shardSeed, 'model-00002-of-00002.bin'), 'S2', 'utf8');
    const shardRes = await writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'huggingface', repoOrUrl: 'org/missing-shard', revision:'c'.repeat(40) },
      mode: 'repo',
      sourcePath: shardSeed,
    });
    fs.rmSync(path.join(shardRes.entryDir, 'model-00002-of-00002.bin'));
    expect(verifyCacheEntry(cacheVol, shardRes.cacheKey).valid).toBe(false);

    // Corrupt case D: 0-byte weight file
    const zeroUrl = 'https://example.org/zero-weight.bin';
    const zeroKey = computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: zeroUrl });
    const zeroDir = path.join(modelsRoot, zeroKey);
    fs.mkdirSync(zeroDir, { recursive: true });
    fs.writeFileSync(path.join(zeroDir, 'zero-weight.bin'), Buffer.alloc(0));
    fs.writeFileSync(path.join(zeroDir, CACHE_COMPLETE_FILENAME), JSON.stringify({
      version: 1, cacheKey: zeroKey, sourceType: 'direct_url', repoOrUrl: zeroUrl, revision: 'main',
      filename: '', mode: 'file', bytes: 1, sha256: sha256Buf(Buffer.alloc(0)),
      files: [{ relPath: 'zero-weight.bin', bytes: 0, sha256: sha256Buf(Buffer.alloc(0)) }],
      ts: 1000, updatedAt: 1000,
    }), 'utf8');
    expect(verifyCacheEntry(cacheVol, zeroKey).valid).toBe(false);

    // Corrupt case E: tampered file bytes (SHA mismatch)
    const tamperSeed = path.join(seedDir, 'tamper.bin');
    fs.writeFileSync(tamperSeed, 'ORIGINAL_1234', 'utf8');
    const tamperRes = await writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'direct_url', repoOrUrl: 'https://example.org/tamper.bin' },
      mode: 'file',
      sourcePath: tamperSeed,
      entryFileRelPath: 'tamper.bin',
    });
    fs.writeFileSync(path.join(tamperRes.entryDir, 'tamper.bin'), 'TAMPERED_9999', 'utf8');
    expect(verifyCacheEntry(cacheVol, tamperRes.cacheKey).valid).toBe(false);

    // Bad entries + corrupt index.json MUST NOT crash listCachedModels()
    fs.writeFileSync(path.join(cacheVol, CACHE_INDEX_FILENAME), '{corrupt-index', 'utf8');
    const summary = inspectCacheVolume(cacheVol);
    expect(summary.mounted).toBe(true);
    expect(summary.entryCount).toBe(1);
    expect(summary.invalidCount).toBe(5);
    expect(summary.entries.map((e) => e.key)).toEqual([healthy.cacheKey]);
    expect(listCachedModels(cacheVol).map((e) => e.key)).toEqual([healthy.cacheKey]);

    // Remote download treats missing .complete.json & missing shard as cache MISS and safely downloads
    const missRun = await runRemoteCacheSandbox({
      assets: [makeAsset({ sourceType: 'direct_url', repoOrUrl: missMarkerUrl, sha256:sha256Text('RECOVERED_FROM_ORIGIN') })],
      remoteCacheEnabled: true,
      remoteCacheWriteBack: false,
      localCacheDir: cacheVol,
      pyHeader: makeFakeUrlopenHeader({ 'no-marker': 'RECOVERED_FROM_ORIGIN' }),
    });
    if (!missRun) return;
    expect(missRun.result.ok).toBe(true);
    expect(missRun.urlopenCount).toBe(1);
    expect(missRun.result.cacheHits).toBe(0);
    expect(fs.readFileSync(path.join(missRun.modelsDir, 'no-marker.bin'), 'utf8')).toBe('RECOVERED_FROM_ORIGIN');
    // Write-back OFF -> still NOT written as valid cache
    expect(verifyCacheEntry(cacheVol, missMarkerKey).valid).toBe(false);

    const shardMissRun = await runRemoteCacheSandbox({
      assets: [makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'org/missing-shard', revision:'c'.repeat(40) })],
      remoteCacheEnabled: true,
      remoteCacheWriteBack: false,
      localCacheDir: cacheVol,
      pyHeader: makeFakeRepoSnapHeader({
        'model-00001-of-00002.bin': 'FRESH_S1',
        'model-00002-of-00002.bin': 'FRESH_S2',
      }),
    });
    expect(shardMissRun!.result.ok).toBe(true);
    expect(shardMissRun!.repoSnapCount).toBe(1);
    expect(shardMissRun!.result.cacheHits).toBe(0);

    // Write-back OFF on fresh URL -> does NOT write to cache
    const wbUrl = 'https://example.org/wb-model.bin';
    const wbKey = computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: wbUrl });
    const wbAsset = makeAsset({ sourceType: 'direct_url', repoOrUrl: wbUrl, sha256: sha256Text('WRITEBACK_WEIGHTS_OK') });

    const noWbRun = await runRemoteCacheSandbox({
      assets: [wbAsset],
      remoteCacheEnabled: true,
      remoteCacheWriteBack: false,
      localCacheDir: cacheVol,
      pyHeader: makeFakeUrlopenHeader({ 'wb-model': 'WRITEBACK_WEIGHTS_OK' }),
    });
    expect(noWbRun!.result.ok).toBe(true);
    expect(noWbRun!.urlopenCount).toBe(1);
    expect(verifyCacheEntry(cacheVol, wbKey).valid).toBe(false);

    // Write-back ON -> atomically publishes to cache after verification, zero .tmp leftovers
    const wbRun = await runRemoteCacheSandbox({
      assets: [wbAsset],
      remoteCacheEnabled: true,
      remoteCacheWriteBack: true,
      localCacheDir: cacheVol,
      pyHeader: makeFakeUrlopenHeader({ 'wb-model': 'WRITEBACK_WEIGHTS_OK' }),
    });
    expect(wbRun!.result.ok).toBe(true);
    expect(wbRun!.urlopenCount).toBe(1);
    expect(wbRun!.result.cacheHits).toBe(0);
    expect(wbRun!.cacheLeftovers).toEqual([]);
    const verifiedWb = verifyCacheEntry(cacheVol, wbKey);
    expect(verifiedWb.valid).toBe(true);
    expect(verifiedWb.totalBytes).toBe('WRITEBACK_WEIGHTS_OK'.length);

    // Second pull -> 0 network cache HIT from newly written-back entry
    const secondPull = await runRemoteCacheSandbox({
      assets: [wbAsset],
      remoteCacheEnabled: true,
      remoteCacheWriteBack: true,
      localCacheDir: cacheVol,
      pyHeader: makeFakeUrlopenHeader({ 'wb-model': 'NEVER_CALLED' }, true),
    });
    expect(secondPull!.result.ok).toBe(true);
    expect(secondPull!.urlopenCount).toBe(0);
    expect(secondPull!.result.cacheHits).toBe(1);
    expect(secondPull!.result.downloadedBytes).toBe(0);
    expect(secondPull!.events.some((e) => e.progress.stage === 'done' && e.progress.cacheHit === true)).toBe(true);
    expect(fs.readFileSync(path.join(secondPull!.modelsDir, 'wb-model.bin'), 'utf8')).toBe('WRITEBACK_WEIGHTS_OK');
  }, 45_000);
});

describe('P12-4: cache eviction, traversal defense, provider & REST GET /cache / DELETE /cache/:key', () => {
  it('exposes total size and lastHitAt via REST & provider, blocks traversal keys, emits SSE event, and re-downloads after eviction', async () => {
    const dataDir = makeTmp('stelaxis-p12-srv-');
    const cacheVol = makeTmp('stelaxis-p12-cache-rest-');
    const seedDir = makeTmp('stelaxis-p12-rest-seed-');

    // Default safe-off state: zero FS touch, mounted=false, entries=[]
    const offH = createHarness({ dataDir });
    serverPlugin.activate(offH.ctx);
    const offRes = await offH.findRoute('GET', '/cache').handler(makeReq());
    expect(offRes.status).toBe(200);
    const offBody = offRes.body as CacheStatusResponse;
    expect(offBody).toMatchObject({ ok: true, enabled: false, mounted: false, writeBack: false, totalBytes: 0, entryCount: 0, entries: [] });
    serverPlugin.deactivate?.();

    // Seed 2 cached models in temp volume
    const f1 = path.join(seedDir, 'model-a.bin');
    const f2 = path.join(seedDir, 'model-b.bin');
    fs.writeFileSync(f1, 'A'.repeat(256), 'utf8');
    fs.writeFileSync(f2, 'B'.repeat(512), 'utf8');
    const urlA = 'https://example.org/model-a.bin';
    const urlB = 'https://example.org/model-b.bin';
    const e1 = await writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'direct_url', repoOrUrl: urlA },
      mode: 'file',
      sourcePath: f1,
      entryFileRelPath: 'model-a.bin',
      name: 'Model A',
      nowMs: 1_700_000_010_000,
    });
    const e2 = await writeCacheEntryAtomic({
      cacheRoot: cacheVol,
      keyInput: { sourceType: 'direct_url', repoOrUrl: urlB },
      mode: 'file',
      sourcePath: f2,
      entryFileRelPath: 'model-b.bin',
      name: 'Model B',
      nowMs: 1_700_000_020_000,
    });
    expect(touchCacheHit(cacheVol, e1.cacheKey, 1_700_000_099_000)).toBe(true);
    expect(isCacheVolumeMounted(cacheVol)).toBe(true);

    // Activate plugin pointing at temp cache volume
    const h = createHarness({
      dataDir,
      pluginSettings: {
        remoteCacheEnabled: true,
        remoteCacheWriteBack: true,
        localCacheVolumeDir: cacheVol,
      },
    });
    serverPlugin.activate(h.ctx);
    const sp = h.storageProviders.get(STORAGE_PLUGIN_ID)!;

    // Provider listCachedModels matches volume
    const provList = await sp.listCachedModels();
    expect(provList).toHaveLength(2);
    expect(provList.map((e) => e.key).sort()).toEqual([e1.cacheKey, e2.cacheKey].sort());

    // GET /cache returns accurate totalBytes, entryCount, lastHitAt, entries
    const get1 = await h.findRoute('GET', '/cache').handler(makeReq());
    expect(get1.status).toBe(200);
    const body1 = get1.body as CacheStatusResponse;
    expect(body1.ok).toBe(true);
    expect(body1.enabled).toBe(true);
    expect(body1.mounted).toBe(true);
    expect(body1.writeBack).toBe(true);
    expect(body1.totalBytes).toBe(768);
    expect(body1.entryCount).toBe(2);
    expect(body1.lastHitAt).toBe(1_700_000_099_000);
    expect(body1.entries.find((e) => e.key === e1.cacheKey)?.lastHitAt).toBe(1_700_000_099_000);

    // Traversal & malformed keys strictly blocked (direct & REST)
    for (const badKey of ['../models', '../../etc', 'not-a-hex-key', 'A'.repeat(64), `${e1.cacheKey}/../x`]) {
      expect(evictCacheEntry(cacheVol, badKey)).toBe(false);
      expect(await sp.evictCacheEntry(badKey)).toBe(false);
      const badDel = await h.findRoute('DELETE', '/cache/:key').handler(makeReq({ method: 'DELETE', params: { key: badKey } }));
      expect(badDel.status).toBe(400);
    }
    // Valid 64-hex but non-existent -> 404
    const missDel = await h.findRoute('DELETE', '/cache/:key').handler(makeReq({ method: 'DELETE', params: { key: 'f'.repeat(64) } }));
    expect(missDel.status).toBe(404);

    // Evict entry 1 via REST DELETE /cache/:key -> 200, emits storage.cache.changed, preserves entry 2
    const delOk = await h.findRoute('DELETE', '/cache/:key').handler(makeReq({ method: 'DELETE', params: { key: e1.cacheKey } }));
    expect(delOk.status).toBe(200);
    expect(delOk.body).toEqual({ ok: true, key: e1.cacheKey, evicted: true });
    expect(h.emitted.some((ev) => ev.type === 'storage.cache.changed')).toBe(true);

    const get2 = await h.findRoute('GET', '/cache').handler(makeReq());
    const body2 = get2.body as CacheStatusResponse;
    expect(body2.entryCount).toBe(1);
    expect(body2.totalBytes).toBe(512);
    expect(body2.entries.map((e) => e.key)).toEqual([e2.cacheKey]);

    // After eviction, pulling model-a again must fall back to origin download (urlopen === 1)
    const rePull = await runRemoteCacheSandbox({
      assets: [makeAsset({ sourceType: 'direct_url', repoOrUrl: urlA,sha256:sha256Text('REDOWNLOADED_AFTER_EVICT') })],
      remoteCacheEnabled: true,
      remoteCacheWriteBack: false,
      localCacheDir: cacheVol,
      pyHeader: makeFakeUrlopenHeader({ 'model-a': 'REDOWNLOADED_AFTER_EVICT' }),
    });
    if (!rePull) return;
    expect(rePull.result.ok).toBe(true);
    expect(rePull.urlopenCount).toBe(1);
    expect(rePull.result.cacheHits).toBe(0);
    expect(fs.readFileSync(path.join(rePull.modelsDir, 'model-a.bin'), 'utf8')).toBe('REDOWNLOADED_AFTER_EVICT');

    // Diagnostics report cache state without leaking anything
    const diags = await h.diagnostics[0]!();
    expect(diags.some((d) => d.id.includes('cache'))).toBe(true);
  }, 30_000);
});

describe('P12-5: multi-target artifact archiving, empty rejection, conflict preservation & partial-failure retry', () => {
  it('archives atomically to local + cloud + ComfyUI LoRA isolated by jobName and never touches installations.json', async () => {
    const root = makeTmp('stelaxis-p12-arc-');
    const srcDir = path.join(root, 'artifacts');
    const localOut = path.join(root, 'local-out');
    const cloudRoot = path.join(root, 'mock-drive');
    const comfyLora = path.join(root, 'mock-comfy', 'models', 'loras');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(cloudRoot, { recursive: true });
    fs.mkdirSync(comfyLora, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'flux_lora_v1.safetensors'), 'LORA_WEIGHTS_CONTENT_V1', 'utf8');
    fs.writeFileSync(path.join(srcDir, 'train_meta.json'), '{"steps":1000}', 'utf8');

    const res = await archiveArtifacts(
      {
        localArtifactDir: srcDir,
        runId: 'run-arc-1',
        jobName: '../evil/flux-style-job',
        targets: {
          localOutputDir: localOut,
          cloudDriveSubdir: 'StelaxisOutputs/2026',
          comfyLoraDir: comfyLora,
        },
      },
      { cloudArchiveRootDir: cloudRoot },
    );
    expect(res.ok).toBe(true);
    expect(res.failures).toEqual([]);
    expect(res.destinations).toHaveLength(3);
    expect(res.safeJobName).toBe(sanitizeJobName('../evil/flux-style-job', 'run-arc-1'));
    expect(res.safeJobName).not.toContain('..');
    expect(res.safeJobName).not.toContain('/');
    expect(sanitizeCloudSubdir('StelaxisOutputs/2026')).toBe('StelaxisOutputs/2026');

    const expectedLocal = path.join(localOut, res.safeJobName!);
    const expectedCloud = path.join(cloudRoot, 'StelaxisOutputs', '2026', res.safeJobName!);
    const expectedComfy = path.join(comfyLora, 'stelaxis', res.safeJobName!);
    for (const dir of [expectedLocal, expectedCloud, expectedComfy]) {
      expect(fs.readFileSync(path.join(dir, 'flux_lora_v1.safetensors'), 'utf8')).toBe('LORA_WEIGHTS_CONTENT_V1');
      expect(fs.existsSync(path.join(dir, ARCHIVE_MANIFEST_FILENAME))).toBe(true);
    }
    expect(listTempLeftovers(root)).toEqual([]);

    // Static invariant: plugin source NEVER reads/writes Comfy Desktop installations.json
    for (const rel of ['artifactArchiver.ts', 'server.ts', 'routes.ts', 'runtimeContext.ts']) {
      const code = fs.readFileSync(path.join(PLUGIN_ROOT, 'src', rel), 'utf8');
      expect(code).not.toContain('installations.json');
    }

    // Opt-in ComfyUI guard: single-target localOutputDir does NOT write into configured defaultComfyLoraDir
    const untouchedComfy = path.join(root, 'untouched-comfy');
    const localOnly = await archiveArtifacts(
      {
        localArtifactDir: srcDir,
        runId: 'run-arc-2',
        jobName: 'local-only-job',
        targets: { localOutputDir: localOut },
      },
      { defaultComfyLoraDir: untouchedComfy, useDefaultComfyLoraDir: false },
    );
    expect(localOnly.ok).toBe(true);
    expect(localOnly.destinations.map((d) => d.target)).toEqual(['localOutputDir']);
    expect(fs.existsSync(untouchedComfy)).toBe(false);
  });

  it('rejects empty directories, docs-only folders, and 0-byte .safetensors without touching targets', async () => {
    const root = makeTmp('stelaxis-p12-empty-');
    const targetOut = path.join(root, 'should-not-create');

    const emptySrc = path.join(root, 'empty-src');
    fs.mkdirSync(emptySrc, { recursive: true });
    const rEmpty = await archiveArtifacts({ localArtifactDir: emptySrc, runId: 'r1', jobName: 'j1', targets: { localOutputDir: targetOut } });
    expect(rEmpty.ok).toBe(false);
    expect(rEmpty.destinations).toEqual([]);
    expect(fs.existsSync(targetOut)).toBe(false);

    const docsSrc = path.join(root, 'docs-only');
    fs.mkdirSync(docsSrc, { recursive: true });
    fs.writeFileSync(path.join(docsSrc, 'README.md'), 'only readme', 'utf8');
    const rDocs = await archiveArtifacts({ localArtifactDir: docsSrc, runId: 'r2', jobName: 'j2', targets: { localOutputDir: targetOut } });
    expect(rDocs.ok).toBe(false);
    expect(rDocs.destinations).toEqual([]);
    expect(fs.existsSync(targetOut)).toBe(false);

    const zeroSrc = path.join(root, 'zero-weight');
    fs.mkdirSync(zeroSrc, { recursive: true });
    fs.writeFileSync(path.join(zeroSrc, 'valid.safetensors'), 'GOOD', 'utf8');
    fs.writeFileSync(path.join(zeroSrc, 'broken.safetensors'), Buffer.alloc(0));
    const rZero = await archiveArtifacts({ localArtifactDir: zeroSrc, runId: 'r3', jobName: 'j3', targets: { localOutputDir: targetOut } });
    expect(rZero.ok).toBe(false);
    expect(rZero.destinations).toEqual([]);
    expect(fs.existsSync(targetOut)).toBe(false);
  });

  it('preserves existing historical weights on same-name different-content conflict and supports partial-failure cleanup + idempotent retry via REST & provider', async () => {
    const root = makeTmp('stelaxis-p12-retry-');
    const dataDir = path.join(root, 'plugin-data');
    const srcDir = path.join(root, 'src-art');
    const localOut = path.join(root, 'local-out');
    const cloudRoot = path.join(root, 'cloud-mount-root');
    const comfyLora = path.join(root, 'comfy-loras');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(comfyLora, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'lora.safetensors'), 'NEW_TRAINED_LORA_BYTES', 'utf8');

    // 1) Same-name different-content conflict preserves old file untouched
    const conflictOut = path.join(root, 'conflict-out');
    const existingJobDir = path.join(conflictOut, 'hist-job');
    fs.mkdirSync(existingJobDir, { recursive: true });
    fs.writeFileSync(path.join(existingJobDir, 'lora.safetensors'), 'OLD_HISTORICAL_WEIGHTS', 'utf8');

    const h = createHarness({
      dataDir,
      pluginSettings: {
        cloudArchiveRootDir: cloudRoot,
        comfyLoraDir: comfyLora,
      },
    });
    serverPlugin.activate(h.ctx);
    const sp = h.storageProviders.get(STORAGE_PLUGIN_ID)!;

    const conflictHttp = await h.findRoute('POST', '/archive').handler(makeReq({
      method: 'POST',
      body: {
        localArtifactDir: srcDir,
        runId: 'run-conflict',
        jobName: 'hist-job',
        targets: { localOutputDir: conflictOut },
      },
    }));
    expect(conflictHttp.status).toBe(409);
    const conflictBody = conflictHttp.body as ArchiveArtifactDetailedResult;
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.failures[0]?.code).toBe('conflict_preserved');
    expect(fs.readFileSync(path.join(existingJobDir, 'lora.safetensors'), 'utf8')).toBe('OLD_HISTORICAL_WEIGHTS');

    // 2) Mid-flight failure on target 2 (cloudRoot not mounted yet) -> target 1 & 3 succeed, cloud fails cleanly without auto-creating root or leaving temp stage dirs
    const retryPayload = {
      localArtifactDir: srcDir,
      runId: 'run-retry-1',
      jobName: 'multi-job',
      targets: {
        localOutputDir: localOut,
        cloudDriveSubdir: 'LoRA/Batch1',
        comfyLoraDir: comfyLora,
      },
    };
    const partialHttp = await h.findRoute('POST', '/archive').handler(makeReq({ method: 'POST', body: retryPayload }));
    expect(partialHttp.status).toBe(400);
    const partialBody = partialHttp.body as ArchiveArtifactDetailedResult;
    expect(partialBody.ok).toBe(false);
    expect(partialBody.destinations.map((d) => d.target).sort()).toEqual(['comfyLoraDir', 'localOutputDir']);
    expect(partialBody.failures.map((f) => f.target)).toEqual(['cloudDriveSubdir']);
    expect(fs.existsSync(cloudRoot)).toBe(false);
    expect(listTempLeftovers(root)).toEqual([]);

    // 3) Simulate recovery (mount cloudRoot) -> retry exact same request via provider & REST succeeds idempotently
    fs.mkdirSync(cloudRoot, { recursive: true });
    const recovered = await sp.archiveArtifacts(retryPayload);
    expect(recovered.ok).toBe(true);
    expect(recovered.destinations).toHaveLength(3);
    expect(fs.readFileSync(path.join(localOut, 'multi-job', 'lora.safetensors'), 'utf8')).toBe('NEW_TRAINED_LORA_BYTES');
    expect(fs.readFileSync(path.join(cloudRoot, 'LoRA', 'Batch1', 'multi-job', 'lora.safetensors'), 'utf8')).toBe('NEW_TRAINED_LORA_BYTES');
    expect(fs.readFileSync(path.join(comfyLora, 'stelaxis', 'multi-job', 'lora.safetensors'), 'utf8')).toBe('NEW_TRAINED_LORA_BYTES');
    expect(listTempLeftovers(root)).toEqual([]);

    // 4) Full idempotent replay via REST returns 200 and skips already-verified targets cleanly
    const replayHttp = await h.findRoute('POST', '/archive').handler(makeReq({ method: 'POST', body: retryPayload }));
    expect(replayHttp.status).toBe(200);
    const replayBody = replayHttp.body as ArchiveArtifactDetailedResult;
    expect(replayBody.ok).toBe(true);
    expect(replayBody.skippedTargets.sort()).toEqual(['cloudDriveSubdir', 'comfyLoraDir', 'localOutputDir']);

    // 5) Traversal cloudDriveSubdir rejected with HTTP 400
    const badSubdir = await h.findRoute('POST', '/archive').handler(makeReq({
      method: 'POST',
      body: {
        localArtifactDir: srcDir,
        runId: 'run-trav',
        jobName: 'trav-job',
        targets: { cloudDriveSubdir: '../escape' },
      },
    }));
    expect(badSubdir.status).toBe(400);
  });
});

describe('P12-6: audit rework regressions (#440 disabled remoteCacheDir gate & trailing ? / dot-segment TS-Python key parity)', () => {
  it('never blocks P11 downloads on invalid remoteCacheDir when cache is disabled or opted out, while strictly guarding enabled mode', async () => {
    const asset = makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/p11-safe.safetensors' });
    const plan = resolveModelAssetSource(asset);

    for (const badDir of ['/content/drive/My Drive/StelaxisCache', 'D:\\StelaxisCache']) {
      const builtOff = buildRemoteDownloadScript({
        taskId: 'p12_off_dir',
        plans: [plan],
        remoteTargetDir: '/content/models',
        remoteCacheEnabled: false,
        remoteCacheDir: badDir,
        remoteCacheWriteBack: true,
      });
      expect(parseEnvVarFromScript(builtOff.script, 'STELAXIS_DL_CACHE_ENABLED')).toBe('0');
      expect(parseEnvVarFromScript(builtOff.script, 'STELAXIS_DL_CACHE_WRITEBACK')).toBe('0');
      expect(parseEnvVarFromScript(builtOff.script, 'STELAXIS_DL_CACHE_DIR')).toBe(DEFAULT_REMOTE_CACHE_DIR);
      expect(builtOff.script).not.toContain(badDir);

      // Provider & REST route with remoteCacheEnabled: false + badDir succeed without touching cache
      const dataDir = makeTmp('stelaxis-p12-d1-');
      const fake = makeFakeCompute();
      const h = createHarness({
        dataDir,
        pluginSettings: { remoteCacheEnabled: false, remoteCacheDir: badDir },
        computeProviders: [fake.provider],
      });
      serverPlugin.activate(h.ctx);
      const sp = h.storageProviders.get(STORAGE_PLUGIN_ID)!;

      const ensured = await sp.ensureAssetsOnSession({
        session: makeSession(),
        assets: [asset],
        remoteTargetDir: '/content/models',
      });
      expect(ensured.ok).toBe(true);
      expect(fake.execCalls).toHaveLength(1);

      const routeRes = await h.findRoute('POST', '/download-to-session').handler(
        makeReq({ method: 'POST', body: { assets: [asset] } }),
      );
      expect(routeRes.status).toBe(200);
      expect((routeRes.body as { ok: boolean }).ok).toBe(true);
      expect(fake.execCalls).toHaveLength(2);

      // Request-level useRemoteCache: false also bypasses badDir even when plugin remoteCacheEnabled: true
      serverPlugin.deactivate?.();
      const optOutFake = makeFakeCompute();
      const hOptOut = createHarness({
        dataDir: makeTmp('stelaxis-p12-d1-optout-'),
        pluginSettings: { remoteCacheEnabled: true, remoteCacheDir: badDir },
        computeProviders: [optOutFake.provider],
      });
      serverPlugin.activate(hOptOut.ctx);
      const optOutRes = await hOptOut.findRoute('POST', '/download-to-session').handler(
        makeReq({ method: 'POST', body: { assets: [asset], useRemoteCache: false } }),
      );
      expect(optOutRes.status).toBe(200);
      expect((optOutRes.body as { ok: boolean }).ok).toBe(true);
      expect(optOutFake.execCalls).toHaveLength(1);

      // Enabled mode (remoteCacheEnabled: true & useRemoteCache !== false) STILL rejects invalid remoteCacheDir pre-exec
      const enabledFail = await hOptOut.storageProviders.get(STORAGE_PLUGIN_ID)!.ensureAssetsOnSession({
        session: makeSession(),
        assets: [asset],
        remoteTargetDir: '/content/models',
      });
      expect(enabledFail.ok).toBe(false);
      expect(optOutFake.execCalls).toHaveLength(1);
      serverPlugin.deactivate?.();
    }
  });

  it('normalizes trailing empty ? and /./ segments identically across TS and Python for cache write-back and 0-network hit', async () => {
    const cleanUrl = 'https://cdn.example.com/dir/a.safetensors';
    const qUrl = 'https://cdn.example.com/dir/a.safetensors?';
    const qHashUrl = 'https://cdn.example.com/dir/a.safetensors?#frag';
    const dotUrl = 'https://cdn.example.com/dir/./a.safetensors?';
    const expectedKey = computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: cleanUrl });
    expect(computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: qUrl })).toBe(expectedKey);
    expect(computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: qHashUrl })).toBe(expectedKey);
    expect(computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: dotUrl })).toBe(expectedKey);
    expect(computeModelCacheKey({ sourceType: 'civitai', repoOrUrl: 'https://civitai.com/api/download/models/12345?' }))
      .toBe(computeModelCacheKey({ sourceType: 'civitai', repoOrUrl: 'civitai:12345' }));

    const cacheVol = makeTmp('stelaxis-p12-d2-vol-');
    for (const [label, url, payload] of [
      ['empty-query', 'https://example.org/empty-query.safetensors?', 'EMPTY_QUERY_WEIGHTS'],
      ['dot-seg', 'https://example.org/sub/./dot-seg.safetensors?', 'DOT_SEG_WEIGHTS'],
    ] as const) {
      const key = computeModelCacheKey({ sourceType: 'direct_url', repoOrUrl: url });
      const asset = makeAsset({ sourceType: 'direct_url', repoOrUrl: url, sha256: sha256Text(payload) });

      const first = await runRemoteCacheSandbox({
        assets: [asset],
        remoteCacheEnabled: true,
        remoteCacheWriteBack: true,
        localCacheDir: cacheVol,
        pyHeader: makeFakeUrlopenHeader({ [label]: payload }),
      });
      if (!first) return;
      expect(first.result.ok, label).toBe(true);
      expect(first.urlopenCount, label).toBe(1);
      expect(first.result.cacheHits, label).toBe(0);
      expect(first.cacheLeftovers, label).toEqual([]);
      const installed=verifyCacheEntry(cacheVol,key);
      expect(installed.valid,label+' '+installed.reason+' '+fs.readdirSync(cacheVol).join(',')+' '+first.stderr).toBe(true);

      const second = await runRemoteCacheSandbox({
        assets: [asset],
        remoteCacheEnabled: true,
        remoteCacheWriteBack: true,
        localCacheDir: cacheVol,
        pyHeader: makeFakeUrlopenHeader({ [label]: 'MUST_NOT_DOWNLOAD' }, true),
      });
      expect(second!.result.ok, label).toBe(true);
      expect(second!.urlopenCount, label).toBe(0);
      expect(second!.result.cacheHits, label).toBe(1);
      expect(second!.result.downloadedBytes, label).toBe(0);
      expect(second!.events.some((e) => e.progress.stage === 'done' && e.progress.cacheHit === true), label).toBe(true);
    }
  }, 30_000);
});

describe('P12-7: 0025 strict archive manifest ownership, disk verification, partial-retry & cache repair regressions', () => {
  function readDirSorted(dir: string): string[] {
    return fs.readdirSync(dir).sort();
  }

  function createSymlinkOrJunction(targetFile: string, fallbackDir: string, linkPath: string): void {
    try {
      fs.symlinkSync(targetFile, linkPath, 'file');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        fs.symlinkSync(fallbackDir, linkPath, 'junction');
      } else {
        throw err;
      }
    }
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
  }

  it('enforces pre-write conflict_preserved (HTTP 409) in A->B->A across all 3 targets for both different and identical filenames, then verifies and skips on A retry', async () => {
    const root = makeTmp('stelaxis-p12-0025-aba-');
    const dataDir = path.join(root, 'plugin-data');
    const cloudRoot = path.join(root, 'cloud');
    const localOut = path.join(root, 'out');
    const comfyLora = path.join(root, 'comfy');
    const srcA = path.join(root, 'srcA');
    const srcB = path.join(root, 'srcB');
    for (const dir of [dataDir, cloudRoot, localOut, comfyLora, srcA, srcB]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(srcA, 'first.safetensors'), 'payload one', 'utf8');
    fs.writeFileSync(path.join(srcB, 'second.safetensors'), 'payload two', 'utf8');

    const h = createHarness({
      dataDir,
      pluginSettings: { cloudArchiveRootDir: cloudRoot, comfyLoraDir: comfyLora },
    });
    serverPlugin.activate(h.ctx);
    const archiveRoute = h.findRoute('POST', '/archive');

    const reqA = {
      runId: 'runA',
      jobName: 'test',
      localArtifactDir: srcA,
      targets: { cloudDriveSubdir: 'models', localOutputDir: localOut, comfyLoraDir: comfyLora },
    };
    const reqB = { ...reqA, runId: 'runB', localArtifactDir: srcB };

    // 1) Different filenames: A succeeds across all 3 targets
    const first = await archiveArtifacts(reqA, { cloudArchiveRootDir: cloudRoot });
    expect(first.ok).toBe(true);
    expect(first.failures).toEqual([]);
    expect(first.skippedTargets).toEqual([]);
    expect(first.destinations).toHaveLength(3);

    const targetDirsA = first.destinations.map((d) => d.path);
    const manifestBytesBeforeB = targetDirsA.map((dir) => fs.readFileSync(path.join(dir, ARCHIVE_MANIFEST_FILENAME)));

    // B (different runId, different filename) MUST fail with 3x conflict_preserved and HTTP 409, zero mixing
    const secondDirect = await archiveArtifacts(reqB, { cloudArchiveRootDir: cloudRoot });
    expect(secondDirect.ok).toBe(false);
    expect(secondDirect.destinations).toEqual([]);
    expect(secondDirect.failures).toHaveLength(3);
    expect(secondDirect.failures.every((f) => f.code === 'conflict_preserved')).toBe(true);
    expect(secondDirect.failures.map((f) => f.target).sort()).toEqual(['cloudDriveSubdir', 'comfyLoraDir', 'localOutputDir']);

    const secondHttp = await archiveRoute.handler(makeReq({ method: 'POST', body: reqB }));
    expect(secondHttp.status).toBe(409);
    const secondHttpBody = secondHttp.body as ArchiveArtifactDetailedResult;
    expect(secondHttpBody.ok).toBe(false);
    expect(secondHttpBody.failures).toHaveLength(3);
    expect(secondHttpBody.failures.every((f) => f.code === 'conflict_preserved')).toBe(true);

    targetDirsA.forEach((dir, idx) => {
      expect(readDirSorted(dir)).toEqual([ARCHIVE_MANIFEST_FILENAME, 'first.safetensors']);
      expect(fs.readFileSync(path.join(dir, 'first.safetensors'), 'utf8')).toBe('payload one');
      const curManifestBytes = fs.readFileSync(path.join(dir, ARCHIVE_MANIFEST_FILENAME));
      expect(curManifestBytes.equals(manifestBytesBeforeB[idx]!)).toBe(true);
      const parsed = JSON.parse(curManifestBytes.toString('utf8')) as { runId: string; files: { relPath: string }[] };
      expect(parsed.runId).toBe('runA');
      expect(parsed.files.map((f) => f.relPath)).toEqual(['first.safetensors']);
    });
    expect(listTempLeftovers(root)).toEqual([]);

    // Retry A verifies all files + manifest and returns ok: true with all 3 targets skipped
    const third = await archiveArtifacts(reqA, { cloudArchiveRootDir: cloudRoot });
    expect(third.ok).toBe(true);
    expect(third.failures).toEqual([]);
    expect(third.skippedTargets.sort()).toEqual(['cloudDriveSubdir', 'comfyLoraDir', 'localOutputDir']);

    const thirdHttp = await archiveRoute.handler(makeReq({ method: 'POST', body: reqA }));
    expect(thirdHttp.status).toBe(200);
    expect((thirdHttp.body as ArchiveArtifactDetailedResult).skippedTargets.sort()).toEqual([
      'cloudDriveSubdir',
      'comfyLoraDir',
      'localOutputDir',
    ]);

    // 2) Identical filenames (both different content & identical content with different runId)
    const srcSameA = path.join(root, 'srcSameA');
    const srcSameBDiff = path.join(root, 'srcSameBDiff');
    const srcSameBIdentical = path.join(root, 'srcSameBIdentical');
    for (const dir of [srcSameA, srcSameBDiff, srcSameBIdentical]) {
      fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
    }
    fs.writeFileSync(path.join(srcSameA, 'weights.safetensors'), 'RUN_A_SAME_NAME_16', 'utf8');
    fs.writeFileSync(path.join(srcSameA, 'nested', 'meta.json'), '{"v":1}', 'utf8');
    fs.writeFileSync(path.join(srcSameBDiff, 'weights.safetensors'), 'RUN_B_DIFF_BYTE_16', 'utf8');
    fs.writeFileSync(path.join(srcSameBDiff, 'nested', 'meta.json'), '{"v":2}', 'utf8');
    fs.writeFileSync(path.join(srcSameBIdentical, 'weights.safetensors'), 'RUN_A_SAME_NAME_16', 'utf8');
    fs.writeFileSync(path.join(srcSameBIdentical, 'nested', 'meta.json'), '{"v":1}', 'utf8');

    const sameBase = {
      jobName: 'same-filename-job',
      targets: { cloudDriveSubdir: 'models', localOutputDir: localOut, comfyLoraDir: comfyLora },
    };
    const sameFirst = await archiveArtifacts({ ...sameBase, runId: 'runA-same', localArtifactDir: srcSameA }, { cloudArchiveRootDir: cloudRoot });
    expect(sameFirst.ok).toBe(true);
    expect(sameFirst.destinations).toHaveLength(3);

    for (const [label, runId, dir] of [
      ['diff-bytes', 'runB-same-diff', srcSameBDiff],
      ['identical-bytes', 'runB-same-identical', srcSameBIdentical],
    ] as const) {
      const conflictRes = await archiveRoute.handler(makeReq({
        method: 'POST',
        body: { ...sameBase, runId, localArtifactDir: dir },
      }));
      expect(conflictRes.status, label).toBe(409);
      const body = conflictRes.body as ArchiveArtifactDetailedResult;
      expect(body.ok, label).toBe(false);
      expect(body.failures, label).toHaveLength(3);
      expect(body.failures.every((f) => f.code === 'conflict_preserved'), label).toBe(true);
      for (const dest of sameFirst.destinations) {
        expect(fs.readFileSync(path.join(dest.path, 'weights.safetensors'), 'utf8'), label).toBe('RUN_A_SAME_NAME_16');
        const m = JSON.parse(fs.readFileSync(path.join(dest.path, ARCHIVE_MANIFEST_FILENAME), 'utf8')) as { runId: string };
        expect(m.runId, label).toBe('runA-same');
      }
    }

    const sameRetryA = await archiveArtifacts(
      { ...sameBase, runId: 'runA-same', localArtifactDir: srcSameA },
      { cloudArchiveRootDir: cloudRoot },
    );
    expect(sameRetryA.ok).toBe(true);
    expect(sameRetryA.skippedTargets.sort()).toEqual(['cloudDriveSubdir', 'comfyLoraDir', 'localOutputDir']);
    expect(listTempLeftovers(root)).toEqual([]);
  });

  it('blocks sanitized-name collisions, tampered manifest jobName/target, and empty/whitespace runId', async () => {
    const root = makeTmp('stelaxis-p12-0025-jobname-');
    const dataDir = path.join(root, 'plugin-data');
    const cloudRoot = path.join(root, 'cloud');
    const localOut = path.join(root, 'out');
    const comfyLora = path.join(root, 'comfy');
    const srcDir = path.join(root, 'src');
    for (const dir of [dataDir, cloudRoot, localOut, comfyLora, srcDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(srcDir, 'lora.safetensors'), 'SANITIZE_COLLISION_WEIGHTS', 'utf8');

    const h = createHarness({
      dataDir,
      pluginSettings: { cloudArchiveRootDir: cloudRoot, comfyLoraDir: comfyLora },
    });
    serverPlugin.activate(h.ctx);
    const archiveRoute = h.findRoute('POST', '/archive');

    // 1) Two distinct raw jobNames that sanitize to the exact same safeJobName
    const rawJobA = 'team/flux lora';
    const collidingJobB = sanitizeJobName(rawJobA, 'run-col-1');
    expect(collidingJobB).not.toBe(rawJobA);
    expect(sanitizeJobName(collidingJobB, 'run-col-1')).toBe(collidingJobB);

    const targets = { cloudDriveSubdir: 'col', localOutputDir: localOut, comfyLoraDir: comfyLora };
    const first = await archiveArtifacts(
      { runId: 'run-col-1', jobName: rawJobA, localArtifactDir: srcDir, targets },
      { cloudArchiveRootDir: cloudRoot },
    );
    expect(first.ok).toBe(true);
    expect(first.destinations).toHaveLength(3);

    const colHttp = await archiveRoute.handler(makeReq({
      method: 'POST',
      body: { runId: 'run-col-1', jobName: collidingJobB, localArtifactDir: srcDir, targets },
    }));
    expect(colHttp.status).toBe(409);
    const colBody = colHttp.body as ArchiveArtifactDetailedResult;
    expect(colBody.ok).toBe(false);
    expect(colBody.failures).toHaveLength(3);
    expect(colBody.failures.every((f) => f.code === 'conflict_preserved')).toBe(true);
    for (const dest of first.destinations) {
      const m = JSON.parse(fs.readFileSync(path.join(dest.path, ARCHIVE_MANIFEST_FILENAME), 'utf8')) as { jobName: string };
      expect(m.jobName).toBe(rawJobA);
    }

    // 2) Tampering jobName or target inside existing manifest blocks retry and preserves manifest
    const tamperOut = path.join(root, 'tamper-out');
    const tFirst = await archiveArtifacts({
      runId: 'run-tamper',
      jobName: 'clean-job',
      localArtifactDir: srcDir,
      targets: { localOutputDir: tamperOut },
    });
    expect(tFirst.ok).toBe(true);
    const mPath = path.join(tFirst.destinations[0]!.path, ARCHIVE_MANIFEST_FILENAME);
    const originalManifest = JSON.parse(fs.readFileSync(mPath, 'utf8')) as Record<string, unknown>;

    const badJobManifest = `${JSON.stringify({ ...originalManifest, jobName: 'forged-job' }, null, 2)}\n`;
    fs.writeFileSync(mPath, badJobManifest, 'utf8');
    const retryTamperedJob = await archiveArtifacts({
      runId: 'run-tamper',
      jobName: 'clean-job',
      localArtifactDir: srcDir,
      targets: { localOutputDir: tamperOut },
    });
    expect(retryTamperedJob.ok).toBe(false);
    expect(retryTamperedJob.failures[0]?.code).toBe('conflict_preserved');
    expect(fs.readFileSync(mPath, 'utf8')).toBe(badJobManifest);

    const badTargetManifest = `${JSON.stringify({ ...originalManifest, target: 'comfyLoraDir' }, null, 2)}\n`;
    fs.writeFileSync(mPath, badTargetManifest, 'utf8');
    const retryTamperedTarget = await archiveArtifacts({
      runId: 'run-tamper',
      jobName: 'clean-job',
      localArtifactDir: srcDir,
      targets: { localOutputDir: tamperOut },
    });
    expect(retryTamperedTarget.ok).toBe(false);
    expect(retryTamperedTarget.failures[0]?.code).toBe('conflict_preserved');
    expect(fs.readFileSync(mPath, 'utf8')).toBe(badTargetManifest);

    // 3) Empty or whitespace-only runId rejected before touching targets
    const untouchedOut = path.join(root, 'empty-runid-out');
    for (const blankRunId of ['', '   ']) {
      const blankRes = await archiveArtifacts({
        runId: blankRunId,
        jobName: 'blank-run-job',
        localArtifactDir: srcDir,
        targets: { localOutputDir: untouchedOut },
      });
      expect(blankRes.ok).toBe(false);
      expect(blankRes.destinations).toEqual([]);
      const blankHttp = await archiveRoute.handler(makeReq({
        method: 'POST',
        body: { runId: blankRunId, jobName: 'blank-run-job', localArtifactDir: srcDir, targets: { localOutputDir: untouchedOut } },
      }));
      expect(blankHttp.status).toBe(400);
    }
    expect(fs.existsSync(untouchedOut)).toBe(false);
  });

  it('rejects retry A with conflict_preserved when manifest is missing, corrupt JSON, invalid UTF-8, or symlink, or when disk files are tampered, missing, extra, or source set drifts', async () => {
    const setupCase = async (label: string) => {
      const root = makeTmp(`stelaxis-p12-0025-${label}-`);
      const srcDir = path.join(root, 'srcA');
      const localOut = path.join(root, 'out');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'model.safetensors'), 'WEIGHT_PAYLOAD_V1', 'utf8');
      fs.writeFileSync(path.join(srcDir, 'config.json'), '{"step":100}', 'utf8');
      const req = {
        runId: 'runA',
        jobName: 'integrity-job',
        localArtifactDir: srcDir,
        targets: { localOutputDir: localOut },
      };
      const first = await archiveArtifacts(req);
      expect(first.ok, label).toBe(true);
      const destDir = first.destinations[0]!.path;
      const manifestPath = path.join(destDir, ARCHIVE_MANIFEST_FILENAME);
      return { root, srcDir, localOut, req, destDir, manifestPath };
    };

    // Case 1: Missing manifest
    {
      const c = await setupCase('missing-manifest');
      fs.rmSync(c.manifestPath);
      const retry = await archiveArtifacts(c.req);
      expect(retry.ok).toBe(false);
      expect(retry.skippedTargets).toEqual([]);
      expect(retry.failures[0]?.code).toBe('conflict_preserved');
      expect(fs.existsSync(c.manifestPath)).toBe(false);
      expect(fs.readFileSync(path.join(c.destDir, 'model.safetensors'), 'utf8')).toBe('WEIGHT_PAYLOAD_V1');
    }

    // Case 2: Corrupt JSON manifest
    {
      const c = await setupCase('corrupt-json');
      const corruptBytes = Buffer.from('{not valid json', 'utf8');
      fs.writeFileSync(c.manifestPath, corruptBytes);
      const retry = await archiveArtifacts(c.req);
      expect(retry.ok).toBe(false);
      expect(retry.failures[0]?.code).toBe('conflict_preserved');
      expect(fs.readFileSync(c.manifestPath).equals(corruptBytes)).toBe(true);
    }

    // Case 3: Invalid UTF-8 byte (0xff) inside an otherwise parseable JSON manifest (must fail fatal UTF-8 decode!)
    {
      const c = await setupCase('invalid-utf8');
      const validText = fs.readFileSync(c.manifestPath, 'utf8').trimEnd();
      expect(validText.endsWith('}')).toBe(true);
      const invalidUtf8Buf = Buffer.concat([
        Buffer.from(validText.slice(0, -1), 'utf8'),
        Buffer.from(',"note":"', 'utf8'),
        Buffer.from([0xff]),
        Buffer.from('"}\n', 'utf8'),
      ]);
      fs.writeFileSync(c.manifestPath, invalidUtf8Buf);
      const retry = await archiveArtifacts(c.req);
      expect(retry.ok).toBe(false);
      expect(retry.skippedTargets).toEqual([]);
      expect(retry.failures[0]?.code).toBe('conflict_preserved');
      expect(fs.readFileSync(c.manifestPath).equals(invalidUtf8Buf)).toBe(true);
    }

    // Case 4: Symlink manifest (file symlink on POSIX / junction fallback on Windows without Dev Mode)
    {
      const c = await setupCase('symlink-manifest');
      const externalCopy = path.join(c.root, 'external-manifest.json');
      const dummyTargetDir = path.join(c.root, 'dummy-link-target');
      fs.copyFileSync(c.manifestPath, externalCopy);
      fs.mkdirSync(dummyTargetDir, { recursive: true });
      fs.rmSync(c.manifestPath);
      createSymlinkOrJunction(externalCopy, dummyTargetDir, c.manifestPath);

      const retry = await archiveArtifacts(c.req);
      expect(retry.ok).toBe(false);
      expect(retry.skippedTargets).toEqual([]);
      expect(retry.failures[0]?.code).toBe('conflict_preserved');
      expect(fs.lstatSync(c.manifestPath).isSymbolicLink()).toBe(true);
    }

    // Case 5: Equal-length tampered weight on disk (same byte size, different SHA-256)
    {
      const c = await setupCase('disk-tampered');
      const weightPath = path.join(c.destDir, 'model.safetensors');
      fs.writeFileSync(weightPath, 'WEIGHT_PAYLOAD_X9', 'utf8');
      expect(fs.statSync(weightPath).size).toBe('WEIGHT_PAYLOAD_V1'.length);
      const retry = await archiveArtifacts(c.req);
      expect(retry.ok).toBe(false);
      expect(retry.skippedTargets).toEqual([]);
      expect(retry.failures[0]?.code).toBe('conflict_preserved');
      expect(fs.readFileSync(weightPath, 'utf8')).toBe('WEIGHT_PAYLOAD_X9');
    }

    // Case 6: Missing file on disk
    {
      const c = await setupCase('disk-missing');
      const cfgPath = path.join(c.destDir, 'config.json');
      fs.rmSync(cfgPath);
      const retry = await archiveArtifacts(c.req);
      expect(retry.ok).toBe(false);
      expect(retry.skippedTargets).toEqual([]);
      expect(retry.failures[0]?.code).toBe('conflict_preserved');
      expect(fs.existsSync(cfgPath)).toBe(false);
    }

    // Case 7: Extra unlisted file present on disk (top-level & nested)
    {
      const c = await setupCase('disk-extra');
      const strayPath = path.join(c.destDir, 'stray.safetensors');
      fs.writeFileSync(strayPath, 'UNLISTED_EXTRA_FILE', 'utf8');
      const retry = await archiveArtifacts(c.req);
      expect(retry.ok).toBe(false);
      expect(retry.skippedTargets).toEqual([]);
      expect(retry.failures[0]?.code).toBe('conflict_preserved');
      expect(fs.readFileSync(strayPath, 'utf8')).toBe('UNLISTED_EXTRA_FILE');
      expect(listTempLeftovers(c.root)).toEqual([]);
    }

    // Case 8: Same runId + jobName, but source directory gained an extra file since original archive
    {
      const c = await setupCase('src-drift');
      fs.writeFileSync(path.join(c.srcDir, 'extra_from_src.safetensors'), 'NEW_SRC_FILE', 'utf8');
      const retry = await archiveArtifacts(c.req);
      expect(retry.ok).toBe(false);
      expect(retry.skippedTargets).toEqual([]);
      expect(retry.failures[0]?.code).toBe('conflict_preserved');
      expect(readDirSorted(c.destDir)).toEqual([ARCHIVE_MANIFEST_FILENAME, 'config.json', 'model.safetensors']);
    }
  });

  it('protects partial targets 1 & 2 against B conflict while target 3 is unmounted, then verifies/skips 1 & 2 and completes target 3 after remount', async () => {
    const root = makeTmp('stelaxis-p12-0025-partial-');
    const localOut = path.join(root, 'out');
    const comfyLora = path.join(root, 'comfy');
    const cloudRoot = path.join(root, 'cloud-not-mounted');
    const srcA = path.join(root, 'srcA');
    const srcB = path.join(root, 'srcB');
    for (const dir of [localOut, comfyLora, srcA, srcB]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(srcA, 'first.safetensors'), 'PARTIAL_A_WEIGHTS', 'utf8');
    fs.writeFileSync(path.join(srcB, 'second.safetensors'), 'PARTIAL_B_WEIGHTS', 'utf8');

    const targets = { localOutputDir: localOut, comfyLoraDir: comfyLora, cloudDriveSubdir: 'models' };
    const reqA = { runId: 'runA-partial', jobName: 'partial-job', localArtifactDir: srcA, targets };
    const reqB = { runId: 'runB-partial', jobName: 'partial-job', localArtifactDir: srcB, targets };

    // 1) A archives target 1 & 2, fails target 3 (unmounted)
    const firstA = await archiveArtifacts(reqA, { cloudArchiveRootDir: cloudRoot });
    expect(firstA.ok).toBe(false);
    expect(firstA.destinations.map((d) => d.target).sort()).toEqual(['comfyLoraDir', 'localOutputDir']);
    expect(firstA.failures.map((f) => ({ target: f.target, code: f.code }))).toEqual([
      { target: 'cloudDriveSubdir', code: 'unconfigured' },
    ]);
    expect(fs.existsSync(cloudRoot)).toBe(false);
    expect(listTempLeftovers(root)).toEqual([]);

    const dirLocal = path.join(localOut, 'partial-job');
    const dirComfy = path.join(comfyLora, 'stelaxis', 'partial-job');
    const snapLocalManifest = fs.readFileSync(path.join(dirLocal, ARCHIVE_MANIFEST_FILENAME));
    const snapComfyManifest = fs.readFileSync(path.join(dirComfy, ARCHIVE_MANIFEST_FILENAME));

    // 2) B tries same jobName with different runId -> MUST preserve targets 1 & 2 and not mount target 3
    const tryB = await archiveArtifacts(reqB, { cloudArchiveRootDir: cloudRoot });
    expect(tryB.ok).toBe(false);
    expect(tryB.destinations).toEqual([]);
    expect(tryB.failures.filter((f) => f.code === 'conflict_preserved').map((f) => f.target).sort()).toEqual([
      'comfyLoraDir',
      'localOutputDir',
    ]);
    expect(fs.existsSync(cloudRoot)).toBe(false);
    expect(readDirSorted(dirLocal)).toEqual([ARCHIVE_MANIFEST_FILENAME, 'first.safetensors']);
    expect(readDirSorted(dirComfy)).toEqual([ARCHIVE_MANIFEST_FILENAME, 'first.safetensors']);
    expect(fs.readFileSync(path.join(dirLocal, ARCHIVE_MANIFEST_FILENAME)).equals(snapLocalManifest)).toBe(true);
    expect(fs.readFileSync(path.join(dirComfy, ARCHIVE_MANIFEST_FILENAME)).equals(snapComfyManifest)).toBe(true);
    expect(listTempLeftovers(root)).toEqual([]);

    // 3) Mount cloudRoot and retry A -> targets 1 & 2 verified and skipped, target 3 completed
    fs.mkdirSync(cloudRoot, { recursive: true });
    const retryA = await archiveArtifacts(reqA, { cloudArchiveRootDir: cloudRoot });
    expect(retryA.ok).toBe(true);
    expect(retryA.failures).toEqual([]);
    expect(retryA.destinations.map((d) => d.target).sort()).toEqual(['cloudDriveSubdir', 'comfyLoraDir', 'localOutputDir']);
    expect(retryA.skippedTargets.sort()).toEqual(['comfyLoraDir', 'localOutputDir']);

    const dirCloud = path.join(cloudRoot, 'models', 'partial-job');
    for (const dir of [dirLocal, dirComfy, dirCloud]) {
      expect(readDirSorted(dir)).toEqual([ARCHIVE_MANIFEST_FILENAME, 'first.safetensors']);
      expect(fs.readFileSync(path.join(dir, 'first.safetensors'), 'utf8')).toBe('PARTIAL_A_WEIGHTS');
      const m = JSON.parse(fs.readFileSync(path.join(dir, ARCHIVE_MANIFEST_FILENAME), 'utf8')) as { runId: string };
      expect(m.runId).toBe('runA-partial');
    }
    expect(listTempLeftovers(root)).toEqual([]);

    // 4) Subsequent replay of A skips all 3 targets
    const replayA = await archiveArtifacts(reqA, { cloudArchiveRootDir: cloudRoot });
    expect(replayA.ok).toBe(true);
    expect(replayA.skippedTargets.sort()).toEqual(['cloudDriveSubdir', 'comfyLoraDir', 'localOutputDir']);
  });

  it('evicts distinct cache revisions independently and atomically repairs equal-length corrupted cache entries', async () => {
    const root = makeTmp('stelaxis-p12-0025-cache-repair-');
    const cacheRoot = path.join(root, 'cache');
    const srcA = path.join(root, 'srcA');
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.mkdirSync(srcA, { recursive: true });
    fs.writeFileSync(path.join(srcA, 'first.safetensors'), 'payload one', 'utf8');

    const writeRev = (rev: string) =>
      writeCacheEntryAtomic({
        cacheRoot,
        keyInput: { sourceType: 'huggingface', repoOrUrl: 'example/unit', revision: rev },
        mode: 'repo',
        sourcePath: srcA,
      });

    const revA = await writeRev('a');
    const revB = await writeRev('b');
    expect(revA.written).toBe(true);
    expect(revB.written).toBe(true);
    expect(revA.cacheKey).not.toBe(revB.cacheKey);
    expect(inspectCacheVolume(cacheRoot).entryCount).toBe(2);

    // Evicting revision a leaves revision b valid and untouched
    expect(evictCacheEntry(cacheRoot, revA.cacheKey)).toBe(true);
    expect(inspectCacheVolume(cacheRoot).entryCount).toBe(1);
    expect(verifyCacheEntry(cacheRoot, revA.cacheKey).valid).toBe(false);
    expect(verifyCacheEntry(cacheRoot, revB.cacheKey).valid).toBe(true);

    // Equal-length corruption on revision b is detected and atomically repaired on re-write
    const weightB = path.join(revB.entryDir, 'first.safetensors');
    fs.writeFileSync(weightB, 'payload bad', 'utf8');
    expect(fs.statSync(weightB).size).toBe('payload one'.length);
    expect(verifyCacheEntry(cacheRoot, revB.cacheKey).valid).toBe(false);

    const repaired = await writeRev('b');
    expect(repaired.written).toBe(true);
    expect(repaired.preservedExisting).toBe(false);
    expect(verifyCacheEntry(cacheRoot, revB.cacheKey).valid).toBe(true);
    expect(fs.readFileSync(weightB, 'utf8')).toBe('payload one');
    expect(listTempLeftovers(cacheRoot)).toEqual([]);
  });
});
