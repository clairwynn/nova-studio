import type { SmokeCompletionKind, SmokeCompletionRecord, SmokeCompletionStatus, SmokePeakVramSource, SmokeStepEvidenceSource } from './preflightTypes.js';

const SMOKE_RESULT_PREFIX = '__STELAXIS_SMOKE_RESULT__';
const HEADLESS_ENGINE_ID = 'stelaxis.engine-headless-lora';
const COLAB_DRIVE_MOUNT_ROOT = '/content/drive';
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const OK_MARKER_RE = /\bSTELAXIS_SMOKE_TEST_OK\b/;
const FAIL_MARKER_RE = /\bSTELAXIS_SMOKE_TEST_(?:FAIL(?:ED)?|ERR(?:OR)?)\b/;
const STRONG_OOM_RE = /(?:cuda\s+out\s+of\s+memory|torch(?:\.cuda)?\.outofmemoryerror|\boutofmemoryerror\b|cuda\s+oom|gpu\s+oom|hip\s+out\s+of\s+memory|cudnn_status_alloc_failed|cublas_status_alloc_failed|oom[\s_-]*killer|killed\s+by\s+oom|\bout\s+of\s+memory\b)/i;
const BARE_OOM_RE = /(?:^|[\s:(\[/-])oom(?:$|[\s:)\]!,.])/i;
const NON_ERR_OOM_RE = /(?:防\s*oom|anti[\s_-]*oom|no[\s_-]*oom|oom[\s_-]*free|\[smoke\]\s+gpu=)/i;
const IMPORT_ERR_RE = /(?:\bmodulenotfounderror\b|\bimporterror\b|no\s+module\s+named\b|cannot\s+import\s+name\b|cannot\s+open\s+shared\s+object\s+file|dll\s+load\s+failed|command\s+not\s+found)/i;
const TRACEBACK_RE = /traceback\s*\(most\s+recent\s+call\s+last\)/i;
const PY_ERR_RE = /(?:^|\s)[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception):/;
const VALID_KINDS: ReadonlySet<string> = new Set<SmokeCompletionKind>(['one_step_train', 'env_check', 'unsupported']);
const VALID_STATUSES: ReadonlySet<string> = new Set<SmokeCompletionStatus>(['ok', 'error', 'unsupported']);
const VALID_VRAM_SOURCES: ReadonlySet<string> = new Set<SmokePeakVramSource>(['cuda_max_memory', 'nvidia_smi_compute', 'measured_telemetry', 'total_memory', 'unknown']);
const VALID_EVIDENCE_SOURCES: ReadonlySet<string> = new Set<SmokeStepEvidenceSource>(['pytorch_hooks', 'ai_toolkit_hooks', 'ai_toolkit_and_pytorch_hooks', 'controlled_script']);
const HEADLESS_EVIDENCE_SOURCES: ReadonlySet<string> = new Set<SmokeStepEvidenceSource>(['pytorch_hooks', 'ai_toolkit_hooks', 'ai_toolkit_and_pytorch_hooks']);

export type SmokeCompletionErrorCode =
  | 'SMOKE_RECORD_MISSING' | 'SMOKE_RECORD_TRUNCATED' | 'SMOKE_RECORD_CONTRADICTORY'
  | 'SMOKE_UNSUPPORTED' | 'SMOKE_ENV_OR_ZERO_STEP' | 'SMOKE_EXTRA_STEPS'
  | 'SMOKE_RECORD_EXPIRED' | 'SMOKE_METRICS_INVALID'
  | 'SMOKE_ISOLATION_VIOLATION' | 'SMOKE_REPORTED_ERROR';

export interface ParseSmokeCompletionOptions {
  stdout: string; stderr?: string; expectedRunId: string; expectedProbeId: string;
  formalOutputDir?: string; driveOutputDir?: string; gpuTotalVramGb?: number;
}
export interface SmokeCompletionParseOk { ok: true; record: SmokeCompletionRecord; records: readonly SmokeCompletionRecord[]; }
export interface SmokeCompletionParseFailure {
  ok: false; code: SmokeCompletionErrorCode; detail: string;
  record?: SmokeCompletionRecord; records?: readonly SmokeCompletionRecord[];
  oomDetected?: boolean; importError?: boolean;
}
export type SmokeCompletionParseResult = SmokeCompletionParseOk | SmokeCompletionParseFailure;

