import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelProfile, PluginClientHost, RunRecord, TrainingRecipe } from '@nova/plugin-sdk';
import { applyRunConfigToWizardState, type ApplyRunConfigOptions } from './monitorTypes.js';
import {
  applyAutoFixPatch,
  applyPresetToState,
  applyProfileDefaultsRespectingDirty,
  applyRecipeDefaultsRespectingDirty,
  buildEstimateRequest,
  buildStartTrainRequest,
  createDefaultWizardState,
  DEFAULT_GPU_TIERS,
  extractDatasetIdFromUrl,
  extractPresetConfig,
  pruneUnsupportedDirtyFields,
  serializeTrainJson,
  type CatalogResponse,
  type DatasetCatalogItem,
  type EstimateResponse,
  type UserTrainingPreset,
  type WizardFormState,
} from './wizardTypes.js';

const EMPTY_CATALOG: CatalogResponse = {
  engines: [], profiles: [], datasets: [], providers: [], presets: [],
  hasDatasetProvider: true, hasStorageCloud: false, hasWorkflowAutomation: false,
  datasetManagePath: null, gpuTiers: [...DEFAULT_GPU_TIERS],
};

const RESTORED_DIRTY_KEYS: readonly string[] = [
  'jobName', 'triggerWord', 'steps', 'loraRank', 'learningRate', 'resolution',
  'batchSize', 'gradAccum', 'optimizer', 'scheduler', 'dtype', 'seed',
  'quantizeMode', 'cacheTextEmbeddings', 'gradientCheckpointing', 'saveEvery',
  'disableSampling', 'sampleEvery', 'samplePrompts', 'resumeCheckpointPath', 'modelNameOrPath',
];

