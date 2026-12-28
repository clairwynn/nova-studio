import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Clock, Copy, FolderOpen, Image, Package, RefreshCw, RotateCcw, Shield, Sparkles, XCircle,
} from 'lucide-react';
import type { PluginClientHost, RunRecord } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from '@stelaxis/ui';
import {
  extractSampleFileName, formatLossMetric, formatStepMetric, getRunMetrics,
  type DeliveryTargetId, type OpenFolderResponse, type RetryDeliveryResponse, type RunDeliveryState, type SamplePreviewItem,
} from './monitorTypes.js';

export interface DeliveryCompleteCardProps {
  host: PluginClientHost; pluginId?: string; run: RunRecord; samples: readonly SamplePreviewItem[];
  latestCheckpoint?: string | null; deliveredLoraFiles?: readonly string[]; hasComfyUi?: boolean;
  onReproduceRun: () => void; showReproduceAction?: boolean; onNavigate?: (path: string) => void;
  onDeliveryUpdated?: (run?: RunRecord, deliveryState?: RunDeliveryState) => void;
}
interface ActionFeedback { tone: 'success' | 'info' | 'warning' | 'error'; text: string }

const TARGET_LABELS: Readonly<Record<DeliveryTargetId, string>> = { local: '本机目录', remote_drive: '云端 Drive', storage_local: '归档目录', comfy_lora: 'ComfyUI LoRA', cloud_drive: '本机云盘' };
const RETRY_BOX = { background: 'rgba(255,149,0,0.09)', borderColor: 'rgba(255,149,0,0.34)' }, SURF_BOX = { background: 'var(--stelaxis-surface)', borderColor: 'var(--stelaxis-border)' };
const FB_STYLES: Readonly<Record<ActionFeedback['tone'], React.CSSProperties>> = {
  success: { background: 'rgba(52,199,89,0.10)', borderColor: 'rgba(52,199,89,0.32)', color: 'var(--stelaxis-green)' },
  info: { background: 'rgba(0,122,255,0.08)', borderColor: 'rgba(0,122,255,0.28)', color: 'var(--stelaxis-accent)' },
  warning: { background: 'rgba(255,149,0,0.10)', borderColor: 'rgba(255,149,0,0.32)', color: 'var(--stelaxis-amber)' },
  error: { background: 'rgba(255,59,48,0.08)', borderColor: 'rgba(255,59,48,0.28)', color: 'var(--stelaxis-red)' },
};
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function formatBytesShort(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '--';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) { const mb = bytes / 1024 ** 2; return `${mb >= 100 ? mb.toFixed(1) : mb.toFixed(2)} MB`; }
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}
export function formatRunDuration(startedAt?: number | null, endedAt?: number | null): string {
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt <= 0 || typeof endedAt !== 'number' || !Number.isFinite(endedAt) || endedAt <= startedAt) return '--';
  const totalSec = Math.round((endedAt - startedAt) / 1000);
  if (totalSec <= 0) return '< 1s';
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60), secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60), remM = mins % 60;
  return remM > 0 ? `${hrs}h ${String(remM).padStart(2, '0')}m` : `${hrs}h`;
}
export function normalizeComfyLoraPaths(rawFiles: readonly (string | null | undefined)[], localOutputPath?: string | null): string[] {
  const normLocal = (localOutputPath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, ''), runFolder = normLocal ? normLocal.split('/').filter(Boolean).pop() ?? '' : '';
  const folderSafe = Boolean(runFolder && runFolder !== '.' && runFolder !== '..' && !runFolder.startsWith('-') && !runFolder.startsWith('.'));
  const seen = new Set<string>(), out: string[] = [];
  for (const raw of rawFiles) {
    if (typeof raw !== 'string') continue;
    let rel = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || !rel.toLowerCase().endsWith('.safetensors') || rel.includes('\0')) continue;
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
      const sub = normLocal && rel.toLowerCase().startsWith(`${normLocal.toLowerCase()}/`) ? rel.slice(normLocal.length + 1) : extractSampleFileName(rel);
      rel = sub ? (folderSafe ? `${runFolder}/${sub}` : sub) : '';
    } else if (folderSafe && !rel.toLowerCase().startsWith(`${runFolder.toLowerCase()}/`)) rel = `${runFolder}/${rel}`;
    const segs = rel.split('/').filter(Boolean);
    if (segs.length === 0 || segs.some((s) => s === '.' || s === '..' || s.startsWith('-') || s.startsWith('.'))) continue;
    const clean = segs.join('/'), key = clean.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(clean); }
  }
  return out;
}
const pickBestSample = (samples: readonly SamplePreviewItem[]): SamplePreviewItem | null =>
  samples.reduce<SamplePreviewItem | null>((best, s) => (!best || s.step > best.step || (s.step === best.step && s.promptIndex < best.promptIndex) ? s : best), null);

