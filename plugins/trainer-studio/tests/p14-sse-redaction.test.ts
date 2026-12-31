import { provideMockDeliveryInventory } from './deliveryFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  CapabilityRegistry,
  CloudDownloadProgress,
  ComputeProvider,
  ComputeSession,
  DatasetProvider,
  DatasetRecord,
  Disposable,
  EnsureAssetsResult,
  ExecOptions,
  ExecResult,
  ModelProfile,
  StelaxisEvent,
  PluginClientHost,
  PluginContext,
  PluginManifest,
  PluginRouteDefinition,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  RunStatus,
  StorageCloudProvider,
  TrainingEngine,
} from '@stelaxis/plugin-sdk';
import { compatHarness } from './compatHarness.js';
import trainerPlugin from '../src/server.js';
import type { DownloadBannerState, TrainerPreflightRunMetrics } from '../src/preflightTypes.js';
import {
  formatDownloadBannerFromMetrics,
  resolvePipelineStages,
  TRAIN_PIPELINE_STAGES,
} from './compatibility-ui/monitorTypes.js';

const TMP_PREFIX = 'stelaxis-p14-test20-';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TRAINER_PLUGIN_ROOT = path.resolve(THIS_DIR, '..');
const WORKSPACE_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..', '..');

const HF_SECRET = 'hf_secret_test_token_xyz999';
const CIVITAI_SECRET = 'civitai_secret_abc888';
const BEARER_TOKEN_BODY = 'secret_bbb';
const BEARER_SECRET = `Bearer ${BEARER_TOKEN_BODY}`;
const FORBIDDEN_SECRETS: readonly string[] = [
  HF_SECRET,
  CIVITAI_SECRET,
  BEARER_SECRET,
  BEARER_TOKEN_BODY,
];

interface StelaxisServerDbLike {
  getSetting<T = unknown>(scope: string, key: string, fallback?: T): T;
  setSetting(scope: string, key: string, value: unknown, secret?: boolean): void;
  getScopeSettings(scope: string, maskSecrets?: boolean, secretKeys?: ReadonlySet<string>): Record<string, unknown>;
}

interface StelaxisServerEventsLike {
  emit(event: StelaxisEvent): void;
  subscribeAll(listener: (event: StelaxisEvent) => void): Disposable;
  on<T extends StelaxisEvent['type']>(
    type: T,
    handler: (event: Extract<StelaxisEvent, { type: T }>) => void,
  ): Disposable;
}

interface StelaxisServerAppLike {
  listen(opts: { host: string; port: number }): Promise<string>;
  server: { address(): string | { port: number } | null };
  inject(opts: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    payload?: unknown;
  }): Promise<{ statusCode: number; body: string; json<T = unknown>(): T }>;
}

interface StelaxisServerPluginsLike {
  matchRoute(
    pluginId: string,
    method: string,
    subPath: string,
  ): { route: PluginRouteDefinition; params: Record<string, string>; signal: AbortSignal } | null;
}

interface StelaxisServerHandle {
  app: StelaxisServerAppLike;
  db: StelaxisServerDbLike;
  events: StelaxisServerEventsLike;
  registry: CapabilityRegistry;
  runs: RunOrchestratorPort;
  plugins: StelaxisServerPluginsLike;
  publishControlToken(port: number): void;
  close(): Promise<void>;
}

type CreateStelaxisServerFn = (opts: {
  rootDir: string;
  dataDir: string;
  builtinPluginsDir?: string;
  userPluginsDir?: string;
}) => Promise<StelaxisServerHandle>;

interface SseClientHandle {
  rawFrames: string[];
  events: StelaxisEvent[];
  waitForEvent: (predicate: (ev: StelaxisEvent) => boolean, timeoutMs?: number) => Promise<StelaxisEvent>;
  disconnect: () => Promise<void>;
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function extractDownloadSummaryText(metrics: TrainerPreflightRunMetrics): string {
  const raw = metrics.downloadSummary as DownloadBannerState | string | null | undefined;
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof raw.summaryText === 'string') return raw.summaryText;
  return metrics.message ?? '';
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertNoSecretLeak(surfaceName: string, payload: unknown): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '');
  for (const secret of FORBIDDEN_SECRETS) {
    expect(text, `[REDACTION VIOLATION] leaked "${secret}" in ${surfaceName}`).not.toContain(secret);
  }
}

function matchPathTemplate(template: string, actual: string): Record<string, string> | null {
  const tSegs = template.split('/').filter(Boolean);
  const aSegs = actual.split('/').filter(Boolean);
  if (tSegs.length !== aSegs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < tSegs.length; i += 1) {
    const t = tSegs[i]!;
    const a = aSegs[i]!;
    if (t.startsWith(':')) {
      try {
        params[t.slice(1)] = decodeURIComponent(a);
      } catch {
        return null;
      }
    } else if (t !== a) {
      return null;
    }
  }
  return params;
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createValidPngBuffer(width = 1024, height = 1024): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = Buffer.from([0x78, 0x01, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  return Buffer.concat([sig, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', Buffer.alloc(0))]);
}

function makeMiniSafetensors(fillByte = 0x42): Buffer {
  const dataBytes = 48;
  const headerObj = {
    'lora_down.weight': { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] },
  };
  let headerStr = JSON.stringify(headerObj);
  headerStr = headerStr.padEnd(Math.ceil(headerStr.length / 8) * 8, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length));
  return Buffer.concat([lenBuf, headerBuf, Buffer.alloc(dataBytes, fillByte)]);
}

let cachedCreateStelaxisServer: CreateStelaxisServerFn | null = null;

async function loadCreateStelaxisServer(): Promise<CreateStelaxisServerFn> {
  if (cachedCreateStelaxisServer) return cachedCreateStelaxisServer;
  const serverEntry = path.join(WORKSPACE_ROOT, 'apps', 'server', 'src', 'app.ts');
  const mod = (await import(pathToFileURL(serverEntry).href)) as {
    createStelaxisServer: CreateStelaxisServerFn;
  };
  cachedCreateStelaxisServer = mod.createStelaxisServer;
  return cachedCreateStelaxisServer;
}

async function connectSse(baseUrl: string): Promise<SseClientHandle> {
  const ac = new AbortController();
  const res = await fetch(`${baseUrl}/api/core/events`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream' },
    signal: ac.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`SSE connect failed with HTTP ${res.status}`);
  }

  const rawFrames: string[] = [];
  const events: StelaxisEvent[] = [];
  const waiters = new Set<{
    predicate: (ev: StelaxisEvent) => boolean;
    resolve: (ev: StelaxisEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const connected = createDeferred<void>();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let sep = buffer.indexOf('\n\n');
        while (sep >= 0) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          if (frame.trim().length > 0) {
            rawFrames.push(frame);
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (eventName === 'connected') {
              connected.resolve();
            } else if (eventName === 'stelaxis' && dataLines.length > 0) {
              try {
                const parsed = JSON.parse(dataLines.join('\n')) as StelaxisEvent;
                events.push(parsed);
                for (const w of Array.from(waiters)) {
                  if (w.predicate(parsed)) {
                    clearTimeout(w.timer);
                    waiters.delete(w);
                    w.resolve(parsed);
                  }
                }
              } catch {
                // ignore malformed test frame
              }
            }
          }
          sep = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // expected on disconnect abort
    } finally {
      connected.resolve();
      for (const w of Array.from(waiters)) {
        clearTimeout(w.timer);
        waiters.delete(w);
        w.reject(new Error('SSE stream closed before expected event'));
      }
    }
  })();

  await Promise.race([
    connected.promise,
    sleep(3000).then(() => {
      throw new Error('Timed out waiting for SSE connected handshake');
    }),
  ]);

  return {
    rawFrames,
    events,
    waitForEvent(predicate, timeoutMs = 10_000): Promise<StelaxisEvent> {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<StelaxisEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(entry);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE event`));
        }, timeoutMs);
        const entry = { predicate, resolve, reject, timer };
        waiters.add(entry);
      });
    },
    async disconnect(): Promise<void> {
      ac.abort();
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error
      }
      await pump.catch(() => undefined);
    },
  };
}

function buildTestProfile(opts: {
  id: string;
  includeCivitai?: boolean;
  requiresAuth?: boolean;
  singleAssetBytes?: number;
}): ModelProfile {
  const requiresAuth = opts.requiresAuth ?? true;
  const assets: ModelProfile['assets'] = opts.singleAssetBytes
    ? [
        {
          role: 'transformer',
          sourceType: 'huggingface',
          repoOrUrl: `demo-org/${opts.id}`,
          revision: 'main',
          filename: 'model.safetensors',
          targetSubdir: '',
          requiresAuth,
          approxBytes: opts.singleAssetBytes,
        },
      ]
    : [
        {
          role: 'transformer',
          sourceType: 'huggingface',
          repoOrUrl: 'demo-org/p14-gated-transformer',
          revision: 'main',
          filename: 'transformer.safetensors',
          targetSubdir: '',
          requiresAuth,
          approxBytes: 10 * 1024 ** 3,
        },
        {
          role: 'vae',
          sourceType: 'huggingface',
          repoOrUrl: 'demo-org/p14-gated-vae',
          revision: 'main',
          filename: 'vae.safetensors',
          targetSubdir: '',
          requiresAuth,
          approxBytes: 2 * 1024 ** 3,
        },
      ];
  if (opts.includeCivitai) {
    assets.push({
      role: 'lora_base',
      sourceType: 'civitai',
      repoOrUrl: 'civitai:998877',
      revision: 'main',
      filename: 'base_civitai.safetensors',
      targetSubdir: '',
      requiresAuth: true,
      approxBytes: 1 * 1024 ** 3,
    });
  }
  return {
    schemaVersion: 2,
    id: opts.id,
    name: `P14 Test Profile (${opts.id})`,
    family: 'dit',
    engineAdapter: 'mock-adapter',
    tags: ['p14', 'test'],
    isBuiltin: true,
    assets,
    vram: {
      baseModelGb: 18,
      quantizedModelGb: 10,
      teOffloadSavingGb: 2,
      perBatch1024Gb: 2,
      rank32OverheadGb: 0.5,
      minSupportedVramGb: 16,
      recommendedVramGb: 24,
    },
    capabilities: {
      supportsQuantize: true,
      quantizeModes: ['qfloat8', 'fp8', 'none'],
      supportsTeCache: true,
      supportsGradientCheckpointing: true,
      supportsMidSampling: true,
      supportsResume: true,
      supportedResolutions: [512, 768, 1024],
    },
    defaults: {
      steps: 100,
      learningRate: 1e-4,
      loraRank: 16,
      batchSize: 1,
      gradAccum: 1,
      resolution: 1024,
      saveEvery: 50,
      optimizer: 'adamw8bit',
      scheduler: 'constant',
      dtype: 'bf16',
      quantizeMode: 'qfloat8',
      cacheTextEmbeddings: false,
      disableSampling: true,
      sampleEvery: 50,
    },
    advancedFields: [],
    conflictRules: [],
    estimatedSecPerStepL4: 3.0,
    outputFormat: 'safetensors',
  };
}

interface RealServerHarness {
  rootDir: string;
  dataDir: string;
  baseUrl: string;
  server: StelaxisServerHandle;
  datasetId: string;
  capturedLoggerLines: string[];
  busEvents: StelaxisEvent[];
  execCalls: Array<{ script: string; opts?: ExecOptions }>;
  lastBuiltSpec: { current: { extraConfig: Record<string, unknown> } | null };
  getAcquireCalls: () => number;
  setSmokeExecBehavior: (fn: ((script: string) => ExecResult) | null) => void;
  setDfExecBehavior: (fn: ((script: string) => ExecResult) | null) => void;
  openSse: () => Promise<SseClientHandle>;
  postJson: <T = Record<string, unknown>>(
    urlPath: string,
    body: unknown,
  ) => Promise<{ status: number; raw: string; json: T }>;
  getJson: <T = Record<string, unknown>>(
    urlPath: string,
  ) => Promise<{ status: number; raw: string; json: T }>;
  putJson: <T = Record<string, unknown>>(
    urlPath: string,
    body: unknown,
  ) => Promise<{ status: number; raw: string; json: T }>;
  cleanup: () => Promise<void>;
}

const activeCleanups: Array<() => Promise<void>> = [];
let preExistingTmpDirs = new Set<string>();

beforeAll(async () => {
  preExistingTmpDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)));
  await loadCreateStelaxisServer();
}, 30_000);

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

afterAll(() => {
  const leaked = fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith(TMP_PREFIX) && !preExistingTmpDirs.has(n));
  expect(leaked).toEqual([]);
});

function parseScriptEnvVar(script: string, name: string): string | undefined {
  const sq = new RegExp(`(?:^|[\\n;]\\s*)(?:export\\s+)?${name}='([^']*)'`).exec(script);
  if (sq) return sq[1];
  const dq = new RegExp(`(?:^|[\\n;]\\s*)(?:export\\s+)?${name}="([^"]*)"`).exec(script);
  if (dq) return dq[1];
  const uq = new RegExp(`(?:^|[\\n;]\\s*)(?:export\\s+)?${name}=([^\\s'";]+)`).exec(script);
  return uq ? uq[1] : undefined;
}

