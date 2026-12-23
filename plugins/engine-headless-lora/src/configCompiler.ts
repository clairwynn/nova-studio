import YAML from 'yaml';
import type {
  ModelAssetSource,
  ModelProfile,
  RemoteTrainContext,
  TrainingRecipe,
  TrainJobSpec,
} from '@nova/plugin-sdk';
import {
  parseOptionalDtype,
  parseOptionalSafeString,
  parseOptionalSampleEvery,
  parseOptionalSeed,
  parseSamplePrompts,
  resolveLegacyGradientCheckpointing,
  resolveLegacyQuantizeTe,
  resolveProfileCapabilities,
} from './configValidation.js';
import { resolveLegacyRecipeQuantize, resolveProfileQuantize } from './quantizeConfig.js';

const PRIMARY_ROLES: readonly ModelAssetSource['role'][] = ['transformer', 'unet', 'repo', 'lora_base'];
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_PATH_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface CompiledJobConfig {
  remotePath: string;
  yaml: string;
  modelPath: string;
  usedPreDownloadedAssets: boolean;
  resolvedAssets: Record<string, string>;
}

interface TrainerYamlParams {
  spec: TrainJobSpec; ctx: RemoteTrainContext; modelPath: string; arch: string;
  engineAdapter?: string; outputFormat?: string; dtype: string; optimizer: string;
  scheduler?: string; noiseScheduler: string; seed?: number; quantize: boolean; qtype: string;
  quantizeTe: boolean; gradientCheckpointing: boolean; disableSampling: boolean;
  cacheTextEmbeddings: boolean; sampleEvery: number; samplePrompts: string[];
  resolved: Record<string, string>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function sanitizeAssetPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed && !UNSAFE_PATH_CHAR_RE.test(trimmed) ? trimmed : null;
}

function sanitizeRemoteAssetPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_PATH_CHAR_RE.test(trimmed)) return null;
  if (!trimmed.startsWith('/') || trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed)) return null;
  if (trimmed.split('/').includes('..')) return null;
  return trimmed;
}

export function extractResolvedAssetPaths(extraConfig?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!extraConfig || !isPlainRecord(extraConfig.resolvedAssetPaths)) return out;
  for (const key of Object.keys(extraConfig.resolvedAssetPaths)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const clean = sanitizeRemoteAssetPath(extraConfig.resolvedAssetPaths[key]);
    if (clean) out[key] = clean;
  }
  return out;
}

function mergeResolvedPaths(
  extraConfig?: Record<string, unknown>,
  explicit?: Record<string, string>,
): Record<string, string> {
  const merged = extractResolvedAssetPaths(extraConfig);
  if (explicit && isPlainRecord(explicit)) {
    for (const key of Object.keys(explicit)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const clean = sanitizeRemoteAssetPath(explicit[key]);
      if (clean) merged[key] = clean;
    }
  }
  return merged;
}

function pickPrimaryAsset(profile: ModelProfile): ModelAssetSource | undefined {
  for (const role of PRIMARY_ROLES) {
    const found = profile.assets.find((a) => a.role === role);
    if (found) return found;
  }
  return profile.assets[0];
}

function pickPrimaryResolvedPath(resolved: Record<string, string>, preferredRole?: string): string | undefined {
  if (preferredRole && resolved[preferredRole]) return resolved[preferredRole];
  for (const role of PRIMARY_ROLES) {
    if (resolved[role]) return resolved[role];
  }
  return undefined;
}

