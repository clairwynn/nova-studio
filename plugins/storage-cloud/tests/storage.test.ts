import {validateRedirectLocation} from '../src/urlGuard.js';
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
} from '../src/artifactArchiver.js';
import {
  CACHE_MODELS_DIRNAME,
  computeModelCacheKey,
  evictCacheEntry,
  verifyCacheEntry,
  writeCacheEntryAtomic,
} from '../src/cacheIndex.js';
import { createModelLibrary, ModelLibraryError, toModelAssetSource } from '../src/modelLibrary.js';
import {
  buildCleanupScript,
  buildRemoteDownloadScript,
  clampConcurrency,
  DownloadProgressParser,
  executeRemoteDownload,
  parseDownloadProgressLines,
  validateRemoteTargetDir,
} from '../src/remoteDownloader.js';
import { resolveTargetSession } from '../src/runtimeContext.js';
import serverPlugin from '../src/server.js';
import {
  buildSourceAuthHeaders,
  checkSourceAccess,
  resolveHfEndpoint,
  resolveModelAssetSource,
  sanitizeSecretText,
  SourceValidationError,
  validateHttpUrl,
} from '../src/sources.js';
import {
  DEFAULT_HF_ENDPOINT,
  HF_MIRROR_ENDPOINT,
  STORAGE_PLUGIN_ID,
} from '../src/types.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');
const tmpDirs: string[] = [];

const FAKE_HF = 'hf_test_secret_token_alpha_9911';
const FAKE_MS = 'ms_test_secret_token_beta_8822';
const FAKE_CIV = 'civ_test_secret_token_gamma_7733';
const ALL_SECRETS = [FAKE_HF, FAKE_MS, FAKE_CIV];

afterEach(() => {
  serverPlugin.deactivate?.();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTmp(prefix = 'stelaxis-p11-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeAsset(overrides: Partial<ModelAssetSource> = {}): ModelAssetSource {
  return {
    role: 'transformer',
    sourceType: 'huggingface',
    repoOrUrl: 'org/model-a',
    revision: 'main',
    targetSubdir: '',
    requiresAuth: false,
    ...overrides,
  };
}

function makeSession(overrides: Partial<ComputeSession> = {}): ComputeSession {
  return {
    id: 'sess-1',
    name: 'gpu-box-1',
    providerId: 'mock.compute',
    hardware: 'L4',
    status: 'running',
    ...overrides,
  };
}

function makeFakeCompute(opts: {
  sessions?: ComputeSession[];
  execImpl?: (script: string, execOpts?: ExecOptions) => Promise<ExecResult>;
  uploadImpl?: (localPath: string, remotePath: string) => Promise<void>;
} = {}) {
  const uploaded: { remotePath: string; content: string; localExistedAfter?: boolean }[] = [];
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
    uploadFile: async (_session, localPath, remotePath) => {
      const content = fs.readFileSync(localPath, 'utf8');
      uploaded.push({ remotePath, content });
      if (opts.uploadImpl) await opts.uploadImpl(localPath, remotePath);
    },
    downloadFile: async () => {},
    openPortForward: async () => { throw new Error('unused'); },
    closePortForward: async () => {},
  };
  return { provider, uploaded, execCalls };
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
  const warnings: string[] = [];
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
    logger: {
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: () => {},
    },
    events: {
      emit: (ev) => emitted.push(ev),
      on: () => noopDisp,
    },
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
      return {
        dispose: () => {
          const i = routes.indexOf(r);
          if (i >= 0) routes.splice(i, 1);
        },
      };
    },
    registerInterval: () => noopDisp,
    registerDiagnostic: (fn) => {
      diagnostics.push(fn);
      return {
        dispose: () => {
          const i = diagnostics.indexOf(fn);
          if (i >= 0) diagnostics.splice(i, 1);
        },
      };
    },
  };

  const findRoute = (method: PluginRouteDefinition['method'], routePath: string) => {
    const found = routes.find((r) => r.method === method && r.path === routePath);
    if (!found) throw new Error(`Missing route ${method} ${routePath}`);
    return found;
  };

  return { ctx, manifest, routes, diagnostics, emitted, warnings, storageProviders, computeMap, findRoute };
}

function assertNoSecrets(text: string): void {
  for (const secret of ALL_SECRETS) {
    expect(text).not.toContain(secret);
  }
}

function makeFakeResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

