import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight } from 'lucide-react';
import { Badge, Button, Card, EmptyState } from '@stelaxis/ui';
import {
  CaptionInspectorDrawer,
  formatCaptionCardPreview,
  isCaptionEditable,
  resolveCaptionStatus,
  type CaptionStatus,
  type GalleryItem,
} from './CaptionInspectorDrawer.js';
import type { DatasetHealthReport } from './DatasetHealthBar.js';

export type { CaptionStatus, GalleryItem };
export type GalleryFilter = 'all' | 'missing' | 'read_error' | 'lowres' | 'corrupted';

interface DatasetGalleryProps {
  selected: string;
  items: GalleryItem[];
  health: DatasetHealthReport | null;
  busy: boolean;
  imageUrl: (dsName: string, relFile: string) => string;
  onSaveCaption: (filename: string, caption: string) => Promise<boolean>;
}

const PAGE_SIZE = 24;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable;
}

const pillBackingStyle: React.CSSProperties = { background: 'var(--stelaxis-surface-elevated)' };

export const DatasetGallery: React.FC<DatasetGalleryProps> = ({
  selected,
  items,
  health,
  busy,
  imageUrl,
  onSaveCaption,
}) => {
  const [filter, setFilter] = useState<GalleryFilter>('all');
  const [page, setPage] = useState(1);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [captionDraft, setCaptionDraft] = useState('');
  const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setFilter('all');
    setPage(1);
    setActiveFile(null);
    setCaptionDraft('');
    setBrokenThumbs({});
  }, [selected]);

  const readErrorSet = useMemo(() => new Set(health?.captionReadErrorFiles ?? []), [health]);
  const emptySet = useMemo(() => new Set(health?.emptyCaptionFiles ?? []), [health]);
  const smallSet = useMemo(() => new Set(health?.smallImageFiles ?? []), [health]);
  const corruptSet = useMemo(() => new Set(health?.corruptedFiles ?? []), [health]);

  const classify = useMemo(
    () => ({
      captionStatus: (it: GalleryItem) => resolveCaptionStatus(it, readErrorSet, emptySet),
      isReadError: (it: GalleryItem) => resolveCaptionStatus(it, readErrorSet, emptySet) === 'read_error',
      isMissingOrEmpty: (it: GalleryItem) => {
        const st = resolveCaptionStatus(it, readErrorSet, emptySet);
        return st === 'missing' || st === 'empty';
      },
      isLowRes: (it: GalleryItem) => smallSet.has(it.filename) || Boolean(it.lowRes),
      isCorrupted: (it: GalleryItem) => corruptSet.has(it.filename) || Boolean(it.corrupted),
    }),
    [readErrorSet, emptySet, smallSet, corruptSet],
  );

  const counts = useMemo(() => {
    let missing = 0;
    let readError = 0;
    let lowres = 0;
    let corrupted = 0;
    for (const it of items) {
      const st = classify.captionStatus(it);
      if (st === 'missing' || st === 'empty') missing += 1;
      if (st === 'read_error') readError += 1;
      if (classify.isLowRes(it)) lowres += 1;
      if (classify.isCorrupted(it)) corrupted += 1;
    }
    return { all: items.length, missing, readError, lowres, corrupted };
  }, [items, classify]);

  const filteredItems = useMemo(() => {
    if (filter === 'missing') return items.filter(classify.isMissingOrEmpty);
    if (filter === 'read_error') return items.filter(classify.isReadError);
    if (filter === 'lowres') return items.filter(classify.isLowRes);
    if (filter === 'corrupted') return items.filter(classify.isCorrupted);
    return items;
  }, [items, filter, classify]);

  const totalPages = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedItems = useMemo(
    () => filteredItems.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredItems, safePage],
  );

  const activeIndex = useMemo(
    () => (activeFile ? filteredItems.findIndex((it) => it.filename === activeFile) : -1),
    [filteredItems, activeFile],
  );
  const editingItem = useMemo(() => {
    if (!activeFile) return null;
    if (activeIndex >= 0) return filteredItems[activeIndex] ?? null;
    return items.find((it) => it.filename === activeFile) ?? null;
  }, [activeFile, activeIndex, filteredItems, items]);
  const editingStatus = editingItem ? classify.captionStatus(editingItem) : null;

  const stepItem = useCallback(
    (delta: -1 | 1) => {
      if (filteredItems.length === 0) return;
      const base = activeIndex >= 0 ? activeIndex : 0;
      const nextIdx = (base + delta + filteredItems.length) % filteredItems.length;
      const next = filteredItems[nextIdx];
      if (!next) return;
      const nextStatus = classify.captionStatus(next);
      setActiveFile(next.filename);
      setCaptionDraft(nextStatus === 'read_error' ? '' : next.caption);
      setPage(Math.floor(nextIdx / PAGE_SIZE) + 1);
    },
    [filteredItems, activeIndex, classify],
  );

  useEffect(() => {
    if (activeFile === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || isEditableElement(e.target)) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stepItem(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        stepItem(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeFile, stepItem]);

  const filters: { id: GalleryFilter; label: string; count: number; danger?: boolean }[] = [
    { id: 'all', label: '全部', count: counts.all },
    { id: 'missing', label: '缺标注', count: counts.missing },
    { id: 'read_error', label: '读错', count: counts.readError, danger: counts.readError > 0 },
    { id: 'lowres', label: '低分辨率', count: counts.lowres },
    { id: 'corrupted', label: '异常图', count: counts.corrupted },
  ];

  const handleSave = useCallback(async () => {
    if (!editingItem || !editingStatus || !isCaptionEditable(editingItem, editingStatus) || busy) return;
    if (await onSaveCaption(editingItem.filename, captionDraft)) setActiveFile(null);
  }, [editingItem, editingStatus, busy, onSaveCaption, captionDraft]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="图库筛选">
          {filters.map((f) => {
            const active = filter === f.id;
            const pillStyle = active
              ? { background: f.danger ? 'var(--stelaxis-danger-bg)' : 'var(--stelaxis-primary-bg)', color: f.danger ? 'var(--stelaxis-danger-fg)' : 'var(--stelaxis-primary-fg)', borderColor: 'transparent' }
              : f.danger
                ? { background: 'rgba(255,59,48,0.10)', color: 'var(--stelaxis-red)', borderColor: 'rgba(255,59,48,0.35)' }
                : { background: 'var(--stelaxis-surface-elevated)', color: 'var(--stelaxis-text-secondary)', borderColor: 'var(--stelaxis-border)' };
            return (
              <button
                key={f.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setFilter(f.id);
                  setPage(1);
                }}
                style={pillStyle}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs font-medium cursor-pointer transition whitespace-nowrap"
              >
                <span>{f.label}</span>
                <span className="tabular-nums opacity-80">{f.count}</span>
              </button>
            );
          })}
        </div>

        {totalPages > 1 ? (
          <div className="flex items-center gap-1.5 text-xs tabular-nums shrink-0">
            <Button variant="secondary" size="sm" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              <ChevronLeft className="w-3.5 h-3.5" />
            </Button>
            <span>{safePage} / {totalPages}</span>
            <Button variant="secondary" size="sm" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
              <ChevronRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        ) : null}
      </div>

      {filteredItems.length === 0 ? (
        <Card>
          <EmptyState
            title={items.length === 0 ? '暂无图片' : '当前筛选无匹配图片'}
            description={items.length === 0 ? '支持 PNG / JPG / WEBP / BMP / GIF' : '切换筛选查看全部素材'}
          />
        </Card>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {pagedItems.map((it) => {
            const bad = classify.isCorrupted(it) || Boolean(brokenThumbs[it.filename]);
            const low = classify.isLowRes(it);
            const captionStatus = classify.captionStatus(it);
            const readError = captionStatus === 'read_error';
            const previewText = formatCaptionCardPreview(it, captionStatus);
            return (
              <div key={it.filename} style={{
                  background: 'var(--stelaxis-surface-elevated)',
                  borderColor: activeFile === it.filename ? 'var(--stelaxis-accent)' : readError ? 'rgba(255,59,48,0.45)' : 'var(--stelaxis-border)',
                }}
                className="relative min-w-0 rounded-xl border text-left transition-colors hover:border-[var(--stelaxis-accent)]"
              >
                <button type="button" disabled={busy} data-filename={it.filename} data-caption-status={captionStatus}
                  aria-label={`编辑标注 ${it.filename}`} className="absolute inset-0 z-10 cursor-pointer rounded-xl focus-visible:outline-2 focus-visible:outline-[var(--stelaxis-accent)]"
                  onClick={() => { setActiveFile(it.filename); setCaptionDraft(readError ? '' : it.caption); }} />
                <div className="relative aspect-square bg-[var(--stelaxis-surface)] rounded-t-xl overflow-hidden flex items-center justify-center">
                  {bad ? (
                    <div className="flex flex-col items-center gap-1 text-[10px]" style={{ color: 'var(--stelaxis-red)' }}>
                      <AlertTriangle className="w-5 h-5" />
                      <span>异常图</span>
                    </div>
                  ) : (
                    <img
                      src={imageUrl(selected, it.filename)}
                      alt={it.filename}
                      loading="lazy"
                      onError={() => setBrokenThumbs((prev) => ({ ...prev, [it.filename]: true }))}
                      className="w-full h-full object-cover"
                    />
                  )}
                  <div className="absolute top-1.5 right-1.5 flex flex-wrap justify-end items-center gap-1">
                    {low && !bad ? <span style={pillBackingStyle} className="inline-flex rounded-full shadow-sm"><Badge tone="warning">低分</Badge></span> : null}
                    {captionStatus === 'read_error' ? <span style={pillBackingStyle} className="inline-flex rounded-full shadow-sm"><Badge tone="danger">读错</Badge></span> : null}
                    {captionStatus === 'missing' ? <span style={pillBackingStyle} className="inline-flex rounded-full shadow-sm"><Badge tone="warning">缺标注</Badge></span> : null}
                    {captionStatus === 'empty' ? <span style={pillBackingStyle} className="inline-flex rounded-full shadow-sm"><Badge tone="neutral">空标注</Badge></span> : null}
                  </div>
                </div>
                <div className="p-2 min-w-0">
                  <div className="text-xs font-medium [overflow-wrap:anywhere]">{it.filename}</div>
                  <div
                    className="mt-0.5 text-xs tabular-nums [overflow-wrap:anywhere]"
                    title={previewText}
                    style={{ color: readError ? 'var(--stelaxis-red)' : 'var(--stelaxis-text-muted)' }}
                  >
                    {previewText}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <CaptionInspectorDrawer
        selected={selected}
        item={editingItem}
        status={editingStatus}
        activeIndex={activeIndex}
        totalCount={filteredItems.length}
        isImageCorrupted={editingItem ? classify.isCorrupted(editingItem) || Boolean(brokenThumbs[editingItem.filename]) : false}
        captionDraft={captionDraft}
        busy={busy}
        imageUrl={imageUrl}
        onChangeDraft={setCaptionDraft}
        onStep={stepItem}
        onSave={handleSave}
        onClose={() => setActiveFile(null)}
      />
    </div>
  );
};
