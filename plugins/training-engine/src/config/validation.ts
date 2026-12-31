import type { ModelPackMeta } from '@stelaxis/plugin-sdk';
import type { ZodIssue } from 'zod';
import { StelaxisTrainConfigSchema, type EngineConfig, type StelaxisTrainConfig } from './schema.js';
import { estimateVram, type EstimateContext, type TrainingEstimate } from './vramEstimator.js';

export interface ValidationContext extends EstimateContext {
  modelPack?: ModelPackMeta;
  installedPackIds?: readonly string[];
  supportedResolutions?: readonly number[];
  pauseEnabled?: boolean;
  relayEnabled?: boolean;
  /** Explicit results from the dataset service. Missing data is never a positive filesystem check. */
  datasetStatus?: Readonly<Record<string, { exists: boolean; validFiles?: number }>>;
}

export interface ConfigIssue {
  field: string;
  code: string;
  fact: string;
}
export interface ValidationReport {
  ok: boolean;
  config?: StelaxisTrainConfig;
  errors: ConfigIssue[];
  risks: ConfigIssue[];
  estimate?: TrainingEstimate;
}

type AddIssue = (field: string, code: string, fact: string) => void;
function projectIssue(issue: ZodIssue): ConfigIssue {
  const field = issue.path.join('.') || 'config';
  const code = issue.code;
  // No untrusted values from a parser or an unknown-key list in a client-facing error.
  const fact = code === 'custom' ? issue.message :
    code === 'unrecognized_keys' ? '当前模式不支持该字段' :
    code === 'invalid_type' && issue.received === 'undefined' ? '缺少必填项' :
    code === 'too_small' ? '数值或长度低于下限' :
    code === 'too_big' ? '数值或长度超过上限' :
    code === 'invalid_enum_value' ? '选项无效' :
    code === 'invalid_literal' || code === 'invalid_union_discriminator' ? '版本或模式无效' : '字段内容或类型无效';
  return { field, code, fact };
}

