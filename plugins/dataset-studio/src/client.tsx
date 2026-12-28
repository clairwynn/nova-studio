import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, Flame, FolderOpen, Layers, Link2, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, EmptyState, ErrorState, Skeleton } from '@stelaxis/ui';
import { CaptionBatchModal } from './CaptionBatchModal.js';
import { DatasetGallery, type GalleryItem } from './DatasetGallery.js';
import { DatasetHealthBar, type DatasetHealthReport } from './DatasetHealthBar.js';
import { DatasetDeleteModal, DatasetImportModal, type DatasetWithImages } from './DatasetImportModal.js';
import { useDatasetDeletion, type DatasetListEntry } from './useDatasetDeletion.js';

interface PluginsPayload {
  plugins?: { manifest?: { id?: string }; enabled?: boolean; status?: string }[];
}
interface DedupeGroup {
  id: string;
  kind: 'exact' | 'near';
  reason: string;
  files: string[];
  wastedBytes: number;
}
interface DedupeResult {
  ok: boolean;
  groups?: DedupeGroup[];
  duplicateGroups?: string[][];
  reclaimableBytes?: number;
}

const TRAINER_PLUGIN_ID = 'stelaxis.trainer-studio';
type CaptionBatchTarget = { dataset: DatasetListEntry; generation: number };
const sameCaptionDataset = (a: DatasetListEntry, b: DatasetListEntry) =>
  !a.broken && a.id === b.id && a.name === b.name && a.localPath === b.localPath && a.deleteTag === b.deleteTag;

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [datasets, setDatasets] = useState<DatasetListEntry[]>([]);
  const [trainerAvailable, setTrainerAvailable] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [health, setHealth] = useState<DatasetHealthReport | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [dedupeResult, setDedupeResult] = useState<DedupeResult | null>(null);
  const [batchTarget, setBatchTarget] = useState<CaptionBatchTarget | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const gallerySeqRef = useRef(0);
  const selectedRef = useRef<string | null>(null);
  const batchTargetRef = useRef<CaptionBatchTarget | null>(null);
  const batchGenerationRef = useRef(0);
  const spotlightDatasetRef = useRef<number | null>(null);
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState(false);
  const saveCaptionPendingRef = useRef(false);
  const listSeqRef = useRef(0);
  const listRefreshingRef = useRef(false);
  const { target: deletingTarget, close: closeDelete, open: openDelete, reconcile: reconcileDelete, confirm: confirmDelete } =
    useDatasetDeletion(host, pluginId, listRefreshingRef);
  const closeBatch = useCallback(() => {
    if (!batchTargetRef.current) return;
    batchTargetRef.current = null;
    setBatchTarget(null);
  }, []);

  const checkTrainer = useCallback(async () => {
    try {
      const res = await host.fetchJson<PluginsPayload>('/api/core/plugins');
      setTrainerAvailable(
        (res.plugins ?? []).some((p) => p.manifest?.id === TRAINER_PLUGIN_ID && p.enabled && p.status === 'active'),
      );
    } catch {
      setTrainerAvailable(false);
    }
  }, [host]);

  const loadList = useCallback(async () => {
    const seq = ++listSeqRef.current;
    listRefreshingRef.current = true;
    try {
      const res = await host.fetchJson<{ datasets: DatasetListEntry[] }>(`/api/plugins/${pluginId}/list`);
      if (seq !== listSeqRef.current) return;
      reconcileDelete(res.datasets);
      const batch = batchTargetRef.current;
      if (batch && !res.datasets.some((row) => sameCaptionDataset(row, batch.dataset))) closeBatch();
      setDatasets(res.datasets);
      setListLoaded(true);
      setListError(false);
    } catch {
      if (seq === listSeqRef.current) setListError(true);
    } finally {
      if (seq === listSeqRef.current) listRefreshingRef.current = false;
    }
  }, [host, pluginId, reconcileDelete, closeBatch]);

  const loadDatasetDetail = useCallback(async (name: string, refreshOnly = false) => {
    if (selectedRef.current !== name) {
      if (refreshOnly) return;
      closeBatch();
      selectedRef.current = name;
      setSelected(name);
      setItems([]);
      setHealth(null);
    }
    const seq = ++gallerySeqRef.current;
    setDedupeResult(null);
    setHealthLoading(true);
    try {
      const [itemsRes, healthRes] = await Promise.all([
        host.fetchJson<{ items: GalleryItem[] }>(`/api/plugins/${pluginId}/${encodeURIComponent(name)}/items`),
        host.fetchJson<DatasetHealthReport>(`/api/plugins/${pluginId}/${encodeURIComponent(name)}/health`).catch(() => null),
      ]);
      if (gallerySeqRef.current !== seq) return;
      setItems(itemsRes.items);
      setHealth(healthRes);
    } catch (err) {
      if (gallerySeqRef.current !== seq) return;
      setItems([]);
      setHealth(null);
      host.toast('error', '加载图片失败', err instanceof Error ? err.message : String(err));
    } finally {
      if (gallerySeqRef.current === seq) setHealthLoading(false);
    }
  }, [host, pluginId, closeBatch]);

  useEffect(() => {
    void loadList();
    void checkTrainer();
    return host.subscribe((ev) => {
      if (ev.type === 'dataset.changed' || (ev.type === 'settings.changed' && ev.scope === pluginId)) {
        closeDelete();
        if (ev.type === 'settings.changed') closeBatch();
        void loadList();
      } else if (ev.type === 'plugin.changed') void checkTrainer();
    });
  }, [host, loadList, checkTrainer, pluginId, closeDelete, closeBatch]);

  const imageUrl = (dsName: string, relFile: string) =>
    `${host.apiBase}/api/plugins/${pluginId}/${encodeURIComponent(dsName)}/image?file=${encodeURIComponent(relFile)}`;

  const handleUseForTraining = async (ds: DatasetWithImages) => {
    let targetPath = `/p/${TRAINER_PLUGIN_ID}?dataset=${encodeURIComponent(ds.id)}`;
    try {
      const res = await host.fetchJson<{ targetPath?: string }>(`/api/plugins/${pluginId}/${encodeURIComponent(ds.name)}/ready-for-train`, {
        method: 'POST',
        body: '{}',
      });
      if (res.targetPath) targetPath = res.targetPath;
    } catch {
      // Proceed with query navigation even if backend event endpoint fails.
    }
    host.navigate(targetPath);
  };

  const handleRunDedupe = async () => {
    if (!selected || busy) return;
    setBusy(true);
    try {
      const res = await host.fetchJson<DedupeResult>(`/api/plugins/${pluginId}/${encodeURIComponent(selected)}/dedupe`, { method: 'POST', body: '{}' });
      setDedupeResult(res);
      const count = res.groups?.length ?? res.duplicateGroups?.length ?? 0;
      host.toast(count > 0 ? 'warning' : 'success', count > 0 ? `发现 ${count} 组重复图` : '未发现重复图片');
    } catch (err) {
      host.toast('error', '去重检测失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const clearRemovedSelection = (name: string) => {
    if (selectedRef.current !== name) return;
    gallerySeqRef.current += 1;
    selectedRef.current = null;
    closeBatch();
    setSelected(null);
    setItems([]);
    setHealth(null);
    setDedupeResult(null);
  };

  const handleSaveCaption = async (filename: string, caption: string): Promise<boolean> => {
    if (!selected || saveCaptionPendingRef.current) return false;
    const current = items.find((it) => it.filename === filename);
    if (current && (current.captionStatus === 'read_error' || current.captionEditable === false)) {
      host.toast('error', '标注已锁定只读', current.captionError || '标注文件读取失败，已禁止保存以保护原件');
      return false;
    }
    saveCaptionPendingRef.current = true;
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/${encodeURIComponent(selected)}/caption`, { method: 'PUT', body: JSON.stringify({ filename, caption }) });
      host.toast('success', '标注已保存', filename);
      await loadDatasetDetail(selected, true);
      return true;
    } catch (err) {
      host.toast('error', '保存标注失败', err instanceof Error ? err.message : String(err));
      await loadDatasetDetail(selected, true);
      return false;
    } finally {
      saveCaptionPendingRef.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    const handoff = host.handoff;
    if (!listLoaded || handoff?.kind !== 'spotlight.dataset' || spotlightDatasetRef.current === handoff.id) return;
    spotlightDatasetRef.current = handoff.id;
    const { datasetId, providerId } = handoff.payload;
    const match = providerId === pluginId && typeof datasetId === 'string' ? datasets.find((dataset) => dataset.id === datasetId) : undefined;
    if (match && !match.broken) void loadDatasetDetail(match.name);
    else host.toast('warning', '此数据集已不可用');
  }, [datasets, host, host.handoff, listLoaded, loadDatasetDetail, pluginId]);

  const selectedDataset = datasets.find((d) => d.name === selected) ?? null;
  const activeBatch = batchTarget && selectedDataset && sameCaptionDataset(selectedDataset, batchTarget.dataset) ? batchTarget : null;
  const beginCaptionBatch = () => {
    if (!selectedDataset || selectedDataset.broken || selectedRef.current !== selectedDataset.name) return;
    const target = { dataset: selectedDataset, generation: ++batchGenerationRef.current };
    batchTargetRef.current = target;
    setBatchTarget(target);
  };
  const selectedDirectory = selectedDataset?.localPath;
  const copySelectedDirectory = async () => {
    if (!selectedDirectory) return;
    try {
      await navigator.clipboard.writeText(selectedDirectory);
      host.toast('success', '已复制目录路径');
    } catch { host.toast('warning', '无法自动复制目录', '可选中完整路径后复制。'); }
  };
  const dedupeGroups = dedupeResult?.groups ?? [];
  const legacyGroups = dedupeGroups.length > 0 ? [] : (dedupeResult?.duplicateGroups ?? []);

  return (
    <div className="max-w-6xl mx-auto px-6 py-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold tracking-tight">数据集</h1>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="secondary" onClick={() => void loadList()}><RefreshCw className="w-3.5 h-3.5" />刷新</Button>
          <Button variant="primary" onClick={() => setImportOpen(true)}><FolderOpen className="w-3.5 h-3.5" />导入数据集</Button>
        </div>
      </div>

      {listError ? <ErrorState description="暂时无法读取本机数据集。" onRetry={() => void loadList()} /> : !listLoaded ? <Skeleton label="正在读取数据集" /> : datasets.length === 0 ? (
        <Card elevated>
          <EmptyState title="暂无数据集" description="导入本地文件夹或压缩包" action={<Button variant="primary" onClick={() => setImportOpen(true)}>导入数据集</Button>} />
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
          {datasets.map((ds) => (
            <Card key={ds.id} elevated style={selectedDataset?.id === ds.id ? { borderColor: 'var(--stelaxis-accent)' } : undefined} className="min-w-0">
              <CardContent className="space-y-2.5 p-4">
                <div className="flex items-start justify-between gap-2">
                  <button type="button" data-testid="dataset-open" data-dataset-id={ds.id}
                    aria-label={`打开数据集 ${ds.name}`} aria-pressed={selectedDataset?.id === ds.id}
                    className="min-w-0 flex-1 cursor-pointer rounded-md text-left" onClick={() => void loadDatasetDetail(ds.name)}>
                    <span className="block text-sm font-semibold [overflow-wrap:anywhere]">{ds.name}</span>
                    <span className="block text-xs mt-0.5 tabular-nums" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                      {ds.imageCount} 张 · {(ds.totalBytes / (1024 * 1024)).toFixed(1)} MB
                    </span>
                  </button>
                  <Button type="button" variant="ghost" size="sm" aria-label={`删除数据集 ${ds.name}`} disabled={busy || !ds.deleteTag}
                    title={ds.deleteTag ? undefined : '无法核对数据集目录'} onClick={() => openDelete(ds)}>
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Badge tone={ds.importMode === 'junction' ? 'accent' : 'neutral'}>
                      {ds.importMode === 'junction' ? <><Link2 className="w-3 h-3" />联接</> : '本地'}
                    </Badge>
                    <Badge tone="neutral">{ds.fileCount} 文件</Badge>
                    {ds.broken ? <Badge tone="danger">失效</Badge> : null}
                  </div>
                  {trainerAvailable && !ds.broken ? (
                    <Button type="button" variant="secondary" size="sm" onClick={() => void handleUseForTraining(ds)}>
                      <Flame className="w-3.5 h-3.5" />用于训练
                    </Button>
                  ) : null}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {selected ? (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="min-w-0 max-w-full text-sm font-semibold [overflow-wrap:anywhere]">{selected}</h2>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button variant="secondary" size="sm" disabled={busy || !items.length || !selectedDataset || selectedDataset.broken}
                onClick={beginCaptionBatch}><Sparkles className="w-3.5 h-3.5" />批量标注</Button>
              <Button variant="secondary" size="sm" disabled={busy || !items.length} onClick={() => void handleRunDedupe()}><Layers className="w-3.5 h-3.5" />去重检测</Button>
              {trainerAvailable && selectedDataset && !selectedDataset.broken ? (
                <Button variant="primary" size="sm" onClick={() => void handleUseForTraining(selectedDataset)}><Flame className="w-3.5 h-3.5" />用于训练</Button>
              ) : null}
            </div>
          </div>

          {selectedDirectory && (
            <div className="flex min-w-0 items-start gap-2 text-xs" data-testid="dataset-selected-directory">
              <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:gap-2" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                <span className="shrink-0 font-medium">本机目录</span>
                <span className="min-w-0 select-text whitespace-pre-wrap font-mono [overflow-wrap:anywhere]">{selectedDirectory}</span>
              </div>
              <Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={() => void copySelectedDirectory()}><Copy className="w-3.5 h-3.5" />复制路径</Button>
            </div>
          )}
          <DatasetHealthBar health={health} loading={healthLoading} />

          {dedupeGroups.length > 0 || legacyGroups.length > 0 ? (
            <div style={{ background: 'rgba(255,149,0,0.09)', borderColor: 'rgba(255,149,0,0.28)' }} className="rounded-xl border px-3.5 py-2.5 text-xs space-y-1">
              <div className="font-medium tabular-nums">
                检测到 {dedupeGroups.length || legacyGroups.length} 组重复/近似图片
                {dedupeResult?.reclaimableBytes ? `（可省 ${(dedupeResult.reclaimableBytes / 1024).toFixed(1)} KB）` : ''}
              </div>
              <div className="font-mono text-[11px] space-y-1 max-h-24 overflow-y-auto" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                {dedupeGroups.map((g) => (
                  <div key={g.id} className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={g.kind === 'exact' ? 'danger' : 'warning'}>{g.kind === 'exact' ? '精确' : '近似'}</Badge>
                    <span className="min-w-0 select-text [overflow-wrap:anywhere]">{g.files.join(' · ')}</span>
                  </div>
                ))}
                {legacyGroups.map((g, idx) => <div key={idx} className="select-text [overflow-wrap:anywhere]">{g.join(' · ')}</div>)}
              </div>
            </div>
          ) : null}

          <DatasetGallery selected={selected} items={items} health={health} busy={busy} imageUrl={imageUrl} onSaveCaption={handleSaveCaption} />
        </div>
      ) : null}

      <DatasetImportModal open={importOpen} onClose={() => setImportOpen(false)} host={host} pluginId={pluginId} busy={busy} setBusy={setBusy} onImported={async (name) => { await loadList(); await loadDatasetDetail(name); }} />
      <DatasetDeleteModal target={deletingTarget} busy={busy} onClose={closeDelete} onConfirm={() => confirmDelete(setBusy, clearRemovedSelection, loadList)} />
      {activeBatch ? (
        <CaptionBatchModal key={activeBatch.generation} open onClose={closeBatch} host={host} pluginId={pluginId}
          datasetName={activeBatch.dataset.name} initialUndoAvailable={Boolean(health?.undoAvailable)}
          isCurrentTarget={() => batchTargetRef.current === activeBatch}
          onApplied={() => batchTargetRef.current === activeBatch ? loadDatasetDetail(activeBatch.dataset.name, true) : Promise.resolve()} />
      ) : null}
    </div>
  );
};

export default { Page };
