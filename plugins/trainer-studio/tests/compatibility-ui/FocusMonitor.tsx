import React, { useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronRight,
  ExternalLink, Pause, Play, RotateCcw, Shield, Sparkles, Square, Terminal, XCircle,
} from 'lucide-react';
import type { CloudDownloadProgress, PluginClientHost, RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, MetricSparkline, Modal, ProgressBar, StatusDot, TerminalLog } from '@stelaxis/ui';
import type { PreflightActionHint } from '../../src/preflightTypes.js';
import { DeliveryCompleteCard } from './DeliveryCompleteCard.js';
import { getTrainingDiagnostic, hasDeliveryRetry, readDiagnosticPatch } from './diagnosticUi.js';
import { TrainingDiagnosticCard } from './TrainingDiagnosticCard.js';
import {
  formatDownloadBannerFromMetrics, formatLossMetric, formatSpeedMetric, formatStepMetric, formatVramMetric,
  getRunMetrics, getRunStatusLabel, getRunStatusTone, isActiveTrainStatus,
  isProtectedRunSession, resolvePipelineStages, resolveRunGpuVramGb, toSparklinePoints,
  type RunDeliveryState, type SamplePreviewItem,
} from './monitorTypes.js';
import { hasPreflightOrSmokeFailure, PreflightDownloadBanner } from './PreflightDownloadBanner.js';
import { SampleGallery } from './SampleGallery.js';

export interface FocusMonitorProps {
  host: PluginClientHost; pluginId?: string; run: RunRecord; logs: RunEventRecord[]; samples: readonly SamplePreviewItem[];
  latestCheckpoint?: string | null; deliveredLoraFiles?: readonly string[]; liveDownloadProgress?: CloudDownloadProgress | null;
  hasComfyUi?: boolean; hasComputeProvider?: boolean;
  diagnosticFix?: { apply: () => Promise<void>; busy: boolean; error: string | null };
  canSampleNow: boolean; sampleDisabledReason?: string; canGracefulStop: boolean; gracefulStopDisabledReason?: string;
  canResume: boolean; resumeDisabledReason?: string;
  sampling: boolean; gracefulStopping: boolean; cancelling: boolean; confirmingDrive: boolean; resuming: boolean;
  onSampleNow: (prompt?: string) => void; onGracefulStop: () => Promise<boolean>;
  onCancel: (stopSession: boolean) => Promise<boolean>; onConfirmDrive: () => void;
  onReproduceRun: () => void; onResumeRun: () => void;
  onApplyPreflightFix?: (action: PreflightActionHint) => void; onNavigate?: (path: string) => void;
  onDeliveryUpdated?: (run?: RunRecord, deliveryState?: RunDeliveryState) => void;
}

const AMBER_BTN = { background: 'rgba(255,149,0,0.14)', color: 'var(--stelaxis-amber)', borderColor: 'rgba(255,149,0,0.34)' };
const AUTH_BOX = { background: 'rgba(255,149,0,0.10)', border: '1px solid rgba(255,149,0,0.30)' };
const SHIELD_BOX = { background: 'rgba(0,122,255,0.08)', borderColor: 'rgba(0,122,255,0.28)' };
const FAIL_BOX = { background: 'rgba(255,59,48,0.08)', borderColor: 'rgba(255,59,48,0.28)' };
const CAPSULE = { background: 'var(--stelaxis-surface-elevated)', borderColor: 'var(--stelaxis-border)' };

