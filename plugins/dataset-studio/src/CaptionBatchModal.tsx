import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw, Sparkles } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, Input, Modal, SegmentedControl } from '@stelaxis/ui';

export type CaptionBatchAction = 'prepend_trigger' | 'append_trigger' | 'replace' | 'create_missing';

export interface CaptionDiffPreview {
  filename: string;
  captionFile?: string;
  before: string;
  after: string;
  hadCaptionFile?: boolean;
}

export interface CaptionBatchResult {
  ok: boolean;
  dryRun: boolean;
  action: CaptionBatchAction;
  totalScanned?: number;
  affectedCount: number;
  skippedCount?: number;
  skippedUnsafeFiles?: string[];
  previews: CaptionDiffPreview[];
  undoAvailable?: boolean;
  snapshotId?: string;
}

interface CaptionBatchModalProps {
  open: boolean;
  onClose: () => void;
  host: PluginClientHost;
  pluginId: string;
  datasetName: string;
  initialUndoAvailable?: boolean;
  isCurrentTarget?: () => boolean;
  onApplied: () => Promise<void>;
}

const ACTION_OPTIONS: { value: CaptionBatchAction; label: string }[] = [
  { value: 'prepend_trigger', label: '前置触发词' },
  { value: 'append_trigger', label: '后置触发词' },
  { value: 'replace', label: '查找替换' },
  { value: 'create_missing', label: '补齐缺标' },
];