interface ParsedEntry {
  stream: 'stdout' | 'stderr'; record: SmokeCompletionRecord;
  stepsValid: boolean; extraSteps: boolean; extraOptSteps: boolean;
  invalidVramSource: boolean; invalidEvidenceSource: boolean; invalidStepCounts: boolean;
  invalidStartEnd: boolean; startEndConflict: boolean; invalidTotalSteps: boolean; totalStepsConflict: boolean;
  invalidSavedCheckpoints: boolean; invalidIsoDir: boolean;
}

const isSet = (obj: Record<string, unknown>, k: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined && obj[k] !== null;
const finiteNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const isNonNegInt = (v: number | undefined): boolean => v !== undefined && Number.isInteger(v) && v >= 0;
const isOomLine = (line: string): boolean => STRONG_OOM_RE.test(line) || (BARE_OOM_RE.test(line) && !NON_ERR_OOM_RE.test(line));
const cleanReason = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const first = v.replace(/\r?\n[\s\S]*/, '').trim();
  return first ? first.slice(0, 240) : undefined;
};

function normalizePath(raw: string): string {
  let p = raw.trim().replace(/\\/g, '/');
  if (!p) return '';
  let prefix = '';
  const winDrive = /^[A-Za-z]:/.exec(p);
  if (winDrive) {
    prefix = winDrive[0].toLowerCase();
    p = p.slice(2);
    if (p.startsWith('/')) { prefix += '/'; p = p.slice(1); }
  } else if (p.startsWith('/')) { prefix = '/'; p = p.slice(1); }
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!prefix) parts.push('..');
    } else parts.push(seg);
  }
  return prefix + parts.join('/') || prefix || '.';
}

function pathsOverlap(isoRaw: string, forbiddenRaw: string): boolean {
  const iso = normalizePath(isoRaw), forbid = normalizePath(forbiddenRaw);
  if (!iso || !forbid) return false;
  const bothWin = /^[a-z]:\//.test(iso) && /^[a-z]:\//.test(forbid);
  const a = bothWin ? iso.toLowerCase() : iso, b = bothWin ? forbid.toLowerCase() : forbid;
  if (a === b) return true;
  if (a === '.' && !b.startsWith('/') && !/^[a-z]:/.test(b) && b !== '..' && !b.startsWith('../')) return true;
  if (b === '.' && !a.startsWith('/') && !/^[a-z]:/.test(a) && a !== '..' && !a.startsWith('../')) return true;
  const aP = a.endsWith('/') ? a : `${a}/`, bP = b.endsWith('/') ? b : `${b}/`;
  return a.startsWith(bP) || b.startsWith(aP);
}

function overlapsDriveStorage(isoRaw: string, driveDir: string): boolean {
  const isoLower = normalizePath(isoRaw).toLowerCase();
  if (!isoLower) return false;
  if (pathsOverlap(isoLower, COLAB_DRIVE_MOUNT_ROOT)) return true;
  if (!driveDir) return false;
  if (pathsOverlap(isoRaw, driveDir)) return true;
  const driveLower = normalizePath(driveDir).toLowerCase();
  const mountMatch = /^(.*\/drive)(?:\/(?:mydrive|shareddrives)(?:\/|$))/.exec(driveLower);
  return mountMatch ? pathsOverlap(isoLower, mountMatch[1]!) : false;
}