export const DeliveryCompleteCard: React.FC<DeliveryCompleteCardProps> = ({
  host, pluginId, run, samples, latestCheckpoint, deliveredLoraFiles, hasComfyUi, onReproduceRun, showReproduceAction = true, onNavigate, onDeliveryUpdated,
}) => {
  const [busy, setBusy] = useState<'folder' | 'comfy' | 'retry' | null>(null), [previewFailed, setPreviewFailed] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const actionPending = useRef(false);
  useEffect(() => { setPreviewFailed(false); setFeedback(null); }, [run.id]);
  const metrics = getRunMetrics(run), ds = metrics.deliveryState ?? null, resolvedPluginId = pluginId || run.pluginId || 'stelaxis.trainer-studio';
  const hasLocal = Boolean(metrics.localOutputPath), hasDrive = Boolean(metrics.driveOutputPath);
  const allFiles = useMemo(() => {
    const seen = new Set<string>(), list: string[] = [];
    for (const f of [...(ds?.loraFiles ?? []), ...(deliveredLoraFiles ?? []), ...(ds?.primaryWeight?.file ? [ds.primaryWeight.file] : [])]) {
      const t = typeof f === 'string' ? f.trim() : ''; if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); list.push(t); }
    }
    return list;
  }, [deliveredLoraFiles, ds?.loraFiles, ds?.primaryWeight?.file]);
  const canSendVerifiedWeight = Boolean(ds?.deliveryVerified && ds.manifestPath && ds.primaryWeight?.file.toLowerCase().endsWith('.safetensors'));
  const bestSample = useMemo(() => pickBestSample(samples), [samples]);
  const showRetryCard = Boolean(ds?.retryable && !ds.archivedAllRequiredTargets);
  const needsLocalRecovery = ds?.deliveryVerified === false;
  const retryLabel = needsLocalRecovery
    ? (ds?.manifestPath ? '重新核验交付' : '重试完整交付')
    : '重试归档交付';
  const retryHint = needsLocalRecovery
    ? (ds?.manifestPath
      ? '恢复原始副本后按交付清单重新核验。此操作只处理本轮产物。'
      : '从原云端会话重新收集本轮产物，核验后再归档。')
    : '本轮权重已核验。重试仅补齐未完成的归档位置。';
  const showCompleteCard = run.status !== 'failed' && Boolean(run.status === 'completed' || ds?.deliveryVerified || hasLocal || hasDrive || allFiles.length > 0);
  if (!showRetryCard && !showCompleteCard) return null;
  const primaryRaw = ds?.primaryWeight?.file || allFiles[0] || latestCheckpoint || '', primaryName = extractSampleFileName(primaryRaw) || '未检测到权重文件';
  const weightSizeText = formatBytesShort(ds?.primaryWeight?.bytes ?? ds?.totalWeightBytes), fullSha = ds?.primaryWeight?.sha256 || metrics.lastSyncedCheckpoint?.sha256 || '';
  const shortSha = fullSha ? fullSha.slice(0, 12) : '--', finalLossText = formatLossMetric(metrics.loss ?? metrics.lossHistory?.at(-1)?.loss);
  const stepText = formatStepMetric(metrics.step, metrics.totalSteps), delMs = ds?.deliveredAt ? Date.parse(ds.deliveredAt) : NaN;
  const durationText = formatRunDuration(run.startedAt, run.finishedAt ?? (Number.isFinite(delMs) ? delMs : run.updatedAt));
  const driveWarnOnlyLocal = hasLocal && !hasDrive && (Boolean(run.config?.useDrive) || /Drive.*(?:失败|刷新|未成功|异常)/i.test(metrics.message ?? ''));
  const copySourceLabel = hasLocal && hasDrive ? '本机 + Drive 双副本' : hasLocal ? '本机副本' : hasDrive ? 'Drive 副本' : '已交付';
  const openFolderDisabled = busy !== null || (!hasLocal && hasDrive && !ds?.completedTargets.includes('local'));
  const comfyDisabled = !hasComfyUi || !canSendVerifiedWeight || busy !== null;
  const comfyTooltip = !hasComfyUi ? '未启用 ComfyUI 插件（stelaxis.workload-comfyui），请前往插件中心启用后再发送验丹'
    : !canSendVerifiedWeight ? '当前交付无可同步的已核验权重' : `发送 ${primaryName} 至 ComfyUI 验丹`;
  const copyPath = async (text: string) => {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(text);
      host.toast('success', '已复制路径', text);
    } catch { host.toast('warning', '无法自动复制路径', '可选中完整路径后复制。'); }
  };
  const runAction = async (kind: 'folder' | 'comfy' | 'retry', errTitle: string, fn: () => Promise<void>) => {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(kind);
    try { await fn(); } catch (err) { const msg = errMsg(err); setFeedback({ tone: 'error', text: `${errTitle}：${msg}` }); host.toast('error', errTitle, msg); } finally { actionPending.current = false; setBusy(null); }
  };
  const handleOpenFolder = () => { if (!openFolderDisabled) void runAction('folder', '打开产物文件夹失败', async () => {
    const res = await host.fetchJson<OpenFolderResponse>(`/api/plugins/${resolvedPluginId}/runs/${encodeURIComponent(run.id)}/open-folder`, { method: 'POST', body: '{}' });
    if (res.ok === false) throw new Error(res.error || '无法打开产物文件夹');
    const p = res.path || metrics.localOutputPath || '', title = res.opened ? '已打开产物文件夹' : '已定位产物文件夹';
    setFeedback({ tone: 'success', text: `${title}：${p}` }); host.toast('success', title, p);
  }); };
  const handleSendComfy = () => { if (!comfyDisabled) void runAction('comfy', '发送到 ComfyUI 失败', async () => {
    const runsRes = await host.fetchJson<{ runs?: RunRecord[] }>('/api/core/runs?kind=comfyui&pluginId=stelaxis.workload-comfyui&limit=5');
    if (host.isPluginActive?.('stelaxis.workload-comfyui') === false) throw new Error('ComfyUI 插件已停用');
    const running = (runsRes.runs ?? []).find((r) => r.status === 'running' && Boolean(r.session)) ?? null;
    if (running) {
      const res = await host.fetchJson<{ ok?: boolean; syncedCount?: number; loraFiles?: number; error?: string }>('/api/plugins/stelaxis.workload-comfyui/sync-lora', { method: 'POST', body: JSON.stringify({ runId: running.id, deliverySelection: { runId: run.id } }) });
      if (res.ok === false) throw new Error(res.error || '同步 LoRA 到 ComfyUI 失败');
      setFeedback({ tone: 'success', text: `已发送至 ComfyUI 验丹（同步 ${res.syncedCount ?? res.loraFiles ?? 1} 个权重）：${primaryName}` });
      host.toast('success', '已发送至 ComfyUI 验丹', primaryName);
    } else {
      setFeedback({ tone: 'info', text: `ComfyUI 未运行，已前往 ComfyUI 页面：${primaryName}` });
      host.toast('info', '正在前往 ComfyUI', '启动云端实例后即可加载该 LoRA 验丹');
      (onNavigate ?? host.navigate)(`/p/stelaxis.workload-comfyui?deliveryRunId=${encodeURIComponent(run.id)}`);
    }
  }); };
  const handleRetryDelivery = () => { void runAction('retry', `${retryLabel}失败`, async () => {
    let res: RetryDeliveryResponse;
    try {
      res = await host.fetchJson<RetryDeliveryResponse>(`/api/plugins/${resolvedPluginId}/runs/${encodeURIComponent(run.id)}/retry-delivery`, { method: 'POST', body: '{}' });
    } catch (err) {
      const p = err && typeof err === 'object' && 'payload' in err ? ((err as { payload?: RetryDeliveryResponse }).payload ?? null) : null;
      if (p?.run || p?.deliveryState) onDeliveryUpdated?.(p.run, p.deliveryState);
      throw err;
    }
    if (res.ok === false) { if (res.run || res.deliveryState) onDeliveryUpdated?.(res.run, res.deliveryState); throw new Error(res.error || `${retryLabel}失败`); }
    onDeliveryUpdated?.(res.run, res.deliveryState);
    if (res.alreadyDelivered || res.deliveryState?.archivedAllRequiredTargets) {
      setFeedback({ tone: 'success', text: '归档交付已补齐完成，全部必需目标就绪' }); host.toast('success', '归档交付已补齐', '全部必需归档目标已完成');
    } else {
      const detail = res.deliveryState?.failedTargets.map((f) => `${TARGET_LABELS[f.target] ?? f.target}：${f.error}`).join('；') || '仍有必需目标未完成';
      setFeedback({ tone: 'warning', text: `部分归档目标仍未完成：${detail}` }); host.toast('warning', '部分归档目标仍未完成', detail);
    }
  }); };

  const renderTargetBadges = () => {
    const failedMap = new Map((ds?.failedTargets ?? []).map((f) => [f.target, f.error])), doneSet = new Set<DeliveryTargetId>(ds?.completedTargets ?? []);
    const ordered: DeliveryTargetId[] = [];
    for (const t of [...(ds?.requiredTargets ?? []), ...(ds?.completedTargets ?? []), ...(ds?.failedTargets.map((f) => f.target) ?? [])]) if (!ordered.includes(t)) ordered.push(t);
    if (ordered.length === 0) { if (hasLocal) { ordered.push('local'); doneSet.add('local'); } if (hasDrive) { ordered.push('remote_drive'); doneSet.add('remote_drive'); } }
    return (
      <div className="flex flex-wrap items-center gap-1.5" data-testid="delivery-target-badges">
        {ordered.map((t) => failedMap.has(t)
          ? <span key={t} title={failedMap.get(t)} data-testid={`delivery-target-${t}`}><Badge tone="danger"><XCircle className="w-3 h-3" />{TARGET_LABELS[t]} 失败</Badge></span>
          : doneSet.has(t)
            ? <span key={t} data-testid={`delivery-target-${t}`}><Badge tone="success"><CheckCircle2 className="w-3 h-3" />{TARGET_LABELS[t]}</Badge></span>
            : <span key={t} data-testid={`delivery-target-${t}`}><Badge tone="warning">{TARGET_LABELS[t]} 待补齐</Badge></span>)}
        {ds?.comfyImported && <Badge tone="accent">ComfyUI 已导入</Badge>}
      </div>
    );
  };
  const renderPathRow = (testId: string, label: string, p: string, showLabel: boolean, copyBtnLabel: string) => (
    <div className="flex min-w-0 items-start justify-between gap-2 text-xs" data-testid={testId}>
      <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-2">{showLabel && <span className="shrink-0 font-medium" style={{ color: 'var(--stelaxis-text-secondary)' }}>{label}</span>}<span className="min-w-0 select-text whitespace-pre-wrap font-mono [overflow-wrap:anywhere]">{p}</span></div>
      {showLabel && <Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={() => void copyPath(p)}><Copy className="w-3 h-3" />{copyBtnLabel}</Button>}
    </div>
  );

  return (
    <div className="space-y-3 min-w-0">
      {showRetryCard && ds && (
        <div style={RETRY_BOX} className="rounded-2xl border p-4 space-y-3 min-w-0" data-testid="delivery-retry-card">
          <div className="flex flex-wrap items-start justify-between gap-3 min-w-0">
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--stelaxis-amber)' }} />
              <div className="space-y-1 min-w-0 flex-1">
                <div className="text-sm font-semibold">{needsLocalRecovery ? '训练产物待核验' : '归档待补齐'}</div>
                <div className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>{retryHint}</div>
                {metrics.autoStopped === false && run.session?.status !== 'stopped' && <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}><Shield className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} /><span>云卡已保留，未自动释放。{run.session?.status === 'running' ? '会话仍可能计费。' : '请在算力页查看当前状态。'}</span></div>}
              </div>
            </div>
            <Button type="button" variant="primary" size="sm" data-testid="btn-retry-delivery" disabled={busy !== null} onClick={handleRetryDelivery}><RefreshCw className="w-3.5 h-3.5" />{busy === 'retry' ? '重试中...' : retryLabel}</Button>
          </div>
          {renderTargetBadges()}
          {ds.failedTargets.length > 0 && <div className="space-y-1 text-xs" data-testid="delivery-failed-targets">{ds.failedTargets.map((f) => <div key={f.target} className="break-words" style={{ color: 'var(--stelaxis-red)' }}>{TARGET_LABELS[f.target] ?? f.target}：{f.error}</div>)}</div>}
          {!showCompleteCard && metrics.localOutputPath && renderPathRow('artifact-local-path', '本机', metrics.localOutputPath, true, '复制本机')}
          {!showCompleteCard && metrics.driveOutputPath && renderPathRow('artifact-drive-path', 'Drive', metrics.driveOutputPath, true, '复制 Drive')}
          {!showCompleteCard && feedback && <div style={FB_STYLES[feedback.tone]} className="rounded-xl border px-3 py-2 text-xs break-all min-w-0" data-testid="delivery-action-feedback">{feedback.text}</div>}
        </div>
      )}

      {showCompleteCard && (
        <Card elevated className="min-w-0" data-testid="delivery-complete-card">
          <CardHeader className="flex-wrap">
            <div className="flex flex-wrap items-center gap-2 min-w-0"><CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-green)' }} /><CardTitle>{showRetryCard ? '已保存产物' : '交付完成'}</CardTitle>{renderTargetBadges()}</div>
            <span data-testid="delivery-weight-sha256" title={fullSha || '暂无 SHA-256 指纹'} className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>SHA-256 {shortSha}</span>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-[128px_minmax(0,1fr)] gap-4 items-stretch min-w-0">
              <div style={SURF_BOX} className="relative aspect-square w-full sm:w-[128px] max-w-[160px] rounded-xl border overflow-hidden shrink-0" data-testid="delivery-best-sample">
                {bestSample && !previewFailed
                  ? <><img src={bestSample.url} alt={`最佳采样 Step ${bestSample.step}`} onError={() => setPreviewFailed(true)} className="w-full h-full object-cover block" /><span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded-md text-[10px] font-medium tabular-nums bg-black/65 text-white">Step {bestSample.step}</span></>
                  : <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 p-2 text-center" style={{ color: 'var(--stelaxis-text-muted)' }} data-testid="delivery-sample-placeholder"><Image className="w-5 h-5 opacity-60" /><span className="text-[11px]">暂无样图</span></div>}
              </div>
              <div className="flex flex-col justify-between gap-3 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                  <div className="flex items-center gap-2 min-w-0 flex-1"><Package className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} /><span className="min-w-0 font-mono text-sm font-semibold [overflow-wrap:anywhere]" title={primaryRaw || primaryName} data-testid="delivery-weight-name">{primaryName}</span></div>
                  <span data-testid="delivery-weight-size"><Badge tone="neutral" className="tabular-nums shrink-0">{weightSizeText}</Badge></span>
                </div>
                <div className="grid grid-cols-3 gap-2 min-w-0">
                  <div style={SURF_BOX} className="rounded-xl border px-3 py-2 min-w-0"><div className="text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>最终 Loss</div><div className="text-sm font-semibold tabular-nums truncate mt-0.5" data-testid="delivery-final-loss">{finalLossText}</div></div>
                  <div style={SURF_BOX} className="rounded-xl border px-3 py-2 min-w-0"><div className="text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>步数</div><div className="text-sm font-semibold tabular-nums truncate mt-0.5" data-testid="delivery-steps">{stepText}</div></div>
                  <div style={SURF_BOX} className="rounded-xl border px-3 py-2 min-w-0"><div className="text-[11px] flex items-center gap-1" style={{ color: 'var(--stelaxis-text-muted)' }}><Clock className="w-3 h-3 shrink-0" />耗时</div><div className="text-sm font-semibold tabular-nums truncate mt-0.5" data-testid="delivery-duration">{durationText}</div></div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="primary" size="sm" data-testid="btn-delivery-open-folder" disabled={openFolderDisabled} title={openFolderDisabled ? '无本机产物目录' : '在系统中定位并打开产物文件夹'} onClick={handleOpenFolder}><FolderOpen className="w-3.5 h-3.5" />{busy === 'folder' ? '打开中...' : '打开产物文件夹'}</Button>
                  <Button type="button" variant="secondary" size="sm" data-testid="btn-delivery-send-comfyui" data-comfyui-state={!hasComfyUi ? 'disabled' : !canSendVerifiedWeight ? 'no-lora' : 'enabled'} disabled={comfyDisabled} title={comfyTooltip} onClick={handleSendComfy}><Sparkles className="w-3.5 h-3.5" />{busy === 'comfy' ? '发送中…' : '发送验丹'}</Button>
                  {showReproduceAction && <Button type="button" variant="secondary" size="sm" data-testid="btn-delivery-retrain" onClick={onReproduceRun}><RotateCcw className="w-3.5 h-3.5" />新建同配置</Button>}
                </div>
              </div>
            </div>
            {feedback && <div style={FB_STYLES[feedback.tone]} className="rounded-xl border px-3 py-2 text-xs break-all min-w-0" data-testid="delivery-action-feedback">{feedback.text}</div>}
            {(hasLocal || hasDrive || allFiles.length > 0) && (
              <div style={SURF_BOX} className="rounded-xl border px-3.5 py-2.5 space-y-1.5 min-w-0" data-testid="artifact-banner">
                <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                    <FolderOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--stelaxis-green)' }} />
                    <span data-testid="artifact-copy-badge"><Badge tone={hasLocal || hasDrive ? 'success' : 'neutral'}>{copySourceLabel}</Badge></span>
                    {allFiles.length > 0 && <Badge tone="success" className="tabular-nums">{allFiles.length} 个权重</Badge>}
                  </div>
                  {hasLocal && !hasDrive && <Button type="button" variant="ghost" size="sm" onClick={() => copyPath(metrics.localOutputPath!)}><Copy className="w-3 h-3" />复制路径</Button>}
                  {!hasLocal && hasDrive && <Button type="button" variant="ghost" size="sm" onClick={() => copyPath(metrics.driveOutputPath!)}><Copy className="w-3 h-3" />复制路径</Button>}
                </div>
                {hasLocal && renderPathRow('artifact-local-path', '本机', metrics.localOutputPath!, hasDrive, '复制本机')}
                {hasDrive && renderPathRow('artifact-drive-path', 'Drive', metrics.driveOutputPath!, hasLocal, '复制 Drive')}
                {driveWarnOnlyLocal && <div className="flex items-start gap-1.5 text-[11px] break-words" style={{ color: 'var(--stelaxis-amber)' }} data-testid="artifact-drive-fallback-note"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /><span>Drive 同步或最终刷新失败，请以本机副本为准</span></div>}
                {!hasLocal && hasDrive && run.status === 'completed' && <div className="text-[11px] break-words" style={{ color: 'var(--stelaxis-text-secondary)' }} data-testid="artifact-local-fallback-note">本地回传未成功，请以 Drive 副本为准</div>}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
};
