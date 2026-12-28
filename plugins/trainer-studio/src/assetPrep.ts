import path from 'node:path';
import type {
  CloudDownloadProgress,
  ComputeSession,
  ModelAssetSource,
  ModelProfile,
  PluginContext,
} from '@stelaxis/plugin-sdk';
import { createAssetDownloadTracker, sanitizeDownloadText } from './assetDownloadProgress.js';
import type { AssetPrepSummary } from './preflightTypes.js';
import { isTrainingModelSourceActive, UNAVAILABLE_TRAINING_FAVORITE, type TrainingModelSource } from './trainingModelSource.js';

export const DEFAULT_REMOTE_MODELS_ROOT = '/content/models';
export const STORAGE_DISABLED_SKIP_REASON = '未启用云端存储插件，由训练引擎按原始模型源拉取';
export const NO_REMOTE_ASSETS_SKIP_REASON = '当前模型画像无远程待拉取资产，已跳过预下载';

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_ROLE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SHELL_META_RE = /[;|&$`><'"\\()]/;
const WINDOWS_DRIVE_RE = /^\/?[A-Za-z]:/;
const ENCODED_TRAVERSAL_RE = /%2e%2e/i;

export interface EnsureTrainingAssetsOptions {
  ctx: PluginContext;
  runId: string;
  session: ComputeSession;
  profile: Pick<ModelProfile, 'id' | 'assets'> & { name?: string };
  modelSource?: TrainingModelSource;
  assets?: readonly ModelAssetSource[];
  preferMirror?: boolean;
  useRemoteCache?: boolean;
  hfToken?: string;
  civitaiToken?: string;
  signal?: AbortSignal;
  remoteTargetRoot?: string;
  throttleMs?: number;
  onProgress?: (progress: CloudDownloadProgress) => void;
}

export type ResolvedPathsValidation =
  | { ok: true; resolvedPaths: Record<string, string> }
  | { ok: false; error: string };

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const toNonNegInt = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;

export function sanitizeProfileId(profileId: string): string {
  const cleaned = (profileId ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);
  return cleaned || 'default';
}

export function isValidRemoteAssetPath(rawPath: unknown): rawPath is string {
  if (typeof rawPath !== 'string') return false;
  if (!rawPath || rawPath !== rawPath.trim() || rawPath.length < 2 || rawPath.length > 1024) return false;
  if (!rawPath.startsWith('/') || rawPath === '/') return false;
  if (CONTROL_CHAR_RE.test(rawPath) || SHELL_META_RE.test(rawPath)) return false;
  if (WINDOWS_DRIVE_RE.test(rawPath) || ENCODED_TRAVERSAL_RE.test(rawPath)) return false;
  if (rawPath.split('/').some((seg) => seg === '.' || seg === '..' || seg.includes('..'))) return false;
  const normalized = path.posix.normalize(rawPath).replace(/\/+$/, '');
  return normalized.startsWith('/') && normalized.length > 1;
}

export function buildRemoteModelTargetDir(
  profileId: string,
  remoteTargetRoot = DEFAULT_REMOTE_MODELS_ROOT,
): string {
  const root = isValidRemoteAssetPath(remoteTargetRoot)
    ? path.posix.normalize(remoteTargetRoot).replace(/\/+$/, '')
    : DEFAULT_REMOTE_MODELS_ROOT;
  return `${root}/${sanitizeProfileId(profileId)}`;
}

export function sumRemoteAssetBytes(assets: readonly ModelAssetSource[]): number {
  let total = 0;
  for (const asset of assets) {
    if (typeof asset.approxBytes === 'number' && Number.isFinite(asset.approxBytes) && asset.approxBytes > 0) {
      total += Math.floor(asset.approxBytes);
    }
  }
  return total;
}

export function redactAssetText(
  raw: string,
  secrets: readonly (string | undefined)[] = [],
  maxLen = 240,
): string {
  let text = typeof raw === 'string' ? raw : String(raw ?? '');
  if (/Traceback\s*\(most recent call last\)/i.test(text)) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^File\s+"/.test(l) && !/^Traceback/i.test(l));
    text = lines[lines.length - 1] ?? '云端模型下载执行异常';
  }
  const clean = sanitizeDownloadText(text, secrets).replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function validateResolvedAssetPaths(
  rawPaths: unknown,
  expectedAssets: readonly ModelAssetSource[],
): ResolvedPathsValidation {
  if (!isPlainRecord(rawPaths)) {
    return { ok: false, error: '云端模型资产返回结果损坏：缺少有效的 resolvedPaths 映射' };
  }
  const cleanPaths: Record<string, string> = {};
  const entries = Object.entries(rawPaths);
  if (expectedAssets.length > 0 && entries.length === 0) {
    return { ok: false, error: '云端模型资产解析结果为空，未返回任何有效远端路径' };
  }
  for (const [role, rawVal] of entries) {
    if (FORBIDDEN_KEYS.has(role) || !SAFE_ROLE_RE.test(role)) {
      return { ok: false, error: '云端模型资产返回了非法的资产角色名称' };
    }
    if (!isValidRemoteAssetPath(rawVal)) {
      return { ok: false, error: `云端模型资产路径校验失败（角色 ${role}）：必须为合法绝对远端路径且禁止包含越界或非法字符` };
    }
    cleanPaths[role] = path.posix.normalize(rawVal).replace(/\/+$/, '');
  }
  const missingRoles = Array.from(new Set(expectedAssets.map((a) => a.role).filter((r) => !cleanPaths[r])));
  if (missingRoles.length > 0) {
    return { ok: false, error: `云端模型资产解析不完整，缺少角色：${missingRoles.join('、')}` };
  }
  return { ok: true, resolvedPaths: cleanPaths };
}

function skipAssetPrep(
  ctx: PluginContext, runId: string, assets: readonly ModelAssetSource[],
  skippedReason: string, totalAssets: number, totalBytes: number,
): AssetPrepSummary {
  const tracker = createAssetDownloadTracker({ ctx, runId, assets });
  try { tracker.skip(skippedReason); } finally { tracker.dispose(); }
  ctx.runs.appendLog(runId, 'info', `[+] ${skippedReason}`);
  return {
    ok: true, skipped: true, skippedReason, resolvedPaths: {}, cacheHits: 0,
    totalAssets, downloadedBytes: 0, totalBytes, elapsedMs: 0,
  };
}

export async function ensureTrainingAssets(opts: EnsureTrainingAssetsOptions): Promise<AssetPrepSummary> {
  const { ctx, runId, session, profile } = opts;
  const remoteAssets = (opts.assets ?? profile.assets ?? []).filter((a) => a.sourceType !== 'local_path');
  const approxTotalBytes = sumRemoteAssetBytes(remoteAssets);

  const storage = opts.modelSource?.storageProvider ?? ctx.registry.getStorageProvider();
  const favorite = opts.modelSource?.favorite;
  if (favorite && !isTrainingModelSourceActive(ctx, opts.modelSource)) {
    return {
      ok: false, resolvedPaths: {}, cacheHits: 0, totalAssets: remoteAssets.length,
      downloadedBytes: 0, totalBytes: approxTotalBytes, elapsedMs: 0, error: UNAVAILABLE_TRAINING_FAVORITE,
    };
  }
  if (!storage) {
    return skipAssetPrep(ctx, runId, remoteAssets, STORAGE_DISABLED_SKIP_REASON, remoteAssets.length, approxTotalBytes);
  }
  if (remoteAssets.length === 0) {
    return skipAssetPrep(ctx, runId, [], NO_REMOTE_ASSETS_SKIP_REASON, 0, 0);
  }

  const hfToken = opts.hfToken?.trim() || ctx.settings.getCore<string>('hfToken', '').trim() || undefined;
  const civitaiToken = opts.civitaiToken?.trim() || ctx.settings.getCore<string>('civitaiToken', '').trim() || undefined;
  const secrets = [opts.hfToken, opts.civitaiToken, hfToken, civitaiToken];

  if (opts.signal?.aborted) {
    return {
      ok: false, resolvedPaths: {}, cacheHits: 0, totalAssets: remoteAssets.length,
      downloadedBytes: 0, totalBytes: approxTotalBytes, elapsedMs: 0, error: '云端底模下载已取消',
    };
  }

  const startedAt = Date.now();
  const targetDir = buildRemoteModelTargetDir(profile.id, opts.remoteTargetRoot);
  const remoteTargetDir = favorite ? `${targetDir}/favorite-${favorite.identity}` : targetDir;
  const currentRun = ctx.runs.getRun(runId);
  if (!currentRun || currentRun.status !== 'downloading') {
    ctx.runs.updateRun(runId, { status: 'downloading', metrics: { message: '正在准备云端模型资产...' } });
  }

  const tracker = createAssetDownloadTracker({ ctx, runId, assets: remoteAssets, throttleMs: opts.throttleMs, secrets });
  let observedSpeed = 0;

  const makeFailure = (rawErr: string, dlBytes = 0, elapsedMs = Math.max(0, Date.now() - startedAt)): AssetPrepSummary => {
    const safeError = redactAssetText(rawErr, secrets) || '云端模型资产准备失败';
    tracker.fail(safeError);
    ctx.runs.appendLog(runId, 'error', `[!] ${safeError}`);
    return {
      ok: false, resolvedPaths: {}, cacheHits: 0, totalAssets: remoteAssets.length,
      downloadedBytes: dlBytes, totalBytes: Math.max(approxTotalBytes, dlBytes), elapsedMs, error: safeError,
    };
  };

  try {
    let res: Awaited<ReturnType<typeof storage.ensureAssetsOnSession>>;
    try {
      res = await storage.ensureAssetsOnSession({
        session, assets: [...remoteAssets], remoteTargetDir,
        preferMirror: opts.preferMirror, useRemoteCache: opts.useRemoteCache,
        hfToken, civitaiToken, signal: opts.signal,
        onProgress: (p) => {
          tracker.handleProgress(p);
          const curSpeed = tracker.getState().speedBytesPerSec;
          if (curSpeed > 0) observedSpeed = curSpeed;
          opts.onProgress?.(p);
        },
      });
    } catch (err) {
      return makeFailure(opts.signal?.aborted ? '云端底模下载已取消' : (err instanceof Error ? err.message : String(err)));
    }

    const elapsedMs = toNonNegInt(res?.elapsedMs, Math.max(0, Date.now() - startedAt));
    if (opts.signal?.aborted) return makeFailure('云端底模下载已取消', toNonNegInt(res?.downloadedBytes, 0), elapsedMs);
    if (!res || typeof res !== 'object' || res.ok !== true) {
      return makeFailure(res?.error || '云端模型资产拉取失败', toNonNegInt(res?.downloadedBytes, 0), elapsedMs);
    }

    const validated = validateResolvedAssetPaths(res.resolvedPaths, remoteAssets);
    if (!validated.ok) return makeFailure(validated.error, toNonNegInt(res.downloadedBytes, 0), elapsedMs);
    if (favorite) {
      const asset = favorite.asset;
      const primaryPath = validated.resolvedPaths[asset.role]!;
      const isSelectedPath = asset.filename
        ? primaryPath === path.posix.join(remoteTargetDir, asset.targetSubdir, asset.filename)
        : primaryPath.startsWith(`${remoteTargetDir}/`);
      if (!isTrainingModelSourceActive(ctx, opts.modelSource) || !isSelectedPath
          || Object.values(validated.resolvedPaths).some((p) => !p.startsWith(`${remoteTargetDir}/`))) {
        return makeFailure('收藏模型未返回所选文件或当前下载目录中的资产路径');
      }
    }

    const snap = tracker.getState();
    const downloadedBytes = toNonNegInt(res.downloadedBytes, snap.downloadedBytes);
    const cacheHits = Math.min(remoteAssets.length, toNonNegInt(res.cacheHits, snap.cacheHits));
    const finalTotalBytes = Math.max(approxTotalBytes, snap.totalBytes, downloadedBytes);
    const speedBytesPerSec = downloadedBytes > 0
      ? (observedSpeed > 0 ? observedSpeed : (elapsedMs > 0 ? Math.round((downloadedBytes * 1000) / elapsedMs) : 0))
      : 0;

    const finalBanner = tracker.complete({ cacheHits, downloadedBytes, totalBytes: finalTotalBytes, elapsedMs, speedBytesPerSec });
    ctx.runs.appendLog(runId, 'info', `[+] ${redactAssetText(finalBanner.summaryText, secrets)}`);

    return {
      ok: true, resolvedPaths: validated.resolvedPaths, cacheHits, totalAssets: remoteAssets.length,
      downloadedBytes, totalBytes: finalTotalBytes, elapsedMs,
      ...(speedBytesPerSec > 0 ? { speedBytesPerSec } : {}),
    };
  } finally {
    tracker.dispose();
  }
}
