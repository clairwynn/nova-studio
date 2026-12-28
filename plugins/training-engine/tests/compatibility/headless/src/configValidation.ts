import type {
  ModelProfile,
  ParamConflictSeverity,
  TrainJobSpec,
  VramEstimateBreakdown,
} from '@stelaxis/plugin-sdk';

export const MAX_TRAIN_SEED = 2_147_483_647;
export const GC_DISABLED_ACTIVATION_MULTIPLIER = 2.0;

const ALLOWED_DTYPES: ReadonlySet<string> = new Set(['bf16', 'fp16', 'fp32']);
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f]/;

export interface ResolvedProfileCapabilities {
  gradientCheckpointing: boolean;
  disableSampling: boolean;
  cacheTextEmbeddings: boolean;
  quantizeTe: boolean;
}

export interface CapabilityConflictItem {
  id: string;
  severity: ParamConflictSeverity;
  message: string;
  autoFixPatch?: Record<string, unknown>;
}

export function parseOptionalSeed(raw: unknown, label?: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const prefix = label ? `${label}的` : '';
  const errMsg = `${prefix}随机种子 seed 必须为 0 至 ${MAX_TRAIN_SEED} 之间的整数`;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > MAX_TRAIN_SEED) throw new Error(errMsg);
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) throw new Error(errMsg);
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TRAIN_SEED) throw new Error(errMsg);
    return parsed === 0 ? 0 : parsed;
  }
  throw new Error(errMsg);
}

export function resolveProfileGradientCheckpointing(
  profile: ModelProfile,
  extra: Record<string, unknown>,
): boolean {
  const raw = extra.gradientCheckpointing;
  if (raw !== undefined && typeof raw !== 'boolean') {
    throw new Error(`模型画像「${profile.name}」的梯度检查点 gradientCheckpointing 必须为布尔值`);
  }
  if (!profile.capabilities.supportsGradientCheckpointing) {
    if (raw === true) {
      throw new Error(`模型画像「${profile.name}」不支持梯度检查点（gradientCheckpointing），请关闭该开关`);
    }
    return false;
  }
  return typeof raw === 'boolean' ? raw : true;
}

export function resolveLegacyGradientCheckpointing(
  merged: Record<string, unknown>,
  recipeName: string,
): boolean {
  const raw = merged.gradientCheckpointing;
  if (raw !== undefined && typeof raw !== 'boolean') {
    throw new Error(`配方「${recipeName}」的梯度检查点 gradientCheckpointing 必须为布尔值`);
  }
  return typeof raw === 'boolean' ? raw : true;
}

export function resolveProfileCapabilities(
  profile: ModelProfile,
  spec: TrainJobSpec,
  extra: Record<string, unknown>,
  resolvedQuantize: boolean,
): ResolvedProfileCapabilities {
  const supportedRes = profile.capabilities.supportedResolutions;
  if (supportedRes.length > 0 && !supportedRes.includes(spec.resolution)) {
    throw new Error(
      `模型画像「${profile.name}」不支持分辨率 ${spec.resolution}（支持：${supportedRes.join('/')}）`,
    );
  }
  const gradientCheckpointing = resolveProfileGradientCheckpointing(profile, extra);

  if (extra.cacheTextEmbeddings !== undefined && typeof extra.cacheTextEmbeddings !== 'boolean') {
    throw new Error(`模型画像「${profile.name}」的 cacheTextEmbeddings 必须为布尔值`);
  }
  if (
    !profile.capabilities.supportsTeCache &&
    (spec.cacheTextEmbeddings === true || extra.cacheTextEmbeddings === true)
  ) {
    throw new Error(`模型画像「${profile.name}」不支持文本编码器缓存（cacheTextEmbeddings），请关闭该开关`);
  }

  if (extra.disableSampling !== undefined && typeof extra.disableSampling !== 'boolean') {
    throw new Error(`模型画像「${profile.name}」的 disableSampling 必须为布尔值`);
  }
  if (
    !profile.capabilities.supportsMidSampling &&
    (spec.disableSampling === false || extra.disableSampling === false)
  ) {
    throw new Error(
      `模型画像「${profile.name}」不支持训练中途采样（supportsMidSampling=false），必须关闭中途采样`,
    );
  }

  const specResume = typeof spec.resumeCheckpointPath === 'string' ? spec.resumeCheckpointPath.trim() : '';
  const extraResume =
    typeof extra.resumeCheckpointPath === 'string' ? extra.resumeCheckpointPath.trim() : '';
  if (!profile.capabilities.supportsResume && Boolean(specResume || extraResume)) {
    throw new Error(`模型画像「${profile.name}」不支持断点续训（supportsResume=false），不能指定续训检查点`);
  }

  if (extra.quantizeTe !== undefined && typeof extra.quantizeTe !== 'boolean') {
    throw new Error(`模型画像「${profile.name}」的文本编码器量化 quantizeTe 必须为布尔值`);
  }
  if (!profile.capabilities.supportsQuantize && extra.quantizeTe === true) {
    throw new Error(`模型画像「${profile.name}」不支持主干与文本编码器量化（quantizeTe）`);
  }

  return {
    gradientCheckpointing,
    disableSampling: spec.disableSampling,
    cacheTextEmbeddings: spec.cacheTextEmbeddings,
    quantizeTe: resolvedQuantize && extra.quantizeTe !== false,
  };
}

export function resolveLegacyQuantizeTe(
  merged: Record<string, unknown>,
  resolvedQuantize: boolean,
  recipeName: string,
): boolean {
  if (merged.quantizeTe !== undefined && typeof merged.quantizeTe !== 'boolean') {
    throw new Error(`配方「${recipeName}」的文本编码器量化 quantizeTe 必须为布尔值`);
  }
  return resolvedQuantize && merged.quantizeTe !== false;
}

