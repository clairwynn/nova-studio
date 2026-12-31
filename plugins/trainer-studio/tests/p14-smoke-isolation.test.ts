import { compatibilityPath, manifestName } from './compatibilityPaths.js';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  EnsureAssetsRequest,
  EnsureAssetsResult,
  ExecOptions,
  ExecResult,
  ModelProfile,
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
  SourceAccessCheckOptions,
  SourceAccessCheckResult,
  StorageCloudProvider,
  TrainingEngine,
  TrainJobSpec,
  WorkflowAutomationPort,
} from '@stelaxis/plugin-sdk';
import { buildDriveSyncScript, syncOutputsToDrive } from '../src/driveSync.js';
import type { ActiveRunControl } from '../src/monitor.js';
import { finishCompletedOrGracefulRun } from '../src/monitorFinish.js';
import {
  INTERNAL_SMOKE_PROBE_ID_KEY,
  SMOKE_RESULT_PREFIX,
  type PreflightActionHint,
  type SmokeCompletionRecord,
  type SmokeTestResult,
  type TrainerPreflightReport,
} from '../src/preflightTypes.js';
import { scanRunLocalArtifacts, type RunHistoryItem } from '../src/runHistory.js';
import { compatHarness } from './compatHarness.js';
import trainerPlugin from '../src/server.js';
import { parseAndVerifySmokeCompletion } from '../src/smokeRecordParser.js';
import { executeCloudSmokeTest } from '../src/smokeTest.js';

const TMP_PREFIX = 'stelaxis-p14-iso-';
const TRAINER_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_PLUGINS_ROOT = path.resolve(TRAINER_PLUGIN_ROOT, '..');

const TOTAL_MEMORY_GB = 24.0;
const REAL_PEAK_ALLOC_GB = 13.8;
const REAL_PEAK_RESERVED_GB = 15.2;

type SmokeShimMode =
  | 'normal'
  | 'kernel_resume'
  | 'alloc_only'
  | 'pass_no_report'
  | 'explicit_zero'
  | 'early_exit_0'
  | 'forged_var'
  | 'two_steps'
  | 'oom'
  | 'import_error'
  | 'sigterm';

type TorchShimVariant = 'pytorch2' | 'minimal_no_hooks';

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

function makeTmpDir(tag = 'case'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}${tag}-`));
  activeCleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function toForwardPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function toMsysPosixPath(winOrPosix: string): string {
  const fwd = toForwardPath(winOrPosix);
  const m = /^([A-Za-z]):\/(.*)$/.exec(fwd);
  if (m) return `/${m[1]!.toLowerCase()}/${m[2]!}`;
  return fwd;
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function findGitBash(): string {
  const candidates =
    process.platform === 'win32'
      ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
      : ['/bin/bash', '/usr/bin/bash'];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash executable not found for offline smoke isolation test');
}

let cachedRealPythonExe: string | null = null;
function findRealPythonExe(): string {
  if (cachedRealPythonExe) return cachedRealPythonExe;
  for (const bin of ['python', 'python3']) {
    const res = spawnSync(
      bin,
      ['-I', '-S', '-c', "import sys; sys.stdout.buffer.write(sys.executable.encode('utf-8'))"],
      {
        encoding: 'utf8',
        timeout: 5_000,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      },
    );
    if (res.status === 0 && res.stdout.trim()) {
      cachedRealPythonExe = res.stdout.trim();
      return cachedRealPythonExe;
    }
  }
  throw new Error('Real Python executable not found for offline smoke isolation test');
}

function makeMiniSafetensors(dataBytes = 64, fillByte = 0x5a, tensorName = 'lora_down.weight'): Buffer {
  const headerObj = {
    [tensorName]: { dtype: 'U8', shape: [dataBytes], data_offsets: [0, dataBytes] },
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
  return Buffer.concat([sig, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', Buffer.alloc(0))]);
}

async function loadRealSiblingPlugin(dirName: string): Promise<{
  rootDir: string;
  manifest: PluginManifest;
  plugin: PluginServerModule;
}> {
  const rootDir = compatibilityPath(WORKSPACE_PLUGINS_ROOT, dirName);
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, manifestName(dirName)), 'utf8')) as PluginManifest;
  const entryPath = path.join(rootDir, 'src', 'server.ts');
  const loaded = (await import(pathToFileURL(entryPath).href)) as { default: PluginServerModule };
  return { rootDir, manifest, plugin: loaded.default };
}

function listFilesRecursive(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, rel);
      else out.push(rel);
    }
  };
  walk(rootDir, '');
  return out;
}

function extractSmokeRecords(stdout: string): SmokeCompletionRecord[] {
  const records: SmokeCompletionRecord[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(SMOKE_RESULT_PREFIX)) continue;
    const jsonText = line.slice(SMOKE_RESULT_PREFIX.length).trim();
    records.push(JSON.parse(jsonText) as SmokeCompletionRecord);
  }
  return records;
}

const LOCAL_YAML_SHIM_PY = `import json, re

def _parse_scalar(val):
    s = val.strip()
    if s == '' or s in ('null', 'Null', 'NULL', '~', 'None'):
        return None
    if s in ('true', 'True', 'TRUE'):
        return True
    if s in ('false', 'False', 'FALSE'):
        return False
    if s == '[]':
        return []
    if s == '{}':
        return {}
    if s.startswith('[') and s.endswith(']'):
        inner = s[1:-1].strip()
        if not inner:
            return []
        return [_parse_scalar(part) for part in inner.split(',')]
    if (s.startswith('"') and s.endswith('"')) and len(s) >= 2:
        try:
            return json.loads(s)
        except Exception:
            return s[1:-1]
    if (s.startswith("'") and s.endswith("'")) and len(s) >= 2:
        return s[1:-1].replace("''", "'")
    if re.fullmatch(r'-?[0-9]+', s):
        return int(s)
    if re.fullmatch(r'-?[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?', s):
        return float(s)
    return s

def _split_kv(text):
    m = re.match(r"""^("[^"]+"|'[^']+'|[^:#][^:]*?):(?:\\s+(.*)|\\s*)$""", text)
    if not m:
        return None
    raw_k = m.group(1).strip()
    if (raw_k.startswith('"') and raw_k.endswith('"')) or (raw_k.startswith("'") and raw_k.endswith("'")):
        key = raw_k[1:-1]
    else:
        key = raw_k
    return key, (m.group(2) if m.group(2) is not None else '')

def _parse_block(lines, idx, base_indent):
    if idx >= len(lines):
        return None, idx
    indent, text = lines[idx]
    if text.startswith('- ') or text == '-':
        arr = []
        while idx < len(lines):
            cur_ind, cur_txt = lines[idx]
            if cur_ind < base_indent:
                break
            if cur_ind != base_indent or not (cur_txt.startswith('- ') or cur_txt == '-'):
                break
            rest = cur_txt[2:].strip() if cur_txt.startswith('- ') else ''
            idx += 1
            if not rest:
                if idx < len(lines) and lines[idx][0] > base_indent:
                    val, idx = _parse_block(lines, idx, lines[idx][0])
                    arr.append(val)
                else:
                    arr.append(None)
                continue
            kv = _split_kv(rest)
            if kv is not None:
                item = {}
                k, v_str = kv
                item_indent = base_indent + 2
                if v_str == '':
                    if idx < len(lines) and lines[idx][0] > item_indent:
                        item[k], idx = _parse_block(lines, idx, lines[idx][0])
                    else:
                        item[k] = None
                else:
                    item[k] = _parse_scalar(v_str)
                while idx < len(lines) and lines[idx][0] >= item_indent:
                    if lines[idx][0] == item_indent and not (lines[idx][1].startswith('- ') or lines[idx][1] == '-'):
                        kv2 = _split_kv(lines[idx][1])
                        if kv2 is None:
                            break
                        k2, v2 = kv2
                        idx += 1
                        if v2 == '':
                            if idx < len(lines) and lines[idx][0] > item_indent:
                                item[k2], idx = _parse_block(lines, idx, lines[idx][0])
                            else:
                                item[k2] = None
                        else:
                            item[k2] = _parse_scalar(v2)
                    else:
                        break
                arr.append(item)
            else:
                arr.append(_parse_scalar(rest))
        return arr, idx

    obj = {}
    while idx < len(lines):
        cur_ind, cur_txt = lines[idx]
        if cur_ind < base_indent:
            break
        if cur_ind != base_indent:
            break
        kv = _split_kv(cur_txt)
        if kv is None:
            break
        k, v_str = kv
        idx += 1
        if v_str == '':
            if idx < len(lines) and lines[idx][0] > base_indent:
                obj[k], idx = _parse_block(lines, idx, lines[idx][0])
            else:
                obj[k] = None
        else:
            obj[k] = _parse_scalar(v_str)
    return obj, idx

def safe_load(stream):
    raw = stream.read() if hasattr(stream, 'read') else str(stream)
    stripped = raw.strip()
    if not stripped:
        return None
    if stripped.startswith('{') or stripped.startswith('['):
        return json.loads(stripped)
    lines = []
    for raw_line in raw.splitlines():
        if not raw_line.strip():
            continue
        lstrip = raw_line.lstrip(' ')
        if lstrip.startswith('#'):
            continue
        indent = len(raw_line) - len(lstrip)
        lines.append((indent, lstrip.rstrip()))
    if not lines:
        return None
    parsed, _ = _parse_block(lines, 0, lines[0][0])
    return parsed

def safe_dump(data, stream=None, **kwargs):
    text = json.dumps(data, ensure_ascii=False, indent=2) + '\\n'
    if stream is not None:
        stream.write(text)
        return None
    return text
`;

const LOCAL_TORCH_SHIM_PY = `import json, os, sys, types

__version__ = '2.5.1+cu124-offline-shim'

class OutOfMemoryError(RuntimeError):
    pass

_state = {
    'alloc_bytes': 0,
    'reserved_bytes': 0,
    'peak_alloc_bytes': 0,
    'peak_reserved_bytes': 0,
    'grad_enabled': True,
    'current_step_index': 0,
}

def _update_telemetry(patch):
    path = os.environ.get('STELAXIS_SHIM_TELEMETRY_FILE', '').strip()
    if not path:
        return
    data = {}
    if os.path.exists(path):
        try:
            with open(path, 'r', encoding='utf-8') as f:
                data = json.load(f)
        except Exception:
            data = {}
    for k, v in patch.items():
        if k.endswith('_inc'):
            key = k[:-4]
            data[key] = int(data.get(key, 0)) + int(v)
        else:
            data[k] = v
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

_update_telemetry({
    'pythonIsolated': bool(getattr(sys.flags, 'isolated', 0)),
    'pythonNoSite': bool(getattr(sys.flags, 'no_site', 0)),
    'torchVariant': os.environ.get('STELAXIS_SHIM_TORCH_VARIANT', 'pytorch2').strip() or 'pytorch2',
})

def _set_current_step_index(idx):
    _state['current_step_index'] = int(idx)

def _shim_record_peak(alloc_bytes, reserved_bytes):
    _state['alloc_bytes'] = int(alloc_bytes)
    _state['reserved_bytes'] = int(reserved_bytes)
    _state['peak_alloc_bytes'] = max(_state['peak_alloc_bytes'], int(alloc_bytes))
    _state['peak_reserved_bytes'] = max(_state['peak_reserved_bytes'], int(reserved_bytes))

class _CudaModule:
    OutOfMemoryError = OutOfMemoryError

    @staticmethod
    def is_available():
        return os.environ.get('STELAXIS_SHIM_CUDA_AVAILABLE', '1') != '0'

    @staticmethod
    def device_count():
        return 1 if _CudaModule.is_available() else 0

    @staticmethod
    def current_device():
        return 0

    @staticmethod
    def get_device_name(device=0):
        return 'NVIDIA L4 (Offline Shim)'

    @staticmethod
    def get_device_properties(device=0):
        _update_telemetry({'totalMemoryQueried': True})
        total_gb = float(os.environ.get('STELAXIS_SHIM_TOTAL_MEM_GB', '${TOTAL_MEMORY_GB}'))
        return types.SimpleNamespace(name='NVIDIA L4 (Offline Shim)', total_memory=int(total_gb * (1024 ** 3)))

    @staticmethod
    def reset_peak_memory_stats(device=0):
        _state['peak_alloc_bytes'] = 0
        _state['peak_reserved_bytes'] = 0
        _update_telemetry({'resetPeakCalls_inc': 1})

    @staticmethod
    def reset_max_memory_allocated(device=0):
        _state['peak_alloc_bytes'] = 0
        _update_telemetry({'resetPeakCalls_inc': 1})

    @staticmethod
    def reset_max_memory_cached(device=0):
        _state['peak_reserved_bytes'] = 0

    @staticmethod
    def memory_allocated(device=0):
        return _state['alloc_bytes']

    @staticmethod
    def memory_reserved(device=0):
        return _state['reserved_bytes']

    @staticmethod
    def max_memory_allocated(device=0):
        _update_telemetry({'maxAllocatedQueried': True})
        return _state['peak_alloc_bytes']

    @staticmethod
    def max_memory_reserved(device=0):
        _update_telemetry({'maxReservedQueried': True})
        return _state['peak_reserved_bytes']

    @staticmethod
    def mem_get_info(device=0):
        total = int(float(os.environ.get('STELAXIS_SHIM_TOTAL_MEM_GB', '${TOTAL_MEMORY_GB}')) * (1024 ** 3))
        used = _state['peak_reserved_bytes']
        return (max(0, total - used), total)

    @staticmethod
    def synchronize(device=0):
        return None

    @staticmethod
    def empty_cache():
        return None

    @staticmethod
    def ipc_collect():
        return None

cuda = _CudaModule()

def manual_seed(seed):
    return None

if os.environ.get('STELAXIS_SHIM_TORCH_VARIANT', 'pytorch2').strip() != 'minimal_no_hooks':
    def is_grad_enabled():
        return bool(_state['grad_enabled'])

    class _NoGrad:
        def __init__(self):
            self._prev = True
        def __enter__(self):
            self._prev = _state['grad_enabled']
            _state['grad_enabled'] = False
            return None
        def __exit__(self, *args):
            _state['grad_enabled'] = self._prev
            return False

    def no_grad():
        return _NoGrad()

    class _HookHandle:
        def __init__(self, hooks_list, fn):
            self._hooks = hooks_list
            self._fn = fn
        def remove(self):
            if self._fn in self._hooks:
                self._hooks.remove(self._fn)

    _forward_hooks = []

    def _register_module_forward_hook(fn):
        _forward_hooks.append(fn)
        return _HookHandle(_forward_hooks, fn)

    class Module:
        def forward(self, *args, **kwargs):
            return args[0] if args else None
        def __call__(self, *args, **kwargs):
            out = self.forward(*args, **kwargs)
            if is_grad_enabled():
                _update_telemetry({'forwardCalls_inc': 1})
            else:
                _update_telemetry({'noGradForwardCalls_inc': 1})
            for hook in list(_forward_hooks):
                hook(self, args, out)
            return out

    nn = types.SimpleNamespace(
        Module=Module,
        modules=types.SimpleNamespace(
            module=types.SimpleNamespace(
                register_module_forward_hook=_register_module_forward_hook,
            ),
        ),
    )

    def _autograd_backward(tensors, *args, **kwargs):
        idx = int(_state['current_step_index'])
        patch = {'backwardCalls_inc': 1}
        if idx > 0:
            patch[f'step{idx}BackwardExecuted_inc'] = 1
        _update_telemetry(patch)
        return None

    autograd = types.SimpleNamespace(backward=_autograd_backward)

    class Tensor:
        def __init__(self, value=0.0):
            self.value = float(value)
        def backward(self, *args, **kwargs):
            return autograd.backward(self, *args, **kwargs)

    _opt_pre_hooks = []
    _opt_post_hooks = []

    def _register_optimizer_step_pre_hook(fn):
        _opt_pre_hooks.append(fn)
        return _HookHandle(_opt_pre_hooks, fn)

    def _register_optimizer_step_post_hook(fn):
        _opt_post_hooks.append(fn)
        return _HookHandle(_opt_post_hooks, fn)

    class Optimizer:
        def __init__(self, params=None):
            self.params = list(params or [])
            self.step_count = 0
        def zero_grad(self):
            return None
        def step(self, *args, **kwargs):
            for hook in list(_opt_pre_hooks):
                hook(self, args, kwargs)
            self.step_count += 1
            for p in self.params:
                if hasattr(p, 'value'):
                    p.value = round(p.value - 0.001, 6)
            idx = int(_state['current_step_index'])
            patch = {'optimizerStepCalls_inc': 1, 'totalParamUpdates_inc': 1}
            if idx > 0:
                patch[f'step{idx}OptimizerExecuted_inc'] = 1
            _update_telemetry(patch)
            for hook in list(_opt_post_hooks):
                hook(self, args, kwargs)
            return None

    optim = types.SimpleNamespace(
        Optimizer=Optimizer,
        optimizer=types.SimpleNamespace(
            register_optimizer_step_pre_hook=_register_optimizer_step_pre_hook,
            register_optimizer_step_post_hook=_register_optimizer_step_post_hook,
        ),
    )
