import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  CapabilityRegistry,
  ComputeProvider,
  ComputeSession,
  ExecOptions,
  ExecResult,
  StelaxisEvent,
  PluginContext,
  PluginManifest,
  PluginSettingsStore,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  ScopedEventBus,
  TrainingEngine,
  TransferOptions,
} from '@stelaxis/plugin-sdk';
import {
  computeFileSha256,
  computeWeightFingerprint,
  type WeightFingerprint,
} from '../src/artifactPolicy.js';
import {
  CHECKPOINT_OUTPUT_DIR_NAME,
  CHECKPOINT_STAGE_DIR_NAME,
  REMOTE_CKPT_META_PREFIX,
  createCheckpointSyncQueue,
  verifySyncedCheckpointFile,
  type SyncedCheckpointRecord,
} from '../src/checkpointSync.js';
import type { ActiveRunControl } from '../src/monitor.js';
import { createTelemetryTracker } from '../src/monitorTelemetry.js';

const TMP_PREFIX = 'p35-16-ckpt-';

type CheckpointMetricsView = RunRecord['metrics'] & {
  lastSyncedCheckpoint?: SyncedCheckpointRecord;
  latestCheckpointPath?: string;
  latestCheckpoint?: string;
};

type CheckpointSavedEvent = Extract<StelaxisEvent, { type: 'train.checkpoint.saved' }>;

interface RemoteFileEntry {
  content: Buffer;
  mtimeNs: number;
  probeOverride?: {
    exists?: boolean;
    size?: number;
    mtimeNs?: number;
    sha256?: string;
    reason?: string;
  };
}

interface DownloadBehaviorContext {
  remotePath: string;
  localPath: string;
  opts?: TransferOptions;
  entry?: RemoteFileEntry;
  callIndex: number;
}

interface HarnessOptions {
  enableRemoteProbe?: boolean;
  initialMetrics?: Partial<CheckpointMetricsView>;
  remoteOutputDir?: string;
  resumeInputFingerprint?: WeightFingerprint | null;
  onDownload?: (ctx: DownloadBehaviorContext) => Promise<void> | void;
  onExec?: (script: string, opts?: ExecOptions) => Promise<ExecResult | null> | ExecResult | null;
}

interface TestHarness {
  rootDir: string;
  localOutputDir: string;
  checkpointsDir: string;
  stageDir: string;
  ctx: PluginContext;
  run: RunRecord;
  ctrl: ActiveRunControl;
  provider: ComputeProvider;
  session: ComputeSession;
  remoteFiles: Map<string, RemoteFileEntry>;
  emittedEvents: StelaxisEvent[];
  checkpointEvents: () => CheckpointSavedEvent[];
  logs: RunEventRecord[];
  downloadCalls: Array<{ remotePath: string; localPath: string }>;
  execCalls: string[];
  getMaxConcurrentDownloads: () => number;
  getRunMetrics: () => CheckpointMetricsView;
  setRemoteFile: (remotePath: string, content: Buffer, mtimeNs?: number, probeOverride?: RemoteFileEntry['probeOverride']) => string;
  cleanup: () => void;
}

const activeCleanups: Array<() => void> = [];
let preExistingTmpDirs = new Set<string>();

beforeAll(() => {
  preExistingTmpDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)));
});

afterEach(() => {
  while (activeCleanups.length > 0) {
    activeCleanups.pop()?.();
  }
});

afterAll(() => {
  const leaked = fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith(TMP_PREFIX) && !preExistingTmpDirs.has(n));
  expect(leaked).toEqual([]);
});

function sha256Buf(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
}

function makeValidSafetensors(tag: string, dataBytes = 32, fillByte = 0x11): Buffer {
  const headerObj: Record<string, unknown> = {
    __metadata__: { format: 'pt', tag },
    'lora_down.weight':
      dataBytes % 4 === 0
        ? { dtype: 'F32', shape: [dataBytes / 4], data_offsets: [0, dataBytes] }
        : { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] },
  };
  let headerStr = JSON.stringify(headerObj);
  headerStr = headerStr.padEnd(Math.ceil(headerStr.length / 8) * 8, ' ');
  const headerBuf = Buffer.from(headerStr, 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  const data = Buffer.alloc(dataBytes, fillByte);
  const seed = crypto.createHash('sha256').update(tag).digest();
  for (let i = 0; i < dataBytes; i += 1) {
    data[i] = (seed[i % seed.length]! ^ fillByte) & 0xff;
  }
  return Buffer.concat([lenBuf, headerBuf, data]);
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

function makeZipBuffer(entryName: string, payload: Buffer, method: 0 | 8 = 8): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const comp = method === 8 ? zlib.deflateRawSync(payload) : payload;
  const crc = crc32(payload);
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(method, 8);
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(comp.length, 18);
  lfh.writeUInt32LE(payload.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  const localRecord = Buffer.concat([lfh, nameBuf, comp]);
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(method, 10);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(comp.length, 20);
  cdh.writeUInt32LE(payload.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  const centralDir = Buffer.concat([cdh, nameBuf]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localRecord.length, 16);
  return Buffer.concat([localRecord, centralDir, eocd]);
}

function makePureOptimizerPtZip(): Buffer {
  const pureOptPkl = Buffer.from('\x80\x02}q\x00(X\x0c\x00\x00\x00param_groupsq\x01]X\x07\x00\x00\x00exp_avgq\x02}u.', 'latin1');
  return makeZipBuffer('archive/data.pkl', pureOptPkl, 8);
}

function makeValidModelPtZip(tag: string): Buffer {
  const modelPkl = Buffer.from(`\x80\x02}q\x00(X\x10\x00\x00\x00lora_down.weightq\x01X\x04\x00\x00\x00${tag.slice(0, 4).padEnd(4, '0')}q\x02u.`, 'latin1');
  return makeZipBuffer('archive/data.pkl', modelPkl, 8);
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (cur: string): void => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}

function listPartFiles(dir: string): string[] {
  return listFilesRecursive(dir).filter((f) => f.endsWith('.part') || path.basename(f).startsWith('.tmp-'));
}

function hasForbiddenArchiveStageDir(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  let found = false;
  const walk = (cur: string): void => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name.startsWith('.stelaxis-archive-stage-')) {
        found = true;
        return;
      }
      if (ent.isDirectory()) walk(path.join(cur, ent.name));
    }
  };
  walk(dir);
  return found;
}

