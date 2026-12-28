import { useEffect, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import type { ModelProfile, PluginClientHost, RunRecord, TrainingRecipe } from '@stelaxis/plugin-sdk';
import type { CatalogResponse, DatasetCatalogItem } from './wizardTypes.js';

const key = (value: unknown): string => typeof value === 'string' && value.length <= 256 && !/[\0-\x1f]/.test(value) ? value.trim() : '';

export function useTrainerSpotlight({
  host, pluginId, catalog, catalogReady, onDataset, onProfile, onRecipe, openWizard, openRun, cancelHistoryLookup, setHistoryLinkUnavailable,
}: {
  host: PluginClientHost; pluginId: string; catalog: CatalogResponse; catalogReady: boolean;
  onDataset: (item: DatasetCatalogItem) => void;
  onProfile: (profile: ModelProfile, engineId?: string) => void;
  onRecipe: (recipe: TrainingRecipe, engineId?: string) => void;
  openWizard: (resetStep?: boolean) => void; openRun: (run: RunRecord) => void;
  cancelHistoryLookup: MutableRefObject<(() => void) | null>;
  setHistoryLinkUnavailable: (unavailable: boolean) => void;
}): void {
  const received = useRef<number | null>(null);
  const handoff = host.handoff;
  const latestHandoffId = useRef(handoff?.id);
  useLayoutEffect(() => { latestHandoffId.current = handoff?.id; }, [handoff?.id]);

  useEffect(() => {
    if (!catalogReady || !handoff || received.current === handoff.id || host.isPluginActive?.(pluginId) === false) return;
    if (handoff.kind === 'spotlight.dataset') {
      setHistoryLinkUnavailable(false);
      received.current = handoff.id;
      const { datasetId, providerId } = handoff.payload;
      const item = catalog.datasets.find((candidate) => candidate.id === key(datasetId) && candidate.providerId === key(providerId));
      if (item) { onDataset(item); openWizard(); }
      else host.toast('warning', '此数据集已不可用');
    } else if (handoff.kind === 'spotlight.profile') {
      setHistoryLinkUnavailable(false);
      received.current = handoff.id;
      const { engineId, profileId } = handoff.payload;
      const engine = catalog.engines.find((candidate) => candidate.id === key(engineId));
      const profile = engine?.profiles.find((candidate) => candidate.id === key(profileId));
      const recipe = engine?.recipes.find((candidate) => candidate.id === key(profileId));
      if (engine && profile) { onProfile(profile, engine.id); openWizard(); }
      else if (engine && recipe) { onRecipe(recipe, engine.id); openWizard(); }
      else host.toast('warning', '此训练画像已不可用');
    }
  }, [catalog, catalogReady, handoff, host, onDataset, onProfile, onRecipe, openWizard, pluginId, setHistoryLinkUnavailable]);

  useEffect(() => {
    if (handoff?.kind !== 'spotlight.run' || received.current === handoff.id || host.isPluginActive?.(pluginId) === false) return;
    openWizard(false);
    setHistoryLinkUnavailable(false);
    const runId = key(handoff.payload.runId);
    if (!runId) {
      received.current = handoff.id;
      setHistoryLinkUnavailable(true);
      return;
    }
    const controller = new AbortController();
    const cancel = () => {
      received.current = handoff.id;
      controller.abort();
      cancelHistoryLookup.current = null;
    };
    cancelHistoryLookup.current = cancel;
    const isCurrent = () => !controller.signal.aborted && latestHandoffId.current === handoff.id
      && host.isPluginActive?.(pluginId) !== false;
    void host.fetchJson<{ run?: RunRecord }>(`/api/core/runs/${encodeURIComponent(runId)}`, { signal: controller.signal })
      .then(({ run }) => {
        if (!isCurrent()) return;
        if (!run || run.id !== runId || run.kind !== 'train' || run.pluginId !== pluginId) throw new Error('运行记录不可用');
        received.current = handoff.id;
        openRun(run);
      }).catch(() => {
        if (isCurrent()) {
          received.current = handoff.id;
          setHistoryLinkUnavailable(true);
        }
      }).finally(() => {
        if (cancelHistoryLookup.current === cancel) cancelHistoryLookup.current = null;
      });
    return () => {
      controller.abort();
      if (cancelHistoryLookup.current === cancel) cancelHistoryLookup.current = null;
    };
  }, [cancelHistoryLookup, handoff, host, openRun, openWizard, pluginId, setHistoryLinkUnavailable]);
}
