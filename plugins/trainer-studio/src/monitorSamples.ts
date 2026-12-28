import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ComputeProvider,
  ComputeSession,
  PluginContext,
  SampleImageEvent,
  TrainingEngine,
} from '@stelaxis/plugin-sdk';
import { isSafeArtifactPathForRecord, readTrainingSecrets, redactManifestText } from './manifestRedaction.js';
import { parseEngineTelemetryLine } from './monitorTelemetry.js';

export const SAMPLE_IMAGE_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
});
export const ALLOWED_SAMPLE_EXTS: ReadonlySet<string> = new Set(Object.keys(SAMPLE_IMAGE_MIME));

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_SEG_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f%]/;
const FALLBACK_SAMPLE_PATH_RE = /((?:\/|[A-Za-z]:\\)[^\s"'<>|]{1,512}?\.(?:png|jpg|jpeg|webp))(?=$|[\s"'`,;)\]}])/i;
const MAX_STORED_SAMPLES = 200;

const inFlightDownloads = new Map<string, Promise<DownloadSampleResult>>();

export interface DownloadSampleArgs {
  ctx: PluginContext;
  runId: string;
  provider: ComputeProvider;
  session: ComputeSession;
  remotePath: string;
  step: number;
  promptIndex?: number;
  signal?: AbortSignal;
  dedupeSet?: Set<string>;
}

export interface DownloadSampleResult {
  ok: boolean;
  deduped?: boolean;
  fileName?: string;
  previewUrl?: string;
  sample?: SampleImageEvent;
  error?: string;
}

export type ContainedSampleResolution =
  | { ok: true; filePath: string; mime: string }
  | { ok: false; status: 400 | 403 | 404; error: string };

const normCmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const withSep = (p: string): string => (p.endsWith(path.sep) ? p : p + path.sep);
const isDirectChild = (parent: string, child: string): boolean => normCmp(path.dirname(child)) === normCmp(parent);
const isInsideReal = (root: string, target: string): boolean => normCmp(target).startsWith(withSep(normCmp(root)));

function safeLstat(target: string): fs.Stats | null {
  try { return fs.lstatSync(target); } catch { return null; }
}

export function isSafeRunId(runId: string): boolean {
  if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId)) return false;
  if (runId.includes('..') || runId.endsWith('.') || WINDOWS_RESERVED_RE.test(runId)) return false;
  return path.posix.basename(runId) === runId && path.win32.basename(runId) === runId;
}

export function isSafeSampleFileName(fileName: string): boolean {
  if (typeof fileName !== 'string' || fileName.length === 0 || fileName.length > 180) return false;
  if (fileName === '.' || fileName === '..' || fileName.startsWith('.') || fileName.includes('..')) return false;
  if (UNSAFE_SEG_CHARS_RE.test(fileName) || fileName !== fileName.trim() || fileName.endsWith('.')) return false;
  if (path.posix.basename(fileName) !== fileName || path.win32.basename(fileName) !== fileName) return false;
  if (WINDOWS_RESERVED_RE.test(fileName)) return false;
  const ext = path.extname(fileName).toLowerCase();
  return ALLOWED_SAMPLE_EXTS.has(ext) && fileName.length > ext.length;
}