function extractProbeRemotePath(script: string): string | null {
  const match = script.match(/\np=("(?:[^"\\]|\\.)*");P=/);
  if (!match?.[1]) return null;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return typeof parsed === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTestHarness(opts: HarnessOptions = {}): TestHarness {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const localOutputDir = path.join(rootDir, 'demo_job__run-ckpt-1');
  const checkpointsDir = path.join(localOutputDir, CHECKPOINT_OUTPUT_DIR_NAME);
  const stageDir = path.join(localOutputDir, CHECKPOINT_STAGE_DIR_NAME);
  fs.mkdirSync(localOutputDir, { recursive: true });

  const enableRemoteProbe = opts.enableRemoteProbe ?? true;
  const remoteFiles = new Map<string, RemoteFileEntry>();
  const emittedEvents: StelaxisEvent[] = [];
  const listeners = new Map<StelaxisEvent['type'], Set<(ev: StelaxisEvent) => void>>();
  const logs: RunEventRecord[] = [];
  const downloadCalls: Array<{ remotePath: string; localPath: string }> = [];
  const execCalls: string[] = [];
  let activeDownloads = 0;
  let maxConcurrentDownloads = 0;
  let downloadSeq = 0;
  let nextLogSeq = 1;

  const session: ComputeSession = {
    id: 'sess-ckpt-1',
    name: 'l4-ckpt-1',
    providerId: 'mock.compute',
    hardware: 'L4',
    status: 'running',
    reused: false,
  };

  let storedRun: RunRecord = {
    id: 'run-ckpt-1',
    pluginId: 'stelaxis.trainer-studio',
    kind: 'train',
    title: 'Checkpoint Sync Test Run',
    status: 'running',
    providerId: 'mock.compute',
    engineId: 'stelaxis.engine-headless-lora',
    session,
    remoteRunDir: '/content/runs/run-ckpt-1',
    logOffset: 0,
    config: { jobName: 'demo_job' },
    metrics: {
      step: 0,
      ...(opts.initialMetrics ?? {}),
    },
    autoStop: true,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
  };

  const events: ScopedEventBus = {
    emit(ev) {
      emittedEvents.push(structuredClone(ev));
      for (const fn of listeners.get(ev.type) ?? []) {
        fn(ev);
      }
    },
    on(type, handler) {
      const wrapped = (ev: StelaxisEvent) => {
        if (ev.type === type) handler(ev as Extract<StelaxisEvent, { type: typeof type }>);
      };
      const set = listeners.get(type) ?? new Set<(ev: StelaxisEvent) => void>();
      set.add(wrapped);
      listeners.set(type, set);
      return { dispose: () => { set.delete(wrapped); } };
    },
  };

  const runs: RunOrchestratorPort = {
    createRun(input) {
      storedRun = {
        ...structuredClone(input),
        logOffset: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: null,
      };
      return structuredClone(storedRun);
    },
    getRun: (id) => (id === storedRun.id ? structuredClone(storedRun) : null),
    listRuns: () => [structuredClone(storedRun)],
    updateRun(id, patch) {
      if (id !== storedRun.id) return null;
      storedRun = {
        ...storedRun,
        status: patch.status ?? storedRun.status,
        session: patch.session !== undefined ? structuredClone(patch.session) : storedRun.session,
        remoteRunDir: patch.remoteRunDir !== undefined ? patch.remoteRunDir : storedRun.remoteRunDir,
        logOffset: patch.logOffset !== undefined ? patch.logOffset : storedRun.logOffset,
        config: patch.config ? { ...storedRun.config, ...structuredClone(patch.config) } : storedRun.config,
        metrics: patch.metrics ? { ...storedRun.metrics, ...structuredClone(patch.metrics) } : storedRun.metrics,
        updatedAt: Date.now(),
        finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : storedRun.finishedAt,
      };
      return structuredClone(storedRun);
    },
    appendLog(runId, level, message, metric) {
      const rec: RunEventRecord = {
        id: nextLogSeq,
        runId,
        seq: nextLogSeq,
        level,
        message,
        step: metric?.step ?? null,
        loss: metric?.loss ?? null,
        createdAt: Date.now(),
      };
      nextLogSeq += 1;
      logs.push(rec);
      return rec;
    },
    listLogs: () => [...logs],
    acquireGlobalGrabLock: () => ({ dispose: () => {} }),
    registerReattachHandler: () => ({ dispose: () => {} }),
  };

  const emptyRegistry: CapabilityRegistry = {
    registerComputeProvider: () => ({ dispose: () => {} }),
    getComputeProvider: () => null,
    listComputeProviders: () => [],
    registerTrainingEngine: () => ({ dispose: () => {} }),
    getTrainingEngine: () => null,
    listTrainingEngines: () => [],
    registerDatasetProvider: () => ({ dispose: () => {} }),
    getDatasetProvider: () => null,
    listDatasetProviders: () => [],
    registerStorageProvider: () => ({ dispose: () => {} }),
    getStorageProvider: () => null,
    listStorageProviders: () => [],
    registerWorkflowPort: () => ({ dispose: () => {} }),
    getWorkflowPort: () => null,
    listWorkflowPorts: () => [],
  };

  const settings: PluginSettingsStore = {
    getAll: () => ({}),
    get: <T = unknown>(_k: string, fallback?: T): T => fallback as T,
    set: () => {},
    getCore: <T = unknown>(_k: string, fallback?: T): T => fallback as T,
  };

  const manifest: PluginManifest = {
    id: 'stelaxis.trainer-studio',
    name: 'Trainer Studio',
    version: '2.0.0',
    apiVersion: '2',
    category: 'workload',
    description: 'test',
    entry: { server: 'src/server.ts' },
    contributes: {
      group: 'training',
      navItems: [],
      topbarWidget: false,
      settings: [],
    },
    permissions: ['fs.output'],
  };

  const ctx: PluginContext = {
    pluginId: 'stelaxis.trainer-studio',
    manifest,
    rootDir,
    dataDir: path.join(rootDir, 'data'),
    appDataRoot: rootDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    events,
    settings,
    registry: emptyRegistry,
    runs,
    subscriptions: [],
    registerRoute: () => ({ dispose: () => {} }),
    registerInterval: () => ({ dispose: () => {} }),
    registerDiagnostic: () => ({ dispose: () => {} }),
  };

  const ctrl: ActiveRunControl = {
    runId: storedRun.id,
    abort: new AbortController(),
    cancelled: false,
    stopSessionRequested: false,
    remoteRunDir: '/content/runs/run-ckpt-1',
    remoteOutputDir: opts.remoteOutputDir ?? '/content/runs/run-ckpt-1/output',
    localOutputDir,
    ...(opts.resumeInputFingerprint ? { resumeInputFingerprint: opts.resumeInputFingerprint } : {}),
  };

  const provider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Mock Compute',
    getOverview: async () => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      accounts: [],
      sessions: [session],
      forwards: [],
    }),
    acquire: async () => session,
    release: async () => {},
    extend: async () => ({ ok: true }),
    exec: async (_sess, script, execOpts): Promise<ExecResult> => {
      execCalls.push(script);
      if (opts.onExec) {
        const custom = await opts.onExec(script, execOpts);
        if (custom) return custom;
      }
      if (!enableRemoteProbe || !script.includes(REMOTE_CKPT_META_PREFIX)) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      const remotePath = extractProbeRemotePath(script);
      if (!remotePath) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      const entry = remoteFiles.get(remotePath);
      if (!entry) {
        return {
          ok: true,
          exitCode: 0,
          stdout: `${REMOTE_CKPT_META_PREFIX}${JSON.stringify({ exists: false, reason: 'missing' })}\n`,
          stderr: '',
        };
      }
      const ov = entry.probeOverride;
      if (ov?.exists === false) {
        return {
          ok: true,
          exitCode: 0,
          stdout: `${REMOTE_CKPT_META_PREFIX}${JSON.stringify({ exists: false, reason: ov.reason ?? 'missing' })}\n`,
          stderr: '',
        };
      }
      const meta = {
        exists: true,
        size: ov?.size ?? entry.content.length,
        mtimeNs: ov?.mtimeNs ?? entry.mtimeNs,
        sha256: ov?.sha256 ?? sha256Buf(entry.content),
      };
      return {
        ok: true,
        exitCode: 0,
        stdout: `${REMOTE_CKPT_META_PREFIX}${JSON.stringify(meta)}\n`,
        stderr: '',
      };
    },
    uploadFile: async () => {},
    downloadFile: async (_sess, remotePath, localPath, transferOpts) => {
      downloadSeq += 1;
      const callIndex = downloadSeq;
      downloadCalls.push({ remotePath, localPath });
      activeDownloads += 1;
      maxConcurrentDownloads = Math.max(maxConcurrentDownloads, activeDownloads);
      try {
        const entry = remoteFiles.get(remotePath);
        if (opts.onDownload) {
          await opts.onDownload({ remotePath, localPath, opts: transferOpts, entry, callIndex });
          return;
        }
        if (!entry) {
          throw new Error(`ENOENT: remote file missing: ${remotePath}`);
        }
        fs.mkdirSync(path.dirname(localPath), { recursive: true });
        fs.writeFileSync(localPath, entry.content);
      } finally {
        activeDownloads -= 1;
      }
    },
    openPortForward: async () => {
      throw new Error('not used');
    },
    closePortForward: async () => {},
  };

  const cleanup = (): void => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  };
  activeCleanups.push(cleanup);

  return {
    rootDir,
    localOutputDir,
    checkpointsDir,
    stageDir,
    ctx,
    run: storedRun,
    ctrl,
    provider,
    session,
    remoteFiles,
    emittedEvents,
    checkpointEvents: () =>
      emittedEvents.filter((e): e is CheckpointSavedEvent => e.type === 'train.checkpoint.saved'),
    logs,
    downloadCalls,
    execCalls,
    getMaxConcurrentDownloads: () => maxConcurrentDownloads,
    getRunMetrics: () => (ctx.runs.getRun(storedRun.id)?.metrics ?? {}) as CheckpointMetricsView,
    setRemoteFile(remotePath, content, mtimeNs = 1_000_000, probeOverride) {
      remoteFiles.set(remotePath, { content, mtimeNs, probeOverride });
      return sha256Buf(content);
    },
    cleanup,
  };
}

