import { z } from 'zod';
import {
  configTree, count, filename, formatSchema, identifier, launch, localPath, modelSource, nonnegative,
  pathOrEmpty, pattern, plainText, positive, probability, required, seed,
} from './fields.js';
import { scriptInputFilename, scriptModeExtras } from '../scriptMode/configInputs.js';
import { parseRawConfig } from './rawCodec.js';
import { compileSafeRegex } from '../telemetry/safeRegex.js';
import {
  AssetOverrideSchema, DiffusionSchema, NetworkSchema, OptimizerSchema, RuntimeSchema, SchedulerSchema,
} from './trainFields.js';

// Dataset providers use the album directory name as the ID. Machine identifiers stay ASCII.
const albumId = z.string().min(1).max(255)
  .regex(/^(?![.])(?!.*[. ]$)[^<>:"/\\|?*\u0000-\u001f]+$/u, '相册名称不能是路径')
  .refine((v) => v === v.trim() && !/^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(v), '相册名称无效');

export const DatasetItemConfigSchema = z.object({
  id: albumId.optional(),
  localPath: localPath.optional(),
  isReg: z.boolean().default(false),
  repeats: count.min(1).default(1),
  weight: positive.default(1),
  resolution: z.array(count.min(64)).min(1).default([1024]),
  captionExt: required.regex(/^[a-z0-9_-]+$/i).default('txt'),
  captionDropout: probability.default(0),
  tokenDropout: probability.default(0),
  shuffleTokens: z.boolean().default(false),
  keepTokens: count.default(0),
  flipAug: z.boolean().default(false),
  colorAug: z.boolean().default(false),
  randomCrop: z.boolean().default(false),
  alphaMask: z.boolean().default(false),
  tagFreqWeight: z.boolean().default(false),
}).strict().refine((dataset) => Boolean(dataset.id || dataset.localPath), '数据集缺少标识或本机路径');

const bucketing = z.object({
  enabled: z.boolean().default(true),
  minRes: count.min(1).default(256),
  maxRes: count.min(1).default(1536),
  step: count.min(1).default(64),
  noUpscale: z.boolean().default(false),
}).strict();

const caching = z.object({
  ramCacheMb: z.number().int().min(0).max(65536).default(512),
  cacheLatents: z.boolean().default(true),
  cacheLatentsToDisk: z.boolean().default(true),
  cacheTextEmbeddings: z.boolean().default(false),
  cacheTextEmbeddingsToDisk: z.boolean().default(false),
  cacheDirOverride: pathOrEmpty.default(''),
}).strict();

const sampling = z.object({
  enabled: z.boolean().default(false),
  intervalUnit: z.enum(['steps', 'epochs']).default('steps'),
  every: count.min(1).default(500),
  sampler: identifier.optional(),
  steps: count.min(1).default(20),
  guidanceScale: nonnegative.default(4),
  width: count.min(64).default(1024),
  height: count.min(64).default(1024),
  seed: seed.default(42),
  walkSeed: z.boolean().default(false),
  useEma: z.boolean().default(false),
  prompts: z.array(z.string()).default([]),
  negativePrompt: z.string().default(''),
}).strict();

const saving = z.object({
  saveEverySteps: count.default(250),
  saveEveryEpochs: count.default(0),
  maxSavesToKeep: count.default(4),
  saveState: z.boolean().default(true),
  saveStateOnEnd: z.boolean().default(true),
  ema: z.object({ enabled: z.boolean().default(false), decay: probability.default(0.99) }).strict().default({}),
  metadata: z.record(required, z.string()).default({}),
  embedTagFrequency: z.boolean().default(true),
  postExportCommand: z.union([z.literal(''), launch]).default(''),
}).strict();

export const HookSchema = z.object({
  stage: z.enum(['pre_install', 'pre_train', 'on_step', 'on_save', 'on_sample', 'post_train']),
  language: z.enum(['bash', 'python', 'powershell']),
  cwd: z.enum(['run','output','isolated']).optional(),
  postTrainOn: z.array(z.enum(['completed','paused','failed'])).min(1).max(3).optional(),
  script: z.string().refine((v) => !!v.trim(), '钩子内容为空'),
  timeoutSec: count.min(1).max(600).default(120),
  onError: z.enum(['warn', 'abort']).default('warn'),
  everyNSteps: count.min(1).optional(),
}).strict().refine(h=> !h.postTrainOn || h.stage === 'post_train',
  '仅训练结束钩子可指定结束状态').transform((hook) => hook.stage === 'on_step' ? { ...hook, everyNSteps: hook.everyNSteps ?? 100 } : hook);

export const RawOverrideSchema = z.object({
  locked: z.boolean().default(false),
  format: formatSchema.default('json'),
  content: z.string().default(''),
}).strict();

const configFile = z.object({
  filename: scriptInputFilename, format: formatSchema, content: z.string(),
}).strict().superRefine((file, ctx) => {
  try { parseRawConfig(file.content, file.format); }
  catch (error) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: error instanceof Error ? error.message : '配置文件无效' });
  }
});

