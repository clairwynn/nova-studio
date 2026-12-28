import type { CloudDownloadProgress, CloudDownloadStage, ModelAssetSource, PluginContext } from '@stelaxis/plugin-sdk';
import type { DownloadBannerStage, DownloadBannerState, TrainerPreflightRunMetrics } from './preflightTypes.js';

const BYTES_PER_MB = 1024 ** 2;
const BYTES_PER_GB = 1024 ** 3;
const TOKEN_PATTERN_RE =
  /(?<![A-Za-z0-9_])(?:hf_[A-Za-z0-9_-]{4,}|civitai_[A-Za-z0-9_-]{4,}|ms_[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{4,}|AKIA[0-9A-Z]{16})/gi;
const AUTH_HEADER_RE = /\bAuthorization\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?[^\s,;'"`)]+/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[^\s,;'"`)]+/gi;
const KV_SECRET_RE = /\b((?:(?:hf|civitai|modelscope|api|access|auth)[_-]?)?(?:token|api_?key|secret|password|passwd))\s*([:=])\s*[^\s,;'"`&)]+/gi;
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;
const QUERY_PARAM_VALUE_RE = /([?&][^=&\s#'"]+=)[^&\s#'"]+/g;
const URL_QUERY_OR_HASH_RE = /(https?:\/\/[^\s?#]+)[?#][^\s]*/gi;

interface TrackedAssetEntry {
  key: string; taskId: string; assetRole: string; sourceLabel: string;
  downloadedBytes: number; totalBytes: number; speedBytesPerSec: number;
  cacheHit: boolean; stage: 'idle' | CloudDownloadStage;
}
export type DownloadSummaryInput = Omit<DownloadBannerState, 'summaryText'> & { summaryText?: string };
export interface AssetDownloadTrackerOptions {
  ctx: Pick<PluginContext, 'runs' | 'events'> & Partial<Pick<PluginContext, 'settings'>>;
  runId: string;
  assets?: readonly Pick<ModelAssetSource, 'role' | 'approxBytes' | 'repoOrUrl' | 'filename'>[];
  throttleMs?: number; secrets?: readonly (string | undefined)[]; now?: () => number;
}
export interface AssetDownloadCompletionInput {
  cacheHits?: number; downloadedBytes?: number; totalBytes?: number; elapsedMs?: number; speedBytesPerSec?: number;
}
export interface AssetDownloadTracker {
  handleProgress: (progress: CloudDownloadProgress) => void;
  onProgress: (progress: CloudDownloadProgress) => void;
  getState: () => DownloadBannerState;
  getAggregatedProgress: () => CloudDownloadProgress;
  flush: () => DownloadBannerState;
  complete: (result?: AssetDownloadCompletionInput) => DownloadBannerState;
  fail: (error?: string) => DownloadBannerState;
  skip: (reason?: string) => DownloadBannerState;
  dispose: () => void;
}

const finiteNonNeg = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const toGbFixed = (bytes: number): string => (finiteNonNeg(bytes) / BYTES_PER_GB).toFixed(1);
const formatElapsedSec = (elapsedMs: number): string => {
  const ms = finiteNonNeg(elapsedMs);
  if (ms === 0) return '0.0s';
  const sec = ms < 100 ? 0.1 : ms / 1000;
  return sec >= 100 ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`;
};

export function sanitizeDownloadText(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = typeof text === 'string' ? text : String(text ?? '');
  for (const raw of secrets) {
    const token = raw?.trim();
    if (!token || token.length < 4) continue;
    out = out.split(token).join('[REDACTED]');
    const encoded = encodeURIComponent(token);
    if (encoded !== token) out = out.split(encoded).join('[REDACTED]');
  }
  return out
    .replace(AUTH_HEADER_RE, 'Authorization: [REDACTED]').replace(BEARER_RE, '$1 [REDACTED]')
    .replace(KV_SECRET_RE, '$1$2[REDACTED]').replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(QUERY_PARAM_VALUE_RE, '$1[REDACTED]').replace(TOKEN_PATTERN_RE, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

export function sanitizeDownloadSourceLabel(label: string, secrets: readonly (string | undefined)[] = []): string {
  const cleaned = sanitizeDownloadText(label, secrets).replace(URL_QUERY_OR_HASH_RE, '$1').replace(/\?[^\s]+/g, '').trim();
  return cleaned.length > 160 ? cleaned.slice(0, 160) : cleaned;
}

function summarizeFailureReason(rawError: string | undefined, secrets: readonly (string | undefined)[]): string {
  if (!rawError) return '';
  const lines = rawError.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hasTb = lines.some((l) => /^Traceback\b/i.test(l));
  const clean = lines.filter((l) => !/^Traceback\b/i.test(l) && !/^File\s+"/.test(l) && !/^\^+$/.test(l));
  const safe = sanitizeDownloadText(hasTb ? (clean[clean.length - 1] ?? '') : (clean[0] ?? ''), secrets);
  return safe.length > 80 ? `${safe.slice(0, 80)}...` : safe;
}

export function formatBytesGb(bytes: number): string { return `${toGbFixed(bytes)} GB`; }
export function formatSpeedMbPerSec(bytesPerSec: number): string {
  const mb = finiteNonNeg(bytesPerSec) / BYTES_PER_MB;
  return mb <= 0 ? '0 MB/s' : mb >= 10 ? `${Math.round(mb)} MB/s` : `${Math.max(0.1, mb).toFixed(1)} MB/s`;
}

export function formatDownloadSummaryText(state: DownloadSummaryInput): string {
  const dl = finiteNonNeg(state.downloadedBytes), total = finiteNonNeg(state.totalBytes), speed = finiteNonNeg(state.speedBytesPerSec);
  const cacheHits = Math.max(0, Math.round(finiteNonNeg(state.cacheHits)));
  const totalAssets = Math.max(0, Math.round(finiteNonNeg(state.totalAssets)));
  const fullHit = state.cacheHit || (cacheHits > 0 && totalAssets > 0 && cacheHits >= totalAssets && dl === 0);
  if (state.stage === 'skipped') return '已跳过云端预下载，由训练引擎按原始模型源拉取';
  if (state.stage === 'failed') return '底模下载失败';
  if (state.stage === 'idle') return '准备拉取训练底模';
  if (state.stage === 'checking_cache') return '正在检查底模缓存';
  if (state.stage === 'linking') return fullHit || cacheHits > 0 ? '底模缓存命中 · 正在加载' : '正在链接底模文件';
  if (state.stage === 'verifying') return total > 0 ? `底模校验中 · ${formatBytesGb(total)}` : '底模校验中';
  if (state.stage === 'done') {
    if (fullHit) return `底模缓存命中 · ${formatElapsedSec(state.elapsedMs)} 就绪`;
    if (cacheHits > 0 && totalAssets > cacheHits) {
      return total > 0 ? `底模就绪 · ${formatBytesGb(total)}（缓存命中 ${cacheHits}/${totalAssets}）` : `底模就绪 · 缓存命中 ${cacheHits}/${totalAssets}`;
    }
    if (total > 0) return state.elapsedMs > 0 ? `底模就绪 · ${formatBytesGb(total)} · ${formatElapsedSec(state.elapsedMs)}` : `底模就绪 · ${formatBytesGb(total)}`;
    return '底模就绪';
  }
  const speedPart = speed > 0 ? ` · ${formatSpeedMbPerSec(speed)}` : '';
  return total > 0 ? `底模下载 · ${toGbFixed(dl)} / ${toGbFixed(total)} GB${speedPart}` : dl > 0 ? `底模下载 · ${formatBytesGb(dl)}${speedPart}` : '底模下载中';
}

function resolveAggregateStage(
  entries: readonly TrackedAssetEntry[], forced: DownloadBannerStage | null, cacheHits: number, dlBytes: number,
): DownloadBannerStage {
  if (forced === 'failed' || entries.some((e) => e.stage === 'failed')) return 'failed';
  if (forced === 'skipped') return 'skipped';
  if (entries.length === 0) return forced ?? 'idle';
  if (forced === 'done' || entries.every((e) => e.stage === 'done')) return 'done';
  for (const s of ['downloading', 'verifying', 'linking', 'checking_cache'] as const) {
    if (entries.some((e) => e.stage === s)) return s;
  }
  return entries.some((e) => e.stage === 'done') ? (cacheHits > 0 && dlBytes === 0 ? 'linking' : 'downloading') : 'idle';
}

function collectSecrets(opts: AssetDownloadTrackerOptions): string[] {
  const list: (string | undefined)[] = [...(opts.secrets ?? [])];
  try {
    if (opts.ctx.settings) list.push(opts.ctx.settings.getCore<string>('hfToken', ''), opts.ctx.settings.getCore<string>('civitaiToken', ''));
  } catch { /* ignore */ }
  return list.map((s) => s?.trim() ?? '').filter((s) => s.length >= 4);
}

export function createAssetDownloadTracker(opts: AssetDownloadTrackerOptions): AssetDownloadTracker {
  const { ctx, runId } = opts;
  const throttleMs = Math.max(0, Number.isFinite(opts.throttleMs) ? (opts.throttleMs as number) : 200);
  const secrets = collectSecrets(opts), now = opts.now ?? (() => Date.now()), startedAt = now();
  const entries: TrackedAssetEntry[] = (opts.assets ?? []).map((a, idx) => ({
    key: `seed:${idx}:${a.role}`, taskId: '', assetRole: a.role,
    sourceLabel: sanitizeDownloadSourceLabel(a.filename || a.repoOrUrl || a.role, secrets),
    downloadedBytes: 0, totalBytes: finiteNonNeg(a.approxBytes), speedBytesPerSec: 0, cacheHit: false, stage: 'idle',
  }));
  let latestTaskId = `dl-${runId}`, currentRole = entries[0]?.assetRole, currentSource = entries[0]?.sourceLabel;
  let forcedStage: DownloadBannerStage | null = null, forcedSummaryText: string | null = null;
  let override: AssetDownloadCompletionInput | null = null;
  let lastEmittedAt = -Infinity, lastEmittedStage: DownloadBannerStage | null = null, lastEmittedCacheHits = -1;
  let dirty = false, pendingTimer: ReturnType<typeof setTimeout> | null = null;
  const clearPendingTimer = (): void => { if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null; } };

  const buildSnapshot = (): { banner: DownloadBannerState; progress: CloudDownloadProgress } => {
    let dlSum = 0, totalSum = 0, speedSum = 0, cacheHits = 0, anyNonCache = false;
    for (const e of entries) {
      dlSum += e.downloadedBytes; totalSum += e.totalBytes;
      if (e.stage === 'downloading') speedSum += e.speedBytesPerSec;
      if (e.cacheHit) cacheHits += 1;
      else if (e.downloadedBytes > 0 || e.stage === 'downloading' || e.stage === 'failed') anyNonCache = true;
    }
    if (override?.cacheHits !== undefined) cacheHits = Math.max(cacheHits, Math.round(finiteNonNeg(override.cacheHits)));
    if (override?.downloadedBytes !== undefined) dlSum = Math.max(dlSum, finiteNonNeg(override.downloadedBytes));
    if (override?.totalBytes !== undefined) totalSum = Math.max(totalSum, finiteNonNeg(override.totalBytes));
    if (totalSum > 0 && dlSum > totalSum) totalSum = dlSum;
    const totalAssets = Math.max(entries.length, cacheHits);
    const stage = resolveAggregateStage(entries, forcedStage, cacheHits, dlSum);
    const cacheHit = stage === 'done'
      ? totalAssets > 0 && cacheHits >= totalAssets && dlSum === 0
      : stage === 'linking' ? cacheHits > 0 && dlSum === 0 && !anyNonCache : false;
    const elapsedMs = override?.elapsedMs !== undefined ? finiteNonNeg(override.elapsedMs) : Math.max(0, now() - startedAt);
    const effSpeed = stage === 'downloading' ? speedSum
      : stage === 'done' && !cacheHit && override?.speedBytesPerSec !== undefined ? finiteNonNeg(override.speedBytesPerSec) : 0;
    const base: DownloadSummaryInput = {
      stage, cacheHit, cacheHits, totalAssets, downloadedBytes: dlSum, totalBytes: totalSum, speedBytesPerSec: effSpeed, elapsedMs,
      ...(currentRole ? { currentRole } : {}), ...(currentSource ? { currentSource } : {}),
    };
    const banner: DownloadBannerState = { ...base, summaryText: forcedSummaryText ?? formatDownloadSummaryText(base) };
    const cloudStage: CloudDownloadStage = stage === 'idle' ? 'checking_cache' : stage === 'skipped' ? 'done' : stage;
    const progress: CloudDownloadProgress = {
      taskId: latestTaskId, assetRole: currentRole || 'model', sourceLabel: currentSource || '底模资产',
      downloadedBytes: banner.downloadedBytes, totalBytes: banner.totalBytes, speedBytesPerSec: banner.speedBytesPerSec,
      cacheHit: banner.cacheHit, stage: cloudStage,
    };
    return { banner, progress };
  };

  const emitSnapshot = (emitEvent: boolean, clearProgress = false): DownloadBannerState => {
    clearPendingTimer();
    const { banner, progress } = buildSnapshot();
    const metrics: TrainerPreflightRunMetrics = {
      downloadProgress: clearProgress ? null : { ...progress }, downloadSummary: { ...banner }, message: banner.summaryText,
    };
    ctx.runs.updateRun(runId, { metrics });
    if (emitEvent) ctx.events.emit({ type: 'storage.download.progress', runId, progress: { ...progress } });
    lastEmittedAt = now(); lastEmittedStage = banner.stage; lastEmittedCacheHits = banner.cacheHits; dirty = false;
    return { ...banner };
  };

  const handleProgress = (raw: CloudDownloadProgress): void => {
    if (forcedStage === 'skipped') return;
    const taskId = raw.taskId?.trim() || latestTaskId, role = raw.assetRole?.trim() || 'model', key = `${taskId}::${role}`;
    let entry = entries.find((e) => e.key === key) ?? entries.find((e) => !e.taskId && e.assetRole === role);
    if (entry) { entry.key = key; entry.taskId = taskId; }
    else { entry = { key, taskId, assetRole: role, sourceLabel: role, downloadedBytes: 0, totalBytes: 0, speedBytesPerSec: 0, cacheHit: false, stage: 'idle' }; entries.push(entry); }
    const prevStage = entry.stage, safeSource = sanitizeDownloadSourceLabel(raw.sourceLabel || role, secrets);
    const rawDl = finiteNonNeg(raw.downloadedBytes), rawTot = finiteNonNeg(raw.totalBytes), rawSpd = finiteNonNeg(raw.speedBytesPerSec);
    latestTaskId = taskId; currentRole = role;
    if (safeSource) { entry.sourceLabel = safeSource; currentSource = safeSource; }
    if (rawTot > 0) entry.totalBytes = Math.max(rawTot, rawDl);
    if (raw.cacheHit) entry.cacheHit = true;
    else if (raw.stage === 'downloading') entry.cacheHit = false;
    if (entry.cacheHit) { entry.downloadedBytes = 0; entry.speedBytesPerSec = 0; }
    else {
      if (rawDl > 0) entry.downloadedBytes = Math.max(entry.downloadedBytes, rawDl);
      else if (raw.stage === 'done' && entry.totalBytes > 0) entry.downloadedBytes = Math.max(entry.downloadedBytes, entry.totalBytes);
      if (entry.totalBytes > 0 && entry.downloadedBytes > entry.totalBytes) entry.totalBytes = entry.downloadedBytes;
      entry.speedBytesPerSec = raw.stage === 'downloading' ? rawSpd : 0;
    }
    entry.stage = raw.stage; forcedSummaryText = null;
    const { banner } = buildSnapshot(), t = now();
    const mustFlush = lastEmittedAt === -Infinity || throttleMs <= 0 || prevStage !== raw.stage || banner.stage !== lastEmittedStage
      || banner.cacheHits !== lastEmittedCacheHits || raw.stage === 'done' || raw.stage === 'failed' || t - lastEmittedAt >= throttleMs;
    if (mustFlush) { emitSnapshot(true); return; }
    dirty = true;
    if (pendingTimer === null) {
      pendingTimer = setTimeout(() => { pendingTimer = null; if (dirty) emitSnapshot(true); }, Math.max(1, throttleMs - (t - lastEmittedAt)));
      pendingTimer.unref?.();
    }
  };

  return {
    handleProgress, onProgress: handleProgress, getState: () => buildSnapshot().banner, getAggregatedProgress: () => buildSnapshot().progress,
    flush: () => { clearPendingTimer(); return dirty || (lastEmittedAt === -Infinity && entries.length > 0) ? emitSnapshot(forcedStage !== 'skipped', forcedStage === 'skipped') : buildSnapshot().banner; },
    complete: (result) => { forcedStage = 'done'; forcedSummaryText = null; override = result ?? {}; for (const e of entries) { e.speedBytesPerSec = 0; e.stage = 'done'; } return emitSnapshot(true); },
    fail: (error) => { forcedStage = 'failed'; const reason = summarizeFailureReason(error, secrets); forcedSummaryText = reason ? `底模下载失败：${reason}` : '底模下载失败'; for (const e of entries) e.speedBytesPerSec = 0; return emitSnapshot(true); },
    skip: (reason) => { forcedStage = 'skipped'; forcedSummaryText = reason ? (sanitizeDownloadText(reason, secrets) || null) : null; return emitSnapshot(false, true); },
    dispose: clearPendingTimer,
  };
}
