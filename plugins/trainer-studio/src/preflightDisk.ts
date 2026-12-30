import fs from 'node:fs';
import path from 'node:path';
import type { ComputeProvider, ComputeSession, ModelAssetSource } from '@stelaxis/plugin-sdk';
import { shQuote } from './policy.js';
import type { TrainerPreflightCheckItem } from './preflightTypes.js';

export const REMOTE_DISK_MULTIPLIER = 1.4;
export const REMOTE_DISK_HEADROOM_BYTES = 6 * 1024 ** 3;
export const REMOTE_DISK_WARNING_BYTES = 20 * 1024 ** 3;
export const LOCAL_DISK_MIN_ERROR_BYTES = 512 * 1024 ** 2;
export const LOCAL_DISK_WARNING_BYTES = 2 * 1024 ** 3;

const DEFAULT_REMOTE_DIR = '/content';
const DEFAULT_DF_TIMEOUT_MS = 15_000;
const KIB = 1024;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const EXPLICIT_NO_SPACE_RE =
  /\bENOSPC\b|no\s+space\s+left\s+on\s+device|disk\s+(?:is\s+)?full|insufficient\s+disk\s+space|空间不足|磁盘已满/i;
const DF_DATA_WITH_PCT_RE = /(?:^|\s)\d+\s+\d+\s+(-?\d+)\s+(?:\d+%|-)(?:\s+.*)?$/;
const DF_DATA_FOUR_COL_RE = /^\S+\s+\d+\s+\d+\s+(-?\d+)(?:\s|$)/;
const SECRET_TOKEN_RE =
  /(?:hf_[A-Za-z0-9_-]{4,}|civitai_[A-Za-z0-9_-]{4,}|Bearer\s+\S+|(?:civitai[_-]?token|hf[_-]?token|api[_-]?key|access[_-]?token)\s*[:=]\s*\S+)/gi;

export type DiskAssetInput = Pick<ModelAssetSource, 'approxBytes'> & { sourceType?: ModelAssetSource['sourceType'] | string };
export interface RemoteDiskRequirement { assetBytesTotal: number; requiredBytes: number; }
export interface StatFsLike { bavail?: number | bigint; bfree?: number | bigint; bsize: number | bigint; }
export interface LocalDiskPreflightOptions { statfsSync?: (targetPath: string) => StatFsLike; }
export interface RemoteDiskPreflightOptions {
  provider: Pick<ComputeProvider, 'exec'>;
  session: ComputeSession;
  assets?: ReadonlyArray<DiskAssetInput> | null;
  remoteDir?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function redactReason(raw: string): string {
  const cleaned = raw.replace(SECRET_TOKEN_RE, '[REDACTED]').replace(/\s+/g, ' ').trim();
  return cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
}

function formatBytes(bytes: number, roundMode: 'floor' | 'ceil' = 'floor'): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  const fmt = (val: number, dec: number): string => {
    const f = 10 ** dec;
    return ((roundMode === 'ceil' ? Math.ceil(val * f) : Math.floor(val * f)) / f).toFixed(dec);
  };
  if (safe >= GIB) return `${fmt(safe / GIB, 2)} GB`;
  if (safe >= MIB) return `${fmt(safe / MIB, 1)} MB`;
  if (safe >= KIB) return `${fmt(safe / KIB, 0)} KB`;
  return `${Math.round(safe)} B`;
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && (err.name === 'AbortError' || /\babort(?:ed)?\b/i.test(err.message));
}

function findExistingAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  for (let depth = 0; depth < 64; depth += 1) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export function computeRequiredRemoteDiskBytes(
  assets?: ReadonlyArray<DiskAssetInput> | null,
): RemoteDiskRequirement {
  let assetBytesTotal = 0;
  if (Array.isArray(assets)) {
    for (const asset of assets) {
      if (asset?.sourceType === 'local_path') continue;
      const bytes = asset?.approxBytes;
      if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) assetBytesTotal += bytes;
    }
  }
  return {
    assetBytesTotal,
    requiredBytes: Math.ceil(assetBytesTotal * REMOTE_DISK_MULTIPLIER) + REMOTE_DISK_HEADROOM_BYTES,
  };
}

