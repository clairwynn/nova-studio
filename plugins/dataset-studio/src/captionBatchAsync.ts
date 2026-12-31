import crypto from 'node:crypto';
import { invalidateDatasetHealthCache } from './analyzer.js';
import {
  transformCaptionTokens,
  type CaptionBatchPayload,
  type CaptionBatchResult,
  type CaptionDiffPreview,
} from './captionBatch.js';
import {
  assertSafeCaptionTarget,
  CaptionReadError,
  hashCaptionBytes,
  INVALID_UTF8_ERROR_CODE,
  UnsafeCaptionPathError,
  type CaptionReadFailure,
} from './captionFs.js';
import {
  readCaptionFileAtPathAsync,
  readSafeCaptionFileAsync,
  walkDatasetFilesAsync,
} from './captionIoAsync.js';
import {
  CaptionUndoConflictError,
  type CaptionUndoConflict,
  type CaptionUndoConflictReason,
  type CaptionUndoEntry,
  type CaptionUndoResult,
  type CaptionUndoSnapshot,
  type CaptionUndoStore,
} from './captionUndo.js';

import {normalizePathForCmp} from './pathSafety.js';
import {captionVersion,undoChanged} from './captionBatchCommit.js';
import {applyCaptionSnapshot,checkCaptionWrite,restoreIfOwned,withCaptionMutation,type CaptionChecks} from './captionTransactions.js';

const MAX_PREVIEW_ITEMS = 5;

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

export async function runCaptionBatchAsync(
  datasetDir: string,
  payload: CaptionBatchPayload,
  undoStore?: CaptionUndoStore,
  checks: CaptionChecks = {},
): Promise<CaptionBatchResult> {
  const walked = await walkDatasetFilesAsync(datasetDir);
  const unsafeFiles: string[] = [];
  const readFailures: CaptionReadFailure[] = [];
  const planned: (CaptionDiffPreview & { capPath: string; previousBytes: Buffer | null })[] = [];

  const seen=new Set<string>();
  for (const img of walked.images) {
    checks.signal?.throwIfAborted();
    const cap = await readSafeCaptionFileAsync(datasetDir, img.fullPath);
    if (cap.readError) {
      readFailures.push({ filename: img.filename, capPath: cap.capPath ?? img.fullPath, code: cap.readError.code, message: cap.readError.message });
      continue;
    }
    if (cap.unsafeSymlink || !cap.capPath) {
      unsafeFiles.push(img.filename);
      continue;
    }
    const key=normalizePathForCmp(cap.capPath);
    if(seen.has(key))continue;
    seen.add(key);
    const transformed = transformCaptionTokens(cap.exists ? cap.content : null, payload);
    if (!transformed.changed) continue;
    planned.push({
      filename: img.filename,
      captionFile: `${img.filename.slice(0, img.filename.length - img.ext.length)}.txt`,
      capPath: cap.capPath,
      before: cap.exists ? cap.content : '',
      after: transformed.text,
      hadCaptionFile: cap.exists,
      previousBytes: cap.exists ? cap.rawBytes : null,
    });
  }

  if (readFailures.length > 0) {
    const summary = readFailures.map((f) => `${f.filename ?? f.capPath} (${f.code})`).join(', ');
    const prefix = readFailures.every((f) => f.code === INVALID_UTF8_ERROR_CODE)
      ? '检测到非 UTF-8 编码标注文件，无法无损解码，已中止整批操作以保护原件'
      : '读取现有标注文件失败，已中止批量操作以保护现有标注';
    throw new CaptionReadError(`${prefix}：${summary}`, readFailures);
  }

  const previews: CaptionDiffPreview[] = planned.slice(0, MAX_PREVIEW_ITEMS).map(({ capPath: _c, previousBytes: _b, ...p }) => p);
  const undoAvailable = undoStore ? undoStore.hasUndo(datasetDir) : false;
  if (payload.dryRun) {
    return {
      ok: true, action: payload.action, dryRun: true, totalScanned: walked.images.length,
      affectedCount: planned.length, skippedCount: walked.images.length - planned.length,
      skippedUnsafeFiles: unsafeFiles, previews, undoAvailable,
    };
  }

  if (unsafeFiles.length > 0) {
    throw new UnsafeCaptionPathError(`检测到越权或符号链接标注文件，已拒绝批量写入：${unsafeFiles.join(', ')}`, unsafeFiles);
  }
  for (const plan of planned) assertSafeCaptionTarget(datasetDir, plan.capPath);

  const applied:CaptionUndoEntry[]=planned.map(plan=>{
    const afterBytes=Buffer.from(plan.after);
    const previous=plan.previousBytes;
    return {filename:plan.filename,capPath:plan.capPath,existed:plan.hadCaptionFile,previousContent:plan.before,
      previousBytesBase64:previous?.toString('base64')??null,previousSha256:previous?hashCaptionBytes(previous):null,
      afterExisted:true,afterContent:plan.after,afterBytesBase64:afterBytes.toString('base64'),afterSha256:hashCaptionBytes(afterBytes)};
  });
  const snapshotId=undoStore&&applied.length?'undo-'+crypto.randomUUID():undefined;
  if(applied.length)await applyCaptionSnapshot(datasetDir,{snapshotId:snapshotId??crypto.randomUUID(),
    action:payload.action,createdAt:Date.now(),entries:applied},undoStore,checks);
  if (applied.length > 0) invalidateDatasetHealthCache(datasetDir);

  return {
    ok: true, action: payload.action, dryRun: false, totalScanned: walked.images.length,
    affectedCount: applied.length, skippedCount: walked.images.length - applied.length,
    skippedUnsafeFiles: [], previews, undoAvailable: undoStore ? undoStore.hasUndo(datasetDir) : false,
    ...(snapshotId ? { snapshotId } : {}),
  };
}