export const FocusMonitor: React.FC<FocusMonitorProps> = ({
  host, pluginId, run, logs, samples, latestCheckpoint, deliveredLoraFiles, liveDownloadProgress, hasComfyUi, hasComputeProvider, diagnosticFix,
  canSampleNow, sampleDisabledReason, canGracefulStop, gracefulStopDisabledReason,
  canResume, resumeDisabledReason, sampling, gracefulStopping, cancelling, confirmingDrive, resuming,
  onSampleNow, onGracefulStop, onCancel, onConfirmDrive, onReproduceRun, onResumeRun,
  onApplyPreflightFix, onNavigate, onDeliveryUpdated,
}) => {
  const [logExpanded, setLogExpanded] = useState(false), [logModalOpen, setLogModalOpen] = useState(false);
  const [gracefulModalOpen, setGracefulModalOpen] = useState(false), [forceStopModalOpen, setForceStopModalOpen] = useState(false);
  const stopPendingRef = useRef(false);
  const metrics = getRunMetrics(run), isRunning = isActiveTrainStatus(run.status);
  const showAuthBanner = run.status === 'awaiting_auth' && Boolean(metrics.authUrl);
  const stages = useMemo(() => {
    const base = resolvePipelineStages(run);
    if (run.status !== 'failed' || !run.session || !metrics.smokeSummary || metrics.smokeSummary.ok) return base;
    if (base[3]?.state === 'error' || base[4]?.state === 'error' || base[5]?.state === 'error') return base;
    return base.map((s, i) => ({ ...s, state: i < 3 ? 'completed' : i === 3 ? 'error' : 'pending' }));
  }, [metrics.smokeSummary, run]);
  const protection = useMemo(() => isProtectedRunSession(run), [run]);
  const sparkPoints = useMemo(() => toSparklinePoints(metrics.lossHistory), [metrics.lossHistory]);
  const downloadBanner = useMemo(() => formatDownloadBannerFromMetrics(run, liveDownloadProgress), [run, liveDownloadProgress]);
  const preflightFailed = hasPreflightOrSmokeFailure(run);
  const retryDelivery = hasDeliveryRetry(run);
  const diagnostic = getTrainingDiagnostic(run);
  const canFixDiagnostic = diagnosticFix && run.status === 'failed' && diagnostic?.action !== 'retry_delivery' && Boolean(readDiagnosticPatch(diagnostic?.autoFixPatch));
  const navigate = onNavigate ?? host.navigate;
  const diagnosticManualAction = (() => {
    if (diagnostic?.action === 'model_sources') return { label: '检查模型凭证', invoke: () => navigate('/settings') };
    if (diagnostic?.action === 'storage') return { label: '检查存储设置', invoke: () => navigate('/settings') };
    if (diagnostic?.action === 'compute') return hasComputeProvider
      ? { label: '查看算力', invoke: () => navigate('/p/' + encodeURIComponent(run.providerId)) }
      : { label: '查看算力插件', invoke: () => navigate('/plugins') };
    return { label: '查看日志', invoke: () => setLogModalOpen(true) };
  })();
  const oomActive = Boolean(metrics.oomDetected || (metrics.smokeSummary && !metrics.smokeSummary.ok && metrics.smokeSummary.oomDetected));
  const dupDownloadMsg = run.status !== 'failed' && Boolean(downloadBanner && downloadBanner.stage !== 'idle' && downloadBanner.stage !== 'skipped' && metrics.message?.trim() === downloadBanner.summaryText.trim());
  const stepText = formatStepMetric(metrics.step, metrics.totalSteps), lossText = formatLossMetric(metrics.loss);
  const speed = formatSpeedMetric(metrics.speedText, metrics.step, metrics.totalSteps), vramText = formatVramMetric(metrics.vramUsedGb, resolveRunGpuVramGb(run));
  const busyStop = cancelling || run.status === 'cancelling', busyGraceful = gracefulStopping || Boolean(metrics.gracefulStopRequested) || run.status === 'finishing';
  const dotTone = run.status === 'completed' ? 'active' : run.status === 'failed' ? 'error' : isRunning ? 'warning' : 'idle';
  const confirmStop = async (perform: () => Promise<boolean>, close: () => void) => {
    if (stopPendingRef.current) return;
    stopPendingRef.current = true;
    try { if (await perform()) close(); } finally { stopPendingRef.current = false; }
  };

  return (
    <div className="space-y-4 min-w-0" data-testid="focus-monitor" data-run-id={run.id}>
      <Card elevated className="min-w-0">
        <CardHeader className="flex-wrap">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <StatusDot tone={dotTone} pulse={isRunning} />
            <CardTitle className="[overflow-wrap:anywhere]">{run.title}</CardTitle>
            <Badge tone={getRunStatusTone(run.status)} data-testid="monitor-status-badge">{getRunStatusLabel(run.status)}</Badge>
            {run.session?.name && <Badge tone="neutral" className="[overflow-wrap:anywhere]">{run.session.name}</Badge>}
            {protection.isG4 && <Badge tone="accent"><Shield className="w-3 h-3" />G4 受保护</Badge>}
            {protection.isReused && !protection.isG4 && <Badge tone="neutral">复用卡</Badge>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isRunning ? (
              <>
                <Button type="button" variant="secondary" size="sm" data-testid="btn-sample-now"
                  disabled={!canSampleNow || sampling || busyStop || busyGraceful}
                  title={!canSampleNow ? sampleDisabledReason : '立即生成当前步预览样图'} onClick={() => onSampleNow()}>
                  <Sparkles className="w-3.5 h-3.5" />{sampling ? '采样中...' : '立即采样'}
                </Button>
                <Button type="button" variant="secondary" size="sm" style={AMBER_BTN} data-testid="btn-graceful-stop"
                  disabled={!canGracefulStop || busyGraceful || busyStop}
                  aria-label="优雅早停（保存当前权重）" title={!canGracefulStop ? gracefulStopDisabledReason : '发送优雅早停指令，等待进程落盘并核验当前步权重'} onClick={() => setGracefulModalOpen(true)}>
                  <Pause className="w-3.5 h-3.5" />{busyGraceful ? '早停中…' : '保存后早停'}
                </Button>
                <Button type="button" variant="danger" size="sm" data-testid="btn-force-stop" disabled={busyStop || gracefulStopping} onClick={() => setForceStopModalOpen(true)}>
                  <Square className="w-3 h-3" />{busyStop ? '停止中...' : '强制停止'}
                </Button>
              </>
            ) : (
              <details open={retryDelivery ? undefined : true} className="space-y-2">
                <summary className="cursor-pointer text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>训练操作</summary>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="secondary" size="sm" data-testid="btn-monitor-reproduce" title="复制参数到向导，确认启动后才申请算力" onClick={onReproduceRun}><RotateCcw className="w-3.5 h-3.5" />新建同配置</Button>
                  <Button type="button" variant={retryDelivery || diagnostic ? 'secondary' : 'primary'} size="sm" data-testid="btn-monitor-resume" disabled={!canResume || resuming}
                    title={!canResume ? resumeDisabledReason : '载入最新有效权重和参数，确认启动后才继续训练'} onClick={onResumeRun}><Play className="w-3.5 h-3.5" />{resuming ? '加载中…' : '从权重续训'}</Button>
                </div>
              </details>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          <div data-testid="pipeline-stage-bar">
            <ol className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3 xl:grid-cols-6">
              {stages.map((stage, idx) => {
                const isDone = stage.state === 'completed', isAct = stage.state === 'active', isErr = stage.state === 'error';
                const bg = isDone ? 'var(--stelaxis-green-soft)' : isErr ? 'var(--stelaxis-red-soft)' : isAct ? 'var(--stelaxis-accent-soft)' : 'var(--stelaxis-surface-hover)';
                const fg = isDone ? 'var(--stelaxis-green)' : isErr ? 'var(--stelaxis-red)' : isAct ? 'var(--stelaxis-accent)' : 'var(--stelaxis-text-muted)';
                return (
                    <li key={stage.id} className="flex min-w-0 items-center gap-1.5" data-testid={`pipeline-stage-${stage.id}`} data-state={stage.state}>
                      <span style={{ background: bg, color: fg }} className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums">
                        {isDone ? <Check className="w-3 h-3" /> : isErr ? <XCircle className="w-3 h-3" /> : idx + 1}
                      </span>
                      <span className="text-xs font-medium [overflow-wrap:anywhere]" style={{ color: isErr ? 'var(--stelaxis-red)' : isAct || isDone ? 'var(--stelaxis-text)' : 'var(--stelaxis-text-muted)' }}>{stage.label}</span>
                    </li>

                );
              })}
            </ol>
          </div>

          <PreflightDownloadBanner host={host} run={run} liveDownloadProgress={liveDownloadProgress} bannerState={downloadBanner} onApplyPreflightFix={onApplyPreflightFix} onNavigate={onNavigate} onFallbackWizard={onReproduceRun} />

          {diagnostic && (
            <TrainingDiagnosticCard
              diagnostic={diagnostic} terminal={run.status === 'failed'}
              sessionPreserved={metrics.autoStopped === false && Boolean(run.session && run.session.status !== 'stopped')}
              busy={Boolean(diagnosticFix?.busy)} error={diagnosticFix?.error}
              onApply={canFixDiagnostic ? () => void diagnosticFix?.apply() : undefined}
              manualAction={diagnosticManualAction}
            />
          )}
          {!diagnostic && !preflightFailed && !dupDownloadMsg && metrics.message && (run.status === 'failed' ? (
            <div style={FAIL_BOX} className="rounded-xl border px-3.5 py-2.5 flex items-start gap-2 text-xs min-w-0" data-testid="run-failure-banner">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--stelaxis-red)' }} />
              <div className="space-y-1 min-w-0 flex-1">
                <div className="font-medium break-words" style={{ color: 'var(--stelaxis-red)' }}>{metrics.message}</div>
                {metrics.autoStopped === false && run.session?.status !== 'stopped' && (run.session || /保留云卡|未自动释放|未释放/.test(metrics.message)) && (
                  <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--stelaxis-text-secondary)' }} data-testid="failure-card-preserved-badge">
                    <Shield className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
                    <span>云卡已保留，未自动释放。{run.session?.status === 'running' ? '会话仍可能计费。' : '请在算力页查看当前状态。'}</span>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="text-xs break-words" style={{ color: 'var(--stelaxis-text-secondary)' }} title={metrics.message}>{metrics.message}</div>
          ))}
          {showAuthBanner && (
            <div style={AUTH_BOX} className="rounded-xl p-4 flex flex-wrap items-center justify-between gap-3" data-testid="drive-auth-banner">
              <div className="text-xs space-y-1 min-w-0">
                <div className="font-semibold">需要完成 Google Drive 浏览器授权</div>
                <div style={{ color: 'var(--stelaxis-text-secondary)' }}>请使用同一账号（{metrics.authAccountEmail || '当前 Colab 账号'}）打开授权页完成后点击确认。</div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="secondary" size="sm" onClick={() => void host.openExternal(metrics.authUrl!)}><ExternalLink className="w-3.5 h-3.5" />打开授权链接</Button>
                <Button type="button" variant="primary" size="sm" disabled={confirmingDrive} onClick={onConfirmDrive}><CheckCircle2 className="w-3.5 h-3.5" />{confirmingDrive ? '确认中...' : '确认授权'}</Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 min-w-0" data-testid="focus-metric-capsules">
        <div style={CAPSULE} className="rounded-2xl border p-4 space-y-2 min-w-0">
          <div className="text-xs font-medium" style={{ color: 'var(--stelaxis-text-secondary)' }}>步数</div>
          <div className="text-xl font-semibold tracking-tight tabular-nums truncate" data-testid="metric-step">{stepText}</div>
          {typeof metrics.totalSteps === 'number' && metrics.totalSteps > 0 && <ProgressBar value={metrics.step ?? 0} max={metrics.totalSteps} />}
        </div>
        <div style={CAPSULE} className="rounded-2xl border p-4 space-y-1.5 min-w-0">
          <div className="text-xs font-medium" style={{ color: 'var(--stelaxis-text-secondary)' }}>Loss</div>
          <div className="text-xl font-semibold tracking-tight tabular-nums truncate" data-testid="metric-loss">{lossText}</div>
          <div className="text-xs tabular-nums [overflow-wrap:anywhere]" style={{ color: 'var(--stelaxis-text-muted)' }}>{typeof metrics.lr === 'number' && Number.isFinite(metrics.lr) ? `LR ${metrics.lr.toExponential(1)}` : latestCheckpoint ? `检查点 ${latestCheckpoint}` : '实时遥测'}</div>
        </div>
        <div style={CAPSULE} className="rounded-2xl border p-4 space-y-1.5 min-w-0">
          <div className="text-xs font-medium" style={{ color: 'var(--stelaxis-text-secondary)' }}>速度</div>
          <div className="text-xl font-semibold tracking-tight tabular-nums truncate" data-testid="metric-speed">{speed.primary}</div>
          <div className="text-[11px] truncate tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>{speed.etaText || '等待速率采样'}</div>
        </div>
        <div style={CAPSULE} className="rounded-2xl border p-4 space-y-1.5 min-w-0">
          <div className="flex items-center justify-between gap-1"><span className="text-xs font-medium" style={{ color: 'var(--stelaxis-text-secondary)' }}>显存</span>{oomActive && <Badge tone="danger">OOM</Badge>}</div>
          <div className="text-xl font-semibold tracking-tight tabular-nums truncate" data-testid="metric-vram">{vramText}</div>
          <div className="text-[11px] truncate tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>{String(run.session?.hardware ?? run.config?.hardware ?? 'GPU')}</div>
        </div>
      </div>

      <DeliveryCompleteCard
        host={host} pluginId={pluginId} run={run} samples={samples}
        latestCheckpoint={latestCheckpoint} deliveredLoraFiles={deliveredLoraFiles}
        hasComfyUi={hasComfyUi} onReproduceRun={onReproduceRun} showReproduceAction={false}
        onNavigate={onNavigate} onDeliveryUpdated={onDeliveryUpdated}
      />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start min-w-0">
        <div className="lg:col-span-7 space-y-4 min-w-0">
          <Card elevated className="min-w-0" data-testid="loss-sparkline-card">
            <CardHeader className="flex-wrap">
              <div className="flex items-center gap-2 min-w-0"><Activity className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} /><CardTitle>Loss 曲线</CardTitle><Badge tone="neutral" className="tabular-nums">{sparkPoints.length} 点</Badge></div>
              {lossText !== '--' && <Badge tone="accent" className="tabular-nums">{lossText}</Badge>}
            </CardHeader>
            <CardContent><MetricSparkline points={sparkPoints} height={140} valueFormatter={(y) => y.toFixed(4)} emptyText="等待训练步数与 Loss 数据" /></CardContent>
          </Card>
          <SampleGallery runId={run.id} samples={samples} canSampleNow={canSampleNow && !busyStop && !busyGraceful} sampling={sampling} sampleDisabledReason={sampleDisabledReason} onSampleNow={onSampleNow} />
        </div>
        <div className="lg:col-span-5 min-w-0">
          <Card elevated className="min-w-0" data-testid="terminal-log-card">
            <CardHeader className="flex-wrap">
              <div className="flex items-center gap-2 min-w-0"><Terminal className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} /><CardTitle>终端日志</CardTitle><Badge tone="neutral" className="tabular-nums">{logs.length}</Badge></div>
              <div className="flex items-center gap-1.5">
                <Button type="button" variant="ghost" size="sm" data-testid="btn-toggle-log" onClick={() => setLogExpanded((v) => !v)}>{logExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}{logExpanded ? '收起' : '展开'}</Button>
                <Button type="button" variant="secondary" size="sm" data-testid="btn-fullscreen-log" onClick={() => setLogModalOpen(true)}>大窗</Button>
              </div>
            </CardHeader>
            <CardContent><TerminalLog lines={logs} maxHeightClass={logExpanded ? 'max-h-[560px]' : 'max-h-[196px]'} /></CardContent>
          </Card>
        </div>
      </div>

      <Modal open={logModalOpen} title={`终端日志 · ${run.title}`} maxWidthClass="max-w-5xl" onClose={() => setLogModalOpen(false)}>
        <TerminalLog lines={logs} maxHeightClass="max-h-[70vh]" />
      </Modal>
      <Modal dangerous open={gracefulModalOpen && isRunning} title="确认早停" closeDisabled={gracefulStopping} onClose={() => { if (!stopPendingRef.current) setGracefulModalOpen(false); }}>
        <div className="space-y-4 text-xs" data-testid="modal-graceful-stop">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--stelaxis-amber)' }} />
            <div className="space-y-1.5">
              <div className="font-medium text-[13px]">发送优雅早停指令，等待落盘并核验当前步权重</div>
              <p style={{ color: 'var(--stelaxis-text-secondary)' }}>系统将先向远端进程发送早停指令，仅在进程自行退出且核验当前步完整有效模型权重（排除截断/损坏文件、优化器/训练状态与未变更续训输入）真实回传或 Drive 最终落盘刷新通过后才标记完成；超时强退、未落盘、截断损坏、仅非模型文件或刷新/回传失败将标记失败并强制保留云卡，绝不自动释放。</p>
            </div>
          </div>
          {protection.protected && (
            <div style={SHIELD_BOX} className="rounded-xl border px-3 py-2.5 flex items-center gap-2">
              <Shield className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
              <span>{protection.isG4 ? 'G4 / RTX PRO 6000 实例受保护，完训后保留云卡。' : '当前为复用云卡会话，完训后保留云卡。'}</span>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" data-stelaxis-cancel disabled={gracefulStopping} onClick={() => { if (!stopPendingRef.current) setGracefulModalOpen(false); }}>取消</Button>
            <Button type="button" variant="secondary" style={AMBER_BTN} data-testid="btn-confirm-graceful-stop" data-stelaxis-confirm disabled={gracefulStopping} onClick={() => void confirmStop(onGracefulStop, () => setGracefulModalOpen(false))}>{gracefulStopping ? '发送中...' : '发送早停指令'}</Button>
          </div>
        </div>
      </Modal>
      <Modal dangerous open={forceStopModalOpen && isRunning} title="确认强停" closeDisabled={cancelling} onClose={() => { if (!stopPendingRef.current) setForceStopModalOpen(false); }}>
        <div className="space-y-4 text-xs" data-testid="modal-force-stop">
          <p style={{ color: 'var(--stelaxis-text-secondary)' }}>强制停止会立即终止训练进程，未保存的进度会丢失。{!protection.protected && '可选择是否同时释放云卡。'}</p>
          {protection.protected && (
            <div style={SHIELD_BOX} className="rounded-xl border px-3 py-2.5 flex items-start gap-2" data-testid="force-stop-protection-note"><Shield className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--stelaxis-accent)' }} /><span>{protection.isG4 ? 'G4 / RTX PRO 6000 会话会保留，可能继续计费。' : '这张云卡来自复用会话，停训后会保留，可能继续计费。'}</span></div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="secondary" data-stelaxis-cancel disabled={cancelling} onClick={() => { if (!stopPendingRef.current) setForceStopModalOpen(false); }}>取消</Button>
            <Button type="button" variant="secondary" data-testid="btn-confirm-stop-keep" data-stelaxis-confirm disabled={cancelling} onClick={() => void confirmStop(() => onCancel(false), () => setForceStopModalOpen(false))}>仅停训练（留卡）</Button>
            <Button type="button" variant="danger" data-testid="btn-confirm-stop-release" data-stelaxis-confirm disabled={cancelling || protection.protected} title={protection.protected ? '保留当前云端会话' : undefined} onClick={() => { if (!protection.protected) void confirmStop(() => onCancel(true), () => setForceStopModalOpen(false)); }}>{cancelling ? '停止中...' : '停训并释放云卡'}</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
};
