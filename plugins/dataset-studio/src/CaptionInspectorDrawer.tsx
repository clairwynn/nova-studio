import React, { useEffect } from 'react';
import { AlertTriangle, Check, ChevronLeft, ChevronRight, Image as ImageIcon } from 'lucide-react';
import { Badge, Button, InspectorDrawer, isTopOverlay, Textarea } from '@stelaxis/ui';

export type CaptionStatus = 'ok' | 'empty' | 'missing' | 'read_error';

export interface GalleryItem {
  filename: string;
  caption: string;
  size: number;
  hasCaptionFile?: boolean;
  hasCaption?: boolean;
  captionStatus?: CaptionStatus;
  captionEditable?: boolean;
  captionError?: string | null;
  captionErrorCode?: string | null;
  width?: number | null;
  height?: number | null;
  format?: string | null;
  corrupted?: boolean;
  corruptedReason?: string | null;
  lowRes?: boolean;
  aspectBucket?: string | null;
}

export function resolveCaptionStatus(
  item: GalleryItem,
  readErrorSet: ReadonlySet<string>,
  emptySet: ReadonlySet<string>,
): CaptionStatus {
  if (
    item.captionStatus === 'read_error' ||
    item.captionEditable === false ||
    Boolean(item.captionError) ||
    readErrorSet.has(item.filename)
  ) {
    return 'read_error';
  }
  if (item.captionStatus === 'ok' || item.captionStatus === 'empty' || item.captionStatus === 'missing') {
    return item.captionStatus;
  }
  if (typeof item.hasCaption === 'boolean' && item.hasCaption) return 'ok';
  if (item.caption.trim().length > 0) return 'ok';
  if (item.hasCaptionFile === true || emptySet.has(item.filename)) return 'empty';
  return 'missing';
}

export function isCaptionEditable(item: GalleryItem, status: CaptionStatus): boolean {
  return status !== 'read_error' && item.captionEditable !== false;
}

export function formatCaptionErrorReason(item: GalleryItem): string {
  const raw = (item.captionError ?? '').trim();
  if (raw) return raw;
  if (item.captionErrorCode === 'INVALID_UTF8') {
    return '标注文件不是有效的 UTF-8 编码，无法无损解码';
  }
  if (item.captionErrorCode === 'UNSAFE_SYMLINK') {
    return '标注文件为不安全的符号链接或越出数据集目录，已拒绝读写';
  }
  if (item.captionErrorCode) {
    return `标注文件读取失败（${item.captionErrorCode}）`;
  }
  return '标注文件非有效 UTF-8 或读取失败，无法无损解码';
}

export function formatCaptionCardPreview(item: GalleryItem, status: CaptionStatus): string {
  if (status === 'read_error') return formatCaptionErrorReason(item);
  if (status === 'missing') return '缺标注';
  if (status === 'empty') return '空标注';
  return item.caption.trim();
}

interface CaptionInspectorDrawerProps {
  selected: string;
  item: GalleryItem | null;
  status: CaptionStatus | null;
  activeIndex: number;
  totalCount: number;
  isImageCorrupted: boolean;
  captionDraft: string;
  busy: boolean;
  imageUrl: (dsName: string, relFile: string) => string;
  onChangeDraft: (next: string) => void;
  onStep: (delta: -1 | 1) => void;
  onSave: () => Promise<void>;
  onClose: () => void;
}

