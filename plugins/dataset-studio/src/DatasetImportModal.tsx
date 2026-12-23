import React, { useRef, useState } from 'react';
import { FolderOpen, Image as ImageIcon, Upload } from 'lucide-react';
import type { DatasetRecord, PluginClientHost } from '@nova/plugin-sdk';
import { Button, Input, Modal, SegmentedControl } from '@nova/ui';

export type DatasetWithImages = DatasetRecord & { imageCount: number; broken?: boolean };

const MAX_ARCHIVE_UPLOAD_BYTES = 512 * 1024 * 1024;

interface DatasetImportModalProps {
  open: boolean;
  onClose: () => void;
  host: PluginClientHost;
  pluginId: string;
  busy: boolean;
  setBusy: (next: boolean) => void;
  onImported: (name: string) => Promise<void>;
}

export const DatasetImportModal: React.FC<DatasetImportModalProps> = ({
  open,
  onClose,
  host,
  pluginId,
  busy,
  setBusy,
  onImported,
}) => {
  const [importTab, setImportTab] = useState('folder');
  const [sourcePath, setSourcePath] = useState('');
  const [datasetName, setDatasetName] = useState('');
  const [folderMode, setFolderMode] = useState<'link' | 'copy'>('link');
  const zipRef = useRef<HTMLInputElement>(null);

  const handleImportFolder = async () => {
    setBusy(true);
    try {
      const res = await host.fetchJson<{ name: string }>(`/api/plugins/${pluginId}/import-folder`, {
        method: 'POST',
        body: JSON.stringify({ sourcePath, datasetName, mode: folderMode }),
      });
      host.toast('success', '导入成功', res.name);
      onClose();
      setSourcePath('');
      setDatasetName('');
      await onImported(res.name);
    } catch (err) {
      host.toast('error', '导入失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleArchiveUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_ARCHIVE_UPLOAD_BYTES) {
      host.toast('error', '压缩包超过 512 MB', '大素材请改用本机文件夹联接');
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
      host.toast('success', '导入成功', `${res.name} · ${res.extractedFiles} 文件`);
      onClose();
      setDatasetName('');
      await onImported(res.name);
    } catch (err) {
      host.toast('error', '压缩包导入失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} title="导入数据集" onClose={onClose} closeDisabled={busy}>
      <div className="space-y-4">
        <SegmentedControl
          value={importTab}
          onChange={setImportTab}
          className="[&_button]:whitespace-nowrap"
          options={[
            { value: 'folder', label: '本机文件夹' },
            { value: 'zip', label: '上传压缩包' },
          ]}
        />
        <div className="space-y-1.5">
          <label className="text-xs font-medium">名称（留空自动取名）</label>
          <Input value={datasetName} onChange={(e) => setDatasetName(e.target.value)} placeholder="anima_style_v1" />
        </div>
        {importTab === 'folder' ? (
          <>
            <div className="space-y-1.5">
              <label className="text-xs font-medium">素材路径</label>
              <div className="flex gap-2">
                <Input
                  value={sourcePath}
                  onChange={(e) => setSourcePath(e.target.value)}
                  placeholder="粘贴路径或点击浏览"
                  className="font-mono"
                />
                <Button
                  variant="secondary"
                  onClick={async () => {
                    const p = await host.pickDirectory('选择数据集文件夹');
                    if (p) setSourcePath(p);
                  }}
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  浏览
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
                方式
              </span>
              <SegmentedControl
                value={folderMode}
                onChange={(v) => setFolderMode(v as 'link' | 'copy')}
                className="[&_button]:whitespace-nowrap"
                options={[
                  { value: 'link', label: '零拷贝联接' },
                  { value: 'copy', label: '完整复制' },
                ]}
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={onClose}>
                取消
              </Button>
              <Button variant="primary" disabled={busy || !sourcePath.trim()} onClick={() => void handleImportFolder()}>
                {busy ? '导入中...' : '确认导入'}
              </Button>
            </div>
          </>
        ) : (
          <div
            style={{ borderColor: 'var(--nova-border-strong)', background: 'var(--nova-surface)' }}
            className="rounded-xl border border-dashed p-6 text-center space-y-2"
          >
            <input ref={zipRef} type="file" accept=".zip,.tar,.tgz,.tar.gz" className="hidden" onChange={handleArchiveUpload} />
            <ImageIcon className="w-6 h-6 mx-auto opacity-50" />
            <div className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
              .zip / .tar / .tar.gz / .tgz
            </div>
            <Button variant="primary" disabled={busy} onClick={() => zipRef.current?.click()}>
              <Upload className="w-3.5 h-3.5" />
              {busy ? '解压中...' : '选择压缩包'}
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
};

interface DatasetDeleteModalProps {
  target: DatasetWithImages | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export const DatasetDeleteModal: React.FC<DatasetDeleteModalProps> = ({ target, busy, onClose, onConfirm }) => (
  <Modal open={target !== null} title="移除数据集？" onClose={onClose} closeDisabled={busy}>
    {target ? (
      <div className="space-y-4">
        <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
          {target.importMode === 'junction'
            ? `「${target.name}」仅解除联接，不修改原文件夹。`
            : `「${target.name}」含 ${target.fileCount} 个文件，删除后不可恢复。`}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void onConfirm()}>
            {target.importMode === 'junction' ? '解除联接' : '确认删除'}
          </Button>
        </div>
      </div>
    ) : null}
  </Modal>
);