`;

const LOCAL_BASE_SD_TRAIN_PROCESS_PY = `import os, time, types
import torch

class _KernelTinyLoraNet(torch.nn.Module):
    def __init__(self):
        self.weight = torch.Tensor(1.0)
    def forward(self, x):
        return torch.Tensor(x.value * self.weight.value)

class BaseSDTrainProcess:
    def __init__(self, proc_cfg, job_name='', training_folder=''):
        self.config = proc_cfg
        self.train_config = types.SimpleNamespace(**(proc_cfg.get('train') or {}))
        self.save_config = types.SimpleNamespace(**(proc_cfg.get('save') or {}))
        self.sample_config = types.SimpleNamespace(**(proc_cfg.get('sample') or {}))
        self.step_num = 0
        self.job_name = job_name
        self.training_folder = training_folder
        self.model = _KernelTinyLoraNet()
        self.optimizer = torch.optim.Optimizer([self.model.weight])
        self.executed_step_numbers = []

    def load_weights(self):
        raw = os.environ.get('STELAXIS_SHIM_KERNEL_START_STEP', '').strip()
        if raw != '':
            self.step_num = int(raw)
        torch._update_telemetry({'kernelLoadedStepNum': self.step_num})

    def hook_train_loop(self):
        next_step = self.step_num + 1
        torch._set_current_step_index(len(self.executed_step_numbers) + 1)
        alloc_gb = float(os.environ.get('STELAXIS_SHIM_PEAK_ALLOC_GB', '${REAL_PEAK_ALLOC_GB}'))
        reserved_gb = float(os.environ.get('STELAXIS_SHIM_PEAK_RESERVED_GB', '${REAL_PEAK_RESERVED_GB}'))
        step_sleep = float(os.environ.get('STELAXIS_SHIM_STEP_SLEEP_SEC', '0.02'))
        torch._shim_record_peak(int(alloc_gb * (1024 ** 3)), int(reserved_gb * (1024 ** 3)))
        self.optimizer.zero_grad()
        loss = self.model(torch.Tensor(0.5))
        loss.backward()
        self.optimizer.step()
        time.sleep(step_sleep)
        self.step_num = next_step
        self.executed_step_numbers.append(self.step_num)
        save_every = int(getattr(self.save_config, 'save_every', 999999999))
        if save_every > 0 and self.step_num % save_every == 0 and self.training_folder:
            out_dir = os.path.join(self.training_folder, str(self.job_name or 'smoke'))
            os.makedirs(out_dir, exist_ok=True)
            with open(os.path.join(out_dir, f'{self.job_name}_step_{self.step_num:06d}.safetensors'), 'wb') as sf:
                sf.write(b'SMOKE_SAVED_CKPT_BUG')
        print(f'{self.step_num}/{self.train_config.steps} [00:01<00:00, {step_sleep:.2f}s/it, loss: 0.1420]', flush=True)

    def run(self):
        torch._update_telemetry({
            'kernelStartStepObserved': self.step_num,
            'trainerTargetStepsAfterHook': int(getattr(self.train_config, 'steps', 0)),
            'trainerSaveEveryAfterHook': int(getattr(self.save_config, 'save_every', 0)),
        })
        while self.step_num < int(getattr(self.train_config, 'steps', 0)):
            self.hook_train_loop()
        if getattr(self.save_config, 'save_final', False) is True and self.training_folder:
            out_dir = os.path.join(self.training_folder, str(self.job_name or 'smoke'))
            os.makedirs(out_dir, exist_ok=True)
            with open(os.path.join(out_dir, f'{self.job_name}.safetensors'), 'wb') as sf:
                sf.write(b'SMOKE_FINAL_CKPT_BUG')
        torch._update_telemetry({
            'kernelEndStepObserved': self.step_num,
            'executedStepNumbers': list(self.executed_step_numbers),
        })
`;

const LOCAL_RUN_PY_SHIM = `import os, sys, time
import torch
import yaml

class _DirectTinyLoraNet(torch.nn.Module):
    def __init__(self):
        self.weight = torch.Tensor(1.0)
    def forward(self, x):
        return torch.Tensor(x.value * self.weight.value)

def main():
    if len(sys.argv) < 2:
        raise SystemExit('run.py shim requires config path argument')
    cfg_path = sys.argv[1]
    with open(cfg_path, 'r', encoding='utf-8') as f:
        doc = yaml.safe_load(f)

    proc_list = (doc or {}).get('config', {}).get('process', [])
    proc = proc_list[0] if proc_list else {}
    job_name = (doc or {}).get('config', {}).get('name', '')
    training_folder = proc.get('training_folder', '')
    train_cfg = proc.get('train', {}) or {}
    save_cfg = proc.get('save', {}) or {}
    target_steps = int(train_cfg.get('steps', 0))
    save_every = int(save_cfg.get('save_every', 999999999))
    mode = os.environ.get('STELAXIS_SHIM_MODE', 'normal').strip()

    torch._update_telemetry({
        'runPyInvoked': 1,
        'runPyArgs': list(sys.argv),
        'loadedConfigPath': cfg_path,
        'loadedConfig': doc,
        'cfgStepsInYaml': target_steps,
        'cwdAtRunPy': os.getcwd(),
        'hfTokenSeen': os.environ.get('HF_TOKEN', ''),
        'envResumeStep': os.environ.get('STELAXIS_SMOKE_RESUME_STEP', ''),
        'mode': mode,
        'forwardCalls': 0,
        'backwardCalls': 0,
        'optimizerStepCalls': 0,
        'totalParamUpdates': 0,
        'step1BackwardExecuted': 0,
        'step1OptimizerExecuted': 0,
        'step2BackwardExecuted': 0,
        'step2OptimizerExecuted': 0,
        'executedStepNumbers': [],
        'hasFakeExecutedStepsVar': False,
    })

    if mode == 'import_error':
        raise ModuleNotFoundError("No module named 'fake_diffusers_ext'")

    if mode == 'oom':
        torch._shim_record_peak(int(19.84 * (1024 ** 3)), int(21.90 * (1024 ** 3)))
        raise torch.cuda.OutOfMemoryError(
            'CUDA out of memory. Tried to allocate 2.50 GiB (GPU 0; 22.49 GiB total capacity; 19.84 GiB already allocated)'
        )

    if mode == 'sigterm':
        if training_folder:
            os.makedirs(os.path.join(training_folder, str(job_name or 'smoke')), exist_ok=True)
            with open(os.path.join(training_folder, str(job_name or 'smoke'), 'in_flight.tmp'), 'wb') as tf:
                tf.write(b'IN_FLIGHT_TEMP')
        ready_file = os.environ.get('STELAXIS_SHIM_READY_FILE', '').strip()
        if ready_file:
            with open(ready_file, 'w', encoding='utf-8') as rf:
                rf.write('READY\\n')
        for _ in range(300):
            time.sleep(0.05)
        raise SystemExit(0)

    if mode == 'alloc_only':
        torch._shim_record_peak(int(1.0 * (1024 ** 3)), int(1.0 * (1024 ** 3)))
        return

    if mode == 'pass_no_report':
        return

    if mode == 'explicit_zero':
        globals()['__stelaxis_smoke_executed_steps__'] = 0
        torch._update_telemetry({'hasFakeExecutedStepsVar': True})
        return

    if mode == 'early_exit_0':
        raise SystemExit(0)

    if mode == 'forged_var':
        torch._shim_record_peak(int(1.0 * (1024 ** 3)), int(1.0 * (1024 ** 3)))
        globals()['__stelaxis_smoke_executed_steps__'] = 1
        torch._update_telemetry({'hasFakeExecutedStepsVar': True})
        return

    if mode == 'kernel_resume':
        from jobs.process.base_sd_train_process import BaseSDTrainProcess
        trainer = BaseSDTrainProcess(proc, job_name=job_name, training_folder=training_folder)
        trainer.load_weights()
        trainer.run()
        return

    alloc_gb = float(os.environ.get('STELAXIS_SHIM_PEAK_ALLOC_GB', '${REAL_PEAK_ALLOC_GB}'))
    reserved_gb = float(os.environ.get('STELAXIS_SHIM_PEAK_RESERVED_GB', '${REAL_PEAK_RESERVED_GB}'))
    step_sleep = float(os.environ.get('STELAXIS_SHIM_STEP_SLEEP_SEC', '0.02'))
    planned_loops = 2 if mode == 'two_steps' else target_steps

    model = _DirectTinyLoraNet()
    optimizer = torch.optim.Optimizer([model.weight])
    executed_steps = []

    for step_idx in range(1, planned_loops + 1):
        torch._set_current_step_index(step_idx)
        torch._shim_record_peak(int(alloc_gb * (1024 ** 3)), int(reserved_gb * (1024 ** 3)))
        optimizer.zero_grad()
        loss = model(torch.Tensor(0.5))
        loss.backward()
        optimizer.step()
        time.sleep(step_sleep)
        executed_steps.append(step_idx)
        torch._update_telemetry({'executedStepNumbers': list(executed_steps)})
        if save_every > 0 and step_idx % save_every == 0 and training_folder:
            out_dir = os.path.join(training_folder, str(job_name or 'smoke'))
            os.makedirs(out_dir, exist_ok=True)
            with open(os.path.join(out_dir, f'{job_name}_step_{step_idx:06d}.safetensors'), 'wb') as sf:
                sf.write(b'SMOKE_SAVED_CKPT_BUG')
        print(f'{step_idx}/{planned_loops} [00:01<00:00, {step_sleep:.2f}s/it, loss: 0.1420]', flush=True)

    if save_cfg.get('save_final', True) is True and training_folder:
        out_dir = os.path.join(training_folder, str(job_name or 'smoke'))
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, f'{job_name}.safetensors'), 'wb') as sf:
            sf.write(b'SMOKE_FINAL_CKPT_BUG')

if __name__ == '__main__':
    main()