function parseEntry(payload: string, stream: 'stdout' | 'stderr'): ParsedEntry | null {
  if (!payload.startsWith('{') || !payload.endsWith('}')) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const r = parsed as Record<string, unknown>;
  if (r.version !== 1 || typeof r.kind !== 'string' || !VALID_KINDS.has(r.kind)) return null;
  if (typeof r.status !== 'string' || !VALID_STATUSES.has(r.status)) return null;
  const steps = finiteNum(r.executedSteps), stepsValid = steps === 1;
  const extraSteps = steps !== undefined && Number.isInteger(steps) && steps >= 2;
  const startStep = finiteNum(r.startStep), endStep = finiteNum(r.endStep), totalSteps = finiteNum(r.totalSteps);
  const invalidStartEnd = (isSet(r, 'startStep') && !isNonNegInt(startStep)) || (isSet(r, 'endStep') && !isNonNegInt(endStep));
  const startEndConflict = startStep !== undefined && endStep !== undefined && (endStep < startStep || (stepsValid && endStep - startStep !== steps));
  const invalidTotalSteps = isSet(r, 'totalSteps') && (totalSteps === undefined || !Number.isInteger(totalSteps) || totalSteps < 1);
  const totalStepsConflict = totalSteps !== undefined && !invalidTotalSteps
    && ((endStep !== undefined && totalSteps !== endStep) || (startStep !== undefined && stepsValid && totalSteps !== startStep + steps));
  const forwardSteps = finiteNum(r.forwardSteps), backwardSteps = finiteNum(r.backwardSteps), optimizerSteps = finiteNum(r.optimizerSteps);
  const invalidStepCounts = (isSet(r, 'forwardSteps') && !isNonNegInt(forwardSteps)) || (isSet(r, 'backwardSteps') && !isNonNegInt(backwardSteps)) || (isSet(r, 'optimizerSteps') && !isNonNegInt(optimizerSteps));
  const extraOptSteps = optimizerSteps !== undefined && Number.isInteger(optimizerSteps) && optimizerSteps >= 2;
  const hasEvSrc = isSet(r, 'stepEvidenceSource');
  const invalidEvidenceSource = hasEvSrc && (typeof r.stepEvidenceSource !== 'string' || !VALID_EVIDENCE_SOURCES.has(r.stepEvidenceSource));
  const stepEvidenceSource = hasEvSrc && !invalidEvidenceSource ? (r.stepEvidenceSource as SmokeStepEvidenceSource) : undefined;
  const peakVramGb = finiteNum(r.peakVramGb), stepDurationSec = finiteNum(r.stepDurationSec);
  const hasVramSrc = isSet(r, 'peakVramSource');
  const invalidVramSource = hasVramSrc && (typeof r.peakVramSource !== 'string' || !VALID_VRAM_SOURCES.has(r.peakVramSource));
  const peakVramSource = hasVramSrc && !invalidVramSource ? (r.peakVramSource as SmokePeakVramSource) : undefined;
  const savedNum = finiteNum(r.savedCheckpoints);
  const invalidSavedCheckpoints = isSet(r, 'savedCheckpoints') && (savedNum === undefined || !Number.isInteger(savedNum) || savedNum !== 0);
  const rawIso = typeof r.isolatedOutputDir === 'string' ? r.isolatedOutputDir : '';
  const isoStr = rawIso.trim(), normIso = isoStr ? normalizePath(isoStr) : '';
  const invalidIsoDir = isSet(r, 'isolatedOutputDir') && (!isoStr || /[\u0000-\u001f\u007f]/.test(rawIso) || /^[A-Za-z]:(?![\\/])/.test(isoStr) || normIso === '..' || normIso.startsWith('../'));
  const reason = cleanReason(r.reason), missingModule = cleanReason(r.missingModule);
  const record: SmokeCompletionRecord = {
    version: 1, kind: r.kind as SmokeCompletionKind, status: r.status as SmokeCompletionStatus,
    engine: typeof r.engine === 'string' ? r.engine.trim() : '',
    runId: typeof r.runId === 'string' ? r.runId.trim() : '',
    probeId: typeof r.probeId === 'string' ? r.probeId.trim() : '',
    cuda: r.cuda === true, executedSteps: steps ?? 0,
    ...(startStep !== undefined ? { startStep } : {}), ...(endStep !== undefined ? { endStep } : {}), ...(totalSteps !== undefined ? { totalSteps } : {}),
    ...(forwardSteps !== undefined ? { forwardSteps } : {}), ...(backwardSteps !== undefined ? { backwardSteps } : {}), ...(optimizerSteps !== undefined ? { optimizerSteps } : {}),
    ...(stepEvidenceSource !== undefined ? { stepEvidenceSource } : {}),
    ...(peakVramGb !== undefined ? { peakVramGb } : {}), ...(peakVramSource !== undefined ? { peakVramSource } : {}),
    ...(stepDurationSec !== undefined ? { stepDurationSec } : {}), ...(isoStr ? { isolatedOutputDir: isoStr } : {}),
    ...(savedNum !== undefined ? { savedCheckpoints: savedNum } : {}),
    ...(reason ? { reason } : {}), ...(missingModule ? { missingModule } : {}),
  };
  return {
    stream, record, stepsValid, extraSteps, extraOptSteps, invalidVramSource, invalidEvidenceSource,
    invalidStepCounts, invalidStartEnd, startEndConflict, invalidTotalSteps, totalStepsConflict, invalidSavedCheckpoints, invalidIsoDir,
  };
}

