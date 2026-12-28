import crypto from 'node:crypto';
import path from 'node:path';
import type { RemoteTrainContext, TrainJobSpec } from '@stelaxis/plugin-sdk';
import { shQuote } from './security.js';
import { buildSmokeStepHooksPy } from './smokeStepHooksPy.js';

export const SMOKE_RESULT_PREFIX = '__STELAXIS_SMOKE_RESULT__';
export const INTERNAL_SMOKE_PROBE_ID_KEY = '__stelaxisSmokeProbeId';
export const HEADLESS_ENGINE_ID = 'stelaxis.engine-headless-lora';

const SAFE_PROBE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UNSAFE_PATH_RE = /[\u0000\r\n]/;
const STEP_NAMED_RE = /(?:^|[_.-])(?:step|steps|iter|ckpt|checkpoint)[_.-]?0*(\d+)(?=$|[_.-])/gi;
const STEP_OF_TOTAL_RE = /(?:^|[_.-])0*(\d+)[_.-]of[_.-]0*\d+\.(?:safetensors|ckpt|pt)$/i;
const NON_STEP_TRAILING_RE = /(?:^|[_.-])(?:seed|rank|dim|epoch|epochs|batch|res|lr|ver|version|v)[_.-]?0*\d+\.(?:safetensors|ckpt|pt)$/i;
const TRAILING_NUM_RE = /(?:^|[_.-])0*(\d+)\.(?:safetensors|ckpt|pt)$/i;
const MAX_STEP_HINT = 10_000_000;
const UNSUPPORTED_HOOKS_REASON = '当前 PyTorch 或训练内核缺少可核验的前向、反向与参数更新挂钩能力，无法证实 1 步训练真正执行；请检查引擎环境或关闭 1 步冒烟探测后直接启动原训练路径';

function normalizeRemotePath(raw: string, label: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || UNSAFE_PATH_RE.test(trimmed)) throw new Error(`Invalid smoke path for ${label}`);
  const norm = path.posix.normalize(/^[A-Za-z]:\\/.test(trimmed) ? trimmed.replace(/\\/g, '/') : trimmed).replace(/\/+$/, '');
  if (!norm || norm === '/' || norm === '.') throw new Error(`Refusing unsafe root or empty path for ${label}`);
  return norm;
}

function normalizeOptionalRemotePath(raw?: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (UNSAFE_PATH_RE.test(trimmed)) throw new Error('Invalid control characters in optional smoke path');
  return path.posix.normalize(/^[A-Za-z]:\\/.test(trimmed) ? trimmed.replace(/\\/g, '/') : trimmed).replace(/\/+$/, '') || '/';
}

function parseStepFromSegment(segment: string, allowTrailing: boolean): number | undefined {
  let raw: string | undefined;
  for (const m of segment.matchAll(STEP_NAMED_RE)) if (m[1]) raw = m[1];
  if (!raw && allowTrailing) raw = segment.match(STEP_OF_TOTAL_RE)?.[1] ?? (NON_STEP_TRAILING_RE.test(segment) ? undefined : segment.match(TRAILING_NUM_RE)?.[1]);
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_STEP_HINT ? parsed : undefined;
}

export function extractResumeStepHint(spec: TrainJobSpec): number {
  const extra = spec.extraConfig && typeof spec.extraConfig === 'object' ? spec.extraConfig : undefined;
  const rawPath = (typeof spec.resumeCheckpointPath === 'string' && spec.resumeCheckpointPath.trim())
    || (typeof extra?.resumeCheckpointPath === 'string' && extra.resumeCheckpointPath.trim()) || '';
  if (!rawPath) return 0;
  const parts = rawPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  const fromPath = (parts.length > 0 ? parseStepFromSegment(parts[parts.length - 1] ?? '', true) : undefined)
    ?? (parts.length >= 2 ? parseStepFromSegment(parts[parts.length - 2] ?? '', false) : undefined);
  if (fromPath !== undefined) return fromPath;
  const explicit = extra?.resumeStep;
  return typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= 0 && explicit <= MAX_STEP_HINT ? explicit : 0;
}

