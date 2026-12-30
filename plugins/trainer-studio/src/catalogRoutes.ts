import { z } from 'zod';
import {
  isActiveRunStatus, TrainingRecipeSchema,
  type DatasetRecord, type Disposable, type ModelProfile,
  type PluginContext, type PluginDescriptor, type TrainingEngine, type TrainingRecipe,
} from '@stelaxis/plugin-sdk';
import { readDatasetHealth, resolveEngineProfile, type DatasetHealthSummary } from './datasetHealth.js';
import { isSafeEntityId, parseModelProfileInput, type UserPresetStore } from './profileImport.js';
import { listSmokeSeenProfileIds, resolveEngineSmokeSupport } from './preflight.js';
import { EstimateRequestSchema, evaluateTrainingEstimate, GPU_TIER_CATALOG, recipeToSyntheticProfile } from './validator.js';

export { readDatasetHealth, resolveEngineProfile, type DatasetHealthSummary } from './datasetHealth.js';

const COMFY_PLUGIN_ID = 'stelaxis.workload-comfyui';
const EstimateBodySchema = z.record(z.string(), z.unknown());
const PresetBodySchema = z.record(z.string(), z.unknown());
const ProfileImportBodySchema = z.union([
  z.string(), z.instanceof(Uint8Array),
  z.object({ engineId: z.string().optional(), profile: z.unknown().optional(), raw: z.unknown().optional(), content: z.unknown().optional() }).passthrough(),
]);

type CatalogProfileWithSmoke = ModelProfile & {
  supportsOneStepSmoke: boolean;
  smokeUnsupportedReason?: string;
};

interface EngineCatalogEntry {
  id: string; displayName: string; description: string;
  versionInfo: Awaited<ReturnType<TrainingEngine['getVersionInfo']>>;
  profiles: CatalogProfileWithSmoke[]; recipes: TrainingRecipe[];
  supportsProfileImport: boolean; supportsUpdateCheck: boolean; supportsStorageFavorite: boolean;
  supportsOneStepSmoke: boolean; smokeUnsupportedReason?: string;
}

function createComfyUiDetector(ctx: PluginContext): () => boolean {
  let activeFromEvent: boolean | null = null;
  let sawReady = false;
  const track = (d: Disposable | undefined): void => {
    if (d && Array.isArray(ctx.subscriptions) && !ctx.subscriptions.includes(d)) ctx.subscriptions.push(d);
  };
  if (typeof ctx.events?.on === 'function') {
    track(ctx.events.on('plugin.changed', (ev) => {
      if (!Array.isArray(ev?.plugins)) return;
      activeFromEvent = ev.plugins.some(
        (p: PluginDescriptor) =>
          p.status === 'active' &&
          (p.manifest?.id === COMFY_PLUGIN_ID || (p.manifest?.category === 'workload' && p.manifest?.contributes?.group === 'comfyui')),
      );
      if (!activeFromEvent) sawReady = false;
    }));
    track(ctx.events.on('comfyui.ready', () => { if (activeFromEvent === null) sawReady = true; }));
  }
  return () => {
    if (activeFromEvent !== null) return activeFromEvent;
    if (sawReady) return true;
    if (typeof ctx.runs?.listRuns !== 'function') return false;
    try {
      return ctx.runs
        .listRuns({ kind: 'comfyui', pluginId: COMFY_PLUGIN_ID, limit: 5 })
        .some((r) => (r.kind === 'comfyui' || r.pluginId === COMFY_PLUGIN_ID) && isActiveRunStatus(r.status));
    } catch { return false; }
  };
}