function buildTrainerYamlDoc(p: TrainerYamlParams): string {
  const modelSection: Record<string, unknown> = {
    name_or_path: p.modelPath,
    arch: p.arch,
    ...(p.engineAdapter ? { engine_adapter: p.engineAdapter } : {}),
    quantize: p.quantize,
    qtype: p.qtype,
    quantize_te: p.quantizeTe,
  };
  if (p.resolved.vae) modelSection.vae_path = p.resolved.vae;
  if (p.resolved.text_encoder) modelSection.text_encoder_path = p.resolved.text_encoder;
  if (p.resolved.text_encoder_2) modelSection.text_encoder_2_path = p.resolved.text_encoder_2;

  const doc = {
    job: 'extension',
    config: {
      name: p.spec.jobName,
      process: [
        {
          type: 'sd_trainer',
          training_folder: p.ctx.remoteOutputDir,
          device: 'cuda:0',
          trigger_word: p.spec.triggerWord || undefined,
          network: { type: 'lora', linear: p.spec.loraRank, linear_alpha: p.spec.loraRank },
          save: {
            dtype: p.dtype,
            save_every: p.spec.saveEvery,
            max_step_saves_to_keep: 4,
            ...(p.outputFormat ? { output_format: p.outputFormat } : {}),
          },
          datasets: [
            {
              folder_path: p.ctx.remoteDatasetDir,
              caption_ext: 'txt',
              resolution: [p.spec.resolution],
              cache_latents_to_disk: true,
            },
          ],
          train: {
            batch_size: p.spec.batchSize,
            steps: p.spec.steps,
            gradient_accumulation_steps: p.spec.gradAccum,
            train_unet: true,
            train_text_encoder: false,
            gradient_checkpointing: p.gradientCheckpointing,
            noise_scheduler: p.noiseScheduler,
            optimizer: p.optimizer,
            ...(p.scheduler ? { lr_scheduler: p.scheduler } : {}),
            lr: p.spec.learningRate,
            dtype: p.dtype,
            ...(p.seed !== undefined ? { seed: p.seed } : {}),
            disable_sampling: p.disableSampling,
            cache_text_embeddings: p.cacheTextEmbeddings,
          },
          model: modelSection,
          sample: {
            sample_every: p.disableSampling ? 999999 : p.sampleEvery,
            width: p.spec.resolution,
            height: p.spec.resolution,
            ...(!p.disableSampling && p.seed !== undefined ? { seed: p.seed } : {}),
            prompts: p.samplePrompts,
          },
        },
      ],
    },
  };
  return YAML.stringify(doc);
}

export function compileProfileConfig(
  profile: ModelProfile,
  spec: TrainJobSpec,
  ctx: RemoteTrainContext,
  resolvedAssetPaths?: Record<string, string>,
): CompiledJobConfig {
  const extra = spec.extraConfig ?? {};
  const label = `模型画像「${profile.name}」`;
  const resolved = mergeResolvedPaths(extra, resolvedAssetPaths);
  const primaryAsset = pickPrimaryAsset(profile);
  const preDownloadedPrimary = pickPrimaryResolvedPath(resolved, primaryAsset?.role);

  const hasExplicitModelProp = Object.prototype.hasOwnProperty.call(extra, 'modelNameOrPath');
  if (
    hasExplicitModelProp &&
    extra.modelNameOrPath !== undefined &&
    extra.modelNameOrPath !== null &&
    typeof extra.modelNameOrPath !== 'string'
  ) {
    throw new Error(`${label}的底模路径 modelNameOrPath 必须为字符串`);
  }
  const explicitModelRaw =
    hasExplicitModelProp && typeof extra.modelNameOrPath === 'string'
      ? extra.modelNameOrPath.trim()
      : undefined;
  if (!preDownloadedPrimary && hasExplicitModelProp && explicitModelRaw === '') {
    throw new Error(`${label}缺少底模名称或路径（modelNameOrPath）`);
  }

  const fallbackRepo = sanitizeAssetPath(primaryAsset?.repoOrUrl) ?? '';
  const modelPath = preDownloadedPrimary ?? (explicitModelRaw || fallbackRepo);
  if (!modelPath || UNSAFE_PATH_CHAR_RE.test(modelPath)) {
    throw new Error(`${label}缺少有效的底模名称或路径（modelNameOrPath）`);
  }

  const finalResolvedAssets: Record<string, string> = {};
  let usedPreDownloadedAssets = Boolean(preDownloadedPrimary);
  for (const asset of profile.assets) {
    const pre = resolved[asset.role];
    finalResolvedAssets[asset.role] = pre ?? (asset === primaryAsset ? modelPath : asset.repoOrUrl);
    if (pre) usedPreDownloadedAssets = true;
  }
  for (const [role, resolvedPath] of Object.entries(resolved)) {
    if (!finalResolvedAssets[role]) {
      finalResolvedAssets[role] = resolvedPath;
      usedPreDownloadedAssets = true;
    }
  }

  const resolvedQuant = resolveProfileQuantize(profile, extra);
  const caps = resolveProfileCapabilities(profile, spec, extra, resolvedQuant.quantize);
  const seed = parseOptionalSeed(extra.seed, label);
  const defaultNoise = profile.family === 'sdxl' ? 'ddpm' : 'flowmatch';

  const yaml = buildTrainerYamlDoc({
    spec, ctx, modelPath, arch: profile.family, engineAdapter: profile.engineAdapter,
    outputFormat: profile.outputFormat,
    dtype: parseOptionalDtype(extra.dtype, profile.defaults.dtype, label),
    optimizer: parseOptionalSafeString(extra.optimizer, profile.defaults.optimizer, 'optimizer', label) ?? profile.defaults.optimizer,
    scheduler: parseOptionalSafeString(extra.scheduler, profile.defaults.scheduler, 'scheduler', label),
    noiseScheduler: parseOptionalSafeString(extra.noiseScheduler, defaultNoise, 'noiseScheduler', label) ?? defaultNoise,
    seed, quantize: resolvedQuant.quantize, qtype: resolvedQuant.quantizeMode,
    quantizeTe: caps.quantizeTe, gradientCheckpointing: caps.gradientCheckpointing,
    disableSampling: caps.disableSampling, cacheTextEmbeddings: caps.cacheTextEmbeddings,
    sampleEvery: parseOptionalSampleEvery(extra.sampleEvery, profile.defaults.sampleEvery || spec.saveEvery, label),
    samplePrompts: parseSamplePrompts(extra.samplePrompts), resolved,
  });

  return {
    remotePath: `${ctx.remoteRunDir}/job_config.yaml`,
    yaml, modelPath, usedPreDownloadedAssets, resolvedAssets: finalResolvedAssets,
  };
}

