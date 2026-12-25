import React, { useMemo, useState } from 'react';
import {
  Activity, AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronRight, Copy,
  ExternalLink, FolderOpen, Pause, Play, RotateCcw, Shield, Sparkles, Square, Terminal, XCircle,
} from 'lucide-react';
import type { CloudDownloadProgress, PluginClientHost, RunEventRecord, RunRecord } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, MetricSparkline, Modal, ProgressBar, StatusDot, TerminalLog } from '@nova/ui';
import type { PreflightActionHint } from '../preflightTypes.js';
import {
  formatDownloadBannerFromMetrics, formatLossMetric, formatSpeedMetric, formatStepMetric, formatVramMetric,
  getRunMetrics, getRunStatusLabel, getRunStatusTone, isActiveTrainStatus,
  isProtectedRunSession, resolvePipelineStages, resolveRunGpuVramGb, toSparklinePoints,
  type SamplePreviewItem,
} from './monitorTypes.js';
import { hasPreflightOrSmokeFailure, PreflightDownloadBanner } from './PreflightDownloadBanner.js';
import { SampleGallery } from './SampleGallery.js';

export interface FocusMonitorProps {
  host: PluginClientHost; run: RunRecord; logs: RunEventRecord[]; samples: readonly SamplePreviewItem[];
  latestCheckpoint?: string | null; deliveredLoraFiles?: readonly string[]; liveDownloadProgress?: CloudDownloadProgress | null;
  canSampleNow: boolean; sampleDisabledReason?: string; canGracefulStop: boolean; gracefulStopDisabledReason?: string;
  canResume: boolean; resumeDisabledReason?: string;
  sampling: boolean; gracefulStopping: boolean; cancelling: boolean; confirmingDrive: boolean; resuming: boolean;
  onSampleNow: (prompt?: string) => void; onGracefulStop: () => Promise<boolean>;
  onCancel: (stopSession: boolean) => Promise<boolean>; onConfirmDrive: () => void;
  onReproduceRun: () => void; onResumeRun: () => void;
  onApplyPreflightFix?: (action: PreflightActionHint) => void; onNavigate?: (path: string) => void;
}

const AMBER_BTN = { background: 'rgba(255,149,0,0.14)', color: 'var(--nova-amber)', borderColor: 'rgba(255,149,0,0.34)' };
const AUTH_BOX = { background: 'rgba(255,149,0,0.10)', border: '1px solid rgba(255,149,0,0.30)' };
const SHIELD_BOX = { background: 'rgba(0,122,255,0.08)', borderColor: 'rgba(0,122,255,0.28)' };
const FAIL_BOX = { background: 'rgba(255,59,48,0.08)', borderColor: 'rgba(255,59,48,0.28)' };
const CAPSULE = { background: 'var(--nova-surface-elevated)', borderColor: 'var(--nova-border)' };

