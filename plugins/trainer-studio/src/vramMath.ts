import {
  estimateModelProfileVram,
  type ModelProfile,
  type ParamConflictSeverity,
  type TrainingEngine,
} from '@stelaxis/plugin-sdk';
import {
  checkSafeOptionalString,
  cleanSafeRecord,
  DTYPE_SET,
  parseSamplePrompts,
  parseSeedInput,
  toFiniteNum,
  validateRawQuantizeTypes,
} from './requestSchemas.js';

export interface VramSegment {
  label: string;
  gb: number;
  tone: 'accent' | 'neutral' | 'warning';
}

export interface RangeConflictItem {
  id: string;
  severity: ParamConflictSeverity;
  message: string;
  autoFixPatch?: Record<string, unknown>;
}

export interface QuantizeResolution {
  quantize: boolean;
  quantizeMode: string;
  invalidReason?: string;
  defaultMode: string;
}

export interface RawFieldIssues {
  invalidSeed?: boolean;
  invalidDtype?: boolean;
  invalidOptimizer?: string;
  invalidScheduler?: string;
  invalidModelPath?: string;
  invalidGradientCheckpointing?: boolean;
  invalidTeCache?: boolean;
  invalidDisableSampling?: boolean;
  invalidResumePath?: string;
  invalidQuantizeTe?: boolean;
  invalidNoiseScheduler?: boolean;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const posOr = (v: unknown, fb: number): number => {
  const n = toFiniteNum(v);
  return n !== undefined && n > 0 ? n : fb;
};
const readNumOrNaN = (raw: Record<string, unknown>, key: string, fallback: number): number => {
  if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined || raw[key] === null || raw[key] === '') {
    return fallback;
  }
  const n = toFiniteNum(raw[key]);
  return n === undefined ? Number.NaN : n;
};
const clampInt = (v: number, min: number, max: number, fb: number): number =>
  Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fb;

export function getPreferredQuantizeMode(profile: ModelProfile): string {
  if (!profile.capabilities.supportsQuantize) return 'none';
  const def = profile.defaults.quantizeMode.trim();
  if (def && def.toLowerCase() !== 'none' && profile.capabilities.quantizeModes.includes(def)) return def;
  return profile.capabilities.quantizeModes.find((m) => m.toLowerCase() !== 'none') ?? 'none';
}

export function normalizeQuantize(profile: ModelProfile, raw: Record<string, unknown>): QuantizeResolution {
  const defaultMode =
    profile.capabilities.supportsQuantize && profile.capabilities.quantizeModes.includes(profile.defaults.quantizeMode)
      ? profile.defaults.quantizeMode
      : getPreferredQuantizeMode(profile);
  const quantTypeErr = validateRawQuantizeTypes(raw);
  if (quantTypeErr) return { quantize: false, quantizeMode: defaultMode, invalidReason: quantTypeErr, defaultMode };
  const qm = typeof raw.quantizeMode === 'string' && raw.quantizeMode.trim() ? raw.quantizeMode.trim() : undefined;
  const qt = typeof raw.qtype === 'string' && raw.qtype.trim() ? raw.qtype.trim() : undefined;
  const qBool = typeof raw.quantize === 'boolean' ? raw.quantize : undefined;
  if (qm && qt && qm !== qt) {
    return { quantize: false, quantizeMode: qm, invalidReason: `量化模式 quantizeMode(${qm}) 与 qtype(${qt}) 冲突`, defaultMode };
  }
  const requested = qm ?? qt ?? (qBool === false ? 'none' : defaultMode);
  if (requested.toLowerCase() === 'none') {
    if (!profile.capabilities.supportsQuantize && qBool === true) {
      return { quantize: false, quantizeMode: 'none', invalidReason: `模型「${profile.name}」不支持主干量化`, defaultMode: 'none' };
    }
    return { quantize: false, quantizeMode: 'none', defaultMode };
  }
  if (!profile.capabilities.supportsQuantize || !profile.capabilities.quantizeModes.includes(requested)) {
    const allowed = profile.capabilities.supportsQuantize ? profile.capabilities.quantizeModes.join('/') : 'none';
    return { quantize: false, quantizeMode: requested, invalidReason: `模型不支持量化模式 "${requested}"（可选：${allowed}）`, defaultMode };
  }
  if (qBool === false && defaultMode.toLowerCase() !== 'none') {
    return { quantize: false, quantizeMode: 'none', defaultMode };
  }
  return { quantize: true, quantizeMode: requested, defaultMode };
}

