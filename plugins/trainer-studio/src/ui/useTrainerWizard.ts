import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelProfile, PluginClientHost, RunRecord, TrainingRecipe } from '@nova/plugin-sdk';
import { applyRunConfigToWizardState, type ApplyRunConfigOptions } from './monitorTypes.js';
import {
  applyAutoFixPatch, applyPresetToState, applyProfileDefaultsRespectingDirty,
  applyRecipeDefaultsRespectingDirty, buildEstimateRequest, buildStartTrainRequest,
  createDefaultWizardState, DEFAULT_GPU_TIERS, extractDatasetIdFromUrl,
  extractPreflightReportFromError, extractPreflightReportFromResponse, extractPresetConfig,
  findCatalogSmokeSupport, pruneUnsupportedDirtyFields, resolveDefaultEnableSmokeTest, serializeTrainJson,
  type CatalogResponse, type DatasetCatalogItem, type EngineCatalogItem, type EstimateResponse,
  type TrainerPreflightReport, type UserTrainingPreset, type WizardFormState, type WizardPreflightResponse,
} from './wizardTypes.js';
import { useFavoriteSource } from './useFavoriteSource.js';
import { useTrainerCatalogEvents } from './useTrainerCatalogEvents.js';

const EMPTY_CATALOG: CatalogResponse = {
  engines: [], profiles: [], datasets: [], providers: [], presets: [],
  hasDatasetProvider: true, hasStorageCloud: false, hasWorkflowAutomation: false,
  datasetManagePath: null, gpuTiers: [...DEFAULT_GPU_TIERS], smokeSeenProfileIds: [],
};
const RESTORED_DIRTY_KEYS: readonly string[] = [
  'jobName', 'triggerWord', 'steps', 'loraRank', 'learningRate', 'resolution',
  'batchSize', 'gradAccum', 'optimizer', 'scheduler', 'dtype', 'seed',
  'quantizeMode', 'cacheTextEmbeddings', 'gradientCheckpointing', 'saveEvery',
  'disableSampling', 'sampleEvery', 'samplePrompts', 'resumeCheckpointPath', 'modelNameOrPath',
];
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const supportsFavoriteLanding = (engine?: EngineCatalogItem): boolean =>
  engine?.supportsStorageFavorite === true && (engine.profiles.length > 0 || engine.recipes.length > 0);
const findUniqueDataset = (datasets: DatasetCatalogItem[], id: string): DatasetCatalogItem | undefined => {
  if (!id) return undefined;
  const matches = datasets.filter((dataset) => dataset.id === id);
  return matches.length === 1 ? matches[0] : undefined;
};

