import type {
  DatasetProvider,
  ModelProfile,
  TrainingEngine,
  TrainingRecipe,
} from '@stelaxis/plugin-sdk';
import { recipeToSyntheticProfile } from './requestSchemas.js';

export interface DatasetHealthSummary {
  totalImages: number;
  captionedCount: number;
  missingCaptionCount: number;
  emptyCaptionCount: number;
  captionReadErrorCount: number;
  corruptedCount: number;
  smallImageCount: number;
  suggestedResolution: number;
  readyForTraining: boolean;
  captionCoverage: number;
  status: 'ready' | 'warning' | 'error' | 'empty';
}

interface RawDatasetHealthReport {
  totalImages?: number;
  captionedCount?: number;
  missingCaptionFiles?: unknown[];
  emptyCaptionFiles?: unknown[];
  captionReadErrorFiles?: unknown[];
  corruptedFiles?: unknown[];
  smallImageFiles?: unknown[];
  readyForTraining?: boolean;
  captionCoverage?: number;
}

interface HealthCapableDatasetProvider extends DatasetProvider {
  getDatasetHealth?(idOrName: string): Promise<RawDatasetHealthReport | null>;
}

export async function resolveEngineProfile(
  engine: TrainingEngine,
  profileOrRecipeId: string,
): Promise<{ profile: ModelProfile; recipe: TrainingRecipe | null } | null> {
  const target = profileOrRecipeId.trim();
  if (!target) return null;
  const profiles = engine.listModelProfiles ? await engine.listModelProfiles().catch(() => []) : [];
  const recipes = await engine.listRecipes().catch(() => []);
  const matchedProfile = profiles.find((p) => p.id === target) ?? null;
  const matchedRecipe = recipes.find((r) => r.id === target) ?? null;
  if (matchedProfile) return { profile: matchedProfile, recipe: matchedRecipe };
  if (matchedRecipe) return { profile: recipeToSyntheticProfile(matchedRecipe), recipe: matchedRecipe };
  return null;
}

export function summarizeDatasetHealth(report: RawDatasetHealthReport | null): DatasetHealthSummary | null {
  if (!report || typeof report.totalImages !== 'number') return null;
  const totalImages = Math.max(0, Math.round(report.totalImages));
  const captionedCount = Math.max(0, Math.round(report.captionedCount ?? 0));
  const missingCaptionCount = Array.isArray(report.missingCaptionFiles) ? report.missingCaptionFiles.length : 0;
  const emptyCaptionCount = Array.isArray(report.emptyCaptionFiles) ? report.emptyCaptionFiles.length : 0;
  const captionReadErrorCount = Array.isArray(report.captionReadErrorFiles) ? report.captionReadErrorFiles.length : 0;
  const corruptedCount = Array.isArray(report.corruptedFiles) ? report.corruptedFiles.length : 0;
  const smallImageCount = Array.isArray(report.smallImageFiles) ? report.smallImageFiles.length : 0;
  const suggestedResolution =
    totalImages > 0 && smallImageCount * 2 >= totalImages && smallImageCount > 0
      ? 512
      : smallImageCount > 0
        ? 768
        : 1024;
  const status: DatasetHealthSummary['status'] =
    totalImages === 0
      ? 'empty'
      : corruptedCount > 0 || captionReadErrorCount > 0
        ? 'error'
        : missingCaptionCount > 0 || smallImageCount > 0
          ? 'warning'
          : 'ready';
  const captionCoverage =
    typeof report.captionCoverage === 'number' && Number.isFinite(report.captionCoverage)
      ? report.captionCoverage
      : totalImages > 0
        ? Math.round((captionedCount / totalImages) * 10_000) / 10_000
        : 0;
  return {
    totalImages,
    captionedCount,
    missingCaptionCount,
    emptyCaptionCount,
    captionReadErrorCount,
    corruptedCount,
    smallImageCount,
    suggestedResolution,
    readyForTraining: Boolean(report.readyForTraining),
    captionCoverage,
    status,
  };
}

export async function readDatasetHealth(dp: DatasetProvider, datasetId: string): Promise<DatasetHealthSummary | null> {
  const capable = dp as HealthCapableDatasetProvider;
  if (typeof capable.getDatasetHealth !== 'function') return null;
  const raw = await capable.getDatasetHealth(datasetId).catch(() => null);
  return summarizeDatasetHealth(raw);
}