export const FocusMonitor: React.FC<FocusMonitorProps> = ({
  host, run, logs, samples, latestCheckpoint, deliveredLoraFiles, liveDownloadProgress,
  canSampleNow, sampleDisabledReason, canGracefulStop, gracefulStopDisabledReason,
  canResume, resumeDisabledReason, sampling, gracefulStopping, cancelling, confirmingDrive, resuming,
  onSampleNow, onGracefulStop, onCancel, onConfirmDrive, onReproduceRun, onResumeRun,
  onApplyPreflightFix, onNavigate,
}) => {
  const [logExpanded, setLogExpanded] = useState(false), [logModalOpen, setLogModalOpen] = useState(false);
  const [gracefulModalOpen, setGracefulModalOpen] = useState(false), [forceStopModalOpen, setForceStopModalOpen] = useState(false);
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
  const oomActive = Boolean(metrics.oomDetected || (metrics.smokeSummary && !metrics.smokeSummary.ok && metrics.smokeSummary.oomDetected));
  const dupDownloadMsg = run.status !== 'failed' && Boolean(downloadBanner && downloadBanner.stage !== 'idle' && downloadBanner.stage !== 'skipped' && metrics.message?.trim() === downloadBanner.summaryText.trim());
  const stepText = formatStepMetric(metrics.step, metrics.totalSteps), lossText = formatLossMetric(metrics.loss);
  const speed = formatSpeedMetric(metrics.speedText, metrics.step, metrics.totalSteps), vramText = formatVramMetric(metrics.vramUsedGb, resolveRunGpuVramGb(run));
  const busyStop = cancelling || run.status === 'cancelling', busyGraceful = gracefulStopping || Boolean(metrics.gracefulStopRequested) || run.status === 'finishing';
  const dotTone = run.status === 'completed' ? 'active' : run.status === 'failed' ? 'error' : isRunning ? 'warning' : 'idle';
  const hasLocal = Boolean(metrics.localOutputPath), hasDrive = Boolean(metrics.driveOutputPath);
  const driveWarnOnlyLocal = hasLocal && !hasDrive && (Boolean(run.config?.useDrive) || /Drive.*(?:失败|刷新|未成功|异常)/i.test(metrics.message ?? ''));
  const copySourceLabel = hasLocal && hasDrive ? '本机 + Drive 双副本' : hasLocal ? '本机副本' : hasDrive ? 'Drive 副本' : '已交付';
  const confirmGraceful = () => { void onGracefulStop().then((ok) => { if (ok) setGracefulModalOpen(false); }); };
  const confirmCancel = (stopSession: boolean) => { void onCancel(stopSession).then((ok) => { if (ok) setForceStopModalOpen(false); }); };
  const copyPath = (text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).then(() => host.toast('success', '已复制路径', text)).catch(() => {});
  };

  return (
    <div className="space-y-4 min-w-0" data-testid="focus-monitor">
      <Card elevated className="min-w-0">
        <CardHeader className="flex-wrap">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <StatusDot tone={dotTone} pulse={isRunning} />
            <CardTitle className="truncate">{run.title}</CardTitle>
            <Badge tone={getRunStatusTone(run.status)} data-testid="monitor-status-badge">{getRunStatusLabel(run.status)}</Badge>
            {run.session?.name && <Badge tone="accent">{run.session.name}</Badge>}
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
                  title={!canGracefulStop ? gracefulStopDisabledReason : '发送优雅早停指令，等待进程落盘并核验当前步权重'} onClick={() => setGracefulModalOpen(true)}>
                  <Pause className="w-3.5 h-3.5" />{busyGraceful ? '早停中...' : '优雅早停（保存当前权重）'}
                </Button>
                <Button type="button" variant="danger" size="sm" data-testid="btn-force-stop" disabled={busyStop || gracefulStopping} onClick={() => setForceStopModalOpen(true)}>
                  <Square className="w-3 h-3" />{busyStop ? '停止中...' : '强制停止'}
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="secondary" size="sm" data-testid="btn-monitor-reproduce" onClick={onReproduceRun}><RotateCcw className="w-3.5 h-3.5" />复现参数</Button>
                <Button type="button" variant="primary" size="sm" data-testid="btn-monitor-resume" disabled={!canResume || resuming}
                  title={!canResume ? resumeDisabledReason : '从最新有效权重继续训练'} onClick={onResumeRun}><Play className="w-3.5 h-3.5" />{resuming ? '加载中...' : '从最新权重续训'}</Button>
              </>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          <div className="overflow-x-auto pb-1" data-testid="pipeline-stage-bar">
            <ol className="flex items-center justify-between gap-1.5 min-w-[460px]">
              {stages.map((stage, idx) => {
                const isDone = stage.state === 'completed', isAct = stage.state === 'active', isErr = stage.state === 'error';
                const bg = isDone ? 'var(--nova-green)' : isErr ? 'var(--nova-red)' : isAct ? 'var(--nova-accent)' : 'var(--nova-surface-hover)';
                const fg = isDone || isErr || isAct ? '#fff' : 'var(--nova-text-muted)';
                return (
                  <React.Fragment key={stage.id}>
                    <li className="flex items-center gap-1.5 shrink-0" data-testid={`pipeline-stage-${stage.id}`} data-state={stage.state}>
                      <span style={{ background: bg, color: fg }} className="w-5 h-5 rounded-full inline-flex items-center justify-center text-[11px] font-semibold tabular-nums">
                        {isDone ? <Check className="w-3 h-3" /> : isErr ? <XCircle className="w-3 h-3" /> : idx + 1}
                      </span>
                      <span className="text-xs font-medium whitespace-nowrap" style={{ color: isErr ? 'var(--nova-red)' : isAct || isDone ? 'var(--nova-text)' : 'var(--nova-text-muted)' }}>{stage.label}</span>
                    </li>
                    {idx < stages.length - 1 && (
                      <div aria-hidden style={{ background: isDone ? 'var(--nova-green)' : 'var(--nova-border-strong)' }} className="flex-1 h-[2px] rounded-full min-w-[16px]" />
                    )}
                  </React.Fragment>
                );
              })}
            </ol>
          </div>

          <PreflightDownloadBanner host={host} run={run} liveDownloadProgress={liveDownloadProgress} bannerState={downloadBanner} onApplyPreflightFix={onApplyPreflightFix} onNavigate={onNavigate} onFallbackWizard={onReproduceRun} />

          {!preflightFailed && !dupDownloadMsg && metrics.message && (run.status === 'failed' ? (
            <div style={FAIL_BOX} className="rounded-xl border px-3.5 py-2.5 flex items-start gap-2 text-xs min-w-0" data-testid="run-failure-banner">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--nova-red)' }} />
              <div className="space-y-1 min-w-0 flex-1">
                <div className="font-medium break-words" style={{ color: 'var(--nova-red)' }}>{metrics.message}</div>
                {metrics.autoStopped === false && (run.session || /保留云卡|未自动释放|未释放/.test(metrics.message)) && (
                  <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--nova-text-secondary)' }} data-testid="failure-card-preserved-badge">
                    <Shield className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--nova-accent)' }} />
                    <span>云卡已保留，未自动释放</span>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="text-xs break-words" style={{ color: 'var(--nova-text-secondary)' }} title={metrics.message}>{metrics.message}</div>
          ))}
          {showAuthBanner && (
            <div style={AUTH_BOX} className="rounded-xl p-4 flex flex-wrap items-center justify-between gap-3" data-testid="drive-auth-banner">
              <div className="text-xs space-y-1 min-w-0">
                <div className="font-semibold">需要完成 Google Drive 浏览器授权</div>
                <div style={{ color: 'var(--nova-text-secondary)' }}>请使用同一账号（{metrics.authAccountEmail || '当前 Colab 账号'}）打开授权页完成后点击确认。</div>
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
          <div className="text-xs font-medium" style={{ color: 'var(--nova-text-secondary)' }}>步数</div>
          <div className="text-xl font-semibold tracking-tight tabular-nums truncate" data-testid="metric-step">{stepText}</div>
          {typeof metrics.totalSteps === 'number' && metrics.totalSteps > 0 && <ProgressBar value={metrics.step ?? 0} max={metrics.totalSteps} />}
        </div>
        <div style={CAPSULE} className="rounded-2xl border p-4 space-y-1.5 min-w-0">
          <div className="text-xs font-medium" style={{ color: 'var(--nova-text-secondary)' }}>Loss</div>
          <div className="text-xl font-semibold tracking-tight tabular-nums truncate" data-testid="metric-loss">{lossText}</div>
          <div className="text-[11px] truncate tabular-nums" style={{ color: 'var(--nova-text-muted)' }}>{typeof metrics.lr === 'number' && Number.isFinite(metrics.lr) ? `LR ${metrics.lr.toExponential(1)}` : latestCheckpoint ? `检查点 ${latestCheckpoint}` : '实时遥测'}</div>
        </div>
        <div style={CAPSULE} className="rounded-2xl border p-4 space-y-1.5 min-w-0">
          <div className="text-xs font-medium" style={{ color: 'var(--nova-text-secondary)' }}>速度</div>
          <div className="text-xl font-semibold tracking-tight tabular-nums truncate" data-testid="metric-speed">{speed.primary}</div>
          <div className="text-[11px] truncate tabular-nums" style={{ color: 'var(--nova-text-muted)' }}>{speed.etaText || '等待速率采样'}</div>
        </div>
        <div style={CAPSULE} className="rounded-2xl border p-4 space-y-1.5 min-w-0">
          <div className="flex items-center justify-between gap-1"><span className="text-xs font-medium" style={{ color: 'var(--nova-text-secondary)' }}>显存</span>{oomActive && <Badge tone="danger">OOM</Badge>}</div>
          <div className="text-xl font-semibold tracking-tight tabular-nums truncate" data-testid="metric-vram">{vramText}</div>
          <div className="text-[11px] truncate tabular-nums" style={{ color: 'var(--nova-text-muted)' }}>{String(run.session?.hardware ?? run.config?.hardware ?? 'GPU')}</div>
        </div>
      </div>

      {run.status !== 'failed' && (hasLocal || hasDrive || (deliveredLoraFiles && deliveredLoraFiles.length > 0)) && (
        <div style={CAPSULE} className="rounded-2xl border px-4 py-3 space-y-2 min-w-0" data-testid="artifact-banner">
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
              <FolderOpen className="w-4 h-4 shrink-0" style={{ color: 'var(--nova-green)' }} />
              <Badge tone={hasLocal || hasDrive ? 'success' : 'neutral'} data-testid="artifact-copy-badge">{copySourceLabel}</Badge>
              {deliveredLoraFiles && deliveredLoraFiles.length > 0 && <Badge tone="success" className="tabular-nums">{deliveredLoraFiles.length} 个权重</Badge>}
              {!hasLocal && !hasDrive && <span className="text-xs font-mono truncate">产物已交付</span>}
            </div>
            {hasLocal && !hasDrive && <Button type="button" variant="ghost" size="sm" onClick={() => copyPath(metrics.localOutputPath!)}><Copy className="w-3.5 h-3.5" />复制路径</Button>}
            {!hasLocal && hasDrive && <Button type="button" variant="ghost" size="sm" onClick={() => copyPath(metrics.driveOutputPath!)}><Copy className="w-3.5 h-3.5" />复制路径</Button>}
          </div>
          {hasLocal && (
            <div className="flex items-center justify-between gap-2 text-xs min-w-0" data-testid="artifact-local-path">
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                {hasDrive && <span className="text-[11px] font-medium shrink-0" style={{ color: 'var(--nova-text-secondary)' }}>本机</span>}
                <span className="font-mono truncate" title={metrics.localOutputPath}>{metrics.localOutputPath}</span>
              </div>
              {hasDrive && <Button type="button" variant="ghost" size="sm" onClick={() => copyPath(metrics.localOutputPath!)}><Copy className="w-3 h-3" />复制本机</Button>}
            </div>
          )}
          {hasDrive && (
            <div className="flex items-center justify-between gap-2 text-xs min-w-0" data-testid="artifact-drive-path">
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                {hasLocal && <span className="text-[11px] font-medium shrink-0" style={{ color: 'var(--nova-text-secondary)' }}>Drive</span>}
                <span className="font-mono truncate" title={metrics.driveOutputPath}>{metrics.driveOutputPath}</span>
              </div>
              {hasLocal && <Button type="button" variant="ghost" size="sm" onClick={() => copyPath(metrics.driveOutputPath!)}><Copy className="w-3 h-3" />复制 Drive</Button>}
            </div>
          )}
          {driveWarnOnlyLocal && (
            <div className="flex items-start gap-1.5 text-[11px] break-words" style={{ color: 'var(--nova-amber)' }} data-testid="artifact-drive-fallback-note"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /><span>Drive 同步或最终刷新失败，请以本机副本为准</span></div>
          )}
          {!hasLocal && hasDrive && run.status === 'completed' && (
            <div className="text-[11px] break-words" style={{ color: 'var(--nova-text-secondary)' }} data-testid="artifact-local-fallback-note">本地回传未成功，请以 Drive 副本为准</div>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start min-w-0">
        <div className="lg:col-span-7 space-y-4 min-w-0">
          <Card elevated className="min-w-0" data-testid="loss-sparkline-card">
            <CardHeader className="flex-wrap">
              <div className="flex items-center gap-2 min-w-0"><Activity className="w-4 h-4 shrink-0" style={{ color: 'var(--nova-accent)' }} /><CardTitle>Loss 曲线</CardTitle><Badge tone="neutral" className="tabular-nums">{sparkPoints.length} 点</Badge></div>
              {lossText !== '--' && <Badge tone="accent" className="tabular-nums">{lossText}</Badge>}
            </CardHeader>
            <CardContent><MetricSparkline points={sparkPoints} height={140} valueFormatter={(y) => y.toFixed(4)} emptyText="等待训练步数与 Loss 数据" /></CardContent>
          </Card>
          <SampleGallery runId={run.id} samples={samples} canSampleNow={canSampleNow && !busyStop && !busyGraceful} sampling={sampling} sampleDisabledReason={sampleDisabledReason} onSampleNow={onSampleNow} />
        </div>
        <div className="lg:col-span-5 min-w-0">
          <Card elevated className="min-w-0" data-testid="terminal-log-card">
            <CardHeader className="flex-wrap">
              <div className="flex items-center gap-2 min-w-0"><Terminal className="w-4 h-4 shrink-0" style={{ color: 'var(--nova-accent)' }} /><CardTitle>终端日志</CardTitle><Badge tone="neutral" className="tabular-nums">{logs.length}</Badge></div>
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
      <Modal open={gracefulModalOpen} title="确认优雅早停" closeDisabled={gracefulStopping} onClose={() => setGracefulModalOpen(false)} onConfirm={confirmGraceful} confirmDisabled={gracefulStopping}>
        <div className="space-y-4 text-xs" data-testid="modal-graceful-stop">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--nova-amber)' }} />
            <div className="space-y-1.5">
              <div className="font-medium text-[13px]">发送优雅早停指令，等待落盘并核验当前步权重</div>
              <p style={{ color: 'var(--nova-text-secondary)' }}>系统将先向远端进程发送早停指令，仅在进程自行退出且核验当前步完整有效模型权重（排除截断/损坏文件、优化器/训练状态与未变更续训输入）真实回传或 Drive 最终落盘刷新通过后才标记完成；超时强退、未落盘、截断损坏、仅非模型文件或刷新/回传失败将标记失败并强制保留云卡，绝不自动释放。</p>
            </div>
          </div>
          {protection.protected && (
            <div style={SHIELD_BOX} className="rounded-xl border px-3 py-2.5 flex items-center gap-2">
              <Shield className="w-4 h-4 shrink-0" style={{ color: 'var(--nova-accent)' }} />
              <span>{protection.isG4 ? 'G4 / RTX PRO 6000 实例受保护，完训后保留云卡。' : '当前为复用云卡会话，完训后保留云卡。'}</span>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" disabled={gracefulStopping} onClick={() => setGracefulModalOpen(false)}>取消</Button>
            <Button type="button" variant="secondary" style={AMBER_BTN} data-testid="btn-confirm-graceful-stop" disabled={gracefulStopping} onClick={confirmGraceful}>{gracefulStopping ? '发送中...' : '发送早停指令'}</Button>
          </div>
        </div>
      </Modal>
      <Modal open={forceStopModalOpen} title="确认强制停止" closeDisabled={cancelling} onClose={() => setForceStopModalOpen(false)}>
        <div className="space-y-4 text-xs" data-testid="modal-force-stop">
          <p style={{ color: 'var(--nova-text-secondary)' }}>强制停止会立即终止远端训练进程（未保存的当前步权重将丢失），请选择是否同时释放云卡：</p>
          {protection.protected && (
            <div style={SHIELD_BOX} className="rounded-xl border px-3 py-2.5 flex items-start gap-2" data-testid="force-stop-protection-note"><Shield className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--nova-accent)' }} /><span>{protection.isG4 ? 'G4 / RTX PRO 6000 实例受防误停保护，系统不会自动释放该云卡。' : '当前为复用云卡会话，建议选择「仅停训练（留卡）」以保留已有环境。'}</span></div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" disabled={cancelling} onClick={() => setForceStopModalOpen(false)}>取消</Button>
            <Button type="button" variant="secondary" data-testid="btn-confirm-stop-keep" disabled={cancelling} onClick={() => confirmCancel(false)}>仅停训练（留卡）</Button>
            <Button type="button" variant="danger" data-testid="btn-confirm-stop-release" disabled={cancelling} onClick={() => confirmCancel(true)}>{cancelling ? '停止中...' : '停训并释放云卡'}</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
};
