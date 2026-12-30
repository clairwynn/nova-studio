import { z } from 'zod';
import { SettingsFieldSchema } from './manifest.js';

export const PARAM_CONFLICT_MESSAGE_MAX_LENGTH = 60;
export const VRAM_CUDA_BASELINE_GB = 1.2;

export const ModelAssetRoleSchema = z.enum([
  'transformer',
  'unet',
  'vae',
  'text_encoder',
  'text_encoder_2',
  'lora_base',
  'repo',
  'auxiliary',
]);

export const ModelAssetSourceTypeSchema = z.enum([
  'huggingface',
  'modelscope',
  'civitai',
  'direct_url',
  'local_path',
]);

export const ModelAssetSourceSchema = z.object({
  role: ModelAssetRoleSchema,
  sourceType: ModelAssetSourceTypeSchema,
  repoOrUrl: z.string().min(1),
  revision: z.string().default('main'),
  filename: z.string().optional(),
  targetSubdir: z.string().default(''),
  requiresAuth: z.boolean().default(false),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  approxBytes: z.number().nonnegative().optional(),
});

export const VramRuleSchema = z.object({
  baseModelGb: z.number().positive(),
  quantizedModelGb: z.number().positive(),
  teOffloadSavingGb: z.number().nonnegative().default(0),
  perBatch1024Gb: z.number().nonnegative().default(2.0),
  rank32OverheadGb: z.number().nonnegative().default(0.5),
  minSupportedVramGb: z.number().positive(),
  recommendedVramGb: z.number().positive(),
});

export const ParamConflictSeveritySchema = z.enum(['error', 'warning']);

export const ParamConflictRuleSchema = z.object({
  id: z.string().min(1),
  when: z.record(z.unknown()),
  severity: ParamConflictSeveritySchema,
  message: z.string().max(PARAM_CONFLICT_MESSAGE_MAX_LENGTH),
  autoFixPatch: z.record(z.unknown()).optional(),
});

export const ModelProfileCapabilitiesSchema = z.object({
  supportsQuantize: z.boolean().default(true),
  quantizeModes: z.array(z.string()).default(() => ['qfloat8', 'fp8', 'none']),
  supportsTeCache: z.boolean().default(true),
  supportsGradientCheckpointing: z.boolean().default(true),
  supportsMidSampling: z.boolean().default(true),
  supportsResume: z.boolean().default(true),
  supportedResolutions: z.array(z.number().int().positive()).default(() => [512, 768, 1024]),
});

export const ModelProfileDtypeSchema = z.enum(['bf16', 'fp16', 'fp32']);

export const ModelProfileOutputFormatSchema = z.enum(['safetensors', 'diffusers', 'kohya']);

export const ModelProfileDefaultsSchema = z.object({
  steps: z.number().int().min(50).max(50_000).default(2000),
  learningRate: z.number().positive().default(1e-4),
  loraRank: z.number().int().min(4).max(256).default(32),
  batchSize: z.number().int().min(1).max(16).default(1),
  gradAccum: z.number().int().min(1).max(64).default(4),
  resolution: z.number().int().min(256).max(2048).default(1024),
  saveEvery: z.number().int().min(25).max(10_000).default(250),
  optimizer: z.string().default('adamw8bit'),
  scheduler: z.string().default('constant'),
  dtype: ModelProfileDtypeSchema.default('bf16'),
  quantizeMode: z.string().default('qfloat8'),
  cacheTextEmbeddings: z.boolean().default(false),
  disableSampling: z.boolean().default(true),
  sampleEvery: z.number().int().min(50).max(10_000).default(500),
});

export const ModelProfileSchema = z.object({
  schemaVersion: z.literal(2).default(2),
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
  name: z.string().min(1).max(40),
  family: z.string().min(1),
  engineAdapter: z.string().min(1),
  tags: z.array(z.string()).default(() => []),
  isBuiltin: z.boolean().default(false),
  assets: z.array(ModelAssetSourceSchema).min(1),
  vram: VramRuleSchema,
  capabilities: ModelProfileCapabilitiesSchema,
  defaults: ModelProfileDefaultsSchema,
  advancedFields: z.array(SettingsFieldSchema).default(() => []),
  conflictRules: z.array(ParamConflictRuleSchema).default(() => []),
  estimatedSecPerStepL4: z.number().positive().default(6.0),
  outputFormat: ModelProfileOutputFormatSchema.default('safetensors'),
});

