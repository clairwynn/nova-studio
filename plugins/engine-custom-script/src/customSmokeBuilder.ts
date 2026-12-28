import crypto from 'node:crypto';
import path from 'node:path';
import type { RemoteTrainContext, TrainJobSpec } from '@stelaxis/plugin-sdk';
import { buildStandardEnvVars, renderCommandTemplate, renderEnvExports, shQuote } from './envBuilder.js';
import { buildOptionalTemplateEnvVars } from './launchWrapper.js';
import { PYTHON_RESOLVER_BASH } from './templateRunner.js';

export const CUSTOM_SMOKE_RESULT_PREFIX = '__STELAXIS_SMOKE_RESULT__';
export const SMOKE_RESULT_PREFIX = CUSTOM_SMOKE_RESULT_PREFIX;
export const INTERNAL_SMOKE_PROBE_ID_KEY = '__stelaxisSmokeProbeId';
export const CUSTOM_SMOKE_ENGINE_ID = 'stelaxis.engine-custom-script';
export const CUSTOM_SMOKE_UNSUPPORTED_REASON =
  '当前自定义脚本未声明受控 1 步冒烟能力，不能将任意脚本直接作为 1 步训练执行；请关闭 1 步冒烟探测后直接启动原训练路径';

const MAX_SMOKE_CMD_LEN = 32_768;
const SAFE_PROBE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESUME_LABELED_STEP_RE = /(?:step|steps|checkpoint|ckpt|iter|epoch)[-_]?0*(\d+)/i;
const RESUME_TRAILING_STEP_RE = /[_-]0*(\d{3,})(?:\.[A-Za-z0-9]+)?$/;

export interface CustomSmokeTemplateLike {
  readonly id?: string;
  readonly isSimulation?: boolean;
  readonly supportsOneStepSmoke?: boolean;
  readonly smokeCommand?: string;
}
export type CustomSmokeState = 'one_step_train' | 'env_check' | 'unsupported';
export type CustomSmokeCapabilityKind = 'one_step_train' | 'unsupported';
export type CustomSmokeCapabilityCode =
  | 'CONTROLLED_TEMPLATE' | 'CONTROLLED_EXTRA_CONFIG' | 'CUSTOM_LAUNCH_OVERRIDE'
  | 'SIMULATION_TEMPLATE' | 'MISSING_SMOKE_COMMAND' | 'UNDECLARED_TEMPLATE';
export interface CustomSmokeCapability {
  readonly supportsOneStepSmoke: boolean;
  readonly capability: CustomSmokeCapabilityKind;
  readonly smokeCapability: CustomSmokeCapabilityKind;
  readonly code: CustomSmokeCapabilityCode;
  readonly reason: string;
  readonly smokeCommand?: string;
}
export interface BuildCustomSmokeOptions {
  hasStorageProvider?: boolean;
  template?: CustomSmokeTemplateLike | null;
  probeId?: string;
}

const pyStr = (v: string): string => JSON.stringify(v).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const cleanCmd = (raw: unknown): string => {
  if (typeof raw !== 'string') return '';
  const t = raw.trim();
  return t && t.length <= MAX_SMOKE_CMD_LEN && !t.includes('\0') ? t : '';
};
const normPosix = (p: string): string => {
  const s = path.posix.normalize(p.trim().replace(/\\/g, '/')).replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s;
};
const overlapsPosix = (cand: string, base?: string): boolean => {
  if (!base || !base.trim()) return false;
  const c = normPosix(cand);
  const b = normPosix(base);
  return Boolean(c && b) && (c === b || c.startsWith(`${b}/`) || b.startsWith(`${c}/`));
};

export function extractCustomResumeStepHint(spec?: Pick<TrainJobSpec, 'resumeCheckpointPath' | 'extraConfig'>): number {
  const rawExtra = spec?.extraConfig?.resumeStep;
  if (typeof rawExtra === 'number' && Number.isInteger(rawExtra) && rawExtra >= 0 && rawExtra <= 10_000_000) return rawExtra;
  const rawPath = typeof spec?.resumeCheckpointPath === 'string' ? spec.resumeCheckpointPath.trim() : '';
  if (!rawPath) return 0;
  const base = path.posix.basename(rawPath.replace(/\\/g, '/'));
  const m = base.match(RESUME_LABELED_STEP_RE) ?? base.match(RESUME_TRAILING_STEP_RE);
  const parsed = m?.[1] ? Number.parseInt(m[1], 10) : 0;
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 10_000_000 ? parsed : 0;
}