function isSmokeTestScript(script: string): boolean {
  if (script.includes('setsid') || script.includes('_run_train.sh')) return false;
  return (
    script.includes('#STELAXIS_P14_SMOKE_SCRIPT#') ||
    script.includes('STELAXIS_SMOKE_ID') ||
    script.includes('__STELAXIS_SMOKE_RESULT__') ||
    script.includes('STELAXIS_SMOKE_TEST_OK')
  );
}

function buildMockSmokeOkStdout(script: string, defaultEngine = 'mock.engine'): string {
  const runId = parseScriptEnvVar(script, 'STELAXIS_RUN_ID') ?? 'mock-run';
  const probeId = parseScriptEnvVar(script, 'STELAXIS_SMOKE_ID') ?? 'smoke-mock';
  const engine = parseScriptEnvVar(script, 'STELAXIS_ENGINE_ID') ?? defaultEngine;
  const smokeDir = parseScriptEnvVar(script, 'SMOKE_DIR') ?? parseScriptEnvVar(script, 'STELAXIS_SMOKE_DIR');
  const rawSmokeOut = parseScriptEnvVar(script, 'STELAXIS_SMOKE_OUTPUT_DIR') ?? parseScriptEnvVar(script, 'STELAXIS_SMOKE_OUT');
  const isolatedOutputDir =
    rawSmokeOut && !rawSmokeOut.includes('$')
      ? rawSmokeOut
      : smokeDir && !smokeDir.includes('$')
        ? `${smokeDir.replace(/\/+$/, '')}/output`
        : `/content/runs/${runId}/.stelaxis_smoke_${probeId}/output`;
  const resumeStep = Number.parseInt(parseScriptEnvVar(script, 'STELAXIS_SMOKE_RESUME_STEP') ?? '0', 10);
  const startStep = Number.isInteger(resumeStep) && resumeStep >= 0 ? resumeStep : 0;
  const isCustomEngine = engine === 'stelaxis.engine-custom-script';
  const record = {
    version: 1,
    kind: 'one_step_train',
    status: 'ok',
    engine,
    runId,
    probeId,
    cuda: true,
    executedSteps: 1,
    startStep,
    endStep: startStep + 1,
    ...(isCustomEngine
      ? {}
      : {
          totalSteps: startStep + 1,
          forwardSteps: 1,
          backwardSteps: 1,
          optimizerSteps: 1,
          stepEvidenceSource: 'pytorch_hooks',
        }),
    peakVramGb: 11.4,
    peakVramSource: 'cuda_max_memory',
    stepDurationSec: 2.2,
    isolatedOutputDir,
    savedCheckpoints: 0,
  };
  return `__STELAXIS_SMOKE_RESULT__ ${JSON.stringify(record)}\n[+] STELAXIS_SMOKE_TEST_OK\n`;
}

