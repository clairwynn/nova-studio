import React from 'react';
import { AlertTriangle, Clock, Copy, Eye, FolderOpen, Play, RefreshCw, RotateCcw } from 'lucide-react';
import { Badge, Button, EmptyState, InspectorDrawer, MetricSparkline } from '@stelaxis/ui';
import {
  formatLossMetric,
  formatStepMetric,
  formatTimestampShort,
  getCheckpointLabel,
  getRunMetrics,
  getRunStatusLabel,
  getRunStatusTone,
  toSparklinePoints,
  type RunHistoryItem,
} from './monitorTypes.js';

export interface RunHistoryDrawerProps {
  open: boolean;
  onClose: () => void;
  items: readonly RunHistoryItem[];
  selectedRunId: string | null;
  loading: boolean;
  resumingRunId: string | null;
  onRefresh: () => void;
  onSelectRun: (item: RunHistoryItem) => void;
  onReproduceRun: (item: RunHistoryItem) => void;
  onResumeRun: (item: RunHistoryItem) => void;
  onCopyPath?: (pathText: string) => void;
}

export const RunHistoryDrawer: React.FC<RunHistoryDrawerProps> = ({
  open, onClose, items, selectedRunId, loading, resumingRunId,
  onRefresh, onSelectRun, onReproduceRun, onResumeRun, onCopyPath,
}) => (
  <InspectorDrawer
    open={open}
    title="历史记录"
    subtitle={items.length > 0 ? `共 ${items.length} 条任务` : '训练记录与失败快照'}
    onClose={onClose}
  >
    <div className="space-y-3 min-w-0" data-testid="run-history-drawer">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>点击任务切换快照</span>
        <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={onRefresh}>
          <RefreshCw className="w-3.5 h-3.5" />
          {loading ? '刷新中...' : '刷新'}
        </Button>
      </div>

      {items.length === 0 ? (
        <EmptyState title="暂无训练记录" description="启动一次训练后在此查看快照或复现" />
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const { run } = item;
            const selected = run.id === selectedRunId;
            const metrics = getRunMetrics(run);
            const sparkPoints = toSparklinePoints(item.lossHistory.length > 0 ? item.lossHistory : metrics.lossHistory);
            const outputPath = item.localOutputPath || metrics.localOutputPath || '';
            const ckptLabel = getCheckpointLabel(item.latestCheckpoint);
            const stepSummary = formatStepMetric(metrics.step, metrics.totalSteps);
            const lossSummary = formatLossMetric(metrics.loss);
            const resumeBusy = resumingRunId === run.id;
            const resumeHint = item.resumeBlockedReason || item.resumeDisabledReason
              || (item.supportsResume === false
                ? '该模型不支持续训'
                : !outputPath
                  ? '该历史任务未记录专属产物目录或归属不明，禁止自动续训'
                  : !item.latestCheckpoint
                    ? '本地产物目录中未找到有效的完整模型权重文件（已排除截断/损坏、优化器/训练状态与未变更续训输入）'
                    : '');
            const isWarnBlocked = !item.canResume && /归属不明|专属产物目录|共用同一产物目录|截断|损坏|优化器|训练状态|未变更|续训输入|非模型/.test(resumeHint);

            return (
              <div
                key={run.id}
                data-testid={`history-item-${run.id}`}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                onClick={() => { onSelectRun(item); onClose(); }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectRun(item); onClose(); } }}
                style={{
                  background: selected ? 'var(--stelaxis-accent-soft)' : 'var(--stelaxis-surface)',
                  borderColor: selected ? 'var(--stelaxis-accent)' : 'var(--stelaxis-border)',
                }}
                className="rounded-xl border p-3.5 space-y-2.5 transition cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[var(--stelaxis-accent)] min-w-0"
              >
                <div className="flex items-start justify-between gap-2 min-w-0">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold [overflow-wrap:anywhere]">{run.title}</div>
                    <div className="flex items-center gap-1.5 text-[11px] mt-0.5 tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>
                      <Clock className="w-3 h-3 shrink-0" />
                      <span>{formatTimestampShort(run.startedAt)}</span>
                      <span>·</span>
                      <span>步数 {stepSummary}</span>
                      {lossSummary !== '--' && <><span>·</span><span>Loss {lossSummary}</span></>}
                    </div>
                  </div>
                  <Badge tone={getRunStatusTone(run.status)} className="shrink-0">{getRunStatusLabel(run.status)}</Badge>
                </div>

                <MetricSparkline points={sparkPoints} height={40} valueFormatter={(y) => y.toFixed(4)} emptyText="无 Loss 曲线" />

                {run.status === 'failed' && metrics.message && (
                  <div className="text-xs [overflow-wrap:anywhere]" style={{ color: 'var(--stelaxis-red)' }}>
                    {metrics.message}
                  </div>
                )}

                {outputPath && (
                  <div className="flex items-center justify-between gap-1.5 text-[11px] min-w-0" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                    <div className="flex items-center gap-1 min-w-0">
                      <FolderOpen className="w-3 h-3 shrink-0" />
                      <span className="min-w-0 select-text whitespace-pre-wrap font-mono [overflow-wrap:anywhere]" title={outputPath}>{outputPath}</span>
                    </div>
                    {onCopyPath && (
                      <Button type="button" variant="ghost" size="sm" aria-label="复制产物路径"
                        onClick={(e) => { e.stopPropagation(); onCopyPath(outputPath); }}>
                        <Copy className="w-3 h-3" />
                      </Button>
                    )}
                  </div>
                )}

                {!outputPath && metrics.driveOutputPath && run.status === 'completed' && (
                  <div className="flex items-center justify-between gap-1.5 text-[11px] min-w-0" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                    <div className="flex items-center gap-1 min-w-0">
                      <FolderOpen className="w-3 h-3 shrink-0" />
                      <span className="shrink-0">Drive 副本</span>
                      <span className="min-w-0 select-text whitespace-pre-wrap font-mono [overflow-wrap:anywhere]" title={metrics.driveOutputPath}>{metrics.driveOutputPath}</span>
                    </div>
                    {onCopyPath && (
                      <Button type="button" variant="ghost" size="sm" aria-label="复制 Drive 路径"
                        onClick={(e) => { e.stopPropagation(); onCopyPath(metrics.driveOutputPath!); }}>
                        <Copy className="w-3 h-3" />
                      </Button>
                    )}
                  </div>
                )}

                {item.canResume && ckptLabel && (
                  <div
                    data-testid={`history-checkpoint-${run.id}`}
                    className="flex items-center gap-1.5 text-[11px] min-w-0"
                    style={{ color: 'var(--stelaxis-green)' }}
                  >
                    <span className="shrink-0">最新模型权重</span>
                    <span className="min-w-0 select-text whitespace-pre-wrap font-mono [overflow-wrap:anywhere]" title={ckptLabel}>{ckptLabel}</span>
                    {typeof item.latestCheckpoint === 'object' && item.latestCheckpoint?.step !== undefined && (
                      <Badge tone="neutral" className="shrink-0 tabular-nums">step {item.latestCheckpoint.step}</Badge>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <Button type="button" variant="ghost" size="sm" onClick={(e) => { e.stopPropagation(); onSelectRun(item); onClose(); }}>
                    <Eye className="w-3 h-3" />查看快照
                  </Button>
                  <Button type="button" variant="secondary" size="sm" data-testid={`history-reproduce-${run.id}`}
                    onClick={(e) => { e.stopPropagation(); onReproduceRun(item); }}>
                    <RotateCcw className="w-3 h-3" />复现参数
                  </Button>
                  <Button type="button" variant="primary" size="sm" data-testid={`history-resume-${run.id}`}
                    disabled={!item.canResume || resumeBusy}
                    title={!item.canResume ? resumeHint : (ckptLabel || '从最新权重续训')}
                    onClick={(e) => { e.stopPropagation(); onResumeRun(item); }}>
                    <Play className="w-3 h-3" />{resumeBusy ? '加载中...' : '从最新权重续训'}
                  </Button>
                </div>

                {!item.canResume && resumeHint && (
                  <div
                    data-testid={`history-resume-blocked-${run.id}`}
                    className="flex items-start gap-1.5 text-[11px] leading-snug break-words"
                    style={{ color: isWarnBlocked ? 'var(--stelaxis-amber)' : 'var(--stelaxis-text-muted)' }}
                  >
                    {isWarnBlocked && <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
                    <span>{resumeHint}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  </InspectorDrawer>
);