`;

interface ShimTelemetry {
  pythonIsolated?: boolean;
  pythonNoSite?: boolean;
  torchVariant?: string;
  resetPeakCalls?: number;
  maxAllocatedQueried?: boolean;
  maxReservedQueried?: boolean;
  totalMemoryQueried?: boolean;
  runPyInvoked?: number;
  runPyArgs?: string[];
  loadedConfigPath?: string;
  cfgStepsInYaml?: number;
  loadedConfig?: {
    config?: {
      name?: string;
      process?: Array<{
        training_folder?: string;
        auto_resume?: unknown;
        resume_from_checkpoint?: unknown;
        train?: {
          steps?: number;
          disable_sampling?: boolean;
          auto_resume?: unknown;
          resume_from_checkpoint?: unknown;
        };
        save?: {
          save_every?: number;
          max_step_saves_to_keep?: number;
          save_final?: boolean;
          save_on_exit?: boolean;
        };
        sample?: {
          sample_every?: number;
          prompts?: unknown[];
        };
      }>;
    };
  };
  cwdAtRunPy?: string;
  hfTokenSeen?: string;
  envResumeStep?: string;
  mode?: string;
  forwardCalls?: number;
  noGradForwardCalls?: number;
  backwardCalls?: number;
  optimizerStepCalls?: number;
  totalParamUpdates?: number;
  step1BackwardExecuted?: number;
  step1OptimizerExecuted?: number;
  step2BackwardExecuted?: number;
  step2OptimizerExecuted?: number;
  executedStepNumbers?: number[];
  hasFakeExecutedStepsVar?: boolean;
  kernelLoadedStepNum?: number;
  kernelStartStepObserved?: number;
  kernelEndStepObserved?: number;
  trainerTargetStepsAfterHook?: number;
  trainerSaveEveryAfterHook?: number;
}

interface ExecSmokeScriptOptions {
  mode?: SmokeShimMode;
  kernelStartStep?: number;
  torchVariant?: TorchShimVariant;
  cudaAvailable?: boolean;
  extraEnv?: Record<string, string>;
}

interface OfflineSmokeSandbox {
  rootDir: string;
  contentDir: string;
  contentMount: string;
  telemetryPath: string;
  bashBin: string;
  realPythonExe: string;
  toLocalPath: (virtualContentPath: string) => string;
  writeVirtualFile: (virtualContentPath: string, content: string | Buffer) => string;
  ensureVirtualDir: (virtualContentPath: string) => string;
  mapScriptForSandbox: (script: string) => string;
  unmapOutputFromSandbox: (text: string) => string;
  readTelemetry: () => ShimTelemetry;
  resetTelemetry: () => void;
  execSmokeScript: (rawScript: string, opts?: ExecSmokeScriptOptions) => Promise<ExecResult>;
  execDriveSyncScript: (rawScript: string, opts?: { flushFail?: boolean }) => Promise<ExecResult>;
}

function createOfflineSmokeSandbox(tag = 'sandbox'): OfflineSmokeSandbox {
  const bashBin = findGitBash();
  const realPythonExe = findRealPythonExe();
  const rootDir = makeTmpDir(tag);
  const contentDir = path.join(rootDir, 'c');
  const kernelDir = path.join(contentDir, 'stelaxis_trainer_kernel');
  const kernelJobsProcessDir = path.join(kernelDir, 'jobs', 'process');
  const venvBinDir = path.join(kernelDir, '.venv', 'bin');
  const shimsDir = path.join(rootDir, 'shims');
  const binDir = path.join(rootDir, 'bin');
  const telemetryPath = path.join(rootDir, 'shim_telemetry.json');

  for (const d of [contentDir, kernelDir, kernelJobsProcessDir, venvBinDir, shimsDir, binDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  fs.writeFileSync(path.join(shimsDir, 'yaml.py'), LOCAL_YAML_SHIM_PY, 'utf8');
  fs.writeFileSync(path.join(shimsDir, 'torch.py'), LOCAL_TORCH_SHIM_PY, 'utf8');
  fs.writeFileSync(path.join(kernelDir, 'jobs', '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(kernelJobsProcessDir, '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(kernelJobsProcessDir, 'base_sd_train_process.py'), LOCAL_BASE_SD_TRAIN_PROCESS_PY, 'utf8');
  fs.writeFileSync(path.join(kernelDir, 'run.py'), LOCAL_RUN_PY_SHIM, 'utf8');

  const pyPosix = toMsysPosixPath(realPythonExe);
  const shimsWinFwd = toForwardPath(shimsDir);
  const isolatedBootstrap =
    'import sys; p = sys.argv.pop(1); sys.path.insert(0, p); sys.argv[0] = "<stdin>"; ' +
    'exec(compile(sys.stdin.buffer.read().decode("utf-8"), "<stdin>", "exec"), {"__name__": "__main__"})';
  const pyWrapper = [
    '#!/usr/bin/env bash',
    'if [ "${1:-}" = "-" ]; then',
    '  shift',
    `  exec ${shSingleQuote(pyPosix)} -I -S -c ${shSingleQuote(isolatedBootstrap)} ${shSingleQuote(shimsWinFwd)} "$@"`,
    'else',
    `  exec ${shSingleQuote(pyPosix)} -I -S "$@"`,
    'fi',
    '',
  ].join('\n');

  for (const target of [
    path.join(venvBinDir, 'python'),
    path.join(venvBinDir, 'python3'),
    path.join(binDir, 'python'),
    path.join(binDir, 'python3'),
  ]) {
    fs.writeFileSync(target, pyWrapper, { encoding: 'utf8', mode: 0o755 });
  }

  const toJsonAsciiEscaped = (text: string): string =>
    text.replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

  const contentMount = toForwardPath(contentDir);
  const contentMountAscii = toJsonAsciiEscaped(contentMount);
  const contentMountEscapedJson = contentMount.replace(/\//g, '\\\\');
  const contentMountEscapedJsonAscii = toJsonAsciiEscaped(contentMountEscapedJson);
  const contentDirBackslash = contentDir.replace(/\//g, '\\');
  const contentDirBackslashJson = contentDirBackslash.replace(/\\/g, '\\\\');
  const contentDirBackslashJsonAscii = toJsonAsciiEscaped(contentDirBackslashJson);

  const toLocalPath = (virtualContentPath: string): string => {
    const clean = toForwardPath(virtualContentPath);
    if (clean === '/content') return contentDir;
    if (clean.startsWith('/content/')) {
      return path.join(contentDir, ...clean.slice('/content/'.length).split('/').filter(Boolean));
    }
    throw new Error(`Virtual path must be under /content: ${virtualContentPath}`);
  };

  const ensureVirtualDir = (virtualContentPath: string): string => {
    const local = toLocalPath(virtualContentPath);
    fs.mkdirSync(local, { recursive: true });
    return local;
  };

  const writeVirtualFile = (virtualContentPath: string, content: string | Buffer): string => {
    const local = toLocalPath(virtualContentPath);
    fs.mkdirSync(path.dirname(local), { recursive: true });
    if (typeof content === 'string') fs.writeFileSync(local, content, 'utf8');
    else fs.writeFileSync(local, content);
    return local;
  };

  const mapScriptForSandbox = (script: string): string => script.split('/content/').join(`${contentMount}/`);

  const unmapOutputFromSandbox = (text: string): string => {
    let out = text;
    if (out.includes(contentMount)) out = out.split(contentMount).join('/content');
    if (contentMountAscii !== contentMount && out.includes(contentMountAscii)) {
      out = out.split(contentMountAscii).join('/content');
    }
    for (const prefix of [
      contentDirBackslashJson,
      contentDirBackslashJsonAscii,
      contentMountEscapedJson,
      contentMountEscapedJsonAscii,
    ]) {
      if (prefix && out.includes(prefix)) {
        out = out.replace(
          new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^"\\r\\n]*)`, 'gi'),
          (_m, tail: string) => `/content${tail.replace(/\\\\/g, '/').replace(/\\/g, '/')}`,
        );
      }
    }
    if (out.includes(contentDirBackslash)) {
      out = out.replace(
        new RegExp(`${contentDirBackslash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\s"\\r\\n]*)`, 'gi'),
        (_m, tail: string) => `/content${tail.replace(/\\/g, '/')}`,
      );
    }
    return out;
  };

  const readTelemetry = (): ShimTelemetry => {
    if (!fs.existsSync(telemetryPath)) return {};
    return JSON.parse(fs.readFileSync(telemetryPath, 'utf8')) as ShimTelemetry;
  };

  const resetTelemetry = (): void => {
    if (fs.existsSync(telemetryPath)) fs.rmSync(telemetryPath, { force: true });
  };

  const buildChildEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const binPosix = toMsysPosixPath(binDir);
    return {
      ...process.env,
      STELAXIS_SANDBOX_BIN: binPosix,
      STELAXIS_SHIM_TELEMETRY_FILE: toForwardPath(telemetryPath),
      STELAXIS_SHIM_TOTAL_MEM_GB: String(TOTAL_MEMORY_GB),
      STELAXIS_SHIM_PEAK_ALLOC_GB: String(REAL_PEAK_ALLOC_GB),
      STELAXIS_SHIM_PEAK_RESERVED_GB: String(REAL_PEAK_RESERVED_GB),
      STELAXIS_SHIM_STEP_SLEEP_SEC: '0.02',
      ...extra,
    };
  };

  const execSmokeScript = async (rawScript: string, opts: ExecSmokeScriptOptions = {}): Promise<ExecResult> => {
    resetTelemetry();
    const mappedScript = mapScriptForSandbox(rawScript);
    const scriptFile = path.join(rootDir, `smoke_exec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.sh`);
    fs.writeFileSync(scriptFile, mappedScript.replace(/\r\n/g, '\n'), { encoding: 'utf8', mode: 0o755 });

    const mode: SmokeShimMode = opts.mode ?? 'normal';
    const torchVariant: TorchShimVariant = opts.torchVariant ?? 'pytorch2';
    const readyFile = path.join(rootDir, `sigterm_ready_${Date.now()}.flag`);
    const env = buildChildEnv({
      STELAXIS_SHIM_MODE: mode,
      STELAXIS_SHIM_TORCH_VARIANT: torchVariant,
      STELAXIS_SHIM_CUDA_AVAILABLE: opts.cudaAvailable === false ? '0' : '1',
      ...(opts.kernelStartStep !== undefined ? { STELAXIS_SHIM_KERNEL_START_STEP: String(opts.kernelStartStep) } : {}),
      ...(mode === 'sigterm' ? { STELAXIS_SHIM_READY_FILE: toForwardPath(readyFile) } : {}),
      ...(opts.extraEnv ?? {}),
    });

    if (mode === 'sigterm') {
      const driverFile = path.join(rootDir, `sigterm_driver_${Date.now()}.sh`);
      const scriptPosix = toMsysPosixPath(scriptFile);
      const readyPosix = toMsysPosixPath(readyFile);
      const driverContent = [
        '#!/usr/bin/env bash',
        'set -u',
        'export PATH="$STELAXIS_SANDBOX_BIN:$PATH"',
        `bash ${shSingleQuote(scriptPosix)} &`,
        'cpid=$!',
        'for _i in $(seq 1 160); do',
        `  if [ -f ${shSingleQuote(readyPosix)} ]; then break; fi`,
        '  if ! kill -0 "$cpid" 2>/dev/null; then break; fi',
        '  sleep 0.05',
        'done',
        'kill -TERM "$cpid" 2>/dev/null || true',
        'wait "$cpid"',
        'exit $?',
        '',
      ].join('\n');
      fs.writeFileSync(driverFile, driverContent, { encoding: 'utf8', mode: 0o755 });

      return new Promise<ExecResult>((resolve) => {
        const child = spawn(bashBin, ['--noprofile', '--norc', toMsysPosixPath(driverFile)], {
          cwd: rootDir,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
        }, 30_000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({
            ok: code === 0,
            exitCode: code,
            stdout: unmapOutputFromSandbox(stdout),
            stderr: unmapOutputFromSandbox(stderr),
          });
        });
      });
    }

    const runnerSnippet = `export PATH="$STELAXIS_SANDBOX_BIN:$PATH"; exec bash ${shSingleQuote(toMsysPosixPath(scriptFile))}`;
    return new Promise<ExecResult>((resolve) => {
      const child = spawn(bashBin, ['--noprofile', '--norc', '-c', runnerSnippet], {
        cwd: rootDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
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
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 45_000);
      child.on('error', (err) => done({
        ok: false, exitCode: null, stdout: unmapOutputFromSandbox(stdout),
        stderr: unmapOutputFromSandbox(stderr), error: err.message,
      }));
      child.on('close', (code) => done({
        ok: !timedOut && code === 0,
        exitCode: timedOut ? null : code,
        stdout: unmapOutputFromSandbox(stdout),
        stderr: unmapOutputFromSandbox(stderr),
        ...(timedOut ? { error: 'ETIMEDOUT' } : {}),
      }));
    });
  };

  const execDriveSyncScript = async (rawScript: string, opts: { flushFail?: boolean } = {}): Promise<ExecResult> => {
    const mapped = mapScriptForSandbox(rawScript)
      .replace(/^sync$/gm, ':')
      .replace("python3 - <<'PY'", "python -I -S - <<'PY'")
      .replace(
        'from google.colab import drive',
        `class drive:\n        @staticmethod\n        def flush_and_unmount(): ${
          opts.flushFail ? 'raise OSError("Mock flush failed")' : 'pass'
        }`,
      );
    const runner = `export PATH="$STELAXIS_SANDBOX_BIN:$PATH"\n${mapped}`;
    // Pass the full receipt and flush script by file to avoid Windows -c truncation.
    const scriptFile = path.join(rootDir, 'artifact_exec.sh');
    fs.writeFileSync(scriptFile, runner, { encoding: 'utf8', mode: 0o755 });
    return new Promise<ExecResult>((resolve) => {
      const child = spawn(bashBin, ['--noprofile', '--norc', toMsysPosixPath(scriptFile)], {
        cwd: rootDir,
        env: buildChildEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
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
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 45_000);
      child.on('error', (err) => done({
        ok: false, exitCode: null, stdout: unmapOutputFromSandbox(stdout),
        stderr: unmapOutputFromSandbox(stderr), error: err.message,
      }));
      child.on('close', (code) => {
        const exitCode = timedOut ? null : code;
        done({
          ok: !timedOut && exitCode === 0,
          exitCode,
          stdout: unmapOutputFromSandbox(stdout),
          stderr: unmapOutputFromSandbox(stderr),
          ...(timedOut ? { error: 'ETIMEDOUT' }
            : exitCode !== 0 && stderr.trim() ? { error: unmapOutputFromSandbox(stderr.trim()) } : {}),
        });
      });
    });
  };

  return {
    rootDir,
    contentDir,
    contentMount,
    telemetryPath,
    bashBin,
    realPythonExe,
    toLocalPath,
    writeVirtualFile,
    ensureVirtualDir,
    mapScriptForSandbox,
    unmapOutputFromSandbox,
    readTelemetry,
    resetTelemetry,
    execSmokeScript,
    execDriveSyncScript,
  };
}

function isSmokeScript(script: string): boolean {
  return (
    script.includes(SMOKE_RESULT_PREFIX) ||
    script.includes('STELAXIS_SMOKE_TEST_OK') ||
    script.includes('smoke_config.yaml') ||
    script.includes('.stelaxis_smoke_')
  );
}

function isLaunchScript(script: string): boolean {
  return script.includes('setsid bash') && script.includes('_run_train.sh');
}

function isDriveSyncScript(script: string): boolean {
  return script.includes('STELAXIS_DRIVE_') && script.includes('stelaxis_is_model_rel');
}

function isDiskCheckScript(script: string): boolean {
  return /\bdf\s+-[a-zA-Z]*[BPk]/.test(script);
}

function isVramProbeScript(script: string): boolean {
  return script.includes('nvidia-smi');
}

function defaultVramMibForHardware(hardware: string, gpuName?: string): number {
  if (hardware === 'G4' || /RTX\s*PRO\s*6000/i.test(gpuName ?? '')) return 98304;
  if (hardware === 'H100') return 81920;
  if (hardware === 'A100') return 40960;
  if (hardware === 'T4') return 15360;
  return 23040;
}

interface RouteResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

interface IsolationWorldOptions {
  sandbox: OfflineSmokeSandbox;
  smokeMode?: SmokeShimMode;
  smokeKernelStartStep?: number;
  smokeTorchVariant?: TorchShimVariant;
  formalProducedFileName?: string;
  formalProducedFillByte?: number;
  liveSessions?: ComputeSession[];
  acquireSessionOverride?: Partial<ComputeSession>;
  hfToken?: string;
}

interface IsolationWorld {
  rootDir: string;
  trainerDataDir: string;
  localOutputRoot: string;
  registry: CapabilityRegistry;
  runs: RunOrchestratorPort;
  events: ScopedEventBus;
  deliveredEvents: Array<{ runId: string; jobName: string; loraFiles: string[] }>;
  acquireCalls: number;
  releaseCalls: number;
  releasedSessions: ComputeSession[];
  smokeExecCalls: Array<{ script: string; opts?: ExecOptions }>;
  launchExecCalls: Array<{ script: string; opts?: ExecOptions }>;
  driveSyncExecCalls: Array<{ script: string; opts?: ExecOptions }>;
  uploadedPaths: string[];
  secretsAtLaunchSnapshot: { exists: boolean; sha256: string | null } | null;
  smokeDirsAtLaunchSnapshot: string[];
  invokeTrainer: <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    opts?: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> },
  ) => Promise<RouteResponse<T>>;
  waitForRunTerminal: (runId: string, timeoutMs?: number) => Promise<RunRecord>;
  setSmokeMode: (mode: SmokeShimMode) => void;
  setSmokeKernelStartStep: (step: number | undefined) => void;
  setSmokeTorchVariant: (variant: TorchShimVariant) => void;
  setFormalProducedFile: (fileName: string, fillByte?: number) => void;
  resetCounters: () => void;
  cleanup: () => void;
}