const builtInPacks = ['krea2', 'anima', 'moss_image'];
function nativeChecks(cfg: EngineConfig, context: ValidationContext, block: AddIssue, risk: AddIssue): void {
  const { optimizer, network, packOptions, modelPackId, runtime } = cfg;
  const family=context.modelPack?.inspectionFamily??modelPackId;
  if (!builtInPacks.includes(family)) return;
  if (network.type === 'locon') block('network.type','LOCON_TARGET','当前主干没有可训练的 Conv2d 层，无法使用 LoCon');
  const moss = family === 'moss_image';
  const { diffusion: noise, sampling } = cfg;
  if ((noise.noiseScheduler && noise.noiseScheduler !== 'flowmatch') || noise.vParameterization ||
      noise.scaleVPredLoss || noise.zeroTerminalSnr) {
    block('diffusion.noiseScheduler', 'FLOW_MATCHING', '当前家族使用 Flow Matching，请关闭 DDPM 与 v 预测专用选项');
  }
  if (noise.minSnrGamma !== null || noise.debiasedEstimation) {
    block(noise.minSnrGamma !== null ? 'diffusion.minSnrGamma' : 'diffusion.debiasedEstimation',
      'FLOW_LOSS', 'Flow Matching 不使用 DDPM 的 Min-SNR 或去偏权重，请关闭对应选项');
  }
  if (!['none','mode','logit_normal','sigma_sqrt','cosmap'].includes(noise.weightingScheme) ||
      (noise.weightingScheme==='mode' && !['uniform','mode'].includes(noise.timestepSampling)) ||
      (noise.weightingScheme==='logit_normal' && !['uniform','sigmoid'].includes(noise.timestepSampling))) {
    block('diffusion.weightingScheme','WEIGHTING','时间步采样与加权方案不兼容');
  }
  if (noise.multiresNoiseIterations > 16) block('diffusion.multiresNoiseIterations','NOISE_LEVELS','多尺度噪声最多支持 16 层');
  if (sampling.enabled) {
    if (!sampling.prompts.length || sampling.prompts.some(prompt=>!prompt.trim())) {
      block('sampling.prompts','EMPTY_PROMPT','启用定时采样需要非空提示词');
    }
    if (sampling.sampler && !['euler','flowmatch','flowmatch_euler'].includes(sampling.sampler)) {
      block('sampling.sampler', 'SAMPLER', '当前家族仅支持 Euler 积分采样');
    }
    const align = context.modelPack?.alignment ?? 16;
    if (sampling.steps > 1000 || [sampling.width,sampling.height].some(n=>n%align || n>8192)) {
      block('sampling.width','SAMPLE_SIZE','采样尺寸应为 ' + align + ' 的倍数且不超过 8192，步数不超过 1000');
    }
  }
  if (network.trainTextEncoder2) block('network.trainTextEncoder2', 'NO_TE2', '当前家族不训练第二个文本编码器');
  if (moss && network.trainTextEncoder) block('network.trainTextEncoder', 'MOSS_TE', 'MOSS Image 需要冻结文本编码器');
  if (moss && runtime.mixedPrecision === 'fp16') block('runtime.mixedPrecision', 'MOSS_PRECISION', 'MOSS Image 计算请选择 BF16 或 FP32');
  const limit = moss ? 4096 : 512;
  const len = packOptions.maxTextLength;
  if (len !== undefined && (typeof len !== 'number' || !Number.isInteger(len) || len < 8 || len > limit)) {
    block('packOptions.maxTextLength', 'TEXT_LENGTH', '文本长度应为 8 至 ' + limit + ' 的整数');
  }
  if (packOptions.vaeLatentMode !== undefined && packOptions.vaeLatentMode !== 'mode' && packOptions.vaeLatentMode !== 'sample') {
    block('packOptions.vaeLatentMode', 'VAE_MODE', 'VAE 潜变量模式请选择 mode 或 sample');
  }
  if (Object.keys(packOptions).some((key) => !['maxTextLength', 'vaeLatentMode'].includes(key))) {
    block('packOptions', 'PACK_OPTIONS', '当前模型包仅支持文本长度与 VAE 潜变量模式');
  }
  if (!['none', 'qfloat8', 'fp8', 'nf4', 'int8'].includes(runtime.quantizeMode)) {
    block('runtime.quantizeMode', 'QUANTIZE_TYPE', '当前家族不支持此量化方式');
  }
  if (runtime.quantizeTextEncoder && runtime.quantizeMode === 'none') {
    block('runtime.quantizeTextEncoder', 'TE_QUANTIZE', '量化文本编码器需要指定量化方式');
  }
  if (network.type === 'full' && (runtime.quantizeMode !== 'none' || runtime.blocksToSwap || runtime.cpuOffload || runtime.layerOffload)) {
    block('runtime', 'FULL_STORAGE', '全量训练请关闭量化、分层卸载、CPU 卸载和层交换');
  }
  if (context.hardware === 'CPU') {
    if (runtime.mixedPrecision === 'fp16') block('runtime.mixedPrecision', 'CPU_FP16', 'CPU 训练请选择 FP32 或 BF16');
    if (!['sdpa','math'].includes(runtime.attentionBackend)) block('runtime.attentionBackend', 'CPU_ATTN', 'CPU 请选 SDPA 或数学后端');
    if (['adamw8bit', 'adam8bit', 'lion8bit', 'ademamix8bit'].includes(optimizer.type)) {
      block('optimizer.type', 'CPU_OPTIMIZER', '当前优化器需要 CUDA 与 bitsandbytes，CPU 可选 AdamW');
    }
  }
  if (runtime.attentionBackend === 'sage') {
    risk('runtime.attentionBackend', 'SAGE_GRADIENT', 'Sage 前向使用量化注意力，反向以 PyTorch SDPA 重算近似梯度，启动前请先做单步试跑');
  }
}

