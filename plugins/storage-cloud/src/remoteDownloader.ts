import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { CloudDownloadProgress, EnsureAssetsRequest, EnsureAssetsResult } from '@stelaxis/plugin-sdk';
import {
  PROGRESS_MARKER,
  type ParsedDownloadProgressEvent,
  type RemoteDownloadOptions,
  type RemoteDownloadScriptResult,
  type ResolvedSourcePlan,
} from './types.js';
import { resolveModelAssetSource, sanitizeSecretText } from './sources.js';
import {
  buildCleanupScript,
  buildIsolatedSecretsPayload,
  buildRemoteDownloadScript,
} from './downloadScript.js';

export {
  DEFAULT_REMOTE_CACHE_DIR,
  buildCleanupScript,
  buildIsolatedSecretsPayload,
  buildRemoteDownloadScript,
  clampConcurrency,
  normalizeTaskTargetPath,
  resolveBatchDownloadTargets,
  validateRemoteCacheDir,
  validateRemoteTargetDir,
} from './downloadScript.js';

export interface RemoteCacheOverride {
  remoteCacheEnabled?: boolean;
  remoteCacheDir?: string;
  remoteCacheWriteBack?: boolean;
}
export type EnsureAssetsRequestWithCache = EnsureAssetsRequest & RemoteCacheOverride;
export interface ExecuteRemoteDownloadOptions extends Omit<RemoteDownloadOptions, 'request'> {
  request: EnsureAssetsRequestWithCache;
}

const RawProgressPayloadSchema = z.object({
  role: z.string().trim().min(1).max(64),
  downloaded: z.number().finite().nonnegative().optional(),
  downloadedBytes: z.number().finite().nonnegative().optional(),
  total: z.number().finite().nonnegative().optional(),
  totalBytes: z.number().finite().nonnegative().optional(),
  speed: z.number().finite().nonnegative().optional(),
  speedBytesPerSec: z.number().finite().nonnegative().optional(),
  stage: z.enum(['checking_cache', 'downloading', 'verifying', 'linking', 'done', 'failed']),
  cacheHit: z.boolean().optional(),
  transferMode: z.enum(['segments','stream']).optional(),
});

function failResult(startedAt: number, error: string, downloadedBytes = 0): EnsureAssetsResult {
  return {
    ok: false,
    resolvedPaths: {},
    cacheHits: 0,
    downloadedBytes,
    elapsedMs: Date.now() - startedAt,
    error,
  };
}

const MAX_REMAINDER_CHARS = 65_536;

type CleanupResult = { ok: boolean; detail?: string };

function formatAbortMessage(cleanup: CleanupResult): string {
  return cleanup.ok
    ? '云端下载已取消，已清理未完成临时文件'
    : `云端下载已取消，但远端临时凭据与未完成文件清理失败（未确认清除：${cleanup.detail}）`;
}

function formatCleanupSuffix(cleanup: CleanupResult): string {
  return cleanup.ok ? '' : `；远端临时凭据清理失败（未确认清除：${cleanup.detail}）`;
}

function parseSingleProgressLine(rawLine: string): ParsedDownloadProgressEvent | null {
  const segments = rawLine.replace(/\r+$/, '').split('\r');
  let candidate = '';
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const trimmed = segments[i]!.trim();
    if (trimmed) {
      candidate = trimmed;
      break;
    }
  }
  if (!candidate.startsWith(PROGRESS_MARKER)) return null;
  const jsonPart = candidate.slice(PROGRESS_MARKER.length).trim();
  if (!jsonPart.startsWith('{')) return null;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonPart);
  } catch {
    return null;
  }

  const checked = RawProgressPayloadSchema.safeParse(parsedJson);
  if (!checked.success) return null;

  const d = checked.data;
  const downloadedBytes = d.downloaded ?? d.downloadedBytes;
  const totalBytes = d.total ?? d.totalBytes;
  if (downloadedBytes === undefined || totalBytes === undefined) return null;

  return {
    role: d.role,
    downloadedBytes,
    totalBytes,
    speedBytesPerSec: d.speed ?? d.speedBytesPerSec ?? 0,
    stage: d.stage,
    cacheHit: d.cacheHit ?? false,
    ...(d.transferMode ? { transferMode: d.transferMode } : {}),
  };
}