const envKey = required.regex(/^[a-zA-Z_]\w*$/u).refine((v) =>
  !/^(?:STELAXIS_|LD_|DYLD_|BASH_ENV$|ENV$|PATH$|PYTHONPATH$|NODE_OPTIONS$)/i.test(v), '不能覆盖宿主环境变量');
const customRegex = z.union([z.literal(''), pattern.refine((p) => !!compileSafeRegex(p), '进度正则超出安全范围')]).optional();
export const ScriptModeSchema = z.object({
  ...scriptModeExtras,
  templateId: identifier.optional(),
  installScript: z.string().default(''),
  launchCommand: launch,
  env: z.record(envKey, plainText).default({}),
  configFile: configFile.optional(),
  stepRegex: customRegex,
  lossRegex: customRegex,
}).strict().superRefine((mode, ctx) => {
  const seen = new Set<string>();
  if (mode.configFile) seen.add(mode.configFile.filename.toLowerCase());
  mode.auxiliaryConfigFiles?.forEach((file, index) => {
    const key = file.filename.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['auxiliaryConfigFiles', index, 'filename'], message: '脚本配置文件名重复' });
    }
    seen.add(key);
  });
});

const shared = {
  schemaVersion: z.literal(3).default(3),
  jobName: filename.default('train_job'),
  outputFormat: z.enum(['safetensors', 'diffusers', 'kohya']).default('safetensors'),
  seed: seed.default(null),
  deterministic: z.boolean().default(false),
  triggerWord: plainText.default(''),
  horizonMode: z.enum(['steps', 'epochs']).default('steps'),
  steps: count.min(1).default(2000),
  epochs: count.min(1).default(10),
  batchSize: count.min(1).default(1),
  gradAccum: count.min(1).default(4),
  resumeStatePath: pathOrEmpty.default(''),
  initWeightsPath: pathOrEmpty.default(''),
  datasets: z.array(DatasetItemConfigSchema).default([]),
  hooks: z.array(HookSchema).default([]),
  extraArgs: z.array(plainText.refine((v) => !/[;\x60|&]|\$\(/u.test(v), '额外参数含控制符')).default([]),
  rawOverride: RawOverrideSchema.default({}),
};

export const EngineFields = z.object({
  ...shared,
  mode: z.literal('engine'),
  modelPackId: identifier,
  validationDataset: z.union([z.literal(''), albumId]).default(''),
  resolution: count.min(64).max(16384).optional(),
  modelOverridePath: z.union([z.literal(''), modelSource]).default(''),
  assets: z.array(AssetOverrideSchema).default([]),
  packOptions: z.record(z.unknown()).default({}),
  network: NetworkSchema.default({}),
  bucketing: bucketing.default({}),
  caching: caching.default({}),
  optimizer: OptimizerSchema.default({}),
  scheduler: SchedulerSchema.default({}),
  diffusion: DiffusionSchema.default({}),
  runtime: RuntimeSchema.default({}),
  sampling: sampling.default({}),
  saving: saving.default({}),
}).strict();

export const ScriptFields = z.object({
  ...shared,
  mode: z.literal('script'),
  scriptMode: ScriptModeSchema,
  // Only fields that drive the exported LR and RANK variables carry across to script mode.
  network: NetworkSchema.pick({ linearDim: true }).default({}),
  optimizer: OptimizerSchema.innerType().pick({ lr: true }).default({}),
}).strict();

function resolveLocked(input: unknown, ctx: z.RefinementCtx): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const form: Record<string, unknown> = { mode: 'engine', ...input };
  const raw = RawOverrideSchema.safeParse(form.rawOverride);
  if (!raw.success || !raw.data.locked) return form;
  const { content, format } = raw.data;
  const invalid = (message: string) => {
    ctx.addIssue({ code: 'custom', path: ['rawOverride', 'content'], message, fatal: true });
    return z.NEVER;
  };
  try {
    const source = parseRawConfig(content, format);
    if (form.mode === 'script') {
      if (!form.scriptMode || typeof form.scriptMode !== 'object' || Array.isArray(form.scriptMode)) return form;
      const previous = 'configFile' in form.scriptMode ? form.scriptMode.configFile : undefined;
      const original = previous && typeof previous === 'object' && 'filename' in previous
        ? scriptInputFilename.safeParse(previous.filename) : undefined;
      const configFile = { filename: original?.success ? original.data : 'user_config.' + format, content, format };
      return { ...form, scriptMode: { ...form.scriptMode, configFile } };
    }
    if (form.mode !== 'engine' || ('mode' in source && source.mode !== 'engine') || 'rawOverride' in source) {
      return invalid('源码不能改变模式或嵌套源码锁');
    }
    // The locked document is authoritative. Stale form fields cannot amend it.
    return { mode: 'engine', ...source, rawOverride: raw.data };
  } catch (error) {
    return invalid(error instanceof Error ? error.message : '源码无效');
  }
}

