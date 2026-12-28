import {
  MAX_LOSS_HISTORY_POINTS,
  type CloudDownloadProgress,
  type CloudDownloadStage,
  type LossHistoryPoint,
  type RunRecord,
  type SampleImageEvent,
} from '@stelaxis/plugin-sdk';

type RunMetrics = RunRecord['metrics'];

const SPECIAL_KEYS: ReadonlySet<string> = new Set(['lossHistory', 'samples', 'preflightOk', 'downloadProgress']);
const DOWNLOAD_STAGES: ReadonlySet<string> = new Set<CloudDownloadStage>([
  'checking_cache', 'downloading', 'verifying', 'linking', 'done', 'failed',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function resolveMaxPoints(maxPoints: number): number {
  return isFiniteNum(maxPoints) && Math.floor(maxPoints) > 0
    ? Math.floor(maxPoints)
    : MAX_LOSS_HISTORY_POINTS;
}

function capHistory(points: LossHistoryPoint[], maxPoints = MAX_LOSS_HISTORY_POINTS): LossHistoryPoint[] {
  const limit = resolveMaxPoints(maxPoints);
  return points.length > limit ? points.slice(-limit) : points;
}

function toValidLossPoint(item: unknown): LossHistoryPoint | null {
  if (!isRecord(item) || !isFiniteNum(item.step) || !isFiniteNum(item.loss)) return null;
  const point: LossHistoryPoint = { step: item.step, loss: item.loss };
  if (isFiniteNum(item.ts)) point.ts = item.ts;
  for (const key of ['lr','vramUsedGb','gradNorm','gpuUtilPct','secondsPerStep'] as const) {
    const n=item[key];
    if (isFiniteNum(n) && n>=0 && (key!=='gpuUtilPct'||n<=100)) point[key]=n;
  }
  if (isRecord(item.lrMap)) {
    const rates=Object.entries(item.lrMap).filter((entry): entry is [string,number] =>
      /^[^\0\r\n]{1,128}$/.test(entry[0])&&!['__proto__','prototype','constructor'].includes(entry[0])&&
      isFiniteNum(entry[1])&&entry[1]>=0);
    if (rates.length) point.lrMap=Object.fromEntries(rates.slice(0,64));
  }
  if (isFiniteNum(item.validationLoss) && item.validationLoss >= 0) point.validationLoss = item.validationLoss;
  return point;
}

export function appendLossHistoryPoints(
  existing: readonly LossHistoryPoint[] | undefined,
  incoming: readonly LossHistoryPoint[],
  maxPoints = MAX_LOSS_HISTORY_POINTS,
): LossHistoryPoint[] {
  const limit = resolveMaxPoints(maxPoints);
  const next: LossHistoryPoint[] = [];
  if (Array.isArray(existing)) {
    for (const item of existing) {
      const point = toValidLossPoint(item);
      if (point) next.push(point);
    }
  }
  if (Array.isArray(incoming)) {
    for (const item of incoming) {
      const point = toValidLossPoint(item);
      if (!point) continue;
      const last = next[next.length - 1];
      if (!last || last.step !== point.step || last.loss !== point.loss) {
        next.push(point);
      } else if (point.validationLoss !== undefined) {
        last.validationLoss = point.validationLoss;
      }
    }
  }
  return capHistory(next, limit);
}

function normalizeLossHistory(raw: unknown): LossHistoryPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const valid: LossHistoryPoint[] = [];
  for (const item of raw) {
    const point = toValidLossPoint(item);
    if (point) valid.push(point);
  }
  return capHistory(valid);
}

function normalizeSamples(raw: unknown): SampleImageEvent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const valid: SampleImageEvent[] = [];
  for (const item of raw) {
    if (
      !isRecord(item) || !isFiniteNum(item.step) || !isFiniteNum(item.promptIndex) ||
      typeof item.remotePath !== 'string' || item.remotePath.length === 0 || !isFiniteNum(item.createdAt)
    ) continue;
    const sample: SampleImageEvent = {
      step: item.step,
      promptIndex: item.promptIndex,
      remotePath: item.remotePath,
      createdAt: item.createdAt,
    };
    if (typeof item.localPreviewPath === 'string') sample.localPreviewPath = item.localPreviewPath;
    valid.push(sample);
  }
  return valid;
}

function normalizeDownloadProgress(raw: unknown): CloudDownloadProgress | null | undefined {
  if (raw === null) return null;
  if (
    !isRecord(raw) || typeof raw.taskId !== 'string' || typeof raw.assetRole !== 'string' ||
    typeof raw.sourceLabel !== 'string' || !isFiniteNum(raw.downloadedBytes) ||
    !isFiniteNum(raw.totalBytes) || !isFiniteNum(raw.speedBytesPerSec) ||
    typeof raw.cacheHit !== 'boolean' || typeof raw.stage !== 'string' || !DOWNLOAD_STAGES.has(raw.stage)
  ) return undefined;
  return {
    taskId: raw.taskId,
    assetRole: raw.assetRole,
    sourceLabel: raw.sourceLabel,
    downloadedBytes: raw.downloadedBytes,
    totalBytes: raw.totalBytes,
    speedBytesPerSec: raw.speedBytesPerSec,
    cacheHit: raw.cacheHit,
    stage: raw.stage as CloudDownloadStage,
  };
}

export function normalizeRunMetrics(raw: RunMetrics | undefined): RunMetrics {
  if (!isRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (SPECIAL_KEYS.has(key) || value === undefined) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    out[key] = value;
  }
  const metrics = out as RunMetrics;
  const lossHistory = normalizeLossHistory(raw.lossHistory);
  if (lossHistory !== undefined) metrics.lossHistory = lossHistory;
  const samples = normalizeSamples(raw.samples);
  if (samples !== undefined) metrics.samples = samples;
  if (typeof raw.preflightOk === 'boolean') metrics.preflightOk = raw.preflightOk;
  const downloadProgress = normalizeDownloadProgress(raw.downloadProgress);
  if (downloadProgress !== undefined) metrics.downloadProgress = downloadProgress;
  return metrics;
}

export function mergeRunMetrics(existing: RunMetrics, patch: RunMetrics): RunMetrics {
  const base = normalizeRunMetrics(existing);
  if (!isRecord(patch)) return base;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (SPECIAL_KEYS.has(key)) continue;
    if (value === undefined) { delete merged[key]; continue; }
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    merged[key] = value;
  }
  const next = merged as RunMetrics;
  if (patch.lossHistory !== undefined) {
    const normalized = normalizeLossHistory(patch.lossHistory);
    if (normalized !== undefined) next.lossHistory = normalized;
  } else if (isFiniteNum(patch.step) && isFiniteNum(patch.loss)) {
    next.lossHistory = appendLossHistoryPoints(base.lossHistory, [
      { step: patch.step, loss: patch.loss, ts: Date.now() },
    ]);
  }
  if (patch.samples !== undefined) {
    const normalized = normalizeSamples(patch.samples);
    if (normalized !== undefined) next.samples = normalized;
  }
  if (typeof patch.preflightOk === 'boolean') next.preflightOk = patch.preflightOk;
  if (patch.downloadProgress !== undefined) {
    const normalized = normalizeDownloadProgress(patch.downloadProgress);
    if (normalized !== undefined) next.downloadProgress = normalized;
  }
  return next;
}
