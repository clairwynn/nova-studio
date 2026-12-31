import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  INVALID_UTF8_ERROR_CODE,
  MAX_CAPTION_BYTES,
  type SafeCaptionReadErrorDetail,
  type SafeCaptionReadResult,
} from './captionFs.js';
import {
  normalizePathForCmp,
  resolveSingleSegmentChild,
  withTrailingSep,
} from './pathSafety.js';
import { IMAGE_EXTS, MAX_SCAN_DEPTH, type WalkDatasetResult, type WalkedImageFile } from './utils.js';

function getErrCode(err: unknown): string {
  return err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
}

function formatErrMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function checkRealContainmentAsync(
  datasetDir: string,
  targetPath: string,
  allowEqual: boolean,
): Promise<{ contained: boolean; targetMissing?: boolean; readError?: SafeCaptionReadErrorDetail }> {
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(datasetDir);
  } catch (err) {
    const code = getErrCode(err);
    return { contained: false, readError: { code: code || 'REALPATH_ERROR', message: formatErrMessage(err) } };
  }
  let realTarget: string;
  try {
    realTarget = datasetDir === targetPath ? realRoot : await fs.promises.realpath(targetPath);
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ENOENT') return { contained: false, targetMissing: true };
    return { contained: false, readError: { code: code || 'REALPATH_ERROR', message: formatErrMessage(err) } };
  }
  const rootCmp = normalizePathForCmp(realRoot);
  const targetCmp = normalizePathForCmp(realTarget);
  const contained = allowEqual
    ? targetCmp === rootCmp || targetCmp.startsWith(withTrailingSep(rootCmp))
    : targetCmp.startsWith(withTrailingSep(rootCmp));
  return { contained };
}

export async function readCaptionFileAtPathAsync(
  datasetDir: string,
  rawCapPath: string,
): Promise<SafeCaptionReadResult> {
  const parentDir = path.dirname(rawCapPath);
  const capPath = resolveSingleSegmentChild(parentDir, path.basename(rawCapPath));
  if (!capPath) return { exists: false, content: '', rawBytes: null, capPath: null, unsafeSymlink: true };

  let lst: fs.Stats;
  try {
    lst = await fs.promises.lstat(capPath);
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ENOENT') {
      const parentCheck = await checkRealContainmentAsync(datasetDir, parentDir, true);
      if (parentCheck.readError) {
        return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false, readError: parentCheck.readError };
      }
      if (!parentCheck.contained && !parentCheck.targetMissing) {
        return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: true };
      }
      return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false };
    }
    return {
      exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false,
      readError: { code: code || 'STAT_ERROR', message: `检查标注文件 ${path.basename(capPath)} 状态失败（${code || 'STAT_ERROR'}）：${formatErrMessage(err)}` },
    };
  }
  if (lst.isSymbolicLink()) return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: true };
  if (lst.isDirectory()) {
    return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false, readError: { code: 'EISDIR', message: `标注目标 ${path.basename(capPath)} 为目录而非文件` } };
  }
  if (!lst.isFile()) {
    return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false, readError: { code: 'ENOTFILE', message: `标注目标 ${path.basename(capPath)} 不是普通文件` } };
  }

  const realCheck = await checkRealContainmentAsync(datasetDir, capPath, false);
  if (realCheck.readError) return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false, readError: realCheck.readError };
  if (realCheck.targetMissing) return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false };
  if (!realCheck.contained) return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: true };

  const tooLarge = (): SafeCaptionReadResult => ({
    exists: false, fileExists: true, content: '', rawBytes: null, capPath, unsafeSymlink: false,
    readError: { code: 'CAPTION_TOO_LARGE', message: '标注文件超过 2 MiB，已锁定只读' },
  });
  if (lst.size > MAX_CAPTION_BYTES) return tooLarge();

  let rawBytes: Buffer;
  try {
    const handle = await fs.promises.open(capPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.dev !== lst.dev || current.ino !== lst.ino) {
        throw Object.assign(new Error('标注路径在读取期间变化'), { code: 'CAPTION_CHANGED' });
      }
      if (current.size > MAX_CAPTION_BYTES) return tooLarge();
      const buf = Buffer.allocUnsafe(Math.min(current.size + 1, MAX_CAPTION_BYTES + 1));
      let offset = 0;
      while (offset < buf.length) {
        const { bytesRead } = await handle.read(buf, offset, buf.length - offset, null);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > MAX_CAPTION_BYTES) return tooLarge();
      if (offset !== current.size) throw Object.assign(new Error('标注长度在读取期间变化'), { code: 'CAPTION_CHANGED' });
      rawBytes = buf.subarray(0, offset);
    } finally {
      await handle.close();
    }
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ENOENT') return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false };
    return {
      exists: false, fileExists: true, content: '', rawBytes: null, capPath, unsafeSymlink: false,
      readError: { code: code || 'READ_ERROR', message: `读取标注文件 ${path.basename(capPath)} 失败（${code || 'READ_ERROR'}）：${formatErrMessage(err)}` },
    };
  }
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    return { exists: true, fileExists: true, content, rawBytes, capPath, unsafeSymlink: false };
  } catch {
    return {
      exists: false, fileExists: true, content: '', rawBytes, capPath, unsafeSymlink: false,
      readError: { code: INVALID_UTF8_ERROR_CODE, message: `标注文件 ${path.basename(capPath)} 不是有效的 UTF-8 编码，无法无损解码` },
    };
  }
}