export function computeVramBreakdown(
  profile: ModelProfile,
  engine: TrainingEngine | null | undefined,
  cfg: Record<string, unknown>,
  validQuant: boolean,
): { totalGb: number; vramSegments: VramSegment[] } {
  const safeBatch = posOr(cfg.batchSize, profile.defaults.batchSize);
  const safeRes = posOr(cfg.resolution, profile.defaults.resolution);
  const safeRank = posOr(cfg.loraRank, profile.defaults.loraRank);
  const safeCfg = { ...cfg, batchSize: safeBatch, resolution: safeRes, loraRank: safeRank };
  const supportsGc = profile.capabilities.supportsGradientCheckpointing !== false;
  const gcOff = supportsGc && cfg.gradientCheckpointing === false;
  const b = estimateModelProfileVram(profile, {
    quantize: validQuant ? Boolean(cfg.quantize) : false,
    quantizeMode: validQuant ? String(cfg.quantizeMode) : 'none',
    cacheTextEmbeddings: cfg.cacheTextEmbeddings === true,
    batchSize: safeBatch,
    resolution: safeRes,
    loraRank: safeRank,
  });
  const gcExtraGb = gcOff ? b.batchActivationGb : 0;
  const effectiveActivationGb = round2(b.batchActivationGb + gcExtraGb);
  const localTotalGb = round2(b.totalGb + gcExtraGb);
  let totalGb = localTotalGb;
  if (validQuant && engine?.estimateVramGb) {
    try {
      const engEst = engine.estimateVramGb(profile, safeCfg);
      if (typeof engEst === 'number' && Number.isFinite(engEst) && engEst > 0) totalGb = round2(engEst);
    } catch { /* fallback to SDK breakdown */ }
  }
  const modelNet = Math.max(0, round2(b.modelGb - b.teOffloadSavingGb));
  const vramSegments: VramSegment[] = [
    { label: '底模权重', gb: modelNet, tone: 'accent' },
    { label: '激活与批次', gb: effectiveActivationGb, tone: 'warning' },
    { label: 'LoRA 适配器', gb: round2(b.loraOverheadGb), tone: 'neutral' },
    { label: 'CUDA 基线', gb: round2(b.cudaBaselineGb), tone: 'neutral' },
  ];
  const extra = round2(totalGb - localTotalGb);
  if (extra > 0.05) vramSegments.push({ label: '引擎开销', gb: extra, tone: 'neutral' });
  return { totalGb, vramSegments };
}

