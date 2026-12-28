import {
  ModelProfileSchema,
  TrainingRecipeSchema,
  type ModelProfile,
  type PluginDiagnosticItem,
  type TrainingRecipe,
} from '@stelaxis/plugin-sdk';
import animaRaw from './profiles/anima.json' with { type: 'json' };
import mossImageRaw from './profiles/moss_image.json' with { type: 'json' };
import flux1DevRaw from './profiles/flux1_dev.json' with { type: 'json' };
import sdxlIllustriousRaw from './profiles/sdxl_illustrious.json' with { type: 'json' };
import ditGenericRaw from './profiles/dit_generic.json' with { type: 'json' };
import { getDefaultProfileQuantize } from './quantizeConfig.js';

export const DEFAULT_ENGINE_ID = 'stelaxis.engine-headless-lora';
const SAFE_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export type ProfileDiagnosticCode =
  | 'read_error'
  | 'invalid_utf8'
  | 'symlink_rejected'
  | 'invalid_json'
  | 'invalid_schema'
  | 'invalid_profile_id'
  | 'builtin_id_collision'
  | 'id_mismatch'
  | 'invalid_quantize_mode'
  | 'recipe_conversion_failed'
  | 'invalid_custom_recipes';

export interface ProfileLoadDiagnostic {
  source: 'profile' | 'custom_recipes';
  fileName: string;
  profileId?: string;
  code: ProfileDiagnosticCode;
  message: string;
  preservedLastGood: boolean;
  detectedAt: number;
}

export interface ValidatedProfileEntry {
  profile: ModelProfile;
  recipe: TrainingRecipe;
}

const RAW_BUILTIN_PROFILES: readonly unknown[] = [
  animaRaw,
  mossImageRaw,
  flux1DevRaw,
  sdxlIllustriousRaw,
  ditGenericRaw,
];

export const BUILTIN_PROFILES: readonly ModelProfile[] = Object.freeze(
  RAW_BUILTIN_PROFILES.map((raw) => {
    const parsed = ModelProfileSchema.parse(raw);
    return { ...parsed, isBuiltin: true };
  }),
);

export const LEGACY_RECIPE_ID_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'anima-l4-24g': 'anima',
  'moss-image-l4-24g': 'moss_image',
  'flux1-dev-l4-24g': 'flux1_dev',
});

const BUILTIN_PROFILE_ID_SET: ReadonlySet<string> = new Set([
  ...BUILTIN_PROFILES.map((p) => p.id),
  ...Object.keys(LEGACY_RECIPE_ID_ALIASES),
]);

export function isBuiltinProfileId(id: string): boolean {
  return BUILTIN_PROFILE_ID_SET.has(id);
}

export function isSafeProfileId(id: string): boolean {
  return SAFE_PROFILE_ID_RE.test(id) && !id.includes('..');
}

export function profileToTrainingRecipe(
  profile: ModelProfile,
  engineId = DEFAULT_ENGINE_ID,
): TrainingRecipe {
  const primary = profile.assets[0];
  const defaultQuant = getDefaultProfileQuantize(profile);
  return TrainingRecipeSchema.parse({
    id: profile.id,
    engineId,
    name: profile.name,
    modelArch: profile.family,
    description: `${profile.family} 声明式模型画像（推荐 ${profile.vram.recommendedVramGb}GB VRAM）`,
    recommendedGpu: profile.vram.recommendedVramGb <= 16 ? 'T4' : 'L4',
    minVramGb: profile.vram.minSupportedVramGb,
    estimatedSecPerStepL4: profile.estimatedSecPerStepL4,
    schemaVersion: 1,
    isBuiltin: profile.isBuiltin,
    defaultConfig: {
      modelNameOrPath: primary?.repoOrUrl ?? '',
      quantize: defaultQuant.quantize,
      quantizeMode: defaultQuant.quantizeMode,
      quantizeTe: defaultQuant.quantize,
      steps: profile.defaults.steps,
      learningRate: profile.defaults.learningRate,
      loraRank: profile.defaults.loraRank,
      batchSize: profile.defaults.batchSize,
      gradAccum: profile.defaults.gradAccum,
      saveEvery: profile.defaults.saveEvery,
      resolution: profile.defaults.resolution,
      disableSampling: profile.defaults.disableSampling,
      cacheTextEmbeddings: profile.defaults.cacheTextEmbeddings,
      gradientCheckpointing: profile.capabilities.supportsGradientCheckpointing,
      optimizer: profile.defaults.optimizer,
      scheduler: profile.defaults.scheduler,
      dtype: profile.defaults.dtype,
      sampleEvery: profile.defaults.sampleEvery,
    },
    advancedFields: structuredClone(profile.advancedFields),
    warnings: profile.conflictRules.map((r) => r.message),
  });
}

export const BUILTIN_RECIPES: TrainingRecipe[] = BUILTIN_PROFILES.map((p) =>
  profileToTrainingRecipe(p, DEFAULT_ENGINE_ID),
);

export function prepareValidatedProfile(
  profile: ModelProfile,
  engineId = DEFAULT_ENGINE_ID,
): ValidatedProfileEntry {
  const defaultQuant = getDefaultProfileQuantize(profile);
  const normalized: ModelProfile =
    profile.defaults.quantizeMode === defaultQuant.quantizeMode
      ? profile
      : {
          ...profile,
          defaults: {
            ...profile.defaults,
            quantizeMode: defaultQuant.quantizeMode,
          },
        };
  const recipe = profileToTrainingRecipe(normalized, engineId);
  return { profile: normalized, recipe };
}

export function buildProfileDiagnosticItems(
  pluginId: string,
  profiles: readonly ModelProfile[],
  issues: readonly ProfileLoadDiagnostic[],
): PluginDiagnosticItem[] {
  if (issues.length === 0) {
    const externalCount = Math.max(0, profiles.length - BUILTIN_PROFILES.length);
    return [
      {
        id: `${pluginId}:profiles`,
        label: '模型画像与配方存储',
        ok: true,
        severity: 'ok',
        detail: `已就绪（内置 ${BUILTIN_PROFILES.length} 套，外部 ${externalCount} 套）`,
      },
    ];
  }

  const items: PluginDiagnosticItem[] = issues.slice(0, 20).map((issue, idx) => {
    const labelPrefix = issue.source === 'custom_recipes' ? '自定义配方加载告警' : '模型画像加载告警';
    const suffix =
      issue.source === 'custom_recipes'
        ? issue.preservedLastGood
          ? '已只读降级并保留最近有效版本，拒绝写入以保护原文件'
          : '已只读降级并拒绝写入以保护原文件'
        : issue.preservedLastGood
          ? '已隔离并保留最近有效版本'
          : '已隔离跳过';
    return {
      id: `${pluginId}:profile-issue:${issue.profileId ?? issue.source}:${idx}`,
      label: `${labelPrefix} (${issue.fileName})`,
      ok: false,
      severity: 'warning',
      detail: `[${issue.code}] ${issue.message}（${suffix}）`,
    };
  });

  if (issues.length > 20) {
    items.push({
      id: `${pluginId}:profile-issue:overflow`,
      label: '模型画像加载告警（更多）',
      ok: false,
      severity: 'warning',
      detail: `另有 ${issues.length - 20} 条外部画像或配方加载告警已省略`,
    });
  }

  return items;
}