export function resolveSmokeProbeId(spec: TrainJobSpec, runCtx: RemoteTrainContext): string {
  const extra = spec.extraConfig && typeof spec.extraConfig === 'object' ? spec.extraConfig : undefined;
  const raw = typeof extra?.[INTERNAL_SMOKE_PROBE_ID_KEY] === 'string' ? extra[INTERNAL_SMOKE_PROBE_ID_KEY].trim() : '';
  if (raw && SAFE_PROBE_ID_RE.test(raw) && !raw.includes('..')) return raw;
  const safeRun = String(runCtx.runId || spec.runId || 'run').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'run';
  return `smoke-${safeRun}-${crypto.randomBytes(4).toString('hex')}`;
}

export function isMainSecretsPath(remoteSecretsPath: string, remoteRunDir: string): boolean {
  const normSec = normalizeOptionalRemotePath(remoteSecretsPath);
  return !normSec || normSec === `${normalizeRemotePath(remoteRunDir, 'remoteRunDir')}/secrets.env`;
}

function pyStr(value: string): string {
  return [...JSON.stringify(value)].map((ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp <= 0x7e ? ch : cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, '0')}` : `\\U${cp.toString(16).padStart(8, '0')}`;
  }).join('');
}

function buildConfigRewritePy(probeId: string, smokeOut: string): string {
  return [
    'import os, torch, yaml',
    'if not torch.cuda.is_available(): raise RuntimeError("CUDA GPU unavailable")',
    'props = torch.cuda.get_device_properties(0) if hasattr(torch.cuda, "get_device_properties") else None',
    'gpu_name = str(getattr(props, "name", "cuda:0") if props is not None else "cuda:0").encode("ascii", "backslashreplace").decode("ascii")',
    `job, probe_id, smoke_out_dir = os.environ["STELAXIS_JOB"], os.environ.get("STELAXIS_SMOKE_ID") or ${pyStr(probeId)}, os.environ.get("STELAXIS_SMOKE_OUT") or ${pyStr(smokeOut)}`,
    'safe_job = "".join("_" if ch in "/\\\\\\r\\n\\t" else ch for ch in job).replace("..", "_").strip() or "job"',
    'with open(os.environ["STELAXIS_CFG"], "r", encoding="utf-8") as f: doc = yaml.safe_load(f)',
    'if not isinstance(doc, dict): raise RuntimeError("Invalid job_config.yaml root object")',
    'cfg = doc.get("config") if isinstance(doc.get("config"), dict) else {}; doc["config"], cfg["name"] = cfg, f"__stelaxis_smoke__{safe_job}__{probe_id}"',
    'strip_keys = ("drive_output_dir", "drive_dir", "drive_folder", "sync_to_drive", "output_dir", "output_folder", "push_to_hub", "hf_repo_id", "resume_checkpoint", "resume_path", "resume_from")',
    'for k in strip_keys + ("training_folder", "auto_resume", "resume_from_checkpoint"): cfg.pop(k, None)',
    'procs = cfg.get("process")',
    'if not isinstance(procs, list) or len(procs) == 0: raise RuntimeError("job_config.yaml contains no training process entries")',
    'for proc in procs:',
    '    if not isinstance(proc, dict): raise RuntimeError("Invalid process entry in job_config.yaml")',
    '    proc["training_folder"], proc["auto_resume"], proc["resume_from_checkpoint"] = smoke_out_dir, False, None',
    '    train, sample, save = (proc.get(k) if isinstance(proc.get(k), dict) else {} for k in ("train", "sample", "save"))',
    '    proc["train"], proc["sample"], proc["save"] = train, sample, save',
    '    train.update({"steps": 1, "disable_sampling": True, "auto_resume": False, "resume_from_checkpoint": None})',
    '    sample["sample_every"], sample["prompts"] = 999999999, []; sample.pop("sample_at_first", None)',
    '    save.update({"save_every": 1000000, "max_step_saves_to_keep": 0, "save_final": False, "save_on_exit": False})',
    '    for k in strip_keys: proc.pop(k, None); train.pop(k, None); save.pop(k, None)',
    'with open(os.environ["STELAXIS_SMOKE_CFG"], "w", encoding="utf-8") as f: yaml.safe_dump(doc, f, sort_keys=False)',
    'print(f"[smoke] GPU={gpu_name} probe={probe_id} job={safe_job.encode(\'ascii\', \'backslashreplace\').decode(\'ascii\')} target_steps=1", flush=True)',
  ].join('\n');
}

function buildSmokeExecPy(): string {
  return [
    'import json, os, runpy, sys, time, torch, yaml',
    buildSmokeStepHooksPy(),
    'if not torch.cuda.is_available(): raise RuntimeError("CUDA GPU unavailable")',
    'smoke_cfg, smoke_out_dir, smoke_result_path = os.environ["STELAXIS_SMOKE_CFG"], os.environ["STELAXIS_SMOKE_OUT"], os.environ["STELAXIS_SMOKE_RESULT"]',
    'run_id, probe_id, engine_id = os.environ["STELAXIS_RUN_ID"], os.environ["STELAXIS_SMOKE_ID"], os.environ["STELAXIS_ENGINE_ID"]',
    'if smoke_result_path and os.path.exists(smoke_result_path): os.remove(smoke_result_path)',
    'def _emit(rec):',
    '    payload = json.dumps(rec, ensure_ascii=True, separators=(",", ":"))',
    '    if smoke_result_path:',
    '        parent = os.path.dirname(smoke_result_path)',
    '        if parent: os.makedirs(parent, exist_ok=True)',
    '        with open(smoke_result_path, "w", encoding="utf-8") as f: f.write(payload + "\\n")',
    `    print(f"${SMOKE_RESULT_PREFIX} {payload}", flush=True)`,
    'with open(smoke_cfg, "r", encoding="utf-8") as f: doc = yaml.safe_load(f)',
    'procs = (doc or {}).get("config", {}).get("process", [])',
    'if not isinstance(procs, list) or len(procs) == 0: raise RuntimeError("smoke_config.yaml missing process entry")',
    'for p in procs:',
    '    if not isinstance(p, dict) or not isinstance(p.get("train"), dict) or type(p["train"].get("steps")) is not int or p["train"].get("steps") != 1: raise RuntimeError("Smoke probe requires smoke_config.yaml train.steps == 1")',
    'def _overlaps(cand, forb):',
    '    if not forb: return False',
    '    c, fb = os.path.normcase(os.path.realpath(cand)).rstrip("/\\\\"), os.path.normcase(os.path.realpath(forb)).rstrip("/\\\\")',
    '    return c == fb or c.startswith(fb + os.sep) or fb.startswith(c + os.sep)',
    'for forb in (os.environ.get("STELAXIS_FORMAL_OUT", ""), os.environ.get("STELAXIS_DRIVE_OUT", "")):',
    '    if _overlaps(smoke_out_dir, forb): raise RuntimeError("Smoke output directory overlaps formal or Drive directory")',
    'kernel_dir = os.getcwd(); run_py = os.path.join(kernel_dir, "run.py")',
    'if not os.path.isfile(run_py): raise FileNotFoundError(f"Missing trainer entrypoint: {run_py}")',
    'if kernel_dir not in sys.path: sys.path.insert(0, kernel_dir)',
    'hooks_ready, missing_hooks, cleanup_hooks = _stelaxis_install_smoke_hooks(torch)',
    'if not hooks_ready:',
    `    cleanup_hooks(); _emit({"version": 1, "kind": "unsupported", "status": "unsupported", "engine": engine_id, "runId": run_id, "probeId": probe_id, "cuda": True, "executedSteps": 0, "reason": ${pyStr(UNSUPPORTED_HOOKS_REASON)}}); sys.exit(3)`,
    'torch.cuda.reset_peak_memory_stats(0)',
    't0, orig_argv, sys.argv, run_globals, extra_exc, sys_exit_err = time.monotonic(), sys.argv[:], [run_py, smoke_cfg], {}, None, None',
    'try: run_globals = runpy.run_path(run_py, run_name="__main__")',
    'except _SmokeExtraStepError as exc: extra_exc = exc',
    'except SystemExit as exc:',
    '    if exc.code not in (None, 0): sys_exit_err = exc.code',
    'finally: cleanup_hooks(); sys.argv = orig_argv',
    'fwd, bwd, opt = int(_stelaxis_hook_state["forward_count"]), int(_stelaxis_hook_state["backward_count"]), int(_stelaxis_hook_state["optimizer_step_count"])',
    'ver, unpaired = int(_stelaxis_hook_state["verified_steps"]), int(_stelaxis_hook_state["unpaired_optimizer_steps"])',
    'extra_blocked = bool(extra_exc is not None or _stelaxis_hook_state["extra_step_blocked"])',
    'attempted = max(int(_stelaxis_hook_state["attempted_steps"]), opt, 2) if extra_blocked else int(_stelaxis_hook_state["attempted_steps"])',
    'k_confirmed, k_start, k_end, evidence_src = _stelaxis_finalize_kernel_step()',
    'def _fail(reason, exec_steps, exit_code=2, extra=None):',
    '    rec = {"version": 1, "kind": "one_step_train", "status": "error", "engine": engine_id, "runId": run_id, "probeId": probe_id, "cuda": True, "executedSteps": int(exec_steps), "forwardSteps": fwd, "backwardSteps": bwd, "optimizerSteps": opt, "stepEvidenceSource": evidence_src, "reason": reason}',
    '    if extra: rec.update(extra)',
    '    _emit(rec); sys.exit(exit_code)',
    `if extra_blocked: _fail(${pyStr('1 步冒烟检测到训练尝试执行第 2 步，已在执行前拦截')}, attempted, 4)`,
    `if opt > 1 or ver > 1: _fail(${pyStr('1 步冒烟观测到超出 1 步的参数更新')} + f" ({max(opt, ver)})", max(opt, ver), 4)`,
    `if sys_exit_err is not None: _fail(${pyStr('1 步冒烟训练脚本异常退出，退出码 ')} + str(sys_exit_err), ver, 2)`,
    `if unpaired > 0: _fail(${pyStr('1 步冒烟检测到缺少可训练前向或反向传播的裸优化器更新，拒绝判定通过')}, 0, 2)`,
    `if fwd < 1 or bwd < 1 or opt != 1 or ver != 1: _fail(${pyStr('1 步冒烟未观测到完整的 1 次可训练前向、反向与优化器更新')} + f" (forward={fwd}, backward={bwd}, optimizer={opt})", ver, 2)`,
    'rep_val = run_globals.get("__stelaxis_smoke_executed_steps__")',
    `if isinstance(rep_val, int) and not isinstance(rep_val, bool) and rep_val != ver: _fail(${pyStr('1 步冒烟脚本声明步数与实测挂钩步数冲突')} + f" (reported={rep_val}, verified={ver})", rep_val, 4 if rep_val > 1 else 2)`,
    'if k_confirmed:',
    `    if type(k_end) is not int or k_end != k_start + 1: _fail(${pyStr('1 步冒烟训练内核步数状态冲突')} + f" (start={k_start}, end={k_end}, expected={k_start + 1})", (k_end - k_start) if (type(k_end) is int and k_end > k_start + 1) else 0, 4 if (type(k_end) is int and k_end > k_start + 1) else 2)`,
    '    start_step, end_step = k_start, k_end',
    'else: start_step, end_step = 0, ver',
    'if hasattr(torch.cuda, "synchronize"): torch.cuda.synchronize()',
    'elapsed = time.monotonic() - t0',
    `if elapsed < 0: _fail(${pyStr('1 步冒烟单步耗时异常（负值）')}, ver, 2)`,
    'step_duration_sec, has_alloc, has_res = (round(elapsed, 4) if elapsed >= 0.0001 else 0.0001), hasattr(torch.cuda, "max_memory_allocated"), hasattr(torch.cuda, "max_memory_reserved")',
    `if not has_alloc and not has_res: _fail(${pyStr('torch.cuda 峰值显存统计接口不可用')}, ver, 2)`,
    'peak_bytes = max(int(torch.cuda.max_memory_allocated(0)) if has_alloc else 0, int(torch.cuda.max_memory_reserved(0)) if has_res else 0)',
    `if peak_bytes <= 0: _fail(${pyStr('1 步冒烟实测 CUDA 峰值显存为 0 字节，无法证实真实 GPU 训练')}, ver, 2)`,
    'peak_vram_gb = round(peak_bytes / (1024 ** 3), 4) or round(peak_bytes / (1024 ** 3), 6)',
    'saved_ckpts = sum(1 for _r, _d, fs in os.walk(smoke_out_dir) for fn in fs if fn.lower().endswith((".safetensors", ".ckpt", ".pt", ".pth", ".bin"))) if os.path.isdir(smoke_out_dir) else 0',
    `if saved_ckpts > 0: _fail(${pyStr('1 步冒烟隔离目录违规写入权重检查点')} + f" ({saved_ckpts})", ver, 2, {"savedCheckpoints": saved_ckpts})`,
    '_emit({"version": 1, "kind": "one_step_train", "status": "ok", "engine": engine_id, "runId": run_id, "probeId": probe_id, "cuda": True, "executedSteps": ver, "startStep": start_step, "endStep": end_step, "totalSteps": end_step, "forwardSteps": fwd, "backwardSteps": bwd, "optimizerSteps": opt, "stepEvidenceSource": evidence_src, "peakVramGb": peak_vram_gb, "peakVramSource": "cuda_max_memory", "stepDurationSec": step_duration_sec, "isolatedOutputDir": smoke_out_dir, "savedCheckpoints": saved_ckpts})',
  ].join('\n');
}

export function buildSmokeTestScriptText(spec: TrainJobSpec, runCtx: RemoteTrainContext): string {
  const remoteRunDir = normalizeRemotePath(runCtx.remoteRunDir, 'remoteRunDir'), remoteDatasetDir = normalizeRemotePath(runCtx.remoteDatasetDir, 'remoteDatasetDir');
  const remoteOutputDir = normalizeRemotePath(runCtx.remoteOutputDir, 'remoteOutputDir'), driveOutputDir = normalizeOptionalRemotePath(runCtx.driveOutputDir);
  const mainSecretsPath = `${remoteRunDir}/secrets.env`, remoteSecretsPath = normalizeOptionalRemotePath(runCtx.remoteSecretsPath);
  const probeId = resolveSmokeProbeId(spec, runCtx), resumeStep = extractResumeStepHint(spec), runId = String(runCtx.runId || spec.runId || '');
  const engineId = String(spec.engineId || HEADLESS_ENGINE_ID).trim() || HEADLESS_ENGINE_ID;
  const smokeDir = `${remoteRunDir}/.stelaxis_smoke_${probeId}`, smokeOut = `${smokeDir}/output`, cfgPath = `${remoteRunDir}/job_config.yaml`;
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `STELAXIS_RUN_ID=${shQuote(runId)}; STELAXIS_SMOKE_ID=${shQuote(probeId)}`,
    `STELAXIS_ENGINE_ID=${shQuote(engineId)}; STELAXIS_SMOKE_MODE=1; STELAXIS_CFG=${shQuote(cfgPath)}; STELAXIS_JOB=${shQuote(spec.jobName)}`,
    `STELAXIS_SMOKE_RESUME_STEP=${shQuote(String(resumeStep))}; STELAXIS_FORMAL_OUT=${shQuote(remoteOutputDir)}; STELAXIS_DRIVE_OUT=${shQuote(driveOutputDir)}`,
    `MAIN_SECRETS=${shQuote(mainSecretsPath)}; SMOKE_SECRETS=${shQuote(remoteSecretsPath)}; SMOKE_DIR=${shQuote(smokeDir)}`,
    'SMOKE_OUT="${SMOKE_DIR}/output"; SMOKE_CFG="${SMOKE_DIR}/smoke_config.yaml"; SMOKE_RESULT="${SMOKE_DIR}/smoke_result.json"',
    'STELAXIS_SMOKE_OUT="$SMOKE_OUT"; STELAXIS_SMOKE_CFG="$SMOKE_CFG"; STELAXIS_SMOKE_RESULT="$SMOKE_RESULT"',
    'export STELAXIS_RUN_ID STELAXIS_SMOKE_ID STELAXIS_ENGINE_ID STELAXIS_SMOKE_MODE STELAXIS_CFG STELAXIS_JOB STELAXIS_SMOKE_RESUME_STEP STELAXIS_FORMAL_OUT STELAXIS_DRIVE_OUT STELAXIS_SMOKE_OUT STELAXIS_SMOKE_CFG STELAXIS_SMOKE_RESULT',
    'CHILD_PID=""; SMOKE_DONE=0',
    'cleanup() {',
    '  local rc=$?',
    '  if [ -n "${CHILD_PID:-}" ]; then kill -TERM "$CHILD_PID" 2>/dev/null || true; wait "$CHILD_PID" 2>/dev/null || true; CHILD_PID=""; fi',
    '  if [ -n "${SMOKE_DIR:-}" ] && [ "$SMOKE_DIR" != "/" ] && [ "$SMOKE_DIR" != "$STELAXIS_FORMAL_OUT" ]; then rm -rf "$SMOKE_DIR" 2>/dev/null || true; fi',
    '  if [ -n "${SMOKE_SECRETS:-}" ] && [ "$SMOKE_SECRETS" != "$MAIN_SECRETS" ] && [ ! "$SMOKE_SECRETS" -ef "$MAIN_SECRETS" ]; then rm -f "$SMOKE_SECRETS" 2>/dev/null || true; fi',
    '  if [ "$SMOKE_DONE" -eq 0 ] && [ "$rc" -eq 0 ]; then exit 143; fi',
    '  return "$rc"',
    '}',
    'trap cleanup EXIT INT TERM',
    'if [ -n "$SMOKE_SECRETS" ] && [ -f "$SMOKE_SECRETS" ]; then',
    '  chmod 600 "$SMOKE_SECRETS"; set -a; source "$SMOKE_SECRETS"; set +a',
    '  if [ "$SMOKE_SECRETS" != "$MAIN_SECRETS" ] && [ ! "$SMOKE_SECRETS" -ef "$MAIN_SECRETS" ]; then rm -f "$SMOKE_SECRETS"; fi',
    'fi',
    'KERNEL_DIR="${STELAXIS_KERNEL_DIR:-/content/stelaxis_trainer_kernel}"',
    'PY_BIN="${STELAXIS_PYTHON_BIN:-/content/stelaxis_trainer_kernel/.venv/bin/python}"',
    'if [ -z "${STELAXIS_PYTHON_BIN:-}" ] && [ "$KERNEL_DIR" != "/content/stelaxis_trainer_kernel" ]; then PY_BIN="${KERNEL_DIR}/.venv/bin/python"; fi',
    `command -v "$PY_BIN" >/dev/null 2>&1 || test -x "$PY_BIN"; test -d ${shQuote(remoteDatasetDir)}; test -f "$STELAXIS_CFG"`,
    'rm -rf "$SMOKE_DIR"; mkdir -p "$SMOKE_OUT"; cd "$KERNEL_DIR"',
    '"$PY_BIN" - <<\'PY\'',
    buildConfigRewritePy(probeId, smokeOut),
    'PY',
    '(',
    'exec "$PY_BIN" - <<\'PY\'',
    buildSmokeExecPy(),
    'PY',
    ') &',
    'CHILD_PID=$!; wait "$CHILD_PID"; CHILD_PID=""',
    'test -s "$SMOKE_RESULT"',
    'echo "[+] STELAXIS_SMOKE_TEST_OK"',
    'SMOKE_DONE=1',
  ].join('\n');
}