describe('P15 checkpointSync — 独立非作者故障优先与正常路径核验', () => {
  it('[fault] 同步写半截后断卡与中止：清理 .part、磁盘与 lastSyncedCheckpoint / latestCheckpointPath 只认上次校验成功文件且不增发事件', async () => {
    const v1Buf = makeValidSafetensors('step-100-good', 64, 0x21);
    const v2Buf = makeValidSafetensors('step-200-half-cut', 128, 0x42);
    const v3Buf = makeValidSafetensors('step-250-abort-cut', 128, 0x63);
    const observedStagePaths: string[] = [];
    let stageSawPartialBytes = false;

    const h = createTestHarness({
      onDownload: async ({ remotePath, localPath, entry }) => {
        observedStagePaths.push(localPath);
        expect(path.dirname(localPath)).toBe(h.stageDir);
        expect(localPath.endsWith('.part')).toBe(true);
        expect(localPath).not.toContain('.stelaxis-archive-stage-');

        if (remotePath.endsWith('last.safetensors') && entry?.content === v2Buf) {
          // 模拟写半截后云卡突然断开
          const half = v2Buf.subarray(0, Math.floor(v2Buf.length / 2));
          fs.writeFileSync(localPath, half);
          stageSawPartialBytes = fs.existsSync(localPath) && fs.statSync(localPath).size === half.length;
          throw new Error('ECONNRESET: cloud GPU disconnected while streaming checkpoint');
        }
        if (remotePath.endsWith('ckpt_step_250.safetensors')) {
          // 模拟写半截时 abort 信号触发（断卡/强停）
          fs.writeFileSync(localPath, v3Buf.subarray(0, 32));
          h.ctrl.abort.abort();
          return;
        }
        fs.writeFileSync(localPath, entry!.content);
      },
    });

    const lastRemote = '/content/runs/run-ckpt-1/output/last.safetensors';
    const v1Sha = h.setRemoteFile(lastRemote, v1Buf, 1_000);

    const queue = createCheckpointSyncQueue({
      ctx: h.ctx,
      run: h.run,
      ctrl: h.ctrl,
      provider: h.provider,
      session: h.session,
      localOutputDir: h.localOutputDir,
    });

    // 1. 先同步一次合法检查点作为可信基线
    queue.enqueue({ step: 100, remotePath: lastRemote });
    const firstDrain = await queue.drain();
    expect(firstDrain.syncedCount).toBe(1);
    expect(firstDrain.failedCount).toBe(0);

    const expectedLocalPath = path.join(h.checkpointsDir, 'last.safetensors');
    expect(fs.existsSync(expectedLocalPath)).toBe(true);
    expect(await computeFileSha256(expectedLocalPath)).toBe(v1Sha);
    expect(h.checkpointEvents()).toHaveLength(1);

    // 2. 同名新内容写半截后断卡 -> 绝不可污染 checkpoints/last.safetensors 与 metrics
    h.setRemoteFile(lastRemote, v2Buf, 2_000);
    queue.enqueue({ step: 200, remotePath: lastRemote });
    const afterDisconnect = await queue.drain();

    expect(stageSawPartialBytes).toBe(true);
    expect(afterDisconnect.syncedCount).toBe(1);
    expect(afterDisconnect.failedCount).toBe(1);
    expect(listPartFiles(h.localOutputDir)).toEqual([]);
    expect(hasForbiddenArchiveStageDir(h.localOutputDir)).toBe(false);

    // 磁盘与指标仍严格只认 step 100 校验成功文件
    expect(fs.readFileSync(expectedLocalPath).equals(v1Buf)).toBe(true);
    expect(await computeFileSha256(expectedLocalPath)).toBe(v1Sha);
    expect(afterDisconnect.lastSyncedCheckpoint).toMatchObject({
      step: 100,
      remotePath: lastRemote,
      localPath: expectedLocalPath,
      fileName: 'last.safetensors',
      sha256: v1Sha,
      bytes: v1Buf.length,
      verified: true,
    });
    expect(h.getRunMetrics().lastSyncedCheckpoint?.sha256).toBe(v1Sha);
    expect(h.getRunMetrics().lastSyncedCheckpoint?.step).toBe(100);
    expect(h.getRunMetrics().latestCheckpointPath).toBe(expectedLocalPath);
    expect(h.getRunMetrics().latestCheckpoint).toBe('last.safetensors');
    expect(h.checkpointEvents()).toHaveLength(1);

    // 3. 新检查点写半截时 ctrl.abort 触发 -> 同样清理 .part、不落 checkpoints/、不更新指标、不增发事件
    const step250Remote = '/content/runs/run-ckpt-1/output/ckpt_step_250.safetensors';
    h.setRemoteFile(step250Remote, v3Buf, 3_000);
    queue.enqueue({ step: 250, remotePath: step250Remote });
    const afterAbort = await queue.drain();

    expect(listPartFiles(h.localOutputDir)).toEqual([]);
    expect(fs.existsSync(path.join(h.checkpointsDir, 'ckpt_step_250.safetensors'))).toBe(false);
    expect(fs.readFileSync(expectedLocalPath).equals(v1Buf)).toBe(true);
    expect(afterAbort.lastSyncedCheckpoint?.step).toBe(100);
    expect(afterAbort.lastSyncedCheckpoint?.sha256).toBe(v1Sha);
    expect(afterAbort.failedCount).toBe(2);
    expect(h.checkpointEvents()).toHaveLength(1);
    expect(observedStagePaths.length).toBe(3);
  });

  it('[fault] cancel() 中断在途写半截同步并丢弃排队项：清理 .part、零污染与零增发事件', async () => {
    const v1Buf = makeValidSafetensors('cancel-base-100', 48, 0x12);
    const v2Buf = makeValidSafetensors('cancel-inflight-200', 96, 0x34);
    const v3Buf = makeValidSafetensors('cancel-queued-300', 96, 0x56);

    let inflightStartedResolve: (() => void) | null = null;
    const inflightStarted = new Promise<void>((resolve) => {
      inflightStartedResolve = resolve;
    });

    const h = createTestHarness({
      onDownload: async ({ remotePath, localPath, opts, entry }) => {
        if (remotePath.endsWith('step_200.safetensors')) {
          fs.writeFileSync(localPath, v2Buf.subarray(0, 24));
          inflightStartedResolve?.();
          await new Promise<void>((resolve, reject) => {
            if (opts?.signal?.aborted) {
              reject(new Error('aborted'));
              return;
            }
            opts?.signal?.addEventListener('abort', () => reject(new Error('cancelled mid-write')), { once: true });
          });
          return;
        }
        fs.writeFileSync(localPath, entry!.content);
      },
    });

    const p100 = '/content/runs/run-ckpt-1/output/step_100.safetensors';
    const p200 = '/content/runs/run-ckpt-1/output/step_200.safetensors';
    const p300 = '/content/runs/run-ckpt-1/output/step_300.safetensors';
    const sha100 = h.setRemoteFile(p100, v1Buf, 1_000);
    h.setRemoteFile(p200, v2Buf, 2_000);
    h.setRemoteFile(p300, v3Buf, 3_000);

    const queue = createCheckpointSyncQueue({
      ctx: h.ctx,
      run: h.run,
      ctrl: h.ctrl,
      provider: h.provider,
      session: h.session,
      localOutputDir: h.localOutputDir,
    });

    queue.enqueue({ step: 100, remotePath: p100 });
    await queue.drain();
    expect(h.checkpointEvents()).toHaveLength(1);

    queue.enqueue({ step: 200, remotePath: p200 });
    queue.enqueue({ step: 300, remotePath: p300 });
    await inflightStarted;
    queue.cancel();

    const drained = await queue.drain();
    expect(listPartFiles(h.localOutputDir)).toEqual([]);
    expect(fs.existsSync(path.join(h.checkpointsDir, 'step_200.safetensors'))).toBe(false);
    expect(fs.existsSync(path.join(h.checkpointsDir, 'step_300.safetensors'))).toBe(false);
    expect(drained.lastSyncedCheckpoint?.step).toBe(100);
    expect(drained.lastSyncedCheckpoint?.sha256).toBe(sha100);
    expect(h.checkpointEvents()).toHaveLength(1);
    expect(h.downloadCalls.map((c) => path.posix.basename(c.remotePath))).toEqual([
      'step_100.safetensors',
      'step_200.safetensors',
    ]);
  });

  it('[fault] 缺文件、0 字节、截断 safetensors、纯优化器 ZIP、未变更续训输入、远端/本地 SHA-256 不符：全部拦截并拒绝覆盖', async () => {
    const baseBuf = makeValidSafetensors('baseline-100', 64, 0x1a);
    const resumeBuf = makeValidSafetensors('resume-input-seed', 64, 0x2b);
    const evolvedResumeBuf = makeValidSafetensors('resume-evolved-step-900', 64, 0x3c);
    const validForMismatchA = makeValidSafetensors('mismatch-remote-expected', 64, 0x4d);
    const validForMismatchB = makeValidSafetensors('mismatch-local-actual', 64, 0x5e);
    const validForSizeDiff = makeValidSafetensors('size-diff-actual', 96, 0x6f);
    const truncatedSt = makeValidSafetensors('truncated-source', 64, 0x70).subarray(0, 80);
    const trailingMismatchSt = Buffer.concat([makeValidSafetensors('trailing-bad', 32, 0x71), Buffer.from([0x99])]);
    const pureOptimizerZip = makePureOptimizerPtZip();
    const validModelZip = makeValidModelPtZip('m100');
    const truncatedZipPt = validModelZip.subarray(0, validModelZip.length - 12);

    const h = createTestHarness({
      enableRemoteProbe: true,
      onDownload: async ({ remotePath, localPath, entry }) => {
        if (remotePath.endsWith('silent_missing.safetensors')) {
          // 模拟远端 probe 不可用后 downloadFile 正常返回但未创建文件
          return;
        }
        if (remotePath.endsWith('sha_tampered.safetensors') || remotePath.endsWith('ckpt_step_100.safetensors')) {
          if (entry?.content === validForMismatchA) {
            // 远端 probe 声明 validForMismatchA 的哈希，实际落盘写入不同内容的有效 safetensors
            fs.writeFileSync(localPath, validForMismatchB);
            return;
          }
        }
        if (remotePath.endsWith('size_tampered.safetensors')) {
          fs.writeFileSync(localPath, validForSizeDiff);
          return;
        }
        if (!entry) throw new Error(`ENOENT: ${remotePath}`);
        fs.writeFileSync(localPath, entry.content);
      },
      onExec: async (script) => {
        // 对 silent_missing 模拟 probe 不可用（无 STELAXIS_CKPT_META），验证落盘后缺失拦截
        if (script.includes('silent_missing.safetensors')) {
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        }
        // 对 fallback_zero / fallback_resume 模拟无 probe，验证本地二次校验拦截
        if (script.includes('fallback_zero.safetensors') || script.includes('fallback_resume.safetensors')) {
          return { ok: true, exitCode: 0, stdout: '', stderr: '' };
        }
        return null;
      },
    });

    // 在真实磁盘创建续训输入文件并计算真实指纹
    const resumeLocalPath = path.join(h.rootDir, 'resume_origin.safetensors');
    fs.writeFileSync(resumeLocalPath, resumeBuf);
    const resumeFp = await computeWeightFingerprint(resumeLocalPath, 'resume_origin.safetensors');
    expect(resumeFp).not.toBeNull();

    const baseRemote = '/content/runs/run-ckpt-1/output/ckpt_step_100.safetensors';
    const baseSha = h.setRemoteFile(baseRemote, baseBuf, 1_000);

    const queue = createCheckpointSyncQueue({
      ctx: h.ctx,
      run: h.run,
      ctrl: h.ctrl,
      provider: h.provider,
      session: h.session,
      localOutputDir: h.localOutputDir,
      resumeInputFingerprint: resumeFp,
    });

    // 基线：step 100 合法落盘
    queue.enqueue({ step: 100, remotePath: baseRemote });
    await queue.drain();
    const baseLocalPath = path.join(h.checkpointsDir, 'ckpt_step_100.safetensors');
    expect(await computeFileSha256(baseLocalPath)).toBe(baseSha);
    expect(h.checkpointEvents()).toHaveLength(1);
    const downloadsAfterBase = h.downloadCalls.length;

    // 故障 1a：远端缺文件（probe 报告 exists:false）-> 直接拦截，不调 downloadFile
    queue.enqueue({ step: 110, remotePath: '/content/runs/run-ckpt-1/output/missing_remote.safetensors' });
    await queue.drain();
    expect(h.downloadCalls.length).toBe(downloadsAfterBase);

    // 故障 1b：无 probe 退化路径下 downloadFile 未落盘文件
    queue.enqueue({ step: 115, remotePath: '/content/runs/run-ckpt-1/output/silent_missing.safetensors' });

    // 故障 2a & 2b：0 字节文件（probe 拦截 + 退化本地拦截）
    h.setRemoteFile('/content/runs/run-ckpt-1/output/probe_zero.safetensors', Buffer.alloc(0), 1_200);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/fallback_zero.safetensors', Buffer.alloc(0), 1_201);
    queue.enqueue({ step: 120, remotePath: '/content/runs/run-ckpt-1/output/probe_zero.safetensors' });
    queue.enqueue({ step: 121, remotePath: '/content/runs/run-ckpt-1/output/fallback_zero.safetensors' });

    // 故障 3a & 3b：截断 safetensors 与尾部长度不闭合 safetensors
    h.setRemoteFile('/content/runs/run-ckpt-1/output/trunc.safetensors', truncatedSt, 1_300);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/trailing.safetensors', trailingMismatchSt, 1_301);
    queue.enqueue({ step: 130, remotePath: '/content/runs/run-ckpt-1/output/trunc.safetensors' });
    queue.enqueue({ step: 131, remotePath: '/content/runs/run-ckpt-1/output/trailing.safetensors' });

    // 故障 4a/b/c：纯优化器 ZIP、截断 PyTorch ZIP、非模型文件名与排除目录与路径穿越
    h.setRemoteFile('/content/runs/run-ckpt-1/output/pure_opt_140.pt', pureOptimizerZip, 1_400);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/trunc_zip_141.ckpt', truncatedZipPt, 1_401);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/optimizer.pt', validModelZip, 1_402);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/trainer_state.pt', validModelZip, 1_403);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/optimizer_states/weights_144.safetensors', baseBuf, 1_404);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/samples/preview_145.png', Buffer.from('png'), 1_405);
    queue.enqueue({ step: 140, remotePath: '/content/runs/run-ckpt-1/output/pure_opt_140.pt' });
    queue.enqueue({ step: 141, remotePath: '/content/runs/run-ckpt-1/output/trunc_zip_141.ckpt' });
    queue.enqueue({ step: 142, remotePath: '/content/runs/run-ckpt-1/output/optimizer.pt' });
    queue.enqueue({ step: 143, remotePath: '/content/runs/run-ckpt-1/output/trainer_state.pt' });
    queue.enqueue({ step: 144, remotePath: '/content/runs/run-ckpt-1/output/optimizer_states/weights_144.safetensors' });
    queue.enqueue({ step: 145, remotePath: '/content/runs/run-ckpt-1/output/samples/preview_145.png' });
    queue.enqueue({ step: 146, remotePath: '/content/runs/run-ckpt-1/output/../escape.safetensors' });

    // 故障 5a & 5b：未变更续训输入（远端 probe 命中拦截 + 无 probe 本地校验拦截）
    h.setRemoteFile('/content/runs/run-ckpt-1/output/resume_origin.safetensors', resumeBuf, 1_500);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/fallback_resume.safetensors', resumeBuf, 1_501);
    queue.enqueue({ step: 150, remotePath: '/content/runs/run-ckpt-1/output/resume_origin.safetensors' });
    queue.enqueue({ step: 151, remotePath: '/content/runs/run-ckpt-1/output/fallback_resume.safetensors' });

    // 故障 6a & 6b & 6c：远端/本地 SHA-256 不符、字节数不符、以及企图用哈希不符文件覆盖既有基线同名文件
    h.setRemoteFile('/content/runs/run-ckpt-1/output/sha_tampered.safetensors', validForMismatchA, 1_600);
    h.setRemoteFile('/content/runs/run-ckpt-1/output/size_tampered.safetensors', validForMismatchA, 1_601);
    h.setRemoteFile(baseRemote, validForMismatchA, 1_602);
    queue.enqueue({ step: 160, remotePath: '/content/runs/run-ckpt-1/output/sha_tampered.safetensors' });
    queue.enqueue({ step: 161, remotePath: '/content/runs/run-ckpt-1/output/size_tampered.safetensors' });
    queue.enqueue({ step: 162, remotePath: baseRemote });

    const afterFaults = await queue.drain();

    // 所有 18 项故障必须全部拦截：0 覆盖、0 残留、0 增发事件、基线完好
    expect(afterFaults.syncedCount).toBe(1);
    expect(afterFaults.failedCount).toBe(18);
    expect(afterFaults.lastSyncedCheckpoint).toMatchObject({
      step: 100,
      localPath: baseLocalPath,
      sha256: baseSha,
      bytes: baseBuf.length,
      verified: true,
    });
    expect(fs.readdirSync(h.checkpointsDir)).toEqual(['ckpt_step_100.safetensors']);
    expect(fs.readFileSync(baseLocalPath).equals(baseBuf)).toBe(true);
    expect(listPartFiles(h.localOutputDir)).toEqual([]);
    expect(h.getRunMetrics().lastSyncedCheckpoint?.sha256).toBe(baseSha);
    expect(h.getRunMetrics().latestCheckpointPath).toBe(baseLocalPath);
    expect(h.checkpointEvents()).toHaveLength(1);

    // 反向确认：同名续训文件名在内容确实变更后（新 sha256）可正常放行
    const evolvedSha = h.setRemoteFile('/content/runs/run-ckpt-1/output/resume_origin.safetensors', evolvedResumeBuf, 9_000);
    queue.enqueue({ step: 900, remotePath: '/content/runs/run-ckpt-1/output/resume_origin.safetensors' });
    const afterEvolved = await queue.drain();
    expect(afterEvolved.syncedCount).toBe(2);
    expect(afterEvolved.lastSyncedCheckpoint).toMatchObject({
      step: 900,
      fileName: 'resume_origin.safetensors',
      sha256: evolvedSha,
      verified: true,
    });
    expect(h.checkpointEvents()).toHaveLength(2);
  });

  it('[fault] verifySyncedCheckpointFile 直接核验：拦截缺文件、0 字节、截断 safetensors、纯优化器 ZIP、越界路径、大小/哈希不符、未变更续训输入与非法记录', async () => {
    const h = createTestHarness();
    const validBuf = makeValidSafetensors('verify-direct', 48, 0x22);
    const validPath = path.join(h.checkpointsDir, 'valid_100.safetensors');
    fs.mkdirSync(h.checkpointsDir, { recursive: true });
    fs.writeFileSync(validPath, validBuf);
    const validSha = sha256Buf(validBuf);

    const zeroPath = path.join(h.checkpointsDir, 'zero.safetensors');
    fs.writeFileSync(zeroPath, Buffer.alloc(0));

    const truncPath = path.join(h.checkpointsDir, 'trunc.safetensors');
    fs.writeFileSync(truncPath, validBuf.subarray(0, validBuf.length - 8));

    const pureOptPath = path.join(h.checkpointsDir, 'opt_100.pt');
    fs.writeFileSync(pureOptPath, makePureOptimizerPtZip());

    const outsidePath = path.join(h.rootDir, 'outside.safetensors');
    fs.writeFileSync(outsidePath, validBuf);

    expect(await verifySyncedCheckpointFile(path.join(h.checkpointsDir, 'nope.safetensors'))).toMatchObject({ ok: false, code: 'missing' });
    expect(await verifySyncedCheckpointFile(zeroPath)).toMatchObject({ ok: false, code: 'empty' });
    expect(await verifySyncedCheckpointFile(truncPath)).toMatchObject({ ok: false, code: 'invalid_artifact' });
    expect(await verifySyncedCheckpointFile(pureOptPath)).toMatchObject({ ok: false, code: 'invalid_artifact' });
    expect(await verifySyncedCheckpointFile(outsidePath, { containedInDir: h.checkpointsDir })).toMatchObject({ ok: false, code: 'outside_root' });
    expect(await verifySyncedCheckpointFile(validPath, { expectedBytes: validBuf.length + 1 })).toMatchObject({ ok: false, code: 'size_mismatch' });
    expect(await verifySyncedCheckpointFile(validPath, { expectedSha256: '0'.repeat(64) })).toMatchObject({ ok: false, code: 'sha256_mismatch' });
    expect(
      await verifySyncedCheckpointFile(validPath, {
        resumeInputFingerprint: { size: validBuf.length, sha256: validSha, baseName: 'valid_100.safetensors' },
      }),
    ).toMatchObject({ ok: false, code: 'unchanged_resume_input' });

    const validRec: SyncedCheckpointRecord = {
      step: 100,
      remotePath: '/content/runs/run-ckpt-1/output/valid_100.safetensors',
      localPath: validPath,
      fileName: 'valid_100.safetensors',
      sha256: validSha,
      bytes: validBuf.length,
      syncedAt: Date.now(),
      verified: true,
    };
    expect(await verifySyncedCheckpointFile(validRec)).toMatchObject({
      ok: true,
      sha256: validSha,
      bytes: validBuf.length,
      fileName: 'valid_100.safetensors',
    });
    expect(await verifySyncedCheckpointFile({ ...validRec, sha256: 'f'.repeat(64) })).toMatchObject({
      ok: false,
      code: 'sha256_mismatch',
    });

    // 若宿主允许符号链接则额外验证 symlink 拦截
    const linkPath = path.join(h.checkpointsDir, 'link_100.safetensors');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(validPath, linkPath, 'file');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      expect(await verifySyncedCheckpointFile(linkPath)).toMatchObject({ ok: false, code: 'symlink' });
    }
  });

  it('[edge] 同名不同内容（覆盖 last.safetensors）：有探针与无探针退化路径均重新下载校验、原子覆盖并更新 sha256/step', async () => {
    for (const enableRemoteProbe of [true, false]) {
      const h = createTestHarness({ enableRemoteProbe });
      const remotePath = '/content/runs/run-ckpt-1/output/last.safetensors';
      const v1 = makeValidSafetensors(`last-v1-${String(enableRemoteProbe)}`, 48, 0x11);
      const v2 = makeValidSafetensors(`last-v2-${String(enableRemoteProbe)}`, 80, 0x22);
      const v3 = makeValidSafetensors(`last-v3-${String(enableRemoteProbe)}`, 80, 0x33);

      const queue = createCheckpointSyncQueue({
        ctx: h.ctx,
        run: h.run,
        ctrl: h.ctrl,
        provider: h.provider,
        session: h.session,
        localOutputDir: h.localOutputDir,
      });

      const localPath = path.join(h.checkpointsDir, 'last.safetensors');

      // Step 100 -> V1
      const sha1 = h.setRemoteFile(remotePath, v1, 1_000);
      queue.enqueue({ step: 100, remotePath });
      const r1 = await queue.drain();
      expect(r1.syncedCount).toBe(1);
      expect(r1.lastSyncedCheckpoint).toMatchObject({ step: 100, sha256: sha1, bytes: v1.length, localPath, verified: true });
      expect(fs.readFileSync(localPath).equals(v1)).toBe(true);

      // Step 200 同名不同内容 -> V2（必重下、原子覆盖、更新 sha256/step）
      const sha2 = h.setRemoteFile(remotePath, v2, 2_000);
      expect(sha2).not.toBe(sha1);
      queue.enqueue({ step: 200, remotePath });
      const r2 = await queue.drain();
      expect(r2.syncedCount).toBe(2);
      expect(r2.dedupedCount).toBe(0);
      expect(r2.lastSyncedCheckpoint).toMatchObject({ step: 200, sha256: sha2, bytes: v2.length, localPath, verified: true });
      expect(fs.readFileSync(localPath).equals(v2)).toBe(true);
      expect(h.getRunMetrics().lastSyncedCheckpoint?.sha256).toBe(sha2);
      expect(h.getRunMetrics().lastSyncedCheckpoint?.step).toBe(200);
      expect(h.getRunMetrics().latestCheckpointPath).toBe(localPath);

      // 同 step 200 内容再次变化 -> V3（同 step 仅内容变化时更新）
      const sha3 = h.setRemoteFile(remotePath, v3, 3_000);
      expect(sha3).not.toBe(sha2);
      queue.enqueue({ step: 200, remotePath });
      const r3 = await queue.drain();
      expect(r3.syncedCount).toBe(3);
      expect(r3.lastSyncedCheckpoint).toMatchObject({ step: 200, sha256: sha3, bytes: v3.length, localPath, verified: true });
      expect(fs.readFileSync(localPath).equals(v3)).toBe(true);

      const evs = h.checkpointEvents();
      expect(evs).toHaveLength(3);
      expect(evs.map((e) => ({ step: e.step, syncedLocalPath: e.syncedLocalPath }))).toEqual([
        { step: 100, syncedLocalPath: localPath },
        { step: 200, syncedLocalPath: localPath },
        { step: 200, syncedLocalPath: localPath },
      ]);
      expect(listPartFiles(h.localOutputDir)).toEqual([]);
    }
  });

  it('[edge] 完全重复事件：去重且不重复发射 train.checkpoint.saved（含探针前去重与连续突发重复）', async () => {
    // A. 有远端探针：第二次/更低步重复在下载前即去重
    const hProbe = createTestHarness({ enableRemoteProbe: true });
    const p100 = '/content/runs/run-ckpt-1/output/step_100.safetensors';
    const buf100 = makeValidSafetensors('dedupe-probe-100', 48, 0x41);
    const sha100 = hProbe.setRemoteFile(p100, buf100, 1_000);

    const qProbe = createCheckpointSyncQueue({
      ctx: hProbe.ctx,
      run: hProbe.run,
      ctrl: hProbe.ctrl,
      provider: hProbe.provider,
      session: hProbe.session,
      localOutputDir: hProbe.localOutputDir,
    });

    qProbe.enqueue({ step: 100, remotePath: p100 });
    await qProbe.drain();
    expect(hProbe.downloadCalls).toHaveLength(1);

    qProbe.enqueue({ step: 100, remotePath: p100 });
    qProbe.enqueue({ step: 80, remotePath: p100 });
    const resProbe = await qProbe.drain();
    expect(resProbe.syncedCount).toBe(1);
    expect(resProbe.dedupedCount).toBe(2);
    expect(resProbe.failedCount).toBe(0);
    expect(resProbe.lastSyncedCheckpoint?.sha256).toBe(sha100);
    expect(hProbe.downloadCalls).toHaveLength(1);
    expect(hProbe.checkpointEvents()).toHaveLength(1);

    // B. 无探针退化路径 + 同步连续突发 3 次重复入队 -> 只落盘并仅发射 1 次事件
    const hNoProbe = createTestHarness({ enableRemoteProbe: false });
    const p150 = '/content/runs/run-ckpt-1/output/step_150.safetensors';
    const buf150 = makeValidSafetensors('dedupe-noprobe-150', 48, 0x42);
    hNoProbe.setRemoteFile(p150, buf150, 1_500);

    const qNoProbe = createCheckpointSyncQueue({
      ctx: hNoProbe.ctx,
      run: hNoProbe.run,
      ctrl: hNoProbe.ctrl,
      provider: hNoProbe.provider,
      session: hNoProbe.session,
      localOutputDir: hNoProbe.localOutputDir,
    });

    qNoProbe.enqueue({ step: 150, remotePath: p150 });
    qNoProbe.enqueue({ step: 150, remotePath: p150 });
    qNoProbe.enqueue({ step: 150, remotePath: p150 });
    const resNoProbe = await qNoProbe.drain();

    expect(resNoProbe.syncedCount).toBe(1);
    expect(resNoProbe.dedupedCount).toBe(2);
    expect(resNoProbe.failedCount).toBe(0);
    expect(hNoProbe.checkpointEvents()).toHaveLength(1);
    expect(listPartFiles(hNoProbe.localOutputDir)).toEqual([]);
  });

  it('[edge] 日志乱序（step 400 后迟到 step 200）：lastSyncedCheckpoint 不倒退，后续 step 500 正常推进（含重连初始状态）', async () => {
    const h = createTestHarness({ enableRemoteProbe: true });
    const p400 = '/content/runs/run-ckpt-1/output/ckpt_step_400.safetensors';
    const p200 = '/content/runs/run-ckpt-1/output/ckpt_step_200.safetensors';
    const p500 = '/content/runs/run-ckpt-1/output/ckpt_step_500.safetensors';
    const b400 = makeValidSafetensors('order-400', 48, 0x51);
    const b200 = makeValidSafetensors('order-200', 48, 0x52);
    const b500 = makeValidSafetensors('order-500', 48, 0x53);
    const sha400 = h.setRemoteFile(p400, b400, 4_000);
    h.setRemoteFile(p200, b200, 2_000);
    const sha500 = h.setRemoteFile(p500, b500, 5_000);

    const queue = createCheckpointSyncQueue({
      ctx: h.ctx,
      run: h.run,
      ctrl: h.ctrl,
      provider: h.provider,
      session: h.session,
      localOutputDir: h.localOutputDir,
    });

    queue.enqueue({ step: 400, remotePath: p400 });
    queue.enqueue({ step: 200, remotePath: p200 });
    const r1 = await queue.drain();

    const local400 = path.join(h.checkpointsDir, 'ckpt_step_400.safetensors');
    expect(r1.syncedCount).toBe(1);
    expect(r1.skippedStaleCount).toBe(1);
    expect(r1.failedCount).toBe(0);
    expect(r1.lastSyncedCheckpoint).toMatchObject({
      step: 400,
      remotePath: p400,
      localPath: local400,
      sha256: sha400,
      verified: true,
    });
    expect(fs.existsSync(local400)).toBe(true);
    expect(fs.existsSync(path.join(h.checkpointsDir, 'ckpt_step_200.safetensors'))).toBe(false);
    expect(h.getRunMetrics().lastSyncedCheckpoint?.step).toBe(400);
    expect(h.getRunMetrics().latestCheckpointPath).toBe(local400);
    expect(h.checkpointEvents()).toHaveLength(1);
    expect(h.downloadCalls.map((c) => path.posix.basename(c.remotePath))).toEqual(['ckpt_step_400.safetensors']);

    // 重连恢复的新队列继承已同步 step 400，依然拦截迟到 step 200，正常推进 step 500
    const reattachedQueue = createCheckpointSyncQueue({
      ctx: h.ctx,
      run: h.ctx.runs.getRun(h.run.id)!,
      ctrl: h.ctrl,
      provider: h.provider,
      session: h.session,
      localOutputDir: h.localOutputDir,
    });
    expect(reattachedQueue.getLastSynced()?.step).toBe(400);

    reattachedQueue.enqueue({ step: 200, remotePath: p200 });
    reattachedQueue.enqueue({ step: 500, remotePath: p500 });
    const r2 = await reattachedQueue.drain();

    const local500 = path.join(h.checkpointsDir, 'ckpt_step_500.safetensors');
    expect(r2.skippedStaleCount).toBe(1);
    expect(r2.syncedCount).toBe(1);
    expect(r2.lastSyncedCheckpoint).toMatchObject({
      step: 500,
      remotePath: p500,
      localPath: local500,
      sha256: sha500,
      verified: true,
    });
    expect(h.getRunMetrics().lastSyncedCheckpoint?.step).toBe(500);
    expect(h.getRunMetrics().latestCheckpointPath).toBe(local500);
    expect(h.checkpointEvents().map((e) => e.step)).toEqual([400, 500]);
  });

  it('[normal] 正常串行同步 + drain() 排干：严格单并发 FIFO、抖动不崩、原子落盘 checkpoints/、更新指标并仅在落盘校验后发射带 syncedLocalPath 事件', async () => {
    const b100 = makeValidSafetensors('serial-100', 48, 0x61);
    const b200Pt = makeValidModelPtZip('s200');
    const b300 = makeValidSafetensors('serial-300', 64, 0x63);
    const expectedShaByStep = new Map<number, string>([
      [100, sha256Buf(b100)],
      [200, sha256Buf(b200Pt)],
      [300, sha256Buf(b300)],
    ]);
    const completionOrder: string[] = [];

    const h = createTestHarness({
      enableRemoteProbe: true,
      onDownload: async ({ remotePath, localPath, entry }) => {
        const base = path.posix.basename(remotePath);
        if (base === 'ckpt_100.safetensors') await sleepMs(40);
        else if (base === 'ckpt_200.pt') await sleepMs(10);
        else if (base === 'ckpt_250_jitter.safetensors') {
          await sleepMs(10);
          throw new Error('transient network timeout');
        } else if (base === 'ckpt_300.safetensors') await sleepMs(20);
        fs.writeFileSync(localPath, entry!.content);
        completionOrder.push(base);
      },
    });

    const p100 = '/content/runs/run-ckpt-1/output/ckpt_100.safetensors';
    const p200 = '/content/runs/run-ckpt-1/output/ckpt_200.pt';
    const p250 = '/content/runs/run-ckpt-1/output/ckpt_250_jitter.safetensors';
    const p300 = '/content/runs/run-ckpt-1/output/ckpt_300.safetensors';
    h.setRemoteFile(p100, b100, 1_000);
    h.setRemoteFile(p200, b200Pt, 2_000);
    h.setRemoteFile(p250, makeValidSafetensors('jitter-250', 32, 0x62), 2_500);
    const sha300 = h.setRemoteFile(p300, b300, 3_000);

    // 关键不变式：事件发射那一瞬间，文件必须已经原子落盘 checkpoints/ 且 SHA-256 与指标已就绪
    const eventTimeChecks: Array<{ step: number; existsAtEmit: boolean; shaMatchedAtEmit: boolean; metricStepAtEmit?: number }> = [];
    h.ctx.events.on('train.checkpoint.saved', (ev) => {
      const localPath = ev.syncedLocalPath ?? '';
      const existsAtEmit = Boolean(localPath) && fs.existsSync(localPath);
      const expectedSha = expectedShaByStep.get(ev.step);
      const shaMatchedAtEmit = existsAtEmit && expectedSha !== undefined && sha256Buf(fs.readFileSync(localPath)) === expectedSha;
      const metricsNow = h.getRunMetrics();
      expect(metricsNow.latestCheckpointPath).toBe(localPath);
      expect(metricsNow.lastSyncedCheckpoint?.localPath).toBe(localPath);
      eventTimeChecks.push({
        step: ev.step,
        existsAtEmit,
        shaMatchedAtEmit,
        metricStepAtEmit: metricsNow.lastSyncedCheckpoint?.step,
      });
    });

    const verifiedCallbacks: SyncedCheckpointRecord[] = [];
    const queue = createCheckpointSyncQueue({
      ctx: h.ctx,
      run: h.run,
      ctrl: h.ctrl,
      provider: h.provider,
      session: h.session,
      localOutputDir: h.localOutputDir,
      onVerified: (rec) => { verifiedCallbacks.push(rec); },
    });

    // 非阻塞连续入队
    queue.enqueue({ step: 100, remotePath: p100 });
    queue.enqueue({ step: 200, remotePath: p200 });
    queue.enqueue({ step: 250, remotePath: p250 });
    queue.enqueue({ step: 300, remotePath: p300 });
    expect(completionOrder).toEqual([]);

    // 验证 drain(timeoutMs) 限时返回且不阻塞，再完整 drain() 排干
    const early = await queue.drain(15);
    expect(early.syncedCount).toBeLessThan(3);

    const finalRes = await queue.drain();
    expect(h.getMaxConcurrentDownloads()).toBe(1);
    expect(completionOrder).toEqual(['ckpt_100.safetensors', 'ckpt_200.pt', 'ckpt_300.safetensors']);
    expect(finalRes.syncedCount).toBe(3);
    expect(finalRes.failedCount).toBe(1);
    expect(finalRes.dedupedCount).toBe(0);
    expect(finalRes.skippedStaleCount).toBe(0);

    const local300 = path.join(h.checkpointsDir, 'ckpt_300.safetensors');
    expect(finalRes.lastSyncedCheckpoint).toMatchObject({
      step: 300,
      remotePath: p300,
      localPath: local300,
      fileName: 'ckpt_300.safetensors',
      sha256: sha300,
      bytes: b300.length,
      verified: true,
    });
    expect(finalRes.lastSyncedCheckpoint?.remoteSignature).toContain(sha300);

    expect(verifiedCallbacks.map((r) => r.step)).toEqual([100, 200, 300]);
    expect(eventTimeChecks).toEqual([
      { step: 100, existsAtEmit: true, shaMatchedAtEmit: true, metricStepAtEmit: 100 },
      { step: 200, existsAtEmit: true, shaMatchedAtEmit: true, metricStepAtEmit: 200 },
      { step: 300, existsAtEmit: true, shaMatchedAtEmit: true, metricStepAtEmit: 300 },
    ]);

    expect(fs.readdirSync(h.checkpointsDir).sort()).toEqual([
      'ckpt_100.safetensors',
      'ckpt_200.pt',
      'ckpt_300.safetensors',
    ]);
    expect(await computeFileSha256(path.join(h.checkpointsDir, 'ckpt_100.safetensors'))).toBe(sha256Buf(b100));
    expect(await computeFileSha256(path.join(h.checkpointsDir, 'ckpt_200.pt'))).toBe(sha256Buf(b200Pt));
    expect(await computeFileSha256(local300)).toBe(sha300);
    expect(listPartFiles(h.localOutputDir)).toEqual([]);
    expect(hasForbiddenArchiveStageDir(h.localOutputDir)).toBe(false);

    const finalMetrics = h.getRunMetrics();
    expect(finalMetrics.lastSyncedCheckpoint).toMatchObject({
      step: 300,
      localPath: local300,
      fileName: 'ckpt_300.safetensors',
      sha256: sha300,
      verified: true,
    });
    expect(finalMetrics.latestCheckpointPath).toBe(local300);
    expect(finalMetrics.latestCheckpoint).toBe('ckpt_300.safetensors');
    expect(h.checkpointEvents().map((e) => ({ step: e.step, syncedLocalPath: e.syncedLocalPath }))).toEqual([
      { step: 100, syncedLocalPath: path.join(h.checkpointsDir, 'ckpt_100.safetensors') },
      { step: 200, syncedLocalPath: path.join(h.checkpointsDir, 'ckpt_200.pt') },
      { step: 300, syncedLocalPath: local300 },
    ]);
  });
});