export function useTrainerWizard(host: PluginClientHost, pluginId: string, subPath?: string) {
  const [catalog, setCatalog] = useState<CatalogResponse>(EMPTY_CATALOG);
  const [form, setForm] = useState<WizardFormState>(() => createDefaultWizardState());
  const [estimate, setEstimate] = useState<EstimateResponse | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [preflightReport, setPreflightReport] = useState<TrainerPreflightReport | null>(null);
  const [preflighting, setPreflighting] = useState(false);
  const [preflightModalOpen, setPreflightModalOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [updateMsg, setUpdateMsg] = useState('');

  const dirtyRef = useRef<Set<string>>(new Set()), smokeSeenRef = useRef<string[]>([]);
  const pendingDatasetRef = useRef(''), lastUrlDatasetRef = useRef(''), lastFavoriteRef = useRef(''), catalogSeqRef = useRef(0);
  const pendingFavoriteEngineRef = useRef(false);
  const lastEstimateBodyRef = useRef('');
  const estimateSeqRef = useRef(0), preflightSeqRef = useRef(0), immediateEstimateRef = useRef(false);

  const clearPreflight = useCallback(() => { preflightSeqRef.current++; setPreflighting(false); setPreflightReport(null); setPreflightModalOpen(false); }, []);
  const syncDatasetFromLocation = useCallback(() => {
    if (typeof window === 'undefined') return false;
    const id = extractDatasetIdFromUrl(window.location.search, window.location.hash);
    if (id && id !== lastUrlDatasetRef.current) pendingDatasetRef.current = id;
    lastUrlDatasetRef.current = id;
    const params = new URLSearchParams(window.location.search);
    const favorite = params.get('storageFavorite')?.trim() || '', identity = params.get('storageFavoriteIdentity')?.trim() || '';
    const selected = favorite ? JSON.stringify([favorite, identity]) : '';
    const newFavorite = Boolean(selected && selected !== lastFavoriteRef.current);
    if (newFavorite) {
      pendingFavoriteEngineRef.current = true;
      clearPreflight(); setForm((prev) => ({ ...prev, storageFavorite: favorite, storageFavoriteIdentity: identity }));
    }
    lastFavoriteRef.current = selected;
    return newFavorite;
  }, [clearPreflight]);
  const hasUrlDataset = useMemo(() => typeof window !== 'undefined' && Boolean(
    extractDatasetIdFromUrl(window.location.search, window.location.hash) || new URLSearchParams(window.location.search).has('storageFavorite'),
  ), [subPath]);

  const loadCatalog = useCallback(async () => {
    if (host.isPluginActive?.(pluginId) === false) return;
    const seq = ++catalogSeqRef.current;
    try {
      const res = await host.fetchJson<CatalogResponse>(`/api/plugins/${pluginId}/catalog`);
      if (seq !== catalogSeqRef.current) return;
      const seen = Array.isArray(res.smokeSeenProfileIds) ? res.smokeSeenProfileIds : [];
      const norm: CatalogResponse = { ...EMPTY_CATALOG, ...res, smokeSeenProfileIds: seen, gpuTiers: res.gpuTiers?.length ? res.gpuTiers : [...DEFAULT_GPU_TIERS] };
      smokeSeenRef.current = seen;
      setCatalog(norm);
      syncDatasetFromLocation();
      const wantedDs = pendingDatasetRef.current;
      const matchedDs = findUniqueDataset(norm.datasets, wantedDs);
      if (matchedDs) pendingDatasetRef.current = '';
      const compatibleEngine = pendingFavoriteEngineRef.current ? norm.engines.find(supportsFavoriteLanding) : undefined;
      if (compatibleEngine) pendingFavoriteEngineRef.current = false;
      setForm((prev) => {
        let next = { ...prev };
        next.providerId = norm.providers.some((p) => p.id === next.providerId) ? next.providerId : norm.providers[0]?.id || '';
        if (matchedDs) next.localDatasetPath = '';
        const chosenDs = matchedDs ?? (wantedDs || next.localDatasetPath?.trim() ? null
          : norm.datasets.find((d) => d.id === next.datasetId && d.providerId === next.datasetProviderId) ?? norm.datasets[0]);
        next.datasetId = chosenDs?.id || '';
        next.datasetProviderId = chosenDs?.providerId || '';
        const current = norm.engines.find((e) => e.id === next.engineId);
        const eng = (compatibleEngine && !supportsFavoriteLanding(current) ? compatibleEngine : current) ?? norm.engines[0] ?? null;
        if (!eng) return { ...next, engineId: '', profileId: '', recipeId: '' };
        const engChanged = eng.id !== next.engineId;
        next.engineId = eng.id;
        if (eng.profiles.length > 0) {
          const prof = (!engChanged && eng.profiles.find((p) => p.id === next.profileId)) || eng.profiles[0]!;
          const { profile: catProf, supported } = findCatalogSmokeSupport(norm, eng.id, prof.id, next.extraConfig);
          if (engChanged || prof.id !== next.profileId) next = applyProfileDefaultsRespectingDirty(next, { ...prof, ...(catProf ?? {}), engineId: eng.id }, dirtyRef.current, { smokeSeenProfileIds: seen, supportsOneStepSmoke: supported });
          else if (!dirtyRef.current.has('enableSmokeTest')) next.enableSmokeTest = resolveDefaultEnableSmokeTest(prof.id, seen, supported);
        } else if (eng.recipes.length > 0) {
          const rec = (!engChanged && eng.recipes.find((r) => r.id === next.recipeId)) || eng.recipes[0]!;
          const { supported } = findCatalogSmokeSupport(norm, eng.id, '', next.extraConfig);
          if (engChanged || rec.id !== next.recipeId || next.profileId) next = applyRecipeDefaultsRespectingDirty(next, rec, dirtyRef.current, { smokeSeenProfileIds: seen, supportsOneStepSmoke: supported });
          else if (!dirtyRef.current.has('enableSmokeTest')) next.enableSmokeTest = resolveDefaultEnableSmokeTest(rec.id, seen, supported);
        }
        return next;
      });
    } catch (err) { if (seq === catalogSeqRef.current) host.toast('error', '加载炼丹目录失败', errMsg(err)); }
  }, [host, pluginId, syncDatasetFromLocation]);

  useEffect(() => { syncDatasetFromLocation(); void loadCatalog(); }, [loadCatalog, syncDatasetFromLocation]);
  useEffect(() => {
    const applyUrl = () => {
      if (syncDatasetFromLocation()) void loadCatalog();
      const wanted = pendingDatasetRef.current;
      const found = findUniqueDataset(catalog.datasets, wanted);
      if (wanted) {
        clearPreflight();
        if (found) pendingDatasetRef.current = '';
        setForm((prev) => ({ ...prev, datasetId: found?.id || '', datasetProviderId: found?.providerId || '', localDatasetPath: '' }));
      }
    };
    applyUrl();
    if (typeof window === 'undefined') return;
    window.addEventListener('popstate', applyUrl); window.addEventListener('hashchange', applyUrl);
    return () => { window.removeEventListener('popstate', applyUrl); window.removeEventListener('hashchange', applyUrl); };
  }, [subPath, catalog.datasets, clearPreflight, loadCatalog, syncDatasetFromLocation]);

  useTrainerCatalogEvents(host, pluginId, loadCatalog, clearPreflight, pendingDatasetRef, catalogSeqRef);

  const estimateBody = useMemo(() => (form.engineId && (form.profileId || form.recipeId) ? serializeTrainJson(buildEstimateRequest(form)) : ''), [form]);
  useEffect(() => {
    const seq = ++estimateSeqRef.current;
    if (!estimateBody) { setEstimate(null); setEstimateError(null); setEstimating(false); return; }
    const delay = immediateEstimateRef.current ? 0 : 250;
    immediateEstimateRef.current = false;
    setEstimating(true);
    const timer = setTimeout(() => {
      host.fetchJson<EstimateResponse>(`/api/plugins/${pluginId}/estimate`, { method: 'POST', body: estimateBody })
        .then((res) => { if (estimateSeqRef.current === seq) { lastEstimateBodyRef.current = estimateBody; setEstimate(res); setEstimateError(null); } })
        .catch((err) => { if (estimateSeqRef.current === seq) { setEstimate(null); setEstimateError(errMsg(err)); } })
        .finally(() => { if (estimateSeqRef.current === seq) setEstimating(false); });
    }, delay);
    return () => { clearTimeout(timer); if (estimateSeqRef.current === seq) estimateSeqRef.current++; };
  }, [estimateBody, host, pluginId]);

  const currentProvider = useMemo(() => catalog.providers.find((p) => p.id === form.providerId) ?? catalog.providers[0] ?? null, [catalog.providers, form.providerId]);
  const currentEngine = useMemo(() => catalog.engines.find((e) => e.id === form.engineId) ?? null, [catalog.engines, form.engineId]);
  const currentProfile = useMemo(() => currentEngine?.profiles.find((p) => p.id === form.profileId) ?? null, [currentEngine, form.profileId]);
  const currentRecipe = useMemo(() => currentEngine?.recipes.find((r) => r.id === form.recipeId) ?? null, [currentEngine, form.recipeId]);
  const hasWorkflow = catalog.hasWorkflowAutomation && host.isPluginActive?.('nova.workflow-automation') !== false;
  const hasStorage = catalog.hasStorageCloud && host.isPluginActive?.('nova.storage-cloud') !== false;
  const favoriteSource = useFavoriteSource(host, pluginId, form.storageFavorite, form.storageFavoriteIdentity, form.engineId, form.profileId || form.recipeId, hasStorage);
  const resolvedFavoriteIdentity = favoriteSource && 'favorite' in favoriteSource ? favoriteSource.favorite.identity : undefined;
  useEffect(() => {
    if (!form.storageFavorite || form.storageFavoriteIdentity || !resolvedFavoriteIdentity) return;
    setForm((previous) => previous.storageFavorite === form.storageFavorite && !previous.storageFavoriteIdentity
      ? { ...previous, storageFavoriteIdentity: resolvedFavoriteIdentity } : previous);
  }, [form.storageFavorite, form.storageFavoriteIdentity, resolvedFavoriteIdentity]);
  const favoriteBlocked = Boolean(favoriteSource && !('favorite' in favoriteSource));
  const getStartRequest = useCallback(() => buildStartTrainRequest({ ...form, storageFavoriteIdentity: form.storageFavoriteIdentity || resolvedFavoriteIdentity }, { supportsStorageMount: currentProvider?.supportsStorageMount ?? false, hasStorageCloud: hasStorage, hasWorkflowAutomation: hasWorkflow }), [currentProvider, form, hasStorage, hasWorkflow, resolvedFavoriteIdentity]);

  const updateField = useCallback(<K extends keyof WizardFormState>(k: K, v: WizardFormState[K], dirty = false) => {
    if (dirty) dirtyRef.current.add(k);
    if (k === 'hardware' || k === 'highMem' || k === 'datasetId' || k === 'enableSmokeTest' || k === 'localDatasetPath' || k === 'storageFavorite') clearPreflight();
    if (k === 'localDatasetPath') pendingDatasetRef.current = '';
    if (k === 'storageFavorite') pendingFavoriteEngineRef.current = false;
    setForm((prev) => ({ ...prev, ...(k === 'localDatasetPath' ? { datasetId: '', datasetProviderId: '' } : k === 'storageFavorite' ? { storageFavoriteIdentity: '' } : {}), [k]: v }));
  }, [clearPreflight]);
  const updateExtraField = useCallback((k: string, v: unknown) => {
    dirtyRef.current.add(`extraConfig.${k}`);
    const isSmokeExtra = k === 'customLaunchTemplate' || k === 'controlledSmokeTemplate' || k === 'customSmokeScript' || k === 'smokeCommand';
    if (isSmokeExtra || k === 'templateId') clearPreflight();
    setForm((prev) => {
      const extraConfig = { ...prev.extraConfig, [k]: v };
      if (!dirtyRef.current.has('enableSmokeTest') && isSmokeExtra) {
        const { supported } = findCatalogSmokeSupport(catalog, prev.engineId, prev.profileId, extraConfig);
        return { ...prev, extraConfig, enableSmokeTest: resolveDefaultEnableSmokeTest(prev.profileId || prev.recipeId, smokeSeenRef.current, supported) };
      }
      return { ...prev, extraConfig };
    });
  }, [catalog, clearPreflight]);
  const onSelectDataset = useCallback((ds: DatasetCatalogItem) => {
    pendingDatasetRef.current = '';
    clearPreflight(); setForm((p) => ({ ...p, datasetId: ds.id, datasetProviderId: ds.providerId, localDatasetPath: '' }));
  }, [clearPreflight]);
  const onSelectEngine = useCallback((nextId: string) => {
    pendingFavoriteEngineRef.current = false;
    setUpdateMsg(''); clearPreflight(); dirtyRef.current.delete('enableSmokeTest');
    const eng = catalog.engines.find((e) => e.id === nextId);
    if (eng?.profiles[0]) pruneUnsupportedDirtyFields(dirtyRef.current, eng.profiles[0]);
    const { profile: catProf, supported } = findCatalogSmokeSupport(catalog, nextId, eng?.profiles[0]?.id ?? '');
    const opts = { smokeSeenProfileIds: smokeSeenRef.current, supportsOneStepSmoke: supported };
    setForm((p) => eng?.profiles[0]
      ? applyProfileDefaultsRespectingDirty(p, { ...eng.profiles[0], ...(catProf ?? {}), engineId: eng.id }, dirtyRef.current, opts)
      : eng?.recipes[0] ? applyRecipeDefaultsRespectingDirty(p, eng.recipes[0], dirtyRef.current, opts) : { ...p, engineId: nextId, profileId: '', recipeId: '' });
  }, [catalog, clearPreflight]);
  const onSelectProfile = useCallback((prof: ModelProfile) => {
    clearPreflight(); pruneUnsupportedDirtyFields(dirtyRef.current, prof);
    if (prof.id !== form.profileId) dirtyRef.current.delete('enableSmokeTest');
    const { profile: catProf, supported } = findCatalogSmokeSupport(catalog, form.engineId, prof.id);
    setForm((p) => applyProfileDefaultsRespectingDirty(p, { ...prof, ...(catProf ?? {}), engineId: p.engineId }, dirtyRef.current, { smokeSeenProfileIds: smokeSeenRef.current, supportsOneStepSmoke: supported }));
  }, [catalog, clearPreflight, form.engineId, form.profileId]);
  const onSelectRecipe = useCallback((rec: TrainingRecipe) => {
    clearPreflight();
    if (rec.id !== form.recipeId || form.profileId) dirtyRef.current.delete('enableSmokeTest');
    const { supported } = findCatalogSmokeSupport(catalog, form.engineId, '');
    setForm((p) => applyRecipeDefaultsRespectingDirty(p, rec, dirtyRef.current, { smokeSeenProfileIds: smokeSeenRef.current, supportsOneStepSmoke: supported }));
  }, [catalog, clearPreflight, form.engineId, form.profileId, form.recipeId]);
  const onSelectPreset = useCallback((preset: UserTrainingPreset) => {
    pendingFavoriteEngineRef.current = false;
    dirtyRef.current.clear(); clearPreflight();
    setForm((p) => {
      const next = applyPresetToState(p, preset);
      if (typeof preset.config.enableSmokeTest === 'boolean') return next;
      const { supported } = findCatalogSmokeSupport(catalog, preset.engineId, preset.profileId, next.extraConfig);
      return { ...next, enableSmokeTest: resolveDefaultEnableSmokeTest(preset.profileId, smokeSeenRef.current, supported) };
    });
    host.toast('info', '已加载预设', preset.name);
  }, [catalog, clearPreflight, host]);
  const onApplyAutoFix = useCallback((patch: Record<string, unknown>) => {
    immediateEstimateRef.current = true; clearPreflight();
    if (typeof patch.enableSmokeTest === 'boolean') dirtyRef.current.add('enableSmokeTest');
    setForm((p) => applyAutoFixPatch(p, patch)); host.toast('success', '已应用推荐修复');
  }, [clearPreflight, host]);
  const applyRunSnapshot = useCallback((rawConfig: Record<string, unknown>, opts: ApplyRunConfigOptions) => {
    pendingFavoriteEngineRef.current = false;
    immediateEstimateRef.current = true; clearPreflight();
    setForm((prev) => {
      const next = applyRunConfigToWizardState(prev, rawConfig, opts);
      dirtyRef.current = new Set(RESTORED_DIRTY_KEYS);
      for (const k of Object.keys(next.extraConfig)) dirtyRef.current.add(`extraConfig.${k}`);
      if (typeof rawConfig.enableSmokeTest === 'boolean') { next.enableSmokeTest = rawConfig.enableSmokeTest; dirtyRef.current.add('enableSmokeTest'); }
      else {
        const { supported } = findCatalogSmokeSupport(catalog, next.engineId, next.profileId, next.extraConfig);
        next.enableSmokeTest = resolveDefaultEnableSmokeTest(next.profileId || next.recipeId, smokeSeenRef.current, supported);
      }
      return next;
    });
  }, [catalog, clearPreflight]);

  const onSavePreset = useCallback(async (name: string): Promise<boolean> => {
    if (savingPreset) return false;
    setSavingPreset(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/presets`, { method: 'POST', body: JSON.stringify({ name, engineId: form.engineId, profileId: form.profileId || form.recipeId, hardware: form.hardware, config: extractPresetConfig(form) }) });
      host.toast('success', '预设已保存', name); await loadCatalog(); return true;
    } catch (err) { host.toast('error', '保存预设失败', errMsg(err)); return false; } finally { setSavingPreset(false); }
  }, [form, host, loadCatalog, pluginId, savingPreset]);
  const onDeleteProfile = useCallback(async (prof: ModelProfile) => {
    if (deletingId) return;
    setDeletingId(`profile:${prof.id}`);
    try { await host.fetchJson(`/api/plugins/${pluginId}/profiles/${encodeURIComponent(prof.id)}?engineId=${encodeURIComponent(form.engineId)}`, { method: 'DELETE' }); host.toast('success', '已删除画像', prof.name); await loadCatalog(); }
    catch (err) { host.toast('error', '删除画像失败', errMsg(err)); } finally { setDeletingId(null); }
  }, [deletingId, form.engineId, host, loadCatalog, pluginId]);
  const onDeletePreset = useCallback(async (preset: UserTrainingPreset) => {
    if (deletingId) return;
    setDeletingId(`preset:${preset.id}`);
    try { await host.fetchJson(`/api/plugins/${pluginId}/presets/${encodeURIComponent(preset.id)}`, { method: 'DELETE' }); host.toast('success', '已删除预设', preset.name); await loadCatalog(); }
    catch (err) { host.toast('error', '删除预设失败', errMsg(err)); } finally { setDeletingId(null); }
  }, [deletingId, host, loadCatalog, pluginId]);
  const onCheckUpdate = useCallback(async () => {
    if (!form.engineId || checkingUpdate) return;
    setCheckingUpdate(true);
    try { const res = await host.fetchJson<{ message: string }>(`/api/plugins/${pluginId}/engines/${encodeURIComponent(form.engineId)}/check-update`, { method: 'POST', body: '{}' }); setUpdateMsg(res.message); host.toast('info', '版本检查', res.message); }
    catch { host.toast('info', '该引擎无需远端更新检查'); } finally { setCheckingUpdate(false); }
  }, [checkingUpdate, form.engineId, host, pluginId]);
  const onRunPreflight = useCallback(async (): Promise<TrainerPreflightReport | null> => {
    if (preflighting || favoriteBlocked || !form.engineId || (!form.profileId && !form.recipeId)) return null;
    const seq = ++preflightSeqRef.current;
    setPreflighting(true);
    try {
      const body = getStartRequest();
      const res = await host.fetchJson<WizardPreflightResponse>(`/api/plugins/${pluginId}/preflight`, { method: 'POST', body: serializeTrainJson(body) });
      if (preflightSeqRef.current !== seq) return null;
      const report = extractPreflightReportFromResponse(res);
      if (res.estimate) { lastEstimateBodyRef.current = estimateBody; setEstimate(res.estimate); setEstimateError(null); }
      setPreflightReport(report);
      if (report && !report.ok) setPreflightModalOpen(true); else if (report) host.toast('success', '免费预检通过');
      return report;
    } catch (err) {
      if (preflightSeqRef.current !== seq) return null;
      const report = extractPreflightReportFromError(err);
      if (report) { setPreflightReport(report); setPreflightModalOpen(true); return report; }
      host.toast('error', '预检失败', errMsg(err)); return null;
    } finally { if (preflightSeqRef.current === seq) setPreflighting(false); }
  }, [estimateBody, favoriteBlocked, form, getStartRequest, host, pluginId, preflighting]);
  const onStart = useCallback(async (): Promise<RunRecord | null> => {
    if (starting || favoriteBlocked) return null;
    setStarting(true);
    try {
      const body = getStartRequest();
      const res = await host.fetchJson<{ run: RunRecord }>(`/api/plugins/${pluginId}/start`, { method: 'POST', body: serializeTrainJson(body) });
      clearPreflight(); host.toast('success', '训练已启动', res.run.title); return res.run;
    } catch (err) {
      const report = extractPreflightReportFromError(err);
      if (report) { setPreflightReport(report); setPreflightModalOpen(true); return null; }
      host.toast('error', '启动训练失败', errMsg(err)); return null;
    } finally { setStarting(false); }
  }, [clearPreflight, favoriteBlocked, getStartRequest, host, pluginId, starting]);
  const onProfileImported = useCallback(async (prof: ModelProfile, engId: string) => {
    await loadCatalog();
    const { supported } = findCatalogSmokeSupport(catalog, engId, prof.id);
    setForm((p) => applyProfileDefaultsRespectingDirty(p, { ...prof, engineId: engId }, dirtyRef.current, { smokeSeenProfileIds: smokeSeenRef.current, supportsOneStepSmoke: supported }));
  }, [catalog, loadCatalog]);

  return {
    catalog, form, estimate, estimating, estimateError, hasUrlDataset, refreshCatalog: loadCatalog,
    estimatedCuForHandoff: estimateBody && lastEstimateBodyRef.current === estimateBody ? estimate?.estimatedCu : undefined,
    preflightReport, preflighting, preflightModalOpen, setPreflightModalOpen, clearPreflight, onRunPreflight,
    starting, savingPreset, checkingUpdate, deletingId, updateMsg,
    currentProvider, currentEngine, currentProfile, currentRecipe, favoriteSource, favoriteBlocked, hasWorkflow, getStartRequest,
    updateField, updateExtraField, onSelectDataset, onSelectEngine, onSelectProfile, onSelectRecipe,
    onSelectPreset, onApplyAutoFix, applyRunSnapshot, onSavePreset, onDeleteProfile, onDeletePreset,
    onCheckUpdate, onStart, onProfileImported,
  };
}