describe('P11 sources: 4 providers, injection, traversal & SSRF defense', () => {
  it('resolves HuggingFace, HF-Mirror, ModelScope, Civitai, and direct URLs accurately', () => {
    const hf = resolveModelAssetSource(makeAsset({ filename: 'sub/model.safetensors', targetSubdir: 'ckpt' }));
    expect(hf.authKind).toBe('hf');
    expect(hf.probeUrl).toBe(`${DEFAULT_HF_ENDPOINT}/org/model-a/resolve/main/sub/model.safetensors`);
    expect(hf.targetRelPath).toBe('ckpt/sub/model.safetensors');

    const hfMirror = resolveModelAssetSource(makeAsset({ filename: 'm.safetensors' }), { preferMirror: true });
    expect(hfMirror.hfEndpoint).toBe(HF_MIRROR_ENDPOINT);
    expect(hfMirror.sourceLabel).toContain('HF-Mirror');
    expect(resolveHfEndpoint(HF_MIRROR_ENDPOINT, false)).toBe(HF_MIRROR_ENDPOINT);

    const hfUrl = resolveModelAssetSource(makeAsset({ repoOrUrl: 'https://hf-mirror.com/org/repo-b' }));
    expect(hfUrl.hfRepoId).toBe('org/repo-b');

    const ms = resolveModelAssetSource(makeAsset({ sourceType: 'modelscope', repoOrUrl: 'https://modelscope.cn/models/ali/demo', filename: 'w.bin' }));
    expect(ms.authKind).toBe('modelscope');
    expect(ms.msRepoId).toBe('ali/demo');
    expect(ms.probeUrl).toBe('https://modelscope.cn/api/v1/models/ali/demo/repo?Revision=main&FilePath=w.bin');

    const civId = resolveModelAssetSource(makeAsset({ sourceType: 'civitai', repoOrUrl: 'civitai:123456' }));
    expect(civId.authKind).toBe('civitai');
    expect(civId.civitaiModelVersionId).toBe('123456');
    expect(civId.downloadUrl).toBe('https://civitai.com/api/download/models/123456');

    const civUrl = resolveModelAssetSource(makeAsset({ sourceType: 'civitai', repoOrUrl: 'https://civitai.com/api/download/models/789' }));
    expect(civUrl.civitaiModelVersionId).toBe('789');

    const direct = resolveModelAssetSource(makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://cdn.example.com/a/b.safetensors' }));
    expect(direct.authKind).toBe('none');
    expect(direct.targetRelPath).toBe('b.safetensors');
  });

  it('rejects local_path, invalid repos, shell injection, path traversal, non-http(s), and SSRF', () => {
    expect(() => resolveModelAssetSource(makeAsset({ sourceType: 'local_path', repoOrUrl: '/tmp/a.safetensors' }))).toThrow(SourceValidationError);
    expect(() => resolveModelAssetSource(makeAsset({ repoOrUrl: 'invalid-no-slash' }))).toThrow(SourceValidationError);
    expect(() => resolveModelAssetSource(makeAsset({ repoOrUrl: 'https://evil.example.com/org/repo' }))).toThrow(SourceValidationError);
    expect(() => resolveModelAssetSource(makeAsset({ sourceType: 'civitai', repoOrUrl: 'http://civitai.com/api/download/models/1' }))).toThrow(SourceValidationError);
    expect(() => resolveModelAssetSource(makeAsset({ sourceType: 'civitai', repoOrUrl: `https://civitai.com/api/download/models/1?token=${FAKE_CIV}` }))).toThrow(SourceValidationError);

    for (const bad of ['org/a;id', 'org/a|cat', 'org/$(whoami)', 'org/`id`', 'org/a&b', 'org/a\nb', "org/a'b", 'org/a"b']) {
      expect(() => resolveModelAssetSource(makeAsset({ repoOrUrl: bad }))).toThrow(SourceValidationError);
    }
    expect(() => resolveModelAssetSource(makeAsset({ filename: '../secret.txt' }))).toThrow(SourceValidationError);
    expect(() => resolveModelAssetSource(makeAsset({ targetSubdir: '/etc' }))).toThrow(SourceValidationError);
    expect(() => resolveModelAssetSource(makeAsset({ revision: 'main;rm' }))).toThrow(SourceValidationError);
    expect(() => resolveModelAssetSource(makeAsset({ revision: '../main' }))).toThrow(SourceValidationError);

    const badUrls = [
      'file:///etc/passwd',
      'ftp://example.com/model.safetensors',
      'javascript:alert(1)',
      'ssh://example.com/repo',
      'https://user:pass@example.com/model.bin',
      'https://example.com/models/%2e%2e/secret',
      'http://localhost/m.bin',
      'http://sub.localhost/m.bin',
      'http://127.0.0.1/m.bin',
      'http://127.0.0.2:8080/m.bin',
      'http://0.0.0.0/m.bin',
      'http://10.0.0.1/m.bin',
      'http://172.16.0.1/m.bin',
      'http://172.31.255.1/m.bin',
      'http://192.168.1.1/m.bin',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1/m.bin',
      'http://[::1]/m.bin',
      'http://[::]/m.bin',
      'http://[fc00::1]/m.bin',
      'http://[fe80::1]/m.bin',
      'http://[::ffff:127.0.0.1]/m.bin',
      'http://metadata.google.internal/m.bin',
      'http://2130706433/m.bin',
      'http://0x7f000001/m.bin',
    ];
    for (const url of badUrls) {
      expect(() => validateHttpUrl(url), url).toThrow(SourceValidationError);
    }

    expect(() => validateRemoteTargetDir('relative/path')).toThrow(SourceValidationError);
    expect(() => validateRemoteTargetDir('/')).toThrow(SourceValidationError);
    expect(() => validateRemoteTargetDir('/content/../root')).toThrow(SourceValidationError);
    expect(() => validateRemoteTargetDir('/content/a;id')).toThrow(SourceValidationError);
  });
});

describe('P11 credential isolation, secret temp file trap, SHA-256 & abort cleanup', () => {
  it('keeps private probes on the official origin and anonymous probes on the mirror', async () => {
    const calls: Array<[string, boolean]> = [];
    for (const token of [FAKE_HF, undefined]) {
      const response = await checkSourceAccess({sourceType:'huggingface',repoOrUrl:'demo/repo',preferMirror:true,
        filename:'toy.safetensors',token,fetchImpl: async (url,options) => {
          calls.push([new URL(url).origin, new Headers(options?.headers).has('authorization')]);
          return makeFakeResponse(200);
        }});
      expect(response.ok).toBe(true);
    }
    expect(calls).toEqual([['https://huggingface.co',true],['https://hf-mirror.com',false]]);
    for (const url of ['https://hf-mirror.com/path','https://huggingface.co:8443/path','https://example.test/']) {
      expect(()=>buildSourceAuthHeaders({authKind:'hf',probeUrl:url},{hfToken:FAKE_HF})).toThrow('官方源站');
    }
  });

  it('isolates auth headers per source kind and blocks CRLF header injection', () => {
    const creds = { hfToken: FAKE_HF, modelscopeToken: FAKE_MS, civitaiToken: FAKE_CIV };
    expect(buildSourceAuthHeaders({ authKind: 'hf' }, creds)).toEqual({ Authorization: `Bearer ${FAKE_HF}` });
    expect(buildSourceAuthHeaders({ authKind: 'modelscope' }, creds)).toEqual({ Authorization: `Bearer ${FAKE_MS}` });
    expect(buildSourceAuthHeaders({ authKind: 'civitai' }, creds)).toEqual({ Authorization: `Bearer ${FAKE_CIV}` });
    expect(buildSourceAuthHeaders({ authKind: 'none' }, creds)).toEqual({});
    expect(() => buildSourceAuthHeaders({ authKind: 'hf' }, { hfToken: 'bad\r\nInject: 1' })).toThrow(SourceValidationError);
  });

  it('builds isolated secret-file script with chmod 0600, EXIT trap, SHA-256 gate, and zero plaintext tokens', () => {
    const sha = 'a'.repeat(64);
    const hfPlan = resolveModelAssetSource(makeAsset({ role: 'transformer', filename: 'model.safetensors', sha256: sha }));
    const civPlan = resolveModelAssetSource(makeAsset({ role: 'lora_base', sourceType: 'civitai', repoOrUrl: '5555' }));
    const built = buildRemoteDownloadScript({
      taskId: 'task_test_01',
      plans: [hfPlan, civPlan],
      remoteTargetDir: '/content/models',
      concurrency: 99,
      credentials: { hfToken: FAKE_HF, modelscopeToken: FAKE_MS, civitaiToken: FAKE_CIV },
    });

    expect(built.concurrency).toBe(16);
    expect(clampConcurrency(0)).toBe(1);
    expect(clampConcurrency(undefined)).toBe(8);
    expect(built.secretFilePath).toBe('/tmp/.stelaxis_dl_secrets_task_test_01');
    expect(built.script).toContain('chmod 0600 "$SECRET_FILE"');
    expect(built.script).toContain('umask 077');
    expect(built.script).toMatch(/trap 'rm -f .*\/tmp\/\.stelaxis_dl_secrets_task_test_01.*' EXIT INT TERM/);
    assertNoSecrets(built.script);

    const b64Match = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(built.script);
    expect(b64Match).not.toBeNull();
    const decodedTasks = Buffer.from(b64Match![1]!, 'base64').toString('utf8');
    assertNoSecrets(decodedTasks);
    expect(decodedTasks).toContain(sha);

    // Quarantine a failed part before replacing the destination.
    expect(built.script).not.toContain('rm -rf "$final_path"');
    const fnStart = built.script.indexOf('def verify_and_publish(t, idx):');
    const shaIdx = built.script.indexOf('expected_sha and actual != expected_sha', fnStart);
    const rmIdx = built.script.indexOf('os.rename(part,failed)', shaIdx);
    const failIdx = built.script.indexOf('raise RuntimeError', rmIdx);
    const replaceIdx = built.script.indexOf('os.replace(part, final_path)', fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(shaIdx).toBeGreaterThan(fnStart);
    expect(rmIdx).toBeGreaterThan(shaIdx);
    expect(failIdx).toBeGreaterThan(rmIdx);
    expect(replaceIdx).toBeGreaterThan(failIdx);
    expect(built.script).toContain('atomic_swap_dir(part, final_path, backup_path)');
    expect(built.script).toContain('os.rename(backup_path, final_path)');
    expect(built.script).toContain('ThreadPoolExecutor(max_workers=conc)');
    expect(built.script).toContain('class Redirect(urllib.request.HTTPRedirectHandler)');
    expect(built.script).not.toContain('subprocess.run(cmd + [url]');
    expect(built.script).not.toContain('header=Authorization');
    expect(built.script).toContain('add_unredirected_header("Authorization"');
    expect(built.script).toContain('except BaseException:');
    expect(built.script).toContain('received!=expected');
    expect(built.script).toContain('os.path.getsize(out_path)!=abs(length)');
    expect(built.script).toContain('emit(role, 0, 0, 0, "failed")');
    expect(built.script).toContain('HubApi(endpoint="https://modelscope.cn")');
    expect(built.script).toContain('api.get_cookies(tok)');
    expect(built.script).not.toContain('.login(tok)');
    expect(buildCleanupScript(['/tmp/.stelaxis_dl_secrets_t1'])).not.toContain('|| true');
    expect(buildCleanupScript(['/tmp/.stelaxis_dl_secrets_t1'])).not.toContain('2>/dev/null');
    expect(buildCleanupScript(['/tmp/model@v1+fp16.part'])).toContain('/tmp/model@v1+fp16.part');
  });

  it('never leaks HF token to Civitai/direct downloads, cleans local temp secret, and redacts stderr', async () => {
    const fake = makeFakeCompute({
      execImpl: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: `failed with ${FAKE_CIV} Bearer ${FAKE_HF}` }),
    });
    const res = await executeRemoteDownload({
      computeProvider: fake.provider,
      taskId: 'iso_civ_01',
      modelscopeToken: FAKE_MS,
      request: {
        session: makeSession(),
        assets: [
          makeAsset({ role: 'lora_base', sourceType: 'civitai', repoOrUrl: '9001', requiresAuth:true }),
          makeAsset({ role: 'vae', sourceType: 'direct_url', repoOrUrl: 'https://cdn.example.com/vae.safetensors' }),
        ],
        remoteTargetDir: '/content/models',
        hfToken: FAKE_HF,
        civitaiToken: FAKE_CIV,
      },
    });
    expect(res.ok).toBe(false);
    expect(res.resolvedPaths).toEqual({});
    expect(fake.uploaded).toHaveLength(1);
    expect(JSON.parse(fake.uploaded[0]!.content)).toEqual({ CIVITAI_TOKEN: FAKE_CIV });
    expect(fs.existsSync(path.join(os.tmpdir(), 'stelaxis-dl-secret-iso_civ_01.json'))).toBe(false);
    assertNoSecrets(res.error ?? '');
    assertNoSecrets(fake.execCalls[0]!.script);

    // Direct-only download uploads NO secret file at all
    const directFake = makeFakeCompute();
    const directRes = await executeRemoteDownload({
      computeProvider: directFake.provider,
      modelscopeToken: FAKE_MS,
      request: {
        session: makeSession(),
        assets: [makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://cdn.example.com/a.safetensors' })],
        remoteTargetDir: '/content/models',
        hfToken: FAKE_HF,
        civitaiToken: FAKE_CIV,
      },
    });
    expect(directRes.ok).toBe(true);
    expect(directFake.uploaded).toHaveLength(0);

    // Upload failure also deletes local temp secret file and redacts error
    const failUpload = makeFakeCompute({
      uploadImpl: async () => { throw new Error(`upload failed ${FAKE_HF}`); },
    });
    const upRes = await executeRemoteDownload({
      computeProvider: failUpload.provider,
      taskId: 'up_fail_01',
      request: {
        session: makeSession(),
        assets: [makeAsset({requiresAuth:true})],
        remoteTargetDir: '/content/models',
        hfToken: FAKE_HF,
      },
    });
    expect(upRes.ok).toBe(false);
    assertNoSecrets(upRes.error ?? '');
    expect(fs.existsSync(path.join(os.tmpdir(), 'stelaxis-dl-secret-up_fail_01.json'))).toBe(false);
    expect(failUpload.execCalls.some((c) => c.opts?.ignoreCancel === true && c.script.includes('/tmp/.stelaxis_dl_secrets_up_fail_01'))).toBe(true);

    // Token with CRLF control characters rejected before uploading secret file (blocks aria_conf header injection)
    const crlfFake = makeFakeCompute();
    const crlfRes = await executeRemoteDownload({
      computeProvider: crlfFake.provider,
      taskId: 'crlf_tok_01',
      request: {
        session: makeSession(),
        assets: [makeAsset({requiresAuth:true})],
        remoteTargetDir: '/content/models',
        hfToken: 'hf_bad\r\ninject=1',
      },
    });
    expect(crlfRes.ok).toBe(false);
    expect(crlfFake.uploaded).toHaveLength(0);
    expect(crlfFake.execCalls).toHaveLength(0);
    expect(crlfRes.error).not.toContain('inject=1');
  });

  it('aborts cleanly on AbortSignal and invokes remote cleanup with ignoreCancel: true', async () => {
    const preAbort = new AbortController();
    preAbort.abort();
    const preFake = makeFakeCompute();
    const preRes = await executeRemoteDownload({
      computeProvider: preFake.provider,
      request: { session: makeSession(), assets: [makeAsset()], remoteTargetDir: '/content/models', signal: preAbort.signal },
    });
    expect(preRes.ok).toBe(false);
    expect(preFake.execCalls).toHaveLength(0);

    const midAbort = new AbortController();
    const midFake = makeFakeCompute({
      execImpl: async (_script, execOpts) => {
        if (execOpts?.ignoreCancel) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        midAbort.abort();
        throw new Error('aborted');
      },
    });
    const midRes = await executeRemoteDownload({
      computeProvider: midFake.provider,
      taskId: 'abort_task_1',
      request: { session: makeSession(), assets: [makeAsset()], remoteTargetDir: '/content/models', signal: midAbort.signal },
    });
    expect(midRes.ok).toBe(false);
    expect(midFake.execCalls).toHaveLength(2);
    expect(midFake.execCalls[1]!.opts?.ignoreCancel).toBe(true);
    expect(midFake.execCalls[1]!.script).toContain('rm -rf');
    expect(midFake.execCalls[1]!.script).toContain('/tmp/.stelaxis_dl_secrets_abort_task_1');
    expect(midFake.execCalls[1]!.script).toContain('.stage.abort_task_1.0');
    expect(buildCleanupScript(['/content/../bad', '/tmp/ok.part'])).not.toContain('../bad');

    // Single-file abort uses .part.<taskId>.<idx>
    const fileAbort = new AbortController();
    const fileFake = makeFakeCompute({
      execImpl: async (_script, execOpts) => {
        if (execOpts?.ignoreCancel) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        fileAbort.abort();
        throw new Error('aborted');
      },
    });
    await executeRemoteDownload({
      computeProvider: fileFake.provider,
      taskId: 'abort_task_2',
      request: {
        session: makeSession(),
        assets: [makeAsset({ filename: 'model.safetensors' })],
        remoteTargetDir: '/content/models',
        signal: fileAbort.signal,
      },
    });
    expect(fileFake.execCalls[1]!.script).toContain('.part.abort_task_2.0');
  });
});

describe('P11 progress parsing, missing compute, and no fake P12 archive', () => {
  it('parses chunk-split, multi-line, CR-prefixed, and noisy __STELAXIS_DL__ output and emits events', async () => {
    const parser = new DownloadProgressParser();
    expect(parser.feed('noise line\n__STELAXIS_D')).toEqual([]);
    expect(parser.feed('L__ {"role":"transformer","down')).toEqual([]);
    const p1 = parser.feed(
      'loaded":50,"total":100,"speed":25,"stage":"downloading"}\n' +
      '__STELAXIS_DL__ {bad json\n' +
      '__STELAXIS_DL__ {"role":"vae","downloaded":-1,"total":10,"stage":"downloading"}\n' +
      '__STELAXIS_DL__ {"role":"vae","downloaded":10,"total":10,"stage":"bogus"}\n' +
      'bar\r__STELAXIS_DL__ {"role":"vae","downloadedBytes":20,"totalBytes":40,"speedBytesPerSec":5,"stage":"verifying"}\r\n',
    );
    expect(p1).toEqual([
      { role: 'transformer', downloadedBytes: 50, totalBytes: 100, speedBytesPerSec: 25, stage: 'downloading', cacheHit: false },
      { role: 'vae', downloadedBytes: 20, totalBytes: 40, speedBytesPerSec: 5, stage: 'verifying', cacheHit: false },
    ]);
    parser.feed('__STELAXIS_DL__ {"role":"transformer","downloaded":100,"total":100,"speed":0,"stage":"done"}');
    expect(parser.flush()).toEqual([
      { role: 'transformer', downloadedBytes: 100, totalBytes: 100, speedBytesPerSec: 0, stage: 'done', cacheHit: false },
    ]);
    expect(parseDownloadProgressLines(['__STELAXIS_DL__ {"role":"transformer","total":10,"stage":"done"}'])).toEqual([]);

    const emitted: Extract<StelaxisEvent, { type: 'storage.download.progress' }>[] = [];
    const seen: number[] = [];
    const fake = makeFakeCompute({
      execImpl: async (_s, eo) => {
        eo?.onOutput?.('booting...\n__STELAXIS_DL__ {"role":"trans');
        eo?.onOutput?.('former","downloaded":60,"total":100,"speed":20,"stage":"downloading"}\n');
        eo?.onOutput?.('__STELAXIS_DL__ {"role":"transformer","downloaded":100,"total":100,"speed":0,"stage":"done"}');
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const res = await executeRemoteDownload({
      computeProvider: fake.provider,
      runId: 'run-42',
      onEmitEvent: (ev) => emitted.push(ev),
      request: {
        session: makeSession(),
        assets: [makeAsset({ filename: 't.safetensors' })],
        remoteTargetDir: '/content/models',
        onProgress: (p) => seen.push(p.downloadedBytes),
      },
    });
    expect(res.ok).toBe(true);
    expect(res.downloadedBytes).toBe(100);
    expect(seen).toEqual([60, 100]);
    expect(emitted.map((e) => e.progress.stage)).toEqual(['downloading', 'done']);
    expect(emitted[0]!.runId).toBe('run-42');
  });

  it('fails explicitly without compute provider or running session, and guards empty/valid P12 cache & archive entrypoints', async () => {
    const noCompute = await executeRemoteDownload({
      computeProvider: null,
      request: { session: makeSession(), assets: [makeAsset()], remoteTargetDir: '/content/models' },
    });
    expect(noCompute.ok).toBe(false);
    expect(noCompute.error).toMatch(/算力提供器/);

    const stoppedFake = makeFakeCompute();
    const stopped = await executeRemoteDownload({
      computeProvider: stoppedFake.provider,
      request: { session: makeSession({ status: 'stopped' }), assets: [makeAsset()], remoteTargetDir: '/content/models' },
    });
    expect(stopped.ok).toBe(false);
    expect(stopped.error).toMatch(/运行中/);

    const dataDir = makeTmp('stelaxis-p11-p12-');
    const emptyArt = path.join(dataDir, 'empty-art');
    const localArt = path.join(dataDir, 'art');
    const outDir = path.join(dataDir, 'out');
    const comfyDir = path.join(dataDir, 'comfy');
    fs.mkdirSync(emptyArt, { recursive: true });
    fs.mkdirSync(localArt, { recursive: true });
    fs.writeFileSync(path.join(localArt, 'model.safetensors'), 'dummy');

    const h = createHarness({ dataDir });
    serverPlugin.activate(h.ctx);
    const sp = h.storageProviders.get(STORAGE_PLUGIN_ID)!;
    expect(await sp.listCachedModels()).toEqual([]);
    expect(await sp.evictCacheEntry('some-key')).toBe(false);

    // Empty artifact directory is still strictly rejected without creating target directories
    const emptyArc = await sp.archiveArtifacts({
      localArtifactDir: emptyArt,
      runId: 'r0',
      jobName: 'empty-job',
      targets: { localOutputDir: outDir, comfyLoraDir: comfyDir },
    });
    expect(emptyArc.ok).toBe(false);
    expect(emptyArc.destinations).toEqual([]);
    expect(fs.existsSync(outDir)).toBe(false);
    expect(fs.existsSync(comfyDir)).toBe(false);

    // Valid artifact directory archives atomically isolated by jobName in P12
    const arc = await sp.archiveArtifacts({
      localArtifactDir: localArt,
      runId: 'r1',
      jobName: 'job1',
      targets: { localOutputDir: outDir, comfyLoraDir: comfyDir },
    });
    expect(arc.ok).toBe(true);
    expect(arc.destinations).toHaveLength(2);
    expect(fs.readFileSync(path.join(outDir, 'job1', 'model.safetensors'), 'utf8')).toBe('dummy');
    expect(fs.readFileSync(path.join(comfyDir, 'stelaxis', 'job1', 'model.safetensors'), 'utf8')).toBe('dummy');
  });
});

describe('P11 modelLibrary, checkSourceAccess, plugin lifecycle & client invariants', () => {
  it('persists modelLibrary atomically, rejects duplicates/invalid entries, and recovers from corrupt JSON', () => {
    const dataDir = makeTmp('stelaxis-p11-lib-');
    const warns: string[] = [];
    const lib = createModelLibrary({ dataDir, logger: { info: () => {}, warn: (m) => warns.push(m), error: () => {} } });
    const a = lib.add({ name: 'Flux Dev', category: 'base_model', sourceType: 'huggingface', repoOrUrl: 'org/flux', tags: ['bf16'] });
    const a2 = lib.add({ name: 'Flux Dev', category: 'base_model', sourceType: 'huggingface', repoOrUrl: 'org/flux-2' });
    expect(a2.id).not.toBe(a.id);
    expect(() => lib.add({ id: a.id, name: 'Dup', sourceType: 'huggingface', repoOrUrl: 'org/dup' })).toThrow(ModelLibraryError);
    try { lib.add({ id: a.id, name: 'Dup', sourceType: 'huggingface', repoOrUrl: 'org/dup' }); } catch (e) { expect((e as ModelLibraryError).status).toBe(409); }
    expect(() => lib.add({ name: 'Bad', sourceType: 'direct_url', repoOrUrl: 'http://127.0.0.1/x.bin' })).toThrow(ModelLibraryError);
    expect(() => lib.add({ name: 'Bad2', sourceType: 'huggingface', repoOrUrl: 'org/a;id' })).toThrow(ModelLibraryError);
    expect(() => lib.add({ name: 'Bad3', sourceType: 'huggingface', repoOrUrl: 'org/a', filename: '../evil' })).toThrow(ModelLibraryError);
    expect(() => lib.add({ name: 'Bad4', sourceType: 'direct_url', repoOrUrl: 'https://[::127.0.0.1]/m.bin' })).toThrow(ModelLibraryError);
    expect(() => lib.add({ name: 'Bad5', sourceType: 'direct_url', repoOrUrl: 'https://example.com/a/%2e%2e%2fb' })).toThrow(ModelLibraryError);
    expect(() => lib.add({ name: 'Bad6', sourceType: 'civitai', repoOrUrl: 'http://civitai.com/api/download/models/1' })).toThrow(ModelLibraryError);
    expect(() => lib.add({ name: 'Bad7', sourceType: 'civitai', repoOrUrl: `https://civitai.com/api/download/models/1?token=${FAKE_CIV}` })).toThrow(ModelLibraryError);

    const reloaded = createModelLibrary({ dataDir });
    expect(reloaded.list()).toHaveLength(2);
    expect(reloaded.list({ query: 'bf16' }).map((e) => e.id)).toEqual([a.id]);
    expect(toModelAssetSource(a).repoOrUrl).toBe('org/flux');
    expect(reloaded.remove(a.id)).toBe(true);
    expect(reloaded.remove(a.id)).toBe(false);
    expect(fs.readdirSync(dataDir).some((n) => n.endsWith('.tmp'))).toBe(false);

    const validRaw = reloaded.get(a2.id);
    expect(validRaw).not.toBeNull();

    fs.writeFileSync(lib.filePath, '{corrupt json', 'utf8');
    expect(lib.list()).toEqual([]);
    expect(warns.length).toBeGreaterThan(0);

    fs.writeFileSync(lib.filePath, JSON.stringify({ sources: [validRaw, validRaw, { id: 'BAD ID', name: '' }] }), 'utf8');
    expect(lib.list().map((e) => e.id)).toEqual([a2.id]);
  });

  it('checks source access with fake fetchImpl without leaking tokens or following SSRF redirects', async () => {
    const calls: { url: string; auth?: string; method?: string; redirect?: RequestRedirect }[] = [];
    const fakeFetch = (status: number, headers: Record<string, string> = {}) => async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      calls.push({ url, auth: h.get('authorization') ?? undefined, method: init?.method, redirect: init?.redirect });
      return makeFakeResponse(status, headers);
    };

    const hfOk = await checkSourceAccess({ sourceType: 'huggingface', repoOrUrl: 'org/model', token: FAKE_HF, fetchImpl: fakeFetch(200) });
    expect(hfOk.ok).toBe(true);
    expect(calls[0]).toMatchObject({ method: 'HEAD', redirect: 'manual', auth: `Bearer ${FAKE_HF}` });

    const dirOk = await checkSourceAccess({ sourceType: 'direct_url', repoOrUrl: 'https://cdn.example.com/a.bin', token: FAKE_HF, fetchImpl: fakeFetch(200) });
    expect(dirOk.ok).toBe(true);
    expect(calls[1]!.auth).toBeUndefined();

    const ssrfRedir = await checkSourceAccess({ sourceType: 'direct_url', repoOrUrl: 'https://cdn.example.com/r', fetchImpl: fakeFetch(302, { location: 'http://169.254.169.254/latest' }) });
    expect(ssrfRedir.ok).toBe(false);
    const protoRelRedir = await checkSourceAccess({ sourceType: 'direct_url', repoOrUrl: 'https://cdn.example.com/r', fetchImpl: fakeFetch(302, { location: '//169.254.169.254/latest' }) });
    expect(protoRelRedir.ok).toBe(false);
    const fileRedir = await checkSourceAccess({ sourceType: 'direct_url', repoOrUrl: 'https://cdn.example.com/r', fetchImpl: fakeFetch(302, { location: 'file:///etc/passwd' }) });
    expect(fileRedir.ok).toBe(false);

    const failThrow = await checkSourceAccess({
      sourceType: 'civitai',
      repoOrUrl: '1234',
      token: FAKE_CIV,
      fetchImpl: async () => { throw new Error(`network fail Bearer ${FAKE_CIV}`); },
    });
    expect(failThrow.ok).toBe(false);
    assertNoSecrets(failThrow.detail);
    assertNoSecrets(sanitizeSecretText(`url?token=${FAKE_HF} ${FAKE_MS}`, ALL_SECRETS));
  });

  it('registers manifest, provider, V3 routes, diagnostics, supports hot reload, and validates client constraints', async () => {
    const dataDir = makeTmp('stelaxis-p11-srv-');
    const fake = makeFakeCompute();
    const h = createHarness({
      dataDir,
      pluginSettings: { hfEndpoint: HF_MIRROR_ENDPOINT, civitaiToken: FAKE_CIV, modelscopeToken: FAKE_MS, downloadConcurrency: 4 },
      coreSettings: { hfToken: FAKE_HF },
      computeProviders: [fake.provider],
    });
    expect(h.manifest.id).toBe(STORAGE_PLUGIN_ID);
    expect(h.manifest.apiVersion).toBe('3');
    expect(h.manifest.category).toBe('storage');
    expect(h.manifest.contributes.group).toBe('storage');
    expect(h.manifest.contributes.navItems[0]?.section).toBe('assets');

    serverPlugin.activate(h.ctx);
    expect(h.storageProviders.has(STORAGE_PLUGIN_ID)).toBe(true);
    expect(h.routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'DELETE /cache/:key',
      'DELETE /sources/:id',
      'GET /cache',
      'GET /sources',
      'GET /catalog/search','GET /catalog/files','GET /catalog/inspect','POST /catalog/verify',
      'POST /archive',
      'POST /check-access',
      'POST /download-to-session',
      'POST /sources',
      'GET /queue','POST /queue/:id/pause','POST /queue/:id/resume','POST /queue/:id/cancel','POST /queue/:id/retry',
      'POST /upload-to-session','POST /sources/:id/probe','POST /sources/:id/enqueue',
      'PATCH /cache/mode','POST /cache/purge-corrupt','GET /artifacts','GET /artifacts/:id/manifest',
      'PATCH /artifacts/:id/meta','GET /artifacts/:id/preview','DELETE /artifacts/:id',
      'POST /artifacts/:id/open-folder','POST /artifacts/:id/push-comfy',
    ].sort());

    const diagItems = await h.diagnostics[0]!();
    expect(diagItems.length).toBeGreaterThanOrEqual(2);
    assertNoSecrets(JSON.stringify(diagItems));

    const listRes = await h.findRoute('GET', '/sources').handler(makeReq());
    expect(listRes.status).toBe(200);
    assertNoSecrets(JSON.stringify(listRes.body));
    expect((listRes.body as { status: { usingMirror: boolean; hfTokenConfigured: boolean; civitaiTokenConfigured: boolean } }).status).toMatchObject({
      usingMirror: true, hfTokenConfigured: true, civitaiTokenConfigured: true,
    });

    const badPost = await h.findRoute('POST', '/sources').handler(makeReq({ method: 'POST', body: { name: 'Evil', sourceType: 'direct_url', repoOrUrl: 'http://127.0.0.1/x' } }));
    expect(badPost.status).toBe(400);
    const created = await h.findRoute('POST', '/sources').handler(makeReq({ method: 'POST', body: { id: 'flux-main', name: 'Flux', sourceType: 'huggingface', repoOrUrl: 'org/flux' } }));
    expect(created.status).toBe(201);
    const dup = await h.findRoute('POST', '/sources').handler(makeReq({ method: 'POST', body: { id: 'flux-main', name: 'Flux', sourceType: 'huggingface', repoOrUrl: 'org/flux' } }));
    expect(dup.status).toBe(409);

    const chkMissing = await h.findRoute('POST', '/check-access').handler(makeReq({ method: 'POST', body: { sourceId: 'missing-id' } }));
    expect(chkMissing.status).toBe(404);
    const chkBad = await h.findRoute('POST', '/check-access').handler(makeReq({ method: 'POST', body: { sourceType: 'direct_url', repoOrUrl: 'http://169.254.169.254/' } }));
    expect(chkBad.status).toBe(400);

    const dlRes = await h.findRoute('POST', '/download-to-session').handler(makeReq({ method: 'POST', body: { sourceIds: ['flux-main'] } }));
    expect(dlRes.status).toBe(200);

    // Pre-aborted HTTP request signal immediately cancels download without invoking exec
    const preAbortedCtrl = new AbortController();
    preAbortedCtrl.abort();
    const preAbortCalls = fake.execCalls.length;
    const preAbortDl = await h.findRoute('POST', '/download-to-session').handler(makeReq({ method: 'POST', body: { sourceIds: ['flux-main'] }, signal: preAbortedCtrl.signal }));
    expect(preAbortDl.status).toBe(502);
    expect((preAbortDl.body as { ok: boolean }).ok).toBe(false);
    expect(fake.execCalls.length).toBe(preAbortCalls);

    // No compute provider returns 400 cleanly via REST route
    const noCompH = createHarness({ dataDir, computeProviders: [] });
    serverPlugin.deactivate?.();
    serverPlugin.activate(noCompH.ctx);
    const noCompDl = await noCompH.findRoute('POST', '/download-to-session').handler(makeReq({ method: 'POST', body: { sourceIds: ['flux-main'] } }));
    expect(noCompDl.status).toBe(400);
    expect((noCompDl.body as { error?: string }).error).toMatch(/算力提供器/);

    // Hot reload & deactivate aborts in-flight download controller cleanly
    const abortFake = makeFakeCompute({
      execImpl: async (_s, eo) => {
        if (eo?.ignoreCancel) return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        return await new Promise<ExecResult>((resolve) => {
          eo?.signal?.addEventListener('abort', () => resolve({ ok: false, exitCode: 130, stdout: '', stderr: 'aborted' }), { once: true });
        });
      },
    });
    const hotH = createHarness({ dataDir, computeProviders: [abortFake.provider] });
    serverPlugin.deactivate?.();
    serverPlugin.activate(hotH.ctx);
    expect(hotH.storageProviders.has(STORAGE_PLUGIN_ID)).toBe(true);
    const inflight = hotH.findRoute('POST', '/download-to-session').handler(makeReq({ method: 'POST', body: { sourceIds: ['flux-main'] } }));
    await new Promise((r) => setTimeout(r, 20));
    serverPlugin.deactivate?.();
    const abortedRes = await inflight;
    expect(abortedRes.status).toBe(502);
    expect((abortedRes.body as { ok: boolean }).ok).toBe(false);
    expect(abortFake.execCalls.some((c) => c.opts?.ignoreCancel === true && c.script.includes('rm -rf'))).toBe(true);

    // Re-activate preserves persisted sources.json and restores DELETE route
    const h2 = createHarness({ dataDir, computeProviders: [fake.provider] });
    serverPlugin.activate(h2.ctx);
    expect(h2.storageProviders.has(STORAGE_PLUGIN_ID)).toBe(true);
    const delOk = await h2.findRoute('DELETE', '/sources/:id').handler(makeReq({ method: 'DELETE', params: { id: 'flux-main' } }));
    expect(delOk.status).toBe(200);
    const delMiss = await h2.findRoute('DELETE', '/sources/:id').handler(makeReq({ method: 'DELETE', params: { id: 'flux-main' } }));
    expect(delMiss.status).toBe(404);

    // Client static invariants against P02 allowlists (client.tsx + CacheTab.tsx)
    const clientPath = path.join(PLUGIN_ROOT, 'src', 'client.tsx');
    const cacheTabPath = path.join(PLUGIN_ROOT, 'src', 'CacheTab.tsx');
    const clientText = fs.readFileSync(clientPath, 'utf8');
    const cacheTabText = fs.readFileSync(cacheTabPath, 'utf8');
    for (const [label, srcText] of [['client.tsx', clientText], ['CacheTab.tsx', cacheTabText]] as const) {
      expect(srcText.includes('\r'), label).toBe(false);
      expect(srcText, label).not.toMatch(/\bsetInterval\b/);
      expect(srcText, label).not.toMatch(/from\s+['"]zod['"]/);
    }
    expect(clientText).toContain('模型与存储');
    expect(clientText).toContain('CacheTab');
    const transferText=fs.readFileSync(path.join(PLUGIN_ROOT,'src','TransferTab.tsx'),'utf8');
    expect(transferText).toContain('缓存命中');
    expect(clientText).not.toContain('ProgressBar');
    expect(clientText).toContain('storage.download.progress');
    expect(clientText).toContain('storage.cache.changed');
    expect(cacheTabText).toContain('总占用');
    expect(cacheTabText).toContain('清理缓存');

    const buildScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build-plugins.mjs'), 'utf8');
    const extractList = (pkg: string): Set<string> => {
      const m = new RegExp(`args\\.path === '${pkg}'[\\s\\S]*?export const \\{([^}]+)\\}`).exec(buildScript);
      expect(m, pkg).not.toBeNull();
      return new Set(m![1]!.split(',').map((s) => s.trim()).filter(Boolean));
    };
    const checkImports = (pkg: string, srcText: string, fileLabel: string) => {
      const allowed = extractList(pkg);
      const m = new RegExp(`import\\s*\\{([^}]+)\\}\\s*from\\s*['"]${pkg}['"]`).exec(srcText);
      expect(m, `${fileLabel}:${pkg}`).not.toBeNull();
      for (const sym of m![1]!.split(',').map((s) => s.trim()).filter(Boolean)) {
        expect(allowed.has(sym), `${fileLabel} -> ${pkg} missing export ${sym}`).toBe(true);
      }
    };
    checkImports('@stelaxis/ui', clientText, 'client.tsx');
    checkImports('lucide-react', clientText, 'client.tsx');
    checkImports('@stelaxis/ui', cacheTabText, 'CacheTab.tsx');
    checkImports('lucide-react', cacheTabText, 'CacheTab.tsx');
  });
});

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

async function runPythonDownloadSandbox(opts: {
  asset: ModelAssetSource;
  targetName: string;
  pyHeader: string;
  isRepo?: boolean;
  initialKind?: 'file' | 'dir';
  setup?: (modelsDir: string, targetPath: string) => void;
}) {
  const pyBin = findPythonBin();
  if (!pyBin) return null;
  const cwd = makeTmp('stelaxis-p11-py-');
  const modelsDir = path.join(cwd, 'models');
  fs.mkdirSync(modelsDir, { recursive: true });
  const targetPath = path.join(modelsDir, opts.targetName);
  const kind = opts.initialKind ?? (opts.isRepo ? 'dir' : 'file');
  if (kind === 'dir') {
    fs.mkdirSync(targetPath, { recursive: true });
    fs.writeFileSync(path.join(targetPath, 'keep.txt'), 'old', 'utf8');
  } else {
    fs.writeFileSync(targetPath, 'old', 'utf8');
  }
  opts.setup?.(modelsDir, targetPath);

  const plan = resolveModelAssetSource(opts.asset);
  const built = buildRemoteDownloadScript({
    taskId: 'py_box_01',
    plans: [plan],
    remoteTargetDir: '/content/models',
  });
  const b64Match = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(built.script);
  expect(b64Match).not.toBeNull();
  const tasksJson = Buffer.from(b64Match![1]!, 'base64').toString('utf8').replaceAll('/content/models', './models');
  const pyMatch = /python3 - <<'__STELAXIS_PY_EOF__'\n([\s\S]*?)\n__STELAXIS_PY_EOF__/.exec(built.script);
  expect(pyMatch).not.toBeNull();
  const pyCode = `import sys\ndef _offline(event,args):\n    if event in ("socket.connect","socket.getaddrinfo"): raise AssertionError("network blocked in local fixture")\nsys.addaudithook(_offline)\n${opts.pyHeader}\n${pyMatch![1]!}`;

  const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(pyBin, ['-I', '-S', '-'], {
      cwd,
      stdio: 'pipe',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: cwd,
        TEMP: cwd,
        TMP: cwd,
        STELAXIS_DL_TASK_ID: 'py_box_01',
        STELAXIS_DL_TASKS_B64: Buffer.from(tasksJson, 'utf8').toString('base64'),
        STELAXIS_DL_CONCURRENCY: '1',
        STELAXIS_DL_PARTS_ROOT: path.join(cwd, 'parts'),
        STELAXIS_DL_SECRET_FILE: path.join(cwd, 'missing-secrets.json'),
        STELAXIS_DL_ARIA_CONF: path.join(cwd, 'aria.conf'),
      },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      finish(null);
    }, 15_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', () => finish(null));
    child.on('close', (status) => finish(status));
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdin.end(pyCode);
  });
  const actual = fs.existsSync(targetPath)
    ? (fs.statSync(targetPath).isFile() ? fs.readFileSync(targetPath, 'utf8') : 'directory')
    : 'missing';
  const leftovers = fs.readdirSync(modelsDir).filter((f) => f.includes('.part.') || f.includes('.stage.') || f.includes('.bak.'));
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', actual, targetPath, leftovers };
}

describe('P11 0021 targeted repair regressions', () => {
  it('separates probeUrl from downloadUrl for repo downloads and supports benign multi-param URLs', () => {
    const hfRepo = resolveModelAssetSource(makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/hf' }));
    expect(hfRepo.downloadMode).toBe('repo');
    expect(hfRepo.probeUrl).toBe(`${DEFAULT_HF_ENDPOINT}/api/models/demo/hf`);
    expect(hfRepo.downloadUrl).toBeUndefined();

    const msRepo = resolveModelAssetSource(makeAsset({ role: 'repo', sourceType: 'modelscope', repoOrUrl: 'demo/ms' }));
    expect(msRepo.downloadMode).toBe('repo');
    expect(msRepo.probeUrl).toBe('https://modelscope.cn/api/v1/models/demo/ms');
    expect(msRepo.downloadUrl).toBeUndefined();

    const normal=validateHttpUrl('https://cdn.example.org/file.bin?version=1&download=true');
    expect(normal.searchParams.get('version')).toBe('1');
    expect(normal.searchParams.get('download')).toBe('true');
    const signed='https://cdn.example.org/file.bin?Expires=1&Signature=fake&X-Amz-Algorithm=AWS4-HMAC-SHA256';
    expect(()=>validateHttpUrl(signed)).toThrow(/密钥/);
    expect(validateRedirectLocation(signed,normal).searchParams.get('Signature')).toBe('fake');
  });

  it('enforces valid SHA, bad SHA preservation, Content-Length truncation, and 0-byte rejection', async () => {
    const validSha = createHash('sha256').update('weights').digest('hex');
    const pyFake = [
      'import io, urllib.request, shutil, sys',
      'shutil.which = lambda x: None',
      'def fake_urlopen(req, **kwargs):',
      '    link = req.full_url',
      '    print("URL", link, flush=True)',
      '    data = b"" if "empty" in link else b"weights"',
      '    stream = io.BytesIO(data)',
      '    if "noclen" in link:',
      '        stream.headers = {}',
      '    elif "lowercl" in link:',
      '        stream.headers = {"content-length": str(len(data) + 100)}',
      '    else:',
      '        stream.headers = {"Content-Length": str(len(data) + (100 if "truncated" in link else 0))}',
      '    return stream',
      'urllib.request.urlopen = fake_urlopen',
      'sys.modules["huggingface_hub"] = None',
      'sys.modules["modelscope"] = None',
    ].join('\n');

    const okRes = await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/weights.bin', sha256: validSha }),
      targetName: 'weights.bin',
      pyHeader: pyFake,
    });
    if (!okRes) return;
    expect(okRes.status).toBe(0);
    expect(okRes.actual).toBe('weights');
    expect(okRes.leftovers).toEqual([]);

    const badSha = (await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/weights.bin', sha256: '0'.repeat(64) }),
      targetName: 'weights.bin',
      pyHeader: pyFake,
    }))!;
    expect(badSha.status).not.toBe(0);
    expect(badSha.actual).toBe('old');
    expect(badSha.stderr).toMatch(/SHA256/i);
    expect(badSha.leftovers).toEqual([]);

    const trunc = (await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/truncated.bin' }),
      targetName: 'truncated.bin',
      pyHeader: pyFake,
    }))!;
    expect(trunc.status).not.toBe(0);
    expect(trunc.actual).toBe('old');
    expect(trunc.stderr).toMatch(/截断|Content-Length/);
    expect(trunc.leftovers).toEqual([]);

    const lowerCl = (await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/lowercl.bin' }),
      targetName: 'lowercl.bin',
      pyHeader: pyFake,
    }))!;
    expect(lowerCl.status).not.toBe(0);
    expect(lowerCl.actual).toBe('old');
    expect(lowerCl.leftovers).toEqual([]);

    const emptyNoCl = (await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/empty-noclen.bin' }),
      targetName: 'empty-noclen.bin',
      pyHeader: pyFake,
    }))!;
    expect(emptyNoCl.status).not.toBe(0);
    expect(emptyNoCl.actual).toBe('old');
    expect(emptyNoCl.leftovers).toEqual([]);
  }, 120_000);

  it('fails closed for missing HF/MS libs, metadata-only repo stages, and rolls back failed repo swaps', async () => {
    const noLibs = [
      'import sys, shutil, urllib.request',
      'shutil.which = lambda x: None',
      'def _boom(req, **kwargs):',
      '    print("URL", req.full_url, flush=True)',
      '    raise AssertionError("repo download must never hit urlopen")',
      'urllib.request.urlopen = _boom',
      'sys.modules["huggingface_hub"] = None',
      'sys.modules["modelscope"] = None',
    ].join('\n');

    const hf = await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/hf' }),
      targetName: 'demo__hf',
      pyHeader: noLibs,
      isRepo: true,
    });
    if (!hf) return;
    expect(hf.status).not.toBe(0);
    expect(hf.stdout).not.toContain('/api/');
    expect(hf.stderr).toContain('huggingface_hub');
    expect(fs.readFileSync(path.join(hf.targetPath, 'keep.txt'), 'utf8')).toBe('old');

    const ms = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'modelscope', repoOrUrl: 'demo/ms' }),
      targetName: 'demo__ms',
      pyHeader: noLibs,
      isRepo: true,
    }))!;
    expect(ms.status).not.toBe(0);
    expect(ms.stdout).not.toContain('/api/');
    expect(ms.stderr).toContain('modelscope');
    expect(fs.readFileSync(path.join(ms.targetPath, 'keep.txt'), 'utf8')).toBe('old');

    const stubRepo = [
      'import os, sys, types, shutil',
      'shutil.which = lambda x: None',
      'm = types.ModuleType("huggingface_hub")',
      'def _snap(repo_id, revision, local_dir, token=None, max_workers=8, endpoint=None):',
      '    os.makedirs(local_dir, exist_ok=True)',
      '    open(os.path.join(local_dir, "metadata.json"), "w", encoding="utf-8").write("{\\"metadata\\":true}")',
      'm.snapshot_download = _snap',
      'sys.modules["huggingface_hub"] = m',
    ].join('\n');
    const stub = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/stub' }),
      targetName: 'demo__stub',
      pyHeader: stubRepo,
      isRepo: true,
    }))!;
    expect(stub.status).not.toBe(0);
    expect(fs.readFileSync(path.join(stub.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(stub.leftovers).toEqual([]);

    const validRepo = [
      'import os, sys, types, shutil',
      'shutil.which = lambda x: None',
      'm = types.ModuleType("huggingface_hub")',
      'def _snap(repo_id, revision, local_dir, token=None, max_workers=8, endpoint=None):',
      '    os.makedirs(local_dir, exist_ok=True)',
      '    open(os.path.join(local_dir, "model.bin"), "wb").write(b"new-weights")',
      'm.snapshot_download = _snap',
      'sys.modules["huggingface_hub"] = m',
    ].join('\n');
    const swapped = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/valid' }),
      targetName: 'demo__valid',
      pyHeader: validRepo,
      isRepo: true,
    }))!;
    expect(swapped.status).toBe(0);
    expect(fs.existsSync(path.join(swapped.targetPath, 'keep.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(swapped.targetPath, 'model.bin'), 'utf8')).toBe('new-weights');
    expect(swapped.leftovers).toEqual([]);

    const failSwap = `${validRepo}\n_orig_rename = os.rename\ndef _fail(s, d):\n    if ".stage." in s: raise OSError("swap fail")\n    return _orig_rename(s, d)\nos.rename = _fail`;
    const rolled = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/rb' }),
      targetName: 'demo__rb',
      pyHeader: failSwap,
      isRepo: true,
    }))!;
    expect(rolled.status).not.toBe(0);
    expect(fs.readFileSync(path.join(rolled.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(rolled.leftovers).toEqual([]);
  }, 120_000);

  it('cleans remote secrets on cancel/throw/refused and never lies when cleanup fails or throws', async () => {
    for (const mode of ['cancel', 'throw', 'refused'] as const) {
      for (const cleanupMode of ['ok', 'fail', 'throw'] as const) {
        const controller = new AbortController();
        let cleaned = false;
        const fake = makeFakeCompute({
          execImpl: async (script, execOpts) => {
            if (execOpts?.ignoreCancel) {
              cleaned = script.includes('/tmp/.stelaxis_dl_secrets_');
              if (cleanupMode === 'throw') throw new Error(`cleanup crash ${FAKE_CIV}`);
              if (cleanupMode === 'fail') return { ok: false, exitCode: 1, stdout: '', stderr: `rm denied ${FAKE_CIV}` };
              return { ok: true, exitCode: 0, stdout: '', stderr: '' };
            }
            if (mode === 'cancel') controller.abort();
            else if (mode === 'throw') throw new Error(`launch boom ${FAKE_CIV}`);
            return { ok: false, exitCode: null, stdout: '', stderr: `not started ${FAKE_CIV}` };
          },
        });
        const res = await executeRemoteDownload({
          computeProvider: fake.provider,
          taskId: `clean_${mode}_${cleanupMode}`,
          request: {
            session: makeSession(),
            assets: [makeAsset({ sourceType: 'civitai', repoOrUrl: '42', requiresAuth:true })],
            remoteTargetDir: '/content/models',
            civitaiToken: FAKE_CIV,
            signal: controller.signal,
          },
        });
        expect(res.ok).toBe(false);
        expect(cleaned).toBe(true);
        assertNoSecrets(res.error ?? '');
        if (cleanupMode === 'ok') {
          if (mode === 'cancel') expect(res.error).toContain('已清理');
        } else {
          expect(res.error).not.toContain('已清理');
          expect(res.error).toMatch(/清理失败|未确认清除/);
        }
      }
    }
  });

  it('strictly prefers explicit sessionId without fallback and rejects ambiguous duplicate sessionName', async () => {
    const first = makeSession({ id: 'first', name: 'gpu' });
    const second = makeSession({ id: 'second', name: 'gpu' });
    const stopped = makeSession({ id: 'stopped-id', name: 'gpu', status: 'stopped' });
    const fake = makeFakeCompute({ sessions: [first, second, stopped] });
    const h = createHarness({ dataDir: makeTmp('stelaxis-p11-sess-'), computeProviders: [fake.provider] });

    const exact = await resolveTargetSession(h.ctx, { sessionId: 'second', sessionName: 'gpu' });
    expect('session' in exact && exact.session.id).toBe('second');

    const missing = await resolveTargetSession(h.ctx, { sessionId: 'nope', sessionName: 'gpu' });
    expect('error' in missing).toBe(true);

    const notRunning = await resolveTargetSession(h.ctx, { sessionId: 'stopped-id', sessionName: 'gpu' });
    expect('error' in notRunning).toBe(true);

    const mismatch = await resolveTargetSession(h.ctx, { sessionId: 'second', sessionName: 'wrong' });
    expect('error' in mismatch).toBe(true);

    const dupName = await resolveTargetSession(h.ctx, { sessionName: 'gpu' });
    expect('error' in dupName).toBe(true);
  });

  it('allows signed 302 redirects (single-hop default), strips Authorization cross-origin, and blocks loops when followRedirects is enabled', async () => {
    const singleCalls: string[] = [];
    const single = await checkSourceAccess({
      sourceType: 'huggingface',
      repoOrUrl: 'demo/repo',
      filename: 'weights.bin',
      token: FAKE_HF,
      followRedirects:false,
      fetchImpl: async (url) => {
        singleCalls.push(url);
        return makeFakeResponse(302, { Location: 'https://cdn.example.org/file?Expires=1&Signature=fake' });
      },
    });
    expect(single.ok).toBe(true);
    expect(single.statusCode).toBe(302);
    expect(singleCalls).toHaveLength(1);

    const selfLoop = await checkSourceAccess({
      sourceType: 'huggingface',
      repoOrUrl: 'demo/repo',
      filename: 'weights.bin',
      followRedirects: true,
      fetchImpl: async () =>
        makeFakeResponse(302, { Location: 'https://cdn.example.org/file?Expires=1&Signature=fake' }),
    });
    expect(selfLoop.ok).toBe(false);
    expect(selfLoop.detail).toContain('循环');

    const crossCalls: { url: string; auth: string | null }[] = [];
    const cross = await checkSourceAccess({
      sourceType: 'huggingface',
      repoOrUrl: 'demo/repo',
      filename: 'weights.bin',
      token: FAKE_HF,
      followRedirects: true,
      fetchImpl: async (url, init) => {
        crossCalls.push({ url, auth: new Headers(init?.headers).get('authorization') });
        if (crossCalls.length === 1) {
          return makeFakeResponse(302, {
            Location: 'https://cdn.example.org/file?Expires=1&Signature=SIG_SECRET&X-Amz-Signature=AMZ_SECRET&X-Goog-Signature=GOOG_SECRET',
          });
        }
        return makeFakeResponse(200);
      },
    });
    expect(cross.ok).toBe(true);
    expect(cross.statusCode).toBe(200);
    expect(crossCalls).toHaveLength(2);
    expect(crossCalls[0]!.auth).toBe(`Bearer ${FAKE_HF}`);
    expect(crossCalls[1]!.auth).toBeNull();
    const serialized = JSON.stringify(cross);
    assertNoSecrets(serialized);
    expect(serialized).not.toContain('SIG_SECRET');
    expect(serialized).not.toContain('AMZ_SECRET');
    expect(serialized).not.toContain('GOOG_SECRET');

    const sameCalls: (string | null)[] = [];
    const same = await checkSourceAccess({
      sourceType: 'huggingface',
      repoOrUrl: 'demo/repo',
      filename: 'weights.bin',
      token: FAKE_HF,
      followRedirects: true,
      fetchImpl: async (_url, init) => {
        sameCalls.push(new Headers(init?.headers).get('authorization'));
        if (sameCalls.length === 1) {
          return makeFakeResponse(302, { Location: 'https://huggingface.co/demo/repo/resolve/main/other.bin' });
        }
        return makeFakeResponse(200);
      },
    });
    expect(same.ok).toBe(true);
    expect(sameCalls).toEqual([`Bearer ${FAKE_HF}`, `Bearer ${FAKE_HF}`]);

    let loopIdx = 0;
    const loop = await checkSourceAccess({
      sourceType: 'direct_url',
      repoOrUrl: 'https://cdn.example.org/a',
      followRedirects: true,
      fetchImpl: async () => {
        loopIdx += 1;
        return makeFakeResponse(302, {
          Location: loopIdx % 2 === 1 ? 'https://cdn.example.org/b' : 'https://cdn.example.org/a',
        });
      },
    });
    expect(loop.ok).toBe(false);
    expect(loop.detail).toContain('循环');

    let hopIdx = 0;
    const tooMany = await checkSourceAccess({
      sourceType: 'direct_url',
      repoOrUrl: 'https://cdn.example.org/0',
      followRedirects: true,
      fetchImpl: async () => {
        hopIdx += 1;
        return makeFakeResponse(302, { Location: `https://cdn.example.org/${hopIdx}` });
      },
    });
    expect(tooMany.ok).toBe(false);
    expect(tooMany.detail).toContain('上限');

    const redacted = sanitizeSecretText('https://cdn.example.org/w?X-Amz-Signature=s1&X-Goog-Credential=c1&Policy=p1&Key-Pair-Id=k1&AWSAccessKeyId=a1&GoogleAccessId=g1');
    for (const secretVal of ['s1', 'c1', 'p1', 'k1', 'a1', 'g1']) {
      expect(redacted).not.toContain(`=${secretVal}`);
    }
  });
});

