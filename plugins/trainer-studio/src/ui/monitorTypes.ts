import type { CloudDownloadProgress, CloudDownloadStage, GpuTier, LossHistoryPoint, ModelProfileDtype, RunRecord, RunStatus, SampleImageEvent, TrainingDiagnostic } from '@stelaxis/plugin-sdk';
import type { AssetPrepSummary, DownloadBannerState, PreflightActionHint, SmokeTestResult, TrainerPreflightReport } from '../preflightTypes.js';
import { createDefaultWizardState, DEFAULT_GPU_TIERS, MANAGED_ADVANCED_FIELD_KEYS, type WizardFormState } from './wizardTypes.js';

export const ACTIVE_TRAIN_STATUSES: readonly RunStatus[] = ['grabbing', 'preflight', 'downloading', 'mounting', 'awaiting_auth', 'uploading', 'installing', 'running', 'finishing', 'cancelling'];
const ACTIVE_STATUS_SET: ReadonlySet<string> = new Set(ACTIVE_TRAIN_STATUSES);
export const isActiveTrainStatus = (status: string): boolean => ACTIVE_STATUS_SET.has(status);
export type PipelineStageId = 'grabbing' | 'preflight' | 'downloading' | 'installing' | 'running' | 'finishing';
export type PipelineStageState = 'completed' | 'active' | 'pending' | 'error' | 'stopped';
export interface PipelineStageDef { id: PipelineStageId; label: string }
export interface ResolvedPipelineStage extends PipelineStageDef { state: PipelineStageState }
export const TRAIN_PIPELINE_STAGES: readonly PipelineStageDef[] = [
  { id: 'grabbing', label: '抢卡' }, { id: 'preflight', label: '预检' }, { id: 'downloading', label: '下载' },
  { id: 'installing', label: '安装' }, { id: 'running', label: '训练' }, { id: 'finishing', label: '交付' },
];
export type RunDownloadSummary = DownloadBannerState | AssetPrepSummary;
export type RunFailureKind = 'disconnect' | 'oom' | 'cancelled' | 'delivery_failed' | 'other';
export type DeliveryTargetId = 'local' | 'remote_drive' | 'storage_local' | 'comfy_lora' | 'cloud_drive';
export interface SyncedCheckpointRecord { step: number; remotePath: string; localPath: string; fileName: string; sha256: string; bytes: number; syncedAt: number; verified: true; remoteSignature?: string }
export interface RunDeliveryState {
  deliveryVerified: boolean; archivedAllRequiredTargets: boolean; requiredTargets: DeliveryTargetId[]; completedTargets: DeliveryTargetId[];
  failedTargets: Array<{ target: DeliveryTargetId; error: string }>; manifestPath?: string; primaryWeight?: { file: string; bytes: number; sha256: string };
  totalWeightBytes?: number; loraFiles: string[]; comfyImported: boolean; deliveredEventEmitted: boolean; retryable: boolean; deliveredAt?: string;
}
export interface OpenFolderResponse { ok?: boolean; runId?: string; path?: string; opened?: boolean; mode?: string; error?: string }
export interface RetryDeliveryResponse { ok?: boolean; runId?: string; alreadyDelivered?: boolean; deliveryState?: RunDeliveryState; run?: RunRecord; error?: string }
export interface RunMetricsExtended {
  step?: number; totalSteps?: number; loss?: number; lr?: number; vramUsedGb?: number; gpuVramGb?: number;
  speedText?: string; message?: string; authUrl?: string; authAccountEmail?: string; localOutputPath?: string; driveOutputPath?: string;
  autoStopped?: boolean; lossHistory?: LossHistoryPoint[]; samples?: SampleImageEvent[]; preflightOk?: boolean; oomDetected?: boolean;
  latestCheckpoint?: string; latestCheckpointPath?: string; lastSyncedCheckpoint?: SyncedCheckpointRecord | null;
  failureKind?: RunFailureKind; relayEligible?: boolean; recoveryTriggeredKey?: string; deliveryState?: RunDeliveryState | null; trainingDiagnostic?: TrainingDiagnostic | null;
  gracefulStopRequested?: boolean; preflightReport?: TrainerPreflightReport | null;
  downloadProgress?: CloudDownloadProgress | null; downloadSummary?: RunDownloadSummary | null; smokeSummary?: SmokeTestResult | null; preflightAction?: PreflightActionHint | null;
}
export interface SamplePreviewItem { key: string; runId: string; step: number; promptIndex: number; file: string; url: string; remotePath: string; createdAt: number }
export interface SampleStepGroup { step: number; items: SamplePreviewItem[] }
export interface HistoryCheckpointInfo { path: string; fileName: string; sizeBytes: number; mtimeMs: number; step?: number }
export interface RunHistoryItem {
  run: RunRecord; latestCheckpoint?: HistoryCheckpointInfo | string | null; localOutputPath?: string | null; localOutputExists?: boolean;
  canResume: boolean; resumeBlockedReason?: string; resumeDisabledReason?: string;
  supportsResume?: boolean; supportsMidSampling?: boolean; supportsGracefulStop?: boolean; sampleCount: number; lossHistory: LossHistoryPoint[];
}
export interface RunHistoryResponse { ok?: boolean; runs?: RunHistoryItem[]; items?: RunHistoryItem[] }
export interface RunConfigPatchResponse {
  ok?: boolean; mode?: 'resume' | 'reproduce'; runId?: string; checkpoint?: HistoryCheckpointInfo | null;
  resumeCheckpointPath?: string; wizardPatch?: Record<string, unknown>; config?: Record<string, unknown>; error?: string;
}
export interface InterventionActionResponse {
  ok?: boolean; error?: string; message?: string; runId?: string; gracefulStopRequested?: boolean; requested?: boolean;
  stopSessionRequested?: boolean; sessionProtected?: boolean; protectedReason?: 'protected_gpu' | 'reused_session' | string;
  sample?: SampleImageEvent & { previewUrl?: string; file?: string }; previewUrl?: string;
}
export interface ApplyRunConfigOptions { mode?: 'reproduce' | 'resume' | 'diagnostic'; resumeCheckpointPath?: string; engineId?: string | null; providerId?: string }

