import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  readSafeCaptionFile,
  UNSAFE_SYMLINK_ERROR_CODE,
  type CaptionStatus,
  type SafeCaptionReadResult,
} from './captionFs.js';
import { IMAGE_EXTS, normalizePathForCmp, withTrailingSep } from './pathSafety.js';

export {
  decodeZipEntryName,
  getImageMime,
  IMAGE_EXTS,
  isPathContainedOrEqualReal,
  isPathContainedReal,
  isSameOrNested,
  pathExistsOrSymlink,
  resolveSafeChildPath,
  resolveSingleSegmentChild,
  safeDeleteDatasetDir,
  sanitizeDatasetName,
  validateArchiveEntryPath,
} from './pathSafety.js';

export {
  assertSafeCaptionTarget,
  CaptionReadError,
  hashCaptionBytes,
  hashCaptionContent,
  INVALID_UTF8_ERROR_CODE,
  readCaptionFileAtPath,
  readSafeCaptionFile,
  removeCaptionSafely,
  UNSAFE_SYMLINK_ERROR_CODE,
  UnsafeCaptionPathError,
  writeCaptionAtomically,
  type CaptionReadFailure,
  type CaptionStatus,
  type SafeCaptionReadErrorDetail,
  type SafeCaptionReadResult,
} from './captionFs.js';

export const MAX_SCAN_DEPTH = 32;

export interface WalkedImageFile {
  filename: string;
  fullPath: string;
  dirPath: string;
  ext: string;
  size: number;
  mtimeMs: number;
}

export interface WalkDatasetResult {
  images: WalkedImageFile[];
  videos: WalkedImageFile[];
  totalFiles: number;
  totalBytes: number;
  truncatedByDepth: boolean;
  maxDepthReached: number;
  signature: string;
}

export interface CaptionInspection {
  caption: string;
  hasCaptionFile: boolean;
  hasCaption: boolean;
  captionStatus: CaptionStatus;
  captionEditable: boolean;
  captionError?: string;
  captionErrorCode?: string;
}

export interface ScannedDatasetItem extends CaptionInspection {
  filename: string;
  size: number;
}

export function inspectCaptionReadResult(cap: SafeCaptionReadResult): CaptionInspection {
  if (cap.readError) {
    return {
      caption: '',
      hasCaptionFile: Boolean(cap.fileExists),
      hasCaption: false,
      captionStatus: 'read_error',
      captionEditable: false,
      captionError: cap.readError.message,
      captionErrorCode: cap.readError.code,
    };
  }
  if (cap.unsafeSymlink || !cap.capPath) {
    return {
      caption: '',
      hasCaptionFile: false,
      hasCaption: false,
      captionStatus: 'read_error',
      captionEditable: false,
      captionError: '检测到符号链接或越界标注文件，已锁定只读以保护原件',
      captionErrorCode: UNSAFE_SYMLINK_ERROR_CODE,
    };
  }
  if (!cap.exists) {
    return {
      caption: '',
      hasCaptionFile: false,
      hasCaption: false,
      captionStatus: 'missing',
      captionEditable: true,
    };
  }
  const hasCaption = cap.content.trim().length > 0;
  return {
    caption: cap.content,
    hasCaptionFile: true,
    hasCaption,
    captionStatus: hasCaption ? 'ok' : 'empty',
    captionEditable: true,
  };
}

export function walkDatasetFiles(dirPath: string, maxDepth = MAX_SCAN_DEPTH): WalkDatasetResult {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(dirPath);
  } catch {
    return { images: [], videos: [], totalFiles: 0, totalBytes: 0, truncatedByDepth: false, maxDepthReached: 0, signature: '' };
  }
  const rootPrefix = withTrailingSep(normalizePathForCmp(realRoot));
  const visitedDirs = new Set<string>([normalizePathForCmp(realRoot)]);
  const images: WalkedImageFile[] = [], videos: WalkedImageFile[] = [];
  const sigParts: string[] = [];
  let totalFiles = 0;
  let totalBytes = 0;
  let truncatedByDepth = false;
  let maxDepthReached = 0;

  const walk = (cur: string, relPrefix: string, depth: number) => {
    if (depth > maxDepthReached) maxDepthReached = depth;
    let dirStat: fs.BigIntStats;
    let entries: fs.Dirent[];
    try {
      dirStat = fs.statSync(cur, { bigint: true });
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    sigParts.push(`D:${relPrefix}:${dirStat.mtimeNs.toString()}`);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || (ent.isDirectory() && ent.name.startsWith('_')) || ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (depth >= maxDepth) {
          truncatedByDepth = true;
          continue;
        }
        let realSub: string;
        try {
          realSub = fs.realpathSync(full);
        } catch {
          continue;
        }
        const subCmp = normalizePathForCmp(realSub);
        if (!subCmp.startsWith(rootPrefix) || visitedDirs.has(subCmp)) continue;
        visitedDirs.add(subCmp);
        walk(full, rel, depth + 1);
      } else if (ent.isFile()) {
        let st: fs.BigIntStats;
        try {
          st = fs.lstatSync(full, { bigint: true });
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const sizeNum = Number(st.size);
        totalFiles++;
        totalBytes += sizeNum;
        const ext = path.extname(ent.name).toLowerCase();
        const video = ['.mp4','.webm','.mov'].includes(ext);
        if (video) videos.push({ filename:rel, fullPath:full, dirPath:cur, ext, size:sizeNum, mtimeMs:Number(st.mtimeMs) });
        if (IMAGE_EXTS.has(ext) || video || ext === '.txt' || ext === '.json') {
          sigParts.push(`F:${rel}:${sizeNum}:${st.mtimeNs.toString()}:${st.ctimeNs.toString()}`);
        }
        if (IMAGE_EXTS.has(ext)) {
          images.push({ filename: rel, fullPath: full, dirPath: cur, ext, size: sizeNum, mtimeMs: Number(st.mtimeMs) });
        }
      }
    }
  };

  walk(dirPath, '', 0);
  images.sort((a, b) => a.filename.localeCompare(b.filename));
  const signature = crypto.createHash('sha256').update(sigParts.join('\n')).digest('hex');
  return { images, videos, totalFiles, totalBytes, truncatedByDepth, maxDepthReached, signature };
}

export function scanDatasetStats(dirPath: string): { fileCount: number; imageCount: number; totalBytes: number } {
  const walked = walkDatasetFiles(dirPath);
  return { fileCount: walked.totalFiles, imageCount: walked.images.length, totalBytes: walked.totalBytes };
}

export function scanDatasetItems(dirPath: string): ScannedDatasetItem[] {
  const walked = walkDatasetFiles(dirPath);
  return walked.images.map((img) => {
    const cap = inspectCaptionReadResult(readSafeCaptionFile(dirPath, img.fullPath));
    return {
      filename: img.filename,
      size: img.size,
      ...cap,
    };
  });
}