function engineChecks(
  cfg: EngineConfig, context: ValidationContext, estimate: TrainingEstimate, block: AddIssue, risk: AddIssue,
): void {
  const { network, caching, datasets, optimizer, runtime, bucketing, saving, sampling, scheduler } = cfg;
  const { modelPack, installedPackIds } = context;
  if (modelPack?.modality === 'video' || modelPack?.modality === 'edit') {
    if (modelPack.isBuiltin !== false || modelPack.execution !== 'adapter' || modelPack.adapterFamily ||
        builtInPacks.includes(modelPack.id) || builtInPacks.includes(modelPack.family) ||
        !('datasetAdapter' in modelPack) || modelPack.datasetAdapter !== 'media-v1') {
      block('modelPackId','MEDIA_ADAPTER','视频或配对训练需要单独声明 media-v1 的外装适配器，资料包仅供浏览');
    } else if (modelPack.trust !== 'approved') block('modelPackId','PACK_TRUST','请先核对并批准外装模型包');
    if (datasets.some(d => !d.id || d.localPath || d.captionExt !== 'txt'))
      block('datasets','MEDIA_ALBUM','请使用已登记相册和相册的 txt 标注，不能直接上传目录');
    if (cfg.validationDataset) block('validationDataset','MEDIA_VALIDATION','外装数据接口暂不支持单独验证集');
    if (sampling.enabled) block('sampling.enabled','MEDIA_SAMPLING','外装数据接口暂不支持引擎的图像采样，请关闭采样');
    if (runtime.distributedMode !== 'single') block('runtime.distributedMode','MEDIA_WORKER','外装数据接口仅支持单进程训练');
    if (caching.cacheDirOverride) block('caching.cacheDirOverride','MEDIA_CACHE','外装数据接口请使用本任务内的缓存目录');
  }
  nativeChecks(cfg, context, block, risk);
  if (cfg.extraArgs.length) block('extraArgs','SCRIPT_ONLY','额外命令行参数仅自定义脚本模式生效');
  if (cfg.validationDataset) {
    const matches = cfg.datasets.filter(item => item.id === cfg.validationDataset);
    if (matches.length !== 1 || matches[0]?.isReg || !cfg.datasets.some(item => !item.isReg && item.id !== cfg.validationDataset))
      block('validationDataset','VALIDATION_ALBUM','验证集需要单独选择一本非正则相册，并至少保留一本训练相册');
  }
  if (modelPack && modelPack.id !== cfg.modelPackId) block('modelPackId', 'PACK_MISMATCH', '当前模型包与配置不一致');
  if (installedPackIds && !installedPackIds.includes(cfg.modelPackId)) block('modelPackId', 'PACK_NOT_FOUND', '模型包未安装');
  if (!network.trainMain && !network.trainTextEncoder && !network.trainTextEncoder2) {
    block('network', 'NO_TARGET', '没有选中可训练模块');
  }
  if (cfg.outputFormat === 'kohya' && !['lora','locon'].includes(network.type)) {
    block('outputFormat','EXPORT_NETWORK','Kohya 导出需要 LoRA 或 LoCon');
  }
  if (cfg.outputFormat === 'diffusers' && network.type !== 'lora') block('outputFormat', 'EXPORT_NETWORK', 'Diffusers 导出需要线性 LoRA');
  if (network.convDim > 0 && network.convAlpha <= 0) block('network.convAlpha', 'CONV_SCALE', '卷积层缩放必须大于零');
  if (network.type === 'lokr' && network.factor !== -1 && network.factor < 1) {
    block('network.factor', 'FACTOR', 'LoKr 分解因子必须为 -1 或正整数');
  }
  if (network.type !== 'full' && [network.networkDropout, network.rankDropout, network.moduleDropout].includes(1)) {
    block('network', 'NO_GRADIENT', '丢弃率为 1 时没有可用更新');
  }
  if (caching.cacheTextEmbeddings && (network.trainTextEncoder || network.trainTextEncoder2)) {
    block('caching.cacheTextEmbeddings', 'TRAINED_TE_CACHE', '训练文本编码器时不能固定文本嵌入');
  }
  if (bucketing.enabled && bucketing.minRes > bucketing.maxRes) block('bucketing.maxRes', 'BUCKET_RANGE', '最大边长小于最小边长');
  for (const [i, ds] of datasets.entries()) {
    if (caching.cacheLatents && (ds.randomCrop || ds.colorAug)) {
      risk('datasets.' + i, 'LATENT_CACHE_AUGMENTATION', '此数据集启用了随机裁剪或颜色增强，每次读取时重新编码图像');
    }
    if (caching.cacheTextEmbeddings && (ds.shuffleTokens || ds.captionDropout > 0 || ds.tokenDropout > 0)) {
      risk('datasets.' + i, 'TEXT_CACHE_AUGMENTATION', '此数据集的标注随训练变化，每次读取时重新编码文本');
    }
    const common = context.supportedResolutions ?? (modelPack ? [modelPack.dominantResolution] : undefined);
    if (common?.length && ds.resolution.some((size) => !common.includes(size))) {
      risk('datasets.' + i + '.resolution', 'RESOLUTION', '数据集分辨率不在模型包常用范围');
    }
  }
  if (!builtInPacks.includes(cfg.modelPackId) && network.trainTextEncoder2 && modelPack && !modelPack.assets.some((asset) => asset.role === 'text_encoder_2')
      && !cfg.assets.some((asset) => asset.role === 'text_encoder_2')) {
    block('network.trainTextEncoder2', 'NO_TE2', '模型包没有第二个文本编码器');
  }
  if (optimizer.lr <= 0) block('optimizer.lr', 'LR', '主学习率必须大于零');
  if (scheduler.type === 'piecewise') {
    const pts = scheduler.piecewisePoints;
    if (!pts.length || pts.some((p, i) => i > 0 && p.step <= pts[i - 1]!.step)) {
      block('scheduler.piecewisePoints', 'STEP_ORDER', '分段锚点不能为空，步数必须严格递增');
    }
  }
  if (runtime.distributedMode === 'fsdp' && (runtime.quantizeMode !== 'none' || runtime.cpuOffload || runtime.layerOffload || runtime.blocksToSwap)) {
    block('runtime.distributedMode','FSDP_STORAGE','FSDP 要求关闭量化、CPU 卸载和分层交换');
  }
  if (runtime.cpuOffload && (runtime.distributedMode === 'deepspeed' ||
      !['adamw','adam','sgd','radam','rmsprop','automagic','lion','came','ademamix','cautious_adamw','compass','sophia','adafactor'].includes(optimizer.type))) {
    block('runtime.cpuOffload','OPTIMIZER_PAGING','当前更新规则不支持分块卸载优化器状态');
  }
  if (runtime.mixedPrecision === 'fp16' && runtime.loraPrecision === 'fp16') {
    block('runtime.loraPrecision','FP16_MASTER','FP16 梯度缩放需要 FP32 或 BF16 的可训练权重');
  }
  if (runtime.distributedMode === 'single' && runtime.numProcesses !== 1) {
    block('runtime.numProcesses', 'PROCESS_COUNT', '单进程模式的进程数必须为 1');
  }
  if(runtime.distributedMode!=='single'){
    if(runtime.numProcesses<2||runtime.numProcesses>64)block('runtime.numProcesses','PROCESS_COUNT','分布式进程数须为 2 至 64');
    if(network.freezeSchedule.length)block('network.freezeSchedule','DYNAMIC_FREEZE','分布式训练要求固定受训参数');
    if(runtime.distributedMode!=='ddp'&&runtime.mixedPrecision==='fp16')
      block('runtime.mixedPrecision','FP16_DISTRIBUTED','分片或 DeepSpeed 训练请选择 BF16 或 FP32');
    const args=runtime.distributedArgs;
    const supported=['backend','timeoutSec',...({ddp:['bucket_cap_mb','find_unused_parameters'],fsdp:['forward_prefetch','limit_all_gathers'],
      deepspeed:['zero_optimization','steps_per_print','wall_clock_breakdown']})[runtime.distributedMode]];
    if(Object.keys(args).some(k=>!supported.includes(k)))block('runtime.distributedArgs','DISTRIBUTED_OPTION','当前策略不支持该分布式选项');
    if(runtime.distributedMode==='deepspeed'&&args.zero_optimization!==undefined&&JSON.stringify(args.zero_optimization)!=='{"stage":0}')
      block('runtime.distributedArgs','ZERO_STAGE','当前 DeepSpeed 接入支持 ZeRO 0');
    risk('runtime.numProcesses','GPU_COUNT','启动前需要核实同一会话内的可用设备数');
  }
  if (sampling.enabled && sampling.useEma && !saving.ema.enabled) block('sampling.useEma', 'EMA_OFF', '未启用 EMA，无法使用其权重采样');
  if (context.hardware === 'T4' && runtime.mixedPrecision === 'bf16') {
    risk('runtime.mixedPrecision', 'T4_BF16', '当前 T4 未提供原生 BF16 计算');
  }
  if (context.cudaAvailable === false && context.hardware && !['CPU', 'V5E1', 'V6E1'].includes(context.hardware)) {
    risk('runtime', 'CUDA_UNAVAILABLE', '当前环境没有检测到 CUDA');
  }
  if (estimate.headroomGb !== null && estimate.headroomGb < 0) {
    risk('runtime', 'VRAM', '预计显存 ' + estimate.estimatedGb + ' GB，当前可用 ' + context.availableVramGb + ' GB');
  }
  if (context.quantizeModes && !context.quantizeModes.includes(runtime.quantizeMode)) {
    risk('runtime.quantizeMode', 'QUANTIZATION', '量化方式不在模型包常用范围');
  }
  if (!saving.saveState && (context.pauseEnabled || context.relayEnabled)) {
    risk('saving.saveState', 'STATE_DISABLED', '未开启完整状态保存，暂停或接力需要完整断点');
  }
}