const PROTECTED_GPU_RE = /\bG4\b|RTX\s*PRO\s*6000/i;
const GPU_SET: ReadonlySet<string> = new Set(['T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1', 'CPU']);
const DTYPE_SET: ReadonlySet<string> = new Set(['bf16', 'fp16', 'fp32']);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_EXTRA_KEYS: ReadonlySet<string> = new Set(['useCloudCache', 'preferMirror', 'driveOutputDir']);
const DL_STAGES: ReadonlySet<string> = new Set<CloudDownloadStage>(['checking_cache', 'downloading', 'verifying', 'linking', 'done', 'failed']);
const TOKEN_PAT_RE = /(?<![A-Za-z0-9_])(?:hf_[A-Za-z0-9_-]{4,}|civitai_[A-Za-z0-9_-]{4,}|ms_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{6,})/g;
const BEARER_RE = /\b(?:Authorization\s*[:=]\s*)?(?:Bearer|Basic)\s+[^\s,;'"`]+/gi;
const ENV_SECRET_RE = /\b((?:HF|CIVITAI|MODELSCOPE|API|ACCESS|AUTH)_(?:TOKEN|KEY|SECRET)\s*[:=]\s*)[^\s,;'"`&]+/gi;
const QUERY_SECRET_RE = /([?&][^=&\s#'"]+=)[^&\s#'"]+/g;
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;
const STATUS_LABELS: Readonly<Record<string, string>> = {
  idle: '空闲', grabbing: '抢卡中', preflight: '预检中', downloading: '下载中', mounting: '挂载中', awaiting_auth: '待授权',
  uploading: '上传中', installing: '安装中', running: '训练中', finishing: '交付中', cancelling: '中止中', completed: '已完成', stopped: '已停止', failed: '失败',
};

export const getRunStatusLabel = (status: RunStatus | string): string => STATUS_LABELS[status] ?? status;
export const getRunStatusTone = (status: RunStatus | string): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' =>
  status === 'completed' ? 'success' : status === 'failed' ? 'danger' : status === 'awaiting_auth' || status === 'cancelling' ? 'warning' : isActiveTrainStatus(status) ? 'accent' : 'neutral';
export const getRunMetrics = (run: RunRecord): RunMetricsExtended => (run.metrics ?? {}) as RunMetricsExtended;
export const getCheckpointLabel = (ckpt: HistoryCheckpointInfo | string | null | undefined): string =>
  !ckpt ? '' : typeof ckpt === 'string' ? extractSampleFileName(ckpt) : (ckpt.fileName || extractSampleFileName(ckpt.path));

const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const fmtGb = (b: number): string => (nonNeg(b) / 1024 ** 3).toFixed(1);
const fmtSpeedMb = (bps: number): string => { const mb = nonNeg(bps) / 1024 ** 2; return mb <= 0 ? '' : mb >= 10 ? `${Math.round(mb)} MB/s` : `${Math.max(0.1, mb).toFixed(1)} MB/s`; };
const fmtElapsed = (ms: number): string => { const v = nonNeg(ms); if (v === 0) return '0.0s'; const s = v < 100 ? 0.1 : v / 1000; return s >= 100 ? `${Math.round(s)}s` : `${s.toFixed(1)}s`; };
const isBannerObj = (v: unknown): v is DownloadBannerState => Boolean(v && typeof v === 'object' && !Array.isArray(v) && 'stage' in v && 'summaryText' in v);
const isPrepObj = (v: unknown): v is AssetPrepSummary => Boolean(v && typeof v === 'object' && !Array.isArray(v) && 'ok' in v && 'cacheHits' in v && 'totalAssets' in v);

export const sanitizeDownloadText = (raw?: string | null): string => (typeof raw !== 'string' ? '' : raw.replace(BEARER_RE, '[REDACTED]').replace(ENV_SECRET_RE, '$1[REDACTED]').replace(URL_USERINFO_RE, '$1[REDACTED]@').replace(QUERY_SECRET_RE, '$1[REDACTED]').replace(TOKEN_PAT_RE, '[REDACTED]').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim());
export function sanitizeDownloadProgress(raw: CloudDownloadProgress | null | undefined): CloudDownloadProgress | null {
  if (!raw || typeof raw !== 'object' || typeof raw.stage !== 'string' || !DL_STAGES.has(raw.stage)) return null;
  const src = sanitizeDownloadText(raw.sourceLabel).replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1').slice(0, 160), dl = nonNeg(raw.downloadedBytes);
  return {
    taskId: typeof raw.taskId === 'string' && raw.taskId.trim() ? raw.taskId.trim() : 'dl-task',
    assetRole: typeof raw.assetRole === 'string' && raw.assetRole.trim() ? raw.assetRole.trim() : 'model',
    sourceLabel: src || '底模资产', downloadedBytes: dl, totalBytes: Math.max(nonNeg(raw.totalBytes), dl),
    speedBytesPerSec: nonNeg(raw.speedBytesPerSec), cacheHit: Boolean(raw.cacheHit), stage: raw.stage as CloudDownloadStage,
  };
}
function buildDownloadSummaryLine(s: Omit<DownloadBannerState, 'summaryText'>): string {
  const fullCache = s.cacheHit || (s.cacheHits > 0 && s.totalAssets > 0 && s.cacheHits >= s.totalAssets && s.downloadedBytes === 0);
  if (s.stage === 'skipped') return '已跳过云端预下载，由训练引擎按原始模型源拉取';
  if (s.stage === 'failed') return '底模下载失败';
  if (s.stage === 'checking_cache') return '正在检查底模缓存';
  if (s.stage === 'verifying') return s.totalBytes > 0 ? `底模校验中 · ${fmtGb(s.totalBytes)} GB` : '底模校验中';
  if (s.stage === 'linking') return fullCache || s.cacheHits > 0 ? '底模缓存命中 · 正在加载' : '正在链接底模文件';
  if (s.stage === 'done') return fullCache ? `底模缓存命中 · ${fmtElapsed(s.elapsedMs)} 就绪` : s.totalBytes > 0 ? `底模就绪 · ${fmtGb(s.totalBytes)} GB${s.elapsedMs > 0 ? ` · ${fmtElapsed(s.elapsedMs)}` : ''}` : '底模就绪';
  const spd = fmtSpeedMb(s.speedBytesPerSec);
  if (s.totalBytes > 0) return `底模下载 · ${fmtGb(s.downloadedBytes)} / ${fmtGb(s.totalBytes)} GB${spd ? ` · ${spd}` : ''}`;
  return s.downloadedBytes > 0 ? `底模下载 · ${fmtGb(s.downloadedBytes)} GB${spd ? ` · ${spd}` : ''}` : '底模下载中';
}
function bannerFromProgress(p: CloudDownloadProgress, sum: DownloadBannerState | AssetPrepSummary | null, overrideText?: string): DownloadBannerState {
  const base: Omit<DownloadBannerState, 'summaryText'> = {
    stage: p.stage, cacheHit: p.cacheHit, cacheHits: p.cacheHit ? Math.max(1, nonNeg(sum?.cacheHits)) : nonNeg(sum?.cacheHits),
    totalAssets: Math.max(1, nonNeg(sum?.totalAssets)), downloadedBytes: p.downloadedBytes, totalBytes: p.totalBytes,
    speedBytesPerSec: p.stage === 'downloading' ? p.speedBytesPerSec : 0, elapsedMs: nonNeg(sum?.elapsedMs), currentRole: p.assetRole, currentSource: p.sourceLabel,
  };
  return { ...base, summaryText: overrideText || buildDownloadSummaryLine(base) };
}
export function formatDownloadBannerFromMetrics(run: RunRecord | null | undefined, liveProgress?: CloudDownloadProgress | null): DownloadBannerState | null {
  const m = run ? getRunMetrics(run) : ({} as RunMetricsExtended), rawSum: unknown = m.downloadSummary;
  const bannerSum = isBannerObj(rawSum) ? rawSum : null, prepSum = !bannerSum && isPrepObj(rawSum) ? rawSum : null;
  const strSum = typeof rawSum === 'string' ? sanitizeDownloadText(rawSum) : '', status = run?.status ?? 'idle';
  const live = sanitizeDownloadProgress(liveProgress), persisted = sanitizeDownloadProgress(m.downloadProgress);
  const sumTerminal = Boolean(bannerSum && (bannerSum.stage === 'done' || bannerSum.stage === 'skipped' || bannerSum.stage === 'failed'));
  const activeProg = live && (status === 'downloading' || !sumTerminal) ? live : status === 'downloading' && persisted && persisted.stage !== 'done' ? persisted : null;
  if (activeProg) return bannerFromProgress(activeProg, bannerSum ?? prepSum);
  if (bannerSum) {
    const safeSrc = sanitizeDownloadText(bannerSum.currentSource);
    return { ...bannerSum, cacheHits: nonNeg(bannerSum.cacheHits), totalAssets: nonNeg(bannerSum.totalAssets), downloadedBytes: nonNeg(bannerSum.downloadedBytes), totalBytes: nonNeg(bannerSum.totalBytes), speedBytesPerSec: nonNeg(bannerSum.speedBytesPerSec), elapsedMs: nonNeg(bannerSum.elapsedMs), ...(safeSrc ? { currentSource: safeSrc } : {}), summaryText: sanitizeDownloadText(bannerSum.summaryText) || buildDownloadSummaryLine(bannerSum) };
  }
  if (prepSum) {
    const cacheHit = prepSum.ok && !prepSum.skipped && prepSum.cacheHits > 0 && prepSum.downloadedBytes === 0;
    const stage: DownloadBannerState['stage'] = prepSum.skipped ? 'skipped' : prepSum.ok ? 'done' : 'failed';
    const base: Omit<DownloadBannerState, 'summaryText'> = { stage, cacheHit, cacheHits: nonNeg(prepSum.cacheHits), totalAssets: nonNeg(prepSum.totalAssets), downloadedBytes: nonNeg(prepSum.downloadedBytes), totalBytes: nonNeg(prepSum.totalBytes), speedBytesPerSec: nonNeg(prepSum.speedBytesPerSec), elapsedMs: nonNeg(prepSum.elapsedMs) };
    const custom = prepSum.skipped ? sanitizeDownloadText(prepSum.skippedReason) : !prepSum.ok ? sanitizeDownloadText(prepSum.error) : '';
    return { ...base, summaryText: custom || buildDownloadSummaryLine(base) };
  }
  if (persisted) return bannerFromProgress(persisted, null, strSum);
  if (strSum) {
    const cacheHit = /缓存命中/.test(strSum), stage: DownloadBannerState['stage'] = /失败/.test(strSum) ? 'failed' : /跳过/.test(strSum) ? 'skipped' : status === 'downloading' ? 'downloading' : 'done';
    return { stage, cacheHit, cacheHits: cacheHit ? 1 : 0, totalAssets: 1, downloadedBytes: 0, totalBytes: 0, speedBytesPerSec: 0, elapsedMs: 0, summaryText: strSum };
  }
  return status === 'downloading' ? { stage: 'checking_cache', cacheHit: false, cacheHits: 0, totalAssets: 0, downloadedBytes: 0, totalBytes: 0, speedBytesPerSec: 0, elapsedMs: 0, summaryText: '底模下载 · 准备拉取模型权重...' } : null;
}

function inferTerminalStageIndex(run: RunRecord): number {
  const m = getRunMetrics(run), msg = m.message ?? '';
  if (m.localOutputPath || m.driveOutputPath || m.deliveryState || /回传|产物|交付/.test(msg)) return 5;
  if ((typeof m.step === 'number' && m.step > 0) || typeof m.loss === 'number' || (m.lossHistory?.length ?? 0) > 0) return 4;
  if ((m.smokeSummary?.executed && m.smokeSummary.ok === false) || m.preflightReport?.blockingCheck?.phase === 'smoke' || /冒烟|安装|引擎|环境/.test(msg)) return 3;
  const dlFailed = m.downloadProgress?.stage === 'failed' || (isBannerObj(m.downloadSummary) && m.downloadSummary.stage === 'failed') || (isPrepObj(m.downloadSummary) && m.downloadSummary.ok === false);
  if (dlFailed || /下载|底模|缓存|上传|挂载|授权/.test(msg)) return 2;
  if (m.preflightOk === false || m.preflightReport?.ok === false || /预检/.test(msg)) return 1;
  return run.session ? 2 : 0;
}
export function resolvePipelineStages(run: RunRecord): ResolvedPipelineStage[] {
  const st = run.status, m = getRunMetrics(run);
  if (st === 'completed') return TRAIN_PIPELINE_STAGES.map((s) => ({ ...s, state: 'completed' }));
  if (st === 'idle') return TRAIN_PIPELINE_STAGES.map((s) => ({ ...s, state: 'pending' }));
  if (st === 'failed' || st === 'stopped') {
    const idx = inferTerminalStageIndex(run), term: PipelineStageState = st === 'failed' ? 'error' : 'stopped', preFail = idx === 1 && !run.session;
    return TRAIN_PIPELINE_STAGES.map((s, i) => ({ ...s, state: preFail && i === 0 ? 'pending' : i < idx ? 'completed' : i === idx ? term : 'pending' }));
  }
  if (st === 'preflight') { const hasSess = Boolean(run.session); return TRAIN_PIPELINE_STAGES.map((s, i) => ({ ...s, state: i === 1 ? 'active' : i === 0 && hasSess ? 'completed' : 'pending' })); }
  if (st === 'grabbing') { const preOk = m.preflightOk === true || (m.preflightReport?.phase === 'pre_acquire' && m.preflightReport.ok === true); return TRAIN_PIPELINE_STAGES.map((s, i) => ({ ...s, state: i === 0 ? 'active' : i === 1 && preOk ? 'completed' : 'pending' })); }
  const activeIdx = st === 'downloading' || st === 'mounting' || st === 'awaiting_auth' || st === 'uploading' ? 2 : st === 'installing' ? 3 : st === 'running' || st === 'cancelling' ? 4 : 5;
  return TRAIN_PIPELINE_STAGES.map((s, i) => ({ ...s, state: i < activeIdx ? 'completed' : i === activeIdx ? 'active' : 'pending' }));
}
export function isProtectedRunSession(run: RunRecord): { isG4: boolean; isReused: boolean; protected: boolean } {
  const hw = String(run.session?.hardware ?? run.config?.hardware ?? ''), gpuName = String(run.session?.gpuName ?? '');
  const isG4 = hw.trim().toUpperCase() === 'G4' || PROTECTED_GPU_RE.test(hw) || PROTECTED_GPU_RE.test(gpuName);
  const isReused = Boolean(run.session?.reused || (typeof run.config?.reuseSession === 'string' && run.config.reuseSession.trim()));
  return { isG4, isReused, protected: isG4 || isReused };
}
export function parseSpeedSecPerIter(speedText?: string): number | null {
  if (typeof speedText !== 'string' || !speedText.trim()) return null;
  const s = speedText.match(/([0-9]+(?:\.[0-9]+)?)\s*s\s*\/\s*it/i);
  if (s) { const v = Number(s[1]); return Number.isFinite(v) && v > 0 ? v : null; }
  const it = speedText.match(/([0-9]+(?:\.[0-9]+)?)\s*it\s*\/\s*s/i);
  return it && Number.isFinite(Number(it[1])) && Number(it[1]) > 0 ? 1 / Number(it[1]) : null;
}
export function formatEtaShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${h}h`;
}
export function computeRemainingSeconds(step?: number, totalSteps?: number, speedText?: string): number | null {
  if (typeof step !== 'number' || typeof totalSteps !== 'number' || !Number.isFinite(step) || !Number.isFinite(totalSteps) || totalSteps <= 0 || step >= totalSteps) return null;
  const sec = parseSpeedSecPerIter(speedText); return sec ? (totalSteps - Math.max(0, step)) * sec : null;
}
export const formatStepMetric = (step?: number, totalSteps?: number): string => {
  const s = typeof step === 'number' && Number.isFinite(step) ? Math.max(0, Math.round(step)) : null;
  const t = typeof totalSteps === 'number' && Number.isFinite(totalSteps) && totalSteps > 0 ? Math.round(totalSteps) : null;
  return t !== null ? `${s ?? 0} / ${t}` : s !== null ? `${s}` : '--';
};
export const formatLossMetric = (loss?: number): string => (typeof loss === 'number' && Number.isFinite(loss) ? loss.toFixed(4) : '--');
export function formatSpeedMetric(speedText?: string, step?: number, totalSteps?: number): { primary: string; etaText: string; combined: string } {
  const primary = typeof speedText === 'string' && speedText.trim() ? speedText.trim() : '--';
  const rem = computeRemainingSeconds(step, totalSteps, speedText), etaText = rem !== null ? `剩 ${formatEtaShort(rem)}` : '';
  return { primary, etaText, combined: primary !== '--' && etaText ? `${primary} · ${etaText}` : primary };
}
export function resolveRunGpuVramGb(run: RunRecord): number | null {
  const m = getRunMetrics(run);
  if (typeof m.gpuVramGb === 'number' && Number.isFinite(m.gpuVramGb) && m.gpuVramGb > 0) return m.gpuVramGb;
  if (typeof run.config?.gpuVramGb === 'number' && Number.isFinite(run.config.gpuVramGb) && run.config.gpuVramGb > 0) return run.config.gpuVramGb;
  const hw = String(run.session?.hardware ?? run.config?.hardware ?? '').toUpperCase();
  return hw === 'A100' && run.config?.highMem === true ? 80 : (DEFAULT_GPU_TIERS.find((g) => g.tier === hw)?.vramGb ?? null);
}
export const formatVramMetric = (vramUsedGb?: number, totalVramGb?: number | null): string => {
  const used = typeof vramUsedGb === 'number' && Number.isFinite(vramUsedGb) && vramUsedGb >= 0 ? vramUsedGb : null;
  const total = typeof totalVramGb === 'number' && Number.isFinite(totalVramGb) && totalVramGb > 0 ? totalVramGb : null;
  return used !== null && total !== null ? `${used.toFixed(1)} / ${total.toFixed(1)} GB` : used !== null ? `${used.toFixed(1)} GB` : total !== null ? `-- / ${total.toFixed(1)} GB` : '--';
};
export const toSparklinePoints = (lossHistory?: readonly LossHistoryPoint[]): Array<{ x: number; y: number }> => {
  if (!Array.isArray(lossHistory) || lossHistory.length === 0) return [];
  const valid = lossHistory.filter((p): p is LossHistoryPoint => Boolean(p && Number.isFinite(p.step) && Number.isFinite(p.loss)));
  return (valid.length > 200 ? valid.slice(-200) : valid).map((p) => ({ x: p.step, y: p.loss }));
};
export const formatTimestampShort = (ts?: number | null): string => {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '--';
  const d = new Date(ts), p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
export const extractSampleFileName = (localPreviewPath?: string, remotePath?: string): string => {
  const src = (localPreviewPath || remotePath || '').trim(); if (!src) return '';
  const raw = ((src.split(/[?#]/)[0] ?? '').split(/[\\/]/).filter(Boolean)).pop() ?? '';
  try { return decodeURIComponent(raw); } catch { return raw; }
};
export const buildSamplePreviewUrl = (apiBase: string, pluginId: string, runId: string, file: string): string =>
  `${apiBase ? apiBase.replace(/\/+$/, '') : ''}/api/plugins/${pluginId}/runs/${encodeURIComponent(runId)}/samples/${encodeURIComponent(file)}`;
export function extractRunSamples(run: RunRecord, apiBase: string, pluginId: string): SamplePreviewItem[] {
  const raw = getRunMetrics(run).samples; if (!Array.isArray(raw)) return [];
  const seen = new Set<string>(), out: SamplePreviewItem[] = [];
  for (const s of raw) {
    const file = s && Number.isFinite(s.step) ? extractSampleFileName(s.localPreviewPath, s.remotePath) : '', key = file ? `${run.id}:${file}` : '';
    if (!file || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, runId: run.id, step: s.step, promptIndex: Number.isFinite(s.promptIndex) ? s.promptIndex : 0, file, url: buildSamplePreviewUrl(apiBase, pluginId, run.id, file), remotePath: s.remotePath || file, createdAt: Number.isFinite(s.createdAt) ? s.createdAt : 0 });
  }
  return out.sort((a, b) => a.step - b.step || a.promptIndex - b.promptIndex || a.createdAt - b.createdAt);
}
export function appendSampleFromEvent(
  prev: readonly SamplePreviewItem[], ev: { runId: string; step: number; previewUrl: string; promptIndex?: number; remotePath?: string }, apiBase: string, pluginId: string,
): SamplePreviewItem[] {
  const file = extractSampleFileName(ev.previewUrl, ev.remotePath), key = file ? `${ev.runId}:${file}` : '';
  if (!file || prev.some((item) => item.key === key)) return [...prev];
  const prefix = apiBase ? apiBase.replace(/\/+$/, '') : '';
  const url = /^https?:\/\//i.test(ev.previewUrl) ? ev.previewUrl : ev.previewUrl.startsWith('/') ? `${prefix}${ev.previewUrl}` : buildSamplePreviewUrl(apiBase, pluginId, ev.runId, file);
  const next: SamplePreviewItem = { key, runId: ev.runId, step: Number.isFinite(ev.step) ? ev.step : 0, promptIndex: typeof ev.promptIndex === 'number' && Number.isFinite(ev.promptIndex) ? ev.promptIndex : prev.filter((p) => p.step === ev.step).length, file, url, remotePath: ev.remotePath || file, createdAt: Date.now() };
  return [...prev, next].sort((a, b) => a.step - b.step || a.promptIndex - b.promptIndex || a.createdAt - b.createdAt);
}
export const groupSamplesByStep = (samples: readonly SamplePreviewItem[]): SampleStepGroup[] => {
  const map = new Map<number, SamplePreviewItem[]>();
  for (const s of samples) { const list = map.get(s.step) ?? []; list.push(s); map.set(s.step, list); }
  return Array.from(map.entries()).sort((a, b) => a[0] - b[0]).map(([step, items]) => ({ step, items }));
};

const pickBool = (a: unknown, b: unknown, fb: boolean): boolean => (typeof a === 'boolean' ? a : typeof b === 'boolean' ? b : fb);
const pickPosInt = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.round(v) : fb);
const pickPosNum = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb);
const pickStr = (v: unknown, fb: string): string => (typeof v === 'string' ? v.trim() : fb);
const pickSeed = (a: unknown, b: unknown): number | null => { const r = a !== undefined ? a : b; return r === null || r === '' || r === undefined ? null : typeof r === 'number' && Number.isInteger(r) && r >= 0 && r <= 2_147_483_647 ? (r === 0 ? 0 : r) : null; };

export function applyRunConfigToWizardState(current: WizardFormState, rawConfig: Record<string, unknown> | null | undefined, opts: ApplyRunConfigOptions = {}): WizardFormState {
  const base = createDefaultWizardState({ providerId: current.providerId, datasetId: current.datasetId, datasetProviderId: current.datasetProviderId });
  const cfg = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {};
  const rawExtra = cfg.extraConfig && typeof cfg.extraConfig === 'object' && !Array.isArray(cfg.extraConfig) ? (cfg.extraConfig as Record<string, unknown>) : {};
  const extraConfig: Record<string, unknown> = {};
  for (const k of ['noiseScheduler', 'quantizeTe']) { if (cfg[k] !== undefined) extraConfig[k] = cfg[k]; }
  for (const [k, v] of Object.entries(rawExtra)) { if (!FORBIDDEN_KEYS.has(k) && !MANAGED_ADVANCED_FIELD_KEYS.has(k) && !STRIPPED_EXTRA_KEYS.has(k) && v !== undefined) extraConfig[k] = v; }
  const quantizeMode = pickStr(cfg.quantizeMode, '') || pickStr(rawExtra.quantizeMode, '') || (cfg.quantize === false || rawExtra.quantize === false ? 'none' : base.quantizeMode);
  const rawHw = pickStr(cfg.hardware, ''), rawDtype = pickStr(cfg.dtype, '') || pickStr(rawExtra.dtype, ''), profileId = pickStr(cfg.profileId, '');
  const rawPrompts = Array.isArray(cfg.samplePrompts) ? cfg.samplePrompts : Array.isArray(rawExtra.samplePrompts) ? rawExtra.samplePrompts : [];
  const minVramGb = typeof cfg.minVramGb === 'number' && Number.isFinite(cfg.minVramGb) && cfg.minVramGb >= 0 ? cfg.minVramGb : typeof cfg.minVramMib === 'number' && Number.isFinite(cfg.minVramMib) && cfg.minVramMib >= 0 ? Math.round((cfg.minVramMib / 1024) * 10) / 10 : base.minVramGb;
  const resumeCheckpointPath = opts.mode === 'reproduce' ? '' : opts.resumeCheckpointPath !== undefined ? opts.resumeCheckpointPath.trim() : pickStr(cfg.resumeCheckpointPath, '');
  return {
    ...base, datasetId: pickStr(cfg.datasetId, base.datasetId), datasetProviderId: pickStr(cfg.datasetProviderId, base.datasetProviderId),
    localDatasetPath: pickStr(cfg.localDatasetPath, ''), storageFavorite: pickStr(cfg.storageFavorite, ''), storageFavoriteIdentity: pickStr(cfg.storageFavoriteIdentity, ''), autoRelayOnDisconnect: cfg.autoRelayOnDisconnect === true,
    engineId: pickStr(cfg.engineId, '') || (opts.engineId ?? '') || current.engineId, profileId, recipeId: pickStr(cfg.recipeId, '') || profileId,
    jobName: pickStr(cfg.jobName, base.jobName) || base.jobName, triggerWord: typeof cfg.triggerWord === 'string' ? cfg.triggerWord.trim() : '',
    steps: pickPosInt(cfg.steps, base.steps), loraRank: pickPosInt(cfg.loraRank, base.loraRank), learningRate: pickPosNum(cfg.learningRate, base.learningRate),
    resolution: pickPosInt(cfg.resolution, base.resolution), batchSize: pickPosInt(cfg.batchSize, base.batchSize), gradAccum: pickPosInt(cfg.gradAccum, base.gradAccum),
    optimizer: pickStr(cfg.optimizer, '') || pickStr(rawExtra.optimizer, '') || base.optimizer, scheduler: pickStr(cfg.scheduler, '') || pickStr(rawExtra.scheduler, '') || base.scheduler,
    dtype: DTYPE_SET.has(rawDtype) ? (rawDtype as ModelProfileDtype) : base.dtype, seed: pickSeed(cfg.seed, rawExtra.seed), quantizeMode,
    cacheTextEmbeddings: pickBool(cfg.cacheTextEmbeddings, rawExtra.cacheTextEmbeddings, base.cacheTextEmbeddings),
    gradientCheckpointing: pickBool(cfg.gradientCheckpointing, rawExtra.gradientCheckpointing, base.gradientCheckpointing),
    saveEvery: pickPosInt(cfg.saveEvery, base.saveEvery), disableSampling: pickBool(cfg.disableSampling, rawExtra.disableSampling, base.disableSampling),
    sampleEvery: pickPosInt(cfg.sampleEvery, rawExtra.sampleEvery !== undefined ? pickPosInt(rawExtra.sampleEvery, base.sampleEvery) : base.sampleEvery),
    samplePrompts: rawPrompts.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean),
    resumeCheckpointPath, modelNameOrPath: pickStr(cfg.modelNameOrPath, '') || pickStr(rawExtra.modelNameOrPath, ''), extraConfig,
    providerId: pickStr(cfg.providerId, '') || opts.providerId || base.providerId, hardware: GPU_SET.has(rawHw) ? (rawHw as GpuTier) : base.hardware,
    highMem: pickBool(cfg.highMem, undefined, base.highMem), minVramGb, reuseSession: typeof cfg.reuseSession === 'string' ? cfg.reuseSession.trim() : '',
    retryIntervalSec: pickPosInt(cfg.retryIntervalSec, base.retryIntervalSec), maxAttempts: pickPosInt(cfg.maxAttempts, base.maxAttempts),
    useCloudCache: pickBool(cfg.useCloudCache, rawExtra.useCloudCache, base.useCloudCache), preferMirror: pickBool(cfg.preferMirror, rawExtra.preferMirror, base.preferMirror),
    useDrive: pickBool(cfg.useDrive, undefined, base.useDrive), driveSubdir: pickStr(cfg.driveSubdir, base.driveSubdir) || base.driveSubdir,
    autoStopOnFinish: pickBool(cfg.autoStopOnFinish, undefined, base.autoStopOnFinish),
    ...(opts.mode === 'diagnostic' ? { autoRetry: pickBool(cfg.autoRetry, undefined, true), expectedAccountId: pickStr(cfg.expectedAccountId, '') || undefined } : {}),
  };
}