export function parseDfAvailableBytes(stdout: string, defaultUnitBytes = 1): number | null {
  const lines = stdout.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return null;

  let unitBytes = defaultUnitBytes;
  const dataLines: string[] = [];
  for (const line of lines) {
    if (/^filesystem\b/i.test(line) || /\bmounted\s+on\b/i.test(line)) {
      if (/\b(?:1024-blocks|1k-blocks)\b/i.test(line)) unitBytes = 1024;
      else if (/\b512-blocks\b/i.test(line)) unitBytes = 512;
      else if (/\b(?:1-blocks|1b-blocks)\b/i.test(line)) unitBytes = 1;
      continue;
    }
    dataLines.push(line);
  }

  for (let i = dataLines.length - 1; i >= 0; i -= 1) {
    const line = dataLines[i];
    if (!line) continue;
    const match = DF_DATA_WITH_PCT_RE.exec(line) ?? DF_DATA_FOUR_COL_RE.exec(line);
    if (!match || match[1] === undefined) continue;
    const rawAvail = Number(match[1]);
    if (!Number.isFinite(rawAvail)) continue;
    const bytes = Math.max(0, rawAvail) * unitBytes;
    if (Number.isFinite(bytes)) return bytes;
  }
  return null;
}

export function checkLocalDiskPreflight(
  localOutputDir: string,
  opts?: LocalDiskPreflightOptions,
): TrainerPreflightCheckItem {
  const base = { id: 'disk' as const, phase: 'pre_acquire' as const, label: '本机磁盘空间' };
  const trimmed = typeof localOutputDir === 'string' ? localOutputDir.trim() : '';
  if (!trimmed) {
    return { ...base, ok: true, severity: 'warning', code: 'LOCAL_DISK_UNAVAILABLE', detail: '未提供本机产物目录路径，已跳过本机磁盘检查' };
  }
  const inspectedPath = findExistingAncestor(trimmed);
  const statfsFn = opts?.statfsSync ?? (typeof fs.statfsSync === 'function' ? (p: string) => fs.statfsSync(p) : null);
  if (!statfsFn) {
    return { ...base, ok: true, severity: 'warning', code: 'LOCAL_DISK_UNAVAILABLE', detail: '当前运行环境不支持 statfsSync，已跳过本机磁盘检查' };
  }

  try {
    const stat = statfsFn(inspectedPath);
    const blockSize = Number(stat.bsize);
    const freeBytes = Number(stat.bavail ?? stat.bfree) * blockSize;
    if (!Number.isFinite(blockSize) || blockSize <= 0 || !Number.isFinite(freeBytes) || freeBytes < 0) {
      throw new Error('返回的磁盘统计数据无效');
    }
    const metrics: Record<string, number> = {
      freeBytes, localFreeBytes: freeBytes, minErrorBytes: LOCAL_DISK_MIN_ERROR_BYTES, warningBytes: LOCAL_DISK_WARNING_BYTES,
    };
    if (freeBytes < LOCAL_DISK_MIN_ERROR_BYTES) {
      return {
        ...base, ok: false, severity: 'error', code: 'LOCAL_DISK_INSUFFICIENT', metrics,
        detail: `本机产物目录可用空间仅 ${formatBytes(freeBytes, 'floor')}，低于最低要求 ${formatBytes(LOCAL_DISK_MIN_ERROR_BYTES, 'ceil')}，请先清理本机磁盘`,
      };
    }
    if (freeBytes < LOCAL_DISK_WARNING_BYTES) {
      return {
        ...base, ok: true, severity: 'warning', code: 'LOCAL_DISK_LOW', metrics,
        detail: `本机产物目录剩余空间偏低（剩余 ${formatBytes(freeBytes, 'floor')}，安全余量阈值 ${formatBytes(LOCAL_DISK_WARNING_BYTES, 'ceil')}）`,
      };
    }
    return { ...base, ok: true, severity: 'ok', code: 'LOCAL_DISK_OK', metrics, detail: `本机产物目录可用空间充足（剩余 ${formatBytes(freeBytes, 'floor')}）` };
  } catch (err) {
    const reason = redactReason(err instanceof Error ? err.message : String(err));
    return { ...base, ok: true, severity: 'warning', code: 'LOCAL_DISK_CHECK_FAILED', detail: `无法检测本机磁盘空间（${reason || '系统调用失败'}），已跳过阻断` };
  }
}

