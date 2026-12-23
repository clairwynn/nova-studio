import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  computeByteHistogram,
  computePngRgbFingerprint,
  extractJpegScanHash,
  histL1,
  rgbMad,
} from './imageFingerprint.js';
import { inspectImageFile, type ImageFormat, type ImageHeaderResult } from './imageHeader.js';
import { readSafeCaptionFile, walkDatasetFiles, type WalkedImageFile } from './utils.js';

const HASH_CHUNK_BYTES = 64 * 1024;
const NEAR_READ_MAX_BYTES = 16 * 1024 * 1024;
const MAX_BUCKET_PAIRWISE = 400;
const PNG_RGB_MAD_THRESHOLD = 5.0;
const FALLBACK_SIZE_RATIO_THRESHOLD = 0.02;
const FALLBACK_HIST_L1_THRESHOLD = 0.08;
const FALLBACK_MIN_BYTES = 512;

export interface DuplicateGroupDetail {
  id: string;
  kind: 'exact' | 'near';
  reason: string;
  files: string[];
  keepSuggestion: string;
  removableFiles: string[];
  wastedBytes: number;
}

export interface DatasetDedupeReport {
  totalImages: number;
  duplicateGroups: string[][];
  exactGroups: string[][];
  nearGroups: string[][];
  groups: DuplicateGroupDetail[];
  duplicateFileCount: number;
  reclaimableBytes: number;
}

export interface PreScannedImageForDedupe {
  file: WalkedImageFile;
  header: ImageHeaderResult;
  hasCaption: boolean;
}

export interface DedupeOptions {
  includeNear?: boolean;
  preScanned?: PreScannedImageForDedupe[];
}

interface RepFeatures {
  file: WalkedImageFile;
  format: ImageFormat;
  pngRgbFp: Uint8Array | null;
  jpegScanHash: string | null;
  byteHist: Float64Array | null;
  loaded: boolean;
}

