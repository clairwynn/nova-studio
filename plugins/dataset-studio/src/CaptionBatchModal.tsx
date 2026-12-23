import React, { useEffect, useState } from 'react';
import { RotateCcw, Sparkles } from 'lucide-react';
import type { PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Input, Modal, SegmentedControl } from '@nova/ui';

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
  onApplied,
}) => {
  const [action, setAction] = useState<CaptionBatchAction>('prepend_trigger');
  const [triggerWord, setTriggerWord] = useState('');
  const [find, setFind] = useState('');
  const [replaceWith, setReplaceWith] = useState('');
  const [preview, setPreview] = useState<CaptionBatchResult | null>(null);
  const [undoAvailable, setUndoAvailable] = useState(initialUndoAvailable);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setUndoAvailable(initialUndoAvailable);
  }, [initialUndoAvailable, datasetName]);

  useEffect(() => {
    if (open) setPreview(null);
  }, [open, datasetName]);

  const buildPayload = (dryRun: boolean) =>
    action === 'replace'
      ? { action, find: find.trim(), replaceWith: replaceWith.trim(), dryRun }
      : { action, triggerWord: triggerWord.trim(), dryRun };

  const inputValid = action === 'replace' ? find.trim().length > 0 : triggerWord.trim().length > 0;

  const runBatch = async (dryRun: boolean) => {
    if (!inputValid || busy) return;
    setBusy(true);
    try {
      const res = await host.fetchJson<CaptionBatchResult>(
        `/api/plugins/${pluginId}/${encodeURIComponent(datasetName)}/captions/batch`,
        { method: 'POST', body: JSON.stringify(buildPayload(dryRun)) },
      );
      if (dryRun) {
        setPreview(res);
        if (typeof res.undoAvailable === 'boolean') setUndoAvailable(res.undoAvailable);
      } else {
        setPreview(null);
        setUndoAvailable(Boolean(res.undoAvailable));
        host.toast('success', '批量标注已完成', `更新 ${res.affectedCount} 个标注文件`);
        await onApplied();
      }
    } catch (err) {
      host.toast('error', dryRun ? '预演失败' : '批量写入失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUndo = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await host.fetchJson<{ ok: boolean; restoredCount?: number; undoAvailable?: boolean }>(
        `/api/plugins/${pluginId}/${encodeURIComponent(datasetName)}/captions/undo`,
        { method: 'POST', body: '{}' },
      );
      setUndoAvailable(Boolean(res.undoAvailable));
      setPreview(null);
      host.toast('success', '已撤销上次批量标注', res.restoredCount !== undefined ? `恢复 ${res.restoredCount} 个文件` : datasetName);
      await onApplied();
    } catch (err) {
      host.toast('error', '撤销失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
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
              <label className="text-xs font-medium">查找词</label>
              <Input
                value={find}
                onChange={(e) => {
                  setFind(e.target.value);
                  setPreview(null);
                }}
                placeholder="例如：old_tag"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium">替换为</label>
              <Input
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
              placeholder="例如：nova_style"
            />
          </div>
        )}

        {preview ? (
          <div
            style={{ background: 'var(--nova-surface)', borderColor: 'var(--nova-border)' }}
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
              <div className="text-xs" style={{ color: 'var(--nova-text-muted)' }}>
                没有需要变更的文件
              </div>
            ) : (
              <div className="space-y-2 max-h-56 overflow-y-auto">
                {preview.previews.slice(0, 5).map((p) => (
                  <div
                    key={p.filename}
                    style={{ background: 'var(--nova-surface-elevated)', borderColor: 'var(--nova-border)' }}
                    className="rounded-lg border p-2 text-[11px] space-y-1"
                  >
                    <div className="font-medium truncate">{p.captionFile || p.filename}</div>
                    <div className="font-mono break-all" style={{ color: 'var(--nova-text-muted)' }}>
                      - {p.before || '（空）'}
                    </div>
                    <div className="font-mono break-all" style={{ color: 'var(--nova-green)' }}>
                      + {p.after || '（空）'}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button variant="ghost" size="sm" disabled={busy || !undoAvailable} onClick={() => void handleUndo()}>
            <RotateCcw className="w-3.5 h-3.5" />
            撤销上次修改
          </Button>
          <div className="flex items-center gap-2">
            <Button variant="secondary" disabled={busy || !inputValid} onClick={() => void runBatch(true)}>
              预览变更
            </Button>
            <Button
              variant="primary"
              disabled={busy || !inputValid || (preview !== null && preview.affectedCount === 0)}
              onClick={() => void runBatch(false)}
            >
              <Sparkles className="w-3.5 h-3.5" />
              {busy ? '处理中...' : '确认应用'}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
};