export function useTrainerWizard(host: PluginClientHost, pluginId: string, subPath?: string) {
  const [catalog, setCatalog] = useState<CatalogResponse>(EMPTY_CATALOG);
  const [form, setForm] = useState<WizardFormState>(() => createDefaultWizardState());
  const [estimate, setEstimate] = useState<EstimateResponse | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [updateMsg, setUpdateMsg] = useState('');

  const dirtyRef = useRef<Set<string>>(new Set());
  const pendingDatasetRef = useRef('');
  const lastUrlDatasetRef = useRef('');
  const estimateSeqRef = useRef(0);
  const immediateEstimateRef = useRef(false);

  const syncDatasetFromLocation = useCallback(() => {
    if (typeof window === 'undefined') return '';
    const id = extractDatasetIdFromUrl(window.location.search, window.location.hash);
    if (id && id !== lastUrlDatasetRef.current) {
      lastUrlDatasetRef.current = id;
      pendingDatasetRef.current = id;
    }
    return id;
  }, []);

  const hasUrlDataset = useMemo(
    () => (typeof window !== 'undefined' ? Boolean(extractDatasetIdFromUrl(window.location.search, window.location.hash)) : false),
    [],
  );

  const loadCatalog = useCallback(async () => {
    try {
      const res = await host.fetchJson<CatalogResponse>(`/api/plugins/${pluginId}/catalog`);
      const norm: CatalogResponse = { ...EMPTY_CATALOG, ...res, gpuTiers: res.gpuTiers?.length ? res.gpuTiers : [...DEFAULT_GPU_TIERS] };
      setCatalog(norm);
      syncDatasetFromLocation();
      const wantedDs = pendingDatasetRef.current;
      const matchedDs = wantedDs ? norm.datasets.find((d) => d.id === wantedDs || d.name === wantedDs) : undefined;
      if (matchedDs) pendingDatasetRef.current = '';

      setForm((prev) => {
        let next = { ...prev };
        next.providerId = norm.providers.some((p) => p.id === next.providerId) ? next.providerId : norm.providers[0]?.id || '';
        const chosenDs = matchedDs ?? norm.datasets.find((d) => d.id === next.datasetId) ?? norm.datasets[0] ?? null;
        next.datasetId = chosenDs?.id || '';
        next.datasetProviderId = chosenDs?.providerId || '';
        const eng = norm.engines.find((e) => e.id === next.engineId) ?? norm.engines[0] ?? null;
        if (!eng) return { ...next, engineId: '', profileId: '', recipeId: '' };
        const engChanged = eng.id !== next.engineId;
        next.engineId = eng.id;
        if (eng.profiles.length > 0) {
          const prof = (!engChanged && eng.profiles.find((p) => p.id === next.profileId)) || eng.profiles[0]!;
          if (engChanged || prof.id !== next.profileId) next = applyProfileDefaultsRespectingDirty(next, { ...prof, engineId: eng.id }, dirtyRef.current);
        } else if (eng.recipes.length > 0) {
          const rec = (!engChanged && eng.recipes.find((r) => r.id === next.recipeId)) || eng.recipes[0]!;
          if (engChanged || rec.id !== next.recipeId || next.profileId) next = applyRecipeDefaultsRespectingDirty(next, rec, dirtyRef.current);
        }
        return next;
      });
    } catch (err) {
      host.toast('error', '加载炼丹目录失败', err instanceof Error ? err.message : String(err));
    }
  }, [host, pluginId, syncDatasetFromLocation]);

  useEffect(() => {
    syncDatasetFromLocation();
    void loadCatalog();
  }, [loadCatalog, syncDatasetFromLocation]);

  useEffect(() => {
    const applyUrl = () => {
      syncDatasetFromLocation();
      const wanted = pendingDatasetRef.current;
      if (!wanted) return;
      const found = catalog.datasets.find((d) => d.id === wanted || d.name === wanted);
      if (found) {
        pendingDatasetRef.current = '';
        setForm((prev) => ({ ...prev, datasetId: found.id, datasetProviderId: found.providerId }));
      }
    };
    applyUrl();
    if (typeof window === 'undefined') return;
    window.addEventListener('popstate', applyUrl);
    window.addEventListener('hashchange', applyUrl);
    return () => { window.removeEventListener('popstate', applyUrl); window.removeEventListener('hashchange', applyUrl); };
  }, [subPath, catalog.datasets, syncDatasetFromLocation]);

  useEffect(() => host.subscribe((ev) => {
    if (ev.type === 'dataset.ready_for_train') {
      pendingDatasetRef.current = ev.datasetId;
      void loadCatalog();
    } else if (ev.type === 'dataset.changed' || ev.type === 'plugin.changed') {
      void loadCatalog();
    }
  }), [host, loadCatalog]);

  const estimateBody = useMemo(
    () => (form.engineId && (form.profileId || form.recipeId) ? serializeTrainJson(buildEstimateRequest(form)) : ''),
    [form],
  );

  useEffect(() => {
    if (!estimateBody) { setEstimate(null); setEstimateError(null); setEstimating(false); return; }
    const seq = ++estimateSeqRef.current;
    const delay = immediateEstimateRef.current ? 0 : 250;
    immediateEstimateRef.current = false;
    setEstimating(true);
    const timer = setTimeout(() => {
      host.fetchJson<EstimateResponse>(`/api/plugins/${pluginId}/estimate`, { method: 'POST', body: estimateBody })
        .then((res) => { if (estimateSeqRef.current === seq) { setEstimate(res); setEstimateError(null); } })
        .catch((err) => { if (estimateSeqRef.current === seq) { setEstimate(null); setEstimateError(err instanceof Error ? err.message : String(err)); } })
        .finally(() => { if (estimateSeqRef.current === seq) setEstimating(false); });
    }, delay);
    return () => clearTimeout(timer);
  }, [estimateBody, host, pluginId]);

  const currentProvider = useMemo(() => catalog.providers.find((p) => p.id === form.providerId) ?? catalog.providers[0] ?? null, [catalog.providers, form.providerId]);
  const currentEngine = useMemo(() => catalog.engines.find((e) => e.id === form.engineId) ?? null, [catalog.engines, form.engineId]);
  const currentProfile = useMemo(() => currentEngine?.profiles.find((p) => p.id === form.profileId) ?? null, [currentEngine, form.profileId]);
  const currentRecipe = useMemo(() => currentEngine?.recipes.find((r) => r.id === form.recipeId) ?? null, [currentEngine, form.recipeId]);

  const updateField = useCallback(<K extends keyof WizardFormState>(k: K, v: WizardFormState[K], dirty = false) => {
    if (dirty) dirtyRef.current.add(k);
    setForm((prev) => ({ ...prev, [k]: v }));
  }, []);
  const updateExtraField = useCallback((k: string, v: unknown) => {
    dirtyRef.current.add(`extraConfig.${k}`);
    setForm((prev) => ({ ...prev, extraConfig: { ...prev.extraConfig, [k]: v } }));
  }, []);
  const onSelectDataset = useCallback((ds: DatasetCatalogItem) => setForm((p) => ({ ...p, datasetId: ds.id, datasetProviderId: ds.providerId })), []);
  const onSelectEngine = useCallback((nextId: string) => {
    setUpdateMsg('');
    const eng = catalog.engines.find((e) => e.id === nextId);
    if (eng?.profiles[0]) pruneUnsupportedDirtyFields(dirtyRef.current, eng.profiles[0]);
    setForm((p) => eng?.profiles[0]
      ? applyProfileDefaultsRespectingDirty(p, { ...eng.profiles[0], engineId: eng.id }, dirtyRef.current)
      : eng?.recipes[0] ? applyRecipeDefaultsRespectingDirty(p, eng.recipes[0], dirtyRef.current) : { ...p, engineId: nextId, profileId: '', recipeId: '' });
  }, [catalog.engines]);
  const onSelectProfile = useCallback((prof: ModelProfile) => {
    pruneUnsupportedDirtyFields(dirtyRef.current, prof);
    setForm((p) => applyProfileDefaultsRespectingDirty(p, { ...prof, engineId: p.engineId }, dirtyRef.current));
  }, []);
  const onSelectRecipe = useCallback((rec: TrainingRecipe) => setForm((p) => applyRecipeDefaultsRespectingDirty(p, rec, dirtyRef.current)), []);
  const onSelectPreset = useCallback((preset: UserTrainingPreset) => {
    dirtyRef.current.clear();
    setForm((p) => applyPresetToState(p, preset));
    host.toast('info', '已加载预设', preset.name);
  }, [host]);
  const onApplyAutoFix = useCallback((patch: Record<string, unknown>) => {
    immediateEstimateRef.current = true;
    setForm((p) => applyAutoFixPatch(p, patch));
    host.toast('success', '已应用推荐修复');
  }, [host]);

  const applyRunSnapshot = useCallback((rawConfig: Record<string, unknown>, opts: ApplyRunConfigOptions) => {
    immediateEstimateRef.current = true;
    setForm((prev) => {
      const next = applyRunConfigToWizardState(prev, rawConfig, opts);
      dirtyRef.current = new Set(RESTORED_DIRTY_KEYS);
      for (const k of Object.keys(next.extraConfig)) dirtyRef.current.add(`extraConfig.${k}`);
      return next;
    });
  }, []);

  const onSavePreset = useCallback(async (name: string): Promise<boolean> => {
    if (savingPreset) return false;
    setSavingPreset(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/presets`, {
        method: 'POST',
        body: JSON.stringify({ name, engineId: form.engineId, profileId: form.profileId || form.recipeId, hardware: form.hardware, config: extractPresetConfig(form) }),
      });
      host.toast('success', '预设已保存', name);
      await loadCatalog();
      return true;
    } catch (err) {
      host.toast('error', '保存预设失败', err instanceof Error ? err.message : String(err));
      return false;
    } finally { setSavingPreset(false); }
  }, [form, host, loadCatalog, pluginId, savingPreset]);

  const onDeleteProfile = useCallback(async (prof: ModelProfile) => {
    if (deletingId) return;
    setDeletingId(`profile:${prof.id}`);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/profiles/${encodeURIComponent(prof.id)}?engineId=${encodeURIComponent(form.engineId)}`, { method: 'DELETE' });
      host.toast('success', '已删除画像', prof.name);
      await loadCatalog();
    } catch (err) { host.toast('error', '删除画像失败', err instanceof Error ? err.message : String(err)); }
    finally { setDeletingId(null); }
  }, [deletingId, form.engineId, host, loadCatalog, pluginId]);

  const onDeletePreset = useCallback(async (preset: UserTrainingPreset) => {
    if (deletingId) return;
    setDeletingId(`preset:${preset.id}`);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/presets/${encodeURIComponent(preset.id)}`, { method: 'DELETE' });
      host.toast('success', '已删除预设', preset.name);
      await loadCatalog();
    } catch (err) { host.toast('error', '删除预设失败', err instanceof Error ? err.message : String(err)); }
    finally { setDeletingId(null); }
  }, [deletingId, host, loadCatalog, pluginId]);

  const onCheckUpdate = useCallback(async () => {
    if (!form.engineId || checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const res = await host.fetchJson<{ message: string }>(`/api/plugins/${pluginId}/engines/${encodeURIComponent(form.engineId)}/check-update`, { method: 'POST', body: '{}' });
      setUpdateMsg(res.message);
      host.toast('info', '版本检查', res.message);
    } catch { host.toast('info', '该引擎无需远端更新检查'); }
    finally { setCheckingUpdate(false); }
  }, [checkingUpdate, form.engineId, host, pluginId]);

  const onStart = useCallback(async (): Promise<RunRecord | null> => {
    if (starting) return null;
    setStarting(true);
    try {
      const body = buildStartTrainRequest(form, { supportsStorageMount: currentProvider?.supportsStorageMount ?? false, hasStorageCloud: catalog.hasStorageCloud });
      const res = await host.fetchJson<{ run: RunRecord }>(`/api/plugins/${pluginId}/start`, { method: 'POST', body: serializeTrainJson(body) });
      host.toast('success', '训练已启动', res.run.title);
      return res.run;
    } catch (err) {
      host.toast('error', '启动训练失败', err instanceof Error ? err.message : String(err));
      return null;
    } finally { setStarting(false); }
  }, [catalog.hasStorageCloud, currentProvider, form, host, pluginId, starting]);

  const onProfileImported = useCallback(async (prof: ModelProfile, engId: string) => {
    await loadCatalog();
    setForm((p) => applyProfileDefaultsRespectingDirty(p, { ...prof, engineId: engId }, dirtyRef.current));
  }, [loadCatalog]);

  return {
    catalog, form, estimate, estimating, estimateError, hasUrlDataset,
    starting, savingPreset, checkingUpdate, deletingId, updateMsg,
    currentProvider, currentEngine, currentProfile, currentRecipe,
    updateField, updateExtraField, onSelectDataset, onSelectEngine, onSelectProfile, onSelectRecipe,
    onSelectPreset, onApplyAutoFix, applyRunSnapshot, onSavePreset, onDeleteProfile, onDeletePreset,
    onCheckUpdate, onStart, onProfileImported,
  };
}
