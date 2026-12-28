import {
  TrainingDiagnosticPatchSchema, type ModelProfile, type TrainingDiagnostic,
  type TrainingDiagnosticCode, type TrainingDiagnosticInput, type TrainingDiagnosticPatch, type TrainingLossPoint,
} from '@stelaxis/plugin-sdk';

const CUDA_OOM = /cuda(?: error:)?\s+(?:out of memory|oom)|torch\.cuda\.OutOfMemoryError|cud[an][\w_]*_status_alloc_failed|cublas_status_alloc_failed/i;
const GENERIC_OOM = /\bOutOfMemoryError\b|\boom[\s_-]*killer\b/i;
const BF16_ERROR = /(?:bf16|bfloat16).{0,100}(?:not supported|unsupported|not available|requires.{0,30}ampere|compute capability)|(?:does not support|unsupported).{0,30}(?:bf16|bfloat16)/i;
const HF_CONTEXT = /hugging\s*face|huggingface\.co|hfhubhttp(?:error)?|gatedrepo(?:error)?|\bhf\s+(?:hub|repository|401|403)/i;
const AUTH_ERROR = /\b(?:401|403)\b|permission denied|access denied|gatedrepo(?:error)?|gated (?:model|repo)|unauthorized|forbidden/i;
const DISK_ERROR = /\bENOSPC\b|\[Errno 28\]|no space left|disk quota exceeded|disk (?:is )?full|磁盘空间不足/i;
const MONITOR_DISCONNECT = /连续\s*\d+\s*次无法连接云端训练会话/i;
const NETWORK_ERROR = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH)\b|connection\s+(?:reset|lost|aborted|closed)|read\s+timed?\s*out|(?:session|runtime).{0,20}(?:disconnected|lost|expired|terminated)|网络断开|会话已断开/i;
const LOSS_ERROR = /(?:^|[^\w])(?:avr_|avg_|train_)?loss\s*["']?\s*[:=]\s*["']?[+-]?(?:nan|inf(?:inity)?)\b|\bnon[- ]finite\s+loss\b/i;
const GRADIENT_FAILURE = /(?:exploding grad(?:ient)?s?|grad(?:ient)?[_ ](?:norm|norms)\s*[:=]\s*[+-]?(?:nan|inf(?:inity)?)\b|non[- ]finite grad(?:ient)?s?)/i;
const FRAGMENTATION = /fragmentation|显存碎片|\b[1-9][\d.]*\s*(?:gib|gb)\s+(?:is )?reserved (?:by pytorch )?but unallocated/i;
const BF16_GPUS = new Set(['L4', 'A100', 'H100', 'G4']);
const MAX_LOG_LINES = 48;

type Finding = { code: TrainingDiagnosticCode; signal?: TrainingDiagnostic['signal'] };
type LoggedFinding = Finding & { priority: 0 | 1 | 2 };
type Candidate = readonly [TrainingDiagnosticPatch, string];
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function compareEvidence(text: string): LoggedFinding | undefined {
  if (DISK_ERROR.test(text)) return { code: 'DISK_FULL', priority: 2 };
  if (HF_CONTEXT.test(text) && AUTH_ERROR.test(text)) return { code: 'HF_UNAUTHORIZED', priority: 2 };
  if (BF16_ERROR.test(text)) return { code: 'BF16_UNSUPPORTED', priority: 2 };
  if (CUDA_OOM.test(text)) return { code: 'CUDA_OOM', priority: 2 };
  if (MONITOR_DISCONNECT.test(text) || NETWORK_ERROR.test(text)) return { code: 'NETWORK_DROP', priority: 1 };
  if (GENERIC_OOM.test(text)) return { code: 'CUDA_OOM', priority: 0 };
  return undefined;
}

function strongestEvidence(newestFirst: readonly string[]): LoggedFinding | undefined {
  let strongest: LoggedFinding | undefined;
  for (const line of newestFirst) {
    const finding = compareEvidence(line);
    if (finding && (!strongest || finding.priority > strongest.priority)) strongest = finding;
    if (strongest?.priority === 2) break;
  }
  return strongest;
}

function distinctLosses(input: readonly TrainingLossPoint[]): TrainingLossPoint[] {
  const byStep = new Map<number, TrainingLossPoint>();
  for (const point of input.slice(-32)) {
    if (!finite(point.step) || !finite(point.loss) || point.loss < 0) continue;
    byStep.set(point.step, point);
  }
  return [...byStep.values()].sort((a, b) => a.step - b.step).slice(-8);
}

function inspectDynamics(input: readonly TrainingLossPoint[]): Finding | undefined {
  const points = distinctLosses(input);
  if (points.length < 4) return undefined;
  const values = points.map((point) => point.loss);
  const first = Math.max(values[0]!, 1e-9);
  const last = values.at(-1)!;
  const slopes = values.slice(1).map((value, index) => value - values[index]!);
  const mostlyRising = slopes.filter((value) => value > 0).length >= slopes.length - 1;
  if (mostlyRising && last > first * 12 && last - first > 1) return { code: 'NAN_LOSS', signal: 'gradient_explosion' };

  const largest = Math.max(...values), smallest = Math.max(Math.min(...values), 1e-9);
  const turns = slopes.filter((value, index) => index > 0 && value * slopes[index - 1]! < 0).length;
  if (turns >= 3 && largest > smallest * 3 && largest - smallest > 0.1) return { code: 'NAN_LOSS', signal: 'loss_oscillation' };

  const paired = points.filter((point) => finite(point.validationLoss) && point.validationLoss >= 0);
  const start = paired[0], end = paired.at(-1);
  if (start && end && paired.length >= 4 && start.loss > 0 && (start.validationLoss ?? 0) > 0
    && end.loss < start.loss * 0.75 && end.validationLoss! > start.validationLoss! * 1.25) {
    const falling = paired.slice(1).filter((point, index) => point.loss < paired[index]!.loss).length;
    const rising = paired.slice(1).filter((point, index) => point.validationLoss! > paired[index]!.validationLoss!).length;
    if (falling >= paired.length - 2 && rising >= paired.length - 2) return { code: 'UNKNOWN', signal: 'overfitting' };
  }
  return undefined;
}

function readConfig(input: TrainingDiagnosticInput): Record<string, unknown> {
  return { ...input.profile?.defaults, ...input.config };
}

function rankReduction(config: Record<string, unknown>): Candidate[] {
  const rank = config.loraRank;
  return finite(rank) && rank > 8 ? [[{ loraRank: Math.max(8, Math.floor(rank / 2)) }, '降低 LoRA Rank 后复核训练设置']] : [];
}

function oomCandidates(profile: ModelProfile, config: Record<string, unknown>): Candidate[] {
  const candidates: Candidate[] = [];
  const capabilities = profile.capabilities;
  if (capabilities.supportsQuantize && (config.quantize === false || !config.quantizeMode || config.quantizeMode === 'none')) {
    for (const mode of ['qfloat8', 'fp8']) {
      if (capabilities.quantizeModes.includes(mode)) candidates.push([{ quantize: true, quantizeMode: mode }, '开启受支持的量化后复核显存']);
    }
  }
  if (capabilities.supportsTeCache && config.cacheTextEmbeddings !== true) candidates.push([{ cacheTextEmbeddings: true }, '开启文本嵌入缓存后复核显存']);
  if (capabilities.supportsGradientCheckpointing && config.gradientCheckpointing !== true) {
    candidates.push([{ gradientCheckpointing: true }, '开启梯度检查点后复核显存']);
  }
  if (finite(config.batchSize) && config.batchSize > 1) candidates.push([{ batchSize: 1 }, '将批量大小降至 1 后复核显存']);
  const resolution = config.resolution;
  if (finite(resolution)) {
    const lower = [...new Set(capabilities.supportedResolutions)].filter((candidate) => candidate < resolution).sort((a, b) => b - a);
    for (const next of lower) candidates.push([{ resolution: next }, '降低训练分辨率后复核显存']);
  }
  return [...candidates, ...rankReduction(config)];
}

function numericCandidates(input: TrainingDiagnosticInput, config: Record<string, unknown>): Candidate[] {
  const candidates: Candidate[] = [];
  const lr = config.learningRate;
  if (finite(lr) && lr > 2e-8) {
    const patch = { learningRate: Number((lr / 2).toPrecision(4)) };
    if (config.dtype === 'fp16' && input.session && BF16_GPUS.has(input.session.hardware)) {
      candidates.push([{ ...patch, dtype: 'bf16' }, '减半学习率并复核 BF16 精度']);
    }
    candidates.push([patch, '将学习率减半后复核训练设置']);
  }
  return candidates;
}

function chooseCandidate(input: TrainingDiagnosticInput, options: readonly Candidate[]): Candidate | undefined {
  if (!input.profile) return undefined;
  const config = readConfig(input);
  return options.find(([patch]) => TrainingDiagnosticPatchSchema.safeParse(patch).success
    && Object.entries(patch).some(([key, value]) => config[key] !== value)
    && (!input.isPatchSupported || input.isPatchSupported(patch)));
}

function formatFinding(finding: Finding, input: TrainingDiagnosticInput): TrainingDiagnostic {
  const { code, signal } = finding;
  const config = readConfig(input);
  if (code === 'CUDA_OOM') {
    const fix = input.profile ? chooseCandidate(input, oomCandidates(input.profile, config)) : undefined;
    const fragmented = signal === 'vram_fragmentation';
    return {
      code, title: fragmented ? '疑似显存碎片' : '训练显存不足',
      suggestion: fix?.[1] ?? '在算力池选更大显存后重新预检',
      ...fix ? { autoFixPatch: fix[0] } : { action: 'compute' },
      ...(signal ? { signal } : {}),
    };
  }
  if (code === 'NAN_LOSS') {
    const fix = chooseCandidate(input, numericCandidates(input, config));
    return {
      code, title: signal === 'gradient_explosion' ? '疑似梯度爆炸' : signal === 'loss_oscillation' ? '训练损失震荡' : '训练损失非有限',
      suggestion: fix?.[1] ?? '检查训练精度、学习率与样本',
      ...(fix ? { autoFixPatch: fix[0] } : { action: 'logs' }), ...(signal ? { signal } : {}),
    };
  }
  if (code === 'BF16_UNSUPPORTED') {
    const fix = config.dtype === 'bf16' ? chooseCandidate(input, [[{ dtype: 'fp16' }, '切换 FP16 后重新预检']]) : undefined;
    return { code, title: '显卡不支持 BF16', suggestion: fix?.[1] ?? '核对显卡与训练精度', ...(fix ? { autoFixPatch: fix[0] } : { action: 'compute' }) };
  }
  if (code === 'HF_UNAUTHORIZED') return { code, title: '模型源访问受限', suggestion: '打开模型源权限，核对访问令牌和授权', action: 'model_sources' };
  if (code === 'DISK_FULL') return { code, title: '训练存储空间不足', suggestion: '在存储设置核对剩余空间再重试', action: 'storage' };
  if (code === 'NETWORK_DROP') return { code, title: '训练连接中断', suggestion: '到算力池核对会话和连接后再操作', action: 'compute' };
  if (signal === 'overfitting') {
    const fix = chooseCandidate(input, rankReduction(config));
    return { code, signal, title: '疑似过拟合', suggestion: fix?.[1] ?? '检查验证集和训练时长', ...(fix ? { autoFixPatch: fix[0] } : { action: 'logs' }) };
  }
  return { code: 'UNKNOWN', title: '训练故障待确认', suggestion: '打开训练日志核对最后一处错误', action: 'logs' };
}

export function analyzeTrainingDiagnostic(input: TrainingDiagnosticInput): TrainingDiagnostic | null {
  if (input.deliveryFailed) return { code: 'UNKNOWN', title: '交付未完成', suggestion: '恢复原始产物后重试交付', action: 'retry_delivery' };
  const lines = (input.recentLogs ?? []).slice(-MAX_LOG_LINES).map((line) => line.slice(-2048));
  const terminalMessage = input.failureMessage?.slice(-2048);
  const evidence = terminalMessage ? [terminalMessage, ...lines.slice().reverse()] : lines.slice().reverse();
  const specific = input.terminal || input.oomDetected ? strongestEvidence(evidence) : undefined;
  if (specific) {
    const fragmented = specific.code === 'CUDA_OOM' && evidence.some((line) => FRAGMENTATION.test(line));
    return formatFinding(fragmented ? { code: 'CUDA_OOM', signal: 'vram_fragmentation' } : specific, input);
  }
  if (input.oomDetected) {
    return formatFinding({ code: 'CUDA_OOM', ...(evidence.some((line) => FRAGMENTATION.test(line)) ? { signal: 'vram_fragmentation' } : {}) }, input);
  }
  const badSteps = input.consecutiveNonFiniteLoss;
  const explicitTerminalLoss = input.terminal && ((terminalMessage && LOSS_ERROR.test(terminalMessage))
    || (badSteps !== 0 && lines.some((line) => LOSS_ERROR.test(line))));
  if ((badSteps ?? 0) >= 3 || explicitTerminalLoss) {
    return formatFinding({ code: 'NAN_LOSS', signal: 'nonfinite_loss' }, input);
  }
  if (evidence.slice(0, input.terminal ? MAX_LOG_LINES : 1).some((line) => GRADIENT_FAILURE.test(line))) {
    return formatFinding({ code: 'NAN_LOSS', signal: 'gradient_explosion' }, input);
  }
  const dynamics = inspectDynamics(input.lossHistory ?? []);
  return dynamics ? formatFinding(dynamics, input) : input.terminal ? formatFinding({ code: 'UNKNOWN' }, input) : null;
}
