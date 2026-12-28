import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, ChevronDown, Copy, ExternalLink,
  Loader2, Monitor, RotateCcw, RotateCw, Sparkles, Square, Terminal, UploadCloud, X,
} from 'lucide-react';
import type { RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, InfoTooltip, StatusDot, TerminalLog } from '@stelaxis/ui';
import type { DeliverySelection } from '../comfySelectionTypes.js';
import { ComfySyncStopModals, type SyncLoraCandidate } from './ComfySyncStopModals.js';
import { collectMetaPendingCount, isPendingOutcomeMessage } from './comfyPayload.js';
import { isTunnelClosePendingRun, STAGE_LABELS, type ComfyMetaResponse, type RecentTrainedLora } from './comfyTypes.js';

export interface ComfyRunningPanelProps {
  run: RunRecord;
  meta: ComfyMetaResponse | null;
  logs: RunEventRecord[];
  readyUrl: string | null;
  recentTrainedLoras: RecentTrainedLora[];
  dismissedBanner: boolean;
  onDismissBanner: () => void;
  onOpenExternal: (url: string) => void;
  onSyncLoras: (loraPaths: string[], deliveries?: DeliverySelection[]) => Promise<boolean>;
  onRestartService: () => Promise<void | boolean>;
  onStop: (stopSession: boolean) => Promise<void | boolean>;
  onConfirmDrive: () => Promise<void>;
  onLaunchDesktop: () => Promise<void>;
  onRetry: () => void;
  onBackToLauncher: () => void;
  busy: boolean;
  restarting: boolean;
  syncing: boolean;
  confirmingDrive: boolean;
  launchingDesktop: boolean;
}

const loraChoiceKey = (item: RecentTrainedLora): string => item.index === undefined
  ? item.relPath : `delivery:${item.runId}:${item.index}`;