export function registerCatalogRoutes(ctx: PluginContext, presetStore: UserPresetStore): void {
  const hasComfyUi = createComfyUiDetector(ctx);

  ctx.registerRoute({
    method: 'GET',
    path: '/catalog',
    handler: async () => {
      const engineList = ctx.registry.listTrainingEngines();
      const engineSettled = await Promise.allSettled(
        engineList.map(async (e): Promise<EngineCatalogEntry> => {
          const [versionInfo, recipes, rawProfiles] = await Promise.all([
            e.getVersionInfo(),
            e.listRecipes(),
            e.listModelProfiles ? e.listModelProfiles().catch(() => []) : Promise.resolve([]),
          ]);
          const baseProfiles = rawProfiles.length > 0 ? rawProfiles : recipes.map((r) => recipeToSyntheticProfile(r));
          const profiles: CatalogProfileWithSmoke[] = baseProfiles.map((p) => {
            const cap = resolveEngineSmokeSupport(e, { profile: p, recipeId: p.id });
            return {
              ...p,
              supportsOneStepSmoke: cap.supportsOneStepSmoke,
              ...(cap.reason ? { smokeUnsupportedReason: cap.reason } : {}),
            };
          });
          const engCap = profiles.length > 0
            ? (profiles.some((p) => p.supportsOneStepSmoke)
              ? { supportsOneStepSmoke: true }
              : { supportsOneStepSmoke: false, reason: profiles[0]?.smokeUnsupportedReason })
            : resolveEngineSmokeSupport(e);
          return {
            id: e.id, displayName: e.displayName, description: e.description,
            versionInfo, profiles, recipes,
            supportsProfileImport: typeof e.importModelProfile === 'function',
            supportsUpdateCheck: typeof e.checkUpstreamUpdate === 'function',
            supportsStorageFavorite: e.supportsStorageFavorite === true,
            supportsOneStepSmoke: engCap.supportsOneStepSmoke,
            ...(engCap.reason ? { smokeUnsupportedReason: engCap.reason } : {}),
          };
        }),
      );
      const engines = engineSettled
        .filter((r): r is PromiseFulfilledResult<EngineCatalogEntry> => r.status === 'fulfilled')
        .map((r) => r.value);
      const profiles = engines.flatMap((eng) => eng.profiles.map((p) => ({ ...p, engineId: eng.id })));

      const dsProviders = ctx.registry.listDatasetProviders();
      const dsSettled = await Promise.allSettled(
        dsProviders.map(async (dp) => {
          const list = await dp.listDatasets();
          return Promise.all(
            list.map(async (d: DatasetRecord) => ({
              ...d,
              providerId: dp.id,
              health: await readDatasetHealth(dp, d.id),
            })),
          );
        }),
      );
      const datasets = dsSettled
        .filter((r): r is PromiseFulfilledResult<(DatasetRecord & { providerId: string; health: DatasetHealthSummary | null })[]> => r.status === 'fulfilled')
        .flatMap((r) => r.value);

      const providers = ctx.registry.listComputeProviders().map((p) => ({
        id: p.id, displayName: p.displayName,
        supportsStorageMount: Boolean(p.mountStorage),
        supportsDirTransfer: Boolean(p.packAndUploadDir && p.downloadAndExtractDir),
      }));

      return {
        body: {
          engines, profiles, datasets, providers,
          presets: presetStore.list(),
          smokeSeenProfileIds: await listSmokeSeenProfileIds(ctx.dataDir),
          hasDatasetProvider: dsProviders.length > 0,
          hasStorageCloud: ctx.registry.listStorageProviders().length > 0,
          hasWorkflowAutomation: ctx.registry.listWorkflowPorts().length > 0,
          hasComfyUi: hasComfyUi(),
          datasetManagePath: dsProviders[0] ? `/p/${dsProviders[0].id}` : null,
          gpuTiers: GPU_TIER_CATALOG,
        },
      };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/estimate',
    handler: async (req) => {
      const rawBody = EstimateBodySchema.safeParse(req.body);
      if (!rawBody.success) return { status: 400, body: { ok: false, error: '估算请求体必须为 JSON 对象' } };
      const parsed = EstimateRequestSchema.safeParse(rawBody.data);
      if (!parsed.success) return { status: 400, body: { ok: false, error: parsed.error } };
      const engine = ctx.registry.getTrainingEngine(parsed.data.engineId);
      if (!engine) return { status: 404, body: { ok: false, error: `找不到或未启用训练器引擎：${parsed.data.engineId}` } };
      const resolved = await resolveEngineProfile(engine, parsed.data.profileId);
      if (!resolved) return { status: 404, body: { ok: false, error: `找不到模型画像或配方：${parsed.data.profileId}` } };
      return {
        body: evaluateTrainingEstimate({
          engine,
          profile: resolved.profile,
          hardware: parsed.data.hardware,
          gpuVramGb: parsed.data.gpuVramGb,
          highMem: parsed.data.highMem,
          config: parsed.data.config,
        }),
      };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/profiles/import',
    handler: async (req) => {
      const parsedBody = ProfileImportBodySchema.safeParse(req.body);
      if (!parsedBody.success) return { status: 400, body: { ok: false, error: '模型画像必须为 JSON 对象、JSON 文本或 YAML 文本' } };
      const body = parsedBody.data;
      let engineId = '';
      let rawProfile: unknown = body;
      if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
        if (typeof body.engineId === 'string') engineId = body.engineId.trim();
        if (body.profile !== undefined) rawProfile = body.profile;
        else if (body.raw !== undefined) rawProfile = body.raw;
        else if (body.content !== undefined) rawProfile = body.content;
      }
      const engine = engineId
        ? ctx.registry.getTrainingEngine(engineId)
        : ctx.registry.listTrainingEngines().find((e) => typeof e.importModelProfile === 'function') ?? null;
      if (!engine) {
        return { status: 404, body: { ok: false, error: engineId ? `找不到训练器引擎：${engineId}` : '未找到支持 ModelProfile 导入的训练器引擎' } };
      }
      if (!engine.importModelProfile) {
        return { status: 400, body: { ok: false, error: `引擎「${engine.displayName}」不支持自定义 ModelProfile 导入` } };
      }
      try {
        const existing = engine.listModelProfiles ? await engine.listModelProfiles().catch(() => []) : [];
        const builtinIds = new Set(existing.filter((p) => p.isBuiltin).map((p) => p.id));
        const profile = parseModelProfileInput(rawProfile, { builtinIds });
        const saved = await engine.importModelProfile(profile);
        return { body: { ok: true, engineId: engine.id, profile: saved } };
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    },
  });

  ctx.registerRoute({
    method: 'DELETE',
    path: '/profiles/:id',
    handler: async (req) => {
      const id = (req.params.id ?? '').trim();
      if (!isSafeEntityId(id)) return { status: 400, body: { ok: false, error: `非法的模型画像 ID：${id}` } };
      const reqEngineId = (req.query.engineId ?? '').trim();
      const targets = reqEngineId
        ? [ctx.registry.getTrainingEngine(reqEngineId)].filter((e): e is TrainingEngine => Boolean(e))
        : ctx.registry.listTrainingEngines().filter((e) => typeof e.deleteModelProfile === 'function');
      if (targets.length === 0) {
        return { status: 404, body: { ok: false, error: reqEngineId ? `找不到训练器引擎：${reqEngineId}` : '未找到支持画像管理的引擎' } };
      }
      for (const engine of targets) {
        const list = engine.listModelProfiles ? await engine.listModelProfiles().catch(() => []) : [];
        const hit = list.find((p) => p.id === id);
        if (hit?.isBuiltin) return { status: 400, body: { ok: false, error: '内置模型画像禁止删除' } };
        if (hit && engine.deleteModelProfile) {
          const deleted = await engine.deleteModelProfile(id);
          if (deleted) return { body: { ok: true, deleted: true, id, engineId: engine.id } };
        }
      }
      return { status: 404, body: { ok: false, error: `未找到自定义模型画像：${id}` } };
    },
  });

  ctx.registerRoute({ method: 'GET', path: '/presets', handler: () => ({ body: { ok: true, presets: presetStore.list() } }) });

  ctx.registerRoute({
    method: 'POST', path: '/presets',
    handler: (req) => {
      const parsedBody = PresetBodySchema.safeParse(req.body);
      if (!parsedBody.success) return { status: 400, body: { ok: false, error: '预设载荷必须为 JSON 对象' } };
      try { return { body: { ok: true, preset: presetStore.save(parsedBody.data) } }; }
      catch (err) { return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } }; }
    },
  });
  ctx.registerRoute({
    method: 'DELETE', path: '/presets/:id',
    handler: (req) => {
      const id = (req.params.id ?? '').trim();
      if (!isSafeEntityId(id)) return { status: 400, body: { ok: false, error: `非法预设 ID：${id}` } };
      try {
        const deleted = presetStore.remove(id);
        return deleted ? { body: { ok: true, deleted: true, id } } : { status: 404, body: { ok: false, error: `未找到用户预设：${id}` } };
      } catch (err) { return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } }; }
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/recipes/import',
    handler: async (req) => {
      const parsed = TrainingRecipeSchema.safeParse(req.body);
      if (!parsed.success) return { status: 400, body: { ok: false, error: parsed.error.issues[0]?.message || '配方 JSON 格式无效' } };
      const engine = ctx.registry.getTrainingEngine(parsed.data.engineId);
      if (!engine) return { status: 404, body: { ok: false, error: `找不到训练器引擎：${parsed.data.engineId}` } };
      try {
        return { body: { ok: true, recipe: await engine.importRecipe(parsed.data) } };
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/engines/:engineId/check-update',
    handler: async (req) => {
      const engineId = req.params.engineId || '';
      const engine = ctx.registry.getTrainingEngine(engineId);
      if (!engine) return { status: 404, body: { ok: false, error: `找不到训练器引擎：${engineId}` } };
      if (!engine.checkUpstreamUpdate) {
        return { body: { currentRef: '', latestCommit: null, hasUpdate: false, message: '该训练器引擎无需远端上游版本检查' } };
      }
      return { body: await engine.checkUpstreamUpdate() };
    },
  });
}
