import {
  applyProfileDefaultsRespectingDirty, applyRecipeDefaultsRespectingDirty, findCatalogSmokeSupport,
  resolveDefaultEnableSmokeTest, type CatalogResponse, type DatasetCatalogItem, type EngineCatalogItem, type WizardFormState,
} from './wizardTypes.js';

export const supportsFavoriteLanding = (engine?: EngineCatalogItem): boolean =>
  engine?.supportsStorageFavorite === true && (engine.profiles.length > 0 || engine.recipes.length > 0);

export function applyTrainerCatalogDefaults(
  previous: WizardFormState,
  catalog: CatalogResponse,
  { chosenDataset, waitingForDataset, compatibleEngine, dirty }: {
    chosenDataset?: DatasetCatalogItem; waitingForDataset: boolean;
    compatibleEngine?: EngineCatalogItem; dirty: Set<string>;
  },
): WizardFormState {
  let next = { ...previous };
  next.providerId = catalog.providers.some((provider) => provider.id === next.providerId) ? next.providerId : catalog.providers[0]?.id || '';
  if (chosenDataset) next.localDatasetPath = '';
  const savedDataset = catalog.datasets.find((dataset) => dataset.id === next.datasetId && dataset.providerId === next.datasetProviderId);
  const dataset = chosenDataset ?? (waitingForDataset || next.localDatasetPath?.trim() ? null : savedDataset ?? catalog.datasets[0]);
  next.datasetId = dataset?.id || '';
  next.datasetProviderId = dataset?.providerId || '';
  const current = catalog.engines.find((engine) => engine.id === next.engineId);
  const engine = (compatibleEngine && !supportsFavoriteLanding(current) ? compatibleEngine : current) ?? catalog.engines[0];
  if (!engine) return { ...next, engineId: '', profileId: '', recipeId: '' };
  const engineChanged = engine.id !== next.engineId;
  next.engineId = engine.id;
  const smokeSeenProfileIds = catalog.smokeSeenProfileIds ?? [];
  if (engine.profiles.length > 0) {
    const profile = (!engineChanged && engine.profiles.find((entry) => entry.id === next.profileId)) || engine.profiles[0]!;
    const { profile: catalogProfile, supported } = findCatalogSmokeSupport(catalog, engine.id, profile.id, next.extraConfig);
    if (engineChanged || profile.id !== next.profileId) {
      next = applyProfileDefaultsRespectingDirty(next, { ...profile, ...(catalogProfile ?? {}), engineId: engine.id }, dirty, { smokeSeenProfileIds, supportsOneStepSmoke: supported });
    } else if (!dirty.has('enableSmokeTest')) next.enableSmokeTest = resolveDefaultEnableSmokeTest(profile.id, smokeSeenProfileIds, supported);
  } else if (engine.recipes.length > 0) {
    const recipe = (!engineChanged && engine.recipes.find((entry) => entry.id === next.recipeId)) || engine.recipes[0]!;
    const { supported } = findCatalogSmokeSupport(catalog, engine.id, '', next.extraConfig);
    if (engineChanged || recipe.id !== next.recipeId || next.profileId) {
      next = applyRecipeDefaultsRespectingDirty(next, recipe, dirty, { smokeSeenProfileIds, supportsOneStepSmoke: supported });
    } else if (!dirty.has('enableSmokeTest')) next.enableSmokeTest = resolveDefaultEnableSmokeTest(recipe.id, smokeSeenProfileIds, supported);
  }
  return next;
}