export const ComfyRunningPanel: React.FC<ComfyRunningPanelProps> = (p) => {
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [syncDrawerOpen, setSyncDrawerOpen] = useState(false);
  const [stopModalOpen, setStopModalOpen] = useState(false), [restartOpen, setRestartOpen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [pickedSyncLoras, setPickedSyncLoras] = useState<string[]>([]);
  const prevRunIdRef = useRef(p.run.id);
  const resolvedReadyUrl = p.run.status === 'running' ? (p.readyUrl || p.run.metrics.forwardUrl || null) : null;
  const isReady = p.run.status === 'running' && Boolean(resolvedReadyUrl);
  const isFailed = p.run.status === 'failed';
  const tunnelClosePending = isTunnelClosePendingRun(p.run);
  const isDeploying = !isReady && !isFailed && p.run.status !== 'stopped' && p.run.status !== 'completed';
  useEffect(() => {
    if (prevRunIdRef.current !== p.run.id) {
      prevRunIdRef.current = p.run.id; setStopModalOpen(false); setRestartOpen(false); setSyncDrawerOpen(false); setCopiedUrl(false);
    } else if (tunnelClosePending) setStopModalOpen(false);
  }, [p.run.id, tunnelClosePending]);
  const controlLocked = p.busy || p.restarting;
  const stopReleaseProtected = /(?:^|[^a-z0-9])(?:g4|rtx[\s_-]*pro[\s_-]*6000)(?:$|[^a-z0-9])/i.test(`${p.run.session?.hardware ?? ''} ${p.run.session?.gpuName ?? ''}`);
  const localPort = p.run.metrics.localPort ?? p.meta?.defaultPort ?? 8188;
  const localUrl = resolvedReadyUrl || '';
  const showAuthBanner = p.run.status === 'awaiting_auth' && Boolean(p.run.metrics.authUrl);
  const newest = p.recentTrainedLoras[0];
  const latest = newest && (p.recentTrainedLoras.find((item) => item.runId === newest.runId && item.primary) ?? newest);
  const showNewLoraBanner = isReady && !p.dismissedBanner && Boolean(latest);
  const stageLabel = p.run.status === 'running' && !isReady ? '验证隧道' : (STAGE_LABELS[p.run.status] ?? p.run.status);
  const isPendingOutcome = isFailed && (
    isPendingOutcomeMessage(p.run.metrics.message) ||
    Boolean(p.meta?.latestRetryableRun?.runId === p.run.id && p.meta.latestRetryableRun.pendingVerification) ||
    collectMetaPendingCount(p.meta) > 0
  );

  const candidates = useMemo<SyncLoraCandidate[]>(() => {
    const map = new Map<string, SyncLoraCandidate>();
    const deliveredPaths = new Set(p.recentTrainedLoras.map((item) => item.relPath));
    for (const item of p.recentTrainedLoras) {
      const key = loraChoiceKey(item);
      map.set(key, { relPath: key, label: item.relPath, badge: item.jobName || '新炼成', isNew: true });
    }
    for (const item of p.meta?.loras ?? []) {
      if (!deliveredPaths.has(item.relPath)) map.set(item.relPath, { relPath: item.relPath, label: item.relPath, badge: `${item.sizeMb} MB`, isNew: false });
    }
    return [...map.values()];
  }, [p.recentTrainedLoras, p.meta?.loras]);

  useEffect(() => {
    setPickedSyncLoras((prev) => prev.filter((key) => candidates.some((candidate) => candidate.relPath === key)));
  }, [candidates]);

  const handleCopyUrl = async () => {
    try { await navigator.clipboard?.writeText(localUrl); setCopiedUrl(true); setTimeout(() => setCopiedUrl(false), 1500); } catch { /* ignore */ }
  };
  const openSyncDrawer = () => {
    if (pickedSyncLoras.length === 0 && latest) setPickedSyncLoras([loraChoiceKey(latest)]);
    setSyncDrawerOpen(true);
  };
  const handleQuickSync = async () => {
    if (!latest) return openSyncDrawer();
    const synced = latest.index === undefined ? await p.onSyncLoras([latest.relPath])
      : await p.onSyncLoras([], [{ runId: latest.runId, index: latest.index }]);
    if (synced) p.onDismissBanner();
  };
  const handleDrawerSync = async () => {
    const local: string[] = [];
    const delivered: DeliverySelection[] = [];
    for (const relPath of pickedSyncLoras) {
      if (!candidates.some((candidate) => candidate.relPath === relPath)) continue;
      const item = p.recentTrainedLoras.find((entry) => loraChoiceKey(entry) === relPath);
      if (item?.index !== undefined) delivered.push({ runId: item.runId, index: item.index });
      else local.push(relPath);
    }
    if ((local.length || delivered.length) && await p.onSyncLoras(local, delivered)) setSyncDrawerOpen(false);
  };

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      {showNewLoraBanner ? (
        <div
          style={{ background: 'var(--stelaxis-accent-soft)', border: '1px solid rgba(0, 122, 255, 0.25)' }}
          className="rounded-2xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2 text-xs font-medium min-w-0">
            <Sparkles className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
            <span className="break-all">最近交付 · {latest?.fileName}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button type="button" variant="primary" size="sm" data-testid="btn-sync-latest-delivery" disabled={p.syncing || controlLocked} onClick={() => void handleQuickSync()}>
              {p.syncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UploadCloud className="w-3.5 h-3.5" />}
              {p.syncing ? '同步中...' : '一键同步'}
            </Button>
            <Button type="button" variant="ghost" size="sm" aria-label="忽略提示" onClick={p.onDismissBanner}>
              <X className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      ) : null}

      <Card elevated>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {isReady ? (
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <div
                  style={{ background: 'rgba(52, 199, 89, 0.14)', border: '1px solid rgba(52, 199, 89, 0.3)', color: 'var(--stelaxis-green)' }}
                  className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold tabular-nums"
                >
                  <StatusDot tone="active" />
                  <span className="font-mono">已就绪 · {localUrl}</span>
                </div>
                <Button type="button" variant="ghost" size="sm" aria-label="复制访问地址" onClick={() => void handleCopyUrl()}>
                  {copiedUrl ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedUrl ? '已复制' : '复制'}
                </Button>
              </div>
            ) : isFailed ? (
              <div className="flex flex-wrap items-center gap-2">
                <div
                  style={{ background: 'rgba(255, 59, 48, 0.14)', border: '1px solid rgba(255, 59, 48, 0.3)', color: 'var(--stelaxis-red)' }}
                  className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold"
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>{tunnelClosePending ? '隧道关闭失败' : '部署失败'}</span>
                </div>
                {tunnelClosePending ? <Badge tone="neutral" className="tabular-nums font-mono">:{localPort}</Badge> : null}
                {p.run.session ? <Badge tone="neutral" className="font-mono">{p.run.session.name}</Badge> : null}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <div
                  style={{ background: 'rgba(255, 149, 0, 0.14)', border: '1px solid rgba(255, 149, 0, 0.3)', color: 'var(--stelaxis-amber)' }}
                  className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold"
                >
                  <StatusDot tone="warning" pulse />
                  <span>{stageLabel}</span>
                </div>
                <Badge tone="neutral" className="tabular-nums font-mono">:{localPort}</Badge>
                {p.run.session ? <Badge tone="neutral" className="font-mono">{p.run.session.name}</Badge> : null}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {isReady ? (
                <>
                  <Button type="button" variant="primary" onClick={() => p.onOpenExternal(localUrl)}>
                    <ExternalLink className="w-3.5 h-3.5" />打开界面
                  </Button>
                  <Button type="button" variant="secondary" disabled={p.syncing || controlLocked} onClick={openSyncDrawer}>
                    <UploadCloud className="w-3.5 h-3.5" />同步 LoRA
                  </Button>
                  <Button type="button" variant="secondary" disabled={controlLocked} onClick={() => setRestartOpen(true)}>
                    <RotateCw className={`w-3.5 h-3.5 ${p.restarting ? 'animate-spin' : ''}`} />
                    {p.restarting ? '重启中...' : '热重启'}
                  </Button>
                  {p.meta?.desktopExists ? (
                    <Button type="button" variant="secondary" disabled={p.launchingDesktop} onClick={() => void p.onLaunchDesktop()}>
                      <Monitor className="w-3.5 h-3.5" />Desktop
                    </Button>
                  ) : null}
                  <Button type="button" variant="danger" data-testid="comfy-stop" disabled={controlLocked} onClick={() => setStopModalOpen(true)}>
                    <Square className="w-3.5 h-3.5" />停卡
                  </Button>
                </>
              ) : isFailed ? (
                <>
                  <Button type="button" variant="secondary" disabled={controlLocked} onClick={p.onBackToLauncher}>返回配置</Button>
                  {tunnelClosePending ? (
                    <Button type="button" variant="primary" disabled={controlLocked} onClick={() => void p.onStop(false)}>
                      {p.busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Square className="w-3.5 h-3.5" />}
                      重试关闭隧道
                    </Button>
                  ) : (
                    <>
                      {p.run.session ? (
                        <>
                          <Button type="button" variant="secondary" disabled={controlLocked} onClick={() => setRestartOpen(true)}>
                            <RotateCw className={`w-3.5 h-3.5 ${p.restarting ? 'animate-spin' : ''}`} />
                            {p.restarting ? '恢复中...' : '热重启恢复'}
                          </Button>
                          <Button type="button" variant="danger" data-testid="comfy-stop" disabled={controlLocked} onClick={() => setStopModalOpen(true)}>
                            <Square className="w-3.5 h-3.5" />停卡
                          </Button>
                        </>
                      ) : null}
                      <Button type="button" variant="primary" disabled={controlLocked} onClick={p.onRetry}>
                        <RotateCcw className="w-3.5 h-3.5" />重试
                      </Button>
                    </>
                  )}
                </>
              ) : isDeploying ? (
                <Button type="button" variant="secondary" data-testid="comfy-stop" disabled={controlLocked} onClick={() => setStopModalOpen(true)}>
                  <Square className="w-3.5 h-3.5" />停止
                </Button>
              ) : (
                <Button type="button" variant="primary" disabled={controlLocked} onClick={p.onBackToLauncher}>返回启动页</Button>
              )}
            </div>
          </div>

          {showAuthBanner && p.run.metrics.authUrl ? (
            <div style={{ background: 'rgba(255,149,0,0.1)', border: '1px solid rgba(255,149,0,0.3)' }} className="rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs font-medium">请在浏览器完成 Google Drive 授权后继续</span>
              <div className="flex items-center gap-2">
                <Button type="button" variant="secondary" size="sm" onClick={() => p.onOpenExternal(p.run.metrics.authUrl!)}>打开授权页</Button>
                <Button type="button" variant="primary" size="sm" disabled={p.confirmingDrive} onClick={() => void p.onConfirmDrive()}>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {p.confirmingDrive ? '确认中...' : '已完成授权'}
                </Button>
              </div>
            </div>
          ) : null}

          {isFailed ? (
            <div style={{ background: 'rgba(255,59,48,0.08)', border: '1px solid rgba(255,59,48,0.24)' }} className="rounded-xl p-3.5 space-y-1.5 text-xs">
              <div className="font-medium" style={{ color: 'var(--stelaxis-red)' }}>
                {p.run.metrics.message || (tunnelClosePending ? '云卡已释放，但本地隧道关闭失败' : '部署过程出现异常')}
              </div>
              {tunnelClosePending ? (
                <div style={{ color: 'var(--stelaxis-text-secondary)' }}>
                  云卡已释放，但本地隧道关闭失败，请点击「重试关闭隧道」清理本地端口（不会重复扣费或重复释放）。
                </div>
              ) : p.run.session ? (
                <div style={{ color: 'var(--stelaxis-text-secondary)' }}>
                  云端实例 {p.run.session.name} 已保留未释放，可点击「热重启恢复」拉起服务、「停卡」重试关闭隧道或释放云卡，或点击「重试」沿用原请求续用。
                </div>
              ) : (
                <div style={{ color: 'var(--stelaxis-text-secondary)' }}>
                  {isPendingOutcome
                    ? '原开卡请求结果尚待核对：点击「重试」沿用原请求身份核验不重开卡；点击「返回配置」可发起全新部署。'
                    : '点击「重试」将沿用原请求身份重试同一笔任务；如需发起全新部署，请点击「返回配置」。'}
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              <span className="truncate">{p.run.metrics.message || stageLabel}</span>
              <div className="flex items-center gap-2 shrink-0">
                {p.run.session?.name ? <Badge tone="neutral" className="font-mono">{p.run.session.name}</Badge> : null}
                {p.run.session?.gpuName ? <span className="tabular-nums">{p.run.session.gpuName}</span> : null}
                <InfoTooltip content="热重启仅重启云端服务进程；停卡弹窗可区分仅关隧道保卡或彻底停卡" />
              </div>
            </div>
          )}

          <div style={{ borderColor: 'var(--stelaxis-border)' }} className="rounded-xl border overflow-hidden">
            <button
              type="button"
              onClick={() => setLogsExpanded((v) => !v)}
              style={{ background: 'var(--stelaxis-surface)' }}
              className="w-full px-3.5 py-2 flex items-center justify-between gap-2 text-xs cursor-pointer hover:opacity-90"
            >
              <span className="flex items-center gap-2 font-medium">
                <Terminal className="w-3.5 h-3.5" style={{ color: 'var(--stelaxis-text-secondary)' }} />
                <span>运行日志</span>
                <span className="tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>({p.logs.length})</span>
              </span>
              <ChevronDown className={`w-3.5 h-3.5 transition-transform ${logsExpanded ? 'rotate-180' : ''}`} />
            </button>
            {logsExpanded ? (
              <div className="p-2.5"><TerminalLog lines={p.logs} maxHeightClass="max-h-[260px]" /></div>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <ComfySyncStopModals
        syncDrawerOpen={syncDrawerOpen} onCloseSyncDrawer={() => setSyncDrawerOpen(false)}
        candidates={candidates} pickedLoras={pickedSyncLoras}
        onToggleLora={(rel) => setPickedSyncLoras((prev) => (prev.includes(rel) ? prev.filter((x) => x !== rel) : [...prev, rel]))}
        onConfirmSync={handleDrawerSync} syncing={p.syncing}
        stopModalOpen={stopModalOpen && !tunnelClosePending} onCloseStopModal={() => setStopModalOpen(false)} stopReleaseProtected={stopReleaseProtected}
        restartOpen={restartOpen} onCloseRestart={() => setRestartOpen(false)} onConfirmRestart={async () => { if (await p.onRestartService() !== false) setRestartOpen(false); }}
        onStopChoice={async (stopSession) => {
          if (controlLocked || tunnelClosePending || (stopSession && stopReleaseProtected)) return;
          if (await p.onStop(stopSession) !== false) setStopModalOpen(false);
        }}
        busy={p.busy} restarting={p.restarting} tunnelClosePending={tunnelClosePending}
      />
    </div>
  );
};