describe('P11 0022 targeted repair regressions', () => {
  const pyUrlFake = [
    'import io, urllib.request, shutil, sys',
    'shutil.which = lambda x: None',
    'def fake_urlopen(req, **kwargs):',
    '    link = req.full_url',
    '    print("URL", link, flush=True)',
    '    data = b"" if "empty" in link else b"weights"',
    '    stream = io.BytesIO(data)',
    '    if "noclen" in link:',
    '        stream.headers = {}',
    '    else:',
    '        stream.headers = {"Content-Length": str(len(data))}',
    '    return stream',
    'urllib.request.urlopen = fake_urlopen',
    'sys.modules["huggingface_hub"] = None',
    'sys.modules["modelscope"] = None',
  ].join('\n');

  const pyValidRepo = [
    'import os, sys, types, shutil',
    'shutil.which = lambda x: None',
    'm = types.ModuleType("huggingface_hub")',
    'def _snap(repo_id, revision, local_dir, token=None, max_workers=8, endpoint=None):',
    '    os.makedirs(local_dir, exist_ok=True)',
    '    open(os.path.join(local_dir, "model.bin"), "wb").write(b"new-weights")',
    'm.snapshot_download = _snap',
    'sys.modules["huggingface_hub"] = m',
  ].join('\n');

  it('rejects single-file download colliding with existing directory and preserves loras/keep.txt', async () => {
    const res = await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/loras' }),
      targetName: 'loras',
      pyHeader: pyUrlFake,
      initialKind: 'dir',
    });
    if (!res) return;
    expect(res.status).not.toBe(0);
    expect(res.actual).toBe('directory');
    expect(fs.readFileSync(path.join(res.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(res.leftovers).toEqual([]);
    expect(res.stderr).toMatch(/目录|文件|类型|冲突|替换|覆盖|directory|file/i);
  });

  it('rejects repo download colliding with existing regular file and preserves old file', async () => {
    const res = await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/repo-vs-file' }),
      targetName: 'demo__repo-vs-file',
      pyHeader: pyValidRepo,
      initialKind: 'file',
    });
    if (!res) return;
    expect(res.status).not.toBe(0);
    expect(res.actual).toBe('old');
    expect(res.leftovers).toEqual([]);
    expect(res.stderr).toMatch(/目录|文件|类型|冲突|替换|覆盖|directory|file/i);
  });

  it('rejects empty Content-Length:0 responses, empty streams, 0-byte hub files, and empty/0-byte repos', async () => {
    const cl0 = await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/empty.bin' }),
      targetName: 'empty.bin',
      pyHeader: pyUrlFake,
      initialKind: 'file',
    });
    if (!cl0) return;
    expect(cl0.status).not.toBe(0);
    expect(cl0.actual).toBe('old');
    expect(cl0.leftovers).toEqual([]);
    expect(cl0.stderr).toMatch(/空|0|empty|zero/i);

    const noCl = (await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/empty-noclen.bin' }),
      targetName: 'empty-noclen.bin',
      pyHeader: pyUrlFake,
      initialKind: 'file',
    }))!;
    expect(noCl.status).not.toBe(0);
    expect(noCl.actual).toBe('old');
    expect(noCl.leftovers).toEqual([]);
    expect(noCl.stderr).toMatch(/空|0|empty|zero/i);

    const pyHfZero = [
      'import io, urllib.request',
      'def _zero(req, **kwargs):',
      '    data=io.BytesIO(b"")',
      '    data.headers={"Content-Length":"0"}',
      '    return data',
      'urllib.request.urlopen = _zero',
    ].join('\n');
    const hfZero = (await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'huggingface', repoOrUrl: 'demo/zero', filename: 'zero.bin' }),
      targetName: 'zero.bin',
      pyHeader: pyHfZero,
      initialKind: 'file',
    }))!;
    expect(hfZero.status).not.toBe(0);
    expect(hfZero.actual).toBe('old');
    expect(hfZero.leftovers).toEqual([]);
    expect(hfZero.stderr).toMatch(/空|0|empty|zero/i);

    const pyEmptyRepo = [
      'import os, sys, types, shutil',
      'shutil.which = lambda x: None',
      'm = types.ModuleType("huggingface_hub")',
      'def _snap(repo_id, revision, local_dir, token=None, max_workers=8, endpoint=None):',
      '    os.makedirs(local_dir, exist_ok=True)',
      'm.snapshot_download = _snap',
      'sys.modules["huggingface_hub"] = m',
    ].join('\n');
    const emptyRepo = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/empty' }),
      targetName: 'demo__empty',
      pyHeader: pyEmptyRepo,
      initialKind: 'dir',
    }))!;
    expect(emptyRepo.status).not.toBe(0);
    expect(fs.readFileSync(path.join(emptyRepo.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(emptyRepo.leftovers).toEqual([]);

    const pyZeroRepo = [
      'import os, sys, types, shutil',
      'shutil.which = lambda x: None',
      'm = types.ModuleType("huggingface_hub")',
      'def _snap(repo_id, revision, local_dir, token=None, max_workers=8, endpoint=None):',
      '    os.makedirs(local_dir, exist_ok=True)',
      '    open(os.path.join(local_dir, "model.bin"), "wb").write(b"")',
      'm.snapshot_download = _snap',
      'sys.modules["huggingface_hub"] = m',
    ].join('\n');
    const zeroRepo = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/zerorepo' }),
      targetName: 'demo__zerorepo',
      pyHeader: pyZeroRepo,
      initialKind: 'dir',
    }))!;
    expect(zeroRepo.status).not.toBe(0);
    expect(fs.readFileSync(path.join(zeroRepo.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(zeroRepo.leftovers).toEqual([]);
  }, 30_000);

  it('cleans temp files, restores backups on swap/replace failures, and allows same-kind replacements', async () => {
    const pyReplaceFail = `${pyUrlFake}\nimport os\ndef _boom(src, dst):\n    raise OSError("replace fail")\nos.replace = _boom`;
    const fileFail = await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/weights.bin' }),
      targetName: 'weights.bin',
      pyHeader: pyReplaceFail,
      initialKind: 'file',
    });
    if (!fileFail) return;
    expect(fileFail.status).not.toBe(0);
    expect(fileFail.actual).toBe('old');
    expect(fileFail.leftovers).toEqual([]);

    const pySwapFail = `${pyValidRepo}\n_orig_rename = os.rename\ndef _fail(s, d):\n    if ".stage." in s: raise OSError("swap fail")\n    return _orig_rename(s, d)\nos.rename = _fail`;
    const repoRollback = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/rb-stale' }),
      targetName: 'demo__rb-stale',
      pyHeader: pySwapFail,
      initialKind: 'dir',
      setup: (modelsDir) => {
        const stale = path.join(modelsDir, 'demo__rb-stale.bak.py_box_01.0');
        fs.mkdirSync(stale, { recursive: true });
        fs.writeFileSync(path.join(stale, 'stale.txt'), 'stale', 'utf8');
      },
    }))!;
    expect(repoRollback.status).not.toBe(0);
    expect(fs.readFileSync(path.join(repoRollback.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(repoRollback.leftovers).toEqual([]);

    const validSha = createHash('sha256').update('weights').digest('hex');
    const fileOk = (await runPythonDownloadSandbox({
      asset: makeAsset({ sourceType: 'direct_url', repoOrUrl: 'https://example.org/weights.bin', sha256: validSha }),
      targetName: 'weights.bin',
      pyHeader: pyUrlFake,
      initialKind: 'file',
    }))!;
    expect(fileOk.status).toBe(0);
    expect(fileOk.actual).toBe('weights');
    expect(fileOk.leftovers).toEqual([]);

    const repoOk = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/ok' }),
      targetName: 'demo__ok',
      pyHeader: pyValidRepo,
      initialKind: 'dir',
    }))!;
    expect(repoOk.status).toBe(0);
    expect(fs.existsSync(path.join(repoOk.targetPath, 'keep.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(repoOk.targetPath, 'model.bin'), 'utf8')).toBe('new-weights');
    expect(repoOk.leftovers).toEqual([]);
  }, 30_000);
});

