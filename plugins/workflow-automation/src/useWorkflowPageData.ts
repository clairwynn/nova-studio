import { useCallback, useRef, useState } from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import type { DatasetOption } from './trainerDraft.js';
import type { WorkflowStateSnapshot } from './types.js';

interface DatasetsResponse { ok?: boolean; datasets?: DatasetOption[]; error?: string }

export function useWorkflowPageData(host: PluginClientHost, pluginId: string) {
  const [state, setState] = useState<WorkflowStateSnapshot | null>(null);
  const [stateError, setStateError] = useState(false);
  const [datasets, setDatasets] = useState<DatasetOption[]>([]);
  const [datasetsLoaded, setDatasetsLoaded] = useState(false);
  const [datasetsError, setDatasetsError] = useState<string | null>(null);
  const dsReqRef = useRef(0), stateReqRef = useRef(0);
  const loadState = useCallback(async () => {
    if (host.isPluginActive?.(pluginId) === false) return;
    const reqId = ++stateReqRef.current;
    try {
      const next = await host.fetchJson<WorkflowStateSnapshot>(`/api/plugins/${pluginId}/state`);
      if (reqId === stateReqRef.current) { setState(next); setStateError(false); }
    } catch {
      if (reqId === stateReqRef.current) setStateError(true);
    }
  }, [host, pluginId]);

  const loadDatasets = useCallback(async () => {
    if (host.isPluginActive?.(pluginId) === false) return;
    const reqId = ++dsReqRef.current;
    try {
      const res = await host.fetchJson<DatasetsResponse>(`/api/plugins/${pluginId}/datasets`);
      if (reqId !== dsReqRef.current) return;
      if (res && res.ok === false) throw new Error(res.error || '读取数据集失败');
      const list = Array.isArray(res?.datasets) ? res.datasets.filter((d) => d && typeof d.id === 'string' && d.id.trim().length > 0) : [];
      setDatasets(list); setDatasetsError(null); setDatasetsLoaded(true);
    } catch (err) {
      if (reqId !== dsReqRef.current) return;
      setDatasets([]); setDatasetsError(err instanceof Error ? err.message : String(err)); setDatasetsLoaded(true);
    }
  }, [host, pluginId]);

  const loadAll = useCallback(() => { void loadState(); void loadDatasets(); }, [loadState, loadDatasets]);

  const invalidate = useCallback(() => { dsReqRef.current++; stateReqRef.current++; }, []);
  return { invalidate, state, stateError, datasets, datasetsLoaded, datasetsError, loadAll, loadDatasets, loadState };
}