export function buildEffectiveConfig(
  profile: ModelProfile,
  rawConfig?: Record<string, unknown>,
): { resolved: Record<string, unknown>; quant: QuantizeResolution; issues: RawFieldIssues } {
  const src = cleanSafeRecord(rawConfig);
  const quant = normalizeQuantize(profile, src);
  const issues: RawFieldIssues = {};
  const steps = readNumOrNaN(src, 'steps', profile.defaults.steps);
  const saveFallback = Number.isFinite(steps) && steps >= 1 ? Math.min(profile.defaults.saveEvery, Math.round(steps)) : profile.defaults.saveEvery;
  const saveEvery = readNumOrNaN(src, 'saveEvery', saveFallback);
  const optChk = checkSafeOptionalString(src.optimizer, 'optimizer');
  const schChk = checkSafeOptionalString(src.scheduler, 'scheduler');
  const modChk = checkSafeOptionalString(src.modelNameOrPath, 'modelNameOrPath');
  const resChk = checkSafeOptionalString(src.resumeCheckpointPath, 'resumeCheckpointPath');
  if (!optChk.ok) issues.invalidOptimizer = optChk.error;
  if (!schChk.ok) issues.invalidScheduler = schChk.error;
  if (!modChk.ok) issues.invalidModelPath = modChk.error;
  if (!resChk.ok) issues.invalidResumePath = resChk.error;
  const supportsGc = profile.capabilities.supportsGradientCheckpointing !== false;
  const supportsTe = profile.capabilities.supportsTeCache !== false;
  const supportsMid = profile.capabilities.supportsMidSampling !== false;

  const readBoolFlag = (
    key: 'cacheTextEmbeddings' | 'gradientCheckpointing' | 'disableSampling',
    fallback: boolean,
    issueKey: 'invalidTeCache' | 'invalidGradientCheckpointing' | 'invalidDisableSampling',
  ): unknown => {
    if (src[key] === undefined) return fallback;
    if (typeof src[key] === 'boolean') return src[key];
    issues[issueKey] = true;
    return src[key];
  };
  let dtype: unknown = profile.defaults.dtype;
  if (src.dtype !== undefined && src.dtype !== null && src.dtype !== '') {
    if (typeof src.dtype === 'string' && DTYPE_SET.has(src.dtype.trim())) dtype = src.dtype.trim();
    else { issues.invalidDtype = true; dtype = src.dtype; }
  }
  const cacheTextEmbeddings = readBoolFlag('cacheTextEmbeddings', supportsTe ? profile.defaults.cacheTextEmbeddings : false, 'invalidTeCache');
  const gradientCheckpointing = readBoolFlag('gradientCheckpointing', supportsGc, 'invalidGradientCheckpointing');
  const disableSampling = readBoolFlag('disableSampling', supportsMid ? profile.defaults.disableSampling : true, 'invalidDisableSampling');

  const resolved: Record<string, unknown> = {
    ...src,
    steps, learningRate: readNumOrNaN(src, 'learningRate', profile.defaults.learningRate),
    loraRank: readNumOrNaN(src, 'loraRank', profile.defaults.loraRank),
    resolution: readNumOrNaN(src, 'resolution', profile.defaults.resolution),
    batchSize: readNumOrNaN(src, 'batchSize', profile.defaults.batchSize),
    gradAccum: readNumOrNaN(src, 'gradAccum', profile.defaults.gradAccum), saveEvery,
    optimizer: optChk.ok ? (optChk.value ?? profile.defaults.optimizer) : src.optimizer,
    scheduler: schChk.ok ? (schChk.value ?? profile.defaults.scheduler) : src.scheduler,
    dtype, quantize: quant.quantize, quantizeMode: quant.quantizeMode,
    cacheTextEmbeddings, gradientCheckpointing, disableSampling,
    sampleEvery: readNumOrNaN(src, 'sampleEvery', profile.defaults.sampleEvery),
    samplePrompts: parseSamplePrompts(src.samplePrompts) ?? [],
  };
  delete resolved.qtype;
  if (!modChk.ok) resolved.modelNameOrPath = src.modelNameOrPath;
  else if (modChk.value) resolved.modelNameOrPath = modChk.value;
  else delete resolved.modelNameOrPath;
  if (!resChk.ok) resolved.resumeCheckpointPath = src.resumeCheckpointPath;
  else if (resChk.value) resolved.resumeCheckpointPath = resChk.value;
  else delete resolved.resumeCheckpointPath;

  const parsedSeed = parseSeedInput(src.seed);
  if (parsedSeed.status === 'empty') delete resolved.seed;
  else if (parsedSeed.status === 'valid') resolved.seed = parsedSeed.value;
  else { issues.invalidSeed = true; resolved.seed = src.seed; }

  if (src.quantizeTe !== undefined && typeof src.quantizeTe !== 'boolean') issues.invalidQuantizeTe = true;
  if (src.noiseScheduler === '' || src.noiseScheduler === null) delete resolved.noiseScheduler;
  else if (src.noiseScheduler !== undefined) {
    const nsChk = checkSafeOptionalString(src.noiseScheduler, 'noiseScheduler');
    if (nsChk.ok && nsChk.value) resolved.noiseScheduler = nsChk.value;
    else issues.invalidNoiseScheduler = true;
  }
  return { resolved, quant, issues };
}