export async function checkRemoteDiskPreflight(opts: RemoteDiskPreflightOptions): Promise<TrainerPreflightCheckItem> {
  const base = { id: 'disk' as const, phase: 'post_acquire' as const, label: '云端磁盘空间' };
  const remoteDir = opts.remoteDir?.trim() || DEFAULT_REMOTE_DIR;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DF_TIMEOUT_MS;
  const { assetBytesTotal, requiredBytes } = computeRequiredRemoteDiskBytes(opts.assets);
  const baseMetrics: Record<string, number> = {
    requiredBytes, requiredRemoteBytes: requiredBytes, assetBytesTotal, warningBytes: REMOTE_DISK_WARNING_BYTES,
  };

  if (opts.signal?.aborted) throw new Error('云端磁盘检查已取消');
  if (!remoteDir.startsWith('/') || /[\0\r\n]/.test(remoteDir)) {
    return { ...base, ok: true, severity: 'warning', code: 'REMOTE_DISK_INVALID_PATH', metrics: baseMetrics, detail: '远端目录路径无效，已跳过云端磁盘空间校验' };
  }

  const runDf = async (cmd: string): Promise<{ ok: boolean; stdout: string; detail: string }> => {
    try {
      const res = await opts.provider.exec(opts.session, cmd, { timeoutMs, signal: opts.signal });
      if (opts.signal?.aborted) throw new Error('云端磁盘检查已取消');
      return { ok: res.ok, stdout: res.stdout, detail: [res.error, res.stderr, res.stdout].filter(Boolean).join(' ') };
    } catch (err) {
      if (isAbortLikeError(err, opts.signal)) throw err;
      return { ok: false, stdout: '', detail: err instanceof Error ? err.message : String(err) };
    }
  };

  const quotedDir = shQuote(remoteDir);
  const primary = await runDf(`df -PB1 ${quotedDir}`);
  let freeBytes = primary.ok ? parseDfAvailableBytes(primary.stdout, 1) : null;
  let lastDetail = primary.detail;

  if (freeBytes === null && !EXPLICIT_NO_SPACE_RE.test(primary.detail)) {
    const fallback = await runDf(`df -kP ${quotedDir}`);
    freeBytes = fallback.ok ? parseDfAvailableBytes(fallback.stdout, KIB) : null;
    if (fallback.detail) lastDetail = fallback.detail;
  }

  if (freeBytes === null) {
    if (EXPLICIT_NO_SPACE_RE.test(primary.detail) || EXPLICIT_NO_SPACE_RE.test(lastDetail)) {
      return {
        ...base, ok: false, severity: 'error', code: 'REMOTE_DISK_INSUFFICIENT', metrics: baseMetrics,
        action: { kind: 'switch_gpu', label: '更换云端算力实例' },
        detail: `云端目录 ${remoteDir} 磁盘空间不足，已阻止下载与训练（需至少 ${formatBytes(requiredBytes, 'ceil')}）`,
      };
    }
    const reason = redactReason(lastDetail) || 'df 输出无法解析';
    return { ...base, ok: true, severity: 'warning', code: 'REMOTE_DISK_CHECK_FAILED', metrics: baseMetrics, detail: `无法获取云端目录 ${remoteDir} 剩余空间（${reason}），请留意磁盘余量` };
  }

  const metrics: Record<string, number> = { ...baseMetrics, freeBytes, remoteFreeBytes: freeBytes };
  if (freeBytes < requiredBytes) {
    return {
      ...base, ok: false, severity: 'error', code: 'REMOTE_DISK_INSUFFICIENT', metrics,
      action: { kind: 'switch_gpu', label: '更换云端算力实例' },
      detail: `云端 ${remoteDir} 剩余空间仅 ${formatBytes(freeBytes, 'floor')}，低于预计所需 ${formatBytes(requiredBytes, 'ceil')}，已阻止下载与训练`,
    };
  }
  if (freeBytes < REMOTE_DISK_WARNING_BYTES) {
    return { ...base, ok: true, severity: 'warning', code: 'REMOTE_DISK_LOW', metrics, detail: `云端 ${remoteDir} 剩余空间偏低（剩余 ${formatBytes(freeBytes, 'floor')}，安全余量阈值 ${formatBytes(REMOTE_DISK_WARNING_BYTES, 'ceil')}）` };
  }
  return { ...base, ok: true, severity: 'ok', code: 'REMOTE_DISK_OK', metrics, detail: `云端 ${remoteDir} 剩余空间充足（${formatBytes(freeBytes, 'floor')}，预计需 ${formatBytes(requiredBytes, 'ceil')}）` };
}
