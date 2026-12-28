import fs from 'node:fs';
import path from 'node:path';
import {
  ModelProfileSchema,
  TrainingRecipeSchema,
  type ModelProfile,
  type TrainingRecipe,
} from '@stelaxis/plugin-sdk';
import {
  BUILTIN_PROFILES,
  BUILTIN_RECIPES,
  buildProfileDiagnosticItems,
  DEFAULT_ENGINE_ID,
  isBuiltinProfileId,
  isSafeProfileId,
  LEGACY_RECIPE_ID_ALIASES,
  prepareValidatedProfile,
  profileToTrainingRecipe,
  type ProfileDiagnosticCode,
  type ProfileLoadDiagnostic,
  type ValidatedProfileEntry,
} from './profileCatalog.js';
import {
  isDefinitelyMissing,
  scanExternalProfilesDir,
  scanLegacyRecipesFile,
  type LegacyRecipesLoadResult,
} from './profileDiskLoader.js';
import { writeJsonAtomic } from './security.js';

export {
  BUILTIN_PROFILES,
  BUILTIN_RECIPES,
  buildProfileDiagnosticItems,
  DEFAULT_ENGINE_ID,
  isBuiltinProfileId,
  LEGACY_RECIPE_ID_ALIASES,
  profileToTrainingRecipe,
  type ProfileDiagnosticCode,
  type ProfileLoadDiagnostic,
};