async function createRealServerHarness(opts: {
  profiles: ModelProfile[];
  storageProvider: StorageCloudProvider;
  coreSettings?: Record<string, { value: unknown; secret?: boolean }>;
  storageSettings?: Record<string, { value: unknown; secret?: boolean }>;
}): Promise<RealServerHarness> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const dataDir = path.join(rootDir, 'data');
  const emptyBuiltinDir = path.join(rootDir, 'empty-builtin');
  const emptyUserDir = path.join(rootDir, 'empty-user');
  const datasetDir = path.join(rootDir, 'dataset-healthy');
  const outputDir = path.join(rootDir, 'output');
  fs.mkdirSync(emptyBuiltinDir, { recursive: true });
  fs.mkdirSync(emptyUserDir, { recursive: true });
  fs.mkdirSync(datasetDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });

  for (let i = 1; i <= 4; i += 1) {
    fs.writeFileSync(path.join(datasetDir, `img_${i}.png`), createValidPngBuffer(1024, 1024));
    fs.writeFileSync(path.join(datasetDir, `img_${i}.txt`), `p14_style sample ${i}`, 'utf8');
  }

  const createStelaxisServer = await loadCreateStelaxisServer();
  const server = await createStelaxisServer({
    rootDir,
    dataDir,
    builtinPluginsDir: emptyBuiltinDir,
    userPluginsDir: emptyUserDir,
  });

  server.db.setSetting('core', 'outputDir', outputDir, false);
  for (const [k, v] of Object.entries(opts.coreSettings ?? {})) {
    server.db.setSetting('core', k, v.value, Boolean(v.secret));
  }
  for (const [k, v] of Object.entries(opts.storageSettings ?? {})) {
    server.db.setSetting('stelaxis.storage-cloud', k, v.value, Boolean(v.secret));
  }

  const capturedLoggerLines: string[] = [];
  const busEvents: StelaxisEvent[] = [];
  const execCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const lastBuiltSpec: { current: { extraConfig: Record<string, unknown> } | null } = { current: null };
  let acquireCalls = 0;
  let smokeExecBehavior: ((script: string) => ExecResult) | null = null;
  let dfExecBehavior: ((script: string) => ExecResult) | null = null;

  const busSub = server.events.subscribeAll((ev) => {
    busEvents.push(structuredClone(ev));
  });

  const computeProvider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Mock P14 GPU',
    getOverview: async () => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      accounts: [{ id: 'acc-1', label: 'Offline Account', active: true, balanceCu: 100 }],
      sessions: [],
      forwards: [],
    }),
    acquire: async (req, onProgress) => {
      acquireCalls += 1;
      onProgress?.({ stage: 'allocating', message: '正在连接离线测试 L4 实例...' });
      await sleep(10);
      return {
        id: `sess-${acquireCalls}`,
        name: `p14-l4-${acquireCalls}`,
        providerId: 'mock.compute',
        hardware: req.hardware,
        gpuName: 'NVIDIA L4',
        vramMib: 23034,
        status: 'running',
        reused: Boolean(req.reuseSession),
      };
    },
    release: async () => undefined,
    extend: async () => ({ ok: true }),
    exec: async (_session, script, execOpts): Promise<ExecResult> => {
      execCalls.push({ script, opts: execOpts });
      if (script.includes('nvidia-smi')) {
        return { ok: true, exitCode: 0, stdout: '23034\n', stderr: '' };
      }
      if (/\bdf\b/.test(script)) {
        if (dfExecBehavior) return dfExecBehavior(script);
        if (script.includes('-k')) {
          return {
            ok: true,
            exitCode: 0,
            stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 200000000 50000000 150000000 25% /content\n',
            stderr: '',
          };
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: 'Filesystem 1B-blocks Used Available Use% Mounted on\noverlay 200000000000 50000000000 150000000000 25% /content\n',
          stderr: '',
        };
      }
      if (isSmokeTestScript(script)) {
        if (smokeExecBehavior) return smokeExecBehavior(script);
        return {
          ok: true,
          exitCode: 0,
          stdout: buildMockSmokeOkStdout(script, 'mock.engine'),
          stderr: '',
        };
      }
      if (script.includes('STELAXIS_POLL:')) {
        const chunk = 'step 50/100 loss=0.092 1.20s/it\nstep 100/100 loss=0.041 1.15s/it\n';
        const payload = {
          offset: Buffer.byteLength(chunk, 'utf8'),
          size: Buffer.byteLength(chunk, 'utf8'),
          alive: false,
          rc: 0,
          chunk,
          partial: false,
        };
        return { ok: true, exitCode: 0, stdout: `STELAXIS_POLL:${JSON.stringify(payload)}`, stderr: '' };
      }
      return { ok: true, exitCode: 0, stdout: 'ok\n', stderr: '' };
    },
    uploadFile: async () => undefined,
    downloadFile: async () => undefined,
    packAndUploadDir: async () => ({ fileCount: 8, archiveBytes: 8192 }),
    downloadAndExtractDir: async (_session, _remoteDir, localDir) => {
      fs.mkdirSync(localDir, { recursive: true });
      fs.writeFileSync(path.join(localDir, 'p14_final.safetensors'), makeMiniSafetensors());
      return { downloadedBytes: 8192, fileCount: 1 };
    },
    mountStorage: async () => ({ ok: true, mountPath: '/content/drive' }),
    openPortForward: async () => {
      throw new Error('not used');
    },
    closePortForward: async () => undefined,
  };

  provideMockDeliveryInventory(computeProvider, 'mock training execution completed\n');

  const datasetRecord: DatasetRecord = {
    id: 'ds-p14-healthy',
    name: 'p14_healthy_ds',
    localPath: datasetDir,
    importMode: 'folder',
    fileCount: 4,
    totalBytes: 16_384,
    createdAt: Date.now(),
  };

  const datasetProvider: DatasetProvider & {
    getDatasetHealth: (id: string) => Promise<{
      totalImages: number;
      captionedCount: number;
      missingCaptionFiles: string[];
      emptyCaptionFiles: string[];
      captionReadErrorFiles: string[];
      corruptedFiles: string[];
      smallImageFiles: string[];
      readyForTraining: boolean;
      captionCoverage: number;
    }>;
  } = {
    id: 'mock.dataset',
    listDatasets: async () => [datasetRecord],
    getDataset: async (id) => (id === datasetRecord.id ? datasetRecord : null),
    getDatasetHealth: async () => ({
      totalImages: 4,
      captionedCount: 4,
      missingCaptionFiles: [],
      emptyCaptionFiles: [],
      captionReadErrorFiles: [],
      corruptedFiles: [],
      smallImageFiles: [],
      readyForTraining: true,
      captionCoverage: 1,
    }),
  };

  const engine: TrainingEngine = {
    id: 'mock.engine',
    displayName: 'Mock P14 Headless Engine',
    description: 'Offline deterministic training engine for P14 SSE & redaction verification',
    getVersionInfo: async () => ({ pinnedRef: 'p14-test-sha', mode: 'pinned' }),
    listRecipes: async () => [],
    importRecipe: async (r) => r,
    listModelProfiles: async () => opts.profiles,
    buildInstallScript: () => 'echo "[install] mock engine ready"',
    buildSmokeTestScript: (spec, runCtx) => {
      const rawProbe = spec.extraConfig?.__stelaxisSmokeProbeId;
      const probeId = typeof rawProbe === 'string' && rawProbe.trim() ? rawProbe.trim() : 'smoke-mock';
      const runId = spec.runId || runCtx.runId;
      const smokeDir = `${runCtx.remoteRunDir.replace(/\/+$/, '')}/.stelaxis_smoke_${probeId}`;
      return [
        '#STELAXIS_P14_SMOKE_SCRIPT#',
        `export STELAXIS_RUN_ID='${runId}'`,
        `export STELAXIS_SMOKE_ID='${probeId}'`,
        `export STELAXIS_ENGINE_ID='${spec.engineId || 'mock.engine'}'`,
        `export SMOKE_DIR='${smokeDir}'`,
        `export STELAXIS_SMOKE_OUT='${smokeDir}/output'`,
        "export STELAXIS_SMOKE_CAPABILITY='one_step_train'",
        'echo "smoke"',
      ].join('\n');
    },
    buildJobFiles: (spec, runCtx) => {
      lastBuiltSpec.current = { extraConfig: structuredClone(spec.extraConfig) };
      return [
        {
          remotePath: `${runCtx.remoteRunDir}/job_config.yaml`,
          content: `job: ${spec.jobName}\n`,
          mode: '0644',
        },
      ];
    },
    buildLaunchScript: () => '#!/usr/bin/env bash\necho "launched"\n',
    parseLogLine: (line) => {
      const sm = line.match(/step\s+(\d+)\/(\d+)/i);
      const lm = line.match(/loss[=:]\s*([0-9.]+)/i);
      if (!sm && !lm) return null;
      return {
        step: sm ? Number(sm[1]) : undefined,
        totalSteps: sm ? Number(sm[2]) : undefined,
        loss: lm ? Number(lm[1]) : undefined,
      };
    },
  };

  const capDisposables: Disposable[] = [
    server.registry.registerComputeProvider(computeProvider),
    server.registry.registerDatasetProvider(datasetProvider),
    server.registry.registerTrainingEngine(engine),
    server.registry.registerStorageProvider(opts.storageProvider),
  ];

  const trainerManifest = JSON.parse(
    fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8'),
  ) as PluginManifest;
  const trainerDataDir = path.join(dataDir, 'plugin-data', trainerManifest.id);
  fs.mkdirSync(trainerDataDir, { recursive: true });
  const trainerRoutes: PluginRouteDefinition[] = [];
  const trainerSubs: Disposable[] = [];
  const trainerRouteScope = new AbortController();

  const origMatchRoute = server.plugins.matchRoute.bind(server.plugins);
  server.plugins.matchRoute = (pluginId, method, subPath) => {
    if (pluginId === trainerManifest.id) {
      if (trainerRouteScope.signal.aborted) return null;
      const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
      for (const route of trainerRoutes) {
        if (route.method !== method.toUpperCase()) continue;
        const params = matchPathTemplate(route.path, cleanSub);
        if (params !== null) return { route, params, signal: trainerRouteScope.signal };
      }
      return null;
    }
    return origMatchRoute(pluginId, method, subPath);
  };

  const trainerCtx: PluginContext = {
    pluginId: trainerManifest.id,
    manifest: trainerManifest,
    rootDir: TRAINER_PLUGIN_ROOT,
    dataDir: trainerDataDir,
    appDataRoot: dataDir,
    logger: {
      info: (msg, meta) => capturedLoggerLines.push(`INFO ${msg} ${meta ? JSON.stringify(meta) : ''}`),
      warn: (msg, meta) => capturedLoggerLines.push(`WARN ${msg} ${meta ? JSON.stringify(meta) : ''}`),
      error: (msg, meta) => capturedLoggerLines.push(`ERROR ${msg} ${meta ? JSON.stringify(meta) : ''}`),
    },
    events: {
      emit: (ev) => server.events.emit(ev),
      on: (type, handler) => {
        const d = server.events.on(type, handler);
        trainerSubs.push(d);
        return d;
      },
    },
    settings: {
      getAll: () => server.db.getScopeSettings(trainerManifest.id, false),
      get: <T = unknown>(key: string, fallback?: T): T =>
        server.db.getSetting<T>(trainerManifest.id, key, fallback),
      set: (key, value, setOpts) => {
        server.db.setSetting(trainerManifest.id, key, value, Boolean(setOpts?.secret));
      },
      getCore: <T = unknown>(key: string, fallback?: T): T =>
        server.db.getSetting<T>('core', key, fallback),
    },
    registry: server.registry,
    runs: server.runs,
    subscriptions: trainerSubs,
    registerRoute: (route) => {
      trainerRoutes.push(route);
      return {
        dispose: () => {
          const idx = trainerRoutes.indexOf(route);
          if (idx >= 0) trainerRoutes.splice(idx, 1);
        },
      };
    },
    registerInterval: (fn, intervalMs) => {
      const timer = setInterval(() => {
        void Promise.resolve(fn()).catch(() => undefined);
      }, intervalMs);
      const d: Disposable = { dispose: () => clearInterval(timer) };
      trainerSubs.push(d);
      return d;
    },
    registerDiagnostic: () => ({ dispose: () => undefined }),
  };

  await trainerPlugin.activate(compatHarness(trainerCtx));
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  if (!port) throw new Error('Failed to bind ephemeral loopback port');
  server.publishControlToken(port);
  const baseUrl = `http://127.0.0.1:${port}`;

  const sseClients: SseClientHandle[] = [];
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    trainerRouteScope.abort();
    for (const c of sseClients) await c.disconnect().catch(() => undefined);
    busSub.dispose();
    for (const d of trainerSubs.splice(0).reverse()) {
      await Promise.resolve(d.dispose()).catch(() => undefined);
    }
    for (const d of capDisposables.splice(0).reverse()) {
      await Promise.resolve(d.dispose()).catch(() => undefined);
    }
    await server.close().catch(() => undefined);
    fs.rmSync(rootDir, { recursive: true, force: true });
  };
  activeCleanups.push(cleanup);

  const requestJson = async <T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT',
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; raw: string; json: T }> => {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, init);
    const raw = await res.text();
    let json: T;
    try {
      json = JSON.parse(raw) as T;
    } catch {
      json = {} as T;
    }
    return { status: res.status, raw, json };
  };

  return {
    rootDir,
    dataDir,
    baseUrl,
    server,
    datasetId: datasetRecord.id,
    capturedLoggerLines,
    busEvents,
    execCalls,
    lastBuiltSpec,
    getAcquireCalls: () => acquireCalls,
    setSmokeExecBehavior: (fn) => {
      smokeExecBehavior = fn;
    },
    setDfExecBehavior: (fn) => {
      dfExecBehavior = fn;
    },
    openSse: async () => {
      const client = await connectSse(baseUrl);
      sseClients.push(client);
      return client;
    },
    postJson: (urlPath, body) => requestJson('POST', urlPath, body),
    getJson: (urlPath) => requestJson('GET', urlPath),
    putJson: (urlPath, body) => requestJson('PUT', urlPath, body),
    cleanup,
  };
}