export function getSampleImageMime(fileName: string): string {
  return SAMPLE_IMAGE_MIME[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

export function getPreviewsRoot(dataDir: string): string {
  return path.resolve(dataDir, 'previews');
}

export function resolveRunPreviewDir(dataDir: string, runId: string): string | null {
  if (!dataDir || !isSafeRunId(runId)) return null;
  const root = getPreviewsRoot(dataDir);
  const runDir = path.resolve(root, runId);
  return isDirectChild(root, runDir) ? runDir : null;
}

export function buildSamplePreviewUrl(pluginId: string, runId: string, fileName: string): string {
  return `/api/plugins/${encodeURIComponent(pluginId)}/runs/${encodeURIComponent(runId)}/samples/${encodeURIComponent(fileName)}`;
}

export function deriveSafeLocalSampleName(remotePath: string, step: number, promptIndex = 0): string | null {
  if (typeof remotePath !== 'string' || !remotePath.trim() || remotePath.length > 1024) return null;
  if (remotePath.includes('\0') || /[\r\n]/.test(remotePath)) return null;
  const parts = remotePath.trim().split(/[\\/]/).filter(Boolean);
  if (parts.length === 0 || parts.includes('..')) return null;
  const rawBase = parts[parts.length - 1] ?? '';
  const ext = path.extname(rawBase).toLowerCase();
  if (!ALLOWED_SAMPLE_EXTS.has(ext)) return null;
  const cleanStem = rawBase
    .slice(0, Math.max(0, rawBase.length - ext.length))
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'sample';
  const safeStep = Number.isFinite(step) && step >= 0 ? Math.floor(step) : 0;
  const safeIdx = Number.isFinite(promptIndex) && promptIndex >= 0 ? Math.floor(promptIndex) : 0;
  const hash = crypto.createHash('sha1').update(remotePath.trim()).digest('hex').slice(0, 8);
  const candidate = `s${safeStep}_${safeIdx}_${cleanStem}_${hash}${ext}`;
  return isSafeSampleFileName(candidate) ? candidate : null;
}

export function resolveContainedSampleFile(dataDir: string, runId: string, fileName: string): ContainedSampleResolution {
  if (!dataDir || !isSafeRunId(runId)) return { ok: false, status: 400, error: '非法任务 ID' };
  if (!isSafeSampleFileName(fileName)) return { ok: false, status: 400, error: '非法样本文件名或不支持的图片格式' };

  const previewsRoot = getPreviewsRoot(dataDir);
  const rootStat = safeLstat(previewsRoot);
  if (!rootStat) return { ok: false, status: 404, error: '样本预览目录不存在' };
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { ok: false, status: 403, error: '预览根目录存在非法符号链接' };

  const runDir = resolveRunPreviewDir(dataDir, runId);
  if (!runDir) return { ok: false, status: 400, error: '非法预览目录路径' };
  const runStat = safeLstat(runDir);
  if (!runStat) return { ok: false, status: 404, error: '该任务暂无样本预览图' };
  if (runStat.isSymbolicLink() || !runStat.isDirectory()) return { ok: false, status: 403, error: '拒绝通过符号链接访问预览目录' };

  let realRoot: string;
  let realRunDir: string;
  try {
    realRoot = fs.realpathSync(previewsRoot);
    realRunDir = fs.realpathSync(runDir);
  } catch {
    return { ok: false, status: 404, error: '样本预览目录不可访问' };
  }
  if (!isInsideReal(realRoot, realRunDir)) return { ok: false, status: 403, error: '预览目录路径越界' };

  const candidate = path.resolve(runDir, fileName);
  if (!isDirectChild(runDir, candidate)) return { ok: false, status: 400, error: '样本路径越界' };
  const fileStat = safeLstat(candidate);
  if (!fileStat) return { ok: false, status: 404, error: '样本预览图不存在' };
  if (fileStat.isSymbolicLink()) return { ok: false, status: 403, error: '拒绝通过符号链接读取样本文件' };
  if (!fileStat.isFile() || fileStat.size <= 0) return { ok: false, status: 404, error: '样本图片不存在或为空文件' };

  let realFile: string;
  try { realFile = fs.realpathSync(candidate); } catch { return { ok: false, status: 404, error: '样本图片不可访问' }; }
  if (!isInsideReal(realRunDir, realFile) || !isDirectChild(realRunDir, realFile)) {
    return { ok: false, status: 403, error: '样本真实路径越出预览目录' };
  }
  return { ok: true, filePath: realFile, mime: getSampleImageMime(fileName) };
}

export function extractSamplePathFromText(text: string, engine?: TrainingEngine): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (engine) {
      const ev = parseEngineTelemetryLine(engine, line);
      if (ev?.samplePath) return ev.samplePath;
    }
    const m = line.match(FALLBACK_SAMPLE_PATH_RE);
    if (m?.[1] && !m[1].includes('..')) return m[1];
  }
  return null;
}

function ensureSafePreviewDir(dataDir: string, runId: string): string | null {
  const previewsRoot = getPreviewsRoot(dataDir);
  fs.mkdirSync(previewsRoot, { recursive: true });
  if (fs.lstatSync(previewsRoot).isSymbolicLink()) return null;
  const runDir = resolveRunPreviewDir(dataDir, runId);
  if (!runDir) return null;
  fs.mkdirSync(runDir, { recursive: true });
  if (fs.lstatSync(runDir).isSymbolicLink()) return null;
  const realRoot = fs.realpathSync(previewsRoot);
  const realRunDir = fs.realpathSync(runDir);
  return isInsideReal(realRoot, realRunDir) ? realRunDir : null;
}

