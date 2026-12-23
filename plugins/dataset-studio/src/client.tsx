import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Flame, FolderOpen, Layers, Link2, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import type { PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, EmptyState } from '@nova/ui';
import { CaptionBatchModal } from './CaptionBatchModal.js';
import { DatasetGallery, type GalleryItem } from './DatasetGallery.js';
import { DatasetHealthBar, type DatasetHealthReport } from './DatasetHealthBar.js';
import { DatasetDeleteModal, DatasetImportModal, type DatasetWithImages } from './DatasetImportModal.js';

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

const TRAINER_PLUGIN_ID = 'nova.trainer-studio';

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [datasets, setDatasets] = useState<DatasetWithImages[]>([]);
  const [trainerAvailable, setTrainerAvailable] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [health, setHealth] = useState<DatasetHealthReport | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [dedupeResult, setDedupeResult] = useState<DedupeResult | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [deletingTarget, setDeletingTarget] = useState<DatasetWithImages | null>(null);
  const [busy, setBusy] = useState(false);
  const gallerySeqRef = useRef(0);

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
    try {
      const res = await host.fetchJson<{ datasets: DatasetWithImages[] }>(`/api/plugins/${pluginId}/list`);
      setDatasets(res.datasets);
    } catch (err) {
      host.toast('error', '读取数据集失败', err instanceof Error ? err.message : String(err));
    }
  }, [host, pluginId]);

  const loadDatasetDetail = useCallback(async (name: string) => {
    const seq = ++gallerySeqRef.current;
    setSelected(name);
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
  }, [host, pluginId]);

  useEffect(() => {
    void loadList();
    void checkTrainer();
    return host.subscribe((ev) => {
      if (ev.type === 'dataset.changed' || (ev.type === 'settings.changed' && ev.scope === pluginId)) void loadList();
      else if (ev.type === 'plugin.changed') void checkTrainer();
    });
  }, [host, loadList, checkTrainer, pluginId]);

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

  const confirmDelete = async () => {
    if (!deletingTarget) return;
    const name = deletingTarget.name;
    setBusy(true);
    try {
      const res = await host.fetchJson<{ action: string }>(`/api/plugins/${pluginId}/${encodeURIComponent(name)}`, { method: 'DELETE' });
      host.toast('success', res.action === 'unlinked' ? '已解除联接' : '已删除', name);
      if (selected === name) {
        gallerySeqRef.current += 1;
        setSelected(null);
        setItems([]);
        setHealth(null);
        setDedupeResult(null);
      }
      setDeletingTarget(null);
      await loadList();
    } catch (err) {
      host.toast('error', '删除失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCaption = async (filename: string, caption: string): Promise<boolean> => {
    if (!selected) return false;
    const current = items.find((it) => it.filename === filename);
    if (current && (current.captionStatus === 'read_error' || current.captionEditable === false)) {
      host.toast('error', '标注已锁定只读', current.captionError || '标注文件读取失败，已禁止保存以保护原件');
      return false;
    }
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/${encodeURIComponent(selected)}/caption`, { method: 'PUT', body: JSON.stringify({ filename, caption }) });
      host.toast('success', '标注已保存', filename);
      await loadDatasetDetail(selected);
      return true;
    } catch (err) {
      host.toast('error', '保存标注失败', err instanceof Error ? err.message : String(err));
      await loadDatasetDetail(selected);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const selectedDataset = datasets.find((d) => d.name === selected) ?? null;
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

      {datasets.length === 0 ? (
        <Card elevated>
          <EmptyState title="暂无数据集" description="导入本地文件夹或压缩包" action={<Button variant="primary" onClick={() => setImportOpen(true)}>导入数据集</Button>} />
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
          {datasets.map((ds) => (
            <Card key={ds.name} elevated style={selected === ds.name ? { borderColor: 'var(--nova-accent)' } : undefined} className="cursor-pointer min-w-0" onClick={() => void loadDatasetDetail(ds.name)}>
              <CardContent className="space-y-2.5 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold truncate">{ds.name}</div>
                    <div className="text-xs mt-0.5 tabular-nums" style={{ color: 'var(--nova-text-secondary)' }}>
                      {ds.imageCount} 张 · {(ds.totalBytes / (1024 * 1024)).toFixed(1)} MB
                    </div>
                  </div>
                  <Button variant="ghost" size="sm" aria-label={`删除数据集 ${ds.name}`} onClick={(e) => { e.stopPropagation(); setDeletingTarget(ds); }}>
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
                    <Button variant="secondary" size="sm" onClick={(e) => { e.stopPropagation(); void handleUseForTraining(ds); }}>
                      <Flame className="w-3.5 h-3.5" />用于炼丹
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
            <h2 className="text-[15px] font-semibold truncate min-w-0">{selected}</h2>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button variant="secondary" size="sm" disabled={busy || !items.length} onClick={() => setBatchOpen(true)}><Sparkles className="w-3.5 h-3.5" />批量标注</Button>
              <Button variant="secondary" size="sm" disabled={busy || !items.length} onClick={() => void handleRunDedupe()}><Layers className="w-3.5 h-3.5" />去重检测</Button>
              {trainerAvailable && selectedDataset && !selectedDataset.broken ? (
                <Button variant="primary" size="sm" onClick={() => void handleUseForTraining(selectedDataset)}><Flame className="w-3.5 h-3.5" />用于炼丹</Button>
              ) : null}
            </div>
          </div>

          <DatasetHealthBar health={health} loading={healthLoading} />

          {dedupeGroups.length > 0 || legacyGroups.length > 0 ? (
            <div style={{ background: 'rgba(255,149,0,0.09)', borderColor: 'rgba(255,149,0,0.28)' }} className="rounded-xl border px-3.5 py-2.5 text-xs space-y-1">
              <div className="font-medium tabular-nums">
                检测到 {dedupeGroups.length || legacyGroups.length} 组重复/近似图片
                {dedupeResult?.reclaimableBytes ? `（可省 ${(dedupeResult.reclaimableBytes / 1024).toFixed(1)} KB）` : ''}
              </div>
              <div className="font-mono text-[11px] space-y-1 max-h-24 overflow-y-auto" style={{ color: 'var(--nova-text-secondary)' }}>
                {dedupeGroups.map((g) => (
                  <div key={g.id} className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={g.kind === 'exact' ? 'danger' : 'warning'}>{g.kind === 'exact' ? '精确' : '近似'}</Badge>
                    <span>{g.files.join(' · ')}</span>
                  </div>
                ))}
                {legacyGroups.map((g, idx) => <div key={idx}>{g.join(' · ')}</div>)}
              </div>
            </div>
          ) : null}

          <DatasetGallery selected={selected} items={items} health={health} busy={busy} imageUrl={imageUrl} onSaveCaption={handleSaveCaption} />
        </div>
      ) : null}

      <DatasetImportModal open={importOpen} onClose={() => setImportOpen(false)} host={host} pluginId={pluginId} busy={busy} setBusy={setBusy} onImported={async (name) => { await loadList(); await loadDatasetDetail(name); }} />
      <DatasetDeleteModal target={deletingTarget} busy={busy} onClose={() => setDeletingTarget(null)} onConfirm={confirmDelete} />
      {selected ? (
        <CaptionBatchModal open={batchOpen} onClose={() => setBatchOpen(false)} host={host} pluginId={pluginId} datasetName={selected} initialUndoAvailable={Boolean(health?.undoAvailable)} onApplied={() => loadDatasetDetail(selected)} />
      ) : null}
    </div>
  );
};

export default { Page };