export async function readSafeCaptionFileAsync(datasetDir: string, imgFullPath: string): Promise<SafeCaptionReadResult> {
  const ext = path.extname(imgFullPath);
  const capFileName = `${path.basename(imgFullPath, ext)}.txt`;
  const capPath = resolveSingleSegmentChild(path.dirname(imgFullPath), capFileName);
  if (!capPath) return { exists: false, content: '', rawBytes: null, capPath: null, unsafeSymlink: true };
  return readCaptionFileAtPathAsync(datasetDir, capPath);
}

export async function walkDatasetFilesAsync(dirPath: string, maxDepth = MAX_SCAN_DEPTH,
  onFile?: (relative: string, bytes: number) => void, strict=false): Promise<WalkDatasetResult> {
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(dirPath);
  } catch (error) {
    if(strict)throw error;
    return { images: [], videos: [], totalFiles: 0, totalBytes: 0, truncatedByDepth: false, maxDepthReached: 0, signature: '' };
  }
  const rootPrefix = withTrailingSep(normalizePathForCmp(realRoot));
  const visitedDirs = new Set<string>([normalizePathForCmp(realRoot)]);
  const images: WalkedImageFile[] = [];
  const videos: WalkedImageFile[] = [];
  const sigParts: string[] = [];
  let totalFiles = 0;
  let totalBytes = 0;
  let truncatedByDepth = false;
  let maxDepthReached = 0;

  const walk = async (cur: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > maxDepthReached) maxDepthReached = depth;
    let dirStat: fs.BigIntStats;
    let entries: fs.Dirent[];
    try {
      dirStat = await fs.promises.stat(cur, { bigint: true });
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch (error) {
      if(strict)throw error;
      return;
    }
    sigParts.push(`D:${relPrefix}:${dirStat.mtimeNs.toString()}`);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || (ent.isDirectory() && ent.name.startsWith('_')) || ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (depth >= maxDepth) { truncatedByDepth = true; continue; }
        let realSub: string;
        try { realSub = await fs.promises.realpath(full); } catch (error) { if(strict)throw error;continue; }
        const subCmp = normalizePathForCmp(realSub);
        if (!subCmp.startsWith(rootPrefix) || visitedDirs.has(subCmp)) continue;
        visitedDirs.add(subCmp);
        await walk(full, rel, depth + 1);
      } else if (ent.isFile()) {
        let st: fs.BigIntStats;
        try { st = await fs.promises.lstat(full, { bigint: true }); } catch (error) { if(strict)throw error;continue; }
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const sizeNum = Number(st.size);
        totalFiles++;
        totalBytes += sizeNum;
        onFile?.(rel, sizeNum);
        const ext = path.extname(ent.name).toLowerCase();
        const video = ['.mp4', '.webm', '.mov'].includes(ext);
        if (video) videos.push({ filename: rel, fullPath: full, dirPath: cur, ext, size: sizeNum, mtimeMs: Number(st.mtimeMs) });
        if (IMAGE_EXTS.has(ext) || video || ext === '.txt' || ext === '.json') {
          sigParts.push(`F:${rel}:${sizeNum}:${st.mtimeNs.toString()}:${st.ctimeNs.toString()}`);
        }
        if (IMAGE_EXTS.has(ext)) {
          images.push({ filename: rel, fullPath: full, dirPath: cur, ext, size: sizeNum, mtimeMs: Number(st.mtimeMs) });
        }
      }
    }
  };

  await walk(dirPath, '', 0);
  images.sort((a, b) => a.filename.localeCompare(b.filename));
  const signature = crypto.createHash('sha256').update(sigParts.join('\n')).digest('hex');
  return { images, videos, totalFiles, totalBytes, truncatedByDepth, maxDepthReached, signature };
}