function dedupeConsecutiveStatuses(events: readonly StelaxisEvent[], runId: string): RunStatus[] {
  const out: RunStatus[] = [];
  for (const ev of events) {
    if (ev.type !== 'run.updated' || ev.run.id !== runId) continue;
    if (out[out.length - 1] !== ev.run.status) out.push(ev.run.status);
  }
  return out;
}

describe('P14 adversarial verification: state sequence, live SSE download progress, reconnect recovery & zero-leak credential redaction', () => {
  it('streams strict preflight -> grabbing -> downloading -> installing -> running -> completed order with real-time storage.download.progress over createStelaxisServer SSE', async () => {
    const profile = buildTestProfile({ id: 'p14-e2e-stream', requiresAuth: true });
    const transformerBytes = 10 * 1024 ** 3;
    const vaeBytes = 2 * 1024 ** 3;

    const storageProvider: StorageCloudProvider = {
      id: 'mock.storage',
      displayName: 'Mock Storage Cloud',
      listCachedModels: async () => [],
      evictCacheEntry: async () => false,
      archiveArtifacts: async () => ({ ok: true, destinations: [] }),
      checkSourceAccess: async () => ({ ok: true, detail: '源站可访问（HTTP 200）' }),
      ensureAssetsOnSession: async (req) => {
        req.onProgress?.({
          taskId: 'dl-transformer',
          assetRole: 'transformer',
          sourceLabel: 'HuggingFace:demo-org/p14-gated-transformer/transformer.safetensors',
          downloadedBytes: 0,
          totalBytes: transformerBytes,
          speedBytesPerSec: 0,
          cacheHit: false,
          stage: 'checking_cache',
        });
        await sleep(30);
        req.onProgress?.({
          taskId: 'dl-transformer',
          assetRole: 'transformer',
          sourceLabel: 'HuggingFace:demo-org/p14-gated-transformer/transformer.safetensors',
          downloadedBytes: 5 * 1024 ** 3,
          totalBytes: transformerBytes,
          speedBytesPerSec: 385 * 1024 * 1024,
          cacheHit: false,
          stage: 'downloading',
        });
        await sleep(240);
        req.onProgress?.({
          taskId: 'dl-vae',
          assetRole: 'vae',
          sourceLabel: 'HuggingFace:demo-org/p14-gated-vae/vae.safetensors',
          downloadedBytes: 1 * 1024 ** 3,
          totalBytes: vaeBytes,
          speedBytesPerSec: 120 * 1024 * 1024,
          cacheHit: false,
          stage: 'downloading',
        });
        await sleep(240);
        req.onProgress?.({
          taskId: 'dl-transformer',
          assetRole: 'transformer',
          sourceLabel: 'HuggingFace:demo-org/p14-gated-transformer/transformer.safetensors',
          downloadedBytes: transformerBytes,
          totalBytes: transformerBytes,
          speedBytesPerSec: 400 * 1024 * 1024,
          cacheHit: false,
          stage: 'done',
        });
        req.onProgress?.({
          taskId: 'dl-vae',
          assetRole: 'vae',
          sourceLabel: 'HuggingFace:demo-org/p14-gated-vae/vae.safetensors',
          downloadedBytes: vaeBytes,
          totalBytes: vaeBytes,
          speedBytesPerSec: 150 * 1024 * 1024,
          cacheHit: false,
          stage: 'done',
        });
        return {
          ok: true,
          resolvedPaths: {
            transformer: '/content/models/p14-e2e-stream/transformer.safetensors',
            vae: '/content/models/p14-e2e-stream/vae.safetensors',
          },
          cacheHits: 0,
          downloadedBytes: transformerBytes + vaeBytes,
          elapsedMs: 520,
        };
      },
    };

    const h = await createRealServerHarness({
      profiles: [profile],
      storageProvider,
      coreSettings: { hfToken: { value: HF_SECRET, secret: true } },
    });

    const sse = await h.openSse();
    const startRes = await h.postJson<{ ok: boolean; run?: RunRecord }>('/api/plugins/stelaxis.trainer-studio/start', {
      engineId: 'mock.engine',
      profileId: profile.id,
      datasetId: h.datasetId,
      hardware: 'L4',
      jobName: 'p14_order_check',
      steps: 100,
      enableSmokeTest: false,
    });
    expect(startRes.status).toBe(200);
    expect(startRes.json.ok).toBe(true);
    const runId = startRes.json.run!.id;

    await sse.waitForEvent(
      (ev) => ev.type === 'run.updated' && ev.run.id === runId && ev.run.status === 'completed',
      12_000,
    );

    // 1. Strict state sequence via REAL HTTP SSE and EventBus
    const sseStatuses = dedupeConsecutiveStatuses(sse.events, runId);
    const busStatuses = dedupeConsecutiveStatuses(h.busEvents, runId);
    for (const seq of [sseStatuses, busStatuses]) {
      expect(seq[0], `expected initial status preflight, got: ${seq.join(' -> ')}`).toBe('preflight');
      const idxPreflight = seq.indexOf('preflight');
      const idxGrabbing = seq.indexOf('grabbing');
      const idxDownloading = seq.indexOf('downloading');
      const idxInstalling = seq.indexOf('installing');
      const idxRunning = seq.indexOf('running');
      const idxCompleted = seq.indexOf('completed');
      expect(idxPreflight).toBeGreaterThanOrEqual(0);
      expect(idxGrabbing).toBeGreaterThan(idxPreflight);
      expect(idxDownloading).toBeGreaterThan(idxGrabbing);
      expect(idxInstalling).toBeGreaterThan(idxDownloading);
      expect(idxRunning).toBeGreaterThan(idxInstalling);
      expect(idxCompleted).toBeGreaterThan(idxRunning);
      expect(seq[seq.length - 1]).toBe('completed');
      // No regression after downloading / installing / running
      expect(seq.lastIndexOf('downloading')).toBeLessThan(idxInstalling);
      expect(seq.lastIndexOf('installing')).toBeLessThan(idxRunning);
      expect(seq.lastIndexOf('running')).toBeLessThan(idxCompleted);
    }

    // 2. Real-time storage.download.progress SSE events occurred strictly during downloading phase
    const downloadEvs = sse.events.filter(
      (ev): ev is Extract<StelaxisEvent, { type: 'storage.download.progress' }> =>
        ev.type === 'storage.download.progress' && ev.runId === runId,
    );
    expect(downloadEvs.length).toBeGreaterThanOrEqual(2);
    expect(downloadEvs.some((ev) => ev.progress.stage === 'downloading' && ev.progress.downloadedBytes > 0)).toBe(true);
    expect(downloadEvs.some((ev) => ev.progress.stage === 'done' && ev.progress.downloadedBytes === ev.progress.totalBytes)).toBe(true);

    const firstDownloadStatusIdx = sse.events.findIndex(
      (ev) => ev.type === 'run.updated' && ev.run.id === runId && ev.run.status === 'downloading',
    );
    const firstInstallStatusIdx = sse.events.findIndex(
      (ev) => ev.type === 'run.updated' && ev.run.id === runId && ev.run.status === 'installing',
    );
    const firstProgressIdx = sse.events.findIndex(
      (ev) => ev.type === 'storage.download.progress' && ev.runId === runId,
    );
    const lastProgressIdx = sse.events.reduce(
      (acc, ev, idx) => (ev.type === 'storage.download.progress' && ev.runId === runId ? idx : acc),
      -1,
    );
    expect(firstProgressIdx).toBeGreaterThan(firstDownloadStatusIdx);
    expect(lastProgressIdx).toBeLessThan(firstInstallStatusIdx);

    // 3. Verify resolvedAssetPaths propagated to engine.buildJobFiles
    expect(h.lastBuiltSpec.current?.extraConfig.resolvedAssetPaths).toEqual({
      transformer: '/content/models/p14-e2e-stream/transformer.safetensors',
      vae: '/content/models/p14-e2e-stream/vae.safetensors',
    });

    // 4. Verify run.updated + SQLite persisted download summary and preflight metadata
    const persisted = await h.getJson<{ run: RunRecord; logs: RunEventRecord[] }>(`/api/core/runs/${encodeURIComponent(runId)}`);
    expect(persisted.status).toBe(200);
    expect(persisted.json.run.status).toBe('completed');
    const persistedMetrics = persisted.json.run.metrics as TrainerPreflightRunMetrics;
    expect(persistedMetrics.preflightOk).toBe(true);
    expect(persistedMetrics.downloadProgress).toBeTruthy();
    expect(extractDownloadSummaryText(persistedMetrics)).toContain('GB');
    expect(persisted.json.logs.length).toBeGreaterThan(0);

    // Zero secret leakage even in the happy path
    assertNoSecretLeak('happy-path SSE frames', sse.rawFrames);
    assertNoSecretLeak('happy-path /api/core/runs/:id', persisted.raw);
    assertNoSecretLeak('happy-path logger', h.capturedLoggerLines);
  });

  it('recovers mid-download progress and preflight summary from /api/core/runs and /logs after abrupt SSE disconnect & reconnect', async () => {
    const totalBytes = 12 * 1024 ** 3;
    const profile = buildTestProfile({ id: 'p14-reconnect', requiresAuth: false, singleAssetBytes: totalBytes });
    const tick1Bytes = 4 * 1024 ** 3;
    const tick2Bytes = Math.round(9.2 * 1024 ** 3);

    const tick1Sent = createDeferred<void>();
    const allowTick2 = createDeferred<void>();
    const tick2Sent = createDeferred<void>();
    const allowFinish = createDeferred<void>();

    const storageProvider: StorageCloudProvider = {
      id: 'mock.storage',
      displayName: 'Mock Storage Cloud',
      listCachedModels: async () => [],
      evictCacheEntry: async () => false,
      archiveArtifacts: async () => ({ ok: true, destinations: [] }),
      checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
      ensureAssetsOnSession: async (req) => {
        req.onProgress?.({
          taskId: 'dl-main',
          assetRole: 'transformer',
          sourceLabel: 'HuggingFace:demo-org/p14-reconnect/model.safetensors',
          downloadedBytes: tick1Bytes,
          totalBytes,
          speedBytesPerSec: 385 * 1024 * 1024,
          cacheHit: false,
          stage: 'downloading',
        });
        tick1Sent.resolve();
        await allowTick2.promise;
        await sleep(260);
        req.onProgress?.({
          taskId: 'dl-main',
          assetRole: 'transformer',
          sourceLabel: 'HuggingFace:demo-org/p14-reconnect/model.safetensors',
          downloadedBytes: tick2Bytes,
          totalBytes,
          speedBytesPerSec: 410 * 1024 * 1024,
          cacheHit: false,
          stage: 'downloading',
        });
        tick2Sent.resolve();
        await allowFinish.promise;
        req.onProgress?.({
          taskId: 'dl-main',
          assetRole: 'transformer',
          sourceLabel: 'HuggingFace:demo-org/p14-reconnect/model.safetensors',
          downloadedBytes: totalBytes,
          totalBytes,
          speedBytesPerSec: 420 * 1024 * 1024,
          cacheHit: false,
          stage: 'done',
        });
        return {
          ok: true,
          resolvedPaths: {
            transformer: '/content/models/p14-reconnect/model.safetensors',
          },
          cacheHits: 0,
          downloadedBytes: totalBytes,
          elapsedMs: 600,
        };
      },
    };

    const h = await createRealServerHarness({
      profiles: [profile],
      storageProvider,
    });

    // Phase 1: SSE Client #1 connects and receives initial downloading progress
    const sse1 = await h.openSse();
    const startRes = await h.postJson<{ ok: boolean; run?: RunRecord }>('/api/plugins/stelaxis.trainer-studio/start', {
      engineId: 'mock.engine',
      profileId: profile.id,
      datasetId: h.datasetId,
      hardware: 'L4',
      jobName: 'p14_sse_reconnect',
      steps: 100,
      enableSmokeTest: false,
    });
    expect(startRes.status).toBe(200);
    const runId = startRes.json.run!.id;

    await tick1Sent.promise;
    await sse1.waitForEvent(
      (ev) => ev.type === 'storage.download.progress' && ev.runId === runId && ev.progress.stage === 'downloading',
      8_000,
    );

    // Phase 2: Simulate abrupt SSE disconnect (browser reload / network drop)
    await sse1.disconnect();

    // Advance download while ZERO SSE clients are connected
    allowTick2.resolve();
    await tick2Sent.promise;
    await sleep(60);

    // Phase 3: Reconnecting client recovers state strictly from HTTP /api/core/runs & /logs
    const listRes = await h.getJson<{ runs: RunRecord[] }>(
      '/api/core/runs?kind=train&pluginId=stelaxis.trainer-studio&limit=50',
    );
    expect(listRes.status).toBe(200);
    const recoveredFromList = listRes.json.runs.find((r) => r.id === runId);
    expect(recoveredFromList).toBeDefined();
    expect(recoveredFromList!.status).toBe('downloading');
    const listMetrics = recoveredFromList!.metrics as TrainerPreflightRunMetrics;
    expect(listMetrics.preflightOk).toBe(true);
    expect(listMetrics.preflightReport).toBeDefined();
    expect(Array.isArray(listMetrics.preflightReport?.checks)).toBe(true);
    expect((listMetrics.preflightReport?.checks?.length ?? 0)).toBeGreaterThan(0);
    expect(listMetrics.downloadProgress).toBeTruthy();
    expect(listMetrics.downloadProgress!.stage).toBe('downloading');
    expect(listMetrics.downloadProgress!.downloadedBytes).toBeGreaterThanOrEqual(tick2Bytes);
    expect(listMetrics.downloadProgress!.totalBytes).toBe(totalBytes);
    expect(listMetrics.downloadProgress!.speedBytesPerSec).toBeGreaterThan(0);
    expect(extractDownloadSummaryText(listMetrics)).toContain('底模下载');
    expect(extractDownloadSummaryText(listMetrics)).toContain('GB');

    const logsBeforeReconnect = await h.getJson<{ logs: RunEventRecord[] }>(
      `/api/core/runs/${encodeURIComponent(runId)}/logs?limit=400`,
    );
    expect(logsBeforeReconnect.status).toBe(200);
    expect(logsBeforeReconnect.json.logs.length).toBeGreaterThan(0);
    const lastSeqBeforeReconnect = logsBeforeReconnect.json.logs[logsBeforeReconnect.json.logs.length - 1]!.seq;
    for (let i = 1; i < logsBeforeReconnect.json.logs.length; i += 1) {
      expect(logsBeforeReconnect.json.logs[i]!.seq).toBeGreaterThan(logsBeforeReconnect.json.logs[i - 1]!.seq);
    }

    // Phase 4: SSE Client #2 reconnects and resumes live stream to completion
    const sse2 = await h.openSse();
    allowFinish.resolve();

    await sse2.waitForEvent(
      (ev) => ev.type === 'storage.download.progress' && ev.runId === runId && ev.progress.stage === 'done',
      8_000,
    );
    await sse2.waitForEvent(
      (ev) => ev.type === 'run.updated' && ev.run.id === runId && ev.run.status === 'completed',
      10_000,
    );

    const deltaLogs = await h.getJson<{ logs: RunEventRecord[] }>(
      `/api/core/runs/${encodeURIComponent(runId)}/logs?sinceSeq=${lastSeqBeforeReconnect}&limit=400`,
    );
    expect(deltaLogs.status).toBe(200);
    expect(deltaLogs.json.logs.length).toBeGreaterThan(0);
    expect(deltaLogs.json.logs.every((entry) => entry.seq > lastSeqBeforeReconnect)).toBe(true);
  });

  it('formats cache-hit SSE progress and recovers banner state in monitorTypes & useTrainerMonitor with per-run isolation', async () => {
    const profile = buildTestProfile({ id: 'p14-cache-hit', requiresAuth: false });
    const storageProvider: StorageCloudProvider = {
      id: 'mock.storage',
      displayName: 'Mock Storage Cloud',
      listCachedModels: async () => [],
      evictCacheEntry: async () => false,
      archiveArtifacts: async () => ({ ok: true, destinations: [] }),
      checkSourceAccess: async () => ({ ok: true, detail: 'ok' }),
      ensureAssetsOnSession: async (req) => {
        req.onProgress?.({
          taskId: 'cache-1',
          assetRole: 'transformer',
          sourceLabel: 'Cache:demo-org/p14-cache-hit',
          downloadedBytes: 0,
          totalBytes: 10 * 1024 ** 3,
          speedBytesPerSec: 0,
          cacheHit: true,
          stage: 'done',
        });
        return {
          ok: true,
          resolvedPaths: {
            transformer: '/content/models/p14-cache-hit/transformer.safetensors',
            vae: '/content/models/p14-cache-hit/vae.safetensors',
          },
          cacheHits: 2,
          downloadedBytes: 0,
          elapsedMs: 800,
        };
      },
    };

    const h = await createRealServerHarness({
      profiles: [profile],
      storageProvider,
    });
    const sse = await h.openSse();
    const startRes = await h.postJson<{ ok: boolean; run?: RunRecord }>('/api/plugins/stelaxis.trainer-studio/start', {
      engineId: 'mock.engine',
      profileId: profile.id,
      datasetId: h.datasetId,
      hardware: 'L4',
      jobName: 'p14_cache_hit_sse',
      steps: 100,
      enableSmokeTest: false,
    });
    expect(startRes.status).toBe(200);
    const runId = startRes.json.run!.id;

    await sse.waitForEvent(
      (ev) => ev.type === 'run.updated' && ev.run.id === runId && ev.run.status === 'completed',
      10_000,
    );

    const cacheEv = sse.events.find(
      (ev): ev is Extract<StelaxisEvent, { type: 'storage.download.progress' }> =>
        ev.type === 'storage.download.progress' && ev.runId === runId && ev.progress.cacheHit === true,
    );
    expect(cacheEv).toBeDefined();

    const finalRun = h.server.runs.getRun(runId)!;
    const finalMetrics = finalRun.metrics as TrainerPreflightRunMetrics;
    expect(extractDownloadSummaryText(finalMetrics)).toContain('底模缓存命中');
    expect(extractDownloadSummaryText(finalMetrics)).toContain('就绪');

    // Verify monitorTypes pipeline stages (preserving P09 6-stage labels) & pre-acquire/post-acquire stage mapping
    expect(TRAIN_PIPELINE_STAGES.map((s) => s.id)).toEqual([
      'grabbing',
      'preflight',
      'downloading',
      'installing',
      'running',
      'finishing',
    ]);

    const preAcquirePreflightStages = resolvePipelineStages({
      ...finalRun,
      status: 'preflight',
      session: null,
      finishedAt: null,
    });
    expect(preAcquirePreflightStages.find((s) => s.id === 'preflight')?.state).toBe('active');
    expect(preAcquirePreflightStages.find((s) => s.id === 'grabbing')?.state).toBe('pending');

    const grabbingStages = resolvePipelineStages({
      ...finalRun,
      status: 'grabbing',
      session: null,
      finishedAt: null,
      metrics: { ...finalRun.metrics, preflightOk: true },
    });
    expect(grabbingStages.find((s) => s.id === 'grabbing')?.state).toBe('active');
    expect(grabbingStages.find((s) => s.id === 'preflight')?.state).toBe('completed');

    const downloadingRun: RunRecord = {
      ...finalRun,
      status: 'downloading',
      finishedAt: null,
      metrics: {
        ...finalRun.metrics,
        downloadProgress: {
          taskId: 'dl-1',
          assetRole: 'transformer',
          sourceLabel: 'HF:demo',
          downloadedBytes: Math.round(14.2 * 1024 ** 3),
          totalBytes: Math.round(23.8 * 1024 ** 3),
          speedBytesPerSec: 385 * 1024 * 1024,
          cacheHit: false,
          stage: 'downloading',
        },
      },
    };
    const resolvedDlStages = resolvePipelineStages(downloadingRun);
    expect(resolvedDlStages.find((s) => s.id === 'grabbing')?.state).toBe('completed');
    expect(resolvedDlStages.find((s) => s.id === 'preflight')?.state).toBe('completed');
    expect(resolvedDlStages.find((s) => s.id === 'downloading')?.state).toBe('active');
    expect(resolvedDlStages.find((s) => s.id === 'installing')?.state).toBe('pending');

    const recoveredBanner = formatDownloadBannerFromMetrics(downloadingRun, null);
    expect(recoveredBanner).toBeTruthy();
    expect(recoveredBanner!.stage).toBe('downloading');
    expect(recoveredBanner!.summaryText).toContain('底模下载');
    expect(recoveredBanner!.summaryText).toContain('14.2 / 23.8 GB');

    const leakyBanner = formatDownloadBannerFromMetrics(downloadingRun, {
      taskId: 'dl-leaky-ui',
      assetRole: 'transformer',
      sourceLabel: `https://huggingface.co/demo?token=${HF_SECRET} ${CIVITAI_SECRET} ${BEARER_SECRET}`,
      downloadedBytes: Math.round(14.2 * 1024 ** 3),
      totalBytes: Math.round(23.8 * 1024 ** 3),
      speedBytesPerSec: 385 * 1024 * 1024,
      cacheHit: false,
      stage: 'downloading',
    });
    assertNoSecretLeak('formatDownloadBannerFromMetrics(leaky liveProgress)', leakyBanner);

    // Verify useTrainerMonitor subscribes to storage.download.progress with strict runId isolation
    const stateSlots: unknown[] = [];
    const queuedUpdaters: Array<{ idx: number; next: unknown }> = [];
    const refSlots: Array<{ current: unknown }> = [];
    const memoSlots: Array<{ deps?: readonly unknown[]; value: unknown }> = [];
    const effectSlots: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = [];
    let stateCursor = 0;
    let refCursor = 0;
    let memoCursor = 0;
    let effectCursor = 0;
    const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]): boolean => {
      if (!prev || !next || prev.length !== next.length) return true;
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true;
      }
      return false;
    };
    const flushStates = () => {
      while (queuedUpdaters.length > 0) {
        const item = queuedUpdaters.shift()!;
        stateSlots[item.idx] =
          typeof item.next === 'function'
            ? (item.next as (p: unknown) => unknown)(stateSlots[item.idx])
            : item.next;
      }
    };

    vi.resetModules();
    vi.doMock('react', () => ({
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateCursor++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = typeof init === 'function' ? (init as () => T)() : init;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          queuedUpdaters.push({ idx, next });
        };
        return [stateSlots[idx] as T, setState] as const;
      },
      useRef: <T,>(init: T) => {
        const idx = refCursor++;
        if (!refSlots[idx]) refSlots[idx] = { current: init };
        return refSlots[idx] as { current: T };
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useMemo: <T,>(fn: () => T, deps?: readonly unknown[]) => {
        const idx = memoCursor++;
        const prev = memoSlots[idx];
        if (!prev || depsChanged(prev.deps, deps)) memoSlots[idx] = { deps, value: fn() };
        return memoSlots[idx]!.value as T;
      },
      useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
        const idx = effectCursor++;
        const prev = effectSlots[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          prev?.cleanup?.();
          const cleanup = fn();
          effectSlots[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        }
      },
    }));

    try {
      const { useTrainerMonitor } = (await import('./compatibility-ui/useTrainerMonitor.js')) as {
        useTrainerMonitor: (opts: {
          host: PluginClientHost;
          pluginId: string;
          catalog: { engines: []; profiles: []; datasets: []; providers: []; presets: []; hasDatasetProvider: boolean; hasStorageCloud: boolean; hasWorkflowAutomation: boolean; datasetManagePath: null; gpuTiers: [] };
          hasUrlDataset: boolean;
          onSwitchToRunView: () => void;
          onApplyRunConfig: () => void;
        }) => {
          selectedRun: RunRecord | null;
          liveDownloadProgress?: CloudDownloadProgress | null;
          selectRun: (run: RunRecord) => void;
        };
      };

      const subscribers = new Set<(ev: StelaxisEvent) => void>();
      const mockHost: PluginClientHost = {
        apiBase: '',
        fetchJson: async <T,>(url: string) => {
          if (url.includes('/runs/history')) throw new Error('force fallback to /api/core/runs');
          if (url.includes('/api/core/runs?')) return { runs: [downloadingRun] } as T;
          if (url.includes('/logs')) return { logs: [] } as T;
          return {} as T;
        },
        toast: () => undefined,
        pickDirectory: async () => null,
        pickFile: async () => null,
        openExternal: async () => undefined,
        subscribe: (fn) => {
          subscribers.add(fn);
          return () => subscribers.delete(fn);
        },
        navigate: () => undefined,
      };

      const renderHook = () => {
        flushStates();
        stateCursor = 0;
        refCursor = 0;
        memoCursor = 0;
        effectCursor = 0;
        return useTrainerMonitor({
          host: mockHost,
          pluginId: 'stelaxis.trainer-studio',
          catalog: {
            engines: [],
            profiles: [],
            datasets: [],
            providers: [],
            presets: [],
            hasDatasetProvider: true,
            hasStorageCloud: true,
            hasWorkflowAutomation: false,
            datasetManagePath: null,
            gpuTiers: [],
          },
          hasUrlDataset: false,
          onSwitchToRunView: () => undefined,
          onApplyRunConfig: () => undefined,
        });
      };

      renderHook();
      await sleep(25);
      let hook = renderHook();
      expect(hook.selectedRun?.id).toBe(downloadingRun.id);

      // Foreign runId download progress must NOT overwrite selectedRun liveDownloadProgress
      const foreignProgress: CloudDownloadProgress = {
        taskId: 'foreign-dl',
        assetRole: 'transformer',
        sourceLabel: 'foreign',
        downloadedBytes: 999,
        totalBytes: 1000,
        speedBytesPerSec: 100,
        cacheHit: false,
        stage: 'downloading',
      };
      for (const fn of subscribers) {
        fn({ type: 'storage.download.progress', runId: 'other-run-999', progress: foreignProgress });
      }
      hook = renderHook();
      expect(hook.liveDownloadProgress?.taskId).not.toBe('foreign-dl');

      // Matching runId download progress updates liveDownloadProgress
      const ownProgress: CloudDownloadProgress = {
        taskId: 'own-dl',
        assetRole: 'transformer',
        sourceLabel: 'HF:demo',
        downloadedBytes: Math.round(16 * 1024 ** 3),
        totalBytes: Math.round(23.8 * 1024 ** 3),
        speedBytesPerSec: 420 * 1024 * 1024,
        cacheHit: false,
        stage: 'downloading',
      };
      for (const fn of subscribers) {
        fn({ type: 'storage.download.progress', runId: downloadingRun.id, progress: ownProgress });
      }
      hook = renderHook();
      expect(hook.liveDownloadProgress?.taskId).toBe('own-dl');
      expect(hook.liveDownloadProgress?.downloadedBytes).toBe(ownProgress.downloadedBytes);

      // Terminal run.updated clears stale liveDownloadProgress
      for (const fn of subscribers) {
        fn({
          type: 'run.updated',
          run: { ...downloadingRun, status: 'completed', finishedAt: Date.now() },
        });
      }
      hook = renderHook();
      expect(hook.liveDownloadProgress ?? null).toBeNull();
    } finally {
      for (const slot of effectSlots) slot?.cleanup?.();
      vi.doUnmock('react');
      vi.resetModules();
    }
  });

  it('enforces ZERO plaintext credential leaks (hf_secret_test_token_xyz999, civitai_secret_abc888, Bearer secret_bbb) across HTTP, /preflight, /logs, SSE & persisted run.metrics', async () => {
    const profile = buildTestProfile({ id: 'p14-redaction', includeCivitai: true, requiresAuth: true });
    let accessMode: 'block_leaky' | 'throw_leaky' | 'allow_leaky' = 'block_leaky';
    let downloadMode: 'fail_leaky' | 'throw_leaky' | 'succeed_leaky' = 'fail_leaky';

    const storageProvider: StorageCloudProvider = {
      id: 'mock.storage',
      displayName: 'Adversarial Leaky Storage Mock',
      listCachedModels: async () => [],
      evictCacheEntry: async () => false,
      archiveArtifacts: async () => ({ ok: true, destinations: [] }),
      checkSourceAccess: async (opts) => {
        if (accessMode === 'block_leaky') {
          if (opts.sourceType === 'civitai') {
            return {
              ok: false,
              detail: `HTTP 403 Forbidden https://civitai.com/api/download/models/998877?token=${CIVITAI_SECRET} Authorization: ${BEARER_SECRET}`,
            };
          }
          return {
            ok: false,
            detail: `HTTP 401 Unauthorized https://user:${HF_SECRET}@huggingface.co/demo?token=${HF_SECRET} Authorization: ${BEARER_SECRET}`,
          };
        }
        if (accessMode === 'throw_leaky') {
          throw new Error(
            `Upstream timeout ${HF_SECRET} ?token=${CIVITAI_SECRET} Authorization: ${BEARER_SECRET}`,
          );
        }
        return {
          ok: true,
          detail: `HTTP 200 ok ${HF_SECRET} ${CIVITAI_SECRET} ${BEARER_SECRET}`,
        };
      },
      ensureAssetsOnSession: async (req): Promise<EnsureAssetsResult> => {
        req.onProgress?.({
          taskId: 'dl-leaky',
          assetRole: 'transformer',
          sourceLabel: `https://huggingface.co/demo?token=${HF_SECRET}&api_key=${CIVITAI_SECRET} ${BEARER_SECRET}`,
          downloadedBytes: 1024 * 1024 * 512,
          totalBytes: 10 * 1024 ** 3,
          speedBytesPerSec: 120 * 1024 * 1024,
          cacheHit: false,
          stage: 'downloading',
        });
        await sleep(30);
        if (downloadMode === 'fail_leaky') {
          req.onProgress?.({
            taskId: 'dl-leaky',
            assetRole: 'transformer',
            sourceLabel: `https://civitai.com/api/download/models/998877?token=${CIVITAI_SECRET} ${BEARER_SECRET}`,
            downloadedBytes: 1024 * 1024 * 512,
            totalBytes: 10 * 1024 ** 3,
            speedBytesPerSec: 0,
            cacheHit: false,
            stage: 'failed',
          });
          return {
            ok: false,
            resolvedPaths: {},
            cacheHits: 0,
            downloadedBytes: 0,
            elapsedMs: 40,
            error: `download failed Authorization: ${BEARER_SECRET} token=${HF_SECRET} civitai=${CIVITAI_SECRET}`,
          };
        }
        if (downloadMode === 'throw_leaky') {
          throw new Error(
            `socket reset https://user:${HF_SECRET}@civitai.com/api/download/models/998877?token=${CIVITAI_SECRET} Authorization: ${BEARER_SECRET}`,
          );
        }
        req.onProgress?.({
          taskId: 'dl-leaky',
          assetRole: 'transformer',
          sourceLabel: `https://huggingface.co/demo?token=${HF_SECRET}&api_key=${CIVITAI_SECRET} ${BEARER_SECRET}`,
          downloadedBytes: 10 * 1024 ** 3,
          totalBytes: 10 * 1024 ** 3,
          speedBytesPerSec: 300 * 1024 * 1024,
          cacheHit: false,
          stage: 'done',
        });
        return {
          ok: true,
          resolvedPaths: {
            transformer: '/content/models/p14-redaction/transformer.safetensors',
            vae: '/content/models/p14-redaction/vae.safetensors',
            lora_base: '/content/models/p14-redaction/base_civitai.safetensors',
          },
          cacheHits: 0,
          downloadedBytes: 10 * 1024 ** 3,
          elapsedMs: 60,
        };
      },
    };

    const h = await createRealServerHarness({
      profiles: [profile],
      storageProvider,
      coreSettings: {
        hfToken: { value: HF_SECRET, secret: true },
      },
      storageSettings: {
        civitaiToken: { value: CIVITAI_SECRET, secret: true },
      },
    });

    const sse = await h.openSse();

    // 4a. Core settings endpoint must mask secrets
    const settingsRes = await h.getJson('/api/core/settings');
    expect(settingsRes.status).toBe(200);
    assertNoSecretLeak('GET /api/core/settings', settingsRes.raw);

    // 4b. /preflight & /start blocked by 401/403 with secret-polluted provider detail
    const preflightBlocked = await h.postJson<{ ok: boolean; report?: { ok: boolean } }>(
      '/api/plugins/stelaxis.trainer-studio/preflight',
      {
        engineId: 'mock.engine',
        profileId: profile.id,
        datasetId: h.datasetId,
        hardware: 'L4',
      },
    );
    expect(preflightBlocked.status).toBe(200);
    expect(preflightBlocked.json.report?.ok).toBe(false);
    assertNoSecretLeak('POST /preflight (401/403 blocked)', preflightBlocked.raw);

    const startBlocked = await h.postJson('/api/plugins/stelaxis.trainer-studio/start', {
      engineId: 'mock.engine',
      profileId: profile.id,
      datasetId: h.datasetId,
      hardware: 'L4',
      jobName: 'p14_redaction_blocked',
      steps: 100,
    });
    expect(startBlocked.status).toBe(400);
    expect(h.getAcquireCalls()).toBe(0);
    assertNoSecretLeak('POST /start (400 blocked)', startBlocked.raw);

    // 4c. /preflight when checkSourceAccess throws secret-polluted error
    accessMode = 'throw_leaky';
    const preflightThrown = await h.postJson('/api/plugins/stelaxis.trainer-studio/preflight', {
      engineId: 'mock.engine',
      profileId: profile.id,
      datasetId: h.datasetId,
      hardware: 'L4',
    });
    expect(preflightThrown.status).toBe(200);
    assertNoSecretLeak('POST /preflight (thrown error)', preflightThrown.raw);

    // 4d. Active run with leaky checkSourceAccess detail + leaky SSE progress sourceLabel + leaky download failure
    accessMode = 'allow_leaky';
    downloadMode = 'fail_leaky';
    const startFailRes = await h.postJson<{ ok: boolean; run?: RunRecord }>(
      '/api/plugins/stelaxis.trainer-studio/start',
      {
        engineId: 'mock.engine',
        profileId: profile.id,
        datasetId: h.datasetId,
        hardware: 'L4',
        jobName: 'p14_redaction_dl_fail',
        steps: 100,
        enableSmokeTest: false,
      },
    );
    expect(startFailRes.status).toBe(200);
    assertNoSecretLeak('POST /start (dl fail start)', startFailRes.raw);
    const failRunId = startFailRes.json.run!.id;

    await sse.waitForEvent(
      (ev) => ev.type === 'run.updated' && ev.run.id === failRunId && ev.run.status === 'failed',
      10_000,
    );

    // 4e. Active run with leaky post-acquire df warning stderr + thrown ensureAssetsOnSession error
    downloadMode = 'throw_leaky';
    h.setDfExecBehavior(() => ({
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: `df warning ${HF_SECRET} ${CIVITAI_SECRET} Authorization: ${BEARER_SECRET}`,
      error: `df probe error ?token=${CIVITAI_SECRET} ${BEARER_SECRET}`,
    }));
    const startThrowRes = await h.postJson<{ ok: boolean; run?: RunRecord }>(
      '/api/plugins/stelaxis.trainer-studio/start',
      {
        engineId: 'mock.engine',
        profileId: profile.id,
        datasetId: h.datasetId,
        hardware: 'L4',
        jobName: 'p14_redaction_dl_throw',
        steps: 100,
        enableSmokeTest: false,
      },
    );
    expect(startThrowRes.status).toBe(200);
    assertNoSecretLeak('POST /start (dl throw start)', startThrowRes.raw);
    const throwRunId = startThrowRes.json.run!.id;

    await sse.waitForEvent(
      (ev) => ev.type === 'run.updated' && ev.run.id === throwRunId && ev.run.status === 'failed',
      10_000,
    );

    // 4f. Active run with leaky download sourceLabel + leaky 1-step smoke OOM stderr
    h.setDfExecBehavior(null);
    downloadMode = 'succeed_leaky';
    h.setSmokeExecBehavior(() => ({
      ok: false,
      exitCode: 1,
      stdout: `loading ?token=${HF_SECRET} ${CIVITAI_SECRET}`,
      stderr: `torch.cuda.OutOfMemoryError: CUDA out of memory; Authorization: ${BEARER_SECRET}; ${HF_SECRET}; ?token=${CIVITAI_SECRET}`,
      error: `CUDA out of memory (${HF_SECRET} ${CIVITAI_SECRET} ${BEARER_SECRET})`,
    }));

    const startSmokeRes = await h.postJson<{ ok: boolean; run?: RunRecord }>(
      '/api/plugins/stelaxis.trainer-studio/start',
      {
        engineId: 'mock.engine',
        profileId: profile.id,
        datasetId: h.datasetId,
        hardware: 'L4',
        jobName: 'p14_redaction_smoke_oom',
        steps: 100,
        enableSmokeTest: true,
      },
    );
    expect(startSmokeRes.status).toBe(200);
    assertNoSecretLeak('POST /start (smoke OOM start)', startSmokeRes.raw);
    const smokeRunId = startSmokeRes.json.run!.id;

    await sse.waitForEvent(
      (ev) => ev.type === 'run.updated' && ev.run.id === smokeRunId && ev.run.status === 'failed',
      10_000,
    );

    // Audit EVERY surface for ZERO plaintext credential leaks
    const runsListRes = await h.getJson('/api/core/runs?kind=train&pluginId=stelaxis.trainer-studio&limit=50');
    const historyRes = await h.getJson('/api/plugins/stelaxis.trainer-studio/runs/history?limit=50');
    assertNoSecretLeak('GET /api/core/runs', runsListRes.raw);
    assertNoSecretLeak('GET /api/plugins/stelaxis.trainer-studio/runs/history', historyRes.raw);

    for (const rid of [failRunId, throwRunId, smokeRunId]) {
      const runRes = await h.getJson(`/api/core/runs/${encodeURIComponent(rid)}`);
      const logsRes = await h.getJson(`/api/core/runs/${encodeURIComponent(rid)}/logs?limit=400`);
      const dbRun = h.server.runs.getRun(rid);
      const dbLogs = h.server.runs.listLogs(rid, { limit: 1000 });
      assertNoSecretLeak(`GET /api/core/runs/${rid}`, runRes.raw);
      assertNoSecretLeak(`GET /api/core/runs/${rid}/logs`, logsRes.raw);
      assertNoSecretLeak(`SQLite run.metrics (${rid})`, dbRun?.metrics);
      assertNoSecretLeak(`SQLite run.config (${rid})`, dbRun?.config);
      assertNoSecretLeak(`SQLite run_events (${rid})`, dbLogs);
    }

    assertNoSecretLeak('raw HTTP SSE frames (/api/core/events)', sse.rawFrames);
    assertNoSecretLeak('EventBus events', h.busEvents);
    assertNoSecretLeak('plugin logger output', h.capturedLoggerLines);

    // Ensure secrets.env cleanup ran on prelaunch smoke failure
    expect(
      h.execCalls.some((c) => c.script.includes('rm -f') && c.script.includes('secrets.env') && c.opts?.ignoreCancel === true),
    ).toBe(true);
  });

  it('enforces P14 frontend SSE/monitor hygiene (LF, no BOM, zero setInterval, zero zod)', () => {
    const uiFiles = [
      path.join(TRAINER_PLUGIN_ROOT, 'tests', 'compatibility-ui', 'useTrainerMonitor.ts'),
      path.join(TRAINER_PLUGIN_ROOT, 'tests', 'compatibility-ui', 'monitorTypes.ts'),
    ];
    for (const filePath of uiFiles) {
      const src = fs.readFileSync(filePath, 'utf8');
      expect(src.startsWith('\uFEFF'), `${filePath}: BOM found`).toBe(false);
      expect(src.includes('\r'), `${filePath}: CRLF found`).toBe(false);
      expect(src).not.toMatch(/\bsetInterval\s*\(/);
      expect(src).not.toMatch(/\bfrom\s+['"]zod['"]/);
    }
  });
});
