import crypto from 'node:crypto';
import type { ComputeProvider, ComputeSession, ExecResult, GpuTier, ModelProfile, RemoteTrainContext, TrainingEngine, TrainJobSpec } from '@stelaxis/plugin-sdk';
import { INTERNAL_SMOKE_PROBE_ID_KEY, type PreflightActionHint, type SmokeCompletionRecord, type SmokeTestResult, type TrainerPreflightCheckItem } from './preflightTypes.js';
import { cleanSafeRecord, resolveGpuVramGb, toFiniteNum } from './requestSchemas.js';
import { parseAndVerifySmokeCompletion } from './smokeRecordParser.js';
import { evaluateTrainingEstimate } from './validator.js';
import { buildEffectiveConfig, computeVramBreakdown, getPreferredQuantizeMode } from './vramMath.js';

export const DEFAULT_SMOKE_TIMEOUT_MS = 180_000;
export const SMOKE_SLOW_WARNING_MULTIPLIER = 2.5;

const REDACTED = '[REDACTED]';
const DISABLE_SMOKE_ACTION: Readonly<PreflightActionHint> = Object.freeze({ kind: 'disable_smoke', label: '关闭冒烟并重试' });
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SPEED_MULT: Readonly<Record<string, number>> = { T4: 1.8, L4: 1.0, G4: 0.75, A100: 0.45, H100: 0.25, V5E1: 0.8, V6E1: 0.5, CPU: 8.0 };
const PROTECTED_KEYS: ReadonlySet<string> = new Set([
  '__proto__', 'constructor', 'prototype', 'jobName', 'triggerWord', 'datasetId', INTERNAL_SMOKE_PROBE_ID_KEY,
  'datasetName', 'datasetLocalPath', 'datasetRemotePath', 'runId', 'engineId', 'profileId', 'recipeId',
]);
const STRONG_OOM_RE = /(?:cuda\s+out\s+of\s+memory|torch(?:\.cuda)?\.outofmemoryerror|\boutofmemoryerror\b|cuda\s+oom|gpu\s+oom|hip\s+out\s+of\s+memory|cudnn_status_alloc_failed|cublas_status_alloc_failed|oom[\s_-]*killer|killed\s+by\s+oom|\bout\s+of\s+memory\b)/i;
const BARE_OOM_RE = /(?:^|[\s:(\[/-])oom(?:$|[\s:)\]!,.])/i;
const NON_ERR_OOM_RE = /(?:防\s*oom|anti[\s_-]*oom|no[\s_-]*oom|oom[\s_-]*free|\[smoke\]\s+gpu=)/i;
const IMPORT_ERR_RE = /(?:\bmodulenotfounderror\b|\bimporterror\b|no\s+module\s+named\b|cannot\s+import\s+name\b|cannot\s+open\s+shared\s+object\s+file|dll\s+load\s+failed|command\s+not\s+found)/i;
const MISSING_MOD_RE = /(?:no\s+module\s+named|cannot\s+import\s+name)\s+['"]?([A-Za-z0-9_.-]{1,64})['"]?/i;
const TRACEBACK_RE = /traceback\s*\(most\s+recent\s+call\s+last\)/i;
const TRACE_LINE_RE = /traceback\s*\(most\s+recent\s+call\s+last\)|file\s+"[^"]+",\s*line\s+\d+/i;
const PY_ERR_RE = /\b[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception):/;
const TIMEOUT_RE = /\b(?:timed?\s*out|timeout|etimedout|deadline\s+exceeded)\b|超时/i;
const EXPLICIT_VRAM_RE = /(?:peak[_\s-]?vram|max[_\s-]?mem(?:ory)?(?:[_\s-]?allocated)?|vram[_\s-]?(?:used|peak)|used[_\s-]?vram|gpu[_\s-]?mem(?:ory)?(?:[_\s-]?used)?|cuda[_\s-]?mem(?:ory)?(?:[_\s-]?used)?)(?:[_\s-]?gb)?\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:\/\s*[0-9]+(?:\.[0-9]+)?\s*)?(gib|gb|mib|mb|g)?\b/i;
const ALLOC_VRAM_RE = /([0-9]+(?:\.[0-9]+)?)\s*(gib|gb|mib|mb)\s+already\s+allocated/i;
const GENERIC_VRAM_RE = /\bvram\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:\/\s*[0-9]+(?:\.[0-9]+)?\s*)?(gib|gb|mib|mb|g)\b/i;
const SMOKE_GPU_HDR_RE = /\[smoke\]\s+gpu=.*\bvram=/i;
const EXPLICIT_STEP_RE = /(?:step[_\s-]?(?:duration|time)(?:[_\s-]?(?:sec|s))?|sec[_\s-]?per[_\s-]?step|stepDurationSec|secPerStep)\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)\s*(ms|sec|s)?\b/i;
const SEC_PER_IT_RE = /([0-9]+(?:\.[0-9]+)?)\s*(?:s|sec)\s*\/\s*(?:it|step)\b/i;
const IT_PER_SEC_RE = /([0-9]+(?:\.[0-9]+)?)\s*(?:it|steps?)\s*\/\s*(?:s|sec)\b/i;

