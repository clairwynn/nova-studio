import {
  TrainingDiagnosticPatchSchema, TrainingDiagnosticSchema, VALID_GPU_TIERS,
  type ComputeSession, type GpuTier, type ModelProfile, type PluginContext, type RunRecord,
  type TrainingDiagnostic, type TrainingDiagnosticInput, type TrainingDiagnosticPatch, type TrainingEngine,
} from '@stelaxis/plugin-sdk';
import { resolveEngineProfile } from './datasetHealth.js';
import { readTrainingSecrets, redactManifestText } from './manifestRedaction.js';
import { evaluateTrainingEstimate } from './validator.js';
import type { TrainerRunMetrics } from './monitorTelemetry.js';

const MAX_LOG_LINES = 48;
const MAX_EVIDENCE_CHARS = 2048;
const GPU_SET: ReadonlySet<string> = new Set(VALID_GPU_TIERS);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export { readTrainingSecrets as diagnosticSecrets };

export const redactDiagnosticText = (text: string, secrets: readonly string[]): string => redactManifestText(text, secrets);

export async function resolveDiagnosticProfile(engine: TrainingEngine, run: RunRecord): Promise<ModelProfile | null> {
  const profileId = run.config?.profileId ?? run.config?.recipeId;
  if (typeof profileId !== 'string') return null;
  try { return (await resolveEngineProfile(engine, profileId))?.profile ?? null; }
  catch { return null; }
}

type DiagnosticContext = Pick<TrainingDiagnosticInput, 'profile' | 'session' | 'config' | 'isPatchSupported'>;

function profileAllowsPatchOptions(profile: ModelProfile, patch: TrainingDiagnosticPatch): boolean {
  for (const key of ['optimizer', 'scheduler'] as const) {
    const value = patch[key];
    if (!value) continue;
    const choices = profile.advancedFields.find((field) => field.key === key && field.type === 'select')?.options ?? [];
    if (value !== profile.defaults[key] && !choices.some((choice) => choice.value === value)) return false;
  }
  return true;
}

export function createDiagnosticContext(
  run: RunRecord, engine: TrainingEngine, session: ComputeSession | null, profile: ModelProfile | null,
): DiagnosticContext {
  const saved = run.config ?? {};
  const config = { ...(isRecord(saved.extraConfig) ? saved.extraConfig : {}), ...saved };
  const candidateHardware = session?.hardware || saved.hardware;
  if (!profile || typeof candidateHardware !== 'string' || !GPU_SET.has(candidateHardware)) return { profile: null, session, config };
  const hardware = candidateHardware as GpuTier;
  const vram = session?.vramMib;
  const gpuVramGb = typeof vram === 'number' && Number.isFinite(vram) && vram > 0 ? vram / 1024 : undefined;
  const highMem = session?.highMem ?? (saved.highMem === true);
  return {
    profile, session: session ?? { hardware }, config,
    isPatchSupported(patch) {
      if (!TrainingDiagnosticPatchSchema.safeParse(patch).success || !profileAllowsPatchOptions(profile, patch)) return false;
      if (patch.quantize === true && !patch.quantizeMode) return false;
      try {
        const options = { engine, profile, hardware, gpuVramGb, highMem };
        const before = evaluateTrainingEstimate({ ...options, config });
        const after = evaluateTrainingEstimate({ ...options, config: { ...config, ...patch } });
        const changes = Object.entries(patch);
        return !after.conflicts.some((item) => item.severity === 'error')
          && changes.some(([key, value]) => before.resolvedConfig[key] !== value)
          && changes.every(([key, value]) => after.resolvedConfig[key] === value);
      } catch { return false; }
    },
  };
}

export function deliveryFailureDiagnostic(): TrainingDiagnostic {
  return { code: 'UNKNOWN', title: '交付未完成', suggestion: '核对原始产物并重试交付', action: 'retry_delivery' };
}

function fallbackDiagnosis(input: TrainingDiagnosticInput): TrainingDiagnostic | null {
  if (input.deliveryFailed) return deliveryFailureDiagnostic();
  if (input.oomDetected) return { code: 'CUDA_OOM', title: '训练显存不足', suggestion: '核对显存和训练配置后再试', action: 'compute' };
  if ((input.consecutiveNonFiniteLoss ?? 0) >= 3) {
    return { code: 'NAN_LOSS', title: '训练损失非有限', suggestion: '检查训练精度、学习率与样本', action: 'logs', signal: 'nonfinite_loss' };
  }
  return input.terminal ? { code: 'UNKNOWN', title: '训练故障待确认', suggestion: '打开训练日志核对最后一处错误', action: 'logs' } : null;
}

