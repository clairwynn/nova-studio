import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, Upload, Trash2, Link2, Check, RefreshCw, Image as ImageIcon, ChevronLeft, ChevronRight } from 'lucide-react';
import type { DatasetRecord, PluginClientHost } from '@nova/plugin-sdk';
import {
  Badge,
  Button,
  Card,
  CardContent,
  EmptyState,
  Input,
  InspectorDrawer,
  Modal,
  SegmentedControl,
  Textarea,
} from '@nova/ui';

type DatasetWithImages = DatasetRecord & { imageCount: number; broken?: boolean };

const MAX_ARCHIVE_UPLOAD_BYTES = 512 * 1024 * 1024;

interface GalleryItem {
  filename: string;
  caption: string;
  size: number;
}

const PAGE_SIZE = 24;

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [datasets, setDatasets] = useState<DatasetWithImages[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [page, setPage] = useState(1);
  const [editingItem, setEditingItem] = useState<GalleryItem | null>(null);
  const [captionDraft, setCaptionDraft] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [importTab, setImportTab] = useState('folder');
  const [sourcePath, setSourcePath] = useState('');
  const [datasetName, setDatasetName] = useState('');
  const [folderMode, setFolderMode] = useState<'link' | 'copy'>('link');
  const [deletingTarget, setDeletingTarget] = useState<DatasetWithImages | null>(null);
  const [busy, setBusy] = useState(false);
  const zipRef = useRef<HTMLInputElement>(null);
  const gallerySeqRef = useRef(0);

  const loadList = useCallback(async () => {
    try {
      const res = await host.fetchJson<{ datasets: DatasetWithImages[] }>(`/api/plugins/${pluginId}/list`);
      setDatasets(res.datasets);
    } catch (err) {
      host.toast('error', '读取数据集失败', err instanceof Error ? err.message : String(err));
    }
  }, [host, pluginId]);

  const loadGallery = useCallback(
    async (name: string) => {
      const seq = ++gallerySeqRef.current;
      setSelected(name);
      setEditingItem(null);
      setPage(1);
      try {
        const res = await host.fetchJson<{ items: GalleryItem[] }>(
          `/api/plugins/${pluginId}/${encodeURIComponent(name)}/items`,
        );
        if (gallerySeqRef.current !== seq) return;
        setItems(res.items);
      } catch (err) {
        if (gallerySeqRef.current !== seq) return;
        setItems([]);
        host.toast('error', '加载图片失败', err instanceof Error ? err.message : String(err));
      }
    },
    [host, pluginId],
  );

  useEffect(() => {
    void loadList();
    return host.subscribe((ev) => {
      if (ev.type === 'dataset.changed' || (ev.type === 'settings.changed' && ev.scope === pluginId)) {
        void loadList();
      }
    });
  }, [host, loadList, pluginId]);

  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const pagedItems = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return items.slice(start, start + PAGE_SIZE);
  }, [items, page]);

  const imageUrl = (dsName: string, relFile: string) =>
    `${host.apiBase}/api/plugins/${pluginId}/${encodeURIComponent(dsName)}/image?file=${encodeURIComponent(relFile)}`;

  const handleImportFolder = async () => {
    setBusy(true);
    try {
      const res = await host.fetchJson<{ name: string }>(`/api/plugins/${pluginId}/import-folder`, {
        method: 'POST',
        body: JSON.stringify({ sourcePath, datasetName, mode: folderMode }),
      });
      host.toast('success', '数据集导入成功', `${res.name}（${folderMode === 'link' ? 'NTFS 零拷贝联接' : '完整复制'}）`);
      setImportOpen(false);
      setSourcePath('');
      setDatasetName('');
      await loadList();
      await loadGallery(res.name);
    } catch (err) {
      host.toast('error', '导入文件夹失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleArchiveUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_ARCHIVE_UPLOAD_BYTES) {
      host.toast('error', '压缩包超过 512 MB 上传限制', '大体积素材建议使用「本机文件夹 → 零拷贝联接」导入');
      return;
    }
    setBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const q = new URLSearchParams({ filename: file.name, datasetName: datasetName.trim() });
      const res = await host.fetchJson<{ name: string; extractedFiles: number }>(
        `/api/plugins/${pluginId}/import-zip?${q.toString()}`,
        { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf },
      );
      host.toast('success', '压缩包安全解压完成', `${res.name} · 共 ${res.extractedFiles} 个文件`);
      setImportOpen(false);
      setDatasetName('');
      await loadList();
      await loadGallery(res.name);
    } catch (err) {
      host.toast('error', '压缩包导入失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deletingTarget) return;
    const name = deletingTarget.name;
    setBusy(true);
    try {
      const res = await host.fetchJson<{ action: string }>(
        `/api/plugins/${pluginId}/${encodeURIComponent(name)}`,
        { method: 'DELETE' },
      );
      host.toast('success', res.action === 'unlinked' ? '已解除目录联接（原文件夹未改动）' : '数据集已删除', name);
      if (selected === name) {
        gallerySeqRef.current++;
        setSelected(null);
        setEditingItem(null);
        setItems([]);
      }
      setDeletingTarget(null);
      await loadList();
    } catch (err) {
      host.toast('error', '删除失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCaption = async () => {
    if (!selected || !editingItem) return;
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/${encodeURIComponent(selected)}/caption`, {
        method: 'PUT',
        body: JSON.stringify({ filename: editingItem.filename, caption: captionDraft }),
      });
      host.toast('success', '标注已保存', editingItem.filename);
      setItems((prev) =>
        prev.map((it) => (it.filename === editingItem.filename ? { ...it, caption: captionDraft } : it)),
      );
      setEditingItem(null);
    } catch (err) {
      host.toast('error', '保存标注失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-7 py-7 space-y-6">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">数据集工作台</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
            支持本机文件夹零拷贝联接、多级子目录预览、.zip/.tar/.tar.gz 安全解压与图文标注编辑
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={() => loadList()}>
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </Button>
          <Button variant="primary" onClick={() => setImportOpen(true)}>
            <FolderOpen className="w-3.5 h-3.5" />
            导入数据集
          </Button>
        </div>
      </div>

      {datasets.length === 0 ? (
        <Card elevated>
          <EmptyState
            title="还没有任何数据集"
            description="点击右上角「导入数据集」，可通过零拷贝目录联接瞬间接入本机素材目录，或上传 .zip / .tar.gz 压缩包。"
            action={
              <Button variant="primary" onClick={() => setImportOpen(true)}>
                立即导入数据集
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {datasets.map((ds) => {
            const active = selected === ds.name;
            return (
              <Card
                key={ds.name}
                elevated
                style={active ? { borderColor: 'var(--nova-accent)' } : undefined}
                className="cursor-pointer"
                onClick={() => loadGallery(ds.name)}
              >
                <CardContent className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[14px] font-semibold truncate">{ds.name}</div>
                      <div className="text-xs mt-0.5 tabular-nums" style={{ color: 'var(--nova-text-secondary)' }}>
                        {ds.imageCount} 张图片 · {(ds.totalBytes / (1024 * 1024)).toFixed(1)} MB
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`删除数据集 ${ds.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setDeletingTarget(ds);
                      }}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Badge tone={ds.importMode === 'junction' ? 'accent' : 'neutral'}>
                      {ds.importMode === 'junction' ? (
                        <>
                          <Link2 className="w-3 h-3" />
                          目录联接
                        </>
                      ) : (
                        '本地目录'
                      )}
                    </Badge>
                    <Badge tone="neutral">{ds.fileCount} 文件</Badge>
                    {ds.broken ? <Badge tone="danger">链接失效</Badge> : null}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {selected ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold">
              {selected} · 图库与标注（{items.length} 张）
            </h2>
            {totalPages > 1 ? (
              <div className="flex items-center gap-2 text-xs tabular-nums">
                <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                  <ChevronLeft className="w-3.5 h-3.5" />
                </Button>
                <span>
                  第 {page} / {totalPages} 页
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </Button>
              </div>
            ) : (
              <span className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
                点击任意图片打开右侧 Inspector 编辑标注
              </span>
            )}
          </div>
          {items.length === 0 ? (
            <Card>
              <EmptyState title="该目录暂无支持的图片" description="支持 PNG / JPG / WEBP / BMP / GIF 格式（含子目录）。" />
            </Card>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
              {pagedItems.map((it) => (
                <button
                  key={it.filename}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (busy) return;
                    setEditingItem(it);
                    setCaptionDraft(it.caption);
                  }}
                  style={{
                    background: 'var(--nova-surface-elevated)',
                    border: '1px solid var(--nova-border)',
                  }}
                  className="rounded-xl overflow-hidden text-left hover:border-[var(--nova-accent)] transition-colors cursor-pointer"
                >
                  <div className="aspect-square bg-black/5 overflow-hidden flex items-center justify-center">
                    <img
                      src={imageUrl(selected, it.filename)}
                      alt={it.filename}
                      loading="lazy"
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <div className="p-2">
                    <div className="text-[11px] font-medium truncate" title={it.filename}>
                      {it.filename}
                    </div>
                    <div className="text-[10px] truncate mt-0.5" style={{ color: 'var(--nova-text-muted)' }}>
                      {it.caption ? it.caption : '无标注'}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}

      <Modal open={importOpen} title="导入数据集" onClose={() => setImportOpen(false)}>
        <div className="space-y-4">
          <SegmentedControl
            value={importTab}
            onChange={setImportTab}
            options={[
              { value: 'folder', label: '本机文件夹（推荐）' },
              { value: 'zip', label: '上传压缩包 (.zip/.tar.gz)' },
            ]}
          />
          <div className="space-y-1.5">
            <label className="text-xs font-medium">数据集名称（留空自动取目录/压缩包名）</label>
            <Input value={datasetName} onChange={(e) => setDatasetName(e.target.value)} placeholder="例如：anima_style_v1" />
          </div>

          {importTab === 'folder' ? (
            <>
              <div className="space-y-1.5">
                <label className="text-xs font-medium">本机素材文件夹</label>
                <div className="flex gap-2">
                  <Input
                    value={sourcePath}
                    onChange={(e) => setSourcePath(e.target.value)}
                    placeholder="粘贴路径或点击右侧原生浏览"
                    className="font-mono"
                  />
                  <Button
                    variant="secondary"
                    onClick={async () => {
                      const picked = await host.pickDirectory('选择数据集素材文件夹');
                      if (picked) setSourcePath(picked);
                    }}
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    浏览
                  </Button>
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
                  导入方式
                </span>
                <SegmentedControl
                  value={folderMode}
                  onChange={(v) => setFolderMode(v as 'link' | 'copy')}
                  options={[
                    { value: 'link', label: '零拷贝联接 (Junction)' },
                    { value: 'copy', label: '完整复制' },
                  ]}
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="secondary" onClick={() => setImportOpen(false)}>
                  取消
                </Button>
                <Button variant="primary" disabled={busy || !sourcePath.trim()} onClick={handleImportFolder}>
                  {busy ? '导入中...' : '确认导入'}
                </Button>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <input
                ref={zipRef}
                type="file"
                accept=".zip,.tar,.tgz,.tar.gz"
                className="hidden"
                onChange={handleArchiveUpload}
              />
              <div
                style={{ border: '1px dashed var(--nova-border-strong)', background: 'var(--nova-surface)' }}
                className="rounded-xl p-6 text-center space-y-2"
              >
                <ImageIcon className="w-6 h-6 mx-auto opacity-50" />
                <div className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
                  支持 .zip / .tar / .tar.gz / .tgz，自动还原 GB18030 中文文件名并拦截路径穿越
                </div>
                <Button variant="primary" disabled={busy} onClick={() => zipRef.current?.click()}>
                  <Upload className="w-3.5 h-3.5" />
                  {busy ? '解压中...' : '选择压缩包文件'}
                </Button>
              </div>
            </div>
          )}
        </div>
      </Modal>

      <Modal open={deletingTarget !== null} title="确认移除数据集？" onClose={() => setDeletingTarget(null)}>
        {deletingTarget ? (
          <div className="space-y-4">
            <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
              {deletingTarget.importMode === 'junction'
                ? `「${deletingTarget.name}」为 NTFS 零拷贝目录联接：移除操作只会解除联接，绝不会删除或改动你的原始素材文件夹。`
                : `「${deletingTarget.name}」为本地独立目录（${deletingTarget.fileCount} 个文件），删除后将从 Nova Studio 数据目录永久移除。`}
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setDeletingTarget(null)}>
                取消
              </Button>
              <Button variant="danger" disabled={busy} onClick={confirmDelete}>
                {deletingTarget.importMode === 'junction' ? '解除联接' : '确认删除'}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <InspectorDrawer
        open={editingItem !== null}
        title="标注检查器 (Inspector)"
        subtitle={editingItem?.filename}
        onClose={() => setEditingItem(null)}
      >
        {editingItem && selected ? (
          <div className="space-y-4">
            <img
              src={imageUrl(selected, editingItem.filename)}
              alt={editingItem.filename}
              className="w-full rounded-xl object-contain max-h-60 bg-black/5"
            />
            <div className="space-y-1.5">
              <label className="text-xs font-medium">文本标注 (.txt)</label>
              <Textarea
                rows={7}
                value={captionDraft}
                onChange={(e) => setCaptionDraft(e.target.value)}
                placeholder="输入该图片的训练描述词..."
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setEditingItem(null)}>
                取消
              </Button>
              <Button variant="primary" disabled={busy} onClick={handleSaveCaption}>
                <Check className="w-3.5 h-3.5" />
                保存标注
              </Button>
            </div>
          </div>
        ) : null}
      </InspectorDrawer>
    </div>
  );
};

export default { Page };