export function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, HASH_CHUNK_BYTES, null);
      if (n <= 0) break;
      hash.update(n === HASH_CHUNK_BYTES ? chunk : chunk.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function loadRepFeatures(rep: RepFeatures): void {
  if (rep.loaded) return;
  rep.loaded = true;
  if (rep.file.size <= 0 || rep.file.size > NEAR_READ_MAX_BYTES) return;
  let buf: Buffer;
  try {
    buf = fs.readFileSync(rep.file.fullPath);
  } catch {
    return;
  }
  if (rep.format === 'png') {
    rep.pngRgbFp = computePngRgbFingerprint(buf);
  } else if (rep.format === 'jpeg') {
    rep.jpegScanHash = extractJpegScanHash(buf);
    if (!rep.jpegScanHash) rep.byteHist = computeByteHistogram(buf);
  } else {
    rep.byteHist = computeByteHistogram(buf);
  }
}

function areNearDuplicates(a: RepFeatures, b: RepFeatures): boolean {
  loadRepFeatures(a);
  loadRepFeatures(b);
  if (a.pngRgbFp && b.pngRgbFp) return rgbMad(a.pngRgbFp, b.pngRgbFp) <= PNG_RGB_MAD_THRESHOLD;
  if (a.jpegScanHash && b.jpegScanHash) return a.jpegScanHash === b.jpegScanHash;
  if (a.byteHist && b.byteHist && a.file.size >= FALLBACK_MIN_BYTES && b.file.size >= FALLBACK_MIN_BYTES) {
    const ratio = Math.abs(a.file.size - b.file.size) / Math.max(a.file.size, b.file.size);
    return ratio <= FALLBACK_SIZE_RATIO_THRESHOLD && histL1(a.byteHist, b.byteHist) <= FALLBACK_HIST_L1_THRESHOLD;
  }
  return false;
}

function ufFind(parent: number[], x: number): number {
  let cur = x;
  while ((parent[cur] ?? cur) !== cur) {
    const p = parent[cur] ?? cur;
    parent[cur] = parent[p] ?? p;
    cur = p;
  }
  return cur;
}

function ufUnion(parent: number[], a: number, b: number): void {
  const ra = ufFind(parent, a);
  const rb = ufFind(parent, b);
  if (ra !== rb) parent[rb] = ra;
}

export function analyzeDatasetDuplicates(dirPath: string, opts: DedupeOptions = {}): DatasetDedupeReport {
  const includeNear = opts.includeNear !== false;
  const scanned: PreScannedImageForDedupe[] =
    opts.preScanned ??
    walkDatasetFiles(dirPath).images.map((file) => {
      const header = inspectImageFile(file.fullPath);
      const cap = readSafeCaptionFile(dirPath, file.fullPath);
      return { file, header, hasCaption: cap.exists && cap.content.trim().length > 0 };
    });

  const byFile = new Map<string, PreScannedImageForDedupe>();
  const shaClusters = new Map<string, PreScannedImageForDedupe[]>();
  for (const item of scanned) {
    byFile.set(item.file.filename, item);
    if (item.file.size <= 0) continue;
    let sha: string;
    try {
      sha = computeFileSha256(item.file.fullPath);
    } catch {
      continue;
    }
    const list = shaClusters.get(sha);
    if (list) list.push(item);
    else shaClusters.set(sha, [item]);
  }

  const shaKeys = Array.from(shaClusters.keys()).sort();
  const exactGroups: string[][] = [];
  for (const sha of shaKeys) {
    const members = shaClusters.get(sha) ?? [];
    if (members.length >= 2) {
      exactGroups.push(members.map((m) => m.file.filename).sort((a, b) => a.localeCompare(b)));
    }
  }
  exactGroups.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));

  const parent = Array.from({ length: shaKeys.length }, (_, i) => i);
  if (includeNear) {
    const buckets = new Map<string, { idx: number; rep: RepFeatures }[]>();
    for (let idx = 0; idx < shaKeys.length; idx++) {
      const first = (shaClusters.get(shaKeys[idx] ?? '') ?? [])[0];
      if (!first || !first.header.ok || first.header.width === null || first.header.height === null) continue;
      const key = `${first.header.format}:${first.header.width}x${first.header.height}`;
      const rep: RepFeatures = {
        file: first.file,
        format: first.header.format,
        pngRgbFp: null,
        jpegScanHash: null,
        byteHist: null,
        loaded: false,
      };
      const list = buckets.get(key);
      if (list) list.push({ idx, rep });
      else buckets.set(key, [{ idx, rep }]);
    }
    for (const bucket of buckets.values()) {
      if (bucket.length < 2) continue;
      const limit = Math.min(bucket.length, MAX_BUCKET_PAIRWISE);
      for (let i = 0; i < limit; i++) {
        const left = bucket[i];
        if (!left) continue;
        for (let j = i + 1; j < limit; j++) {
          const right = bucket[j];
          if (!right || ufFind(parent, left.idx) === ufFind(parent, right.idx)) continue;
          if (areNearDuplicates(left.rep, right.rep)) ufUnion(parent, left.idx, right.idx);
        }
      }
    }
  }

  const components = new Map<number, { shaCount: number; files: string[] }>();
  for (let idx = 0; idx < shaKeys.length; idx++) {
    const root = ufFind(parent, idx);
    const members = shaClusters.get(shaKeys[idx] ?? '') ?? [];
    const comp = components.get(root) ?? { shaCount: 0, files: [] };
    comp.shaCount += 1;
    for (const m of members) comp.files.push(m.file.filename);
    components.set(root, comp);
  }

  const nearGroups: string[][] = [];
  const rawGroups: { kind: 'exact' | 'near'; files: string[] }[] = [];
  for (const comp of components.values()) {
    if (comp.files.length < 2) continue;
    comp.files.sort((a, b) => a.localeCompare(b));
    const kind = comp.shaCount > 1 ? 'near' : 'exact';
    if (kind === 'near') nearGroups.push(comp.files);
    rawGroups.push({ kind, files: comp.files });
  }
  nearGroups.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
  rawGroups.sort((a, b) => (a.files[0] ?? '').localeCompare(b.files[0] ?? ''));

  let duplicateFileCount = 0;
  let reclaimableBytes = 0;
  const groups: DuplicateGroupDetail[] = rawGroups.map((g, i) => {
    const sortedForKeep = [...g.files].sort((a, b) => {
      const ia = byFile.get(a);
      const ib = byFile.get(b);
      const capDiff = Number(Boolean(ib?.hasCaption)) - Number(Boolean(ia?.hasCaption));
      if (capDiff !== 0) return capDiff;
      const sizeDiff = (ib?.file.size ?? 0) - (ia?.file.size ?? 0);
      return sizeDiff !== 0 ? sizeDiff : a.localeCompare(b);
    });
    const keepSuggestion = sortedForKeep[0] ?? g.files[0] ?? '';
    const removableFiles = g.files.filter((f) => f !== keepSuggestion);
    const wastedBytes = removableFiles.reduce((sum, f) => sum + (byFile.get(f)?.file.size ?? 0), 0);
    duplicateFileCount += removableFiles.length;
    reclaimableBytes += wastedBytes;
    return {
      id: `${g.kind}-${i + 1}`,
      kind: g.kind,
      reason: g.kind === 'exact' ? 'SHA-256 完全一致' : '同尺寸像素/内容高度近似',
      files: g.files,
      keepSuggestion,
      removableFiles,
      wastedBytes,
    };
  });

  return {
    totalImages: scanned.length,
    duplicateGroups: groups.map((g) => g.files),
    exactGroups,
    nearGroups,
    groups,
    duplicateFileCount,
    reclaimableBytes,
  };
}
