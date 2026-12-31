import { compatibilityPath, manifestName } from './compatibilityPaths.js';
import { provideMockDeliveryInventory } from './deliveryFixture.js';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type {
  AcquireGpuRequest,
  CapabilityRegistry,
  ComputeProvider,
  ComputeSession,
  DatasetProvider,
  Disposable,
  ExecOptions,
  ExecResult,
  StelaxisEvent,
  PluginContext,
  PluginManifest,
  PluginRouteDefinition,
  PluginServerModule,
  RemoteTrainContext,
  RunEventRecord,
  RunOrchestratorPort,
  RunRecord,
  ScopedEventBus,
  StorageCloudProvider,
  TrainingEngine,
  TrainJobSpec,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import {
  INTERNAL_SMOKE_PROBE_ID_KEY,
  SMOKE_RESULT_PREFIX,
  type PreflightActionHint,
  type SmokeCompletionRecord,
  type SmokeTestResult,
  type TrainerPreflightReport,
} from '../src/preflightTypes.js';
import { executeCloudSmokeTest } from '../src/smokeTest.js';
import { recipeToSyntheticProfile } from '../src/validator.js';
import { compatHarness } from './compatHarness.js';
import trainerPlugin from '../src/server.js';

const TMP_PREFIX = 'stelaxis-p14-custom-e2e-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..');
const CUSTOM_ENGINE_ID = 'stelaxis.engine-custom-script';
const CUSTOM_PROFILE_ID = 'custom-script-default';
const TEST_HF_SECRET = 'hf_FakeCustomSmokeSecretToken_9876543210';

type IsolatedPythonMode = 'no_torch' | 'cuda_false' | 'cuda_ok';

const toSlashPath = (p: string): string => p.replace(/\\/g, '/');

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function resolveBashExecutable(): string {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'bash';
}

function resolveIsolatedPythonExecutable(): string {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['-I', '-S', '-c', 'import json, sys; print(json.dumps(sys.executable))'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (res.status === 0 && res.stdout.trim()) {
      const parsed: unknown = JSON.parse(res.stdout.trim().split(/\r?\n/)[0]!);
      if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
    }
  }
  throw new Error('No working isolated Python (-I -S) interpreter found for custom-engine E2E tests');
}

const BASH_EXE = resolveBashExecutable();
const REAL_PYTHON = resolveIsolatedPythonExecutable();

function makeMiniSafetensors(dataBytes = 64, fillByte = 0x5a): Buffer {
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
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function loadRealSiblingPlugin(dirName: string): Promise<{
  rootDir: string;
  manifest: PluginManifest;
  plugin: PluginServerModule;
}> {
  const rootDir = compatibilityPath(WORKSPACE_PLUGINS_ROOT, dirName);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, manifestName(dirName)), 'utf8'),
  ) as PluginManifest;
  const entryPath = path.join(rootDir, 'src', 'server.ts');
  const loaded = (await import(pathToFileURL(entryPath).href)) as { default: PluginServerModule };
  return { rootDir, manifest, plugin: loaded.default };
}

function buildPythonShimBootstrapCode(): string {
  return [
    'import os, runpy, sys, types',
    'assert sys.flags.isolated == 1 and sys.flags.no_site == 1, "python must run with -I -S"',
    'mode = os.environ.get("STELAXIS_TEST_PY_MODE", "no_torch")',
    'if mode in ("cuda_false", "cuda_ok"):',
    '    gib = 1024 ** 3',
    '    state = {"alloc": 0, "reserved": 0}',
    '    cuda_avail = (mode == "cuda_ok")',
    '    def _record_step(alloc_gb=6.25, reserved_gb=7.5):',
    '        state["alloc"] = max(state["alloc"], int(alloc_gb * gib))',
    '        state["reserved"] = max(state["reserved"], int(reserved_gb * gib))',
    '    def _reset_peak(_dev=0):',
    '        state["alloc"] = 0',
    '        state["reserved"] = 0',
    '    class _FakeTensor:',
    '        def __init__(self, shape=(4, 4), device="cpu", requires_grad=False):',
    '            self.shape = shape',
    '            self.device = device',
    '            self.requires_grad = requires_grad',
    '            if str(device).startswith("cuda") and cuda_avail:',
    '                _record_step(4.5, 5.25)',
    '        def __matmul__(self, other):',
    '            if str(self.device).startswith("cuda") and cuda_avail:',
    '                _record_step(6.25, 7.5)',
    '            return _FakeTensor(self.shape, self.device, self.requires_grad)',
    '        def sum(self):',
    '            return self',
    '        def backward(self):',
    '            if str(self.device).startswith("cuda") and cuda_avail:',
    '                _record_step(6.25, 7.5)',
    '        def item(self):',
    '            return 0.125',
    '    def _make_tensor(*args, **kwargs):',
    '        return _FakeTensor(args, kwargs.get("device", "cpu"), kwargs.get("requires_grad", False))',
    '    cuda_ns = types.SimpleNamespace(',
    '        is_available=lambda: cuda_avail,',
    '        device_count=lambda: 1 if cuda_avail else 0,',
    '        get_device_properties=lambda _i=0: types.SimpleNamespace(name="NVIDIA L4", total_memory=24 * gib),',
    '        reset_peak_memory_stats=_reset_peak,',
    '        max_memory_allocated=lambda _i=0: state["alloc"],',
    '        max_memory_reserved=lambda _i=0: state["reserved"],',
    '        memory_allocated=lambda _i=0: state["alloc"],',
    '        memory_reserved=lambda _i=0: state["reserved"],',
    '        synchronize=lambda _i=0: None,',
    '        empty_cache=lambda: None,',
    '    )',
    '    torch_mod = types.ModuleType("torch")',
    '    torch_mod.__version__ = "2.5.0+offline-stub"',
    '    torch_mod.cuda = cuda_ns',
    '    torch_mod.randn = _make_tensor',
    '    torch_mod.zeros = _make_tensor',
    '    torch_mod.ones = _make_tensor',
    '    torch_mod._stelaxis_record_step_mem = _record_step',
    '    sys.modules["torch"] = torch_mod',
    'args = list(sys.argv[1:])',
    'while args and args[0] in ("-I", "-S", "-u", "-B", "-E", "-s"):',
    '    args.pop(0)',
    'if not args or args[0] == "-":',
    '    code = sys.stdin.buffer.read().decode("utf-8")',
    '    sys.argv = ["-"]',
    '    exec(compile(code, "<stdin>", "exec"), {"__name__": "__main__"})',
    'elif args[0] in ("-V", "--version"):',
    '    print(f"Python {sys.version.split()[0]}")',
    'elif args[0] == "-c":',
    '    code = args[1] if len(args) > 1 else ""',
    '    sys.argv = ["-c", *args[2:]]',
    '    exec(compile(code, "<string>", "exec"), {"__name__": "__main__"})',
    'else:',
    '    target = args[0]',
    '    sys.argv = args',
    '    runpy.run_path(target, run_name="__main__")',
    '',
  ].join('\n');
}

function buildPythonShimBash(bootPyPath: string): string {
  const qPy = shQuote(toSlashPath(REAL_PYTHON));
  const qBoot = shQuote(toSlashPath(bootPyPath));
  return [
    '#!/usr/bin/env bash',
    'if [ "${STELAXIS_TEST_PY_MODE:-no_torch}" = "no_torch" ]; then',
    `  exec ${qPy} -I -S "$@"`,
    'else',
    `  exec ${qPy} -I -S ${qBoot} "$@"`,
    'fi',
    '',
  ].join('\n');
}

function parseSmokeCompletionLines(stdout: string): SmokeCompletionRecord[] {
  const out: SmokeCompletionRecord[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(SMOKE_RESULT_PREFIX)) continue;
    const jsonPart = line.slice(SMOKE_RESULT_PREFIX.length).trim();
    try {
      const parsed: unknown = JSON.parse(jsonPart);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed as SmokeCompletionRecord);
      }
    } catch {
      // ignore unparseable line in test helper
    }
  }
  return out;
}

function isLaunchShellCommand(script: string): boolean {
  return script.includes('setsid bash') && script.includes('_run_train.sh');
}

function isSmokeShellScript(script: string): boolean {
  if (isLaunchShellCommand(script)) return false;
  return (
    script.includes(SMOKE_RESULT_PREFIX) ||
    script.includes('STELAXIS_SMOKE_ID') ||
    script.includes('STELAXIS_SMOKE_MODE') ||
    script.includes('.stelaxis_smoke_') ||
    script.includes('STELAXIS_SMOKE_TEST_OK') ||
    script.includes('[smoke]')
  );
}

function isDiskCheckScript(script: string): boolean {
  return /\bdf\s+-[a-zA-Z]*[BPk]/.test(script);
}

function isVramProbeScript(script: string): boolean {
  return script.includes('nvidia-smi');
}

function copyDirRecursive(srcDir: string, dstDir: string): { fileCount: number; totalBytes: number } {
  fs.mkdirSync(dstDir, { recursive: true });
  let fileCount = 0;
  let totalBytes = 0;
  if (!fs.existsSync(srcDir)) return { fileCount, totalBytes };
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      const sub = copyDirRecursive(srcPath, dstPath);
      fileCount += sub.fileCount;
      totalBytes += sub.totalBytes;
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      fileCount += 1;
      totalBytes += fs.statSync(srcPath).size;
    }
  }
  return { fileCount, totalBytes };
}

function listFilesRecursive(rootDir: string, relPrefix = ''): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, rel));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

interface SandboxExecRecord {
  script: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

interface MockComputeBehavior {
  pyMode: IsolatedPythonMode;
  liveSessions?: ComputeSession[];
  acquireSessionOverride?: Partial<ComputeSession>;
  remoteFreeBytes?: number;
  remoteVramMib?: number;
  extraBashEnv?: Record<string, string>;
  beforeSmokeRun?: (remoteRunDirLocal: string, remoteOutputDirLocal: string) => void;
}

interface MockComputeHarness {
  provider: ComputeProvider;
  sandboxContentDir: string;
  sandboxContentPosix: string;
  acquireCalls: number;
  releaseCalls: number;
  releasedSessions: ComputeSession[];
  execCalls: Array<{ script: string; opts?: ExecOptions }>;
  smokeExecCalls: SandboxExecRecord[];
  launchExecCalls: SandboxExecRecord[];
  uploadedFiles: Map<string, string>;
  mapRemoteToLocal: (remotePath: string) => string;
  runGeneratedScriptInSandbox: (script: string, extraEnv?: Record<string, string>) => Promise<ExecResult>;
  setBehavior: (patch: Partial<MockComputeBehavior>) => void;
  resetCounters: () => void;
}

interface RouteResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

interface SmokeRunMetrics {
  message?: string;
  autoStopped?: boolean;
  localOutputPath?: string;
  smokeSummary?: SmokeTestResult;
  preflightReport?: TrainerPreflightReport;
  preflightAction?: PreflightActionHint;
}

interface CustomSmokeE2EWorld {
  rootDir: string;
  trainerDataDir: string;
  customEngineDataDir: string;
  registry: CapabilityRegistry;
  runs: RunOrchestratorPort;
  events: ScopedEventBus;
  compute: MockComputeHarness;
  deliveredEvents: Array<{ runId: string; jobName: string; loraFiles: string[] }>;
  setCoreSetting: (key: string, value: unknown) => void;
  invokeTrainer: <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ) => Promise<RouteResponse<T>>;
  invokeCustomEngine: <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ) => Promise<RouteResponse<T>>;
  waitForRunTerminal: (runId: string, timeoutMs?: number) => Promise<RunRecord>;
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

