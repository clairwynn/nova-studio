import fs from 'node:fs';
import { invalidateDatasetHealthCache } from './analyzer.js';
import {
  assertSafeCaptionTarget,
  hashCaptionBytes,
  readCaptionFileAtPath,
  removeCaptionSafely,
  UnsafeCaptionPathError,
  writeCaptionAtomically,
} from './captionFs.js';

export interface CaptionUndoEntry {
  filename: string;
  capPath: string;
  existed: boolean;
  previousContent: string;
  previousBytesBase64: string | null;
  previousSha256: string | null;
  afterExisted: boolean;
  afterContent: string;
  afterBytesBase64: string | null;
  afterSha256: string | null;
}

export interface CaptionUndoSnapshot {
  snapshotId: string;
  action: 'prepend_trigger' | 'append_trigger' | 'replace' | 'replace_text' | 'create_missing';
  createdAt: number;
  entries: CaptionUndoEntry[];
}

export interface CaptionUndoResult {
  ok: true;
  restoredCount: number;
  snapshotId: string;
  undoAvailable: boolean;
}

export type CaptionUndoConflictReason = 'modified' | 'deleted' | 'created' | 'read_error' | 'unsafe_path';

export interface CaptionUndoConflict {
  filename: string;
  capPath: string;
  reason: CaptionUndoConflictReason;
  detail: string;
  errorCode?: string;
}

export class CaptionUndoConflictError extends Error {
  readonly snapshotId: string;
  readonly conflicts: CaptionUndoConflict[];

  constructor(message: string, snapshotId: string, conflicts: CaptionUndoConflict[]) {
    super(message);
    this.name = 'CaptionUndoConflictError';
    this.snapshotId = snapshotId;
    this.conflicts = conflicts;
  }
}

export interface CaptionUndoStore {
  push(datasetDir: string, snapshot: CaptionUndoSnapshot): void;
  peek(datasetDir: string): CaptionUndoSnapshot | null;
  pop(datasetDir: string): CaptionUndoSnapshot | null;
  replaceTop(datasetDir: string, snapshot: CaptionUndoSnapshot): boolean;
  hasUndo(datasetDir: string): boolean;
  clear(datasetDir?: string): void;
}

const MAX_UNDO_PER_DATASET = 5;
const MAX_UNDO_DATASETS = 32;

function normalizeDatasetKey(dirPath: string): string {
  try {
    const real = fs.realpathSync(dirPath);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    return process.platform === 'win32' ? dirPath.toLowerCase() : dirPath;
  }
}

export function createCaptionUndoStore(): CaptionUndoStore {
  const stacks = new Map<string, CaptionUndoSnapshot[]>();

  return {
    push(datasetDir, snapshot) {
      const key = normalizeDatasetKey(datasetDir);
      if (!stacks.has(key) && stacks.size >= MAX_UNDO_DATASETS) {
        const oldest = stacks.keys().next().value;
        if (oldest !== undefined) stacks.delete(oldest);
      }
      const list = stacks.get(key) ?? [];
      list.push(snapshot);
      if (list.length > MAX_UNDO_PER_DATASET) list.shift();
      stacks.delete(key);
      stacks.set(key, list);
    },
    peek(datasetDir) {
      const list = stacks.get(normalizeDatasetKey(datasetDir));
      return list && list.length > 0 ? (list[list.length - 1] ?? null) : null;
    },
    pop(datasetDir) {
      const key = normalizeDatasetKey(datasetDir);
      const list = stacks.get(key);
      if (!list || list.length === 0) return null;
      const top = list.pop() ?? null;
      if (list.length === 0) stacks.delete(key);
      return top;
    },
    replaceTop(datasetDir, snapshot) {
      const key = normalizeDatasetKey(datasetDir);
      const list = stacks.get(key);
      if (!list || list.length === 0) return false;
      const top = list[list.length - 1];
      if (!top || top.snapshotId !== snapshot.snapshotId) return false;
      list[list.length - 1] = snapshot;
      return true;
    },
    hasUndo(datasetDir) {
      const list = stacks.get(normalizeDatasetKey(datasetDir));
      return Boolean(list && list.length > 0);
    },
    clear(datasetDir) {
      if (!datasetDir) {
        stacks.clear();
        return;
      }
      stacks.delete(normalizeDatasetKey(datasetDir));
    },
  };
}

function formatConflictSummary(conflicts: CaptionUndoConflict[]): string {
  const labels: Record<CaptionUndoConflictReason, string> = {
    modified: '已被手工修改',
    deleted: '已被删除',
    created: '已被意外新建',
    read_error: '读取失败',
    unsafe_path: '路径不安全或为符号链接',
  };
  const preview = conflicts
    .slice(0, 5)
    .map((c) => `${c.filename}（${labels[c.reason]}${c.errorCode ? `: ${c.errorCode}` : ''}）`)
    .join('、');
  const suffix = conflicts.length > 5 ? ` 等 ${conflicts.length} 个文件` : '';
  return `撤销已中止（未修改磁盘，快照已保留）：${preview}${suffix}`;
}

