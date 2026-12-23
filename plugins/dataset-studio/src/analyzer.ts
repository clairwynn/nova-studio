import fs from 'node:fs';
import { analyzeDatasetDuplicates, type PreScannedImageForDedupe } from './dedupe.js';
import { inspectImageFile, type ImageFormat } from './imageHeader.js';
import {
  inspectCaptionReadResult,
  readSafeCaptionFile,
  resolveSafeChildPath,
  walkDatasetFiles,
  type CaptionStatus,
  type WalkDatasetResult,
} from './utils.js';

export type { CaptionStatus } from './utils.js';

export type AspectBucketLabel = '1:1' | '3:4' | '4:3' | '16:9' | '9:16' | 'other';

export interface AspectBucketCount {
  label: AspectBucketLabel;
  count: number;
}

export interface DatasetGalleryItem {
  filename: string;
  caption: string;
  size: number;
  hasCaptionFile: boolean;
  hasCaption: boolean;
  captionStatus: CaptionStatus;
  captionEditable: boolean;
  captionError?: string;
  captionErrorCode?: string;
  width: number | null;
  height: number | null;
  format: ImageFormat;
  aspectBucket: AspectBucketLabel | null;
  lowRes: boolean;
  corrupted: boolean;
  corruptedReason?: string;
}

export interface DatasetHealthReport {
  totalImages: number;
  captionedCount: number;
  missingCaptionFiles: string[];
  emptyCaptionFiles: string[];
  captionReadErrorFiles: string[];
  corruptedFiles: string[];
  smallImageFiles: string[];
  aspectBuckets: AspectBucketCount[];
  duplicateGroups: string[][];
  readyForTraining: boolean;
  captionCoverage: number;
  truncatedByDepth: boolean;
  analyzedAt: number;
}

export interface DatasetAnalysisOutput {
  report: DatasetHealthReport;
  items: DatasetGalleryItem[];
}

export interface CachedDatasetAnalysisOutput extends DatasetAnalysisOutput {
  cached: boolean;
}

const LOW_RES_SHORT_EDGE_PX = 512;
const ASPECT_TOLERANCE = 0.12;
const MAX_CACHE_ENTRIES = 64;

const CANONICAL_BUCKETS: readonly { label: Exclude<AspectBucketLabel, 'other'>; ratio: number }[] = [
  { label: '1:1', ratio: 1 },
  { label: '3:4', ratio: 3 / 4 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '16:9', ratio: 16 / 9 },
  { label: '9:16', ratio: 9 / 16 },
];

const BUCKET_ORDER: Record<AspectBucketLabel, number> = {
  '1:1': 0,
  '3:4': 1,
  '4:3': 2,
  '16:9': 3,
  '9:16': 4,
  other: 5,
};

interface CacheEntry {
  signature: string;
  report: DatasetHealthReport;
  items: DatasetGalleryItem[];
}

const healthCache = new Map<string, CacheEntry>();

function normalizeCacheKey(dirPath: string): string {
  try {
    const real = fs.realpathSync(dirPath);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    return process.platform === 'win32' ? dirPath.toLowerCase() : dirPath;
  }
}

export function classifyAspectBucket(width: number, height: number): AspectBucketLabel {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 'other';
  }
  const ratio = width / height;
  let bestLabel: AspectBucketLabel = 'other';
  let bestDist = Number.POSITIVE_INFINITY;
  for (const b of CANONICAL_BUCKETS) {
    const relDist = Math.abs(ratio - b.ratio) / b.ratio;
    if (relDist <= ASPECT_TOLERANCE && relDist < bestDist) {
      bestDist = relDist;
      bestLabel = b.label;
    }
  }
  return bestLabel;
}