export class DownloadProgressParser {
  private remainder = '';

  feed(chunk: string): ParsedDownloadProgressEvent[] {
    if (!chunk) return [];
    const lines = (this.remainder + chunk).split('\n');
    const tail = lines.pop() ?? '';
    this.remainder = tail.length > MAX_REMAINDER_CHARS ? '' : tail;
    const out: ParsedDownloadProgressEvent[] = [];
    for (const line of lines) {
      const ev = parseSingleProgressLine(line);
      if (ev) out.push(ev);
    }
    return out;
  }

  flush(): ParsedDownloadProgressEvent[] {
    if (!this.remainder) return [];
    const tail = this.remainder;
    this.remainder = '';
    const ev = parseSingleProgressLine(tail);
    return ev ? [ev] : [];
  }
}

export function parseDownloadProgressLines(lines: readonly string[]): ParsedDownloadProgressEvent[] {
  const out: ParsedDownloadProgressEvent[] = [];
  for (const line of lines) {
    const ev = parseSingleProgressLine(line);
    if (ev) out.push(ev);
  }
  return out;
}

export async function executeRemoteDownload(opts: ExecuteRemoteDownloadOptions & {forceRefresh?:boolean}): Promise<EnsureAssetsResult> {
  const startedAt = Date.now();
  const { computeProvider, request } = opts;
  const secrets = [request.hfToken, request.civitaiToken, opts.modelscopeToken];

  if (!computeProvider) return failResult(startedAt, '当前未启用云端算力提供器，无法执行云端模型直下');
  if (!request.session?.id || request.session.status !== 'running') {
    return failResult(startedAt, '当前没有运行中的云端算力会话，请先启动云端 GPU 会话');
  }
  if (!request.assets || request.assets.length === 0) return failResult(startedAt, '待下载的模型资产列表不能为空');
  if (request.signal?.aborted) return failResult(startedAt, '云端下载已取消');

  let plans: ResolvedSourcePlan[];
  let built: RemoteDownloadScriptResult;
  let secretPayload: Record<string, string>;
  try {
    plans = request.assets.map((asset) =>
      resolveModelAssetSource(asset, { hfEndpoint: opts.hfEndpoint, preferMirror: request.preferMirror }),
    );
    secretPayload = buildIsolatedSecretsPayload(plans, {
      hfToken: request.hfToken,
      civitaiToken: request.civitaiToken,
      modelscopeToken: opts.modelscopeToken,
    });
    const rawCacheEnabled = opts.remoteCacheEnabled ?? request.remoteCacheEnabled ?? false;
    const effectiveCacheEnabled = Boolean(rawCacheEnabled) && (request.useRemoteCache !== false||opts.forceRefresh===true);
    const effectiveCacheWriteBack =
      effectiveCacheEnabled && Boolean(opts.remoteCacheWriteBack ?? request.remoteCacheWriteBack ?? false);
    built = buildRemoteDownloadScript({
      taskId: opts.taskId ?? crypto.randomBytes(6).toString('hex'),
      plans,
      remoteTargetDir: request.remoteTargetDir,
      concurrency: opts.concurrency, maxMBps:opts.maxMBps,
      remoteCacheEnabled: effectiveCacheEnabled,
      remoteCacheDir: opts.remoteCacheDir ?? request.remoteCacheDir,
      remoteCacheWriteBack: effectiveCacheWriteBack,forceRefresh:opts.forceRefresh,
    });
  } catch (err) {
    return failResult(startedAt, sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets));
  }

  const cleanupRemote = async (pathsToClean: readonly string[]): Promise<CleanupResult> => {
    try {
      const cleanRes = await computeProvider.exec(request.session, buildCleanupScript(pathsToClean), {
        ignoreCancel: true,
        timeoutMs: 10_000,
      });
      if (cleanRes && cleanRes.ok && cleanRes.exitCode === 0) return { ok: true };
      const raw = cleanRes?.error || cleanRes?.stderr || `退出码 ${cleanRes?.exitCode ?? 'unknown'}`;
      const detail = sanitizeSecretText(raw, secrets) || '清理命令未返回成功状态';
      opts.logger?.warn('清理云端临时文件失败', { detail });
      return { ok: false, detail };
    } catch (err) {
      const detail = sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets) || '清理命令执行异常';
      opts.logger?.warn('清理云端临时文件异常', { detail });
      return { ok: false, detail };
    }
  };

  let uploadedSecrets = false;
  if (Object.keys(secretPayload).length > 0) {
    const localSecret = path.join(os.tmpdir(), `stelaxis-dl-secret-${built.taskId}.json`);
    try {
      fs.writeFileSync(localSecret, JSON.stringify(secretPayload), { encoding: 'utf8', mode: 0o600 });
      await computeProvider.uploadFile(request.session, localSecret, built.secretFilePath, { signal: request.signal });
      uploadedSecrets = true;
    } catch (err) {
      const cleanup = await cleanupRemote([built.secretFilePath]);
      const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets);
      return failResult(startedAt, `上传云端鉴权临时文件失败：${msg}${formatCleanupSuffix(cleanup)}`);
    } finally {
      try { fs.rmSync(localSecret, { force: true }); } catch { /* ignore local temp cleanup error */ }
    }
  }

  const allRemoteTemps = [built.secretFilePath, ...built.partPaths];
  if (request.signal?.aborted) {
    const cleanup = uploadedSecrets ? await cleanupRemote(allRemoteTemps) : { ok: true };
    return failResult(startedAt, formatAbortMessage(cleanup));
  }

  const labelByRole = new Map<string, string>(plans.map((p) => [p.asset.role, p.sourceLabel]));
  const maxByRole = new Map<string, number>();
  const cacheHitRoles = new Set<string>();
  const parser = new DownloadProgressParser();
  let receivedChunk = false;
  const sumBytes = (): number => Array.from(maxByRole.values()).reduce((a, b) => a + b, 0);

  const emitEvents = (events: readonly ParsedDownloadProgressEvent[]): void => {
    for (const ev of events) {
      if (ev.cacheHit) {
        cacheHitRoles.add(ev.role);
      } else if (ev.downloadedBytes > (maxByRole.get(ev.role) ?? 0)) {
        maxByRole.set(ev.role, ev.downloadedBytes);
      }
      const progress: CloudDownloadProgress = {
        taskId: built.taskId,
        assetRole: ev.role,
        sourceLabel: (labelByRole.get(ev.role) ?? ev.role) + (ev.transferMode === 'stream' ? ' · 单线程流式' : ''),
        downloadedBytes: ev.downloadedBytes,
        totalBytes: ev.totalBytes,
        speedBytesPerSec: ev.speedBytesPerSec,
        cacheHit: ev.cacheHit,
        stage: ev.stage,
      };
      request.onProgress?.(progress);
      opts.onEmitEvent?.({ type: 'storage.download.progress', ...(opts.runId ? { runId: opts.runId } : {}), progress });
    }
  };

  try {
    const res = await computeProvider.exec(request.session, built.script, {
      signal: request.signal,
      onOutput: (chunk) => { receivedChunk = true; emitEvents(parser.feed(chunk)); },
    });
    if (!receivedChunk && res.stdout) emitEvents(parser.feed(res.stdout));
    emitEvents(parser.flush());

    if (request.signal?.aborted) {
      return failResult(startedAt, formatAbortMessage(await cleanupRemote(allRemoteTemps)), sumBytes());
    }
    if (!res.ok || (typeof res.exitCode === 'number' && res.exitCode !== 0)) {
      const rawErr = res.error || res.stderr || `退出码 ${res.exitCode ?? 'unknown'}`;
      const suffix = uploadedSecrets ? formatCleanupSuffix(await cleanupRemote(allRemoteTemps)) : '';
      return failResult(startedAt, `云端模型下载失败：${sanitizeSecretText(rawErr, secrets)}${suffix}`, sumBytes());
    }
    return {
      ok: true,
      resolvedPaths: built.resolvedPaths,
      cacheHits: cacheHitRoles.size,
      downloadedBytes: sumBytes(),
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (request.signal?.aborted) {
      return failResult(startedAt, formatAbortMessage(await cleanupRemote(allRemoteTemps)), sumBytes());
    }
    const suffix = uploadedSecrets ? formatCleanupSuffix(await cleanupRemote(allRemoteTemps)) : '';
    const msg = err instanceof Error ? err.message : String(err);
    return failResult(startedAt, `云端下载异常：${sanitizeSecretText(msg, secrets)}${suffix}`, sumBytes());
  }
}