export function collectParamRangeConflicts(
  profile: ModelProfile,
  resolved: Record<string, unknown>,
  quant: QuantizeResolution,
  issues: RawFieldIssues = {},
): RangeConflictItem[] {
  const out: RangeConflictItem[] = [];
  if (quant.invalidReason) {
    out.push({ id: 'unsupported-quantize-mode', severity: 'error', message: quant.invalidReason, autoFixPatch: { quantizeMode: quant.defaultMode, quantize: quant.defaultMode !== 'none' } });
  }
  const steps = Number(resolved.steps);
  if (!Number.isInteger(steps) || steps < 50 || steps > 50_000) {
    out.push({ id: 'invalid-steps', severity: 'error', message: '总步数需为 50–50000 之间的整数', autoFixPatch: { steps: clampInt(steps, 50, 50_000, profile.defaults.steps) } });
  }
  const safeSteps = Number.isInteger(steps) && steps >= 50 ? steps : clampInt(steps, 50, 50_000, profile.defaults.steps);
  const saveEvery = Number(resolved.saveEvery);
  if (!Number.isInteger(saveEvery) || saveEvery < 1 || saveEvery > safeSteps) {
    const fixedSave = Math.max(1, Math.min(safeSteps, profile.defaults.saveEvery <= safeSteps ? profile.defaults.saveEvery : safeSteps));
    out.push({ id: 'save-every-gt-steps', severity: 'error', message: `保存间隔 (${Number.isFinite(saveEvery) ? saveEvery : '无效'}) 需为 1–${safeSteps} 的整数`, autoFixPatch: { saveEvery: fixedSave } });
  }
  const lr = Number(resolved.learningRate);
  if (!Number.isFinite(lr) || lr <= 0 || lr > 1) {
    out.push({ id: 'invalid-learning-rate', severity: 'error', message: '学习率必须大于 0 且不超过 1', autoFixPatch: { learningRate: profile.defaults.learningRate } });
  }
  const rank = Number(resolved.loraRank);
  if (!Number.isInteger(rank) || rank < 4 || rank > 256) {
    out.push({ id: 'invalid-lora-rank', severity: 'error', message: 'LoRA Rank 需为 4–256 之间的整数', autoFixPatch: { loraRank: clampInt(rank, 4, 256, profile.defaults.loraRank) } });
  }
  const bs = Number(resolved.batchSize);
  if (!Number.isInteger(bs) || bs < 1 || bs > 16) {
    out.push({ id: 'invalid-batch-size', severity: 'error', message: 'Batch Size 需为 1–16 之间的整数', autoFixPatch: { batchSize: clampInt(bs, 1, 16, profile.defaults.batchSize) } });
  }
  const ga = Number(resolved.gradAccum);
  if (!Number.isInteger(ga) || ga < 1 || ga > 64) {
    out.push({ id: 'invalid-grad-accum', severity: 'error', message: '梯度累积需为 1–64 之间的整数', autoFixPatch: { gradAccum: clampInt(ga, 1, 64, profile.defaults.gradAccum) } });
  }
  const res = Number(resolved.resolution);
  const supportedRes = profile.capabilities.supportedResolutions;
  if (!Number.isInteger(res) || (supportedRes.length > 0 ? !supportedRes.includes(res) : res < 256 || res > 2048)) {
    const nearest = supportedRes.length > 0
      ? supportedRes.reduce((best, cur) => (Math.abs(cur - (Number.isFinite(res) ? res : profile.defaults.resolution)) < Math.abs(best - (Number.isFinite(res) ? res : profile.defaults.resolution)) ? cur : best), supportedRes[0]!)
      : clampInt(res, 256, 2048, profile.defaults.resolution);
    out.push({ id: 'unsupported-resolution', severity: 'error', message: supportedRes.length > 0 ? `分辨率 ${Number.isFinite(res) ? res : '无效'} 不受支持（可选：${supportedRes.join('/')}）` : '分辨率需为 256–2048 之间的整数', autoFixPatch: { resolution: nearest } });
  }
  const sampleEvery = Number(resolved.sampleEvery);
  if (!Number.isInteger(sampleEvery) || sampleEvery < 1 || sampleEvery > 50_000) {
    out.push({ id: 'invalid-sample-every', severity: 'error', message: '采样间隔需为 1–50000 之间的整数', autoFixPatch: { sampleEvery: profile.defaults.sampleEvery } });
  }
  const pushErr = (id: string, message: string, autoFixPatch?: Record<string, unknown>) =>
    out.push({ id, severity: 'error', message, ...(autoFixPatch ? { autoFixPatch } : {}) });
  if (issues.invalidOptimizer) pushErr('invalid-optimizer', issues.invalidOptimizer, { optimizer: profile.defaults.optimizer });
  if (issues.invalidScheduler) pushErr('invalid-scheduler', issues.invalidScheduler, { scheduler: profile.defaults.scheduler });
  if (issues.invalidModelPath) pushErr('invalid-model-path', issues.invalidModelPath, { modelNameOrPath: '' });
  if (issues.invalidDtype) pushErr('invalid-dtype', `不支持的精度类型：${String(resolved.dtype)}`, { dtype: profile.defaults.dtype });
  if (issues.invalidSeed || (resolved.seed !== undefined && parseSeedInput(resolved.seed).status === 'invalid')) {
    pushErr('invalid-seed', '随机种子需为 0–2147483647 之间的整数', { seed: null });
  }
  if (issues.invalidGradientCheckpointing) pushErr('invalid-gradient-checkpointing', '梯度检查点参数必须为布尔值', { gradientCheckpointing: profile.capabilities.supportsGradientCheckpointing !== false });
  else if (resolved.gradientCheckpointing === true && profile.capabilities.supportsGradientCheckpointing === false) pushErr('unsupported-gradient-checkpointing', '该模型不支持梯度检查点', { gradientCheckpointing: false });
  if (issues.invalidTeCache) pushErr('invalid-te-cache', '缓存文本嵌入参数必须为布尔值', { cacheTextEmbeddings: false });
  else if (resolved.cacheTextEmbeddings === true && profile.capabilities.supportsTeCache === false) pushErr('unsupported-te-cache', '该模型不支持文本编码器缓存', { cacheTextEmbeddings: false });
  if (issues.invalidDisableSampling) pushErr('invalid-disable-sampling', '关闭中途采样参数必须为布尔值', { disableSampling: true });
  else if (resolved.disableSampling === false && profile.capabilities.supportsMidSampling === false) pushErr('unsupported-mid-sampling', '该模型不支持中途采样', { disableSampling: true });
  if (issues.invalidResumePath) pushErr('invalid-resume-path', issues.invalidResumePath, { resumeCheckpointPath: '' });
  else if (typeof resolved.resumeCheckpointPath === 'string' && resolved.resumeCheckpointPath.trim() && profile.capabilities.supportsResume === false) pushErr('unsupported-resume', '该模型不支持断点续训', { resumeCheckpointPath: '' });
  if (issues.invalidQuantizeTe) pushErr('invalid-quantize-te', 'quantizeTe 必须为布尔值', { quantizeTe: false });
  else if (resolved.quantizeTe === true && profile.capabilities.supportsQuantize === false) pushErr('unsupported-quantize-te', '该模型不支持文本编码器量化', { quantizeTe: false });
  if (issues.invalidNoiseScheduler) pushErr('invalid-noise-scheduler', 'noiseScheduler 必须为非空字符串', { noiseScheduler: profile.family === 'sdxl' ? 'ddpm' : 'flowmatch' });
  return out;
}