function analyzeWalkedDataset(dirPath: string, walked: WalkDatasetResult): DatasetAnalysisOutput {
  const items: DatasetGalleryItem[] = [];
  const missingCaptionFiles: string[] = [];
  const emptyCaptionFiles: string[] = [];
  const captionReadErrorFiles: string[] = [];
  const corruptedFiles: string[] = [];
  const smallImageFiles: string[] = [];
  const bucketCounts = new Map<AspectBucketLabel, number>();
  const preScanned: PreScannedImageForDedupe[] = [];
  let captionedCount = 0;

  for (const img of walked.images) {
    const header = inspectImageFile(img.fullPath);
    const cap = inspectCaptionReadResult(readSafeCaptionFile(dirPath, img.fullPath));

    if (cap.captionStatus === 'ok') {
      captionedCount++;
    } else if (cap.captionStatus === 'read_error') {
      captionReadErrorFiles.push(img.filename);
    } else {
      missingCaptionFiles.push(img.filename);
      if (cap.captionStatus === 'empty') emptyCaptionFiles.push(img.filename);
    }

    const corrupted = !header.ok;
    let lowRes = false;
    let aspectBucket: AspectBucketLabel | null = null;
    if (corrupted) {
      corruptedFiles.push(img.filename);
    } else if (header.width !== null && header.height !== null) {
      if (Math.min(header.width, header.height) < LOW_RES_SHORT_EDGE_PX) {
        lowRes = true;
        smallImageFiles.push(img.filename);
      }
      aspectBucket = classifyAspectBucket(header.width, header.height);
      bucketCounts.set(aspectBucket, (bucketCounts.get(aspectBucket) ?? 0) + 1);
    }

    items.push({
      filename: img.filename,
      caption: cap.caption,
      size: img.size,
      hasCaptionFile: cap.hasCaptionFile,
      hasCaption: cap.hasCaption,
      captionStatus: cap.captionStatus,
      captionEditable: cap.captionEditable,
      ...(cap.captionError ? { captionError: cap.captionError } : {}),
      ...(cap.captionErrorCode ? { captionErrorCode: cap.captionErrorCode } : {}),
      width: header.width,
      height: header.height,
      format: header.format,
      aspectBucket,
      lowRes,
      corrupted,
      ...(corrupted && header.reason ? { corruptedReason: header.reason } : {}),
    });
    preScanned.push({ file: img, header, hasCaption: cap.hasCaption });
  }

  const aspectBuckets: AspectBucketCount[] = Array.from(bucketCounts.entries())
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : BUCKET_ORDER[a.label] - BUCKET_ORDER[b.label]));

  const dedupe = analyzeDatasetDuplicates(dirPath, { includeNear: true, preScanned });
  const totalImages = items.length;
  const captionCoverage = totalImages > 0 ? Math.round((captionedCount / totalImages) * 10_000) / 10_000 : 0;
  const readyForTraining =
    totalImages > 0 &&
    corruptedFiles.length === 0 &&
    missingCaptionFiles.length === 0 &&
    captionReadErrorFiles.length === 0;

  return {
    items,
    report: {
      totalImages,
      captionedCount,
      missingCaptionFiles,
      emptyCaptionFiles,
      captionReadErrorFiles,
      corruptedFiles,
      smallImageFiles,
      aspectBuckets,
      duplicateGroups: dedupe.duplicateGroups,
      readyForTraining,
      captionCoverage,
      truncatedByDepth: walked.truncatedByDepth,
      analyzedAt: Date.now(),
    },
  };
}

export function analyzeDatasetDirectory(dirPath: string): DatasetAnalysisOutput {
  const walked = walkDatasetFiles(dirPath);
  return analyzeWalkedDataset(dirPath, walked);
}

export function getDatasetHealthCached(dirPath: string): CachedDatasetAnalysisOutput {
  const key = normalizeCacheKey(dirPath);
  const walked = walkDatasetFiles(dirPath);
  const existing = healthCache.get(key);
  if (existing && existing.signature === walked.signature) {
    healthCache.delete(key);
    healthCache.set(key, existing);
    return { report: existing.report, items: existing.items, cached: true };
  }
  const analyzed = analyzeWalkedDataset(dirPath, walked);
  if (analyzed.report.captionReadErrorFiles.length === 0) {
    if (healthCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = healthCache.keys().next().value;
      if (oldestKey !== undefined) healthCache.delete(oldestKey);
    }
    healthCache.set(key, { signature: walked.signature, report: analyzed.report, items: analyzed.items });
  }
  return { report: analyzed.report, items: analyzed.items, cached: false };
}

export function getDatasetItemsFresh(dirPath: string): DatasetGalleryItem[] {
  const { items, cached } = getDatasetHealthCached(dirPath);
  if (!cached) return items;
  let mutated = false;
  const refreshed = items.map((item) => {
    const imgFullPath = resolveSafeChildPath(dirPath, item.filename);
    if (!imgFullPath) return item;
    const cap = inspectCaptionReadResult(readSafeCaptionFile(dirPath, imgFullPath));
    if (
      item.caption !== cap.caption ||
      item.hasCaptionFile !== cap.hasCaptionFile ||
      item.hasCaption !== cap.hasCaption ||
      item.captionStatus !== cap.captionStatus ||
      item.captionEditable !== cap.captionEditable ||
      item.captionError !== cap.captionError ||
      item.captionErrorCode !== cap.captionErrorCode
    ) {
      mutated = true;
    }
    const { captionError: _ce, captionErrorCode: _cec, ...baseItem } = item;
    return {
      ...baseItem,
      caption: cap.caption,
      hasCaptionFile: cap.hasCaptionFile,
      hasCaption: cap.hasCaption,
      captionStatus: cap.captionStatus,
      captionEditable: cap.captionEditable,
      ...(cap.captionError ? { captionError: cap.captionError } : {}),
      ...(cap.captionErrorCode ? { captionErrorCode: cap.captionErrorCode } : {}),
    };
  });
  if (mutated) invalidateDatasetHealthCache(dirPath);
  return refreshed;
}

export function invalidateDatasetHealthCache(dirPath?: string): void {
  if (!dirPath) {
    healthCache.clear();
    return;
  }
  const rawKey = process.platform === 'win32' ? dirPath.toLowerCase() : dirPath;
  healthCache.delete(rawKey);
  healthCache.delete(normalizeCacheKey(dirPath));
}