export const CaptionInspectorDrawer: React.FC<CaptionInspectorDrawerProps> = ({
  selected,
  item,
  status,
  activeIndex,
  totalCount,
  isImageCorrupted,
  captionDraft,
  busy,
  imageUrl,
  onChangeDraft,
  onStep,
  onSave,
  onClose,
}) => {
  const shortcutContent = React.useRef<HTMLDivElement>(null);
  const readError = item !== null && status !== null && !isCaptionEditable(item, status);

  useEffect(() => {
    if (!item) return;
    const onShortcutKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.repeat || e.defaultPrevented || !isTopOverlay(shortcutContent.current?.closest<HTMLElement>('[role="dialog"]') ?? null)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        if (!readError && !busy) void onSave();
      }
    };
    window.addEventListener('keydown', onShortcutKeyDown);
    return () => window.removeEventListener('keydown', onShortcutKeyDown);
  }, [item, readError, busy, onSave]);

  const canStep = totalCount > 1 || (totalCount === 1 && activeIndex < 0);

  const subtitle = item
    ? activeIndex >= 0
      ? `${item.filename}（${activeIndex + 1} / ${totalCount}）`
      : item.filename
    : undefined;

  const placeholder = readError
    ? '标注文件非有效 UTF-8 / 读取失败，已锁定只读以保护原件'
    : status === 'missing'
      ? '输入描述词，保存后自动新建 .txt...'
      : status === 'empty'
        ? '当前为空白 UTF-8 标注文件，输入描述词...'
        : '输入描述词...';

  return (
    <InspectorDrawer open={item !== null} title="标注编辑" subtitle={subtitle} onClose={onClose}>
      {item && status ? (
        <div ref={shortcutContent} className="space-y-4">
          <div className="rounded-xl bg-black/5 overflow-hidden flex items-center justify-center min-h-[140px]">
            {isImageCorrupted ? (
              <div className="py-10 flex flex-col items-center gap-1.5 text-xs px-3 text-center" style={{ color: 'var(--stelaxis-red)' }}>
                <ImageIcon className="w-6 h-6 opacity-70" />
                <span>{item.corruptedReason || '图片损坏或无法解析'}</span>
              </div>
            ) : (
              <img src={imageUrl(selected, item.filename)} alt={item.filename} className="w-full object-contain max-h-60" />
            )}
          </div>

          <div className="flex items-center justify-between gap-2">
            <Button variant="secondary" size="sm" disabled={!canStep} onClick={() => onStep(-1)}>
              <ChevronLeft className="w-3.5 h-3.5" />上一张
            </Button>
            <span className="text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>方向键 ← / → 切图</span>
            <Button variant="secondary" size="sm" disabled={!canStep} onClick={() => onStep(1)}>
              下一张<ChevronRight className="w-3.5 h-3.5" />
            </Button>
          </div>

          {readError ? (
            <div
              role="alert"
              data-testid="caption-read-error-alert"
              style={{
                background: 'rgba(255,59,48,0.10)',
                borderColor: 'rgba(255,59,48,0.35)',
                color: 'var(--stelaxis-red)',
              }}
              className="rounded-xl border p-3 text-xs space-y-1.5"
            >
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>标注文件非有效 UTF-8 / 读取失败，已锁定只读以保护原件</span>
              </div>
              <div className="leading-relaxed break-words">{formatCaptionErrorReason(item)}</div>
              <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                <span>请先修复原文件编码或磁盘读取错误后再刷新编辑</span>
                {item.captionErrorCode ? <Badge tone="danger" className="font-mono text-[10px]">{item.captionErrorCode}</Badge> : null}
              </div>
            </div>
          ) : null}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-medium">文本标注 (.txt)</label>
              {status === 'read_error' ? (
                <Badge tone="danger">读错 · 只读</Badge>
              ) : status === 'missing' ? (
                <Badge tone="warning">缺标注</Badge>
              ) : status === 'empty' ? (
                <Badge tone="neutral">空标注</Badge>
              ) : null}
            </div>
            {status === 'missing' ? (
              <p className="text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>
                未找到对应 .txt 文件，输入后点击保存将自动新建标注文件。
              </p>
            ) : status === 'empty' ? (
              <p className="text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>
                当前为合法 0 字节或纯空白 UTF-8 文件，可直接编辑并保存。
              </p>
            ) : null}
            <Textarea
              rows={7}
              data-testid="caption-editor-textarea"
              value={readError ? '' : captionDraft}
              disabled={busy || readError}
              readOnly={readError}
              onChange={(e) => {
                if (!readError) onChangeDraft(e.target.value);
              }}
              placeholder={placeholder}
              className={readError ? 'cursor-not-allowed' : undefined}
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={onClose}>取消</Button>
            <Button
              type="button"
              variant="primary"
              data-testid="save-caption-btn"
              disabled={busy || readError}
              onClick={() => {
                if (!readError && !busy) void onSave();
              }}
            >
              <Check className="w-3.5 h-3.5" />保存标注
            </Button>
          </div>
        </div>
      ) : null}
    </InspectorDrawer>
  );
};