function listTempLeftovers(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (
        entry.name.includes('.part.') ||
        entry.name.includes('.stage.') ||
        entry.name.includes('.bak.') ||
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
    const timer = setTimeout(() => {
      if (!settled) {
        child.kill();
      }
    }, 15_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ status: code, stdout, stderr });
      }
    });
    child.stdin.end(input, 'utf8');
  });
}

async function runExecuteDownloadSandbox(opts: {
  assets: ModelAssetSource[];
  pyHeader: string;
  initialFiles?: Record<string, string>;
  initialDirs?: Record<string, Record<string, string>>;
  taskId?: string;
  transformTasks?: (tasks: Record<string, unknown>[]) => Record<string, unknown>[];
}) {
  const pyBin = findPythonBin();
  if (!pyBin) return null;
  const cwd = makeTmp('stelaxis-p11-0023-');
  const modelsDir = path.join(cwd, 'models');
  fs.mkdirSync(modelsDir, { recursive: true });
  for (const [rel, content] of Object.entries(opts.initialFiles ?? {})) {
    const full = path.join(modelsDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  for (const [dirRel, files] of Object.entries(opts.initialDirs ?? {})) {
    const dirFull = path.join(modelsDir, dirRel);
    fs.mkdirSync(dirFull, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const fp = path.join(dirFull, name);
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, content, 'utf8');
    }
  }

  let execCount = 0;
  let lastStdout = '';
  let lastStderr = '';
  const events: Extract<StelaxisEvent, { type: 'storage.download.progress' }>[] = [];
  const fake = makeFakeCompute({
    execImpl: async (script, execOpts) => {
      execCount += 1;
      const b64Match = /STELAXIS_DL_TASKS_B64='([^']+)'/.exec(script);
      const pyMatch = /python3 - <<'__STELAXIS_PY_EOF__'\n([\s\S]*?)\n__STELAXIS_PY_EOF__/.exec(script);
      expect(b64Match).not.toBeNull();
      expect(pyMatch).not.toBeNull();
      const decoded = Buffer.from(b64Match![1]!, 'base64').toString('utf8').replaceAll('/content/models', './models');
      const parsedTasks = JSON.parse(decoded) as Record<string, unknown>[];
      const finalTasks = opts.transformTasks ? opts.transformTasks(parsedTasks) : parsedTasks;
      const tasksB64 = Buffer.from(JSON.stringify(finalTasks), 'utf8').toString('base64');
      const r = await spawnPythonAsync(pyBin, cwd, `import sys\ndef _offline(event,args):\n    if event in ("socket.connect","socket.getaddrinfo"): raise AssertionError("network blocked in local fixture")\nsys.addaudithook(_offline)\n${opts.pyHeader}\n${pyMatch![1]!}`, {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: cwd,
        TEMP: cwd,
        TMP: cwd,
        STELAXIS_DL_TASK_ID: opts.taskId ?? 'py_0023_01',
        STELAXIS_DL_TASKS_B64: tasksB64,
        STELAXIS_DL_CONCURRENCY: '1',
        STELAXIS_DL_PARTS_ROOT: path.join(cwd, 'parts'),
        STELAXIS_DL_SECRET_FILE: path.join(cwd, 'missing-secrets.json'),
        STELAXIS_DL_ARIA_CONF: path.join(cwd, 'aria.conf'),
      });
      lastStdout = r.stdout;
      lastStderr = r.stderr;
      for (let i = 0; i < lastStdout.length; i += 19) {
        execOpts?.onOutput?.(lastStdout.slice(i, i + 19));
      }
      return { ok: r.status === 0, exitCode: r.status, stdout: lastStdout, stderr: lastStderr };
    },
  });

  const result = await executeRemoteDownload({
    computeProvider: fake.provider,
    taskId: opts.taskId ?? 'py_0023_01',
    onEmitEvent: (ev) => events.push(ev),
    request: {
      session: makeSession(),
      assets: opts.assets,
      remoteTargetDir: '/content/models',
    },
  });
  return {
    result,
    execCount,
    stdout: lastStdout,
    stderr: lastStderr,
    modelsDir,
    events,
    leftovers: listTempLeftovers(modelsDir),
  };
}