export function parseOptionalDtype(raw: unknown, fallback: string, label: string): string {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string' || !ALLOWED_DTYPES.has(raw.trim())) {
    throw new Error(`${label}的计算精度 dtype 无效（仅支持 bf16 / fp16 / fp32）`);
  }
  return raw.trim();
}

export function parseOptionalSafeString(
  raw: unknown,
  fallback: string | undefined,
  fieldName: string,
  label: string,
): string | undefined {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') throw new Error(`${label}的参数 ${fieldName} 必须为字符串`);
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (UNSAFE_CONTROL_RE.test(trimmed)) throw new Error(`${label}的参数 ${fieldName} 包含非法控制字符`);
  return trimmed;
}

export function parseOptionalSampleEvery(raw: unknown, fallback: number, label: string): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const errMsg = `${label}的采样间隔 sampleEvery 必须为正整数`;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1) throw new Error(errMsg);
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) throw new Error(errMsg);
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(errMsg);
    return parsed;
  }
  throw new Error(errMsg);
}

export function parseSamplePrompts(raw: unknown): string[] {
  const list = typeof raw === 'string' ? raw.split(/\r?\n/) : Array.isArray(raw) ? raw : [];
  return list
    .filter((item): item is string => typeof item === 'string')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !UNSAFE_CONTROL_RE.test(s));
}

export function resolveVramGcMultiplier(
  profile: ModelProfile,
  config?: Record<string, unknown>,
): number {
  if (!profile.capabilities.supportsGradientCheckpointing) return 1.0;
  if (config && config.gradientCheckpointing === false) return GC_DISABLED_ACTIVATION_MULTIPLIER;
  return 1.0;
}

export function applyGcActivationAdjustment(
  profile: ModelProfile,
  base: VramEstimateBreakdown,
  config?: Record<string, unknown>,
): VramEstimateBreakdown {
  const mult = resolveVramGcMultiplier(profile, config);
  if (mult === 1.0) return base;
  const round4 = (v: number) => Math.round(v * 10_000) / 10_000;
  const batchActivationGb = round4(base.batchActivationGb * mult);
  const totalGb = Math.max(
    0,
    round4(base.modelGb - base.teOffloadSavingGb + batchActivationGb + base.loraOverheadGb + base.cudaBaselineGb),
  );
  return { ...base, batchActivationGb, totalGb };
}

export function collectCapabilityConflicts(
  profile: ModelProfile,
  effective: Record<string, unknown>,
  belowMinVram: boolean,
): CapabilityConflictItem[] {
  const out: CapabilityConflictItem[] = [];
  const patch = (p: Record<string, unknown>) => (belowMinVram ? undefined : p);
  const supported = profile.capabilities.supportedResolutions;
  const rawResolution = effective.resolution;
  const resolution = typeof rawResolution === 'number' || typeof rawResolution === 'string' ? Number(rawResolution) : NaN;
  if (supported.length > 0 && !supported.includes(resolution)) {
    const wanted = Number.isFinite(resolution) ? resolution : profile.defaults.resolution;
    const nearest = supported.reduce((best, value) => Math.abs(value - wanted) < Math.abs(best - wanted) ? value : best);
    out.push({
      id: 'unsupported-resolution',
      severity: 'error',
      message: '当前分辨率不在模型画像的可选范围内',
      autoFixPatch: patch({ resolution: nearest }),
    });
  }
  if (!profile.capabilities.supportsGradientCheckpointing && effective.gradientCheckpointing === true) {
    out.push({
      id: 'unsupported-gradient-checkpointing',
      severity: 'error',
      message: '该模型不支持梯度检查点，请关闭该开关',
      autoFixPatch: patch({ gradientCheckpointing: false }),
    });
  }
  if (!profile.capabilities.supportsTeCache && effective.cacheTextEmbeddings === true) {
    out.push({
      id: 'unsupported-te-cache',
      severity: 'error',
      message: '该模型不支持文本编码器缓存，请关闭该开关',
      autoFixPatch: patch({ cacheTextEmbeddings: false }),
    });
  }
  if (!profile.capabilities.supportsMidSampling && effective.disableSampling === false) {
    out.push({
      id: 'unsupported-mid-sampling',
      severity: 'error',
      message: '该模型不支持训练中途采样，请关闭中途采样',
      autoFixPatch: patch({ disableSampling: true }),
    });
  }
  if (
    !profile.capabilities.supportsResume &&
    typeof effective.resumeCheckpointPath === 'string' &&
    effective.resumeCheckpointPath.trim().length > 0
  ) {
    out.push({
      id: 'unsupported-resume',
      severity: 'error',
      message: '该模型不支持断点续训，请清空检查点路径',
      autoFixPatch: patch({ resumeCheckpointPath: '' }),
    });
  }
  if (!profile.capabilities.supportsQuantize && effective.quantizeTe === true) {
    out.push({
      id: 'unsupported-quantize-te',
      severity: 'error',
      message: '该模型不支持文本编码器量化，请关闭该开关',
      autoFixPatch: patch({ quantizeTe: false }),
    });
  }
  if (effective.seed !== undefined && effective.seed !== null && effective.seed !== '') {
    try {
      parseOptionalSeed(effective.seed);
    } catch {
      out.push({
        id: 'invalid-seed',
        severity: 'error',
        message: '随机种子需为 0 至 2147483647 之间的整数',
        autoFixPatch: patch({ seed: null }),
      });
    }
  }
  return out;
}