function entriesConflict(a: ParsedEntry, b: ParsedEntry): boolean {
  const x = a.record, y = b.record;
  return x.version !== y.version || x.kind !== y.kind || x.status !== y.status || x.engine !== y.engine || x.runId !== y.runId
    || x.probeId !== y.probeId || x.cuda !== y.cuda || x.executedSteps !== y.executedSteps || x.startStep !== y.startStep
    || x.endStep !== y.endStep || x.totalSteps !== y.totalSteps || x.forwardSteps !== y.forwardSteps || x.backwardSteps !== y.backwardSteps
    || x.optimizerSteps !== y.optimizerSteps || x.stepEvidenceSource !== y.stepEvidenceSource || x.peakVramGb !== y.peakVramGb
    || x.peakVramSource !== y.peakVramSource || x.stepDurationSec !== y.stepDurationSec || x.isolatedOutputDir !== y.isolatedOutputDir
    || x.savedCheckpoints !== y.savedCheckpoints || x.reason !== y.reason || x.missingModule !== y.missingModule
    || a.stepsValid !== b.stepsValid || a.extraSteps !== b.extraSteps || a.extraOptSteps !== b.extraOptSteps
    || a.invalidVramSource !== b.invalidVramSource || a.invalidEvidenceSource !== b.invalidEvidenceSource || a.invalidStepCounts !== b.invalidStepCounts
    || a.invalidStartEnd !== b.invalidStartEnd || a.invalidTotalSteps !== b.invalidTotalSteps || a.invalidSavedCheckpoints !== b.invalidSavedCheckpoints || a.invalidIsoDir !== b.invalidIsoDir;
}