function prepareConfig(input: unknown, ctx: z.RefinementCtx) {
  let form = resolveLocked(input, ctx);
  // Older forms carried an unused null placeholder. Reject non-null legacy values.
  if (form && typeof form === 'object' && 'diffusion' in form && form.diffusion &&
      typeof form.diffusion === 'object' && 'distilledGuidanceScale' in form.diffusion &&
      form.diffusion.distilledGuidanceScale === null) {
    const {distilledGuidanceScale: _unused, ...diffusion} = form.diffusion;
    form = {...form, diffusion};
  }
  if (!form || typeof form !== 'object' || !('resolution' in form) || !('datasets' in form) ||
      !Array.isArray(form.datasets) || typeof form.resolution !== 'number') return form;
  const resolution = [form.resolution];
  return { ...form, datasets: form.datasets.map((s: unknown) =>
    s && typeof s === 'object' && !Array.isArray(s) && !('resolution' in s) ? { ...s, resolution } : s) };
}

export const StelaxisTrainConfigSchema = configTree.pipe(z.preprocess(prepareConfig,
  z.discriminatedUnion('mode', [EngineFields, ScriptFields]))).superRefine((cfg, ctx) => {
  if (cfg.mode !== 'engine') return;
  if (cfg.caching.cacheLatents && cfg.packOptions.vaeLatentMode === 'sample') {
    ctx.addIssue({code:'custom',path:['caching','cacheLatents'],message:'VAE 随机采样与固定潜变量缓存不能同时开启'});
  }
  // On-demand samples still use these weights when scheduled sampling is disabled.
  if (!cfg.sampling.enabled && cfg.sampling.useEma && !cfg.saving.ema.enabled) {
    ctx.addIssue({code:'custom',path:['sampling','useEma'],message:'即时采样选用了 EMA 权重，但尚未开启 EMA'});
  }
});
export type StelaxisTrainConfig = z.infer<typeof StelaxisTrainConfigSchema>;
export type EngineConfig = z.infer<typeof EngineFields>;
export type ScriptConfig = z.infer<typeof ScriptFields>;
export type DatasetItemConfig = z.infer<typeof DatasetItemConfigSchema>;

export function parseTrainConfig(input: unknown): StelaxisTrainConfig {
  return StelaxisTrainConfigSchema.parse(input);
}