function defaultVramMibForHardware(hardware: string, gpuName?: string): number {
  if (hardware === 'G4' || /RTX\s*PRO\s*6000/i.test(gpuName ?? '')) return 98304;
  if (hardware === 'H100') return 81920;
  if (hardware === 'A100') return 40960;
  if (hardware === 'T4') return 15360;
  return 23040;
}

function createSandboxComputeHarness(rootDir: string, initial: Partial<MockComputeBehavior> = {}): MockComputeHarness {
  const binDir = path.join(rootDir, 'shim-bin');
  const sandboxContentDir = path.join(rootDir, 'remote-content');
  const scriptTmpDir = path.join(rootDir, 'sandbox-scripts');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(sandboxContentDir, { recursive: true });
  fs.mkdirSync(scriptTmpDir, { recursive: true });

  const bootPyPath = path.join(binDir, 'isolated_boot.py');
  fs.writeFileSync(bootPyPath, buildPythonShimBootstrapCode(), 'utf8');
  const shimScript = buildPythonShimBash(bootPyPath);
  for (const shimName of ['python3', 'python']) {
    fs.writeFileSync(path.join(binDir, shimName), shimScript, { encoding: 'utf8', mode: 0o755 });
  }

  const sandboxContentPosix = toSlashPath(sandboxContentDir);
  const sandboxContentWinEscaped = sandboxContentDir.replace(/\\/g, '\\\\');
  const toAsciiJsonEscaped = (text: string): string =>
    text.replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const sandboxContentPosixAscii = toAsciiJsonEscaped(sandboxContentPosix);
  const sandboxContentWinAscii = toAsciiJsonEscaped(sandboxContentWinEscaped);

  let behavior: MockComputeBehavior = {
    pyMode: 'no_torch',
    remoteFreeBytes: 120 * 1024 ** 3,
    ...initial,
  };
  let acquireCalls = 0;
  let releaseCalls = 0;
  let scriptSeq = 0;
  const releasedSessions: ComputeSession[] = [];
  const execCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const smokeExecCalls: SandboxExecRecord[] = [];
  const launchExecCalls: SandboxExecRecord[] = [];
  const uploadedFiles = new Map<string, string>();

  const mapRemoteToLocal = (remotePath: string): string => {
    const norm = remotePath.replace(/\\/g, '/');
    if (norm === '/content') return sandboxContentDir;
    if (norm.startsWith('/content/')) {
      return path.join(sandboxContentDir, ...norm.slice('/content/'.length).split('/').filter(Boolean));
    }
    return path.resolve(remotePath);
  };

  const rewriteScriptToSandbox = (script: string): string =>
    script.replace(/\/content(?=\/|$|['"\s;:])/g, sandboxContentPosix);

  const restoreRemotePathsInOutput = (text: string): string => {
    let out = text.split(sandboxContentPosix).join('/content');
    out = out.split(sandboxContentPosixAscii).join('/content');
    out = out.split(sandboxContentWinEscaped).join('/content');
    out = out.split(sandboxContentWinAscii).join('/content');
    out = out.split(sandboxContentDir).join('/content');
    return out;
  };

  const runGeneratedScriptInSandbox = async (script: string, extraEnv: Record<string, string> = {}): Promise<ExecResult> => {
    scriptSeq += 1;
    const scriptFile = path.join(scriptTmpDir, `exec-${scriptSeq}.sh`);
    const rewritten = rewriteScriptToSandbox(script);
    fs.writeFileSync(scriptFile, rewritten, 'utf8');
    const mergedPath = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`;
    return new Promise<ExecResult>((resolve) => {
      const child = spawn(BASH_EXE, [toSlashPath(scriptFile)], {
        env: {
          ...process.env,
          PATH: mergedPath,
          STELAXIS_TEST_PY_MODE: behavior.pyMode,
          ...(behavior.extraBashEnv ?? {}),
          ...extraEnv,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let rawOut = '';
      let rawErr = '';
      let timedOut = false;
      let settled = false;
      const done = (res: ExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { rawOut += chunk; });
      child.stderr.on('data', (chunk: string) => { rawErr += chunk; });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 20_000);
      child.on('error', (err) => done({
        ok: false, exitCode: null,
        stdout: restoreRemotePathsInOutput(rawOut), stderr: restoreRemotePathsInOutput(rawErr), error: err.message,
      }));
      child.on('close', (code) => {
        const exitCode = timedOut ? null : code;
        done({
          ok: !timedOut && exitCode === 0,
          exitCode,
          stdout: restoreRemotePathsInOutput(rawOut),
          stderr: restoreRemotePathsInOutput(rawErr),
          ...(timedOut ? { error: 'ETIMEDOUT' } : {}),
        });
      });
    });
  };

  const extractRunDirFromScript = (script: string): string | null => {
    const m = /\/content\/runs\/([A-Za-z0-9._-]+)/.exec(script);
    return m ? `/content/runs/${m[1]!}` : null;
  };

  const provider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Offline Sandbox Compute',
    getOverview: async () => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      accounts: [{ id: 'acc-1', label: 'Offline Acc', active: true, balanceCu: 100 }],
      sessions: behavior.liveSessions ? structuredClone(behavior.liveSessions) : [],
      forwards: [],
    }),
    acquire: async (req) => {
      acquireCalls += 1;
      const matched = req.reuseSession
        ? (behavior.liveSessions ?? []).find((s) => s.name === req.reuseSession)
        : undefined;
      const hw = matched?.hardware ?? behavior.acquireSessionOverride?.hardware ?? req.hardware;
      const gpuName = matched?.gpuName ?? behavior.acquireSessionOverride?.gpuName;
      return {
        id: matched?.id ?? behavior.acquireSessionOverride?.id ?? `sess-${acquireCalls}`,
        name: req.reuseSession || behavior.acquireSessionOverride?.name || `mock-gpu-${acquireCalls}`,
        providerId: 'mock.compute',
        hardware: hw,
        gpuName,
        vramMib: matched?.vramMib ?? behavior.acquireSessionOverride?.vramMib ?? defaultVramMibForHardware(hw, gpuName),
        status: 'running',
        reused: Boolean(req.reuseSession || matched?.reused || behavior.acquireSessionOverride?.reused),
      };
    },
    release: async (session) => {
      releaseCalls += 1;
      releasedSessions.push(structuredClone(session));
    },
    extend: async () => ({ ok: true }),
    exec: async (session, script, opts): Promise<ExecResult> => {
      execCalls.push({ script, opts });

      if (isVramProbeScript(script)) {
        const vramMib =
          behavior.remoteVramMib ??
          session.vramMib ??
          defaultVramMibForHardware(session.hardware, session.gpuName);
        return { ok: true, exitCode: 0, stdout: `${vramMib}\n`, stderr: '' };
      }

      if (isDiskCheckScript(script)) {
        const freeBytes = behavior.remoteFreeBytes ?? 120 * 1024 ** 3;
        const freeKb = Math.floor(freeBytes / 1024);
        const out = script.includes('-k')
          ? `Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay ${freeKb + 1024} 1024 ${freeKb} 1% /content\n`
          : `Filesystem 1B-blocks Used Available Capacity Mounted on\noverlay ${freeBytes + 1048576} 1048576 ${freeBytes} 1% /content\n`;
        return { ok: true, exitCode: 0, stdout: out, stderr: '' };
      }

      if (script.startsWith('mkdir -p ')) {
        for (const match of script.matchAll(/\/content\/[^\s'"]+/g)) {
          fs.mkdirSync(mapRemoteToLocal(match[0]), { recursive: true });
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }

      if (script.startsWith('chmod ')) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }

      if (isLaunchShellCommand(script)) {
        const remoteRunDir = extractRunDirFromScript(script);
        if (!remoteRunDir) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'Cannot locate remoteRunDir in launch script' };
        }
        const localRunDir = mapRemoteToLocal(remoteRunDir);
        const trainScriptRemote = `${remoteRunDir}/_run_train.sh`;
        const trainScriptContent =
          uploadedFiles.get(trainScriptRemote) ??
          fs.readFileSync(mapRemoteToLocal(trainScriptRemote), 'utf8');
        fs.rmSync(path.join(localRunDir, 'smoke_secrets.env'), { force: true });
        const execRes = await runGeneratedScriptInSandbox(trainScriptContent);
        const combinedLog = `${execRes.stdout}${execRes.stderr ? `\n${execRes.stderr}` : ''}`;
        fs.mkdirSync(localRunDir, { recursive: true });
        fs.writeFileSync(path.join(localRunDir, 'train.log'), combinedLog, 'utf8');
        fs.writeFileSync(path.join(localRunDir, 'train.exit'), `${execRes.exitCode ?? 1}\n`, 'utf8');
        fs.writeFileSync(path.join(localRunDir, 'train.pid'), '999999\n', 'utf8');
        launchExecCalls.push({
          script: trainScriptContent,
          exitCode: execRes.exitCode,
          stdout: execRes.stdout,
          stderr: execRes.stderr,
        });
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }

      if (script.startsWith('rm -f ')) {
        for (const match of script.matchAll(/\/content\/[^\s'"]+/g)) {
          fs.rmSync(mapRemoteToLocal(match[0]), { force: true });
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }

      if (isSmokeShellScript(script)) {
        const remoteRunDir = extractRunDirFromScript(script);
        if (remoteRunDir && behavior.beforeSmokeRun) {
          behavior.beforeSmokeRun(
            mapRemoteToLocal(remoteRunDir),
            mapRemoteToLocal(`${remoteRunDir}/output`),
          );
        }
        const res = await runGeneratedScriptInSandbox(script);
        smokeExecCalls.push({
          script,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
        });
        return res;
      }

      if (script.includes('STELAXIS_POLL:')) {
        const remoteRunDir = extractRunDirFromScript(script);
        if (!remoteRunDir) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'Cannot locate remoteRunDir in poll script' };
        }
        const localRunDir = mapRemoteToLocal(remoteRunDir);
        const logPath = path.join(localRunDir, 'train.log');
        const exitPath = path.join(localRunDir, 'train.exit');
        const fullLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
        const rcText = fs.existsSync(exitPath) ? fs.readFileSync(exitPath, 'utf8').trim() : '0';
        const rc = Number.isFinite(Number(rcText)) ? Number(rcText) : 0;
        const size = Buffer.byteLength(fullLog, 'utf8');
        const payload = {
          offset: size,
          size,
          alive: false,
          rc,
          chunk: fullLog,
          partial: false,
        };
        return { ok: true, exitCode: 0, stdout: `STELAXIS_POLL:${JSON.stringify(payload)}`, stderr: '' };
      }

      return { ok: true, exitCode: 0, stdout: 'install-ok\n', stderr: '' };
    },
    uploadFile: async (_session, localPath, remotePath) => {
      const content = fs.readFileSync(localPath, 'utf8');
      uploadedFiles.set(remotePath, content);
      const localTarget = mapRemoteToLocal(remotePath);
      fs.mkdirSync(path.dirname(localTarget), { recursive: true });
      fs.copyFileSync(localPath, localTarget);
    },
    downloadFile: async () => undefined,
    packAndUploadDir: async (_session, localDir, remoteDir) => {
      const targetDir = mapRemoteToLocal(remoteDir);
      const { fileCount, totalBytes } = copyDirRecursive(localDir, targetDir);
      return { fileCount, archiveBytes: Math.max(totalBytes, 512) };
    },
    downloadAndExtractDir: async (_session, remoteDir, localDir) => {
      const srcDir = mapRemoteToLocal(remoteDir);
      const { fileCount, totalBytes } = copyDirRecursive(srcDir, localDir);
      return { downloadedBytes: totalBytes, fileCount };
    },
    mountStorage: async () => ({ ok: true, mountPath: '/content/drive' }),
    openPortForward: async () => {
      throw new Error('not used in offline smoke test');
    },
    closePortForward: async () => undefined,
  };

  provideMockDeliveryInventory(provider, 'mock training execution completed\n');

  return {
    provider,
    sandboxContentDir,
    sandboxContentPosix,
    get acquireCalls() { return acquireCalls; },
    get releaseCalls() { return releaseCalls; },
    releasedSessions,
    execCalls,
    smokeExecCalls,
    launchExecCalls,
    uploadedFiles,
    mapRemoteToLocal,
    runGeneratedScriptInSandbox,
    setBehavior: (patch) => { behavior = { ...behavior, ...patch }; },
    resetCounters: () => {
      acquireCalls = 0;
      releaseCalls = 0;
      releasedSessions.length = 0;
      execCalls.length = 0;
      smokeExecCalls.length = 0;
      launchExecCalls.length = 0;
      uploadedFiles.clear();
    },
  };
}

async function createCustomSmokeE2EWorld(opts: {
  computeBehavior?: Partial<MockComputeBehavior>;
  hfToken?: string;
} = {}): Promise<CustomSmokeE2EWorld> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const appDataRoot = path.join(rootDir, 'app-data');
  const datasetsRoot = path.join(appDataRoot, 'datasets');
  const trainerDataDir = path.join(appDataRoot, 'plugins', 'stelaxis.trainer-studio');
  const customEngineDataDir = path.join(appDataRoot, 'plugins', CUSTOM_ENGINE_ID);
  fs.mkdirSync(datasetsRoot, { recursive: true });
  fs.mkdirSync(trainerDataDir, { recursive: true });
  fs.mkdirSync(customEngineDataDir, { recursive: true });

  const dsDir = path.join(datasetsRoot, 'custom_ds');
  fs.mkdirSync(dsDir, { recursive: true });
  fs.writeFileSync(path.join(dsDir, 'sample_01.png'), createValidPngBuffer(1024, 1024));
  fs.writeFileSync(path.join(dsDir, 'sample_01.txt'), 'ohwx_custom, studio portrait', 'utf8');
  fs.writeFileSync(path.join(dsDir, 'sample_02.png'), createValidPngBuffer(1024, 1024));
  fs.writeFileSync(path.join(dsDir, 'sample_02.txt'), 'ohwx_custom, clean backdrop', 'utf8');

  const computeProviders = new Map<string, ComputeProvider>();
  const trainingEngines = new Map<string, TrainingEngine>();
  const datasetProviders = new Map<string, DatasetProvider>();
  const storageProviders = new Map<string, StorageCloudProvider>();
  const workflowPorts = new Map<string, WorkflowAutomationPort>();

  const registry: CapabilityRegistry = {
    registerComputeProvider(p) {
      computeProviders.set(p.id, p);
      return { dispose: () => { computeProviders.delete(p.id); } };
    },
    getComputeProvider: (id) => (id ? computeProviders.get(id) ?? null : Array.from(computeProviders.values())[0] ?? null),
    listComputeProviders: () => Array.from(computeProviders.values()),
    registerTrainingEngine(e) {
      trainingEngines.set(e.id, e);
      return { dispose: () => { trainingEngines.delete(e.id); } };
    },
    getTrainingEngine: (id) => trainingEngines.get(id) ?? null,
    listTrainingEngines: () => Array.from(trainingEngines.values()),
    registerDatasetProvider(p) {
      datasetProviders.set(p.id, p);
      return { dispose: () => { datasetProviders.delete(p.id); } };
    },
    getDatasetProvider: (id) => (id ? datasetProviders.get(id) ?? null : Array.from(datasetProviders.values())[0] ?? null),
    listDatasetProviders: () => Array.from(datasetProviders.values()),
    registerStorageProvider(p) {
      storageProviders.set(p.id, p);
      return { dispose: () => { storageProviders.delete(p.id); } };
    },
    getStorageProvider: (id) => (id ? storageProviders.get(id) ?? null : Array.from(storageProviders.values())[0] ?? null),
    listStorageProviders: () => Array.from(storageProviders.values()),
    registerWorkflowPort(p) {
      workflowPorts.set(p.id, p);
      return { dispose: () => { workflowPorts.delete(p.id); } };
    },
    getWorkflowPort: (id) => (id ? workflowPorts.get(id) ?? null : Array.from(workflowPorts.values())[0] ?? null),
    listWorkflowPorts: () => Array.from(workflowPorts.values()),
  };

  const listeners = new Map<StelaxisEvent['type'], Set<(ev: StelaxisEvent) => void>>();
  const deliveredEvents: Array<{ runId: string; jobName: string; loraFiles: string[] }> = [];
  const events: ScopedEventBus = {
    emit(ev) {
      if (ev.type === 'train.artifact.delivered') {
        deliveredEvents.push({
          runId: ev.runId,
          jobName: ev.jobName,
          loraFiles: [...ev.loraFiles],
        });
      }
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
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

  const runMap = new Map<string, RunRecord>();
  const logMap = new Map<string, RunEventRecord[]>();
  let nextLogId = 1;
  let grabLockOwner: string | null = null;
  const runs: RunOrchestratorPort = {
    createRun(input) {
      const now = Date.now();
      const rec: RunRecord = { ...structuredClone(input), logOffset: 0, startedAt: now, updatedAt: now, finishedAt: null };
      runMap.set(rec.id, rec);
      logMap.set(rec.id, []);
      events.emit({ type: 'run.updated', run: structuredClone(rec) });
      return structuredClone(rec);
    },
    getRun: (id) => {
      const found = runMap.get(id);
      return found ? structuredClone(found) : null;
    },
    listRuns: () => Array.from(runMap.values()).map((r) => structuredClone(r)),
    updateRun(id, patch) {
      const existing = runMap.get(id);
      if (!existing) return null;
      const now = Date.now();
      const nextStatus = patch.status ?? existing.status;
      const isTerminal = nextStatus === 'completed' || nextStatus === 'stopped' || nextStatus === 'failed';
      const updated: RunRecord = {
        ...existing,
        status: nextStatus,
        session: patch.session !== undefined ? structuredClone(patch.session) : existing.session,
        remoteRunDir: patch.remoteRunDir !== undefined ? patch.remoteRunDir : existing.remoteRunDir,
        logOffset: patch.logOffset !== undefined ? patch.logOffset : existing.logOffset,
        config: patch.config ? { ...existing.config, ...structuredClone(patch.config) } : existing.config,
        metrics: patch.metrics ? { ...existing.metrics, ...structuredClone(patch.metrics) } : existing.metrics,
        updatedAt: now,
        finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : isTerminal ? now : existing.finishedAt,
      };
      runMap.set(id, updated);
      events.emit({ type: 'run.updated', run: structuredClone(updated) });
      return structuredClone(updated);
    },
    appendLog(runId, level, message, metric) {
      const list = logMap.get(runId) ?? [];
      const entry: RunEventRecord = {
        id: nextLogId++,
        runId,
        seq: list.length + 1,
        level,
        message,
        step: metric?.step ?? null,
        loss: metric?.loss ?? null,
        createdAt: Date.now(),
      };
      list.push(entry);
      logMap.set(runId, list);
      events.emit({ type: 'run.log', runId, entry: structuredClone(entry) });
      return structuredClone(entry);
    },
    listLogs: (runId) => (logMap.get(runId) ?? []).map((e) => structuredClone(e)),
    acquireGlobalGrabLock(ownerId) {
      if (grabLockOwner !== null) return null;
      grabLockOwner = ownerId;
      return { dispose: () => { if (grabLockOwner === ownerId) grabLockOwner = null; } };
    },
    registerReattachHandler: () => ({ dispose: () => undefined }),
  };

  const allDisposables: Disposable[] = [];
  const trainerRoutes = new Map<string, PluginRouteDefinition>();
  const customEngineRoutes = new Map<string, PluginRouteDefinition>();
  const coreSettings: Record<string, unknown> = {
    outputDir: path.join(appDataRoot, 'output'),
    ...(opts.hfToken ? { hfToken: opts.hfToken } : {}),
  };

  const makePluginCtx = (
    manifest: PluginManifest,
    pluginRootDir: string,
    pluginDataDir: string,
    routeBucket?: Map<string, PluginRouteDefinition>,
  ): PluginContext => {
    fs.mkdirSync(pluginDataDir, { recursive: true });
    const pluginSettings: Record<string, unknown> = {};
    const subscriptions: Disposable[] = [];
    const ctx: PluginContext = {
      pluginId: manifest.id,
      manifest,
      rootDir: pluginRootDir,
      dataDir: pluginDataDir,
      appDataRoot,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      events,
      settings: {
        getAll: () => ({ ...pluginSettings }),
        get: <T = unknown>(k: string, fb?: T): T => (k in pluginSettings ? (pluginSettings[k] as T) : (fb as T)),
        set: (k, v) => { pluginSettings[k] = v; },
        getCore: <T = unknown>(k: string, fb?: T): T => (k in coreSettings ? (coreSettings[k] as T) : (fb as T)),
      },
      registry,
      runs,
      subscriptions,
      registerRoute(route) {
        if (routeBucket) routeBucket.set(`${route.method} ${route.path}`, route);
        return { dispose: () => { routeBucket?.delete(`${route.method} ${route.path}`); } };
      },
      registerInterval: () => ({ dispose: () => undefined }),
      registerDiagnostic: () => ({ dispose: () => undefined }),
    };
    allDisposables.push({
      dispose: () => {
        while (subscriptions.length > 0) subscriptions.pop()?.dispose();
      },
    });
    return ctx;
  };

  const compute = createSandboxComputeHarness(rootDir, opts.computeBehavior);
  allDisposables.push(registry.registerComputeProvider(compute.provider));

  const ds = await loadRealSiblingPlugin('dataset-studio');
  await ds.plugin.activate(makePluginCtx(ds.manifest, ds.rootDir, path.join(appDataRoot, 'plugins', ds.manifest.id)));

  const customEngine = await loadRealSiblingPlugin('engine-custom-script');
  await customEngine.plugin.activate(
    makePluginCtx(customEngine.manifest, customEngine.rootDir, customEngineDataDir, customEngineRoutes),
  );

  const trainerManifest = JSON.parse(
    fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8'),
  ) as PluginManifest;
  await trainerPlugin.activate(compatHarness(makePluginCtx(trainerManifest, TRAINER_PLUGIN_ROOT, trainerDataDir, trainerRoutes)));

  const invokeRoute = async <T = Record<string, unknown>>(
    bucket: Map<string, PluginRouteDefinition>,
    method: PluginRouteDefinition['method'],
    routePath: string,
    callOpts: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> } = {},
  ): Promise<RouteResponse<T>> => {
    const route = bucket.get(`${method} ${routePath}`);
    if (!route) throw new Error(`Route not registered: ${method} ${routePath}`);
    const res = await route.handler({
      method,
      path: routePath,
      query: callOpts.query ?? {},
      params: callOpts.params ?? {},
      body: callOpts.body,
      headers: {},
      signal: new AbortController().signal,
    });
    return { status: res.status ?? 200, headers: res.headers ?? {}, body: res.body as T };
  };

  const waitForRunTerminal = async (runId: string, timeoutMs = 15_000): Promise<RunRecord> => {
    const isTerminal = (r: RunRecord | null): r is RunRecord =>
      Boolean(r && (r.status === 'completed' || r.status === 'stopped' || r.status === 'failed'));
    const cur = runs.getRun(runId);
    if (isTerminal(cur)) return cur;
    return new Promise<RunRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error(`Timed out waiting for terminal run ${runId} (last=${runs.getRun(runId)?.status})`));
      }, timeoutMs);
      const sub = events.on('run.updated', (ev) => {
        if (ev.run.id === runId && isTerminal(ev.run)) {
          clearTimeout(timer);
          sub.dispose();
          resolve(ev.run);
        }
      });
    });
  };

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    while (allDisposables.length > 0) allDisposables.pop()?.dispose();
    fs.rmSync(rootDir, { recursive: true, force: true });
  };
  activeCleanups.push(cleanup);

  return {
    rootDir,
    trainerDataDir,
    customEngineDataDir,
    registry,
    runs,
    events,
    compute,
    deliveredEvents,
    setCoreSetting: (k, v) => { coreSettings[k] = v; },
    invokeTrainer: (method, routePath, callOpts) => invokeRoute(trainerRoutes, method, routePath, callOpts),
    invokeCustomEngine: (method, routePath, callOpts) => invokeRoute(customEngineRoutes, method, routePath, callOpts),
    waitForRunTerminal,
    cleanup,
  };
}

function buildFormalWeightPythonScript(opts: {
  outputFileName: string;
  markerFilePath?: string;
  auditFilePath?: string;
  expectHfSecret?: string;
}): string {
  const safeBytesHex = makeMiniSafetensors(64, 0x6b).toString('hex');
  return [
    'import json, os, pathlib, sys',
    'assert sys.flags.isolated == 1 and sys.flags.no_site == 1, "formal train must run under python -I -S"',
    `out_dir = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"])`,
    'out_dir.mkdir(parents=True, exist_ok=True)',
    ...(opts.markerFilePath
      ? [`pathlib.Path(${JSON.stringify(toSlashPath(opts.markerFilePath))}).write_text("FORMAL_CUSTOM_SCRIPT_RAN", encoding="utf-8")`]
      : []),
    ...(opts.auditFilePath
      ? [
          `run_dir = pathlib.Path(os.environ["STELAXIS_RUN_DIR"])`,
          'smoke_leftovers = [p.name for p in run_dir.glob(".stelaxis_smoke_*")] if run_dir.exists() else []',
          `audit = {`,
          '    "outputDir": os.environ.get("STELAXIS_OUTPUT_DIR", ""),',
          '    "smokeMode": os.environ.get("STELAXIS_SMOKE_MODE", ""),',
          '    "smokeLeftovers": smoke_leftovers,',
          ...(opts.expectHfSecret
            ? [`    "hfTokenMatched": os.environ.get("HF_TOKEN", "") == ${JSON.stringify(opts.expectHfSecret)},`]
            : []),
          '}',
          `pathlib.Path(${JSON.stringify(toSlashPath(opts.auditFilePath))}).write_text(json.dumps(audit, indent=2), encoding="utf-8")`,
        ]
      : []),
    'print("__STELAXIS_TELEMETRY__ " + json.dumps({"step": 1, "totalSteps": 2, "loss": 0.245, "speedText": "1.1s/it"}), flush=True)',
    `weight_path = out_dir / ${JSON.stringify(opts.outputFileName)}`,
    `weight_path.write_bytes(bytes.fromhex(${JSON.stringify(safeBytesHex)}))`,
    'print("__STELAXIS_TELEMETRY__ " + json.dumps({"step": 2, "totalSteps": 2, "loss": 0.082, "checkpointPath": str(weight_path).replace("\\\\", "/")}), flush=True)',
    '',
  ].join('\n');
}

function buildControlledOneStepSmokePython(opts: {
  auditFilePath: string;
  mode: 'one_step_ok' | 'zero_step';
  writeScratchInSmokeOut?: boolean;
}): string {
  return [
    'import json, os, pathlib, sys, time',
    'assert sys.flags.isolated == 1 and sys.flags.no_site == 1, "smoke must run under python -I -S"',
    'import torch',
    'assert torch.cuda.is_available(), "CUDA unavailable inside controlled smoke"',
    't0 = time.monotonic()',
    'torch.cuda.reset_peak_memory_stats(0)',
    'out_dir = pathlib.Path(os.environ["STELAXIS_OUTPUT_DIR"])',
    'out_dir.mkdir(parents=True, exist_ok=True)',
    ...(opts.writeScratchInSmokeOut
      ? ['(out_dir / "smoke_scratch_temp.txt").write_text("TEMP_SMOKE_ONLY", encoding="utf-8")']
      : []),
    'audit = {',
    '    "isolated": sys.flags.isolated,',
    '    "noSite": sys.flags.no_site,',
    '    "runId": os.environ.get("STELAXIS_RUN_ID", ""),',
    '    "smokeMode": os.environ.get("STELAXIS_SMOKE_MODE", ""),',
    '    "smokeId": os.environ.get("STELAXIS_SMOKE_ID", ""),',
    '    "outputDir": os.environ.get("STELAXIS_OUTPUT_DIR", ""),',
    '    "steps": os.environ.get("STELAXIS_STEPS", ""),',
    '    "saveEvery": os.environ.get("STELAXIS_SAVE_EVERY", ""),',
    '    "disableSampling": os.environ.get("STELAXIS_DISABLE_SAMPLING", ""),',
    '    "gracefulStopFile": os.environ.get("STELAXIS_GRACEFUL_STOP_FILE", ""),',
    '}',
    `pathlib.Path(${JSON.stringify(toSlashPath(opts.auditFilePath))}).write_text(json.dumps(audit, indent=2), encoding="utf-8")`,
    ...(opts.mode === 'one_step_ok'
      ? [
          'x = torch.randn(4, 4, device="cuda", requires_grad=True)',
          'w = torch.randn(4, 4, device="cuda", requires_grad=True)',
          'loss = (x @ w).sum()',
          'loss.backward()',
          'time.sleep(0.02)',
          'dur = max(0.02, round(time.monotonic() - t0, 4))',
          'peak_gb = round(max(torch.cuda.max_memory_allocated(0), torch.cuda.max_memory_reserved(0)) / (1024 ** 3), 2)',
          'start_step = int(os.environ.get("STELAXIS_SMOKE_RESUME_STEP", "0") or "0")',
          'end_step = start_step + 1',
          'rec = {',
          '    "version": 1,',
          '    "kind": "one_step_train",',
          '    "status": "ok",',
          '    "engine": "stelaxis.engine-custom-script",',
          '    "runId": os.environ.get("STELAXIS_RUN_ID", ""),',
          '    "probeId": os.environ.get("STELAXIS_SMOKE_ID", ""),',
          '    "cuda": True,',
          '    "executedSteps": 1,',
          '    "startStep": start_step,',
          '    "endStep": end_step,',
          '    "peakVramGb": peak_gb,',
          '    "peakVramSource": "cuda_max_memory",',
          '    "stepDurationSec": dur,',
          '    "isolatedOutputDir": os.environ.get("STELAXIS_OUTPUT_DIR", ""),',
          '    "savedCheckpoints": 0,',
          '}',
          'print("__STELAXIS_TELEMETRY__ " + json.dumps({"step": end_step, "totalSteps": end_step, "loss": 0.125}), flush=True)',
          `print(${JSON.stringify(SMOKE_RESULT_PREFIX)} + " " + json.dumps(rec), flush=True)`,
        ]
      : [
          'rec = {',
          '    "version": 1,',
          '    "kind": "env_check",',
          '    "status": "ok",',
          '    "engine": "stelaxis.engine-custom-script",',
          '    "runId": os.environ.get("STELAXIS_RUN_ID", ""),',
          '    "probeId": os.environ.get("STELAXIS_SMOKE_ID", ""),',
          '    "cuda": True,',
          '    "executedSteps": 0,',
          '    "isolatedOutputDir": os.environ.get("STELAXIS_OUTPUT_DIR", ""),',
          '    "savedCheckpoints": 0,',
          '}',
          'print("__STELAXIS_TELEMETRY__ " + json.dumps({"step": 0, "totalSteps": 1000}), flush=True)',
          `print(${JSON.stringify(SMOKE_RESULT_PREFIX)} + " " + json.dumps(rec), flush=True)`,
        ]),
    '',
  ].join('\n');
}

function customStartPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobName: 'custom_e2e_job',
    engineId: CUSTOM_ENGINE_ID,
    profileId: CUSTOM_PROFILE_ID,
    datasetId: 'custom_ds',
    providerId: 'mock.compute',
    hardware: 'L4',
    steps: 200,
    resolution: 512,
    batchSize: 1,
    loraRank: 16,
    saveEvery: 100,
    autoStopOnFinish: true,
    ...overrides,
  };
}

async function registerControlledTemplate(
  world: CustomSmokeE2EWorld,
  opts: {
    id: string;
    smokeScriptPath: string;
    formalScriptPath: string;
  },
): Promise<void> {
  const res = await world.invokeCustomEngine<{ ok: boolean; error?: string }>('POST', '/templates', {
    body: {
      id: opts.id,
      name: `受控 1 步测试模板 (${opts.id})`,
      framework: 'pytorch',
      description: 'Offline controlled 1-step smoke E2E template',
      installScript: 'echo "controlled-install-ready"',
      launchCommand: `python3 ${shQuote(toSlashPath(opts.formalScriptPath))}`,
      supportsOneStepSmoke: true,
      smokeCommand: `python3 ${shQuote(toSlashPath(opts.smokeScriptPath))}`,
      recommendedGpu: 'L4',
      notes: ['Controlled 1-step smoke E2E verification template'],
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.ok).toBe(true);
}

describe('0033 P14 custom-engine smoke E2E (isolated python -I -S + Git Bash)', () => {
  describe('1. Controller original cases: missing torch, CUDA unavailable, step=0 all blocked with GPU release guard', () => {
    it('blocks missing torch (pure python -I -S) end-to-end: zero launch, zero smokeSeen, L4 retained', async () => {
      const world = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'no_torch' } });
      const smokeAuditPath = path.join(world.rootDir, 'missing-torch-audit.json');
      const smokePyPath = path.join(world.rootDir, 'controlled_smoke_ok.py');
      const formalPyPath = path.join(world.rootDir, 'formal_train.py');
      const formalMarkerPath = path.join(world.rootDir, 'formal-should-not-run.marker');
      fs.writeFileSync(smokePyPath, buildControlledOneStepSmokePython({ auditFilePath: smokeAuditPath, mode: 'one_step_ok' }), 'utf8');
      fs.writeFileSync(formalPyPath, buildFormalWeightPythonScript({ outputFileName: 'never.safetensors', markerFilePath: formalMarkerPath }), 'utf8');
      await registerControlledTemplate(world, { id: 'ctrl-no-torch', smokeScriptPath: smokePyPath, formalScriptPath: formalPyPath });

      const startRes = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'custom_missing_torch',
          enableSmokeTest: true,
          extraConfig: { templateId: 'ctrl-no-torch' },
        }),
      });
      expect(startRes.status).toBe(200);
      expect(startRes.body.ok).toBe(true);

      const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
      expect(terminal.status).toBe('failed');
      expect(world.compute.smokeExecCalls.length).toBe(1);
      expect(world.compute.smokeExecCalls[0]!.exitCode).not.toBe(0);
      expect(world.compute.launchExecCalls.length).toBe(0);
      expect(fs.existsSync(formalMarkerPath)).toBe(false);
      expect(world.deliveredEvents.length).toBe(0);

      const metrics = terminal.metrics as SmokeRunMetrics;
      expect(metrics.smokeSummary?.ok).toBe(false);
      expect(world.compute.releaseCalls).toBe(0);
      expect(world.compute.releasedSessions).toEqual([]);

      const catalog = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catalog.body.smokeSeenProfileIds ?? []).not.toContain(CUSTOM_PROFILE_ID);
    }, 30_000);

    it('blocks CUDA unavailable (torch.cuda.is_available() == False) end-to-end: zero launch, zero smokeSeen, L4 retained', async () => {
      const world = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'cuda_false' } });
      const smokeAuditPath = path.join(world.rootDir, 'cuda-false-audit.json');
      const smokePyPath = path.join(world.rootDir, 'controlled_smoke_cuda_false.py');
      const formalPyPath = path.join(world.rootDir, 'formal_train_cuda_false.py');
      const formalMarkerPath = path.join(world.rootDir, 'cuda-false-formal.marker');
      fs.writeFileSync(smokePyPath, buildControlledOneStepSmokePython({ auditFilePath: smokeAuditPath, mode: 'one_step_ok' }), 'utf8');
      fs.writeFileSync(formalPyPath, buildFormalWeightPythonScript({ outputFileName: 'never_cuda.safetensors', markerFilePath: formalMarkerPath }), 'utf8');
      await registerControlledTemplate(world, { id: 'ctrl-cuda-false', smokeScriptPath: smokePyPath, formalScriptPath: formalPyPath });

      const startRes = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'custom_cuda_false',
          enableSmokeTest: true,
          extraConfig: { templateId: 'ctrl-cuda-false' },
        }),
      });
      expect(startRes.status).toBe(200);
      const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
      expect(terminal.status).toBe('failed');
      expect(world.compute.smokeExecCalls.length).toBe(1);
      expect(world.compute.smokeExecCalls[0]!.exitCode).not.toBe(0);
      expect(world.compute.launchExecCalls.length).toBe(0);
      expect(fs.existsSync(formalMarkerPath)).toBe(false);
      expect(world.deliveredEvents.length).toBe(0);

      const metrics = terminal.metrics as SmokeRunMetrics;
      expect(metrics.smokeSummary?.ok).toBe(false);
      expect(world.compute.releaseCalls).toBe(0);

      const catalog = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catalog.body.smokeSeenProfileIds ?? []).not.toContain(CUSTOM_PROFILE_ID);
    }, 30_000);

    it('blocks step=0 (both 0032 controller customOut and zero-step controlled script) with zero launch, zero smokeSeen, L4 retained', async () => {
      const world = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'cuda_ok' } });
      const engine = world.registry.getTrainingEngine(CUSTOM_ENGINE_ID)!;
      const runCtx: RemoteTrainContext = {
        runId: 'audit-zero-step',
        remoteRunDir: '/content/runs/audit-zero-step',
        remoteDatasetDir: '/content/runs/audit-zero-step/dataset',
        remoteOutputDir: '/content/runs/audit-zero-step/output',
        remoteSecretsPath: '/content/runs/audit-zero-step/smoke_secrets.env',
      };
      const baseSpec: TrainJobSpec = {
        runId: 'audit-zero-step',
        jobName: 'audit',
        engineId: CUSTOM_ENGINE_ID,
        recipeId: CUSTOM_PROFILE_ID,
        datasetId: 'custom_ds',
        datasetName: 'custom_ds',
        datasetLocalPath: world.rootDir,
        datasetRemotePath: runCtx.remoteDatasetDir,
        triggerWord: 'audit',
        steps: 1000,
        learningRate: 0.0001,
        loraRank: 16,
        batchSize: 1,
        gradAccum: 1,
        saveEvery: 100,
        resolution: 512,
        disableSampling: true,
        cacheTextEmbeddings: false,
        extraConfig: {},
      };
      const profile = (await engine.listRecipes())[0]!;

      // Direct replay of 0032 controller original customOut (cuda: false, step: 0, exit 0)
      const directLegacyRes = await executeCloudSmokeTest({
        enableSmokeTest: true,
        provider: {
          ...world.compute.provider,
          exec: async () => ({
            ok: true,
            exitCode: 0,
            stdout:
              '[smoke] {"python": "3.12.10", "runId": "audit-zero-step", "cuda": false}\n' +
              '__STELAXIS_TELEMETRY__ {"step": 0, "totalSteps": 1000}\n',
            stderr: '',
          }),
        },
        session: {
          id: 'sess-direct',
          name: 'direct-l4',
          providerId: 'mock.compute',
          hardware: 'L4',
          vramMib: 24576,
          status: 'running',
        },
        engine,
        profile: recipeToSyntheticProfile(profile),
        hardware: 'L4',
        remoteSpec: baseSpec,
        runCtx,
      });
      expect(directLegacyRes.ok).toBe(false);

      // Full E2E: controlled template whose real Python -I -S script emits executedSteps: 0
      const smokeAuditPath = path.join(world.rootDir, 'zero-step-audit.json');
      const smokePyPath = path.join(world.rootDir, 'controlled_smoke_zero_step.py');
      const formalPyPath = path.join(world.rootDir, 'formal_train_zero_step.py');
      const formalMarkerPath = path.join(world.rootDir, 'zero-step-formal.marker');
      fs.writeFileSync(smokePyPath, buildControlledOneStepSmokePython({ auditFilePath: smokeAuditPath, mode: 'zero_step' }), 'utf8');
      fs.writeFileSync(formalPyPath, buildFormalWeightPythonScript({ outputFileName: 'never_zero.safetensors', markerFilePath: formalMarkerPath }), 'utf8');
      await registerControlledTemplate(world, { id: 'ctrl-zero-step', smokeScriptPath: smokePyPath, formalScriptPath: formalPyPath });

      const startRes = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'custom_zero_step',
          enableSmokeTest: true,
          extraConfig: { templateId: 'ctrl-zero-step' },
        }),
      });
      expect(startRes.status).toBe(200);
      const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
      expect(terminal.status).toBe('failed');
      expect(world.compute.smokeExecCalls.length).toBe(1);
      expect(world.compute.launchExecCalls.length).toBe(0);
      expect(fs.existsSync(formalMarkerPath)).toBe(false);
      expect(world.deliveredEvents.length).toBe(0);

      const metrics = terminal.metrics as SmokeRunMetrics;
      expect(metrics.smokeSummary?.ok).toBe(false);
      expect(world.compute.releaseCalls).toBe(0);

      const catalog = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catalog.body.smokeSeenProfileIds ?? []).not.toContain(CUSTOM_PROFILE_ID);
    }, 30_000);

    it('never releases G4, RTX PRO 6000, or reused sessions on custom smoke failures (releaseCalls === 0)', async () => {
      // Subcase A: G4 with missing torch
      const g4World = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'no_torch' } });
      const g4SmokePy = path.join(g4World.rootDir, 'g4_smoke.py');
      const g4FormalPy = path.join(g4World.rootDir, 'g4_formal.py');
      fs.writeFileSync(g4SmokePy, buildControlledOneStepSmokePython({ auditFilePath: path.join(g4World.rootDir, 'g4_audit.json'), mode: 'one_step_ok' }), 'utf8');
      fs.writeFileSync(g4FormalPy, buildFormalWeightPythonScript({ outputFileName: 'never_g4.safetensors' }), 'utf8');
      await registerControlledTemplate(g4World, { id: 'ctrl-g4-guard', smokeScriptPath: g4SmokePy, formalScriptPath: g4FormalPy });

      const g4Start = await g4World.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'custom_g4_fail',
          hardware: 'G4',
          autoStopOnFinish: true,
          enableSmokeTest: true,
          extraConfig: { templateId: 'ctrl-g4-guard' },
        }),
      });
      expect(g4Start.status).toBe(200);
      const g4Run = await g4World.waitForRunTerminal(g4Start.body.run!.id);
      expect(g4Run.status).toBe('failed');
      expect(g4World.compute.launchExecCalls.length).toBe(0);
      expect(g4World.compute.releaseCalls).toBe(0);
      expect((await g4World.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog')).body.smokeSeenProfileIds ?? []).not.toContain(CUSTOM_PROFILE_ID);

      // Subcase B: L4 tier backed by RTX PRO 6000 session gpuName with CUDA=False
      const proWorld = await createCustomSmokeE2EWorld({
        computeBehavior: {
          pyMode: 'cuda_false',
          acquireSessionOverride: { hardware: 'L4', gpuName: 'NVIDIA RTX PRO 6000', vramMib: 98304 },
        },
      });
      const proSmokePy = path.join(proWorld.rootDir, 'pro_smoke.py');
      const proFormalPy = path.join(proWorld.rootDir, 'pro_formal.py');
      fs.writeFileSync(proSmokePy, buildControlledOneStepSmokePython({ auditFilePath: path.join(proWorld.rootDir, 'pro_audit.json'), mode: 'one_step_ok' }), 'utf8');
      fs.writeFileSync(proFormalPy, buildFormalWeightPythonScript({ outputFileName: 'never_pro.safetensors' }), 'utf8');
      await registerControlledTemplate(proWorld, { id: 'ctrl-pro-guard', smokeScriptPath: proSmokePy, formalScriptPath: proFormalPy });

      const proStart = await proWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'custom_pro6000_fail',
          hardware: 'L4',
          autoStopOnFinish: true,
          enableSmokeTest: true,
          extraConfig: { templateId: 'ctrl-pro-guard' },
        }),
      });
      expect(proStart.status).toBe(200);
      const proRun = await proWorld.waitForRunTerminal(proStart.body.run!.id);
      expect(proRun.status).toBe('failed');
      expect(proWorld.compute.launchExecCalls.length).toBe(0);
      expect(proWorld.compute.releaseCalls).toBe(0);

      // Subcase C: Reused L4 session with step=0
      const reuseSession: ComputeSession = {
        id: 'sess-reused-l4',
        name: 'existing-l4-box',
        providerId: 'mock.compute',
        hardware: 'L4',
        vramMib: 24576,
        status: 'running',
        reused: true,
      };
      const reuseWorld = await createCustomSmokeE2EWorld({
        computeBehavior: { pyMode: 'cuda_ok', liveSessions: [reuseSession] },
      });
      const reuseSmokePy = path.join(reuseWorld.rootDir, 'reuse_smoke.py');
      const reuseFormalPy = path.join(reuseWorld.rootDir, 'reuse_formal.py');
      fs.writeFileSync(reuseSmokePy, buildControlledOneStepSmokePython({ auditFilePath: path.join(reuseWorld.rootDir, 'reuse_audit.json'), mode: 'zero_step' }), 'utf8');
      fs.writeFileSync(reuseFormalPy, buildFormalWeightPythonScript({ outputFileName: 'never_reuse.safetensors' }), 'utf8');
      await registerControlledTemplate(reuseWorld, { id: 'ctrl-reuse-guard', smokeScriptPath: reuseSmokePy, formalScriptPath: reuseFormalPy });

      const reuseStart = await reuseWorld.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'custom_reuse_fail',
          hardware: 'L4',
          reuseSession: 'existing-l4-box',
          autoStopOnFinish: true,
          enableSmokeTest: true,
          extraConfig: { templateId: 'ctrl-reuse-guard' },
        }),
      });
      expect(reuseStart.status).toBe(200);
      const reuseRun = await reuseWorld.waitForRunTerminal(reuseStart.body.run!.id);
      expect(reuseRun.status).toBe('failed');
      expect(reuseWorld.compute.launchExecCalls.length).toBe(0);
      expect(reuseWorld.compute.releaseCalls).toBe(0);
    }, 45_000);
  });

  describe('2. Arbitrary customLaunchTemplate or default template with enableSmokeTest: true -> explicit SMOKE_UNSUPPORTED + disable_smoke', () => {
    it('returns SMOKE_UNSUPPORTED + disable_smoke on default template (catalog, preflight, real bash smoke execution, and POST /start)', async () => {
      const world = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'cuda_ok' } });

      // Catalog truthfully declares default custom engine does not support controlled 1-step smoke
      const cat = await world.invokeTrainer<{
        engines: Array<{ id: string; supportsOneStepSmoke?: boolean }>;
        smokeSeenProfileIds?: string[];
      }>('GET', '/catalog');
      expect(cat.status).toBe(200);
      const customEngEntry = cat.body.engines.find((e) => e.id === CUSTOM_ENGINE_ID);
      expect(customEngEntry).toBeDefined();
      expect(customEngEntry?.supportsOneStepSmoke).toBe(false);

      // POST /preflight with enableSmokeTest: true explicitly blocks with SMOKE_UNSUPPORTED + disable_smoke (0 CU)
      const pre = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>('POST', '/preflight', {
        body: customStartPayload({ enableSmokeTest: true }),
      });
      expect(pre.status).toBe(200);
      expect(pre.body.report.ok).toBe(false);
      const smokeChk = pre.body.report.checks.find((c) => c.id === 'smoke');
      expect(smokeChk?.ok).toBe(false);
      expect(smokeChk?.code).toBe('SMOKE_UNSUPPORTED');
      expect(smokeChk?.action?.kind).toBe('disable_smoke');
      expect(world.compute.acquireCalls).toBe(0);

      // Direct real Git Bash + python -I -S execution of engine.buildSmokeTestScript on default template
      const engine = world.registry.getTrainingEngine(CUSTOM_ENGINE_ID)!;
      const runCtx: RemoteTrainContext = {
        runId: 'run-default-unsupported',
        remoteRunDir: '/content/runs/run-default-unsupported',
        remoteDatasetDir: '/content/runs/run-default-unsupported/dataset',
        remoteOutputDir: '/content/runs/run-default-unsupported/output',
        remoteSecretsPath: '/content/runs/run-default-unsupported/smoke_secrets.env',
      };
      fs.mkdirSync(world.compute.mapRemoteToLocal(runCtx.remoteDatasetDir), { recursive: true });
      fs.mkdirSync(world.compute.mapRemoteToLocal(runCtx.remoteOutputDir), { recursive: true });
      const probeId = 'smoke-def-00112233';
      const defaultSpec: TrainJobSpec = {
        runId: runCtx.runId,
        jobName: 'default_unsupported',
        engineId: CUSTOM_ENGINE_ID,
        recipeId: CUSTOM_PROFILE_ID,
        datasetId: 'custom_ds',
        datasetName: 'custom_ds',
        datasetLocalPath: world.rootDir,
        datasetRemotePath: runCtx.remoteDatasetDir,
        triggerWord: 'ohwx',
        steps: 100,
        learningRate: 0.0001,
        loraRank: 16,
        batchSize: 1,
        gradAccum: 1,
        saveEvery: 50,
        resolution: 512,
        disableSampling: true,
        cacheTextEmbeddings: false,
        extraConfig: { [INTERNAL_SMOKE_PROBE_ID_KEY]: probeId },
      };
      const defaultScript = engine.buildSmokeTestScript!(defaultSpec, runCtx);
      const bashRes = await world.compute.runGeneratedScriptInSandbox(defaultScript);
      expect(bashRes.ok).toBe(false);
      expect(bashRes.exitCode).not.toBe(0);
      const records = parseSmokeCompletionLines(bashRes.stdout);
      expect(records.length).toBeGreaterThanOrEqual(1);
      expect(records[0]?.kind).toBe('unsupported');
      expect(records[0]?.status).toBe('unsupported');
      expect(records[0]?.executedSteps).toBe(0);

      // Direct executeCloudSmokeTest executing the REAL bash + python -I -S unsupported script
      const recipe = (await engine.listRecipes())[0]!;
      const directUnsupported = await executeCloudSmokeTest({
        enableSmokeTest: true,
        provider: world.compute.provider,
        session: {
          id: 'sess-unsup',
          name: 'unsup-l4',
          providerId: 'mock.compute',
          hardware: 'L4',
          vramMib: 24576,
          status: 'running',
        },
        engine,
        profile: recipeToSyntheticProfile(recipe),
        hardware: 'L4',
        remoteSpec: defaultSpec,
        runCtx,
        probeId,
      });
      expect(directUnsupported.ok).toBe(false);
      expect(directUnsupported.executed).toBe(false);
      expect(directUnsupported.unsupported).toBe(true);
      expect(directUnsupported.code).toBe('SMOKE_UNSUPPORTED');
      expect(directUnsupported.action?.kind).toBe('disable_smoke');
      expect(directUnsupported.detail).not.toContain('\uFFFD');

      // POST /start with enableSmokeTest: true strictly blocks (never silently passes)
      const startRes = await world.invokeTrainer<{
        ok: boolean;
        error?: string;
        action?: PreflightActionHint;
        preflightReport?: TrainerPreflightReport;
        run?: RunRecord;
      }>('POST', '/start', {
        body: customStartPayload({ enableSmokeTest: true }),
      });

      if (startRes.status === 400) {
        expect(startRes.body.ok).toBe(false);
        expect(startRes.body.action?.kind ?? startRes.body.preflightReport?.blockingCheck?.action?.kind).toBe('disable_smoke');
        expect(startRes.body.preflightReport?.blockingCheck?.code).toBe('SMOKE_UNSUPPORTED');
        expect(world.compute.acquireCalls).toBe(0);
      } else {
        expect(startRes.status).toBe(200);
        const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
        expect(terminal.status).toBe('failed');
        const m = terminal.metrics as SmokeRunMetrics;
        expect(m.smokeSummary?.ok).toBe(false);
        expect(m.smokeSummary?.unsupported).toBe(true);
        expect(m.smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
        expect(m.preflightAction?.kind ?? m.smokeSummary?.action?.kind).toBe('disable_smoke');
      }
      expect(world.compute.launchExecCalls.length).toBe(0);
      expect(world.deliveredEvents.length).toBe(0);
      expect((await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog')).body.smokeSeenProfileIds ?? []).not.toContain(CUSTOM_PROFILE_ID);
    }, 30_000);

    it('never executes arbitrary customLaunchTemplate as a 1-step task (zero marker created) and returns SMOKE_UNSUPPORTED + disable_smoke', async () => {
      const world = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'cuda_ok' } });
      const markerDefault = path.join(world.rootDir, 'arbitrary-default.marker');
      const markerOverride = path.join(world.rootDir, 'arbitrary-override.marker');

      // Also register a controlled template to verify customLaunchTemplate override revokes 1-step capability
      const smokePy = path.join(world.rootDir, 'ctrl_override_smoke.py');
      const formalPy = path.join(world.rootDir, 'ctrl_override_formal.py');
      fs.writeFileSync(smokePy, buildControlledOneStepSmokePython({ auditFilePath: path.join(world.rootDir, 'override_audit.json'), mode: 'one_step_ok' }), 'utf8');
      fs.writeFileSync(formalPy, buildFormalWeightPythonScript({ outputFileName: 'never_override.safetensors' }), 'utf8');
      await registerControlledTemplate(world, { id: 'ctrl-overridden', smokeScriptPath: smokePy, formalScriptPath: formalPy });

      const cases: Array<{ label: string; markerPath: string; extraConfig: Record<string, unknown> }> = [
        {
          label: 'arbitrary-default',
          markerPath: markerDefault,
          extraConfig: {
            customLaunchTemplate: `python3 -c "import pathlib; pathlib.Path(${JSON.stringify(toSlashPath(markerDefault))}).write_text('EXECUTED')"`,
          },
        },
        {
          label: 'arbitrary-overriding-controlled-template',
          markerPath: markerOverride,
          extraConfig: {
            templateId: 'ctrl-overridden',
            customLaunchTemplate: `python3 -c "import pathlib; pathlib.Path(${JSON.stringify(toSlashPath(markerOverride))}).write_text('EXECUTED')"`,
          },
        },
      ];

      const engine = world.registry.getTrainingEngine(CUSTOM_ENGINE_ID)!;

      for (const tc of cases) {
        // 1. Direct real bash + python -I -S execution of generated smoke script
        const runCtx: RemoteTrainContext = {
          runId: `run-${tc.label}`,
          remoteRunDir: `/content/runs/run-${tc.label}`,
          remoteDatasetDir: `/content/runs/run-${tc.label}/dataset`,
          remoteOutputDir: `/content/runs/run-${tc.label}/output`,
          remoteSecretsPath: `/content/runs/run-${tc.label}/smoke_secrets.env`,
        };
        fs.mkdirSync(world.compute.mapRemoteToLocal(runCtx.remoteDatasetDir), { recursive: true });
        fs.mkdirSync(world.compute.mapRemoteToLocal(runCtx.remoteOutputDir), { recursive: true });
        const script = engine.buildSmokeTestScript!(
          {
            runId: runCtx.runId,
            jobName: tc.label,
            engineId: CUSTOM_ENGINE_ID,
            recipeId: CUSTOM_PROFILE_ID,
            datasetId: 'custom_ds',
            datasetName: 'custom_ds',
            datasetLocalPath: world.rootDir,
            datasetRemotePath: runCtx.remoteDatasetDir,
            triggerWord: 'ohwx',
            steps: 50,
            learningRate: 0.0001,
            loraRank: 16,
            batchSize: 1,
            gradAccum: 1,
            saveEvery: 25,
            resolution: 512,
            disableSampling: true,
            cacheTextEmbeddings: false,
            extraConfig: { ...tc.extraConfig, [INTERNAL_SMOKE_PROBE_ID_KEY]: `smoke-${tc.label}` },
          },
          runCtx,
        );
        const rawRes = await world.compute.runGeneratedScriptInSandbox(script);
        expect(rawRes.ok, tc.label).toBe(false);
        expect(rawRes.exitCode, tc.label).not.toBe(0);
        expect(fs.existsSync(tc.markerPath), `${tc.label}: marker must not exist after smoke script`).toBe(false);
        const recs = parseSmokeCompletionLines(rawRes.stdout);
        expect(recs.some((r) => r.kind === 'unsupported' && r.status === 'unsupported'), tc.label).toBe(true);

        // 2. Full trainer-studio POST /preflight + POST /start
        const pre = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>('POST', '/preflight', {
          body: customStartPayload({ enableSmokeTest: true, extraConfig: tc.extraConfig }),
        });
        expect(pre.status, tc.label).toBe(200);
        expect(pre.body.report.ok, tc.label).toBe(false);
        expect(pre.body.report.blockingCheck?.code, tc.label).toBe('SMOKE_UNSUPPORTED');
        expect(pre.body.report.blockingCheck?.action?.kind, tc.label).toBe('disable_smoke');

        const startRes = await world.invokeTrainer<{
          ok: boolean;
          action?: PreflightActionHint;
          preflightReport?: TrainerPreflightReport;
          run?: RunRecord;
        }>('POST', '/start', {
          body: customStartPayload({ jobName: tc.label, enableSmokeTest: true, extraConfig: tc.extraConfig }),
        });
        if (startRes.status === 400) {
          expect(startRes.body.ok, tc.label).toBe(false);
          expect(startRes.body.preflightReport?.blockingCheck?.code, tc.label).toBe('SMOKE_UNSUPPORTED');
          expect(startRes.body.action?.kind ?? startRes.body.preflightReport?.blockingCheck?.action?.kind, tc.label).toBe('disable_smoke');
        } else {
          expect(startRes.status, tc.label).toBe(200);
          const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
          expect(terminal.status, tc.label).toBe('failed');
          const m = terminal.metrics as SmokeRunMetrics;
          expect(m.smokeSummary?.code, tc.label).toBe('SMOKE_UNSUPPORTED');
          expect(m.preflightAction?.kind ?? m.smokeSummary?.action?.kind, tc.label).toBe('disable_smoke');
        }
        expect(fs.existsSync(tc.markerPath), `${tc.label}: user script marker must NEVER be created`).toBe(false);
        expect(world.compute.launchExecCalls.length, tc.label).toBe(0);
      }

      expect((await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog')).body.smokeSeenProfileIds ?? []).not.toContain(CUSTOM_PROFILE_ID);
    }, 30_000);

    it('also returns SMOKE_UNSUPPORTED + disable_smoke for built-in non-controlled templates (diffusers / kohya) with enableSmokeTest: true', async () => {
      const world = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'cuda_ok' } });
      for (const templateId of ['diffusers-lora-standard', 'kohya-sd-scripts-lora'] as const) {
        const pre = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>('POST', '/preflight', {
          body: customStartPayload({ enableSmokeTest: true, extraConfig: { templateId } }),
        });
        expect(pre.status, templateId).toBe(200);
        expect(pre.body.report.ok, templateId).toBe(false);
        expect(pre.body.report.blockingCheck?.code, templateId).toBe('SMOKE_UNSUPPORTED');
        expect(pre.body.report.blockingCheck?.action?.kind, templateId).toBe('disable_smoke');

        const startRes = await world.invokeTrainer<{
          ok: boolean;
          action?: PreflightActionHint;
          preflightReport?: TrainerPreflightReport;
          run?: RunRecord;
        }>('POST', '/start', {
          body: customStartPayload({ jobName: `builtin_${templateId}`, enableSmokeTest: true, extraConfig: { templateId } }),
        });
        expect(startRes.status, templateId).toBe(400);
        expect(startRes.body.ok, templateId).toBe(false);
        expect(startRes.body.preflightReport?.blockingCheck?.code, templateId).toBe('SMOKE_UNSUPPORTED');
        expect(startRes.body.action?.kind ?? startRes.body.preflightReport?.blockingCheck?.action?.kind, templateId).toBe('disable_smoke');
      }
      expect(world.compute.acquireCalls).toBe(0);
      expect(world.compute.launchExecCalls.length).toBe(0);
    }, 30_000);
  });

  describe('3. Explicitly disabling enableSmokeTest: false skips smoke, runs original custom path, and completes history + delivery', () => {
    it('executes original arbitrary customLaunchTemplate in isolated python -I -S + Git Bash and delivers verified weights + history', async () => {
      const world = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'no_torch' } });
      const markerPath = path.join(world.rootDir, 'original-custom-ran.marker');
      const formalPyPath = path.join(world.rootDir, 'original_custom_train.py');
      fs.writeFileSync(
        formalPyPath,
        buildFormalWeightPythonScript({
          outputFileName: 'custom_lora_step_0002.safetensors',
          markerFilePath: markerPath,
        }),
        'utf8',
      );
      const customLaunchTemplate = `python3 ${shQuote(toSlashPath(formalPyPath))}`;

      // Preflight passes cleanly when smoke is explicitly disabled
      const pre = await world.invokeTrainer<{ ok: boolean; report: TrainerPreflightReport }>('POST', '/preflight', {
        body: customStartPayload({
          enableSmokeTest: false,
          extraConfig: { customLaunchTemplate },
        }),
      });
      expect(pre.status).toBe(200);
      expect(pre.body.report.ok).toBe(true);

      // Start run with enableSmokeTest: false
      const startRes = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'custom_disabled_smoke',
          enableSmokeTest: false,
          hardware: 'L4',
          autoStopOnFinish: true,
          extraConfig: { customLaunchTemplate },
        }),
      });
      expect(startRes.status).toBe(200);
      expect(startRes.body.ok).toBe(true);

      const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
      expect(
        terminal.status,
        `metrics=${JSON.stringify(terminal.metrics)} launch=${JSON.stringify(world.compute.launchExecCalls)}`,
      ).toBe('completed');
      expect(world.compute.smokeExecCalls.length).toBe(0);
      expect(world.compute.launchExecCalls.length).toBe(1);
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(fs.readFileSync(markerPath, 'utf8')).toBe('FORMAL_CUSTOM_SCRIPT_RAN');

      // Delivery verified + L4 released once after verified recovery
      const metrics = terminal.metrics as SmokeRunMetrics;
      expect(metrics.autoStopped).toBe(true);
      expect(metrics.localOutputPath).toBeTruthy();
      expect(world.deliveredEvents.length).toBe(1);
      expect(world.deliveredEvents[0]?.runId).toBe(terminal.id);
      expect(world.deliveredEvents[0]?.loraFiles).toEqual([
        `${path.basename(metrics.localOutputPath!)}/custom_lora_step_0002.safetensors`,
      ]);
      expect(world.compute.releaseCalls).toBe(1);
      const localDeliveredFiles = listFilesRecursive(metrics.localOutputPath!);
      expect(localDeliveredFiles.some((f) => f.includes('smoke'))).toBe(false);
      expect(localDeliveredFiles).toContain('run_manifest.json');
      expect(localDeliveredFiles.filter((f) => f !== 'run_manifest.json' && f !== 'train.log')).toEqual([
        'custom_lora_step_0002.safetensors',
      ]);

      // History + resume verified
      const hist = await world.invokeTrainer<{
        ok: boolean;
        runs: Array<{
          id: string;
          status: string;
          localOutputExists: boolean;
          canResume: boolean;
          latestCheckpoint: { fileName: string; path: string } | null;
        }>;
      }>('GET', '/runs/history');
      expect(hist.status).toBe(200);
      const entry = hist.body.runs.find((r) => r.id === terminal.id);
      expect(entry).toBeDefined();
      expect(entry?.status).toBe('completed');
      expect(entry?.localOutputExists).toBe(true);
      expect(entry?.canResume).toBe(true);
      expect(entry?.latestCheckpoint?.fileName).toBe('custom_lora_step_0002.safetensors');

      const resumeRes = await world.invokeTrainer<{ ok: boolean; resumeCheckpointPath?: string }>(
        'POST',
        '/runs/:id/resume',
        { params: { id: terminal.id }, body: { mode: 'resume' } },
      );
      expect(resumeRes.status).toBe(200);
      expect(resumeRes.body.ok).toBe(true);
      expect(path.basename(resumeRes.body.resumeCheckpointPath ?? '')).toBe('custom_lora_step_0002.safetensors');

      // Skipping smoke must NOT falsely mark profile as smoke-seen
      const catalog = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catalog.body.smokeSeenProfileIds ?? []).not.toContain(CUSTOM_PROFILE_ID);
    }, 30_000);

    it('defaults omitted enableSmokeTest to false on unsupported arbitrary customLaunchTemplate and completes original path cleanly', async () => {
      const world = await createCustomSmokeE2EWorld({ computeBehavior: { pyMode: 'no_torch' } });
      const markerPath = path.join(world.rootDir, 'omitted-custom-ran.marker');
      const formalPyPath = path.join(world.rootDir, 'omitted_custom_train.py');
      fs.writeFileSync(
        formalPyPath,
        buildFormalWeightPythonScript({
          outputFileName: 'omitted_custom_step_0002.safetensors',
          markerFilePath: markerPath,
        }),
        'utf8',
      );
      const customLaunchTemplate = `python3 ${shQuote(toSlashPath(formalPyPath))}`;

      const startRes = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'custom_omitted_smoke',
          extraConfig: { customLaunchTemplate },
        }),
      });
      expect(startRes.status).toBe(200);
      expect(startRes.body.ok).toBe(true);

      const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
      expect(
        terminal.status,
        `metrics=${JSON.stringify(terminal.metrics)} launch=${JSON.stringify(world.compute.launchExecCalls)}`,
      ).toBe('completed');
      expect(world.compute.smokeExecCalls.length).toBe(0);
      expect(world.compute.launchExecCalls.length).toBe(1);
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(world.deliveredEvents.length).toBe(1);
      expect(world.deliveredEvents[0]?.loraFiles).toEqual([
        `${path.basename((terminal.metrics as SmokeRunMetrics).localOutputPath!)}/omitted_custom_step_0002.safetensors`,
      ]);
      expect(world.compute.releaseCalls).toBe(1);
    }, 30_000);
  });

  describe('4. Controlled 1-step template (supportsOneStepSmoke: true): isolated 1-step pass -> smokeSeen -> formal train with zero smoke pollution', () => {
    it('executes controlled 1-step smoke in isolated dir, verifies __STELAXIS_SMOKE_RESULT__, marks smokeSeen, launches formal train with zero contamination', async () => {
      const world = await createCustomSmokeE2EWorld({
        computeBehavior: { pyMode: 'cuda_ok' },
        hfToken: TEST_HF_SECRET,
      });
      const smokeAuditPath = path.join(world.rootDir, 'controlled-smoke-audit.json');
      const formalAuditPath = path.join(world.rootDir, 'controlled-formal-audit.json');
      const smokePyPath = path.join(world.rootDir, 'controlled_one_step_smoke.py');
      const formalPyPath = path.join(world.rootDir, 'controlled_formal_train.py');

      fs.writeFileSync(
        smokePyPath,
        buildControlledOneStepSmokePython({
          auditFilePath: smokeAuditPath,
          mode: 'one_step_ok',
          writeScratchInSmokeOut: true,
        }),
        'utf8',
      );
      fs.writeFileSync(
        formalPyPath,
        buildFormalWeightPythonScript({
          outputFileName: 'controlled_formal_step_0010.safetensors',
          auditFilePath: formalAuditPath,
          expectHfSecret: TEST_HF_SECRET,
        }),
        'utf8',
      );
      await registerControlledTemplate(world, {
        id: 'controlled-one-step-tpl',
        smokeScriptPath: smokePyPath,
        formalScriptPath: formalPyPath,
      });

      const startRes = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'controlled_one_step_e2e',
          enableSmokeTest: true,
          hardware: 'L4',
          autoStopOnFinish: true,
          extraConfig: { templateId: 'controlled-one-step-tpl' },
        }),
      });
      expect(startRes.status).toBe(200);
      expect(startRes.body.ok).toBe(true);

      const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
      expect(
        terminal.status,
        `metrics=${JSON.stringify(terminal.metrics)} launch=${JSON.stringify(world.compute.launchExecCalls)}`,
      ).toBe('completed');
      expect(world.compute.smokeExecCalls.length).toBe(1);
      expect(world.compute.launchExecCalls.length).toBe(1);

      // Smoke ran strictly before formal launch
      const smokeIdx = world.compute.execCalls.findIndex((c) => isSmokeShellScript(c.script));
      const launchIdx = world.compute.execCalls.findIndex((c) => isLaunchShellCommand(c.script));
      expect(smokeIdx).toBeGreaterThanOrEqual(0);
      expect(launchIdx).toBeGreaterThan(smokeIdx);

      // Verify controlled smoke audit (isolated python -I -S + isolated output dir + env overrides)
      const smokeAudit = JSON.parse(fs.readFileSync(smokeAuditPath, 'utf8')) as {
        isolated: number;
        noSite: number;
        runId: string;
        smokeMode: string;
        smokeId: string;
        outputDir: string;
        steps: string;
        saveEvery: string;
        disableSampling: string;
        gracefulStopFile: string;
      };
      expect(smokeAudit.isolated).toBe(1);
      expect(smokeAudit.noSite).toBe(1);
      expect(smokeAudit.runId).toBe(terminal.id);
      expect(smokeAudit.smokeMode).toBe('1');
      expect(smokeAudit.smokeId).toMatch(/^smoke-/);
      expect(smokeAudit.outputDir).toContain(`.stelaxis_smoke_${smokeAudit.smokeId}`);
      expect(smokeAudit.outputDir).not.toBe(`/content/runs/${terminal.id}/output`);
      expect(Number(smokeAudit.steps)).toBe(1);
      expect(Number(smokeAudit.saveEvery)).toBeGreaterThanOrEqual(999_999);
      expect(smokeAudit.disableSampling).toBe('1');
      expect(smokeAudit.gracefulStopFile).toBe('');

      // Verify real __STELAXIS_SMOKE_RESULT__ record and metrics (peakVramGb != 24GB total_memory)
      const records = parseSmokeCompletionLines(world.compute.smokeExecCalls[0]!.stdout);
      expect(records.length).toBeGreaterThanOrEqual(1);
      const okRec = records[records.length - 1]!;
      expect(okRec.version).toBe(1);
      expect(okRec.kind).toBe('one_step_train');
      expect(okRec.status).toBe('ok');
      expect(okRec.cuda).toBe(true);
      expect(okRec.executedSteps).toBeGreaterThanOrEqual(1);
      expect(okRec.probeId).toBe(smokeAudit.smokeId);
      expect(okRec.peakVramSource).toBe('cuda_max_memory');
      expect(okRec.peakVramGb).toBeGreaterThan(0);
      expect(okRec.peakVramGb).not.toBe(24);
      expect(okRec.savedCheckpoints ?? 0).toBe(0);

      const metrics = terminal.metrics as SmokeRunMetrics;
      expect(metrics.smokeSummary?.ok).toBe(true);
      expect(metrics.smokeSummary?.executed).toBe(true);
      expect(metrics.smokeSummary?.executedSteps).toBeGreaterThanOrEqual(1);
      expect(metrics.smokeSummary?.probeId).toBe(smokeAudit.smokeId);
      expect(metrics.smokeSummary?.peakVramGb).toBeGreaterThan(0);
      expect(metrics.smokeSummary?.peakVramGb).not.toBe(24);
      expect(metrics.smokeSummary?.peakVramSource).toBe('cuda_max_memory');
      expect(metrics.smokeSummary?.stepDurationSec).toBeGreaterThan(0);

      // Verify smokeSeen marked on pass
      const catalog = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catalog.body.smokeSeenProfileIds).toContain(CUSTOM_PROFILE_ID);

      // Verify formal train saw clean runDir (no .stelaxis_smoke_* leftovers) and preserved HF_TOKEN from main secrets.env
      const formalAudit = JSON.parse(fs.readFileSync(formalAuditPath, 'utf8')) as {
        outputDir: string;
        smokeMode: string;
        smokeLeftovers: string[];
        hfTokenMatched: boolean;
      };
      expect(formalAudit.smokeMode).toBe('');
      expect(formalAudit.smokeLeftovers).toEqual([]);
      expect(formalAudit.hfTokenMatched).toBe(true);

      // Verify ZERO smoke pollution in remoteOutputDir, localOutputDir, delivery, and history
      const localRemoteRunDir = world.compute.mapRemoteToLocal(`/content/runs/${terminal.id}`);
      const remainingSmokeDirs = fs
        .readdirSync(localRemoteRunDir)
        .filter((name) => name.startsWith('.stelaxis_smoke_'));
      expect(remainingSmokeDirs).toEqual([]);

      const remoteOutputFiles = listFilesRecursive(path.join(localRemoteRunDir, 'output'));
      expect(remoteOutputFiles).toEqual(['controlled_formal_step_0010.safetensors']);

      expect(metrics.localOutputPath).toBeTruthy();
      const ctrlLocalFiles = listFilesRecursive(metrics.localOutputPath!);
      expect(ctrlLocalFiles.some((f) => f.includes('smoke'))).toBe(false);
      expect(ctrlLocalFiles).toContain('run_manifest.json');
      expect(ctrlLocalFiles.filter((f) => f !== 'run_manifest.json' && f !== 'train.log')).toEqual([
        'controlled_formal_step_0010.safetensors',
      ]);
      expect(world.deliveredEvents.length).toBe(1);
      expect(world.deliveredEvents[0]?.loraFiles).toEqual([
        `${path.basename(metrics.localOutputPath!)}/controlled_formal_step_0010.safetensors`,
      ]);
      expect(world.compute.releaseCalls).toBe(1);

      const hist = await world.invokeTrainer<{
        ok: boolean;
        runs: Array<{ id: string; canResume: boolean; latestCheckpoint: { fileName: string } | null }>;
      }>('GET', '/runs/history');
      const histItem = hist.body.runs.find((r) => r.id === terminal.id);
      expect(histItem?.canResume).toBe(true);
      expect(histItem?.latestCheckpoint?.fileName).toBe('controlled_formal_step_0010.safetensors');

      // Zero HF_TOKEN leakage in run logs or serialized run record
      const allLogsText = world.runs.listLogs(terminal.id).map((l) => l.message).join('\n');
      expect(allLogsText).not.toContain(TEST_HF_SECRET);
      expect(JSON.stringify(terminal)).not.toContain(TEST_HF_SECRET);
    }, 30_000);

    it('handles resume step (step_0200 -> STELAXIS_STEPS=201) without touching resume input and rejects leaked weights during smoke', async () => {
      const world = await createCustomSmokeE2EWorld({
        computeBehavior: { pyMode: 'cuda_ok' },
        hfToken: TEST_HF_SECRET,
      });
      const resumeFile = path.join(world.rootDir, 'step_0200.safetensors');
      const resumeBytes = makeMiniSafetensors(64, 0x33);
      fs.writeFileSync(resumeFile, resumeBytes);

      const smokeAuditPath = path.join(world.rootDir, 'resume-smoke-audit.json');
      const smokePyPath = path.join(world.rootDir, 'resume_smoke.py');
      const formalPyPath = path.join(world.rootDir, 'resume_formal.py');
      fs.writeFileSync(
        smokePyPath,
        buildControlledOneStepSmokePython({ auditFilePath: smokeAuditPath, mode: 'one_step_ok', writeScratchInSmokeOut: true }),
        'utf8',
      );
      fs.writeFileSync(
        formalPyPath,
        buildFormalWeightPythonScript({ outputFileName: 'controlled_resume_step_0210.safetensors' }),
        'utf8',
      );
      await registerControlledTemplate(world, {
        id: 'ctrl-resume-one-step',
        smokeScriptPath: smokePyPath,
        formalScriptPath: formalPyPath,
      });

      const startRes = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'controlled_resume_e2e',
          enableSmokeTest: true,
          resumeCheckpointPath: resumeFile,
          extraConfig: { templateId: 'ctrl-resume-one-step' },
        }),
      });
      expect(startRes.status).toBe(200);
      const terminal = await world.waitForRunTerminal(startRes.body.run!.id);
      expect(
        terminal.status,
        `metrics=${JSON.stringify(terminal.metrics)} launch=${JSON.stringify(world.compute.launchExecCalls)}`,
      ).toBe('completed');

      const audit = JSON.parse(fs.readFileSync(smokeAuditPath, 'utf8')) as { steps: string; outputDir: string };
      expect(Number(audit.steps)).toBe(201);
      // Original local & remote resume checkpoint intact
      expect(fs.readFileSync(resumeFile).equals(resumeBytes)).toBe(true);
      const uploadedResume = world.compute.mapRemoteToLocal(`/content/runs/${terminal.id}/resume/step_0200.safetensors`);
      expect(fs.existsSync(uploadedResume)).toBe(true);
      expect(fs.readFileSync(uploadedResume).equals(resumeBytes)).toBe(true);
      expect(world.deliveredEvents[0]?.loraFiles).toEqual([
        `${path.basename((terminal.metrics as SmokeRunMetrics).localOutputPath!)}/controlled_resume_step_0210.safetensors`,
      ]);

      // Negative isolation check: if smoke command leaks a .safetensors weight into SMOKE_OUT, block launch!
      const leakSmokePy = path.join(world.rootDir, 'leak_weight_smoke.py');
      const leakFormalMarker = path.join(world.rootDir, 'leak-formal-never.marker');
      const leakFormalPy = path.join(world.rootDir, 'leak_formal.py');
      const leakHex = makeMiniSafetensors(48, 0x77).toString('hex');
      fs.writeFileSync(
        leakSmokePy,
        [
          buildControlledOneStepSmokePython({ auditFilePath: path.join(world.rootDir, 'leak-audit.json'), mode: 'one_step_ok' }),
          `import pathlib as _pl, os as _os`,
          `(_pl.Path(_os.environ["STELAXIS_OUTPUT_DIR"]) / "leaked_smoke.safetensors").write_bytes(bytes.fromhex(${JSON.stringify(leakHex)}))`,
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        leakFormalPy,
        buildFormalWeightPythonScript({ outputFileName: 'never_after_leak.safetensors', markerFilePath: leakFormalMarker }),
        'utf8',
      );
      await registerControlledTemplate(world, {
        id: 'ctrl-leak-weight',
        smokeScriptPath: leakSmokePy,
        formalScriptPath: leakFormalPy,
      });

      world.compute.resetCounters();
      const leakStart = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: customStartPayload({
          jobName: 'controlled_leak_blocked',
          enableSmokeTest: true,
          extraConfig: { templateId: 'ctrl-leak-weight' },
        }),
      });
      expect(leakStart.status).toBe(200);
      const leakRun = await world.waitForRunTerminal(leakStart.body.run!.id);
      expect(leakRun.status).toBe('failed');
      expect((leakRun.metrics as SmokeRunMetrics).smokeSummary?.ok).toBe(false);
      expect(world.compute.launchExecCalls.length).toBe(0);
      expect(fs.existsSync(leakFormalMarker)).toBe(false);
      expect(world.compute.releaseCalls).toBe(0);
      expect(leakRun.metrics.autoStopped).toBe(false);
    }, 45_000);
  });
});