export function parseAndVerifySmokeCompletion(opts: ParseSmokeCompletionOptions): SmokeCompletionParseResult {
  const entries: ParsedEntry[] = [];
  let truncated = false, hasOkMarker = false, hasFailMarker = false;
  let hasOom = false, hasImportErr = false, sawTb = false, sawPyErr = false;
  const scanSignals = (s: string) => {
    if (!s) return;
    if (OK_MARKER_RE.test(s)) hasOkMarker = true; if (FAIL_MARKER_RE.test(s)) hasFailMarker = true;
    if (isOomLine(s)) hasOom = true; if (IMPORT_ERR_RE.test(s)) hasImportErr = true;
    if (TRACEBACK_RE.test(s)) sawTb = true; if (PY_ERR_RE.test(s)) sawPyErr = true;
  };
  const scan = (text: string, stream: 'stdout' | 'stderr') => {
    for (const raw of String(text ?? '').split(/\r?\n|\r/)) {
      const line = (raw.includes('\u001b') ? raw.replace(ANSI_RE, '') : raw).trim();
      if (!line) continue;
      const idx = line.indexOf(SMOKE_RESULT_PREFIX);
      if (idx >= 0) {
        if (idx > 0) scanSignals(line.slice(0, idx).trim());
        if (line.indexOf(SMOKE_RESULT_PREFIX, idx + SMOKE_RESULT_PREFIX.length) >= 0) { truncated = true; continue; }
        const entry = parseEntry(line.slice(idx + SMOKE_RESULT_PREFIX.length).trim(), stream);
        if (!entry) truncated = true; else entries.push(entry);
        continue;
      }
      scanSignals(line);
    }
  };
  scan(opts.stdout, 'stdout');
  scan(opts.stderr ?? '', 'stderr');
  const records = entries.map((e) => e.record);
  const first = entries[0];
  const fail = (code: SmokeCompletionErrorCode, detail: string, record?: SmokeCompletionRecord): SmokeCompletionParseFailure => ({
    ok: false, code, detail, ...(record ? { record } : {}), ...(records.length > 0 ? { records } : {}),
    ...(hasOom ? { oomDetected: true } : {}), ...(hasImportErr ? { importError: true } : {}),
  });
  if (truncated) return fail('SMOKE_RECORD_TRUNCATED', '检测到截断或损坏的 1 步冒烟完成记录，拒绝判定通过', first?.record);
  if (!first) return fail('SMOKE_RECORD_MISSING', '缺少可验证的 __STELAXIS_SMOKE_RESULT__ 1 步冒烟完成记录，拒绝仅凭退出状态或空日志放行');
  if (entries.some((e) => entriesConflict(first, e))) return fail('SMOKE_RECORD_CONTRADICTORY', '检测到多条相互矛盾的 1 步冒烟完成记录，拒绝判定通过', entries[entries.length - 1]?.record);
  const rec = first.record;
  const reasonConflict = Boolean(rec.reason && (isOomLine(rec.reason) || IMPORT_ERR_RE.test(rec.reason) || TRACEBACK_RE.test(rec.reason)));
  if (rec.status === 'ok' && (hasOom || hasImportErr || (sawTb && sawPyErr) || hasFailMarker || Boolean(rec.missingModule) || first.startEndConflict || first.invalidTotalSteps || first.totalStepsConflict || reasonConflict)) {
    return fail('SMOKE_RECORD_CONTRADICTORY', '1 步冒烟完成记录标记为成功，但日志存在 OOM、依赖异常、Python 报错或步数/总步数矛盾，拒绝放行', rec);
  }
  if (rec.status !== 'ok' && hasOkMarker) return fail('SMOKE_RECORD_CONTRADICTORY', `1 步冒烟完成记录状态为 ${rec.status}，但日志同时输出了 STELAXIS_SMOKE_TEST_OK 成功标记，存在矛盾`, rec);
  if (rec.kind === 'unsupported' || rec.status === 'unsupported') return fail('SMOKE_UNSUPPORTED', rec.reason || '当前引擎或自定义脚本不支持受控 1 步冒烟探测，请关闭冒烟后直接启动原训练路径', rec);
  if (rec.kind === 'env_check' || rec.cuda !== true) return fail('SMOKE_ENV_OR_ZERO_STEP', rec.reason || (rec.kind === 'env_check' ? '仅执行了环境检查，未完成真实 1 步前向与反向训练' : '1 步冒烟记录显示 CUDA 不可用，拒绝判定通过'), rec);
  if (first.extraSteps || first.extraOptSteps) {
    const fallback = first.extraSteps ? `检测到 1 步冒烟执行超过 1 步（executedSteps=${rec.executedSteps}），已阻断判定通过` : `检测到 1 步冒烟优化器更新超过 1 步（optimizerSteps=${rec.optimizerSteps}），已阻断判定通过`;
    return fail('SMOKE_EXTRA_STEPS', rec.status === 'error' && rec.reason ? rec.reason : fallback, rec);
  }
  if (!first.stepsValid) return fail('SMOKE_ENV_OR_ZERO_STEP', rec.reason || '1 步冒烟记录显示实际执行步数不是合法整数 1，拒绝判定通过', rec);
  if (rec.status !== 'ok') return fail('SMOKE_REPORTED_ERROR', rec.reason || '1 步冒烟完成记录上报执行失败，拒绝判定通过', rec);
  if (!rec.engine) return fail('SMOKE_RECORD_TRUNCATED', '1 步冒烟完成记录缺少 engine 标识，拒绝判定通过', rec);
  if (!entries.some((e) => e.stream === 'stdout')) return fail('SMOKE_RECORD_MISSING', '标准输出缺少可验证的 1 步冒烟完成记录，拒绝判定通过', rec);
  const expRun = String(opts.expectedRunId ?? '').trim(), expProbe = String(opts.expectedProbeId ?? '').trim();
  if (!expRun || !expProbe || rec.runId !== expRun || rec.probeId !== expProbe) {
    return fail('SMOKE_RECORD_EXPIRED', rec.runId !== expRun ? '1 步冒烟完成记录的 runId 与当前任务不匹配（疑似过期或串任务记录）' : '1 步冒烟完成记录的 probeId 与本次探测不匹配（疑似过期或伪造记录）', rec);
  }
  if (first.invalidEvidenceSource) return fail('SMOKE_ENV_OR_ZERO_STEP', '1 步冒烟步数证据来源非法（禁止以计划步数、退出码、显存占用或文件名替代真实训练证据）', rec);
  if (first.invalidStepCounts) return fail('SMOKE_RECORD_CONTRADICTORY', '1 步冒烟训练阶段计数（forwardSteps/backwardSteps/optimizerSteps）必须为非负整数', rec);
  if ((rec.forwardSteps !== undefined && rec.forwardSteps < 1) || (rec.backwardSteps !== undefined && rec.backwardSteps < 1) || (rec.optimizerSteps !== undefined && rec.optimizerSteps !== 1)) {
    return fail('SMOKE_ENV_OR_ZERO_STEP', '1 步冒烟未完成真实前向、反向传播与 1 次优化器参数更新，拒绝判定通过', rec);
  }
  if (rec.engine.toLowerCase() === HEADLESS_ENGINE_ID && (!(rec.stepEvidenceSource !== undefined && HEADLESS_EVIDENCE_SOURCES.has(rec.stepEvidenceSource)) || rec.forwardSteps === undefined || rec.backwardSteps === undefined || rec.optimizerSteps !== 1)) {
    return fail('SMOKE_ENV_OR_ZERO_STEP', '默认引擎 1 步冒烟缺少真实 PyTorch/ai-toolkit 前向、反向与参数更新钩子证据，拒绝判定通过', rec);
  }
  if (rec.peakVramSource === 'total_memory' || first.invalidVramSource || first.invalidStartEnd) return fail('SMOKE_METRICS_INVALID', '1 步冒烟峰值显存来源非法（禁止用 GPU 总显存冒充实测峰值）', rec);
  if (rec.peakVramGb === undefined || rec.peakVramGb <= 0) return fail('SMOKE_METRICS_INVALID', '1 步冒烟缺少有效的实测峰值显存指标（peakVramGb 须大于 0）', rec);
  if (rec.stepDurationSec === undefined || rec.stepDurationSec <= 0) return fail('SMOKE_METRICS_INVALID', '1 步冒烟缺少有效的单步耗时指标（stepDurationSec 须大于 0）', rec);
  const gpuTotal = finiteNum(opts.gpuTotalVramGb);
  if (gpuTotal !== undefined && gpuTotal > 0) {
    if ((rec.peakVramSource === undefined || rec.peakVramSource === 'unknown') && Math.abs(rec.peakVramGb - gpuTotal) <= 0.05) {
      return fail('SMOKE_METRICS_INVALID', '1 步冒烟峰值显存来源未标明且与 GPU 总显存一致，疑似使用总显存冒充峰值', rec);
    }
    if (rec.peakVramGb > Math.max(gpuTotal * 1.25, gpuTotal + 2)) return fail('SMOKE_METRICS_INVALID', '1 步冒烟上报峰值显存超出当前 GPU 总显存合理范围', rec);
  }
  if (first.invalidSavedCheckpoints) return fail('SMOKE_ISOLATION_VIOLATION', '1 步冒烟违规落盘权重检查点（savedCheckpoints 必须为 0），拒绝判定通过', rec);
  const formalDir = opts.formalOutputDir?.trim() ?? '', driveDir = opts.driveOutputDir?.trim() ?? '';
  if (first.invalidIsoDir || (rec.isolatedOutputDir && ((formalDir && pathsOverlap(rec.isolatedOutputDir, formalDir)) || overlapsDriveStorage(rec.isolatedOutputDir, driveDir)))) {
    return fail('SMOKE_ISOLATION_VIOLATION', '1 步冒烟隔离目录与正式输出目录或 Drive 输出目录重叠，存在产物污染风险', rec);
  }
  return { ok: true, record: rec, records };
}
