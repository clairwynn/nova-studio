import React, { useEffect, useMemo, useState } from 'react';
import { Eye, Image, Images, LayoutGrid, Sparkles } from 'lucide-react';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Modal, Select } from '@stelaxis/ui';
import { groupSamplesByStep, type SamplePreviewItem } from './monitorTypes.js';

export interface SampleGalleryProps {
  runId: string;
  samples: readonly SamplePreviewItem[];
  canSampleNow: boolean;
  sampling: boolean;
  sampleDisabledReason?: string;
  onSampleNow: (prompt?: string) => void;
}

interface SampleFrameProps {
  item: SamplePreviewItem;
  failed: boolean;
  onError: (key: string) => void;
  className?: string;
}

const SampleFrame: React.FC<SampleFrameProps> = ({ item, failed, onError, className = 'aspect-square w-full' }) =>
  failed ? (
    <div
      data-testid={`sample-fallback-${item.step}-${item.promptIndex}`}
      style={{ background: 'var(--stelaxis-surface-hover)', color: 'var(--stelaxis-text-muted)' }}
      className={`${className} flex flex-col items-center justify-center gap-1.5 p-3 text-center rounded-xl`}
    >
      <Image className="w-5 h-5 opacity-60" />
      <span className="text-[11px] truncate max-w-full">预览不可用</span>
    </div>
  ) : (
    <img
      src={item.url}
      alt={`Step ${item.step} 样图 ${item.promptIndex + 1}`}
      loading="lazy"
      onError={() => onError(item.key)}
      className={`${className} object-cover block rounded-xl`}
    />
  );