async function verifyCaptionUndoSnapshotAsync(datasetDir: string, snapshot: CaptionUndoSnapshot,signal?:AbortSignal) {
  const versions=new Map<CaptionUndoEntry,string|null>();
  const unsafePaths: string[] = [];
  const conflicts: CaptionUndoConflict[] = [];

  for (const entry of snapshot.entries) {
    signal?.throwIfAborted();
    versions.set(entry,captionVersion(datasetDir,entry));
    const cap = await readCaptionFileAtPathAsync(datasetDir, entry.capPath);
    if (cap.readError) {
      conflicts.push({
        filename: entry.filename, capPath: entry.capPath, reason: 'read_error', errorCode: cap.readError.code,
        detail: `无法读取当前标注文件（${cap.readError.code}）：${cap.readError.message}`,
      });
      continue;
    }
    if (cap.unsafeSymlink || !cap.capPath) { unsafePaths.push(entry.filename); continue; }
    if (!entry.afterExisted) {
      if (cap.exists) conflicts.push({ filename: entry.filename, capPath: entry.capPath, reason: 'created', detail: '批量写后原本不存在的标注文件已被新建，已保护现状' });
      continue;
    }
    if (!cap.exists || !cap.rawBytes) {
      conflicts.push({ filename: entry.filename, capPath: entry.capPath, reason: 'deleted', detail: '批量写后的标注文件已不存在或被删除，已保护现状' });
      continue;
    }
    const expectedAfterBytes =
      typeof entry.afterBytesBase64 === 'string'
        ? Buffer.from(entry.afterBytesBase64, 'base64')
        : Buffer.from(entry.afterContent, 'utf8');
    const currentSha = hashCaptionBytes(cap.rawBytes);
    const expectedSha = entry.afterSha256 ?? hashCaptionBytes(expectedAfterBytes);
    if (!cap.rawBytes.equals(expectedAfterBytes) || currentSha !== expectedSha) {
      conflicts.push({ filename: entry.filename, capPath: entry.capPath, reason: 'modified', detail: '批量写后该标注文件已被修改，已保护当前内容' });
    }
  }

  if (unsafePaths.length > 0) throw new UnsafeCaptionPathError(`检测到越权或符号链接标注文件，已拒绝撤销：${unsafePaths.join(', ')}`, unsafePaths);
  if (conflicts.length > 0) throw new CaptionUndoConflictError(formatConflictSummary(conflicts), snapshot.snapshotId, conflicts);
  return ()=>{
    for (const entry of snapshot.entries) {
      assertSafeCaptionTarget(datasetDir,entry.capPath);
      if(captionVersion(datasetDir,entry)!==versions.get(entry))undoChanged(snapshot,entry);
    }
  };
}

export async function undoLastCaptionBatchAsync(
  datasetDir: string,
  undoStore: CaptionUndoStore,
  checks: CaptionChecks = {},
): Promise<CaptionUndoResult | null> {
  return withCaptionMutation(datasetDir,()=>restoreSnapshot(datasetDir,undoStore,checks));
}

async function restoreSnapshot(datasetDir:string,undoStore:CaptionUndoStore,checks:CaptionChecks):Promise<CaptionUndoResult|null>{
  const snapshot = undoStore.peek(datasetDir);
  if (!snapshot) return null;

  const current=()=>{
    if(undoStore.peek(datasetDir)!==snapshot)throw new Error('撤销记录已变化，请重新核对');
  };
  const unchanged=await verifyCaptionUndoSnapshotAsync(datasetDir,snapshot,checks.signal);
  await checkCaptionWrite(checks);
  current();
  // Catch changes to earlier entries while the asynchronous preflight was still reading later ones.
  unchanged();

  const remaining = [...snapshot.entries];
  let restoredCount = 0;
  let completedAny = false;
  try {
    while (remaining.length > 0) {
      const entry = remaining[remaining.length - 1];
      if (!entry) { remaining.pop(); continue; }
      if (await restoreIfOwned(datasetDir,snapshot,entry,checks,current)) restoredCount++;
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

  if (undoStore.peek(datasetDir)?.snapshotId === snapshot.snapshotId) undoStore.pop(datasetDir);
  invalidateDatasetHealthCache(datasetDir);
  return { ok: true, restoredCount, snapshotId: snapshot.snapshotId, undoAvailable: undoStore.hasUndo(datasetDir) };
}
