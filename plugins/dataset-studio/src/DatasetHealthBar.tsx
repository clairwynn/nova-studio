import React from 'react';
import { Badge, InfoTooltip } from '@stelaxis/ui';

export type AspectBucketLabel = '1:1' | '3:4' | '4:3' | '16:9' | '9:16' | 'other';

export interface AspectBucketEntry {
  label: AspectBucketLabel;
  count: number;
}

export interface DatasetHealthReport {
  totalImages: number;
  captionedCount: number;
  missingCaptionFiles: string[];
  emptyCaptionFiles?: string[];
  captionReadErrorFiles?: string[];
  corruptedFiles: string[];
  smallImageFiles: string[];
  aspectBuckets: AspectBucketEntry[];
  duplicateGroups: string[][];
  readyForTraining: boolean;
  captionCoverage?: number;
  truncatedByDepth?: boolean;
  analyzedAt?: number;
  undoAvailable?: boolean;
}

interface DatasetHealthBarProps {
  health: DatasetHealthReport | null;
  loading: boolean;
}

const capsuleStyle: React.CSSProperties = {
  background: 'var(--stelaxis-surface-elevated)',
  borderColor: 'var(--stelaxis-border)',
};

export const DatasetHealthBar: React.FC<DatasetHealthBarProps> = ({ health, loading }) => {
  if (loading && !health) {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        {['图数', '标注覆盖率', '主分辨率分桶', '异常告警'].map((label) => (
          <div key={label} style={capsuleStyle} className="rounded-xl border px-3 py-2 min-w-0">
            <div className="text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>
              {label}
            </div>
            <div className="text-sm font-semibold mt-0.5 tabular-nums">—</div>
          </div>
        ))}
      </div>
    );
  }
  if (!health) return null;

  const coveragePct =
    health.totalImages > 0 ? Math.round((health.captionedCount / health.totalImages) * 100) : 0;
  const coverageTone =
    health.totalImages === 0 ? 'neutral' : coveragePct === 100 ? 'success' : coveragePct > 0 ? 'warning' : 'danger';

  const topBucket = health.aspectBuckets[0] ?? null;
  const bucketDetail =
    health.aspectBuckets.length > 0
      ? health.aspectBuckets.map((b) => `${b.label}: ${b.count}`).join(' / ')
      : '暂无有效分辨率数据';

  const corruptCount = health.corruptedFiles.length;
  const captionReadErrorCount = health.captionReadErrorFiles?.length ?? 0;
  const smallCount = health.smallImageFiles.length;
  const dupGroupCount = health.duplicateGroups.length;
  const truncatedFlag = Boolean(health.truncatedByDepth);
  const issueCount = corruptCount + captionReadErrorCount + smallCount + dupGroupCount + (truncatedFlag ? 1 : 0);
  const alertTone = corruptCount > 0 || captionReadErrorCount > 0 ? 'danger' : issueCount > 0 ? 'warning' : 'success';
  const alertParts: string[] = [];
  if (corruptCount > 0) alertParts.push(`异常图 ${corruptCount}`);
  if (captionReadErrorCount > 0) alertParts.push(`标注读错 ${captionReadErrorCount}`);
  if (smallCount > 0) alertParts.push(`低分辨率 ${smallCount}`);
  if (dupGroupCount > 0) alertParts.push(`重复组 ${dupGroupCount}`);
  if (truncatedFlag) alertParts.push('存在超深目录截断');
  const alertTooltip = alertParts.length > 0 ? alertParts.join(' · ') : '全部图片正常，可用于训练';
  const alertBadgeText =
    corruptCount > 0 && captionReadErrorCount > 0
      ? `损坏 ${corruptCount} · 读错 ${captionReadErrorCount}`
      : corruptCount > 0
        ? `损坏 ${corruptCount}`
        : captionReadErrorCount > 0
          ? `读错 ${captionReadErrorCount}`
          : issueCount > 0
            ? '需关注'
            : '正常';
  const emptyCount = health.emptyCaptionFiles?.length ?? 0;
  const missingOnlyCount = Math.max(0, health.missingCaptionFiles.length - emptyCount);
  const coverageParts = [`已标注 ${health.captionedCount} / ${health.totalImages}`];
  if (missingOnlyCount > 0) coverageParts.push(`缺标注 ${missingOnlyCount}`);
  if (emptyCount > 0) coverageParts.push(`空标注 ${emptyCount}`);
  if (captionReadErrorCount > 0) coverageParts.push(`标注读错 ${captionReadErrorCount}`);
  const coverageTip = coverageParts.join('，');

  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5" data-testid="dataset-health-bar">
      <div style={capsuleStyle} className="rounded-xl border px-3 py-2 min-w-0">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[11px] truncate" style={{ color: 'var(--stelaxis-text-muted)' }}>
            图数
          </span>
          <Badge tone={health.readyForTraining ? 'success' : 'neutral'}>
            {health.readyForTraining ? '就绪' : '待整理'}
          </Badge>
        </div>
        <div className="text-[15px] font-semibold mt-0.5 tabular-nums">{health.totalImages}</div>
      </div>

      <div style={capsuleStyle} className="rounded-xl border px-3 py-2 min-w-0">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[11px] truncate" style={{ color: 'var(--stelaxis-text-muted)' }}>
            标注覆盖率
          </span>
          <InfoTooltip side="bottom" label="标注覆盖率说明" content={coverageTip} />
        </div>
        <div className="flex items-center gap-1.5 mt-0.5">
          <span className="text-[15px] font-semibold tabular-nums">{coveragePct}%</span>
          <Badge tone={coverageTone}>
            {health.captionedCount}/{health.totalImages}
          </Badge>
        </div>
      </div>

      <div style={capsuleStyle} className="rounded-xl border px-3 py-2 min-w-0">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[11px] truncate" style={{ color: 'var(--stelaxis-text-muted)' }}>
            主分辨率分桶
          </span>
          <InfoTooltip side="bottom" label="分辨率分桶分布" content={bucketDetail} />
        </div>
        <div className="text-[15px] font-semibold mt-0.5 truncate tabular-nums">
          {topBucket ? `${topBucket.label} · ${topBucket.count}` : '—'}
        </div>
      </div>

      <div style={capsuleStyle} className="rounded-xl border px-3 py-2 min-w-0">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[11px] truncate" style={{ color: 'var(--stelaxis-text-muted)' }}>
            异常告警
          </span>
          <InfoTooltip side="bottom" label="异常明细" content={alertTooltip} />
        </div>
        <div className="flex items-center gap-1.5 mt-0.5">
          <span className="text-[15px] font-semibold tabular-nums">{issueCount}</span>
          <Badge tone={alertTone}>{alertBadgeText}</Badge>
        </div>
      </div>
    </div>
  );
};