export function resolveCustomSmokeProbeId(
  spec: Pick<TrainJobSpec, 'runId' | 'jobName' | 'extraConfig'>,
  runCtx: Pick<RemoteTrainContext, 'runId' | 'remoteRunDir'>,
  explicitProbeId?: string,
): string {
  for (const raw of [explicitProbeId, spec.extraConfig?.[INTERNAL_SMOKE_PROBE_ID_KEY]]) {
    if (typeof raw === 'string') {
      const t = raw.trim();
      if (t && SAFE_PROBE_ID_RE.test(t) && !t.includes('..')) return t;
    }
  }
  const runId = spec.runId || runCtx.runId || 'run';
  const safeRun = runId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'run';
  const hex = crypto.createHash('sha256').update(`${runId}:${spec.jobName}:${runCtx.remoteRunDir}`).digest('hex').slice(0, 8);
  return `smoke-${safeRun}-${hex}`;
}

export function resolveCustomSmokeCapability(
  spec?: Pick<TrainJobSpec, 'extraConfig'>,
  template?: CustomSmokeTemplateLike | null,
): CustomSmokeCapability {
  const extra = spec?.extraConfig && typeof spec.extraConfig === 'object' ? spec.extraConfig : undefined;
  const hasCustomLaunch = typeof extra?.customLaunchTemplate === 'string' && extra.customLaunchTemplate.trim().length > 0;
  const extraCmd = cleanCmd(extra?.customSmokeScript ?? extra?.smokeCommand);
  const tplCmd = cleanCmd(template?.smokeCommand);
  const isSim = template?.isSimulation === true;
  const unsup = (code: CustomSmokeCapabilityCode, reason: string): CustomSmokeCapability =>
    ({ supportsOneStepSmoke: false, capability: 'unsupported', smokeCapability: 'unsupported', code, reason });
  const ok = (code: 'CONTROLLED_TEMPLATE' | 'CONTROLLED_EXTRA_CONFIG', reason: string, smokeCommand: string): CustomSmokeCapability =>
    ({ supportsOneStepSmoke: true, capability: 'one_step_train', smokeCapability: 'one_step_train', code, reason, smokeCommand });

  if (extra?.controlledSmokeTemplate === true) {
    const cmd = extraCmd || (!hasCustomLaunch && !isSim ? tplCmd : '');
    return cmd
      ? ok('CONTROLLED_EXTRA_CONFIG', '已显式声明受控 1 步冒烟模板', cmd)
      : unsup('MISSING_SMOKE_COMMAND', '已标记 controlledSmokeTemplate 但未提供受控 smokeCommand / customSmokeScript，拒绝执行任意启动脚本');
  }
  if (template?.supportsOneStepSmoke === true) {
    if (isSim) return unsup('SIMULATION_TEMPLATE', '模拟调试模板不执行真实 GPU 训练，不支持 1 步冒烟探测；请关闭 1 步冒烟探测后运行');
    if (hasCustomLaunch) return unsup('CUSTOM_LAUNCH_OVERRIDE', '检测到自定义启动命令覆写（customLaunchTemplate），严禁将任意脚本直接作为 1 步任务执行；请关闭 1 步冒烟探测后启动原训练路径');
    if (!tplCmd) return unsup('MISSING_SMOKE_COMMAND', '模板声明支持 1 步冒烟但缺少受控 smokeCommand，拒绝执行任意启动脚本');
    return ok('CONTROLLED_TEMPLATE', '模板已声明受控 1 步冒烟能力', tplCmd);
  }
  return unsup(hasCustomLaunch ? 'CUSTOM_LAUNCH_OVERRIDE' : 'UNDECLARED_TEMPLATE', CUSTOM_SMOKE_UNSUPPORTED_REASON);
}