export interface ProfileStoreOptions {
  onWarn?: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface ProfileStore {
  readonly profilesDir: string;
  listProfiles(): ModelProfile[];
  getProfile(idOrAlias: string): ModelProfile | null;
  importProfile(rawInput: unknown): ModelProfile;
  deleteProfile(profileId: string): boolean;
  listRecipes(): TrainingRecipe[];
  importRecipe(rawInput: unknown): TrainingRecipe;
  deleteRecipe(recipeId: string): boolean;
  findLegacyRecipe(recipeId: string): TrainingRecipe | null;
  getDiagnostics(opts?: { refresh?: boolean }): ProfileLoadDiagnostic[];
}

function diagSignature(d: ProfileLoadDiagnostic): string {
  return `${d.source}|${d.fileName}|${d.code}|${d.preservedLastGood}|${d.message}`;
}

export function createProfileStore(
  dataDir: string,
  engineId = DEFAULT_ENGINE_ID,
  options?: ProfileStoreOptions,
): ProfileStore {
  const profilesDir = path.join(dataDir, 'profiles');
  const customRecipesFile = path.join(dataDir, 'custom-recipes.json');
  const lastGoodProfiles = new Map<string, ValidatedProfileEntry>();
  let lastGoodRecipes: TrainingRecipe[] = [];
  let profileDiagnostics: ProfileLoadDiagnostic[] = [];
  let customRecipeDiagnostics: ProfileLoadDiagnostic[] = [];
  let lastWarnedSignature = '';

  const recordDiagnostics = (
    target: 'profile' | 'custom_recipes',
    nextList: ProfileLoadDiagnostic[],
  ): void => {
    const prevList = target === 'profile' ? profileDiagnostics : customRecipeDiagnostics;
    const prevBySig = new Map(prevList.map((item) => [diagSignature(item), item.detectedAt]));
    const stabilized = nextList.map((item) => {
      const prevTs = prevBySig.get(diagSignature(item));
      return prevTs === undefined ? item : { ...item, detectedAt: prevTs };
    });

    if (target === 'profile') {
      profileDiagnostics = stabilized;
    } else {
      customRecipeDiagnostics = stabilized;
    }

    const combined = [...profileDiagnostics, ...customRecipeDiagnostics];
    const sig = combined.map(diagSignature).join('\n');
    if (sig !== lastWarnedSignature) {
      lastWarnedSignature = sig;
      if (combined.length > 0 && options?.onWarn) {
        options.onWarn(`隔离跳过 ${combined.length} 条异常外部画像/配方项`, {
          files: combined.map((d) => d.fileName),
          codes: combined.map((d) => d.code),
        });
      }
    }
  };

  const loadCustomProfileEntries = (): ValidatedProfileEntry[] => {
    const result = scanExternalProfilesDir(profilesDir, engineId, lastGoodProfiles);
    recordDiagnostics('profile', result.diagnostics);
    return result.items;
  };

  const loadCustomRecipesState = (): LegacyRecipesLoadResult => {
    const result = scanLegacyRecipesFile(customRecipesFile, lastGoodRecipes);
    lastGoodRecipes = result.nextLastGood;
    recordDiagnostics('custom_recipes', result.diagnostics);
    return result;
  };

  const loadCustomRecipes = (): TrainingRecipe[] => loadCustomRecipesState().items;

  const listProfiles = (): ModelProfile[] => [
    ...BUILTIN_PROFILES.map((p) => structuredClone(p)),
    ...loadCustomProfileEntries().map((entry) => entry.profile),
  ];

  const getProfile = (idOrAlias: string): ModelProfile | null => {
    const canonical = LEGACY_RECIPE_ID_ALIASES[idOrAlias] ?? idOrAlias;
    const builtin = BUILTIN_PROFILES.find((p) => p.id === canonical);
    if (builtin) return structuredClone(builtin);
    return loadCustomProfileEntries().find((entry) => entry.profile.id === canonical)?.profile ?? null;
  };

  const importProfile = (rawInput: unknown): ModelProfile => {
    const parsed = ModelProfileSchema.parse(rawInput);
    if (!isSafeProfileId(parsed.id)) {
      throw new Error(`非法的模型画像 ID：${parsed.id}`);
    }
    if (isBuiltinProfileId(parsed.id)) {
      throw new Error(`模型画像 ID "${parsed.id}" 与官方内置画像冲突，禁止覆盖内置 ID`);
    }
    const candidate: ModelProfile = { ...parsed, isBuiltin: false };
    const validated = prepareValidatedProfile(candidate, engineId);

    const targetPath = path.join(profilesDir, `${validated.profile.id}.json`);
    writeJsonAtomic(targetPath, validated.profile);
    lastGoodProfiles.set(validated.profile.id, validated);
    recordDiagnostics(
      'profile',
      profileDiagnostics.filter((d) => d.profileId !== validated.profile.id),
    );
    return structuredClone(validated.profile);
  };

  const deleteProfile = (profileId: string): boolean => {
    if (!isSafeProfileId(profileId) || isBuiltinProfileId(profileId)) {
      return false;
    }
    const targetPath = path.join(profilesDir, `${profileId}.json`);
    const existed = fs.existsSync(targetPath) || lastGoodProfiles.has(profileId);
    if (!existed) return false;
    fs.rmSync(targetPath, { force: true });
    lastGoodProfiles.delete(profileId);
    recordDiagnostics(
      'profile',
      profileDiagnostics.filter((d) => d.profileId !== profileId),
    );
    return true;
  };

  const listRecipes = (): TrainingRecipe[] => {
    const builtinList = BUILTIN_PROFILES.map((p) => profileToTrainingRecipe(p, engineId));
    const seen = new Set(builtinList.map((r) => r.id));
    const customProfileRecipes: TrainingRecipe[] = [];
    for (const entry of loadCustomProfileEntries()) {
      if (seen.has(entry.profile.id)) continue;
      seen.add(entry.profile.id);
      customProfileRecipes.push(entry.recipe);
    }
    const legacyCustom = loadCustomRecipes().filter((r) => !seen.has(r.id));
    return [...builtinList, ...customProfileRecipes, ...legacyCustom];
  };

  const importRecipe = (rawInput: unknown): TrainingRecipe => {
    const inputObj =
      rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : {};
    const parsed = TrainingRecipeSchema.parse({ ...inputObj, engineId, isBuiltin: false });
    if (isBuiltinProfileId(parsed.id)) {
      throw new Error(`配方 ID "${parsed.id}" 与官方内置配方冲突，请更换 ID 后重试`);
    }
    const existing = loadCustomRecipesState();
    if (!existing.writable) {
      throw new Error(
        `拒绝写入 custom-recipes.json 以保护原文件：${existing.blockReason ?? '现有配方文件读取失败或包含异常项'}`,
      );
    }
    const list = existing.items.filter((r) => r.id !== parsed.id);
    list.push(parsed);
    writeJsonAtomic(customRecipesFile, list);
    lastGoodRecipes = list.map((r) => structuredClone(r));
    recordDiagnostics('custom_recipes', []);
    return structuredClone(parsed);
  };

  const deleteRecipe = (recipeId: string): boolean => {
    if (isBuiltinProfileId(recipeId)) return false;
    const existing = loadCustomRecipesState();
    if (!existing.writable) {
      throw new Error(
        `拒绝修改 custom-recipes.json 以保护原文件：${existing.blockReason ?? '现有配方文件读取失败或包含异常项'}`,
      );
    }
    const next = existing.items.filter((r) => r.id !== recipeId);
    if (next.length === existing.items.length) return false;
    writeJsonAtomic(customRecipesFile, next);
    lastGoodRecipes = next.map((r) => structuredClone(r));
    recordDiagnostics('custom_recipes', []);
    return true;
  };

  const findLegacyRecipe = (recipeId: string): TrainingRecipe | null =>
    loadCustomRecipes().find((r) => r.id === recipeId) ?? null;

  const getDiagnostics = (opts?: { refresh?: boolean }): ProfileLoadDiagnostic[] => {
    if (opts?.refresh !== false) {
      loadCustomProfileEntries();
      loadCustomRecipes();
    } else if (customRecipeDiagnostics.length > 0 && isDefinitelyMissing(customRecipesFile)) {
      lastGoodRecipes = [];
      recordDiagnostics('custom_recipes', []);
    }
    return [...profileDiagnostics, ...customRecipeDiagnostics].map((d) => ({ ...d }));
  };

  return {
    profilesDir,
    listProfiles,
    getProfile,
    importProfile,
    deleteProfile,
    listRecipes,
    importRecipe,
    deleteRecipe,
    findLegacyRecipe,
    getDiagnostics,
  };
}