describe('P15 telemetry checkpoint recovery', () => {
  it('retries a partially written checkpoint at the same path and step and verifies only changed content', async () => {
    const h = createTestHarness();
    const queue = createCheckpointSyncQueue({
      ctx: h.ctx, run: h.run, ctrl: h.ctrl, provider: h.provider, session: h.session,
      localOutputDir: h.localOutputDir,
    });
    const tracker = createTelemetryTracker(h.run);
    const engine = {
      parseTelemetryLine: (line: string) => {
        const [step, checkpointPath] = line.split(' ', 2);
        return { step: Number(step), checkpointPath };
      },
    } as TrainingEngine;
    const remotePath = '/content/runs/run-ckpt-1/output/reported.safetensors';
    const olderPath = '/content/runs/run-ckpt-1/output/older.safetensors';
    const localPath = path.join(h.checkpointsDir, 'reported.safetensors');
    const first = makeValidSafetensors('report', 48, 0x31);
    const replacement = makeValidSafetensors('report', 48, 0x32);
    const report = async (step: number, file = remotePath) => {
      const batch = tracker.consumeLines([step + ' ' + file], engine, () => {});
      for (const checkpoint of batch.newCheckpoints) queue.enqueue(checkpoint);
      return queue.drain();
    };

    h.setRemoteFile(remotePath, first.subarray(0, 8), 10);
    const partial = await report(100);
    expect(partial.failedCount).toBe(1);
    expect(h.checkpointEvents()).toHaveLength(0);
    expect(fs.existsSync(localPath)).toBe(false);

    const shaFirst = h.setRemoteFile(remotePath, first, 10);
    const recovered = await report(100);
    expect(recovered.lastSyncedCheckpoint?.sha256).toBe(shaFirst);
    expect(recovered.lastSyncedCheckpoint?.runId).toBe(h.run.id);
    expect(fs.readFileSync(localPath)).toEqual(first);
    await report(100);
    expect(h.downloadCalls).toHaveLength(2);
    expect(h.checkpointEvents()).toHaveLength(1);

    const shaReplacement = h.setRemoteFile(remotePath, replacement, 10);
    const changed = await report(100);
    expect(changed.lastSyncedCheckpoint?.sha256).toBe(shaReplacement);
    expect(fs.readFileSync(localPath)).toEqual(replacement);

    h.setRemoteFile(olderPath, first);
    const reordered = await report(50, olderPath);
    expect(reordered.skippedStaleCount).toBe(1);
    expect(reordered.lastSyncedCheckpoint?.step).toBe(100);
    expect(fs.existsSync(path.join(h.checkpointsDir, 'older.safetensors'))).toBe(false);
    expect(h.checkpointEvents().map((event) => event.step)).toEqual([100, 100]);
    expect(listPartFiles(h.localOutputDir)).toEqual([]);
  });

  it('reports a terminal drain timeout and prevents a late provider transfer from publishing', async () => {
    let enterDownload!: () => void;
    let finishDownload!: () => void;
    const downloadEntered = new Promise<void>((resolve) => { enterDownload = resolve; });
    const downloadBlocked = new Promise<void>((resolve) => { finishDownload = resolve; });
    const remotePath = '/content/runs/run-ckpt-1/output/delayed.safetensors';
    let signalAtTimeout: AbortSignal | undefined;
    const h = createTestHarness({
      onDownload: async ({ localPath, entry, opts }) => {
        signalAtTimeout = opts?.signal;
        enterDownload();
        await downloadBlocked;
        // Simulates a provider whose completion notification outlasts abort.
        fs.writeFileSync(localPath, entry!.content);
      },
    });
    h.setRemoteFile(remotePath, makeValidSafetensors('late'));
    const queue = createCheckpointSyncQueue({
      ctx: h.ctx, run: h.run, ctrl: h.ctrl, provider: h.provider, session: h.session,
      localOutputDir: h.localOutputDir,
    });
    queue.enqueue({ step: 100, remotePath });
    await downloadEntered;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const draining = queue.drain(30_000, { cancelOnTimeout: true });
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await draining).drained).toBe(false);
      expect(signalAtTimeout?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
      finishDownload();
      await queue.drain();
    }

    expect(h.checkpointEvents()).toHaveLength(0);
    expect(h.getRunMetrics().lastSyncedCheckpoint).toBeUndefined();
    expect(fs.readdirSync(h.checkpointsDir)).toEqual([]);
    expect(listPartFiles(h.localOutputDir)).toEqual([]);
  });
});