export const SampleGallery: React.FC<SampleGalleryProps> = ({
  runId,
  samples,
  canSampleNow,
  sampling,
  sampleDisabledReason,
  onSampleNow,
}) => {
  const [failedKeys, setFailedKeys] = useState<Record<string, boolean>>({});
  const [customPrompt, setCustomPrompt] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState(false);
  const [compareKey, setCompareKey] = useState<string>('');

  useEffect(() => {
    setFailedKeys({});
    setSelectedKey(null);
    setCompareMode(false);
    setCompareKey('');
    setCustomPrompt('');
  }, [runId]);

  const groups = useMemo(() => groupSamplesByStep(samples), [samples]);
  const selectedItem = useMemo(() => samples.find((s) => s.key === selectedKey) ?? null, [samples, selectedKey]);
  const compareItem = useMemo(
    () => samples.find((s) => s.key === compareKey) ?? samples.find((s) => s.key !== selectedKey) ?? null,
    [samples, compareKey, selectedKey],
  );

  const markFailed = (key: string) => {
    setFailedKeys((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  };

  const openPreview = (item: SamplePreviewItem) => {
    setSelectedKey(item.key);
    const other = samples.find((s) => s.step !== item.step) ?? samples.find((s) => s.key !== item.key);
    setCompareKey(other?.key ?? '');
    setCompareMode(false);
  };

  const triggerPromptSample = () => {
    if (!canSampleNow || sampling) return;
    onSampleNow(customPrompt.trim() || undefined);
  };

  return (
    <Card elevated className="min-w-0" data-testid="sample-gallery">
      <CardHeader className="flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <Images className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
          <CardTitle>采样画廊</CardTitle>
          <Badge tone="neutral" className="tabular-nums">{samples.length} 张</Badge>
        </div>
        {samples.length >= 2 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="btn-open-step-compare"
            onClick={() => {
              const first = samples[0]!;
              const last = samples[samples.length - 1]!;
              setSelectedKey(first.key);
              setCompareKey(last.key !== first.key ? last.key : samples[1]!.key);
              setCompareMode(true);
            }}
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            双步对比
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <div className="flex-1 min-w-[160px]">
            <Input
              id="sample-custom-prompt"
              data-testid="sample-prompt-input"
              value={customPrompt}
              disabled={!canSampleNow || sampling}
              placeholder={canSampleNow ? '可选：自定义采样提示词' : (sampleDisabledReason || '当前不可采样')}
              onChange={(e) => setCustomPrompt(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); triggerPromptSample(); } }}
            />
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="btn-gallery-sample"
            disabled={!canSampleNow || sampling}
            title={!canSampleNow ? sampleDisabledReason : '按提示词立即生成预览图'}
            onClick={triggerPromptSample}
          >
            <Sparkles className="w-3.5 h-3.5" />
            {sampling ? '采样中...' : '按提示采样'}
          </Button>
        </div>

        {!canSampleNow && sampleDisabledReason && (
          <div className="text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }} data-testid="sample-disabled-hint">
            {sampleDisabledReason}
          </div>
        )}

        {groups.length === 0 ? (
          <EmptyState title="暂无采样预览" description="训练达到采样步或触发立即采样后将按步数归档" />
        ) : (
          <div className="space-y-3.5">
            {groups.map((group) => (
              <div key={group.step} className="space-y-2" data-testid={`sample-group-${group.step}`}>
                <div className="flex items-center justify-between gap-2">
                  <Badge tone="neutral" className="tabular-nums">Step {group.step}</Badge>
                  <span className="text-[11px] tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>
                    {group.items.length} 张
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  {group.items.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      data-testid={`sample-card-${item.step}-${item.promptIndex}`}
                      onClick={() => openPreview(item)}
                      style={{ background: 'var(--stelaxis-surface)', borderColor: 'var(--stelaxis-border)' }}
                      className="group relative rounded-xl border overflow-hidden p-1 text-left transition cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[var(--stelaxis-accent)] min-w-0"
                    >
                      <SampleFrame item={item} failed={Boolean(failedKeys[item.key])} onError={markFailed} />
                      <div className="mt-1 flex min-w-0 items-start justify-between gap-1 px-1 text-xs tabular-nums">
                        <span className="min-w-0 [overflow-wrap:anywhere]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                          #{item.promptIndex + 1} · {item.file}
                        </span>
                        <Eye className="w-3 h-3 shrink-0 opacity-60 group-hover:opacity-100" />
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <Modal
        open={Boolean(selectedItem)}
        title={compareMode ? '双步采样对比' : selectedItem ? `Step ${selectedItem.step} 采样预览` : '采样预览'}
        maxWidthClass="max-w-4xl"
        onClose={() => setSelectedKey(null)}
      >
        {selectedItem && (
          <div className="space-y-4 min-w-0" data-testid="sample-preview-modal">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Badge tone="accent" className="tabular-nums">Step {selectedItem.step}</Badge>
                <span className="min-w-0 select-text font-mono text-xs [overflow-wrap:anywhere]" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                  {selectedItem.file}
                </span>
              </div>
              {samples.length >= 2 && (
                <Button
                  type="button"
                  variant={compareMode ? 'primary' : 'secondary'}
                  size="sm"
                  data-testid="btn-toggle-compare"
                  onClick={() => setCompareMode((m) => !m)}
                >
                  <LayoutGrid className="w-3.5 h-3.5" />
                  {compareMode ? '退出对比' : '双步对比'}
                </Button>
              )}
            </div>

            {compareMode && compareItem ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 min-w-0" data-testid="sample-compare-grid">
                <div className="space-y-2 min-w-0">
                  <Select
                    aria-label="左侧对比样本"
                    value={selectedItem.key}
                    onChange={(e) => setSelectedKey(e.target.value)}
                  >
                    {samples.map((s) => (
                      <option key={s.key} value={s.key}>Step {s.step} · #{s.promptIndex + 1} ({s.file})</option>
                    ))}
                  </Select>
                  <div style={{ borderColor: 'var(--stelaxis-border)', background: 'var(--stelaxis-surface)' }} className="rounded-xl border p-2">
                    <SampleFrame
                      item={selectedItem}
                      failed={Boolean(failedKeys[selectedItem.key])}
                      onError={markFailed}
                      className="w-full max-h-[52vh] min-h-[200px]"
                    />
                  </div>
                </div>
                <div className="space-y-2 min-w-0">
                  <Select
                    aria-label="右侧对比样本"
                    value={compareItem.key}
                    onChange={(e) => setCompareKey(e.target.value)}
                  >
                    {samples.map((s) => (
                      <option key={s.key} value={s.key}>Step {s.step} · #{s.promptIndex + 1} ({s.file})</option>
                    ))}
                  </Select>
                  <div style={{ borderColor: 'var(--stelaxis-border)', background: 'var(--stelaxis-surface)' }} className="rounded-xl border p-2">
                    <SampleFrame
                      item={compareItem}
                      failed={Boolean(failedKeys[compareItem.key])}
                      onError={markFailed}
                      className="w-full max-h-[52vh] min-h-[200px]"
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ borderColor: 'var(--stelaxis-border)', background: 'var(--stelaxis-surface)' }} className="rounded-xl border p-2">
                <SampleFrame
                  item={selectedItem}
                  failed={Boolean(failedKeys[selectedItem.key])}
                  onError={markFailed}
                  className="w-full max-h-[62vh] min-h-[220px]"
                />
              </div>
            )}
          </div>
        )}
      </Modal>
    </Card>
  );
};