function safeDiagnosis(engine: TrainingEngine, input: TrainingDiagnosticInput, secrets: readonly string[]): TrainingDiagnostic | null {
  if (input.deliveryFailed) return deliveryFailureDiagnostic();
  try {
    const parsed = TrainingDiagnosticSchema.safeParse(engine.analyzeTrainingDiagnostic?.(input));
    if (!parsed.success) return fallbackDiagnosis(input);
    const diagnostic = parsed.data;
    // Redaction changes mean the untrusted engine returned evidence instead of a display-safe summary.
    const description = JSON.stringify(diagnostic);
    if (redactDiagnosticText(description, secrets) !== description) return fallbackDiagnosis(input);
    if (diagnostic.autoFixPatch && !input.isPatchSupported?.(diagnostic.autoFixPatch)) {
      const { autoFixPatch, ...safe } = diagnostic;
      return { ...safe, suggestion: '核对当前训练配置，再手动调整', action: safe.action ?? 'logs' };
    }
    return diagnostic;
  } catch { return fallbackDiagnosis(input); }
}

interface DiagnosisUpdate {
  terminal?: boolean;
  failureMessage?: string;
  oomDetected?: boolean;
}
export interface TrainerDiagnosisTracker {
  appendLine(line: string): string;
  redactLine(line: string): string;
  inspect(metrics: RunRecord['metrics'], options?: DiagnosisUpdate): TrainingDiagnostic | null | undefined;
}

export async function createTrainerDiagnosisTracker(opts: {
  ctx: PluginContext; run: RunRecord; engine: TrainingEngine; session: ComputeSession | null;
  profile?: ModelProfile | null;
}): Promise<TrainerDiagnosisTracker> {
  const { ctx, run, engine, session } = opts;
  const secrets = readTrainingSecrets(ctx);
  const profile = opts.profile !== undefined ? opts.profile
    : engine.analyzeTrainingDiagnostic ? await resolveDiagnosticProfile(engine, run) : null;
  const context = createDiagnosticContext(run, engine, session, profile);
  const recent: string[] = [];
  const add = (line: string): string => {
    const clean = redactDiagnosticText(line, secrets);
    recent.push(clean.slice(-MAX_EVIDENCE_CHARS));
    if (recent.length > MAX_LOG_LINES) recent.shift();
    return clean;
  };
  try {
    for (const log of ctx.runs.listLogs?.(run.id, { tail: true, limit: MAX_LOG_LINES }) ?? []) add(log.message);
  } catch { /* a missing log store must not interrupt training */ }
  let last = run.metrics?.trainingDiagnostic ?? null;
  return {
    appendLine: add,
    redactLine: (line) => redactDiagnosticText(line, secrets),
    inspect(metrics, options = {}) {
      const input: TrainingDiagnosticInput = {
        ...context, recentLogs: recent, lossHistory: metrics.lossHistory,
        consecutiveNonFiniteLoss: metrics.trainingLossState?.consecutiveNonFinite,
        oomDetected: options.oomDetected, terminal: options.terminal,
        ...(options.failureMessage ? { failureMessage: redactDiagnosticText(options.failureMessage, secrets) } : {}),
      };
      const next = safeDiagnosis(engine, input, secrets);
      if (JSON.stringify(next) === JSON.stringify(last)) return undefined;
      last = next;
      return next;
    },
  };
}

export async function diagnoseTerminalTrainingError(opts: {
  ctx: PluginContext; run: RunRecord; engine: TrainingEngine; session: ComputeSession | null;
  profile?: ModelProfile | null; message: string; oomDetected?: boolean;
}): Promise<TrainingDiagnostic | null> {
  const tracker = await createTrainerDiagnosisTracker(opts);
  const oomDetected = opts.oomDetected === true || (opts.run.metrics as TrainerRunMetrics).oomDetected === true;
  return tracker.inspect(opts.run.metrics, { terminal: true, failureMessage: opts.message, oomDetected })
    ?? opts.run.metrics.trainingDiagnostic ?? null;
}