export type ModelAssetRole = z.infer<typeof ModelAssetRoleSchema>;
export type ModelAssetSourceType = z.infer<typeof ModelAssetSourceTypeSchema>;
export type ModelAssetSource = z.infer<typeof ModelAssetSourceSchema>;
export type VramRule = z.infer<typeof VramRuleSchema>;
export type ParamConflictSeverity = z.infer<typeof ParamConflictSeveritySchema>;
export type ParamConflictRule = z.infer<typeof ParamConflictRuleSchema>;
export type ModelProfileCapabilities = z.infer<typeof ModelProfileCapabilitiesSchema>;
export type ModelProfileDtype = z.infer<typeof ModelProfileDtypeSchema>;
export type ModelProfileOutputFormat = z.infer<typeof ModelProfileOutputFormatSchema>;
export type ModelProfileDefaults = z.infer<typeof ModelProfileDefaultsSchema>;
export type ModelProfile = z.infer<typeof ModelProfileSchema>;
export type ModelProfileInput = z.input<typeof ModelProfileSchema>;

export interface VramEstimateConfig {
  quantize?: boolean;
  quantizeMode?: string;
  cacheTextEmbeddings?: boolean;
  batchSize?: number;
  resolution?: number;
  loraRank?: number;
  cudaBaselineGb?: number;
}

export interface VramEstimateInput {
  vram: VramRule;
  quantize?: boolean;
  cacheTextEmbeddings?: boolean;
  batchSize?: number;
  resolution?: number;
  loraRank?: number;
  cudaBaselineGb?: number;
}

export interface VramEstimateBreakdown {
  modelGb: number;
  teOffloadSavingGb: number;
  batchActivationGb: number;
  loraOverheadGb: number;
  cudaBaselineGb: number;
  totalGb: number;
  minSupportedVramGb: number;
  recommendedVramGb: number;
}

export type VramEstimator = (
  profile: ModelProfile,
  config?: VramEstimateConfig,
) => VramEstimateBreakdown;

function nonNegativeFinite(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

function roundVramGb(value: number): number {
  return Math.max(0, Math.round(value * 10_000) / 10_000);
}

export function estimateVramFromRule(input: VramEstimateInput): VramEstimateBreakdown {
  const { vram } = input;
  const quantize = input.quantize ?? true;
  const cacheTextEmbeddings = input.cacheTextEmbeddings ?? false;
  const batchSize = nonNegativeFinite(input.batchSize, 1);
  const resolution = nonNegativeFinite(input.resolution, 1024);
  const loraRank = nonNegativeFinite(input.loraRank, 32);
  const cudaBaselineGb = nonNegativeFinite(input.cudaBaselineGb, VRAM_CUDA_BASELINE_GB);

  const modelGb = quantize ? vram.quantizedModelGb : vram.baseModelGb;
  const teOffloadSavingGb = cacheTextEmbeddings ? vram.teOffloadSavingGb : 0;
  const batchActivationGb = roundVramGb(vram.perBatch1024Gb * batchSize * Math.pow(resolution / 1024, 2));
  const loraOverheadGb = roundVramGb(vram.rank32OverheadGb * (loraRank / 32));
  const totalGb = roundVramGb(modelGb - teOffloadSavingGb + batchActivationGb + loraOverheadGb + cudaBaselineGb);

  return {
    modelGb,
    teOffloadSavingGb,
    batchActivationGb,
    loraOverheadGb,
    cudaBaselineGb,
    totalGb,
    minSupportedVramGb: vram.minSupportedVramGb,
    recommendedVramGb: vram.recommendedVramGb,
  };
}

export const estimateModelProfileVram: VramEstimator = (
  profile: ModelProfile,
  config: VramEstimateConfig = {},
): VramEstimateBreakdown => {
  const rawQuantizeMode = config.quantizeMode ?? profile.defaults.quantizeMode;
  const quantizeMode = typeof rawQuantizeMode === 'string' ? rawQuantizeMode.trim() : '';
  const modeSupported =
    profile.capabilities.supportsQuantize &&
    quantizeMode.length > 0 &&
    quantizeMode.toLowerCase() !== 'none' &&
    profile.capabilities.quantizeModes.includes(quantizeMode);
  const quantize = (config.quantize ?? true) && modeSupported;
  const requestedTeCache = config.cacheTextEmbeddings ?? profile.defaults.cacheTextEmbeddings;
  const cacheTextEmbeddings = profile.capabilities.supportsTeCache && requestedTeCache;

  return estimateVramFromRule({
    vram: profile.vram,
    quantize,
    cacheTextEmbeddings,
    batchSize: config.batchSize ?? profile.defaults.batchSize,
    resolution: config.resolution ?? profile.defaults.resolution,
    loraRank: config.loraRank ?? profile.defaults.loraRank,
    cudaBaselineGb: config.cudaBaselineGb,
  });
};