export const CaptionBatchModal: React.FC<CaptionBatchModalProps> = ({
  open,
  onClose,
  host,
  pluginId,
  datasetName,
  initialUndoAvailable = false,
  isCurrentTarget = () => true,
  onApplied,
}) => {
  const [action, setAction] = useState<CaptionBatchAction>('prepend_trigger');
  const [triggerWord, setTriggerWord] = useState('');
  const [find, setFind] = useState('');
  const [replaceWith, setReplaceWith] = useState('');
  const [preview, setPreview] = useState<CaptionBatchResult | null>(null);
  const [undoAvailable, setUndoAvailable] = useState(initialUndoAvailable);
  const [busy, setBusy] = useState(false);
  const [deletePreview, setDeletePreview] = useState<{ key: string; result: CaptionBatchResult } | null>(null);
  const [undoOpen, setUndoOpen] = useState(false);
  const pending = useRef(false);
  const deleteOpener = useRef<HTMLButtonElement | null>(null);
  const restoreDeleteFocus = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setUndoAvailable(initialUndoAvailable);
  }, [initialUndoAvailable, datasetName]);

  useEffect(() => {
    setPreview(null); setDeletePreview(null); setUndoOpen(false);
    deleteOpener.current = restoreDeleteFocus.current = null;
  }, [open, datasetName]);

  const buildPayload = (dryRun: boolean) =>
    action === 'replace'
      ? { action, find: find.trim(), replaceWith: replaceWith.trim(), dryRun }
      : { action, triggerWord: triggerWord.trim(), dryRun };

  const inputValid = action === 'replace' ? find.trim().length > 0 : triggerWord.trim().length > 0;
  const deletesTags = action === 'replace' && !replaceWith.trim();
  const previewKey = JSON.stringify([datasetName, buildPayload(true)]);
  const latestPreviewKey = useRef(''), savedPreviewKey = useRef('');
  latestPreviewKey.current = open ? previewKey : '';
  const deleteConfirmationOpen = open && deletePreview?.key === previewKey;
  useEffect(() => {
    if (deleteConfirmationOpen) return;
    const opener = restoreDeleteFocus.current;
    restoreDeleteFocus.current = null;
    if (open && opener?.isConnected && !opener.disabled) opener.focus();
  }, [deleteConfirmationOpen, open]);

  const runBatch = async (dryRun: boolean, requestConfirmation = false) => {
    if (!isCurrentTarget() || !inputValid || pending.current || (!dryRun && deletesTags && deletePreview?.key !== previewKey)) return;
    pending.current = true;
    setBusy(true);
    try {
      const res = await host.fetchJson<CaptionBatchResult>(
        `/api/plugins/${pluginId}/${encodeURIComponent(datasetName)}/captions/batch`,
        { method: 'POST', body: JSON.stringify(buildPayload(dryRun)) },
      );
      if (!isCurrentTarget()) return;
      if (res.ok === false) throw new Error('服务未接受本次标注操作');
      if (dryRun) {
        if (latestPreviewKey.current !== previewKey) return;
        savedPreviewKey.current = previewKey;
        setPreview(res);
        if (requestConfirmation && res.affectedCount > 0) setDeletePreview({ key: previewKey, result: res });
        if (typeof res.undoAvailable === 'boolean') setUndoAvailable(res.undoAvailable);
      } else {
        setPreview(null); setDeletePreview(null);
        setUndoAvailable(Boolean(res.undoAvailable));
        host.toast('success', '批量标注已完成', `更新 ${res.affectedCount} 个标注文件`);
        await onApplied();
      }
    } catch (err) {
      if (isCurrentTarget()) host.toast('error', dryRun ? '预演失败' : '批量写入失败', err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      if (isCurrentTarget()) setBusy(false);
    }
  };

  const beginApply = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!deletesTags) { void runBatch(false); return; }
    if (!isCurrentTarget() || pending.current) return;
    deleteOpener.current = event.currentTarget;
    if (preview && savedPreviewKey.current === previewKey && preview.affectedCount > 0) {
      setDeletePreview({ key: previewKey, result: preview });
    } else void runBatch(true, true);
  };
  const closeDeleteConfirmation = () => {
    if (pending.current) return;
    restoreDeleteFocus.current = deleteOpener.current;
    deleteOpener.current = null;
    setDeletePreview(null);
  };
  const handleUndo = async () => {
    if (!isCurrentTarget() || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const res = await host.fetchJson<{ ok: boolean; restoredCount?: number; undoAvailable?: boolean }>(
        `/api/plugins/${pluginId}/${encodeURIComponent(datasetName)}/captions/undo`,
        { method: 'POST', body: '{}' },
      );
      if (!isCurrentTarget()) return;
      setUndoAvailable(Boolean(res.undoAvailable));
      setPreview(null); setUndoOpen(false);
      host.toast('success', '已撤销上次批量标注', res.restoredCount !== undefined ? `恢复 ${res.restoredCount} 个文件` : datasetName);
      await onApplied();
    } catch (err) {
      if (isCurrentTarget()) host.toast('error', '撤销失败', err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      if (isCurrentTarget()) setBusy(false);
    }
  };

  return (
    <>
    <Modal open={open} title={`批量标注 · ${datasetName}`} onClose={onClose} closeDisabled={busy} maxWidthClass="max-w-xl">
      <div className="space-y-4">
        <div className="overflow-x-auto">
          <SegmentedControl
            value={action}
            className="[&_button]:whitespace-nowrap"
            onChange={(v) => {
              setAction(v as CaptionBatchAction);
              setPreview(null);
            }}
            options={ACTION_OPTIONS}
          />
        </div>

        {action === 'replace' ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="caption-find" className="text-xs font-medium">查找词</label>
              <Input id="caption-find" data-testid="caption-find"
                value={find}
                onChange={(e) => {
                  setFind(e.target.value);
                  setPreview(null);
                }}
                placeholder="例如：old_tag"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="caption-replacement" className="text-xs font-medium">替换为</label>
              <Input id="caption-replacement" data-testid="caption-replacement"
                value={replaceWith}
                onChange={(e) => {
                  setReplaceWith(e.target.value);
                  setPreview(null);
                }}
                placeholder="留空则删除匹配标签"
              />
            </div>
          </div>
        ) : (
          <div className="space-y-1.5">
            <label className="text-xs font-medium">触发词</label>
            <Input
              value={triggerWord}
              onChange={(e) => {
                setTriggerWord(e.target.value);
                setPreview(null);
              }}
              placeholder="例如：stelaxis_style"
            />
          </div>
        )}

        {preview ? (
          <div
            style={{ background: 'var(--stelaxis-surface)', borderColor: 'var(--stelaxis-border)' }}
            className="rounded-xl border p-3 space-y-2.5"
            data-testid="batch-preview-box"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium">变更预演（最多展示前 5 条）</span>
              <div className="flex items-center gap-1.5 tabular-nums">
                <Badge tone="accent">将更新 {preview.affectedCount}</Badge>
                {preview.skippedCount !== undefined ? (
                  <Badge tone="neutral">跳过 {preview.skippedCount}</Badge>
                ) : null}
                {(preview.skippedUnsafeFiles?.length ?? 0) > 0 ? (
                  <Badge tone="danger">拦截 {preview.skippedUnsafeFiles?.length}</Badge>
                ) : null}
              </div>
            </div>
            {preview.previews.length === 0 ? (
              <div className="text-xs" style={{ color: 'var(--stelaxis-text-muted)' }}>
                没有需要变更的文件
              </div>
            ) : (
              <div className="space-y-2 max-h-56 overflow-y-auto">
                {preview.previews.slice(0, 5).map((p) => (
                  <div
                    key={p.filename}
                    style={{ background: 'var(--stelaxis-surface-elevated)', borderColor: 'var(--stelaxis-border)' }}
                    className="rounded-lg border p-2 text-[11px] space-y-1"
                  >
                    <div className="select-text font-medium [overflow-wrap:anywhere]">{p.captionFile || p.filename}</div>
                    <div className="font-mono break-all" style={{ color: 'var(--stelaxis-text-muted)' }}>
                      - {p.before || '（空）'}
                    </div>
                    <div className="font-mono break-all" style={{ color: 'var(--stelaxis-green)' }}>
                      + {p.after || '（空）'}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button variant="ghost" size="sm" disabled={busy || !undoAvailable} onClick={() => setUndoOpen(true)}>
            <RotateCcw className="w-3.5 h-3.5" />
            撤销上次修改
          </Button>
          <div className="flex items-center gap-2">
            <Button variant="secondary" disabled={busy || !inputValid} onClick={() => void runBatch(true)}>
              预览变更
            </Button>
            <Button
              type="button" data-testid="caption-apply" variant="primary"
              disabled={busy || !inputValid || (preview !== null && preview.affectedCount === 0)}
              onClick={beginApply}
            >
              <Sparkles className="w-3.5 h-3.5" />
              {busy ? '处理中…' : deletesTags ? '预览并确认' : '确认应用'}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
    <Modal dangerous open={deleteConfirmationOpen} title="确认删除标签" closeDisabled={busy} onClose={closeDeleteConfirmation}>
      <div className="space-y-4">
        <p className="break-words text-sm" data-testid="caption-preview-impact">从「{datasetName}」的 {deletePreview?.result.affectedCount ?? 0} 个标注文件删除匹配「{find.trim()}」的标签。</p>
        <div className="flex justify-end gap-2">
          <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={closeDeleteConfirmation}>取消</Button>
          <Button type="button" data-stelaxis-confirm data-testid="caption-confirm-delete" variant="danger" disabled={busy} onClick={() => void runBatch(false)}>删除标签</Button>
        </div>
      </div>
    </Modal>
    <Modal dangerous open={open && undoOpen} title="撤销批量标注" closeDisabled={busy} onClose={() => { if (!pending.current) setUndoOpen(false); }}>
      <div className="space-y-4">
        <p className="text-sm">将受影响的标注恢复到上一次批量修改之前。</p>
        <div className="flex justify-end gap-2">
          <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={() => { if (!pending.current) setUndoOpen(false); }}>取消</Button>
          <Button type="button" data-stelaxis-confirm variant="danger" disabled={busy} onClick={() => void handleUndo()}>确认撤销</Button>
        </div>
      </div>
    </Modal>
    </>
  );
};