/** Report risks separately for the launch step. This never changes a user's configuration. */
export function validateTrainConfig(input: unknown, context: ValidationContext = {}): ValidationReport {
  const parsed = StelaxisTrainConfigSchema.safeParse(input);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map(projectIssue), risks: [] };
  const cfg = parsed.data;
  const errors: ConfigIssue[] = [];
  const risks: ConfigIssue[] = [];
  const block: AddIssue = (field, code, fact) => errors.push({ field, code, fact });
  const risk: AddIssue = (field, code, fact) => risks.push({ field, code, fact });
  if (cfg.initWeightsPath && cfg.resumeStatePath) {
    block('resumeStatePath', 'AMBIGUOUS_RESUME', '初始化权重和恢复完整断点不能同时指定');
  }
  if (!cfg.datasets.some((ds) => !ds.isReg)) block('datasets', 'NO_PRIMARY_DATASET', '缺少主数据集');
  cfg.datasets.forEach((item, i) => {
    const key = item.id ?? item.localPath!;
    const status = context.datasetStatus && Object.hasOwn(context.datasetStatus, key) ? context.datasetStatus[key] : undefined;
    if (status && !status.exists) block('datasets.' + i, 'SOURCE_MISSING', '数据集源路径已失效');
    else if (status?.validFiles === 0) block('datasets.' + i, 'SOURCE_EMPTY', '数据集中没有有效素材');
  });
  cfg.hooks.forEach((hook, i) => {
    if (hook.timeoutSec > 120) risk('hooks.' + i + '.timeoutSec', 'HOOK_TIMEOUT', '钩子超时设为 ' + hook.timeoutSec + ' 秒');
  });
  const estimate = estimateVram(cfg, context.modelPack, context);
  if (cfg.mode === 'engine') engineChecks(cfg, context, estimate, block, risk);
  else if (['diffusers-entrypoint', 'kohya-entrypoint'].includes(cfg.scriptMode.templateId ?? '')) {
    // Both preflight and job compilation use this check. Editing a template may remove either input.
    const { launchCommand, env } = cfg.scriptMode;
    const references = new Set(Array.from(launchCommand.matchAll(/(?<![\\$])\$(?:\{(TRAIN_ENTRYPOINT|BASE_MODEL)\}|(TRAIN_ENTRYPOINT|BASE_MODEL)\b)/gu),
      match => match[1] ?? match[2]));
    for (const key of ['TRAIN_ENTRYPOINT', 'BASE_MODEL']) {
      if (references.has(key) && !env[key]?.trim()) {
        block('scriptMode.env.' + key, 'SCRIPT_INPUT', '启动命令使用了 ' + key + '，请在脚本环境变量中填写');
      }
    }
  }
  return { ok: !errors.length, config: errors.length ? undefined : cfg, errors, risks, estimate };
}