export interface ParsedSmokeMetrics {
  peakVramGb?: number; stepDurationSec?: number; oomDetected: boolean; importError: boolean; missingModule?: string; tracebackError?: boolean;
}
export interface ExecuteCloudSmokeTestOptions {
  enableSmokeTest?: boolean; provider: ComputeProvider; session: ComputeSession; engine: TrainingEngine; profile: ModelProfile;
  hardware: GpuTier; gpuVramGb?: number; remoteSpec: TrainJobSpec; runCtx: RemoteTrainContext; resolvedConfig?: Record<string, unknown>;
  estimatedSecPerStep?: number; timeoutMs?: number; signal?: AbortSignal; probeId?: string; formalOutputDir?: string; driveOutputDir?: string;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void; secretsToRedact?: readonly (string | undefined)[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round2Pos = (n: number): number => { const r = round2(n); return r > 0 ? r : n; };
const toGb = (raw: string | number | undefined, unit?: string): number | undefined => {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? ((unit ?? 'gb').toLowerCase().startsWith('m') ? round2(n / 1024) : round2(n)) : undefined;
};
const parseSpeedSec = (text: string): number | undefined => {
  const a = text.match(SEC_PER_IT_RE)?.[1]; if (a && Number(a) > 0) return round2(Number(a));
  const b = text.match(IT_PER_SEC_RE)?.[1]; return b && Number(b) > 0 ? round2(1 / Number(b)) : undefined;
};
const pickStepMeta = (r?: SmokeCompletionRecord): Pick<SmokeTestResult, 'startStep' | 'endStep' | 'totalSteps' | 'stepEvidenceSource'> => ({
  ...(r?.startStep !== undefined ? { startStep: r.startStep } : {}), ...(r?.endStep !== undefined ? { endStep: r.endStep } : {}),
  ...(r?.totalSteps !== undefined ? { totalSteps: r.totalSteps } : {}), ...(r?.stepEvidenceSource ? { stepEvidenceSource: r.stepEvidenceSource } : {}),
});

export function redactSmokeText(text: string, extraSecrets?: readonly (string | undefined)[]): string {
  let out = String(text ?? '')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]{0,15}:\/\/)[^/\s@]+@/g, `$1${REDACTED}@`)
    .replace(/\b((?:proxy-)?authorization)([ \t]*:[ \t]*)(?:(?:Bearer|Basic)[ \t]+)?([^\s'",;]+)/gi, `$1$2${REDACTED}`)
    .replace(/\b(Bearer|Basic)([ \t]+)([^\s'",;]+)/gi, `$1$2${REDACTED}`)
    .replace(/(^|[\s?&;,])(hf_?token|civitai_?token|api_?key|access_?key|secret_?key|private_?key|password|passwd|passphrase|token|secret|cookie|credential)([ \t]*[=:][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,}"']+)/gi, `$1$2$3${REDACTED}`)
    .replace(/\b(?:hf_[A-Za-z0-9_-]{4,}|civitai_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{10,}|AKIA[0-9A-Z]{16})\b/g, REDACTED);
  for (const raw of extraSecrets ?? []) { const s = typeof raw === 'string' ? raw.trim() : ''; if (s.length >= 4 && out.includes(s)) out = out.split(s).join(REDACTED); }
  return out;
}

function cleanDetail(raw: string | undefined, fallback: string, secrets: readonly (string | undefined)[]): string {
  const safe = redactSmokeText(String(raw ?? ''), secrets).replace(ANSI_RE, '').trim();
  if (!safe || TRACE_LINE_RE.test(safe)) return fallback;
  const line = safe.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  return !line || TRACE_LINE_RE.test(line) ? fallback : line.length > 220 ? `${line.slice(0, 219)}…` : line;
}

export function parseSmokeMetrics(stdout: string, stderr = ''): ParsedSmokeMetrics {
  const rawLines = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.split(/\r?\n/);
  const lines = rawLines.length > 4_000 ? rawLines.slice(-4_000) : rawLines;
  let peakVramGb: number | undefined, explicitSec: number | undefined, inferredSec: number | undefined;
  let oomDetected = false, importError = false, sawTb = false, sawPyErr = false, missingModule: string | undefined;
  const bump = (v: number | undefined) => { if (v !== undefined && v > 0) peakVramGb = peakVramGb === undefined ? v : Math.max(peakVramGb, v); };
  for (const raw of lines) {
    const c = raw.length > 4_096 ? raw.slice(-4_096) : raw;
    const line = (c.includes('\u001b') ? c.replace(ANSI_RE, '') : c).trim();
    if (!line) continue;
    const s = line.indexOf('{'), e = line.lastIndexOf('}');
    if (s >= 0 && e > s) {
      try {
        const p: unknown = JSON.parse(line.slice(s, e + 1));
        if (p && typeof p === 'object' && !Array.isArray(p)) {
          const j = p as Record<string, unknown>;
          if (String(j.peakVramSource ?? '').trim().toLowerCase() !== 'total_memory') bump(toGb(toFiniteNum(j.peakVramGb ?? j.peak_vram_gb ?? j.vramUsedGb ?? j.vram_used_gb ?? j.maxVramGb)));
          const js = toFiniteNum(j.stepDurationSec ?? j.step_duration_sec ?? j.secPerStep ?? j.sec_per_step ?? j.stepTimeSec);
          if (js !== undefined && js > 0) explicitSec = round2Pos(js);
          const sp = parseSpeedSec(typeof j.speedText === 'string' ? j.speedText : typeof j.speed_text === 'string' ? j.speed_text : '');
          if (sp !== undefined) inferredSec = sp;
          if (j.oomDetected === true || j.oom_detected === true) oomDetected = true;
        }
      } catch { /* ignore non-JSON braces */ }
    }
    const ev = line.match(EXPLICIT_VRAM_RE); if (ev) bump(toGb(ev[1], ev[2]));
    const av = line.match(ALLOC_VRAM_RE); if (av) bump(toGb(av[1], av[2]));
    if (!SMOKE_GPU_HDR_RE.test(line)) { const gv = line.match(GENERIC_VRAM_RE); if (gv) bump(toGb(gv[1], gv[2])); }
    const es = line.match(EXPLICIT_STEP_RE); if (es?.[1] && Number(es[1]) > 0) explicitSec = round2Pos((es[2] ?? 's').toLowerCase() === 'ms' ? Number(es[1]) / 1000 : Number(es[1]));
    const ss = parseSpeedSec(line); if (ss !== undefined) inferredSec = ss;
    if (STRONG_OOM_RE.test(line) || (BARE_OOM_RE.test(line) && !NON_ERR_OOM_RE.test(line))) oomDetected = true;
    if (IMPORT_ERR_RE.test(line)) { importError = true; const m = line.match(MISSING_MOD_RE)?.[1]; if (m) missingModule = redactSmokeText(m); }
    if (TRACEBACK_RE.test(line)) sawTb = true;
    if (PY_ERR_RE.test(line)) sawPyErr = true;
  }
  const stepDurationSec = explicitSec ?? inferredSec;
  return {
    ...(peakVramGb !== undefined ? { peakVramGb } : {}), ...(stepDurationSec !== undefined ? { stepDurationSec } : {}),
    oomDetected, importError, ...(missingModule ? { missingModule } : {}), ...(sawTb && sawPyErr ? { tracebackError: true } : {}),
  };
}

export function buildLowVramSmokeAutoFix(
  profile: ModelProfile, engine: TrainingEngine | null | undefined,
  hardware: GpuTier, gpuVramGb: number, resolvedConfig: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!profile?.vram || !profile?.capabilities || !profile?.defaults) return undefined;
  const capVram = Number.isFinite(gpuVramGb) && gpuVramGb > 0 ? gpuVramGb : resolveGpuVramGb(hardware);
  const base = buildEffectiveConfig(profile, resolvedConfig), cur = cleanSafeRecord(base.resolved), patch: Record<string, unknown> = {};
  const apply = (entries: Record<string, unknown>): boolean => {
    let changed = false;
    for (const [rk, v] of Object.entries(entries)) {
      const k = rk === 'qtype' ? 'quantizeMode' : rk;
      if (PROTECTED_KEYS.has(k) || Object.is(cur[k], v)) continue;
      cur[k] = v; patch[k] = v; changed = true;
      if (k === 'quantizeMode' && typeof v === 'string') { const q = v.trim().toLowerCase() !== 'none'; delete cur.qtype; cur.quantize = q; patch.quantize = q; }
    }
    return changed;
  };
  const startGb = computeVramBreakdown(profile, engine, cur, !base.quant.invalidReason).totalGb;
  const saveTarget = round2(startGb - Math.max(1.2, round2(startGb * 0.1)));
  const targetVram = capVram > 0 ? Math.min(saveTarget, round2(capVram * 0.88)) : saveTarget;
  const evalState = () => {
    const ev = evaluateTrainingEstimate({ engine, profile, hardware, gpuVramGb: capVram, config: cur });
    const hasVramErr = (capVram > 0 && ev.estimatedVramGb > capVram)
      || ev.conflicts.some((c) => c.severity === 'error' && (c.id === 'vram-budget-exceeded' || (profile.conflictRules ?? []).some((r) => r.id === c.id)));
    return { ev, hasVramErr, reached: Object.keys(patch).length > 0 && !hasVramErr && ev.estimatedVramGb <= targetVram };
  };
  const initFix = evalState().ev.autoFixPatch; if (initFix) apply(initFix);
  const lowerRes = (): boolean => {
    const r = toFiniteNum(cur.resolution) ?? profile.defaults.resolution, sup = profile.capabilities.supportedResolutions;
    const next = sup.length > 0 ? [...sup].filter((x) => x < r).sort((a, b) => b - a)[0] : r > 512 ? Math.max(512, r - 256) : undefined;
    return next !== undefined ? apply({ resolution: next }) : false;
  };
  const lowerRank = (): boolean => { const r = toFiniteNum(cur.loraRank) ?? profile.defaults.loraRank; return r > 8 ? apply({ loraRank: Math.max(8, Math.floor(r / 2)) }) : false; };
  const prefQ = getPreferredQuantizeMode(profile);
  const levers: Array<() => boolean> = [
    () => (profile.capabilities.supportsTeCache !== false && cur.cacheTextEmbeddings !== true ? apply({ cacheTextEmbeddings: true }) : false),
    () => (prefQ !== 'none' && (!cur.quantize || String(cur.quantizeMode ?? 'none').toLowerCase() === 'none') ? apply({ quantizeMode: prefQ }) : false),
    () => (profile.capabilities.supportsGradientCheckpointing !== false && cur.gradientCheckpointing === false ? apply({ gradientCheckpointing: true }) : false),
    () => ((toFiniteNum(cur.batchSize) ?? profile.defaults.batchSize) > 1 ? apply({ batchSize: 1 }) : false),
    () => (cur.dtype === 'fp32' ? apply({ dtype: 'fp16' }) : false), lowerRes, lowerRank,
  ];
  for (const fn of levers) { if (evalState().reached) break; fn(); }
  for (let i = 0; i < 4 && evalState().hasVramErr; i++) { if (!lowerRes() && !lowerRank()) break; }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

const describeFix = (patch: Record<string, unknown>): string => [
  patch.cacheTextEmbeddings === true ? '开启文本嵌入缓存' : '',
  typeof patch.quantizeMode === 'string' && patch.quantizeMode.toLowerCase() !== 'none' ? `开启 ${patch.quantizeMode} 量化` : '',
  patch.gradientCheckpointing === true ? '开启梯度检查点' : '',
  typeof patch.batchSize === 'number' ? `将 Batch 降至 ${patch.batchSize}` : '',
  typeof patch.resolution === 'number' ? `将分辨率降至 ${patch.resolution}` : '',
  typeof patch.loraRank === 'number' ? `将 LoRA Rank 降至 ${patch.loraRank}` : '',
  typeof patch.dtype === 'string' ? `切换精度为 ${patch.dtype}` : '',
].filter(Boolean).join('、') || '应用低显存策略';

export function smokeResultToCheckItem(result: SmokeTestResult): TrainerPreflightCheckItem {
  const metrics: Record<string, number | string | boolean> = {
    ...(result.executedSteps !== undefined ? { executedSteps: result.executedSteps } : {}), ...(result.totalSteps !== undefined ? { totalSteps: result.totalSteps } : {}), ...(result.peakVramGb !== undefined ? { peakVramGb: result.peakVramGb } : {}),
    ...(result.stepDurationSec !== undefined ? { stepDurationSec: result.stepDurationSec } : {}), ...(result.slowWarning ? { slowWarning: true } : {}),
  };
  const mProp = Object.keys(metrics).length ? { metrics } : {};
  const base = { id: 'smoke' as const, label: '1 步冒烟探测', phase: 'smoke' as const, detail: result.detail };
  if (result.ok) return !result.executed ? { ...base, ok: true, severity: 'ok' } : { ...base, ok: true, severity: result.slowWarning ? 'warning' : 'ok', ...mProp };
  const action: PreflightActionHint | undefined = result.action ?? (result.unsupported ? { ...DISABLE_SMOKE_ACTION }
    : result.oomDetected ? (result.autoFixPatch ? { kind: 'apply_autofix', label: '自动开启低显存策略', autoFixPatch: result.autoFixPatch } : { kind: 'switch_gpu', label: '更换更高显存显卡' }) : undefined);
  const code = result.code ?? (result.unsupported ? 'SMOKE_UNSUPPORTED' : result.oomDetected ? 'SMOKE_OOM' : result.importError ? 'SMOKE_IMPORT_ERROR' : 'SMOKE_FAILED');
  return { ...base, ok: false, severity: 'error', ...mProp, ...(action ? { action } : {}), code };
}

export async function executeCloudSmokeTest(opts: ExecuteCloudSmokeTestOptions): Promise<SmokeTestResult> {
  if (opts.enableSmokeTest === false) return { ok: true, executed: false, skippedReason: 'disabled', detail: '已关闭 1 步冒烟探测，跳过冒烟直接启动训练' };
  if (opts.signal?.aborted) return { ok: false, executed: false, skippedReason: 'aborted', code: 'SMOKE_ABORTED', detail: '任务已取消，终止 1 步冒烟探测' };
  const rawProbe = typeof opts.probeId === 'string' ? opts.probeId.trim() : '';
  const probeId = rawProbe && /^[A-Za-z0-9._-]{1,80}$/.test(rawProbe) ? rawProbe : `smoke-${crypto.randomBytes(6).toString('hex')}`;
  const engineName = opts.engine.displayName || opts.engine.id || '当前引擎';
  const emitErr = (res: SmokeTestResult): SmokeTestResult => { opts.onLog?.('error', `[!] ${res.detail}`); return res; };
  const unsupported = (detail: string): SmokeTestResult => emitErr({ ok: false, executed: false, unsupported: true, executedSteps: 0, probeId, code: 'SMOKE_UNSUPPORTED', detail, action: { ...DISABLE_SMOKE_ACTION } });
  if (typeof opts.engine.buildSmokeTestScript !== 'function') return unsupported(`当前引擎「${engineName}」不支持受控 1 步冒烟探测，请关闭 1 步冒烟后直接启动训练`);

  const secrets: ReadonlyArray<string | undefined> = [opts.runCtx.hfToken, ...(opts.secretsToRedact ?? [])];
  const gpuVramGb = opts.gpuVramGb && opts.gpuVramGb > 0 ? opts.gpuVramGb
    : opts.session?.vramMib && opts.session.vramMib > 0 ? round2(opts.session.vramMib / 1024) : resolveGpuVramGb(opts.hardware);
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? Math.round(opts.timeoutMs) : DEFAULT_SMOKE_TIMEOUT_MS;
  const safeExtra = cleanSafeRecord(opts.remoteSpec.extraConfig);
  const smokeSpec: TrainJobSpec = { ...opts.remoteSpec, extraConfig: { ...safeExtra, [INTERNAL_SMOKE_PROBE_ID_KEY]: probeId } };
  const cfgExtra = { ...safeExtra }; delete cfgExtra[INTERNAL_SMOKE_PROBE_ID_KEY];
  const cfg = opts.resolvedConfig && Object.keys(opts.resolvedConfig).length > 0 ? opts.resolvedConfig : {
    ...cfgExtra, steps: opts.remoteSpec.steps, learningRate: opts.remoteSpec.learningRate, loraRank: opts.remoteSpec.loraRank, batchSize: opts.remoteSpec.batchSize,
    gradAccum: opts.remoteSpec.gradAccum, saveEvery: opts.remoteSpec.saveEvery, resolution: opts.remoteSpec.resolution, disableSampling: opts.remoteSpec.disableSampling, cacheTextEmbeddings: opts.remoteSpec.cacheTextEmbeddings,
  };
  let script = '';
  try { script = opts.engine.buildSmokeTestScript(smokeSpec, opts.runCtx); }
  catch { return emitErr({ ok: false, executed: true, importError: true, probeId, code: 'SMOKE_SCRIPT_BUILD_ERROR', detail: '生成 1 步冒烟探测脚本失败，请检查训练配置' }); }
  if (typeof script !== 'string' || !script.trim()) return unsupported(`当前引擎「${engineName}」未返回可执行的 1 步冒烟脚本，请关闭 1 步冒烟后直接启动训练`);

  opts.onLog?.('info', '[*] 正在云端执行 1 步冒烟探测...');
  let execRes: ExecResult;
  try { execRes = await opts.provider.exec(opts.session, script, { timeoutMs, signal: opts.signal }); }
  catch (err) {
    if (opts.signal?.aborted) return { ok: false, executed: true, skippedReason: 'aborted', probeId, code: 'SMOKE_ABORTED', detail: '任务已取消，1 步冒烟探测已中止' };
    const safeErr = redactSmokeText(err instanceof Error ? err.message : String(err), secrets);
    execRes = { ok: false, exitCode: 1, stdout: '', stderr: safeErr, error: safeErr };
  }
  if (opts.signal?.aborted) return { ok: false, executed: true, skippedReason: 'aborted', probeId, code: 'SMOKE_ABORTED', detail: '任务已取消，1 步冒烟探测已中止' };

  const safeOut = redactSmokeText(execRes.stdout, secrets), safeErr = redactSmokeText([execRes.stderr, execRes.error].filter(Boolean).join('\n'), secrets);
  const parsed = parseSmokeMetrics(safeOut, safeErr);
  const verified = parseAndVerifySmokeCompletion({
    stdout: safeOut, stderr: safeErr, expectedRunId: opts.runCtx.runId || opts.remoteSpec.runId || '', expectedProbeId: probeId,
    formalOutputDir: opts.formalOutputDir ?? opts.runCtx.remoteOutputDir, driveOutputDir: opts.driveOutputDir ?? opts.runCtx.driveOutputDir,
    ...(gpuVramGb > 0 ? { gpuTotalVramGb: gpuVramGb } : {}),
  });
  const oomDetected = parsed.oomDetected || (!verified.ok && Boolean(verified.oomDetected));
  const missingMod = parsed.missingModule ?? (!verified.ok && verified.record?.missingModule ? redactSmokeText(verified.record.missingModule, secrets) : undefined);
  const importErr = parsed.importError || (!verified.ok && Boolean(verified.importError)) || Boolean(missingMod);
  const isContradictory = !verified.ok && verified.code === 'SMOKE_RECORD_CONTRADICTORY';
  const failed = !execRes.ok || (execRes.exitCode !== null && execRes.exitCode !== undefined && execRes.exitCode !== 0) || Boolean(parsed.tracebackError);

  if (oomDetected) {
    const autoFixPatch = buildLowVramSmokeAutoFix(opts.profile, opts.engine, opts.hardware, gpuVramGb, cfg);
    const action: PreflightActionHint = autoFixPatch ? { kind: 'apply_autofix', label: '自动开启低显存策略', autoFixPatch } : { kind: 'switch_gpu', label: '更换更高显存显卡' };
    const detail = autoFixPatch ? `1 步冒烟触发显存不足（CUDA OOM），建议${describeFix(autoFixPatch)}后重试` : '1 步冒烟触发显存不足（CUDA OOM），当前参数已达最低显存档位，建议更换更大显存显卡';
    return emitErr({
      ok: false, executed: true, oomDetected: true, probeId, code: isContradictory ? 'SMOKE_RECORD_CONTRADICTORY' : 'SMOKE_OOM', detail,
      ...(parsed.peakVramGb !== undefined ? { peakVramGb: parsed.peakVramGb } : {}), ...(parsed.stepDurationSec !== undefined ? { stepDurationSec: parsed.stepDurationSec } : {}),
      action, ...(autoFixPatch ? { autoFixPatch } : {}),
    });
  }
  if (!verified.ok && verified.code === 'SMOKE_UNSUPPORTED' && !importErr && !parsed.tracebackError) return unsupported(cleanDetail(verified.record?.reason ?? verified.detail, '当前引擎或自定义脚本不支持受控 1 步冒烟探测，请关闭 1 步冒烟后直接启动训练', secrets));
  if (importErr) return emitErr({
    ok: false, executed: true, importError: true, probeId, code: isContradictory ? 'SMOKE_RECORD_CONTRADICTORY' : 'SMOKE_IMPORT_ERROR',
    detail: missingMod ? `1 步冒烟失败：云端环境缺少 Python 依赖「${missingMod}」，请检查引擎安装状态` : '1 步冒烟失败：云端训练环境存在 Python 依赖导入异常，请检查引擎安装状态',
  });
  if (failed && TIMEOUT_RE.test(safeErr) && (verified.ok || verified.code === 'SMOKE_RECORD_MISSING')) return emitErr({ ok: false, executed: true, probeId, code: 'SMOKE_TIMEOUT', detail: `1 步冒烟探测超时（>${Math.round(timeoutMs / 1000)}s），请检查云端 GPU 或环境状态` });
  if (!verified.ok && !(failed && verified.code === 'SMOKE_RECORD_MISSING')) {
    const keepMeta = verified.code !== 'SMOKE_RECORD_EXPIRED', r = keepMeta ? verified.record : undefined;
    return emitErr({
      ok: false, executed: true, probeId, code: verified.code, detail: cleanDetail(verified.detail, '1 步冒烟完成记录校验未通过，已阻断启动', secrets),
      ...(r ? { executedSteps: r.executedSteps, ...pickStepMeta(r) } : {}), ...(r?.peakVramSource ? { peakVramSource: r.peakVramSource } : {}), ...(r?.isolatedOutputDir ? { isolatedOutputDir: r.isolatedOutputDir } : {}),
    });
  }
  if (failed || !verified.ok) return emitErr({
    ok: false, executed: true, probeId, code: parsed.tracebackError ? 'SMOKE_TRACEBACK' : 'SMOKE_FAILED',
    detail: parsed.tracebackError ? '1 步冒烟探测执行抛出 Python 异常，已阻断启动' : `1 步冒烟探测失败（退出码 ${execRes.exitCode ?? '异常'}），云端训练环境或脚本执行异常`,
  });
  const rec = verified.record, peakVramGb = round2Pos(rec.peakVramGb ?? 0), stepDurationSec = round2Pos(rec.stepDurationSec ?? 0);
  if (rec.executedSteps !== 1) return emitErr({ ok: false, executed: true, probeId, code: rec.executedSteps > 1 ? 'SMOKE_EXTRA_STEPS' : 'SMOKE_ENV_OR_ZERO_STEP', detail: rec.executedSteps > 1 ? `1 步冒烟检测到执行超过 1 步（实测 ${rec.executedSteps} 步），已阻断启动` : '1 步冒烟记录显示实际执行步数不足 1 步，已阻断启动', executedSteps: rec.executedSteps, ...pickStepMeta(rec) });
  const baseSec = opts.profile?.estimatedSecPerStepL4 && opts.profile.estimatedSecPerStepL4 > 0 ? opts.profile.estimatedSecPerStepL4 : 0;
  const expectedSec = opts.estimatedSecPerStep && opts.estimatedSecPerStep > 0 ? opts.estimatedSecPerStep : baseSec * (SPEED_MULT[opts.hardware] ?? 1.0);
  const slowWarning = expectedSec > 0 && stepDurationSec > expectedSec * SMOKE_SLOW_WARNING_MULTIPLIER;
  const statText = `峰值显存 ${peakVramGb.toFixed(1)} GB，步耗时 ${stepDurationSec < 0.1 ? stepDurationSec.toFixed(3) : stepDurationSec.toFixed(1)}s`;
  const detail = slowWarning ? `1 步冒烟通过（${statText}），步耗时明显高于预估（${expectedSec.toFixed(1)}s/步），已放行启动` : `1 步冒烟探测通过（${statText}）`;
  opts.onLog?.(slowWarning ? 'warn' : 'info', `[${slowWarning ? '!' : '+'}] ${detail}`);
  return {
    ok: true, executed: true, executedSteps: rec.executedSteps, ...pickStepMeta(rec), probeId, peakVramGb,
    ...(rec.peakVramSource ? { peakVramSource: rec.peakVramSource } : {}), stepDurationSec,
    ...(rec.isolatedOutputDir ? { isolatedOutputDir: rec.isolatedOutputDir } : {}), detail, ...(slowWarning ? { slowWarning: true } : {}),
  };
}
