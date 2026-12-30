import { z } from 'zod';
import { optimizerNames, validateOptimizerArgs } from './optimizerRegistry.js';
import { count, filename, modelSource, nonnegative, pattern, positive, probability, required } from './fields.js';

const precision = z.enum(['bf16', 'fp16', 'fp32']);
const shortName = required.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u, '类型名称无效');

export const AssetOverrideSchema = z.object({
  role: z.enum(['transformer', 'unet', 'vae', 'text_encoder', 'text_encoder_2', 'auxiliary',
    'tokenizer', 't5_tokenizer', 'scheduler', 'text_conditioner', 'llm_adapter']),
  sourceType: z.enum(['huggingface', 'modelscope', 'civitai', 'direct_url', 'local_path']).optional(),
  path: modelSource.optional(), repoOrUrl: modelSource.optional(), sourceId: shortName.optional(),
  revision: required.regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/).refine((s) => !s.includes('..')).optional(),
  filename: filename.optional(),
  sha256: z.string().regex(/^[\da-f]{64}$/i).optional(),
  requiresAuth: z.boolean().optional(),
}).strict().superRefine((asset, ctx) => {
  const location = asset.repoOrUrl || asset.path || '';
  if ([asset.repoOrUrl, asset.path, asset.sourceId].filter(Boolean).length !== 1) {
    ctx.addIssue({ code: 'custom', path: ['path'], message: '每个角色必须指定一个来源' });
  }
  if (asset.sourceType === 'direct_url' && !/^https:\/\//i.test(location)) {
    ctx.addIssue({ code: 'custom', path: ['repoOrUrl'], message: '直链必须使用 HTTPS' });
  }
  if (asset.sourceType === 'local_path' && location.includes('://')) {
    ctx.addIssue({ code: 'custom', path: ['path'], message: '本机来源需要文件路径' });
  }
});

export const NetworkSchema = z.object({
  type: z.enum(['lora', 'locon', 'loha', 'lokr', 'dora', 'oft', 'boft', 'full']).default('lora'),
  trainMain: z.boolean().default(true),
  trainTextEncoder: z.boolean().default(false),
  trainTextEncoder2: z.boolean().default(false),
  linearDim: count.min(1).default(32),
  linearAlpha: positive.default(32),
  convDim: count.default(0),
  convAlpha: nonnegative.default(0),
  networkDropout: probability.default(0),
  rankDropout: probability.default(0),
  moduleDropout: probability.default(0),
  factor: z.number().int().safe().default(-1),
  includePatterns: z.array(pattern).default([]),
  excludePatterns: z.array(pattern).default([]),
  blockWeights: z.record(required, z.number().finite()).default({}),
  blockDims: z.record(required, count).default({}),
  blockLrMultipliers: z.record(required, nonnegative).default({}),
  freezeSchedule: z.array(z.object({ pattern, unfreezeAtStep: count }).strict()).default([]),
  extraArgs: z.record(z.unknown()).default({}),
}).strict();

export const OptimizerSchema = z.object({
  type: shortName.refine((name) => optimizerNames.has(name) ||
    /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/u.test(name), '优化器名称或类路径无效').default('adamw8bit'),
  lr: positive.default(1e-4),
  unetLr: positive.nullable().default(null),
  textEncoderLr: positive.nullable().default(null),
  textEncoder2Lr: positive.nullable().default(null),
  loraPlusLrRatio: positive.nullable().default(null),
  weightDecay: nonnegative.default(0.01),
  maxGradNorm: nonnegative.default(1),
  gradExplodeThreshold: positive.default(10),
  args: z.record(z.unknown()).default({}),
}).strict().superRefine(validateOptimizerArgs);

export const SchedulerSchema = z.object({
  type: z.enum(['constant', 'constant_with_warmup', 'cosine_with_warmup', 'linear', 'cosine', 'cosine_with_restarts',
    'polynomial', 'inverse_sqrt', 'rex', 'piecewise']).default('constant'),
  warmupSteps: count.default(0),
  warmupRatio: probability.nullable().default(null),
  numCycles: positive.default(1),
  power: positive.default(1),
  minLrRatio: probability.default(0),
  piecewisePoints: z.array(z.object({ step: count, lrMultiplier: nonnegative }).strict()).default([]),
  args: z.record(z.unknown()).default({}),
}).strict();

export const DiffusionSchema = z.object({
  noiseScheduler: shortName.optional(),
  timestepSampling: z.enum(['uniform', 'sigmoid', 'shift', 'flux_shift', 'weighted', 'linear', 'sigma',
    'truncated_logit_normal', 'lognorm_blend', 'mode']).default('uniform'),
  discreteFlowShift: positive.default(3.1582),
  timeProfile: z.object({
    tokens: count.min(1).optional(), baseTokens: count.min(1).optional(), maxTokens: count.min(1).optional(),
    baseShift: z.number().min(-60).max(60).optional(), maxShift: z.number().min(-60).max(60).optional(),
    logSigmaMean: z.number().min(-60).max(60).optional(), logSigmaStd: positive.optional(),
    logitLimit: positive.optional(), logitBlend: probability.optional(),
    density: z.array(nonnegative).min(1).max(16384).refine(x=>x.some(n=>n>0)).optional(),
  }).strict().refine(p=>(p.baseTokens??256)<(p.maxTokens??4096),'时间分布的上界必须大于下界').optional(),
  weightingScheme: shortName.default('none'),
  minSnrGamma: positive.nullable().default(null),
  noiseOffset: z.number().finite().default(0),
  multiresNoiseIterations: count.default(0),
  multiresNoiseDiscount: nonnegative.default(0.3),
  ipNoiseGamma: nonnegative.default(0),
  vParameterization: z.boolean().default(false),
  zeroTerminalSnr: z.boolean().default(false),
  regLossWeight: nonnegative.default(1),
  lossType: z.enum(['l2', 'l1', 'huber', 'smooth_l1']).default('l2'),
  huberC: positive.default(0.1),
  huberSchedule: z.enum(['constant', 'snr', 'exponential']).default('snr'),
  debiasedEstimation: z.boolean().default(false),
  scaleVPredLoss: z.boolean().default(false),
}).strict();

export const RuntimeSchema = z.object({
  mixedPrecision: precision.default('bf16'),
  loraPrecision: precision.default('fp32'),
  numWorkers: count.max(16).default(4),
  pinMemory: z.boolean().default(true),
  prefetchFactor: count.min(1).max(16).default(2),
  savePrecision: z.enum(['bf16', 'fp16', 'fp32', 'fp8']).default('bf16'),
  quantizeBackend: z.enum(['auto','torchao','bitsandbytes','emulated']).default('auto'),
  quantizeMode: shortName.default('qfloat8'),
  quantizeGranularity: z.enum(['tensor', 'row', 'channel']).default('tensor'),
  quantizeTextEncoder: z.boolean().default(false),
  gradientCheckpointing: z.boolean().default(true),
  blocksToSwap: count.default(0),
  cpuOffload: z.boolean().default(false),
  layerOffload: z.boolean().default(false),
  attentionBackend: z.enum(['sdpa', 'flash', 'sage', 'xformers', 'math']).default('sdpa'),
  allowTf32: z.boolean().default(true),
  persistCompileCache: z.boolean().default(true),
  torchCompile: z.boolean().default(false),
  vaeTiling: z.boolean().default(false),
  vaeSlicing: z.boolean().default(false),
  distributedMode: z.enum(['single', 'ddp', 'fsdp', 'deepspeed']).default('single'),
  numProcesses: count.min(1).default(1),
  distributedArgs: z.record(z.unknown()).default({}),
}).strict();