describe('P11 0023 targeted repair regressions', () => {
  const shaWeights = createHash('sha256').update('weights').digest('hex');
  const shaSecond = createHash('sha256').update('second').digest('hex');

  const pyBatchFake = [
    'import io, urllib.request, shutil, sys',
    'shutil.which = lambda x: None',
    'def fake_urlopen(req, **kwargs):',
    '    link = req.full_url',
    '    print("URL", link, flush=True)',
    '    data = b"second" if "/second/" in link else (b"" if "empty.bin" in link else b"weights")',
    '    stream = io.BytesIO(data)',
    '    stream.headers = {"Content-Length": str(len(data))}',
    '    return stream',
    'urllib.request.urlopen = fake_urlopen',
    'sys.modules["huggingface_hub"] = None',
    'sys.modules["modelscope"] = None',
  ].join('\n');

  it('rejects same-target conflicting batches in both [A,B] and [B,A] orders, nested conflicts, Python-side duplicates, and avoids partial publish', async () => {
    const assetA = makeAsset({
      role: 'transformer',
      sourceType: 'direct_url',
      repoOrUrl: 'https://example.org/weights.bin',
      sha256: shaWeights,
    });
    const assetB = makeAsset({
      role: 'vae',
      sourceType: 'direct_url',
      repoOrUrl: 'https://example.org/second/weights.bin',
      sha256: shaSecond,
    });

    // [A, B] order: reject whole batch and preserve existing file
    const ab = await runExecuteDownloadSandbox({
      assets: [assetA, assetB],
      initialFiles: { 'weights.bin': 'old' },
      pyHeader: pyBatchFake,
    });
    if (!ab) return;
    expect(ab.result.ok).toBe(false);
    expect(ab.execCount).toBe(0);
    expect(fs.readFileSync(path.join(ab.modelsDir, 'weights.bin'), 'utf8')).toBe('old');
    expect(ab.leftovers).toEqual([]);
    expect(ab.result.error ?? '').toMatch(/冲突|重复|同名|目标|duplicate|conflict/i);

    // [B, A] swapped order: identically rejected and old file preserved
    const ba = await runExecuteDownloadSandbox({
      assets: [assetB, assetA],
      initialFiles: { 'weights.bin': 'old' },
      pyHeader: pyBatchFake,
    });
    expect(ba!.result.ok).toBe(false);
    expect(ba!.execCount).toBe(0);
    expect(fs.readFileSync(path.join(ba!.modelsDir, 'weights.bin'), 'utf8')).toBe('old');
    expect(ba!.leftovers).toEqual([]);

    // Same URL with mismatched/mixed SHA also conflicts
    const mixedSha = await runExecuteDownloadSandbox({
      assets: [assetA, makeAsset({ role: 'vae', sourceType: 'direct_url', repoOrUrl: 'https://example.org/weights.bin' })],
      initialFiles: { 'weights.bin': 'old' },
      pyHeader: pyBatchFake,
    });
    expect(mixedSha!.result.ok).toBe(false);
    expect(mixedSha!.execCount).toBe(0);
    expect(fs.readFileSync(path.join(mixedSha!.modelsDir, 'weights.bin'), 'utf8')).toBe('old');

    // Normalized path equivalence conflict (targetSubdir + filename vs nested filename)
    const normConflict = await runExecuteDownloadSandbox({
      assets: [
        makeAsset({ role: 'transformer', sourceType: 'direct_url', repoOrUrl: 'https://example.org/a.bin', targetSubdir: 'sub', filename: 'w.bin', sha256: shaWeights }),
        makeAsset({ role: 'vae', sourceType: 'direct_url', repoOrUrl: 'https://example.org/second/b.bin', targetSubdir: '', filename: 'sub/w.bin', sha256: shaSecond }),
      ],
      initialFiles: { 'sub/w.bin': 'old' },
      pyHeader: pyBatchFake,
    });
    expect(normConflict!.result.ok).toBe(false);
    expect(normConflict!.execCount).toBe(0);
    expect(fs.readFileSync(path.join(normConflict!.modelsDir, 'sub/w.bin'), 'utf8')).toBe('old');

    // Parent/child nesting conflict (repo target vs child file inside that target)
    const nestConflict = await runExecuteDownloadSandbox({
      assets: [
        makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/pack' }),
        makeAsset({ role: 'vae', sourceType: 'direct_url', repoOrUrl: 'https://example.org/extra.bin', targetSubdir: 'demo__pack', filename: 'extra.bin' }),
      ],
      initialDirs: { demo__pack: { 'keep.txt': 'old' } },
      pyHeader: pyBatchFake,
    });
    expect(nestConflict!.result.ok).toBe(false);
    expect(nestConflict!.execCount).toBe(0);
    expect(fs.readFileSync(path.join(nestConflict!.modelsDir, 'demo__pack/keep.txt'), 'utf8')).toBe('old');

    // Identical source & target deduplicates to 1 download while keeping both roles in resolvedPaths
    const dedup = await runExecuteDownloadSandbox({
      assets: [assetA, { ...assetA, role: 'vae' }],
      initialFiles: { 'weights.bin': 'old' },
      pyHeader: pyBatchFake,
    });
    expect(dedup!.result.ok).toBe(true);
    expect(dedup!.result.resolvedPaths).toEqual({
      transformer: '/content/models/weights.bin',
      vae: '/content/models/weights.bin',
    });
    expect(fs.readFileSync(path.join(dedup!.modelsDir, 'weights.bin'), 'utf8')).toBe('weights');
    expect((dedup!.stdout.match(/^URL /gm) ?? []).length).toBe(1);
    expect(dedup!.leftovers).toEqual([]);

    // REST route returns HTTP 400 pre-exec for conflicting batch
    const h = createHarness({ dataDir: makeTmp('stelaxis-p11-route-dup-'), computeProviders: [makeFakeCompute().provider] });
    serverPlugin.activate(h.ctx);
    const routeRes = await h.findRoute('POST', '/download-to-session').handler(
      makeReq({ method: 'POST', body: { assets: [assetA, assetB] } }),
    );
    expect(routeRes.status).toBe(400);
    expect((routeRes.body as { ok: boolean }).ok).toBe(false);

    // Python-side duplicate normalized target double-guard (injected directly into STELAXIS_DL_TASKS_B64)
    const pyDupGuard = await runExecuteDownloadSandbox({
      assets: [assetA],
      initialFiles: { 'weights.bin': 'old' },
      pyHeader: pyBatchFake,
      transformTasks: (tasks) => [
        tasks[0]!,
        {
          ...tasks[0]!,
          role: 'vae',
          downloadUrl: 'https://example.org/second/weights.bin',
          sha256: shaSecond,
          partPath: './models/weights.bin.part.py_0023_01.1',
          finalPath: './models/sub/../weights.bin',
        },
      ],
    });
    expect(pyDupGuard!.result.ok).toBe(false);
    expect(fs.readFileSync(path.join(pyDupGuard!.modelsDir, 'weights.bin'), 'utf8')).toBe('old');
    expect(pyDupGuard!.leftovers).toEqual([]);

    // Multi-task batch stage-all-before-publish: failure on 2nd task must NOT publish 1st task
    const noPartial = await runExecuteDownloadSandbox({
      assets: [
        makeAsset({ role: 'transformer', sourceType: 'direct_url', repoOrUrl: 'https://example.org/first.bin', sha256: shaWeights }),
        makeAsset({ role: 'vae', sourceType: 'direct_url', repoOrUrl: 'https://example.org/second/bad.bin', sha256: '0'.repeat(64) }),
      ],
      initialFiles: { 'first.bin': 'old-first', 'bad.bin': 'old-bad' },
      pyHeader: pyBatchFake,
    });
    expect(noPartial!.result.ok).toBe(false);
    expect(fs.readFileSync(path.join(noPartial!.modelsDir, 'first.bin'), 'utf8')).toBe('old-first');
    expect(fs.readFileSync(path.join(noPartial!.modelsDir, 'bad.bin'), 'utf8')).toBe('old-bad');
    expect(noPartial!.leftovers).toEqual([]);
  }, 45_000);

  it('rejects repos with 0-byte weights+README, 0-byte shards, or docs-only files while replacing valid non-empty repos', async () => {
    const pyRepoCases = [
      'import os, sys, types, shutil, json',
      'def tensor(payload):',
      '    hdr=json.dumps({"t":{"dtype":"U8","shape":[len(payload)],"data_offsets":[0,len(payload)]}}).encode()',
      '    return len(hdr).to_bytes(8,"little")+hdr+payload',
      'shutil.which = lambda x: None',
      'm = types.ModuleType("huggingface_hub")',
      'def _snap(repo_id, revision, local_dir, token=None, max_workers=8, endpoint=None):',
      '    os.makedirs(local_dir, exist_ok=True)',
      '    if repo_id == "demo/readme":',
      '        open(os.path.join(local_dir, "README.md"), "wb").write(b"Model card")',
      '        open(os.path.join(local_dir, "model.safetensors"), "wb").close()',
      '    elif repo_id == "demo/sharded-empty":',
      '        open(os.path.join(local_dir, "README.md"), "wb").write(b"Model card")',
      '        open(os.path.join(local_dir, "model.safetensors.index.json"), "wb").write(json.dumps({"weight_map":{"t":"model-00002-of-00002.safetensors"}}).encode())',
      '        open(os.path.join(local_dir, "model-00001-of-00002.safetensors"), "wb").write(tensor(b"shard1"))',
      '        open(os.path.join(local_dir, "model-00002-of-00002.safetensors"), "wb").close()',
      '    elif repo_id == "demo/nested-empty":',
      '        os.makedirs(os.path.join(local_dir, "unet"), exist_ok=True)',
      '        os.makedirs(os.path.join(local_dir, "vae"), exist_ok=True)',
      '        open(os.path.join(local_dir, "unet", "diffusion_pytorch_model.safetensors"), "wb").write(tensor(b"unet-ok"))',
      '        open(os.path.join(local_dir, "vae", "diffusion_pytorch_model.safetensors"), "wb").close()',
      '    elif repo_id == "demo/docs-only":',
      '        open(os.path.join(local_dir, "README.md"), "wb").write(b"Model card only")',
      '        open(os.path.join(local_dir, "LICENSE"), "wb").write(b"MIT")',
      '        open(os.path.join(local_dir, "config.json"), "wb").write(b"{\\"model_type\\":\\"flux\\"}")',
      '    elif repo_id == "demo/valid":',
      '        open(os.path.join(local_dir, "README.md"), "wb").write(b"Model card")',
      '        open(os.path.join(local_dir, "model.safetensors"), "wb").write(tensor(b"newweights"))',
      '    elif repo_id == "demo/valid-sharded":',
      '        open(os.path.join(local_dir, "model-00001-of-00002.safetensors"), "wb").write(tensor(b"part1"))',
      '        open(os.path.join(local_dir, "model-00002-of-00002.safetensors"), "wb").write(tensor(b"part2"))',
      'm.snapshot_download = _snap',
      'sys.modules["huggingface_hub"] = m',
    ].join('\n');

    const readmeEmpty = await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/readme' }),
      targetName: 'demo__readme',
      pyHeader: pyRepoCases,
      isRepo: true,
    });
    if (!readmeEmpty) return;
    expect(readmeEmpty.status).not.toBe(0);
    expect(fs.readFileSync(path.join(readmeEmpty.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(fs.existsSync(path.join(readmeEmpty.targetPath, 'model.safetensors'))).toBe(false);
    expect(readmeEmpty.leftovers).toEqual([]);

    const shardedEmpty = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/sharded-empty' }),
      targetName: 'demo__sharded-empty',
      pyHeader: pyRepoCases,
      isRepo: true,
    }))!;
    expect(shardedEmpty.status).not.toBe(0);
    expect(fs.readFileSync(path.join(shardedEmpty.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(shardedEmpty.leftovers).toEqual([]);

    const nestedEmpty = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/nested-empty' }),
      targetName: 'demo__nested-empty',
      pyHeader: pyRepoCases,
      isRepo: true,
    }))!;
    expect(nestedEmpty.status).not.toBe(0);
    expect(fs.readFileSync(path.join(nestedEmpty.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(nestedEmpty.leftovers).toEqual([]);

    const docsOnly = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/docs-only' }),
      targetName: 'demo__docs-only',
      pyHeader: pyRepoCases,
      isRepo: true,
    }))!;
    expect(docsOnly.status).not.toBe(0);
    expect(fs.readFileSync(path.join(docsOnly.targetPath, 'keep.txt'), 'utf8')).toBe('old');
    expect(docsOnly.leftovers).toEqual([]);

    const validRepo = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/valid' }),
      targetName: 'demo__valid',
      pyHeader: pyRepoCases,
      isRepo: true,
    }))!;
    expect(validRepo.status).toBe(0);
    expect(fs.existsSync(path.join(validRepo.targetPath, 'keep.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(validRepo.targetPath, 'model.safetensors')).subarray(-10).toString()).toBe('newweights');
    expect(validRepo.leftovers).toEqual([]);

    const validSharded = (await runPythonDownloadSandbox({
      asset: makeAsset({ role: 'repo', sourceType: 'huggingface', repoOrUrl: 'demo/valid-sharded' }),
      targetName: 'demo__valid-sharded',
      pyHeader: pyRepoCases,
      isRepo: true,
    }))!;
    expect(validSharded.status).toBe(0);
    expect(fs.existsSync(path.join(validSharded.targetPath, 'keep.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(validSharded.targetPath, 'model-00002-of-00002.safetensors')).subarray(-5).toString()).toBe('part2');
    expect(validSharded.leftovers).toEqual([]);
  }, 45_000);

  it('supports verified SHA-256 cache hits without re-downloading and rolls back multi-file backups cleanly on publish failure', async () => {
    const pyNoFetch = [
      'import urllib.request, shutil, sys',
      'shutil.which = lambda x: None',
      'def _no_fetch(req, **kwargs):',
      '    print("URL", req.full_url, flush=True)',
      '    raise AssertionError("cache hit must not call urlopen")',
      'urllib.request.urlopen = _no_fetch',
      'sys.modules["huggingface_hub"] = None',
      'sys.modules["modelscope"] = None',
    ].join('\n');

    // Verified SHA-256 cache hit: skips urlopen, reports cacheHits=1, downloadedBytes=0
    const hit = await runExecuteDownloadSandbox({
      assets: [makeAsset({ role: 'transformer', sourceType: 'direct_url', repoOrUrl: 'https://example.org/weights.bin', sha256: shaWeights })],
      initialFiles: { 'weights.bin': 'weights' },
      pyHeader: pyNoFetch,
    });
    if (!hit) return;
    expect(hit.result.ok).toBe(true);
    expect(hit.result.cacheHits).toBe(1);
    expect(hit.result.downloadedBytes).toBe(0);
    expect(hit.stdout).not.toContain('URL ');
    expect(hit.events.some((e) => e.progress.cacheHit === true && e.progress.stage === 'done')).toBe(true);
    expect(fs.readFileSync(path.join(hit.modelsDir, 'weights.bin'), 'utf8')).toBe('weights');
    expect(hit.leftovers).toEqual([]);

    // Cache hit on task 0 must NOT short-circuit when task 1 fails validation
    const hitPlusBad = await runExecuteDownloadSandbox({
      assets: [
        makeAsset({ role: 'transformer', sourceType: 'direct_url', repoOrUrl: 'https://example.org/weights.bin', sha256: shaWeights }),
        makeAsset({ role: 'vae', sourceType: 'direct_url', repoOrUrl: 'https://example.org/second/bad.bin', sha256: '0'.repeat(64) }),
      ],
      initialFiles: { 'weights.bin': 'weights', 'bad.bin': 'old-bad' },
      pyHeader: pyBatchFake,
    });
    expect(hitPlusBad!.result.ok).toBe(false);
    expect(fs.readFileSync(path.join(hitPlusBad!.modelsDir, 'weights.bin'), 'utf8')).toBe('weights');
    expect(fs.readFileSync(path.join(hitPlusBad!.modelsDir, 'bad.bin'), 'utf8')).toBe('old-bad');
    expect(hitPlusBad!.leftovers).toEqual([]);

    // Multi-file publish failure on 2nd file rolls back 1st file from backup and leaves zero temp/bak leftovers
    const pyFailSecondPublish = [
      pyBatchFake,
      'import os',
      '_orig_replace = os.replace',
      'def _fail_second(src, dst):',
      '    if ".part." in str(src) and str(dst).endswith("b.bin"):',
      '        raise OSError("second file publish fail")',
      '    return _orig_replace(src, dst)',
      'os.replace = _fail_second',
    ].join('\n');
    const rollbackBatch = await runExecuteDownloadSandbox({
      assets: [
        makeAsset({ role: 'transformer', sourceType: 'direct_url', repoOrUrl: 'https://example.org/a.bin', sha256: shaWeights }),
        makeAsset({ role: 'vae', sourceType: 'direct_url', repoOrUrl: 'https://example.org/second/b.bin', sha256: shaSecond }),
      ],
      initialFiles: { 'a.bin': 'old-a', 'b.bin': 'old-b' },
      pyHeader: pyFailSecondPublish,
    });
    expect(rollbackBatch!.result.ok).toBe(false);
    expect(fs.readFileSync(path.join(rollbackBatch!.modelsDir, 'a.bin'), 'utf8')).toBe('old-a');
    expect(fs.readFileSync(path.join(rollbackBatch!.modelsDir, 'b.bin'), 'utf8')).toBe('old-b');
    expect(rollbackBatch!.leftovers).toEqual([]);
  }, 45_000);
});

describe('P12 core entry gate regressions (cacheKey, .complete.json, archiveArtifacts & evictCacheEntry)', () => {
  it('enforces deterministic cacheKey, rejects missing .complete.json, evicts safely, and archives multi-target with overwrite protection', async () => {
    const k1 = computeModelCacheKey({ sourceType: 'huggingface', repoOrUrl: 'org/flux', revision: 'main', filename: 'flux.safetensors' });
    const k2 = computeModelCacheKey({ sourceType: 'huggingface', repoOrUrl: 'https://hf-mirror.com/org/flux', revision: 'main', filename: 'flux.safetensors' });
    const k3 = computeModelCacheKey({ sourceType: 'huggingface', repoOrUrl: 'org/flux', revision: 'v2', filename: 'flux.safetensors' });
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).toBe(k2);
    expect(k3).not.toBe(k1);

    const vol = makeTmp('stelaxis-p12-gate-');
    const missDir = path.join(vol, CACHE_MODELS_DIRNAME, k1);
    fs.mkdirSync(missDir, { recursive: true });
    fs.writeFileSync(path.join(missDir, 'flux.safetensors'), 'UNFINISHED_WEIGHTS', 'utf8');
    expect(verifyCacheEntry(vol, k1).valid).toBe(false);

    const seed = path.join(makeTmp('stelaxis-p12-gate-seed-'), 'flux.safetensors');
    fs.writeFileSync(seed, 'VERIFIED_WEIGHTS', 'utf8');
    const written = await writeCacheEntryAtomic({
      cacheRoot: vol,
      keyInput: { sourceType: 'huggingface', repoOrUrl: 'org/flux', revision: 'main', filename: 'flux.safetensors' },
      mode: 'file',
      sourcePath: seed,
      entryFileRelPath: 'flux.safetensors',
    });
    expect(written.written).toBe(true);
    expect(verifyCacheEntry(vol, k1).valid).toBe(true);
    expect(evictCacheEntry(vol, '../escape')).toBe(false);
    expect(evictCacheEntry(vol, k1)).toBe(true);
    expect(verifyCacheEntry(vol, k1).valid).toBe(false);

    const arcRoot = makeTmp('stelaxis-p12-gate-arc-');
    const srcArt = path.join(arcRoot, 'src');
    const localOut = path.join(arcRoot, 'local');
    const comfyOut = path.join(arcRoot, 'comfy');
    fs.mkdirSync(srcArt, { recursive: true });
    fs.writeFileSync(path.join(srcArt, 'lora.safetensors'), 'LORA_V1', 'utf8');
    const first = await archiveArtifacts({
      localArtifactDir: srcArt,
      runId: 'gate-r1',
      jobName: 'gate-job',
      targets: { localOutputDir: localOut, comfyLoraDir: comfyOut },
    });
    expect(first.ok).toBe(true);
    expect(fs.existsSync(path.join(localOut, 'gate-job', ARCHIVE_MANIFEST_FILENAME))).toBe(true);
    expect(fs.readFileSync(path.join(comfyOut, 'stelaxis', 'gate-job', 'lora.safetensors'), 'utf8')).toBe('LORA_V1');

    fs.writeFileSync(path.join(srcArt, 'lora.safetensors'), 'LORA_V2_DIFFERENT', 'utf8');
    const conflict = await archiveArtifacts({
      localArtifactDir: srcArt,
      runId: 'gate-r2',
      jobName: 'gate-job',
      targets: { localOutputDir: localOut },
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.failures[0]?.code).toBe('conflict_preserved');
    expect(fs.readFileSync(path.join(localOut, 'gate-job', 'lora.safetensors'), 'utf8')).toBe('LORA_V1');
  });
});