async function createIsolationWorld(opts: IsolationWorldOptions): Promise<IsolationWorld> {
  const { sandbox } = opts;
  const rootDir = makeTmpDir('world');
  const appDataRoot = path.join(rootDir, 'app-data');
  const datasetsRoot = path.join(appDataRoot, 'datasets');
  const localOutputRoot = path.join(appDataRoot, 'output');
  const trainerDataDir = path.join(appDataRoot, 'plugins', 'stelaxis.trainer-studio');
  const headlessDataDir = path.join(appDataRoot, 'plugins', 'stelaxis.engine-headless-lora');
  for (const d of [datasetsRoot, localOutputRoot, trainerDataDir, headlessDataDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const dsDir = path.join(datasetsRoot, 'iso_ds');
  fs.mkdirSync(dsDir, { recursive: true });
  fs.writeFileSync(path.join(dsDir, 'img_01.png'), createValidPngBuffer(1024, 1024));
  fs.writeFileSync(path.join(dsDir, 'img_01.txt'), 'sks_char, studio portrait', 'utf8');
  fs.writeFileSync(path.join(dsDir, 'img_02.png'), createValidPngBuffer(1024, 1024));
  fs.writeFileSync(path.join(dsDir, 'img_02.txt'), 'sks_char, full body', 'utf8');

  const computeProviders = new Map<string, ComputeProvider>();
  const trainingEngines = new Map<string, TrainingEngine>();
  const datasetProviders = new Map<string, DatasetProvider>();
  const storageProviders = new Map<string, StorageCloudProvider>();
  const workflowPorts = new Map<string, WorkflowAutomationPort>();

  const registry: CapabilityRegistry = {
    registerComputeProvider(p) { computeProviders.set(p.id, p); return { dispose: () => { computeProviders.delete(p.id); } }; },
    getComputeProvider: (id) => (id ? computeProviders.get(id) ?? null : Array.from(computeProviders.values())[0] ?? null),
    listComputeProviders: () => Array.from(computeProviders.values()),
    registerTrainingEngine(e) { trainingEngines.set(e.id, e); return { dispose: () => { trainingEngines.delete(e.id); } }; },
    getTrainingEngine: (id) => trainingEngines.get(id) ?? null,
    listTrainingEngines: () => Array.from(trainingEngines.values()),
    registerDatasetProvider(p) { datasetProviders.set(p.id, p); return { dispose: () => { datasetProviders.delete(p.id); } }; },
    getDatasetProvider: (id) => (id ? datasetProviders.get(id) ?? null : Array.from(datasetProviders.values())[0] ?? null),
    listDatasetProviders: () => Array.from(datasetProviders.values()),
    registerStorageProvider(p) { storageProviders.set(p.id, p); return { dispose: () => { storageProviders.delete(p.id); } }; },
    getStorageProvider: (id) => (id ? storageProviders.get(id) ?? null : Array.from(storageProviders.values())[0] ?? null),
    listStorageProviders: () => Array.from(storageProviders.values()),
    registerWorkflowPort(p) { workflowPorts.set(p.id, p); return { dispose: () => { workflowPorts.delete(p.id); } }; },
    getWorkflowPort: (id) => (id ? workflowPorts.get(id) ?? null : Array.from(workflowPorts.values())[0] ?? null),
    listWorkflowPorts: () => Array.from(workflowPorts.values()),
  };

  const deliveredEvents: Array<{ runId: string; jobName: string; loraFiles: string[] }> = [];
  const listeners = new Map<StelaxisEvent['type'], Set<(ev: StelaxisEvent) => void>>();
  const events: ScopedEventBus = {
    emit(ev) {
      if (ev.type === 'train.artifact.delivered') {
        deliveredEvents.push({ runId: ev.runId, jobName: ev.jobName, loraFiles: [...ev.loraFiles] });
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

  let smokeMode: SmokeShimMode = opts.smokeMode ?? 'normal';
  let smokeKernelStartStep = opts.smokeKernelStartStep;
  let smokeTorchVariant: TorchShimVariant = opts.smokeTorchVariant ?? 'pytorch2';
  let formalProducedFileName = opts.formalProducedFileName ?? 'formal_lora_step_0400.safetensors';
  let formalProducedFillByte = opts.formalProducedFillByte ?? 0x7b;
  let acquireCalls = 0;
  let releaseCalls = 0;
  const releasedSessions: ComputeSession[] = [];
  const smokeExecCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const launchExecCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const driveSyncExecCalls: Array<{ script: string; opts?: ExecOptions }> = [];
  const uploadedPaths: string[] = [];
  let secretsAtLaunchSnapshot: { exists: boolean; sha256: string | null } | null = null;
  let smokeDirsAtLaunchSnapshot: string[] = [];

  const provider: ComputeProvider = {
    id: 'mock.compute',
    displayName: 'Offline Sandbox GPU',
    getOverview: async () => ({
      providerId: 'mock.compute',
      connected: true,
      canMutate: true,
      accounts: [{ id: 'acc-iso', label: 'Offline Iso', active: true, balanceCu: 100 }],
      sessions: opts.liveSessions ? structuredClone(opts.liveSessions) : [],
      forwards: [],
    }),
    acquire: async (req: AcquireGpuRequest) => {
      acquireCalls += 1;
      const matched = req.reuseSession
        ? (opts.liveSessions ?? []).find((s) => s.name === req.reuseSession)
        : undefined;
      const hw = matched?.hardware ?? opts.acquireSessionOverride?.hardware ?? req.hardware;
      const gpuName = matched?.gpuName ?? opts.acquireSessionOverride?.gpuName;
      return {
        id: matched?.id ?? opts.acquireSessionOverride?.id ?? `sess-iso-${acquireCalls}`,
        name: req.reuseSession || opts.acquireSessionOverride?.name || `mock-iso-gpu-${acquireCalls}`,
        providerId: 'mock.compute',
        hardware: hw,
        gpuName,
        vramMib: matched?.vramMib ?? opts.acquireSessionOverride?.vramMib ?? defaultVramMibForHardware(hw, gpuName),
        status: 'running',
        reused: Boolean(req.reuseSession || matched?.reused || opts.acquireSessionOverride?.reused),
      };
    },
    release: async (session) => {
      releaseCalls += 1;
      releasedSessions.push(structuredClone(session));
    },
    extend: async () => ({ ok: true }),
    exec: async (session, script, execOpts): Promise<ExecResult> => {
      if (script.includes('STELAXIS_DELIVERY_INVENTORY:BEGIN')) return sandbox.execDriveSyncScript(script);
      if (isVramProbeScript(script)) {
        const vramMib = session.vramMib ?? defaultVramMibForHardware(session.hardware, session.gpuName);
        return { ok: true, exitCode: 0, stdout: `${vramMib}\n`, stderr: '' };
      }
      if (isDiskCheckScript(script)) {
        const freeBytes = 120 * 1024 ** 3;
        const freeKb = Math.floor(freeBytes / 1024);
        const out = script.includes('-k')
          ? `Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay ${freeKb + 1024} 1024 ${freeKb} 1% /content\n`
          : `Filesystem 1B-blocks Used Available Capacity Mounted on\noverlay ${freeBytes + 1048576} 1048576 ${freeBytes} 1% /content\n`;
        return { ok: true, exitCode: 0, stdout: out, stderr: '' };
      }
      if (script.startsWith('mkdir -p ')) {
        const matches = script.match(/\/content\/[^\s'"]+/g) ?? [];
        for (const m of matches) sandbox.ensureVirtualDir(m);
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (script.startsWith('chmod ')) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (isLaunchScript(script)) {
        launchExecCalls.push({ script, opts: execOpts });
        const runDirMatch = /\/content\/runs\/[^/\s'"]+/.exec(script);
        if (runDirMatch) {
          const vRunDir = runDirMatch[0];
          const localRunDir = sandbox.toLocalPath(vRunDir);
          const localSecrets = path.join(localRunDir, 'secrets.env');
          secretsAtLaunchSnapshot = fs.existsSync(localSecrets)
            ? { exists: true, sha256: sha256File(localSecrets) }
            : { exists: false, sha256: null };
          smokeDirsAtLaunchSnapshot = fs.existsSync(localRunDir)
            ? fs.readdirSync(localRunDir).filter((n) => n.startsWith('.stelaxis_smoke_'))
            : [];
          const formalOutFile = `${vRunDir}/output/${formalProducedFileName}`;
          sandbox.writeVirtualFile(formalOutFile, makeMiniSafetensors(96, formalProducedFillByte));
          const targetSteps = runMap.get(path.posix.basename(vRunDir))?.config.steps ?? 400;
          sandbox.writeVirtualFile(
            `${vRunDir}/train.log`,
            `${targetSteps}/${targetSteps} [00:08<00:00, 0.02s/it, loss: 0.031]\n`,
          );
          if (fs.existsSync(localSecrets)) fs.rmSync(localSecrets, { force: true });
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (script.startsWith('rm -f ')) {
        const matches = script.match(/\/content\/[^\s'"]+/g) ?? [];
        for (const m of matches) {
          const local = sandbox.toLocalPath(m);
          if (fs.existsSync(local)) fs.rmSync(local, { force: true });
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (isSmokeScript(script)) {
        smokeExecCalls.push({ script, opts: execOpts });
        return sandbox.execSmokeScript(script, {
          mode: smokeMode,
          torchVariant: smokeTorchVariant,
          ...(smokeKernelStartStep !== undefined ? { kernelStartStep: smokeKernelStartStep } : {}),
        });
      }
      if (isDriveSyncScript(script)) {
        driveSyncExecCalls.push({ script, opts: execOpts });
        return sandbox.execDriveSyncScript(script);
      }
      if (script.includes('STELAXIS_POLL:')) {
        const runDir = /\/content\/runs\/[^/\s'"]+/.exec(script)?.[0];
        if (!runDir) return { ok: false, exitCode: 1, stdout: '', stderr: 'Missing sandbox run directory' };
        const chunk = fs.readFileSync(sandbox.toLocalPath(`${runDir}/train.log`), 'utf8');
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
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    uploadFile: async (_session, localPath, remotePath) => {
      uploadedPaths.push(remotePath);
      const raw = fs.readFileSync(localPath);
      if (remotePath.endsWith('job_config.yaml')) {
        sandbox.writeVirtualFile(remotePath, sandbox.mapScriptForSandbox(raw.toString('utf8')));
      } else {
        sandbox.writeVirtualFile(remotePath, raw);
      }
    },
    downloadFile: async (_session, remotePath, localPath) => {
      fs.copyFileSync(sandbox.toLocalPath(remotePath), localPath);
    },
    packAndUploadDir: async (_session, localDir, remoteDir) => {
      const target = sandbox.ensureVirtualDir(remoteDir);
      fs.cpSync(localDir, target, { recursive: true });
      const files = listFilesRecursive(target);
      return { fileCount: files.length, archiveBytes: 4096 };
    },
    downloadAndExtractDir: async (_session, remoteDir, localDir) => {
      const src = sandbox.toLocalPath(remoteDir);
      fs.mkdirSync(localDir, { recursive: true });
      fs.cpSync(src, localDir, { recursive: true });
      const files = listFilesRecursive(localDir);
      return { downloadedBytes: 1024 * Math.max(1, files.length), fileCount: files.length };
    },
    mountStorage: async () => {
      sandbox.ensureVirtualDir('/content/drive/MyDrive');
      return { ok: true, mountPath: '/content/drive' };
    },
    openPortForward: async () => {
      throw new Error('not used');
    },
    closePortForward: async () => undefined,
  };

  const allDisposables: Disposable[] = [];
  const trainerRoutes = new Map<string, PluginRouteDefinition>();
  const coreSettings: Record<string, unknown> = {
    outputDir: localOutputRoot,
    ...(opts.hfToken !== undefined ? { hfToken: opts.hfToken } : { hfToken: 'hf_isolation_main_token_987654' }),
  };

  const makePluginCtx = (
    manifest: PluginManifest,
    pluginRootDir: string,
    pluginDataDir: string,
    captureRoutes: boolean,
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
        if (captureRoutes) trainerRoutes.set(`${route.method} ${route.path}`, route);
        return { dispose: () => { if (captureRoutes) trainerRoutes.delete(`${route.method} ${route.path}`); } };
      },
      registerInterval: () => ({ dispose: () => undefined }),
      registerDiagnostic: () => ({ dispose: () => undefined }),
    };
    allDisposables.push({ dispose: () => { while (subscriptions.length > 0) subscriptions.pop()?.dispose(); } });
    return ctx;
  };

  allDisposables.push(registry.registerComputeProvider(provider));
  allDisposables.push(
    registry.registerStorageProvider({
      id: 'stelaxis.storage-cloud',
      displayName: 'Offline Storage Cloud',
      ensureAssetsOnSession: async (req: EnsureAssetsRequest): Promise<EnsureAssetsResult> => {
        const resolvedPaths: Record<string, string> = {};
        for (const asset of req.assets) {
          resolvedPaths[asset.role] = `${req.remoteTargetDir}/${asset.role}.safetensors`;
        }
        return { ok: true, resolvedPaths, cacheHits: req.assets.length, downloadedBytes: 0, elapsedMs: 60 };
      },
      listCachedModels: async () => [],
      evictCacheEntry: async () => false,
      archiveArtifacts: async () => ({ ok: true, destinations: [] }),
      checkSourceAccess: async (_checkOpts: SourceAccessCheckOptions): Promise<SourceAccessCheckResult> => ({
        ok: true,
        detail: 'ok',
      }),
    }),
  );

  const ds = await loadRealSiblingPlugin('dataset-studio');
  await ds.plugin.activate(makePluginCtx(ds.manifest, ds.rootDir, path.join(appDataRoot, 'plugins', ds.manifest.id), false));
  const headless = await loadRealSiblingPlugin('engine-headless-lora');
  await headless.plugin.activate(makePluginCtx(headless.manifest, headless.rootDir, headlessDataDir, false));

  const trainerManifest = JSON.parse(fs.readFileSync(path.join(TRAINER_PLUGIN_ROOT, 'stelaxis.plugin.json'), 'utf8')) as PluginManifest;
  await trainerPlugin.activate(compatHarness(makePluginCtx(trainerManifest, TRAINER_PLUGIN_ROOT, trainerDataDir, true)));

  const invokeTrainer = async <T = Record<string, unknown>>(
    method: PluginRouteDefinition['method'],
    routePath: string,
    callOpts: { body?: unknown; params?: Record<string, string>; query?: Record<string, string | undefined> } = {},
  ): Promise<RouteResponse<T>> => {
    const route = trainerRoutes.get(`${method} ${routePath}`);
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

  const waitForRunTerminal = async (runId: string, timeoutMs = 35_000): Promise<RunRecord> => {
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
  };
  activeCleanups.push(cleanup);

  return {
    rootDir,
    trainerDataDir,
    localOutputRoot,
    registry,
    runs,
    events,
    deliveredEvents,
    get acquireCalls() { return acquireCalls; },
    get releaseCalls() { return releaseCalls; },
    releasedSessions,
    smokeExecCalls,
    launchExecCalls,
    driveSyncExecCalls,
    uploadedPaths,
    get secretsAtLaunchSnapshot() { return secretsAtLaunchSnapshot; },
    get smokeDirsAtLaunchSnapshot() { return smokeDirsAtLaunchSnapshot; },
    invokeTrainer,
    waitForRunTerminal,
    setSmokeMode: (m) => { smokeMode = m; },
    setSmokeKernelStartStep: (s) => { smokeKernelStartStep = s; },
    setSmokeTorchVariant: (v) => { smokeTorchVariant = v; },
    setFormalProducedFile: (fileName, fillByte = 0x7b) => {
      formalProducedFileName = fileName;
      formalProducedFillByte = fillByte;
    },
    resetCounters: () => {
      acquireCalls = 0;
      releaseCalls = 0;
      releasedSessions.length = 0;
      smokeExecCalls.length = 0;
      launchExecCalls.length = 0;
      driveSyncExecCalls.length = 0;
      uploadedPaths.length = 0;
      deliveredEvents.length = 0;
      secretsAtLaunchSnapshot = null;
      smokeDirsAtLaunchSnapshot = [];
    },
    cleanup,
  };
}

function baseStartPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobName: 'smoke_iso_job',
    engineId: 'stelaxis.engine-headless-lora',
    profileId: 'anima',
    datasetId: 'iso_ds',
    providerId: 'mock.compute',
    hardware: 'L4',
    steps: 400,
    resolution: 1024,
    batchSize: 1,
    loraRank: 32,
    quantizeMode: 'qfloat8',
    cacheTextEmbeddings: false,
    autoStopOnFinish: true,
    ...overrides,
  };
}

async function prepareHeadlessEngineForDirectExec(sandbox: OfflineSmokeSandbox): Promise<{
  engine: TrainingEngine;
  profile: ModelProfile;
}> {
  const headlessRoot = makeTmpDir('direct-engine');
  const loaded = await loadRealSiblingPlugin('engine-headless-lora');
  let registered: TrainingEngine | null = null;
  const subs: Disposable[] = [];
  const fakeCtx = {
    pluginId: loaded.manifest.id,
    manifest: loaded.manifest,
    rootDir: loaded.rootDir,
    dataDir: headlessRoot,
    appDataRoot: headlessRoot,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    events: { emit: () => undefined, on: () => ({ dispose: () => undefined }) },
    settings: {
      getAll: () => ({}),
      get: <T = unknown>(_k: string, fb?: T): T => fb as T,
      set: () => undefined,
      getCore: <T = unknown>(_k: string, fb?: T): T => fb as T,
    },
    registry: {
      registerTrainingEngine: (e: TrainingEngine) => { registered = e; return { dispose: () => undefined }; },
    },
    runs: {},
    subscriptions: subs,
    registerRoute: () => ({ dispose: () => undefined }),
    registerInterval: () => ({ dispose: () => undefined }),
    registerDiagnostic: () => ({ dispose: () => undefined }),
  } as unknown as PluginContext;
  await loaded.plugin.activate(fakeCtx);
  activeCleanups.push(() => { while (subs.length > 0) subs.pop()?.dispose(); });
  if (!registered) throw new Error('Failed to register stelaxis.engine-headless-lora');
  const engine = registered as TrainingEngine;
  const profiles = await engine.listModelProfiles!();
  const profile = profiles.find((p) => p.id === 'anima') ?? profiles[0]!;
  sandbox.ensureVirtualDir('/content/runs');
  return { engine, profile };
}

function stageFormalRunInSandbox(
  sandbox: OfflineSmokeSandbox,
  engine: TrainingEngine,
  spec: TrainJobSpec,
  runCtx: RemoteTrainContext,
): {
  formalCfgPath: string;
  formalCfgSha: string;
  mainSecretsPath: string;
  mainSecretsSha: string;
  smokeSecretsPath: string;
  formalCkptPath: string;
  formalCkptSha: string;
  resumeCkptPath: string;
  resumeCkptSha: string;
  driveCkptPath: string;
  driveCkptSha: string;
} {
  sandbox.ensureVirtualDir(runCtx.remoteRunDir);
  sandbox.ensureVirtualDir(runCtx.remoteDatasetDir);
  sandbox.ensureVirtualDir(runCtx.remoteOutputDir);
  sandbox.writeVirtualFile(`${runCtx.remoteDatasetDir}/img_01.png`, createValidPngBuffer(512, 512));
  sandbox.writeVirtualFile(`${runCtx.remoteDatasetDir}/img_01.txt`, 'sks_char, test');

  const files = engine.buildJobFiles(spec, runCtx);
  let formalCfgPath = '';
  for (const f of files) {
    const written = sandbox.writeVirtualFile(f.remotePath, sandbox.mapScriptForSandbox(f.content));
    if (f.remotePath.endsWith('job_config.yaml')) formalCfgPath = written;
  }

  const mainSecretsPath = sandbox.writeVirtualFile(
    `${runCtx.remoteRunDir}/secrets.env`,
    "export HF_TOKEN='hf_main_credentials_must_survive_0034'\n",
  );
  const smokeSecretsPath = sandbox.writeVirtualFile(
    `${runCtx.remoteRunDir}/smoke_secrets.env`,
    "export HF_TOKEN='hf_smoke_ephemeral_token_0034'\n",
  );
  const formalCkptPath = sandbox.writeVirtualFile(
    `${runCtx.remoteOutputDir}/${spec.jobName}/formal_step_0200.safetensors`,
    makeMiniSafetensors(80, 0x33),
  );
  const resumeVirtualPath =
    spec.resumeCheckpointPath && spec.resumeCheckpointPath.startsWith('/content/')
      ? spec.resumeCheckpointPath
      : `${runCtx.remoteRunDir}/resume/step_0300.safetensors`;
  const resumeCkptPath = sandbox.writeVirtualFile(resumeVirtualPath, makeMiniSafetensors(72, 0x44));
  const driveDir = runCtx.driveOutputDir ?? `/content/drive/MyDrive/ai-toolkit/output/${spec.jobName}__${runCtx.runId}`;
  const driveCkptPath = sandbox.writeVirtualFile(
    `${driveDir}/formal_step_0200.safetensors`,
    makeMiniSafetensors(80, 0x33),
  );

  return {
    formalCfgPath,
    formalCfgSha: sha256File(formalCfgPath),
    mainSecretsPath,
    mainSecretsSha: sha256File(mainSecretsPath),
    smokeSecretsPath,
    formalCkptPath,
    formalCkptSha: sha256File(formalCkptPath),
    resumeCkptPath,
    resumeCkptSha: sha256File(resumeCkptPath),
    driveCkptPath,
    driveCkptSha: sha256File(driveCkptPath),
  };
}

function makeDirectSpec(engineId: string, profileId: string, runId: string, datasetRemotePath: string, resumeCheckpointPath?: string): TrainJobSpec {
  return {
    runId,
    jobName: `job_${runId.replace(/[^a-zA-Z0-9_]/g, '_')}`,
    engineId,
    recipeId: profileId,
    datasetId: 'iso_ds',
    datasetName: 'iso_ds',
    datasetRemotePath,
    triggerWord: 'sks_char',
    steps: 1000,
    learningRate: 0.0001,
    loraRank: 32,
    batchSize: 1,
    gradAccum: 2,
    saveEvery: 100,
    resolution: 1024,
    disableSampling: false,
    cacheTextEmbeddings: false,
    ...(resumeCheckpointPath ? { resumeCheckpointPath } : {}),
    extraConfig: { sampleEvery: 50, samplePrompts: ['sks_char portrait'] },
  };
}

describe('P14 0034 offline real-execution smoke isolation (Git Bash + python -I -S + countable PyTorch/BaseSDTrainProcess shims)', () => {
  it(
    '1) real 1-step positive (start=0): genuine countable forward+backward+optimizer hooks under python -I -S, zero fake variable, executedSteps=1 totalSteps=1, isolated .stelaxis_smoke_<id>, real cuda_max_memory peak',
    async () => {
      const sandbox = createOfflineSmokeSandbox('real-1step-0');
      const { engine, profile } = await prepareHeadlessEngineForDirectExec(sandbox);

      const runId = 'iso-run-real-1step';
      const remoteRunDir = `/content/runs/${runId}`;
      const formalRunCtx: RemoteTrainContext = {
        runId,
        remoteRunDir,
        remoteDatasetDir: `${remoteRunDir}/dataset`,
        remoteOutputDir: `${remoteRunDir}/output`,
        remoteSecretsPath: `${remoteRunDir}/secrets.env`,
        driveOutputDir: `/content/drive/MyDrive/ai-toolkit/output/iso_formal__${runId}`,
        hfToken: 'hf_smoke_ephemeral_token_0034',
      };
      const smokeRunCtx: RemoteTrainContext = {
        ...formalRunCtx,
        remoteSecretsPath: `${remoteRunDir}/smoke_secrets.env`,
      };
      const spec = makeDirectSpec(engine.id, profile.id, runId, formalRunCtx.remoteDatasetDir);

      const staged = stageFormalRunInSandbox(sandbox, engine, spec, formalRunCtx);
      const specExtraBefore = structuredClone(spec.extraConfig);

      let capturedRawScript = '';
      let capturedStdout = '';
      const execLogs: string[] = [];

      const smokeRes = await executeCloudSmokeTest({
        enableSmokeTest: true,
        provider: {
          exec: async (_s, script) => {
            capturedRawScript = script;
            const res = await sandbox.execSmokeScript(script, { mode: 'normal' });
            capturedStdout = res.stdout;
            return res;
          },
        } as ComputeProvider,
        session: {
          id: 'sess-iso-1',
          name: 'mock-l4-1',
          providerId: 'mock.compute',
          hardware: 'L4',
          vramMib: 24576,
          status: 'running',
        },
        engine,
        profile,
        hardware: 'L4',
        gpuVramGb: 24,
        remoteSpec: spec,
        runCtx: smokeRunCtx,
        onLog: (_lvl, line) => execLogs.push(line),
        secretsToRedact: ['hf_smoke_ephemeral_token_0034', 'hf_main_credentials_must_survive_0034'],
      });

      expect(spec.extraConfig).toEqual(specExtraBefore);
      expect(spec.extraConfig?.[INTERNAL_SMOKE_PROBE_ID_KEY]).toBeUndefined();

      expect(capturedRawScript).toContain('.stelaxis_smoke_');
      expect(capturedRawScript).toContain(SMOKE_RESULT_PREFIX);
      expect(capturedRawScript).toMatch(/trap\s+\S+\s+.*\bEXIT\b.*\bINT\b.*\bTERM\b|trap\s+\S+\s+.*\bTERM\b/);

      expect(smokeRes.ok).toBe(true);
      expect(smokeRes.executed).toBe(true);
      expect(smokeRes.executedSteps).toBe(1);
      expect(smokeRes.startStep).toBe(0);
      expect(smokeRes.endStep).toBe(1);
      expect(smokeRes.totalSteps).toBe(1);
      expect(smokeRes.stepEvidenceSource).toBe('pytorch_hooks');
      expect(smokeRes.probeId).toMatch(/^smoke-/);
      expect(smokeRes.peakVramSource).toBe('cuda_max_memory');
      expect(smokeRes.peakVramSource).not.toBe('total_memory');
      expect(smokeRes.peakVramGb!).toBeCloseTo(REAL_PEAK_RESERVED_GB, 1);
      expect(smokeRes.peakVramGb!).not.toBeCloseTo(TOTAL_MEMORY_GB, 1);
      expect(smokeRes.stepDurationSec).toBeGreaterThan(0);
      expect(smokeRes.isolatedOutputDir).toContain(`.stelaxis_smoke_${smokeRes.probeId!}`);
      expect(smokeRes.isolatedOutputDir).not.toContain(formalRunCtx.remoteOutputDir);

      const records = extractSmokeRecords(capturedStdout);
      expect(records.length).toBe(1);
      const rec = records[0]!;
      expect(rec.version).toBe(1);
      expect(rec.kind).toBe('one_step_train');
      expect(rec.status).toBe('ok');
      expect(rec.runId).toBe(runId);
      expect(rec.probeId).toBe(smokeRes.probeId);
      expect(rec.cuda).toBe(true);
      expect(rec.executedSteps).toBe(1);
      expect(rec.startStep).toBe(0);
      expect(rec.endStep).toBe(1);
      expect(rec.totalSteps).toBe(1);
      expect(rec.forwardSteps).toBe(1);
      expect(rec.backwardSteps).toBe(1);
      expect(rec.optimizerSteps).toBe(1);
      expect(rec.stepEvidenceSource).toBe('pytorch_hooks');
      expect(rec.peakVramSource).toBe('cuda_max_memory');
      expect(rec.savedCheckpoints ?? 0).toBe(0);

      const directVerify = parseAndVerifySmokeCompletion({
        stdout: capturedStdout,
        stderr: '',
        expectedRunId: runId,
        expectedProbeId: smokeRes.probeId!,
        formalOutputDir: formalRunCtx.remoteOutputDir,
        driveOutputDir: formalRunCtx.driveOutputDir,
        gpuTotalVramGb: TOTAL_MEMORY_GB,
      });
      expect(directVerify.ok).toBe(true);

      const telemetry = sandbox.readTelemetry();
      expect(telemetry.pythonIsolated).toBe(true);
      expect(telemetry.pythonNoSite).toBe(true);
      expect(telemetry.hasFakeExecutedStepsVar).toBe(false);
      expect(telemetry.resetPeakCalls).toBeGreaterThanOrEqual(1);
      expect(Boolean(telemetry.maxAllocatedQueried || telemetry.maxReservedQueried)).toBe(true);
      expect(telemetry.runPyInvoked).toBe(1);
      expect(telemetry.cfgStepsInYaml).toBe(1);
      expect(telemetry.executedStepNumbers).toEqual([1]);
      expect(telemetry.forwardCalls).toBe(1);
      expect(telemetry.backwardCalls).toBe(1);
      expect(telemetry.optimizerStepCalls).toBe(1);
      expect(telemetry.totalParamUpdates).toBe(1);
      expect(telemetry.hfTokenSeen).toBe('hf_smoke_ephemeral_token_0034');

      const smokeDoc = telemetry.loadedConfig!;
      expect(smokeDoc.config?.name).toMatch(/^__stelaxis_smoke__/);
      expect(smokeDoc.config?.name).toContain(smokeRes.probeId!);
      expect(smokeDoc.config?.name).not.toBe(spec.jobName);
      const proc = smokeDoc.config?.process?.[0]!;
      expect(proc.training_folder).toContain(`.stelaxis_smoke_${smokeRes.probeId!}`);
      expect(proc.training_folder).not.toBe(formalRunCtx.remoteOutputDir);
      expect(proc.train?.steps).toBe(1);
      expect(proc.save?.save_every).toBe(1_000_000);
      expect(proc.save?.max_step_saves_to_keep).toBe(0);
      expect(proc.save?.save_final).toBe(false);
      expect(proc.save?.save_on_exit).toBe(false);
      expect(proc.train?.disable_sampling).toBe(true);
      expect(proc.sample?.sample_every).toBeGreaterThanOrEqual(999_999);
      expect(proc.sample?.prompts).toEqual([]);
      expect(proc.auto_resume ?? proc.train?.auto_resume).toBeFalsy();
      expect(proc.resume_from_checkpoint ?? proc.train?.resume_from_checkpoint).toBeFalsy();

      const localRunDir = sandbox.toLocalPath(remoteRunDir);
      expect(fs.readdirSync(localRunDir).filter((n) => n.startsWith('.stelaxis_smoke_'))).toEqual([]);
      expect(fs.existsSync(staged.smokeSecretsPath)).toBe(false);
      expect(fs.existsSync(staged.mainSecretsPath)).toBe(true);
      expect(sha256File(staged.mainSecretsPath)).toBe(staged.mainSecretsSha);
      expect(sha256File(staged.formalCfgPath)).toBe(staged.formalCfgSha);
      expect(sha256File(staged.formalCkptPath)).toBe(staged.formalCkptSha);
      expect(sha256File(staged.resumeCkptPath)).toBe(staged.resumeCkptSha);
      expect(sha256File(staged.driveCkptPath)).toBe(staged.driveCkptSha);

      const joinedLogs = execLogs.join('\n');
      expect(joinedLogs).not.toContain('hf_smoke_ephemeral_token_0034');
      expect(joinedLogs).not.toContain('hf_main_credentials_must_survive_0034');
    },
    45_000,
  );

  const fakeRejectionCases: ReadonlyArray<{ mode: SmokeShimMode; label: string }> = [
    { mode: 'alloc_only', label: '1GiB VRAM alloc only without training' },
    { mode: 'pass_no_report', label: 'no-op pass without report' },
    { mode: 'explicit_zero', label: 'explicit __stelaxis_smoke_executed_steps__ = 0' },
    { mode: 'early_exit_0', label: 'early raise SystemExit(0)' },
    { mode: 'forged_var', label: 'forged __stelaxis_smoke_executed_steps__ = 1 without training' },
  ];

  for (const { mode, label } of fakeRejectionCases) {
    it(
      `2-${mode}) fake/zero/no-train rejection (${label}): blocked end-to-end with launch=0, delivery=0, smokeSeen=false, L4 release=0, G4/RTX PRO 6000/reused release=0`,
      async () => {
        const sandbox = createOfflineSmokeSandbox(`rej-${mode.slice(0, 6)}`);
        const g4Session: ComputeSession = {
          id: `sess-g4-rej-${mode}`,
          name: 'g4-rtx-pro-6000-guard',
          providerId: 'mock.compute',
          hardware: 'G4',
          gpuName: 'NVIDIA RTX PRO 6000 Blackwell',
          vramMib: 98304,
          status: 'running',
          reused: true,
        };
        const world = await createIsolationWorld({
          sandbox,
          smokeMode: mode,
          liveSessions: [g4Session],
        });

        // Disposable new L4 card
        const startL4 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
          body: baseStartPayload({
            jobName: `rej_l4_${mode}`,
            hardware: 'L4',
            autoStopOnFinish: true,
            enableSmokeTest: true,
          }),
        });
        expect(startL4.status, `${label} L4 HTTP`).toBe(200);
        const runL4 = await world.waitForRunTerminal(startL4.body.run!.id);

        expect(runL4.status, `${label} L4 status`).toBe('failed');
        expect(world.smokeExecCalls.length, `${label} L4 smokeExec`).toBe(1);
        expect(world.launchExecCalls.length, `${label} L4 launch`).toBe(0);
        expect(world.deliveredEvents.length, `${label} L4 delivery`).toBe(0);
        expect(world.releaseCalls, `${label} L4 release`).toBe(0);

        const telL4 = sandbox.readTelemetry();
        expect(telL4.pythonIsolated, `${label} python -I`).toBe(true);
        expect(telL4.pythonNoSite, `${label} python -S`).toBe(true);
        expect(telL4.runPyInvoked, `${label} runPyInvoked`).toBe(1);
        expect(telL4.totalParamUpdates, `${label} paramUpdates`).toBe(0);

        const mL4 = runL4.metrics as { smokeSummary?: SmokeTestResult };
        expect(mL4.smokeSummary?.ok, `${label} L4 smokeSummary.ok`).toBe(false);
        expect(mL4.smokeSummary?.executed, `${label} L4 smokeSummary.executed`).toBe(true);
        expect(mL4.smokeSummary?.executedSteps ?? 0, `${label} L4 executedSteps`).toBe(0);

        const catL4 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
        expect(catL4.body.smokeSeenProfileIds ?? [], `${label} L4 smokeSeen`).not.toContain('anima');

        const histL4 = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
        expect(histL4.body.runs.length, `${label} L4 total history`).toBe(1);
        expect(histL4.body.runs.filter((r) => r.status === 'completed').length, `${label} L4 completed history`).toBe(0);
        expect(histL4.body.runs.filter((r) => r.canResume || r.latestCheckpoint !== null).length, `${label} L4 resumable history`).toBe(0);
        const l4HistItem = histL4.body.runs.find((r) => r.id === runL4.id);
        expect(l4HistItem?.latestCheckpoint).toBeNull();
        expect(l4HistItem?.canResume).toBe(false);

        // Protected G4 / RTX PRO 6000 / reused session
        world.resetCounters();
        const startG4 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
          body: baseStartPayload({
            jobName: `rej_g4_${mode}`,
            hardware: 'G4',
            reuseSession: 'g4-rtx-pro-6000-guard',
            autoStopOnFinish: true,
            enableSmokeTest: true,
          }),
        });
        expect(startG4.status, `${label} G4 HTTP`).toBe(200);
        const runG4 = await world.waitForRunTerminal(startG4.body.run!.id);

        expect(runG4.status, `${label} G4 status`).toBe('failed');
        expect(world.smokeExecCalls.length, `${label} G4 smokeExec`).toBe(1);
        expect(world.launchExecCalls.length, `${label} G4 launch`).toBe(0);
        expect(world.deliveredEvents.length, `${label} G4 delivery`).toBe(0);
        expect(world.releaseCalls, `${label} G4 release`).toBe(0);

        const mG4 = runG4.metrics as { smokeSummary?: SmokeTestResult };
        expect(mG4.smokeSummary?.ok, `${label} G4 smokeSummary.ok`).toBe(false);
        const catG4 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
        expect(catG4.body.smokeSeenProfileIds ?? [], `${label} G4 smokeSeen`).not.toContain('anima');
        const histG4 = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
        expect(histG4.body.runs.length, `${label} G4 total history`).toBe(2);
        expect(histG4.body.runs.filter((r) => r.canResume || r.latestCheckpoint !== null).length).toBe(0);
      },
      90_000,
    );
  }

  it(
    '3) twoSteps attempt: intercepts step 2 BEFORE execution (step2Backward=0, step2Optimizer=0, totalParamUpdates=1), returns SMOKE_EXTRA_STEPS, blocks launch/delivery/smokeSeen (L4 release=0, G4/reused release=0)',
    async () => {
      const sandbox = createOfflineSmokeSandbox('two-steps');
      const { engine, profile } = await prepareHeadlessEngineForDirectExec(sandbox);

      const runId = 'iso-run-two-steps';
      const remoteRunDir = `/content/runs/${runId}`;
      const formalRunCtx: RemoteTrainContext = {
        runId,
        remoteRunDir,
        remoteDatasetDir: `${remoteRunDir}/dataset`,
        remoteOutputDir: `${remoteRunDir}/output`,
        remoteSecretsPath: `${remoteRunDir}/secrets.env`,
        driveOutputDir: `/content/drive/MyDrive/ai-toolkit/output/two_steps__${runId}`,
      };
      const smokeRunCtx: RemoteTrainContext = { ...formalRunCtx, remoteSecretsPath: `${remoteRunDir}/smoke_secrets.env` };
      const spec = makeDirectSpec(engine.id, profile.id, runId, formalRunCtx.remoteDatasetDir);
      const staged = stageFormalRunInSandbox(sandbox, engine, spec, formalRunCtx);

      // 1) Direct executeCloudSmokeTest check
      const directRes = await executeCloudSmokeTest({
        enableSmokeTest: true,
        provider: {
          exec: async (_s, script) => sandbox.execSmokeScript(script, { mode: 'two_steps' }),
        } as ComputeProvider,
        session: { id: 'sess-2step', name: 'mock-l4-2step', providerId: 'mock.compute', hardware: 'L4', vramMib: 24576, status: 'running' },
        engine,
        profile,
        hardware: 'L4',
        gpuVramGb: 24,
        remoteSpec: spec,
        runCtx: smokeRunCtx,
      });

      expect(directRes.ok).toBe(false);
      expect(directRes.executed).toBe(true);
      expect(directRes.code).toBe('SMOKE_EXTRA_STEPS');
      expect(directRes.executedSteps).toBe(2);

      const telDirect = sandbox.readTelemetry();
      expect(telDirect.pythonIsolated).toBe(true);
      expect(telDirect.pythonNoSite).toBe(true);
      expect(telDirect.step1BackwardExecuted).toBe(1);
      expect(telDirect.step1OptimizerExecuted).toBe(1);
      expect(telDirect.step2BackwardExecuted).toBe(0);
      expect(telDirect.step2OptimizerExecuted).toBe(0);
      expect(telDirect.totalParamUpdates).toBe(1);
      expect(telDirect.executedStepNumbers).toEqual([1]);

      expect(fs.readdirSync(sandbox.toLocalPath(remoteRunDir)).filter((n) => n.startsWith('.stelaxis_smoke_'))).toEqual([]);
      expect(sha256File(staged.mainSecretsPath)).toBe(staged.mainSecretsSha);
      expect(sha256File(staged.formalCkptPath)).toBe(staged.formalCkptSha);

      // 2) Full trainer-studio POST /start (L4 disposable vs G4/reused)
      const g4Session: ComputeSession = {
        id: 'sess-g4-2step',
        name: 'g4-2step-keep',
        providerId: 'mock.compute',
        hardware: 'G4',
        gpuName: 'NVIDIA RTX PRO 6000',
        vramMib: 98304,
        status: 'running',
        reused: true,
      };
      const world = await createIsolationWorld({
        sandbox,
        smokeMode: 'two_steps',
        liveSessions: [g4Session],
      });

      const startL4 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({ jobName: 'two_step_l4', hardware: 'L4', autoStopOnFinish: true, enableSmokeTest: true }),
      });
      expect(startL4.status).toBe(200);
      const runL4 = await world.waitForRunTerminal(startL4.body.run!.id);
      expect(runL4.status).toBe('failed');
      expect(world.smokeExecCalls.length).toBe(1);
      expect(world.launchExecCalls.length).toBe(0);
      expect(world.deliveredEvents.length).toBe(0);
      expect(world.releaseCalls).toBe(0);
      const mL4 = runL4.metrics as { smokeSummary?: SmokeTestResult };
      expect(mL4.smokeSummary?.ok).toBe(false);
      expect(mL4.smokeSummary?.code).toBe('SMOKE_EXTRA_STEPS');
      const telL4 = sandbox.readTelemetry();
      expect(telL4.step2BackwardExecuted).toBe(0);
      expect(telL4.step2OptimizerExecuted).toBe(0);
      expect(telL4.totalParamUpdates).toBe(1);

      const catL4 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catL4.body.smokeSeenProfileIds ?? []).not.toContain('anima');
      const histL4 = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
      expect(histL4.body.runs.length).toBe(1);
      expect(histL4.body.runs.filter((r) => r.canResume || r.latestCheckpoint !== null).length).toBe(0);

      world.resetCounters();
      const startG4 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({
          jobName: 'two_step_g4',
          hardware: 'G4',
          reuseSession: 'g4-2step-keep',
          autoStopOnFinish: true,
          enableSmokeTest: true,
        }),
      });
      expect(startG4.status).toBe(200);
      const runG4 = await world.waitForRunTerminal(startG4.body.run!.id);
      expect(runG4.status).toBe('failed');
      expect(world.smokeExecCalls.length).toBe(1);
      expect(world.launchExecCalls.length).toBe(0);
      expect(world.deliveredEvents.length).toBe(0);
      expect(world.releaseCalls).toBe(0);
      const mG4 = runG4.metrics as { smokeSummary?: SmokeTestResult };
      expect(mG4.smokeSummary?.code).toBe('SMOKE_EXTRA_STEPS');
      const catG4 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catG4.body.smokeSeenProfileIds ?? []).not.toContain('anima');
    },
    120_000,
  );

  it(
    '4) resume contrast groups 1 & 2 (start=0, start=8 from-zero 1 step vs live BaseSDTrainProcess step_num=8 -> 8->9 totalSteps=9): verifies exact execution counts and 100% SHA-256 preservation of resume input & main secrets.env',
    async () => {
      const sandbox = createOfflineSmokeSandbox('resume-g12');
      const { engine, profile } = await prepareHeadlessEngineForDirectExec(sandbox);

      const runCase = async (params: {
        runId: string;
        resumePath?: string;
        mode: 'normal' | 'kernel_resume';
        kernelStartStep?: number;
        expectedStart: number;
        expectedEnd: number;
        expectedExecutedList: number[];
        expectedSource: 'pytorch_hooks' | 'ai_toolkit_and_pytorch_hooks';
      }) => {
        const remoteRunDir = `/content/runs/${params.runId}`;
        const formalRunCtx: RemoteTrainContext = {
          runId: params.runId,
          remoteRunDir,
          remoteDatasetDir: `${remoteRunDir}/dataset`,
          remoteOutputDir: `${remoteRunDir}/output`,
          remoteSecretsPath: `${remoteRunDir}/secrets.env`,
          driveOutputDir: `/content/drive/MyDrive/ai-toolkit/output/${params.runId}`,
        };
        const smokeRunCtx: RemoteTrainContext = { ...formalRunCtx, remoteSecretsPath: `${remoteRunDir}/smoke_secrets.env` };
        const spec = makeDirectSpec(engine.id, profile.id, params.runId, formalRunCtx.remoteDatasetDir, params.resumePath);
        const staged = stageFormalRunInSandbox(sandbox, engine, spec, formalRunCtx);

        const res = await executeCloudSmokeTest({
          enableSmokeTest: true,
          provider: {
            exec: async (_s, script) =>
              sandbox.execSmokeScript(script, {
                mode: params.mode,
                ...(params.kernelStartStep !== undefined ? { kernelStartStep: params.kernelStartStep } : {}),
              }),
          } as ComputeProvider,
          session: { id: `sess-${params.runId}`, name: 'mock-l4-res', providerId: 'mock.compute', hardware: 'L4', vramMib: 24576, status: 'running' },
          engine,
          profile,
          hardware: 'L4',
          gpuVramGb: 24,
          remoteSpec: spec,
          runCtx: smokeRunCtx,
        });

        expect(res.ok, params.runId).toBe(true);
        expect(res.executed, params.runId).toBe(true);
        expect(res.executedSteps, params.runId).toBe(1);
        expect(res.startStep, params.runId).toBe(params.expectedStart);
        expect(res.endStep, params.runId).toBe(params.expectedEnd);
        expect(res.totalSteps, params.runId).toBe(params.expectedEnd);
        expect(res.stepEvidenceSource, params.runId).toBe(params.expectedSource);
        expect(res.peakVramSource, params.runId).toBe('cuda_max_memory');

        const tel = sandbox.readTelemetry();
        expect(tel.pythonIsolated, params.runId).toBe(true);
        expect(tel.pythonNoSite, params.runId).toBe(true);
        expect(tel.cfgStepsInYaml, `${params.runId} smoke_config.yaml train.steps`).toBe(1);
        expect(tel.totalParamUpdates, `${params.runId} actual param updates`).toBe(1);
        expect(tel.forwardCalls, params.runId).toBe(1);
        expect(tel.backwardCalls, params.runId).toBe(1);
        expect(tel.optimizerStepCalls, params.runId).toBe(1);
        expect(tel.executedStepNumbers, params.runId).toEqual(params.expectedExecutedList);
        if (params.mode === 'kernel_resume') {
          expect(tel.kernelStartStepObserved, params.runId).toBe(params.expectedStart);
          expect(tel.trainerTargetStepsAfterHook, params.runId).toBe(params.expectedEnd);
          expect(tel.kernelEndStepObserved, params.runId).toBe(params.expectedEnd);
        }

        expect(fs.existsSync(staged.resumeCkptPath)).toBe(true);
        expect(sha256File(staged.resumeCkptPath)).toBe(staged.resumeCkptSha);
        expect(fs.existsSync(staged.mainSecretsPath)).toBe(true);
        expect(sha256File(staged.mainSecretsPath)).toBe(staged.mainSecretsSha);
        expect(sha256File(staged.formalCkptPath)).toBe(staged.formalCkptSha);
        expect(sha256File(staged.formalCfgPath)).toBe(staged.formalCfgSha);
        expect(fs.existsSync(staged.smokeSecretsPath)).toBe(false);
        expect(fs.readdirSync(sandbox.toLocalPath(remoteRunDir)).filter((n) => n.startsWith('.stelaxis_smoke_'))).toEqual([]);
      };

      // Group 1: start=0 (no resume)
      await runCase({
        runId: 'res-start-0',
        mode: 'normal',
        expectedStart: 0,
        expectedEnd: 1,
        expectedExecutedList: [1],
        expectedSource: 'pytorch_hooks',
      });

      // Group 2a: start=8 filename, from-zero init -> MUST run only 1 step (0->1), NEVER 9 steps!
      await runCase({
        runId: 'res-start-8-zero',
        resumePath: '/content/runs/res-start-8-zero/resume/lora_step_0008.safetensors',
        mode: 'normal',
        expectedStart: 0,
        expectedEnd: 1,
        expectedExecutedList: [1],
        expectedSource: 'pytorch_hooks',
      });

      // Group 2b: start=8 filename, live BaseSDTrainProcess confirms step_num=8 -> runs exactly 1 incremental step (8->9, totalSteps=9)
      await runCase({
        runId: 'res-start-8-kernel',
        resumePath: '/content/runs/res-start-8-kernel/resume/lora_step_0008.safetensors',
        mode: 'kernel_resume',
        kernelStartStep: 8,
        expectedStart: 8,
        expectedEnd: 9,
        expectedExecutedList: [9],
        expectedSource: 'ai_toolkit_and_pytorch_hooks',
      });
    },
    120_000,
  );

  it(
    '5) resume contrast groups 3 & 4 (large step 50000 from-zero vs kernel 50000->50001; unreliable fake_step_99999.safetensors from-zero 1 step vs kernel real state 12->13): 100% SHA-256 intact',
    async () => {
      const sandbox = createOfflineSmokeSandbox('resume-g34');
      const { engine, profile } = await prepareHeadlessEngineForDirectExec(sandbox);

      const cases: ReadonlyArray<{
        runId: string;
        resumePath: string;
        mode: 'normal' | 'kernel_resume';
        kernelStartStep?: number;
        expectedStart: number;
        expectedEnd: number;
        expectedExecutedList: number[];
        expectedSource: 'pytorch_hooks' | 'ai_toolkit_and_pytorch_hooks';
      }> = [
        {
          runId: 'res-50000-zero',
          resumePath: '/content/runs/res-50000-zero/resume/lora_step_50000.safetensors',
          mode: 'normal',
          expectedStart: 0,
          expectedEnd: 1,
          expectedExecutedList: [1],
          expectedSource: 'pytorch_hooks',
        },
        {
          runId: 'res-50000-kernel',
          resumePath: '/content/runs/res-50000-kernel/resume/lora_step_50000.safetensors',
          mode: 'kernel_resume',
          kernelStartStep: 50_000,
          expectedStart: 50_000,
          expectedEnd: 50_001,
          expectedExecutedList: [50_001],
          expectedSource: 'ai_toolkit_and_pytorch_hooks',
        },
        {
          runId: 'res-fake99999-zero',
          resumePath: '/content/runs/res-fake99999-zero/resume/fake_step_99999.safetensors',
          mode: 'normal',
          expectedStart: 0,
          expectedEnd: 1,
          expectedExecutedList: [1],
          expectedSource: 'pytorch_hooks',
        },
        {
          runId: 'res-fake99999-kernel12',
          resumePath: '/content/runs/res-fake99999-kernel12/resume/fake_step_99999.safetensors',
          mode: 'kernel_resume',
          kernelStartStep: 12,
          expectedStart: 12,
          expectedEnd: 13,
          expectedExecutedList: [13],
          expectedSource: 'ai_toolkit_and_pytorch_hooks',
        },
      ];

      for (const c of cases) {
        const remoteRunDir = `/content/runs/${c.runId}`;
        const formalRunCtx: RemoteTrainContext = {
          runId: c.runId,
          remoteRunDir,
          remoteDatasetDir: `${remoteRunDir}/dataset`,
          remoteOutputDir: `${remoteRunDir}/output`,
          remoteSecretsPath: `${remoteRunDir}/secrets.env`,
          driveOutputDir: `/content/drive/MyDrive/ai-toolkit/output/${c.runId}`,
        };
        const smokeRunCtx: RemoteTrainContext = { ...formalRunCtx, remoteSecretsPath: `${remoteRunDir}/smoke_secrets.env` };
        const spec = makeDirectSpec(engine.id, profile.id, c.runId, formalRunCtx.remoteDatasetDir, c.resumePath);
        const staged = stageFormalRunInSandbox(sandbox, engine, spec, formalRunCtx);

        const res = await executeCloudSmokeTest({
          enableSmokeTest: true,
          provider: {
            exec: async (_s, script) =>
              sandbox.execSmokeScript(script, {
                mode: c.mode,
                ...(c.kernelStartStep !== undefined ? { kernelStartStep: c.kernelStartStep } : {}),
              }),
          } as ComputeProvider,
          session: { id: `sess-${c.runId}`, name: 'mock-l4-res34', providerId: 'mock.compute', hardware: 'L4', vramMib: 24576, status: 'running' },
          engine,
          profile,
          hardware: 'L4',
          gpuVramGb: 24,
          remoteSpec: spec,
          runCtx: smokeRunCtx,
        });

        expect(res.ok, c.runId).toBe(true);
        expect(res.executed, c.runId).toBe(true);
        expect(res.executedSteps, c.runId).toBe(1);
        expect(res.startStep, c.runId).toBe(c.expectedStart);
        expect(res.endStep, c.runId).toBe(c.expectedEnd);
        expect(res.totalSteps, c.runId).toBe(c.expectedEnd);
        expect(res.stepEvidenceSource, c.runId).toBe(c.expectedSource);

        const tel = sandbox.readTelemetry();
        expect(tel.pythonIsolated, c.runId).toBe(true);
        expect(tel.pythonNoSite, c.runId).toBe(true);
        expect(tel.cfgStepsInYaml, `${c.runId} Block 1 must stay 1`).toBe(1);
        expect(tel.totalParamUpdates, `${c.runId} only 1 update`).toBe(1);
        expect(tel.executedStepNumbers, c.runId).toEqual(c.expectedExecutedList);
        if (c.mode === 'kernel_resume') {
          expect(tel.kernelStartStepObserved, c.runId).toBe(c.expectedStart);
          expect(tel.trainerTargetStepsAfterHook, c.runId).toBe(c.expectedEnd);
          expect(tel.kernelEndStepObserved, c.runId).toBe(c.expectedEnd);
        }

        expect(fs.existsSync(staged.resumeCkptPath)).toBe(true);
        expect(sha256File(staged.resumeCkptPath)).toBe(staged.resumeCkptSha);
        expect(fs.existsSync(staged.mainSecretsPath)).toBe(true);
        expect(sha256File(staged.mainSecretsPath)).toBe(staged.mainSecretsSha);
        expect(sha256File(staged.formalCkptPath)).toBe(staged.formalCkptSha);
        expect(fs.existsSync(staged.smokeSecretsPath)).toBe(false);
        expect(fs.readdirSync(sandbox.toLocalPath(remoteRunDir)).filter((n) => n.startsWith('.stelaxis_smoke_'))).toEqual([]);
      }
    },
    120_000,
  );

  it(
    '6) missing PyTorch hook capability (minimal_no_hooks): returns SMOKE_UNSUPPORTED + disable_smoke without running unprotected run.py, blocks launch/delivery/smokeSeen (L4 release=0, G4/reused release=0)',
    async () => {
      const sandbox = createOfflineSmokeSandbox('no-hooks');
      const { engine, profile } = await prepareHeadlessEngineForDirectExec(sandbox);

      const runId = 'iso-run-no-hooks';
      const remoteRunDir = `/content/runs/${runId}`;
      const formalRunCtx: RemoteTrainContext = {
        runId,
        remoteRunDir,
        remoteDatasetDir: `${remoteRunDir}/dataset`,
        remoteOutputDir: `${remoteRunDir}/output`,
        remoteSecretsPath: `${remoteRunDir}/secrets.env`,
        driveOutputDir: `/content/drive/MyDrive/ai-toolkit/output/no_hooks__${runId}`,
      };
      const smokeRunCtx: RemoteTrainContext = { ...formalRunCtx, remoteSecretsPath: `${remoteRunDir}/smoke_secrets.env` };
      const spec = makeDirectSpec(engine.id, profile.id, runId, formalRunCtx.remoteDatasetDir);
      const staged = stageFormalRunInSandbox(sandbox, engine, spec, formalRunCtx);

      // 1) Direct executeCloudSmokeTest check
      const directRes = await executeCloudSmokeTest({
        enableSmokeTest: true,
        provider: {
          exec: async (_s, script) => sandbox.execSmokeScript(script, { mode: 'normal', torchVariant: 'minimal_no_hooks' }),
        } as ComputeProvider,
        session: { id: 'sess-nohooks', name: 'mock-l4-nh', providerId: 'mock.compute', hardware: 'L4', vramMib: 24576, status: 'running' },
        engine,
        profile,
        hardware: 'L4',
        gpuVramGb: 24,
        remoteSpec: spec,
        runCtx: smokeRunCtx,
      });

      expect(directRes.ok).toBe(false);
      expect(directRes.executed).toBe(false);
      expect(directRes.unsupported).toBe(true);
      expect(directRes.executedSteps).toBe(0);
      expect(directRes.code).toBe('SMOKE_UNSUPPORTED');
      expect(directRes.action?.kind).toBe('disable_smoke');

      const telDirect = sandbox.readTelemetry();
      expect(telDirect.pythonIsolated).toBe(true);
      expect(telDirect.pythonNoSite).toBe(true);
      expect(telDirect.torchVariant).toBe('minimal_no_hooks');
      expect(telDirect.runPyInvoked).toBeUndefined();
      expect(sha256File(staged.mainSecretsPath)).toBe(staged.mainSecretsSha);
      expect(fs.readdirSync(sandbox.toLocalPath(remoteRunDir)).filter((n) => n.startsWith('.stelaxis_smoke_'))).toEqual([]);

      // 2) Full trainer-studio POST /start (L4 disposable vs G4/RTX PRO 6000/reused)
      const g4Session: ComputeSession = {
        id: 'sess-g4-nohooks',
        name: 'g4-nohooks-keep',
        providerId: 'mock.compute',
        hardware: 'G4',
        gpuName: 'NVIDIA RTX PRO 6000',
        vramMib: 98304,
        status: 'running',
        reused: true,
      };
      const world = await createIsolationWorld({
        sandbox,
        smokeMode: 'normal',
        smokeTorchVariant: 'minimal_no_hooks',
        liveSessions: [g4Session],
      });

      const startL4 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({ jobName: 'nohooks_l4', hardware: 'L4', autoStopOnFinish: true, enableSmokeTest: true }),
      });
      expect(startL4.status).toBe(200);
      const runL4 = await world.waitForRunTerminal(startL4.body.run!.id);
      expect(runL4.status).toBe('failed');
      expect(world.smokeExecCalls.length).toBe(1);
      expect(world.launchExecCalls.length).toBe(0);
      expect(world.deliveredEvents.length).toBe(0);
      expect(world.releaseCalls).toBe(0);
      const mL4 = runL4.metrics as { smokeSummary?: SmokeTestResult; preflightAction?: PreflightActionHint };
      expect(mL4.smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
      expect(mL4.smokeSummary?.unsupported).toBe(true);
      expect(mL4.smokeSummary?.action?.kind).toBe('disable_smoke');
      expect(mL4.preflightAction?.kind).toBe('disable_smoke');
      const catL4 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catL4.body.smokeSeenProfileIds ?? []).not.toContain('anima');
      const histL4 = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
      expect(histL4.body.runs.length).toBe(1);
      expect(histL4.body.runs.filter((r) => r.canResume || r.latestCheckpoint !== null).length).toBe(0);

      world.resetCounters();
      const startG4 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({
          jobName: 'nohooks_g4',
          hardware: 'G4',
          reuseSession: 'g4-nohooks-keep',
          autoStopOnFinish: true,
          enableSmokeTest: true,
        }),
      });
      expect(startG4.status).toBe(200);
      const runG4 = await world.waitForRunTerminal(startG4.body.run!.id);
      expect(runG4.status).toBe('failed');
      expect(world.smokeExecCalls.length).toBe(1);
      expect(world.launchExecCalls.length).toBe(0);
      expect(world.deliveredEvents.length).toBe(0);
      expect(world.releaseCalls).toBe(0);
      const mG4 = runG4.metrics as { smokeSummary?: SmokeTestResult; preflightAction?: PreflightActionHint };
      expect(mG4.smokeSummary?.code).toBe('SMOKE_UNSUPPORTED');
      expect(mG4.preflightAction?.kind).toBe('disable_smoke');
      const catG4 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catG4.body.smokeSeenProfileIds ?? []).not.toContain('anima');
    },
    120_000,
  );

  for (const modeCase of [
    { mode: 'oom' as const, label: 'OOM failure', useMainSecretsDirectly: false },
    { mode: 'import_error' as const, label: 'ImportError failure', useMainSecretsDirectly: false },
    { mode: 'sigterm' as const, label: 'SIGTERM mid-run cancellation (with main secrets protection)', useMainSecretsDirectly: true },
  ]) {
    it(
      `7-${modeCase.mode}) cleanup integrity on ${modeCase.label}: removes .stelaxis_smoke_<id> and preserves formal checkpoints, resume input, Drive, and main secrets.env 100% intact`,
      async () => {
        const sandbox = createOfflineSmokeSandbox(`cleanup-${modeCase.mode}`);
        const { engine, profile } = await prepareHeadlessEngineForDirectExec(sandbox);

        const runId = `iso-cleanup-${modeCase.mode}`;
        const remoteRunDir = `/content/runs/${runId}`;
        const formalRunCtx: RemoteTrainContext = {
          runId,
          remoteRunDir,
          remoteDatasetDir: `${remoteRunDir}/dataset`,
          remoteOutputDir: `${remoteRunDir}/output`,
          remoteSecretsPath: `${remoteRunDir}/secrets.env`,
          driveOutputDir: `/content/drive/MyDrive/ai-toolkit/output/cleanup_job__${runId}`,
        };
        const smokeRunCtx: RemoteTrainContext = {
          ...formalRunCtx,
          remoteSecretsPath: modeCase.useMainSecretsDirectly
            ? `${remoteRunDir}/secrets.env`
            : `${remoteRunDir}/smoke_secrets.env`,
        };
        const spec = makeDirectSpec(
          engine.id,
          profile.id,
          runId,
          formalRunCtx.remoteDatasetDir,
          `${remoteRunDir}/resume/step_0300.safetensors`,
        );

        const staged = stageFormalRunInSandbox(sandbox, engine, spec, formalRunCtx);
        const formalOutputFilesBefore = listFilesRecursive(sandbox.toLocalPath(formalRunCtx.remoteOutputDir));
        const driveFilesBefore = listFilesRecursive(sandbox.toLocalPath(formalRunCtx.driveOutputDir!));

        const smokeRes = await executeCloudSmokeTest({
          enableSmokeTest: true,
          provider: {
            exec: async (_s, script) => sandbox.execSmokeScript(script, { mode: modeCase.mode }),
          } as ComputeProvider,
          session: {
            id: `sess-${modeCase.mode}`,
            name: `mock-${modeCase.mode}`,
            providerId: 'mock.compute',
            hardware: 'L4',
            vramMib: 24576,
            status: 'running',
          },
          engine,
          profile,
          hardware: 'L4',
          gpuVramGb: 24,
          remoteSpec: spec,
          runCtx: smokeRunCtx,
          secretsToRedact: ['hf_smoke_ephemeral_token_0034', 'hf_main_credentials_must_survive_0034'],
        });

        expect(smokeRes.ok).toBe(false);
        expect(smokeRes.executed).toBe(true);
        if (modeCase.mode === 'oom') {
          expect(smokeRes.oomDetected).toBe(true);
          expect(smokeRes.autoFixPatch).toBeDefined();
        } else if (modeCase.mode === 'import_error') {
          expect(smokeRes.importError).toBe(true);
        }
        expect(smokeRes.detail).not.toContain('hf_smoke_ephemeral_token_0034');
        expect(smokeRes.detail).not.toContain('hf_main_credentials_must_survive_0034');

        const localRunDir = sandbox.toLocalPath(remoteRunDir);
        expect(fs.readdirSync(localRunDir).filter((n) => n.startsWith('.stelaxis_smoke_'))).toEqual([]);
        if (!modeCase.useMainSecretsDirectly) {
          expect(fs.existsSync(staged.smokeSecretsPath)).toBe(false);
        }

        expect(fs.existsSync(staged.mainSecretsPath)).toBe(true);
        expect(sha256File(staged.mainSecretsPath)).toBe(staged.mainSecretsSha);
        expect(fs.existsSync(staged.formalCkptPath)).toBe(true);
        expect(sha256File(staged.formalCkptPath)).toBe(staged.formalCkptSha);
        expect(fs.existsSync(staged.resumeCkptPath)).toBe(true);
        expect(sha256File(staged.resumeCkptPath)).toBe(staged.resumeCkptSha);
        expect(fs.existsSync(staged.formalCfgPath)).toBe(true);
        expect(sha256File(staged.formalCfgPath)).toBe(staged.formalCfgSha);
        expect(fs.existsSync(staged.driveCkptPath)).toBe(true);
        expect(sha256File(staged.driveCkptPath)).toBe(staged.driveCkptSha);
        expect(listFilesRecursive(sandbox.toLocalPath(formalRunCtx.remoteOutputDir))).toEqual(formalOutputFilesBefore);
        expect(listFilesRecursive(sandbox.toLocalPath(formalRunCtx.driveOutputDir!))).toEqual(driveFilesBefore);
      },
      45_000,
    );
  }

  it(
    '8) full trainer-studio end-to-end with real Git Bash + python -I -S 1-step smoke + Drive sync + P09 monitorFinish + runHistory: executedSteps=1 totalSteps=1, marks smokeSeen, zero smoke pollution',
    async () => {
      const sandbox = createOfflineSmokeSandbox('e2e');
      const localResumeDir = makeTmpDir('res');
      const localResumePath = path.join(localResumeDir, 'prior_step_0300.safetensors');
      fs.writeFileSync(localResumePath, makeMiniSafetensors(64, 0x22));
      const localResumeSha = sha256File(localResumePath);

      const world = await createIsolationWorld({
        sandbox,
        smokeMode: 'normal',
        formalProducedFileName: 'formal_step_0400.safetensors',
        formalProducedFillByte: 0x6c,
      });

      const startRes = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({
          jobName: 'e2e_iso',
          enableSmokeTest: true,
          useDrive: true,
          driveSubdir: 'drv',
          resumeCheckpointPath: localResumePath,
          hardware: 'L4',
          autoStopOnFinish: true,
        }),
      });
      expect(startRes.status).toBe(200);
      expect(startRes.body.ok).toBe(true);
      const runId = startRes.body.run!.id;

      const finalRun = await world.waitForRunTerminal(runId);
      expect(finalRun.status, finalRun.metrics.message).toBe('completed');

      expect(world.smokeExecCalls.length).toBe(1);
      expect(world.launchExecCalls.length).toBe(1);
      expect(world.driveSyncExecCalls.length).toBe(1);
      expect(world.releaseCalls).toBe(1);

      expect(world.secretsAtLaunchSnapshot?.exists).toBe(true);
      expect(world.smokeDirsAtLaunchSnapshot).toEqual([]);

      const tel = sandbox.readTelemetry();
      expect(tel.pythonIsolated).toBe(true);
      expect(tel.pythonNoSite).toBe(true);
      expect(tel.cfgStepsInYaml).toBe(1);
      expect(tel.totalParamUpdates).toBe(1);
      expect(tel.hasFakeExecutedStepsVar).toBe(false);

      const metrics = finalRun.metrics as {
        smokeSummary?: SmokeTestResult;
        localOutputPath?: string;
        driveOutputPath?: string;
      };
      expect(metrics.smokeSummary?.ok).toBe(true);
      expect(metrics.smokeSummary?.executed).toBe(true);
      expect(metrics.smokeSummary?.executedSteps).toBe(1);
      expect(metrics.smokeSummary?.startStep).toBe(0);
      expect(metrics.smokeSummary?.endStep).toBe(1);
      expect(metrics.smokeSummary?.totalSteps).toBe(1);
      expect(metrics.smokeSummary?.stepEvidenceSource).toBe('pytorch_hooks');
      expect(metrics.smokeSummary?.peakVramSource).toBe('cuda_max_memory');
      expect(metrics.smokeSummary?.peakVramGb!).toBeCloseTo(REAL_PEAK_RESERVED_GB, 1);

      expect(sha256File(localResumePath)).toBe(localResumeSha);

      expect(world.deliveredEvents.length).toBe(1);
      expect(world.deliveredEvents[0]!.loraFiles).toEqual([
        `${path.basename(metrics.localOutputPath!)}/formal_step_0400.safetensors`,
      ]);
      expect(world.deliveredEvents[0]!.loraFiles.some((f) => f.includes('smoke'))).toBe(false);

      expect(metrics.driveOutputPath).toBeTruthy();
      const driveFiles = listFilesRecursive(sandbox.toLocalPath(metrics.driveOutputPath!));
      expect(driveFiles).toEqual(['formal_step_0400.safetensors']);

      const histRes = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
      expect(histRes.status).toBe(200);
      expect(histRes.body.runs.length).toBe(1);
      const h0 = histRes.body.runs[0]!;
      expect(h0.status).toBe('completed');
      expect(h0.canResume).toBe(true);
      expect(h0.latestCheckpoint?.fileName).toBe('formal_step_0400.safetensors');

      const resumeRes = await world.invokeTrainer<{ ok: boolean; checkpoint?: { fileName: string } }>(
        'POST',
        '/runs/:id/resume',
        { params: { id: runId }, body: { mode: 'resume' } },
      );
      expect(resumeRes.status).toBe(200);
      expect(resumeRes.body.ok).toBe(true);
      expect(resumeRes.body.checkpoint?.fileName).toBe('formal_step_0400.safetensors');

      const catAfter = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catAfter.body.smokeSeenProfileIds).toContain('anima');
    },
    120_000,
  );

  it.each([
    { ownership: 'new', flags: { reused: false }, expectedReleases: 1 },
    { ownership: 'unknown', flags: {}, expectedReleases: 0 },
  ])(
    '9) defense-in-depth: Drive sync, runHistory and monitorFinish ignore .stelaxis_smoke_<id> beside formal outputs ($ownership L4)',
    async ({ flags, expectedReleases }) => {
      const sandbox = createOfflineSmokeSandbox('defense-depth');
      const runId = 'run-defense-smoke-ignore';
      const remoteOutputDir = `/content/runs/${runId}/output`;
      const driveOutputDir = `/content/drive/MyDrive/ai-toolkit/output/def__${runId}`;
      const localOutputDir = path.join(makeTmpDir('def-local'), `def__${runId}`);

      sandbox.writeVirtualFile(`${remoteOutputDir}/formal_step_0200.safetensors`, makeMiniSafetensors(64, 0x19));
      sandbox.writeVirtualFile(`/content/runs/${runId}/train.log`, '200/200 loss: 0.031\n');
      sandbox.writeVirtualFile(
        `${remoteOutputDir}/.stelaxis_smoke_deadbeef/output/__stelaxis_smoke__step_0999.safetensors`,
        makeMiniSafetensors(64, 0x99),
      );

      const deliveredEvents: Array<{ loraFiles: string[] }> = [];
      let finalStatus: RunRecord['status'] = 'running';
      const runRec: RunRecord = {
        id: runId,
        pluginId: 'stelaxis.trainer-studio',
        kind: 'train',
        title: 'def_job',
        status: 'running',
        providerId: 'mock.compute',
        engineId: 'stelaxis.engine-headless-lora',
        session: { id: 's-def', name: 'gpu-def', providerId: 'mock.compute', hardware: 'L4', status: 'running', ...flags },
        remoteRunDir: `/content/runs/${runId}`,
        logOffset: 0,
        config: { jobName: 'def_job', localOutputDir },
        metrics: { step: 200 },
        autoStop: true,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: null,
      };
      const fakeCtx = {
        pluginId: 'stelaxis.trainer-studio',
        runs: {
          getRun: () => runRec,
          appendLog: () => undefined,
          updateRun: (_id: string, patch: Partial<RunRecord>) => {
            if (patch.status) finalStatus = patch.status;
            if (patch.metrics) runRec.metrics = { ...runRec.metrics, ...patch.metrics };
            return runRec;
          },
        },
        events: {
          emit: (ev: StelaxisEvent) => {
            if (ev.type === 'train.artifact.delivered') deliveredEvents.push({ loraFiles: [...ev.loraFiles] });
          },
        },
      } as unknown as PluginContext;
      const ctrl: ActiveRunControl = {
        runId,
        abort: new AbortController(),
        cancelled: false,
        stopSessionRequested: false,
      };
      let releaseCount = 0;
      const fakeProvider = {
        release: async () => { releaseCount += 1; },
        exec: async (_s: ComputeSession, script: string) => sandbox.execDriveSyncScript(script),
        downloadFile: async (_s: ComputeSession, remotePath: string, localPath: string) => {
          fs.copyFileSync(sandbox.toLocalPath(remotePath), localPath);
        },
        downloadAndExtractDir: async (_s: ComputeSession, remDir: string, dstDir: string) => {
          fs.mkdirSync(dstDir, { recursive: true });
          fs.cpSync(sandbox.toLocalPath(remDir), dstDir, { recursive: true });
          return { fileCount: 2, downloadedBytes: 256 };
        },
      } as unknown as ComputeProvider;

      const driveRes = await syncOutputsToDrive({
        ctx: fakeCtx,
        run: runRec,
        ctrl,
        provider: fakeProvider,
        session: runRec.session!,
        remoteOutputDir,
        useDrive: true,
        driveOutputDir,
      });
      expect(driveRes.syncedDrive).toBe(true);
      expect(driveRes.driveWeights).toEqual(['formal_step_0200.safetensors']);
      expect(listFilesRecursive(sandbox.toLocalPath(driveOutputDir))).toEqual(['formal_step_0200.safetensors']);
      expect(buildDriveSyncScript({ remoteOutputDir, driveOutputDir, reusedSession: false })).toContain('stelaxis_is_model_rel');

      await finishCompletedOrGracefulRun({
        ctx: fakeCtx,
        run: runRec,
        ctrl,
        provider: fakeProvider,
        session: runRec.session!,
        remoteOutputDir,
        useDrive: true,
        driveOutputDir,
        localOutputDir,
        requireVerifiedRecovery: true,
      });
      expect(finalStatus, runRec.metrics.message).toBe('completed');
      expect(releaseCount).toBe(expectedReleases);
      expect(deliveredEvents.length).toBe(1);
      expect(deliveredEvents[0]!.loraFiles).toEqual(['formal_step_0200.safetensors']);

      const scan = await scanRunLocalArtifacts(runRec);
      expect(scan.latestCheckpoint?.fileName).toBe('formal_step_0200.safetensors');
      expect(scan.latestCheckpoint?.path).not.toContain('.stelaxis_smoke_');
    },
    45_000,
  );

  it(
    '10) real smoke OOM/ImportError inside trainer-studio blocks launch (launch=0, delivery=0, smokeSeen=false), releases disposable L4 (1) and protects G4/RTX PRO 6000/reused GPU (0)',
    async () => {
      const sandbox = createOfflineSmokeSandbox('e2e-fail-guards');
      const g4Session: ComputeSession = {
        id: 'sess-g4-keep',
        name: 'g4-pro-6000',
        providerId: 'mock.compute',
        hardware: 'G4',
        gpuName: 'NVIDIA RTX PRO 6000 Blackwell',
        vramMib: 98304,
        status: 'running',
        reused: true,
      };
      const world = await createIsolationWorld({
        sandbox,
        smokeMode: 'oom',
        liveSessions: [g4Session],
      });

      const s1 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({ jobName: 'oom_l4_job', hardware: 'L4', autoStopOnFinish: true, enableSmokeTest: true }),
      });
      expect(s1.status).toBe(200);
      const r1 = await world.waitForRunTerminal(s1.body.run!.id);
      expect(r1.status).toBe('failed');
      expect(world.smokeExecCalls.length).toBe(1);
      expect(world.launchExecCalls.length).toBe(0);
      expect(world.deliveredEvents.length).toBe(0);
      expect(world.releaseCalls).toBe(0);
      const m1 = r1.metrics as { smokeSummary?: SmokeTestResult; preflightReport?: TrainerPreflightReport };
      expect(m1.smokeSummary?.ok).toBe(false);
      expect(m1.smokeSummary?.oomDetected).toBe(true);
      expect(m1.smokeSummary?.autoFixPatch ?? m1.preflightReport?.autoFixPatch).toBeDefined();
      const cat1 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(cat1.body.smokeSeenProfileIds ?? []).not.toContain('anima');

      world.resetCounters();
      world.setSmokeMode('import_error');
      const s2 = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({
          jobName: 'imp_g4_job',
          hardware: 'G4',
          reuseSession: 'g4-pro-6000',
          autoStopOnFinish: true,
          enableSmokeTest: true,
        }),
      });
      expect(s2.status).toBe(200);
      const r2 = await world.waitForRunTerminal(s2.body.run!.id);
      expect(r2.status).toBe('failed');
      expect(world.smokeExecCalls.length).toBe(1);
      expect(world.launchExecCalls.length).toBe(0);
      expect(world.deliveredEvents.length).toBe(0);
      expect(world.releaseCalls).toBe(0);
      const m2 = r2.metrics as { smokeSummary?: SmokeTestResult };
      expect(m2.smokeSummary?.ok).toBe(false);
      expect(m2.smokeSummary?.importError).toBe(true);
      const cat2 = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(cat2.body.smokeSeenProfileIds ?? []).not.toContain('anima');
    },
    90_000,
  );

  it(
    '11) explicit enableSmokeTest: false skips smoke completely (smokeExec=0) even when hooks are missing, runs formal training directly, and asserts exact launch/history/delivery/release counts (L4=1, G4/reused=0)',
    async () => {
      const sandbox = createOfflineSmokeSandbox('disable-smoke');
      const g4Session: ComputeSession = {
        id: 'sess-g4-direct',
        name: 'g4-direct-keep',
        providerId: 'mock.compute',
        hardware: 'G4',
        gpuName: 'NVIDIA RTX PRO 6000',
        vramMib: 98304,
        status: 'running',
        reused: true,
      };
      const world = await createIsolationWorld({
        sandbox,
        smokeMode: 'oom',
        smokeTorchVariant: 'minimal_no_hooks',
        formalProducedFileName: 'direct_l4_step_0200.safetensors',
        formalProducedFillByte: 0x55,
        liveSessions: [g4Session],
      });

      // Case A: brand-new unseen profile on disposable L4 with enableSmokeTest: false
      const startA = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({
          jobName: 'direct_l4_job',
          hardware: 'L4',
          steps: 200,
          autoStopOnFinish: true,
          useDrive: true,
          enableSmokeTest: false,
        }),
      });
      expect(startA.status).toBe(200);
      expect(startA.body.ok).toBe(true);
      const runA = await world.waitForRunTerminal(startA.body.run!.id);
      expect(runA.status, runA.metrics.message).toBe('completed');

      expect(world.smokeExecCalls.length).toBe(0);
      expect(world.uploadedPaths.some((p) => p.endsWith('smoke_secrets.env'))).toBe(false);
      expect(world.secretsAtLaunchSnapshot?.exists).toBe(true);
      expect(world.launchExecCalls.length).toBe(1);
      expect(world.deliveredEvents.length).toBe(1);
      expect(world.deliveredEvents[0]!.loraFiles).toEqual([
        `${path.basename(runA.metrics.localOutputPath!)}/direct_l4_step_0200.safetensors`,
      ]);
      expect(world.releaseCalls).toBe(1);

      const mA = runA.metrics as { smokeSummary?: SmokeTestResult };
      expect(mA.smokeSummary?.ok).toBe(true);
      expect(mA.smokeSummary?.executed).toBe(false);
      expect(mA.smokeSummary?.skippedReason).toBe('disabled');

      const histA = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
      expect(histA.status).toBe(200);
      expect(histA.body.runs.length).toBe(1);
      expect(histA.body.runs[0]!.canResume).toBe(true);
      expect(histA.body.runs[0]!.latestCheckpoint?.fileName).toBe('direct_l4_step_0200.safetensors');

      const catA = await world.invokeTrainer<{ smokeSeenProfileIds?: string[] }>('GET', '/catalog');
      expect(catA.body.smokeSeenProfileIds ?? []).not.toContain('anima');

      // Case B: protected G4 / reused session with enableSmokeTest: false -> launch=1, delivery=1, history=2, release=0
      world.resetCounters();
      world.setFormalProducedFile('direct_g4_step_0200.safetensors', 0x66);
      const startB = await world.invokeTrainer<{ ok: boolean; run?: RunRecord }>('POST', '/start', {
        body: baseStartPayload({
          jobName: 'direct_g4_job',
          hardware: 'G4',
          steps: 200,
          reuseSession: 'g4-direct-keep',
          autoStopOnFinish: true,
          useDrive: false,
          enableSmokeTest: false,
        }),
      });
      expect(startB.status).toBe(200);
      const runB = await world.waitForRunTerminal(startB.body.run!.id);
      expect(runB.status, runB.metrics.message).toBe('completed');

      expect(world.smokeExecCalls.length).toBe(0);
      expect(world.launchExecCalls.length).toBe(1);
      expect(world.deliveredEvents.length).toBe(1);
      expect(world.deliveredEvents[0]!.loraFiles).toEqual([
        `${path.basename(runB.metrics.localOutputPath!)}/direct_g4_step_0200.safetensors`,
      ]);
      expect(world.releaseCalls).toBe(0);

      const histB = await world.invokeTrainer<{ ok: boolean; runs: RunHistoryItem[] }>('GET', '/runs/history');
      expect(histB.status).toBe(200);
      expect(histB.body.runs.length).toBe(2);
      expect(histB.body.runs.map((r) => r.latestCheckpoint?.fileName).sort()).toEqual([
        'direct_g4_step_0200.safetensors',
        'direct_l4_step_0200.safetensors',
      ]);
    },
    90_000,
  );
});