export function verifyCaptionUndoSnapshot(datasetDir: string, snapshot: CaptionUndoSnapshot): void {
  const unsafePaths: string[] = [];
  const conflicts: CaptionUndoConflict[] = [];

  for (const entry of snapshot.entries) {
    const cap = readCaptionFileAtPath(datasetDir, entry.capPath);
    if (cap.readError) {
      conflicts.push({
        filename: entry.filename,
        capPath: entry.capPath,
        reason: 'read_error',
        errorCode: cap.readError.code,
        detail: `无法读取当前标注文件（${cap.readError.code}）：${cap.readError.message}`,
      });
      continue;
    }
    if (cap.unsafeSymlink || !cap.capPath) {
      unsafePaths.push(entry.filename);
      continue;
    }
    if (!entry.afterExisted) {
      if (cap.exists) {
        conflicts.push({
          filename: entry.filename,
          capPath: entry.capPath,
          reason: 'created',
          detail: '批量写后原本不存在的标注文件已被新建，已保护现状',
        });
      }
      continue;
    }
    if (!cap.exists || !cap.rawBytes) {
      conflicts.push({
        filename: entry.filename,
        capPath: entry.capPath,
        reason: 'deleted',
        detail: '批量写后的标注文件已不存在或被删除，已保护现状',
      });
      continue;
    }
    const expectedAfterBytes =
      typeof entry.afterBytesBase64 === 'string'
        ? Buffer.from(entry.afterBytesBase64, 'base64')
        : Buffer.from(entry.afterContent, 'utf8');
    const currentSha = hashCaptionBytes(cap.rawBytes);
    const expectedSha = entry.afterSha256 ?? hashCaptionBytes(expectedAfterBytes);
    if (!cap.rawBytes.equals(expectedAfterBytes) || currentSha !== expectedSha) {
      conflicts.push({
        filename: entry.filename,
        capPath: entry.capPath,
        reason: 'modified',
        detail: '批量写后该标注文件已被修改，已保护当前内容',
      });
    }
  }

  if (unsafePaths.length > 0) {
    throw new UnsafeCaptionPathError(`检测到越权或符号链接标注文件，已拒绝撤销：${unsafePaths.join(', ')}`, unsafePaths);
  }
  if (conflicts.length > 0) {
    throw new CaptionUndoConflictError(formatConflictSummary(conflicts), snapshot.snapshotId, conflicts);
  }
  for (const entry of snapshot.entries) {
    assertSafeCaptionTarget(datasetDir, entry.capPath);
  }
}

export function restoreCaptionUndoEntry(datasetDir: string, entry: CaptionUndoEntry): boolean {
  if (entry.existed) {
    const restoreBytes =
      typeof entry.previousBytesBase64 === 'string'
        ? Buffer.from(entry.previousBytesBase64, 'base64')
        : Buffer.from(entry.previousContent, 'utf8');
    if (entry.previousSha256 !== null && hashCaptionBytes(restoreBytes) !== entry.previousSha256) {
      throw new Error(`撤销快照原始字节校验失败：${entry.filename}`);
    }
    writeCaptionAtomically(datasetDir, entry.capPath, restoreBytes);
    return true;
  }
  return removeCaptionSafely(datasetDir, entry.capPath);
}

export function executeCaptionUndo(datasetDir: string, undoStore: CaptionUndoStore): CaptionUndoResult | null {
  const snapshot = undoStore.peek(datasetDir);
  if (!snapshot) return null;

  verifyCaptionUndoSnapshot(datasetDir, snapshot);

  const remaining = [...snapshot.entries];
  let restoredCount = 0;
  let completedAny = false;
  try {
    while (remaining.length > 0) {
      const entry = remaining[remaining.length - 1];
      if (!entry) {
        remaining.pop();
        continue;
      }
      if (restoreCaptionUndoEntry(datasetDir, entry)) {
        restoredCount++;
      }
      remaining.pop();
      completedAny = true;
    }
  } catch (err) {
    if (completedAny) {
      undoStore.replaceTop(datasetDir, { ...snapshot, entries: remaining });
      invalidateDatasetHealthCache(datasetDir);
    }
    throw err;
  }

  if (undoStore.peek(datasetDir)?.snapshotId === snapshot.snapshotId) {
    undoStore.pop(datasetDir);
  }
  invalidateDatasetHealthCache(datasetDir);
  return {
    ok: true,
    restoredCount,
    snapshotId: snapshot.snapshotId,
    undoAvailable: undoStore.hasUndo(datasetDir),
  };
}
