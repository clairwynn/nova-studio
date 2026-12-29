import { useCallback, useRef, useState, type RefObject } from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import type { DatasetWithImages } from './DatasetImportModal.js';

export type DatasetListEntry = DatasetWithImages & { deleteTag?: string };

export function useDatasetDeletion(host: PluginClientHost, pluginId: string, listRefreshing: RefObject<boolean>) {
  const [target, setTarget] = useState<DatasetListEntry | null>(null);
  const [referenceState,setReferenceState]=useState<{references:string[];error?:string}>();
  const checking=useRef<AbortController|null>(null);
  const targetRef = useRef<DatasetListEntry | null>(null);
  const pending = useRef(false);
  const set = useCallback((next: DatasetListEntry | null) => {
    checking.current?.abort();
    setReferenceState(undefined);
    targetRef.current = next;
    setTarget(next);
  }, []);
  const close = useCallback(() => { if (!pending.current && targetRef.current) set(null); }, [set]);
  const reconcile = useCallback((rows: DatasetListEntry[]) => {
    const current = targetRef.current;
    if (current && !rows.some((row) => row.name === current.name && row.deleteTag === current.deleteTag)) close();
  }, [close]);
  const open = (row: DatasetListEntry) => {
    if(pending.current||listRefreshing.current||!row.deleteTag)return;
    set(row);
    const request=new AbortController();
    checking.current=request;
    void host.fetchJson<{references:string[]}>(`/api/plugins/${pluginId}/datasets/${encodeURIComponent(row.id)}/references`,{
      signal:request.signal,
    }).then(result=>{
      if(!request.signal.aborted)setReferenceState(result);
    }).catch(()=>{
      if(!request.signal.aborted)setReferenceState({references:[],error:'暂时无法确认训练引用'});
    });
  };
  const confirm = async (setBusy: (busy: boolean) => void, onRemoved: (name: string) => void, refresh: () => Promise<void>) => {
    const current = targetRef.current;
    if (!current?.deleteTag || pending.current || listRefreshing.current||!referenceState||referenceState.references.length||referenceState.error) return;
    const { name, deleteTag } = current;
    const expectedAction = current.importMode === 'junction' ? 'unlinked' : 'deleted';
    pending.current = true;
    setBusy(true);
    try {
      const res = await host.fetchJson<{ ok: boolean; action: 'unlinked' | 'deleted' }>(`/api/plugins/${pluginId}/${encodeURIComponent(name)}`, {
        method: 'DELETE', headers: { 'If-Match': `"${deleteTag}"` },
      });
      if (!res.ok || res.action !== expectedAction) throw new Error('移除结果未核实，请刷新数据集列表');
      host.toast('success', res.action === 'unlinked' ? '已解除联接' : '已删除', name);
      onRemoved(name);
      set(null);
      await refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'DATASET_DELETE_STALE') {
        set(null);
        host.toast('warning', '请重新核对数据集', message);
        await refresh();
      } else host.toast('error', '删除失败', message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return { target, referenceState, close, reconcile, open, confirm };
}