export async function drainSamplePreviews(tasks: ReadonlySet<Promise<void>>, controller: AbortController): Promise<void> {
  if (tasks.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(); }, 5_000);
    });
    await Promise.race([Promise.allSettled(tasks), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadAndRegisterSample(args: DownloadSampleArgs): Promise<DownloadSampleResult> {
  const { ctx, runId, provider, session, signal, dedupeSet } = args;
  const remotePath = typeof args.remotePath === 'string' ? args.remotePath.trim() : '';
  if (!ctx.dataDir || !isSafeRunId(runId) || !remotePath) return { ok: false, error: '无效的采样下载参数' };
  const secrets = readTrainingSecrets(ctx);
  if (!isSafeArtifactPathForRecord(remotePath, secrets)) return { ok: false, error: '样本路径含敏感信息，已跳过' };
  const promptIndex = Number.isFinite(args.promptIndex) && (args.promptIndex ?? 0) >= 0 ? Math.floor(args.promptIndex!) : 0;
  const fileName = deriveSafeLocalSampleName(remotePath, args.step, promptIndex);
  if (!fileName || !isSafeArtifactPathForRecord(fileName, secrets)) return { ok: false, error: '样本路径不合法或扩展名不受支持' };

  const existing = (ctx.runs.getRun(runId)?.metrics?.samples ?? []).find((s) => s.remotePath === remotePath
    && s.localPreviewPath && isSafeArtifactPathForRecord(s.localPreviewPath, secrets));
  if (existing) {
    dedupeSet?.add(remotePath);
    return { ok: true, deduped: true, fileName, previewUrl: existing.localPreviewPath, sample: existing };
  }

  const inflightKey = `${runId}::${remotePath}`;
  const pending = inFlightDownloads.get(inflightKey);
  if (pending) return pending;

  const task = (async (): Promise<DownloadSampleResult> => {
    let tmpPath = '';
    try {
      if (signal?.aborted) return { ok: false, error: '采样下载已取消' };
      const safeRunDir = ensureSafePreviewDir(ctx.dataDir, runId);
      if (!safeRunDir) return { ok: false, error: '预览目录安全校验失败' };
      const finalPath = path.resolve(safeRunDir, fileName);
      if (!isDirectChild(safeRunDir, finalPath)) return { ok: false, error: '样本目标路径越界' };
      if (typeof provider.downloadFile !== 'function') return { ok: false, error: '当前算力插件不支持单文件下载' };

      tmpPath = path.resolve(safeRunDir, `.tmp-${crypto.randomBytes(4).toString('hex')}-${fileName}`);
      await provider.downloadFile(session, remotePath, tmpPath, { signal });
      if (signal?.aborted) return { ok: false, error: '采样下载已取消' };

      const st = safeLstat(tmpPath);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
        return { ok: false, error: '下载的样本文件为空或非合法常规文件' };
      }
      if (!isInsideReal(safeRunDir, fs.realpathSync(tmpPath))) return { ok: false, error: '下载文件真实路径越界' };
      if (safeLstat(finalPath)?.isSymbolicLink()) return { ok: false, error: '目标预览路径存在非法符号链接' };

      fs.renameSync(tmpPath, finalPath);
      tmpPath = '';

      const previewUrl = buildSamplePreviewUrl(ctx.pluginId, runId, fileName);
      const latestRun = ctx.runs.getRun(runId);
      if (!latestRun) return { ok: false, error: '对应训练任务已不存在' };
      const currentSamples = (latestRun.metrics?.samples ?? []).filter((s) =>
        isSafeArtifactPathForRecord(s.remotePath, secrets) && (!s.localPreviewPath || isSafeArtifactPathForRecord(s.localPreviewPath, secrets)));
      const dup = currentSamples.find((s) => s.remotePath === remotePath && s.localPreviewPath);
      if (dup) {
        dedupeSet?.add(remotePath);
        return { ok: true, deduped: true, fileName, previewUrl: dup.localPreviewPath, sample: dup };
      }

      const safeStep = Number.isFinite(args.step) && args.step >= 0 ? Math.floor(args.step) : 0;
      const sample: SampleImageEvent = { step: safeStep, promptIndex, remotePath, localPreviewPath: previewUrl, createdAt: Date.now() };
      dedupeSet?.add(remotePath);
      ctx.runs.updateRun(runId, { metrics: { samples: [...currentSamples, sample].slice(-MAX_STORED_SAMPLES) } });
      ctx.events.emit({ type: 'train.sample.ready', runId, step: safeStep, previewUrl });
      return { ok: true, deduped: false, fileName, previewUrl, sample };
    } catch (err) {
      return { ok: false, error: redactManifestText(err instanceof Error ? err.message : String(err), secrets) };
    } finally {
      if (tmpPath) { try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ } }
      inFlightDownloads.delete(inflightKey);
    }
  })();

  inFlightDownloads.set(inflightKey, task);
  return task;
}