function buildSmokePaths(runCtx: RemoteTrainContext, probeId: string) {
  const runBase = runCtx.remoteRunDir.replace(/\/+$/, '') || '/content/runs';
  const preferred = `${runBase}/.stelaxis_smoke_${probeId}`;
  const overlap = overlapsPosix(`${preferred}/output`, runCtx.remoteOutputDir) || overlapsPosix(`${preferred}/output`, runCtx.driveOutputDir);
  const smokeDir = overlap ? `/tmp/.stelaxis_smoke_${probeId}` : preferred;
  const normSec = (runCtx.remoteSecretsPath || '').replace(/\/+$/, '');
  const mainSecrets = `${runBase}/secrets.env`;
  return {
    smokeDir, smokeOut: `${smokeDir}/output`, smokeResult: `${smokeDir}/smoke_result.json`,
    mainSecrets, canRemoveSecrets: Boolean(normSec) && normSec !== mainSecrets,
  };
}

export function buildCustomSmokeTestScript(
  spec: TrainJobSpec,
  runCtx: RemoteTrainContext,
  opts?: BuildCustomSmokeOptions,
): string {
  const cap = resolveCustomSmokeCapability(spec, opts?.template);
  const runId = spec.runId || runCtx.runId;
  const probeId = resolveCustomSmokeProbeId(spec, runCtx, opts?.probeId);
  const paths = buildSmokePaths(runCtx, probeId);
  const resumeStep = extractCustomResumeStepHint(spec);
  const targetSteps = resumeStep + 1;
  const saveEvery = targetSteps < 999_999 ? 999_999 : targetSteps + 999_999;
  const { STELAXIS_GRACEFUL_STOP_FILE: _omitStop, ...baseEnv } = {
    ...buildStandardEnvVars(spec, runCtx, { hasStorageProvider: opts?.hasStorageProvider }),
    ...buildOptionalTemplateEnvVars(spec),
  };
  const smokeEnv: Record<string, string> = {
    ...baseEnv,
    STELAXIS_OUTPUT_DIR: paths.smokeOut, STELAXIS_STEPS: String(targetSteps), STELAXIS_SAVE_EVERY: String(saveEvery),
    STELAXIS_DISABLE_SAMPLING: '1', STELAXIS_SMOKE_MODE: '1', STELAXIS_SMOKE_ID: probeId,
    STELAXIS_SMOKE_DIR: paths.smokeDir, STELAXIS_SMOKE_OUTPUT_DIR: paths.smokeOut,
    STELAXIS_SMOKE_RESULT_FILE: paths.smokeResult, STELAXIS_SMOKE_RESUME_STEP: String(resumeStep),
    STELAXIS_SMOKE_CAPABILITY: cap.smokeCapability,
  };
  const envLines = renderEnvExports(smokeEnv).join('\n');
  const qSmokeDir = shQuote(paths.smokeDir);
  const qSecrets = shQuote(runCtx.remoteSecretsPath);
  const qMainSec = shQuote(paths.mainSecrets);
  const rmSec = paths.canRemoveSecrets
    ? `  if [ -f ${qSecrets} ] && [ ! ${qSecrets} -ef ${qMainSec} ]; then rm -f ${qSecrets} 2>/dev/null || true; fi`
    : '  : # preserve primary secrets.env';
  const pfx = pyStr(CUSTOM_SMOKE_RESULT_PREFIX);
  const eng = pyStr(CUSTOM_SMOKE_ENGINE_ID);

  if (!cap.supportsOneStepSmoke || !cap.smokeCommand) {
    return [
      '#!/usr/bin/env bash', 'set -euo pipefail',
      'cleanup() {', rmSec, '}', 'trap cleanup EXIT INT TERM',
      envLines, 'unset STELAXIS_GRACEFUL_STOP_FILE', PYTHON_RESOLVER_BASH, '"$PYTHON_BIN" - <<\'PY\'', 'import json, os, sys',
      `rec = {"version": 1, "kind": "unsupported", "status": "unsupported", "engine": ${eng}, "runId": os.environ.get("STELAXIS_RUN_ID") or ${pyStr(runId)}, "probeId": os.environ.get("STELAXIS_SMOKE_ID") or ${pyStr(probeId)}, "cuda": False, "executedSteps": 0, "reason": ${pyStr(cap.reason)}}`,
      `print(${pfx} + " " + json.dumps(rec), flush=True); sys.exit(3)`, 'PY',
    ].join('\n');
  }

  const renderedCmd = renderCommandTemplate(cap.smokeCommand, {
    RUN_ID: runId, DATASET_DIR: runCtx.remoteDatasetDir, OUTPUT_DIR: paths.smokeOut,
    MODELS_DIR: smokeEnv.STELAXIS_MODELS_DIR ?? '', RUN_DIR: runCtx.remoteRunDir,
    STEPS: targetSteps, LR: spec.learningRate, RANK: spec.loraRank, JOB_NAME: spec.jobName,
    TRIGGER: spec.triggerWord, TRIGGER_WORD: spec.triggerWord, BATCH_SIZE: spec.batchSize,
    GRAD_ACCUM: spec.gradAccum, SAVE_EVERY: saveEvery, RESOLUTION: spec.resolution,
    RESUME_PATH: smokeEnv.STELAXIS_RESUME_PATH ?? '', GRACEFUL_STOP_FILE: '',
    SMOKE_DIR: paths.smokeDir, SMOKE_OUT: paths.smokeOut, SMOKE_ID: probeId,
    SMOKE_RESULT_FILE: paths.smokeResult, RESUME_STEP: resumeStep,
  });
  const forbiddenDirs = [runCtx.remoteOutputDir, runCtx.driveOutputDir].filter((v): v is string => Boolean(v && v.trim()));
  return [
    '#!/usr/bin/env bash', 'set -euo pipefail', 'cmd_pid=""',
    'cleanup() {',
    '  if [ -n "${cmd_pid:-}" ] && kill -0 "$cmd_pid" 2>/dev/null; then kill -TERM -- -"$cmd_pid" 2>/dev/null || true; pkill -TERM -P "$cmd_pid" 2>/dev/null || true; kill -TERM "$cmd_pid" 2>/dev/null || true; wait "$cmd_pid" 2>/dev/null || true; fi',
    `  rm -rf ${qSmokeDir} 2>/dev/null || true`, rmSec, '}', 'trap cleanup EXIT INT TERM',
    `if [ -f ${qSecrets} ]; then chmod 600 ${qSecrets}; set -a; source ${qSecrets}; set +a; ${paths.canRemoveSecrets ? `if [ ! ${qSecrets} -ef ${qMainSec} ]; then rm -f ${qSecrets}; fi` : ':'}; fi`,
    envLines, 'unset STELAXIS_GRACEFUL_STOP_FILE', 'test -d "$STELAXIS_DATASET_DIR"', 'mkdir -p "$STELAXIS_SMOKE_DIR" "$STELAXIS_OUTPUT_DIR"', 'test -w "$STELAXIS_OUTPUT_DIR"',
    PYTHON_RESOLVER_BASH, 'export PYTHON_BIN', '"$PYTHON_BIN" - <<\'PY\'', 'import json, os, sys',
    `rid, pid = os.environ.get("STELAXIS_RUN_ID") or ${pyStr(runId)}, os.environ.get("STELAXIS_SMOKE_ID") or ${pyStr(probeId)}`,
    'def fail_env(reason, mod=None):',
    `    r = {"version": 1, "kind": "env_check", "status": "error", "engine": ${eng}, "runId": rid, "probeId": pid, "cuda": False, "executedSteps": 0, "reason": reason}`,
    `    if mod: r["missingModule"] = mod\n    print(${pfx} + " " + json.dumps(r), flush=True)\n    print("[smoke] ERROR: " + json.dumps(reason), file=sys.stderr, flush=True); sys.exit(2)`,
    'try:\n    import torch\nexcept ImportError as exc:\n    m = getattr(exc, "name", None) or "torch"\n    print(f"ModuleNotFoundError: No module named \'{m}\'", file=sys.stderr, flush=True)\n    fail_env(f"云端环境缺少 Python 依赖「{m}」", m)\nexcept Exception as exc:\n    fail_env(f"导入 torch 失败：{type(exc).__name__}: {exc}")',
    'try:\n    ok_cuda = bool(torch.cuda.is_available())\nexcept Exception as exc:\n    fail_env(f"检查 CUDA 可用性失败：{type(exc).__name__}: {exc}")',
    'if not ok_cuda: fail_env("CUDA GPU 不可用（torch.cuda.is_available() 返回 False）")',
    'print(f"[smoke] env_check_ok run={rid} probe={pid} cuda=True", flush=True)', 'PY',
    'SMOKE_T0=$("$PYTHON_BIN" -c \'import time; print(f"{time.time():.6f}")\')',
    'set +e', 'set -m 2>/dev/null || true', '(', '  set -euo pipefail', `  ${renderedCmd}`, ') >"$STELAXIS_SMOKE_DIR/cmd.out" 2>"$STELAXIS_SMOKE_DIR/cmd.err" &',
    'cmd_pid=$!; set +m 2>/dev/null || true; wait "$cmd_pid"; cmd_rc=$?; cmd_pid=""; set -e',
    'if [ "$cmd_rc" -ge 128 ] || [ ! -d "$STELAXIS_SMOKE_DIR" ]; then exit "${cmd_rc:-143}"; fi',
    'STELAXIS_SMOKE_CMD_RC="$cmd_rc" STELAXIS_SMOKE_T0="$SMOKE_T0" "$PYTHON_BIN" - <<\'PY\'',
    'import json, math, os, pathlib, posixpath, re, sys, time',
    `rid, pid, logical_out = os.environ.get("STELAXIS_RUN_ID") or ${pyStr(runId)}, os.environ.get("STELAXIS_SMOKE_ID") or ${pyStr(probeId)}, ${pyStr(paths.smokeOut)}`,
    `sdir, sout = pathlib.Path(os.environ.get("STELAXIS_SMOKE_DIR") or ${pyStr(paths.smokeDir)}), pathlib.Path(os.environ.get("STELAXIS_OUTPUT_DIR") or ${pyStr(paths.smokeOut)})`,
    `rfile, rstep = pathlib.Path(os.environ.get("STELAXIS_SMOKE_RESULT_FILE") or str(sdir / "smoke_result.json")), int(os.environ.get("STELAXIS_SMOKE_RESUME_STEP") or ${resumeStep})`,
    `cmd_rc, t0, forbidden = int(os.environ.get("STELAXIS_SMOKE_CMD_RC") or "0"), float(os.environ.get("STELAXIS_SMOKE_T0") or "0"), ${JSON.stringify(forbiddenDirs)}`,
    `elapsed, PREFIX = (round(max(0.001, time.time() - t0), 4) if t0 > 0 else 0.001), ${pfx}`,
    'ALLOWED_SRC, CKPT_EXTS = {"cuda_max_memory", "nvidia_smi_compute", "measured_telemetry"}, {".safetensors", ".ckpt", ".pt", ".bin"}',
    'OOM_RE, IMP_RE, TB_RE = re.compile(r"out\\s+of\\s+memory|OutOfMemoryError|CUBLAS_STATUS_ALLOC_FAILED|CUDNN_STATUS_ALLOC_FAILED", re.I), re.compile(r"ModuleNotFoundError|ImportError|No module named", re.I), re.compile(r"traceback\\s*\\(most\\s+recent\\s+call\\s+last\\)", re.I)',
    'saved = sum(1 for dp, _, fns in (os.walk(sout, followlinks=False) if sout.is_dir() else []) for fn in fns if pathlib.Path(dp, fn).suffix.lower() in CKPT_EXTS and not pathlib.Path(dp, fn).is_symlink() and pathlib.Path(dp, fn).is_file() and pathlib.Path(dp, fn).stat().st_size > 0)',
    `def fail(reason, code=2, kind="one_step_train", status="error"):\n    rec = {"version": 1, "kind": kind, "status": status, "engine": ${eng}, "runId": rid, "probeId": pid, "cuda": kind != "unsupported", "executedSteps": 0, "isolatedOutputDir": logical_out, "savedCheckpoints": saved, "reason": reason}\n    print(PREFIX + " " + json.dumps(rec), flush=True); sys.exit(code)`,
    'def norm_p(v):\n    s = posixpath.normpath(v.strip().replace("\\\\", "/")).rstrip("/")\n    return s.lower() if len(s) >= 2 and s[1] == ":" else s\ndef overlaps(a, b):\n    na, nb = norm_p(a), norm_p(b)\n    return bool(na and nb) and (na == nb or na.startswith(nb + "/") or nb.startswith(na + "/"))\nfor fd in forbidden:\n    if overlaps(logical_out, fd): fail("冒烟输出目录与正式输出或云盘目录重叠")',
    'out_txt = (sdir / "cmd.out").read_text(encoding="utf-8", errors="replace") if (sdir / "cmd.out").is_file() else ""\nerr_txt = (sdir / "cmd.err").read_text(encoding="utf-8", errors="replace") if (sdir / "cmd.err").is_file() else ""\nif err_txt: sys.stderr.write(err_txt); sys.stderr.flush()',
    'cmd_recs, tele_recs, parse_err = [], [], ""\ndef safe_json(s):\n    try: return json.loads(s) if s else None\n    except Exception: return None',
    'for ln in out_txt.splitlines():\n    st = ln.strip()\n    if st == PREFIX or st.startswith(PREFIX + " ") or st.startswith(PREFIX + "\\t"):\n        obj = safe_json(st[len(PREFIX):].strip())\n        if not isinstance(obj, dict): parse_err = "受控冒烟命令输出了截断或损坏的完成记录"\n        else: cmd_recs.append(obj)\n        continue\n    print(ln, flush=True)\n    if st.startswith("__STELAXIS_TELEMETRY__"):\n        obj = safe_json(st[len("__STELAXIS_TELEMETRY__"):].strip())\n        if isinstance(obj, dict): tele_recs.append(obj)',
    'if rfile.is_file() and rfile.read_text(encoding="utf-8", errors="replace").strip():\n    obj = safe_json(rfile.read_text(encoding="utf-8", errors="replace").strip())\n    if not isinstance(obj, dict): parse_err = "受控冒烟命令写入了损坏的 smoke_result.json"\n    elif obj not in cmd_recs: cmd_recs.append(obj)',
    'if cmd_rc != 0: fail(next((str(r.get("reason")) for r in cmd_recs if r.get("reason")), f"受控 1 步冒烟命令失败（退出码 {cmd_rc}）"), code=cmd_rc)\nif parse_err: fail(parse_err)',
    'if OOM_RE.search(out_txt) or OOM_RE.search(err_txt): fail("受控 1 步冒烟检测到显存不足（CUDA OOM）")\nif IMP_RE.search(out_txt) or IMP_RE.search(err_txt): fail("受控 1 步冒烟检测到 Python 依赖导入错误")\nif TB_RE.search(out_txt) or TB_RE.search(err_txt): fail("受控 1 步冒烟检测到未捕获 Python Traceback 异常")',
    'is_pos_int = lambda v: isinstance(v, int) and not isinstance(v, bool) and v >= 1\nis_pos_num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v > 0',
    'exec_steps, s_step, e_step, peak_gb, peak_src, step_sec = 0, rstep, rstep, 0.0, "", 0.0',
    'if cmd_recs:\n    f0 = cmd_recs[0]\n    for r in cmd_recs:\n        if r.get("kind") == "unsupported" or r.get("status") == "unsupported": fail(str(r.get("reason") or "受控脚本报告不支持"), code=3, kind="unsupported", status="unsupported")\n        if r.get("version") not in (None, 1) or r.get("kind") != "one_step_train" or r.get("status") != "ok" or r.get("cuda") is not True: fail(str(r.get("reason") or "冒烟完成记录未通过校验"))\n        if r.get("runId") not in (None, "", rid) or r.get("probeId") not in (None, "", pid): fail("冒烟完成记录 runId/probeId 不匹配")\n        if not is_pos_int(r.get("executedSteps")): fail("冒烟完成记录执行步数非法")\n        if "savedCheckpoints" in r and r["savedCheckpoints"] is not None and not (type(r["savedCheckpoints"]) is int and r["savedCheckpoints"] == 0): fail("冒烟完成记录 savedCheckpoints 非法或非零")\n        if "peakVramSource" in r and r["peakVramSource"] is not None and (not isinstance(r["peakVramSource"], str) or r["peakVramSource"] not in ALLOWED_SRC): fail(f"拒绝非法峰值显存来源：{r.get(\'peakVramSource\')}")\n        if "stepDurationSec" in r and r["stepDurationSec"] is not None and not is_pos_num(r["stepDurationSec"]): fail("冒烟完成记录 stepDurationSec 非法")\n        if "isolatedOutputDir" in r and r["isolatedOutputDir"] is not None:\n            io = r["isolatedOutputDir"]\n            if not isinstance(io, str) or not io.strip() or bool([1 for ch in ("\\x00", "\\r", "\\n") if ch in io]) or ".." in io.replace("\\\\", "/").split("/") or bool([1 for fd in forbidden if overlaps(io, fd)]): fail("冒烟完成记录 isolatedOutputDir 非法或与正式目录重叠")\n        if r != f0: fail("检测到前后矛盾的多条冒烟完成记录")',
    '    last = cmd_recs[-1]; exec_steps = last["executedSteps"]\n    s_step = last["startStep"] if isinstance(last.get("startStep"), int) and not isinstance(last.get("startStep"), bool) and last["startStep"] >= 0 else rstep\n    if isinstance(last.get("endStep"), int) and not isinstance(last.get("endStep"), bool) and last["endStep"] < s_step: fail("冒烟完成记录步数倒挂（endStep < startStep）")\n    e_step = last["endStep"] if isinstance(last.get("endStep"), int) and not isinstance(last.get("endStep"), bool) and last["endStep"] >= s_step else s_step + exec_steps\n    if is_pos_num(last.get("peakVramGb")): peak_gb, peak_src = float(last["peakVramGb"]), (str(last["peakVramSource"]) if last.get("peakVramSource") is not None else "")\n    step_sec = float(last["stepDurationSec"]) if last.get("stepDurationSec") is not None else elapsed',
    'else:\n    max_st = max((t["step"] for t in tele_recs if isinstance(t.get("step"), int) and not isinstance(t.get("step"), bool)), default=-1)\n    for t in tele_recs:\n        for k in ("peakVramGb", "vramUsedGb"):\n            if is_pos_num(t.get(k)) and float(t[k]) > peak_gb: peak_gb, peak_src = float(t[k]), "measured_telemetry"\n        if is_pos_num(t.get("stepDurationSec")): step_sec = float(t["stepDurationSec"])\n    if max_st > rstep: exec_steps, s_step, e_step = max_st - rstep, rstep, max_st',
    '    if exec_steps < 1:\n        m = re.search(r"\\bexecuted_steps\\s*[:=]\\s*(\\d+)\\b", out_txt)\n        if m and int(m.group(1)) >= 1: exec_steps, s_step, e_step = int(m.group(1)), rstep, rstep + int(m.group(1))\n    if peak_gb <= 0:\n        m = re.search(r"\\bpeak_vram_gb\\s*[:=]\\s*([0-9]+(?:\\.[0-9]+)?)\\b", out_txt)\n        if m and float(m.group(1)) > 0: peak_gb, peak_src = float(m.group(1)), "measured_telemetry"\n    if step_sec <= 0:\n        m = re.search(r"\\bstep_duration_sec\\s*[:=]\\s*([0-9]+(?:\\.[0-9]+)?)\\b", out_txt)\n        step_sec = float(m.group(1)) if (m and float(m.group(1)) > 0) else elapsed',
    'if saved > 0: fail(f"受控 1 步冒烟期间检测到 {saved} 个权重文件落盘")\nif exec_steps < 1: fail("受控冒烟命令未执行至少 1 步训练（executedSteps=0）")\nif not is_pos_num(peak_gb) or (peak_src and peak_src not in ALLOWED_SRC): fail("受控冒烟命令未上报有效实测峰值显存")\nif not is_pos_num(step_sec): fail("受控冒烟命令未产出有效步耗时")',
    `final_rec = {"version": 1, "kind": "one_step_train", "status": "ok", "engine": ${eng}, "runId": rid, "probeId": pid, "cuda": True, "executedSteps": exec_steps, "startStep": s_step, "endStep": e_step, "peakVramGb": round(peak_gb, 3), "stepDurationSec": round(step_sec, 4), "isolatedOutputDir": logical_out, "savedCheckpoints": 0}\nif peak_src: final_rec["peakVramSource"] = peak_src`,
    'rfile.write_text(json.dumps(final_rec) + "\\n", encoding="utf-8")\nprint(PREFIX + " " + json.dumps(final_rec), flush=True)\nprint("[+] STELAXIS_SMOKE_TEST_OK", flush=True)', 'PY',
  ].join('\n');
}