export function buildHeadlessYamlConfig(
  spec: TrainJobSpec,
  recipe: TrainingRecipe,
  ctx: RemoteTrainContext,
  resolvedAssetPaths?: Record<string, string>,
): string {
  const merged: Record<string, unknown> = { ...recipe.defaultConfig, ...spec.extraConfig };
  const label = `配方「${recipe.name}」`;
  const resolved = mergeResolvedPaths(spec.extraConfig, resolvedAssetPaths);
  const preDownloadedPrimary = pickPrimaryResolvedPath(resolved);
  if (
    merged.modelNameOrPath !== undefined &&
    merged.modelNameOrPath !== null &&
    typeof merged.modelNameOrPath !== 'string'
  ) {
    throw new Error(`${label}的底模路径 modelNameOrPath 必须为字符串`);
  }
  const modelPath = preDownloadedPrimary ?? String(merged.modelNameOrPath ?? '').trim();
  if (!modelPath || UNSAFE_PATH_CHAR_RE.test(modelPath)) {
    throw new Error(`${label}缺少底模名称或路径（modelNameOrPath）`);
  }

  const resolvedQuant = resolveLegacyRecipeQuantize(recipe, spec.extraConfig);
  const gradientCheckpointing = resolveLegacyGradientCheckpointing(merged, recipe.name);
  const quantizeTe = resolveLegacyQuantizeTe(merged, resolvedQuant.quantize, recipe.name);
  const seed = parseOptionalSeed(merged.seed, label);
  const defaultNoise = recipe.modelArch === 'sdxl' ? 'ddpm' : 'flowmatch';

  return buildTrainerYamlDoc({
    spec, ctx, modelPath, arch: recipe.modelArch,
    dtype: parseOptionalDtype(merged.dtype, 'bf16', label),
    optimizer: parseOptionalSafeString(merged.optimizer, 'adamw8bit', 'optimizer', label) ?? 'adamw8bit',
    scheduler: parseOptionalSafeString(merged.scheduler, undefined, 'scheduler', label),
    noiseScheduler: parseOptionalSafeString(merged.noiseScheduler, defaultNoise, 'noiseScheduler', label) ?? defaultNoise,
    seed, quantize: resolvedQuant.quantize, qtype: resolvedQuant.quantizeMode,
    quantizeTe, gradientCheckpointing, disableSampling: spec.disableSampling,
    cacheTextEmbeddings: spec.cacheTextEmbeddings,
    sampleEvery: parseOptionalSampleEvery(merged.sampleEvery, spec.saveEvery, label),
    samplePrompts: parseSamplePrompts(merged.samplePrompts), resolved,
  });
}
