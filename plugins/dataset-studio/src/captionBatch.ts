import crypto from 'node:crypto';
import { invalidateDatasetHealthCache } from './analyzer.js';
import {
  executeCaptionUndo,
  restoreCaptionUndoEntry,
  type CaptionUndoEntry,
  type CaptionUndoResult,
  type CaptionUndoStore,
} from './captionUndo.js';
import {
  assertSafeCaptionTarget,
  CaptionReadError,
  hashCaptionBytes,
  INVALID_UTF8_ERROR_CODE,
  readSafeCaptionFile,
  UnsafeCaptionPathError,
  walkDatasetFiles,
  writeCaptionAtomically,
  type CaptionReadFailure,
} from './utils.js';

export { CaptionReadError, INVALID_UTF8_ERROR_CODE, type CaptionReadFailure } from './captionFs.js';
export {
  CaptionUndoConflictError,
  createCaptionUndoStore,
  type CaptionUndoConflict,
  type CaptionUndoConflictReason,
  type CaptionUndoEntry,
  type CaptionUndoResult,
  type CaptionUndoSnapshot,
  type CaptionUndoStore,
} from './captionUndo.js';

export type CaptionBatchAction = 'prepend_trigger' | 'append_trigger' | 'replace' | 'replace_text' | 'create_missing';

export interface CaptionBatchPayload {
  action: CaptionBatchAction;
  triggerWord?: string;
  find?: string;
  replaceWith?: string;
  dryRun: boolean;
}

export interface SchemaValidationIssue {
  path: string[];
  message: string;
}

export type SchemaParseResult<T> =
  | { success: true; data: T }
  | { success: false; error: { message: string; issues: SchemaValidationIssue[] } };

export interface CaptionDiffPreview {
  filename: string;
  captionFile: string;
  before: string;
  after: string;
  hadCaptionFile: boolean;
}

export interface CaptionBatchResult {
  ok: true;
  action: CaptionBatchAction;
  dryRun: boolean;
  totalScanned: number;
  affectedCount: number;
  skippedCount: number;
  skippedUnsafeFiles: string[];
  previews: CaptionDiffPreview[];
  undoAvailable: boolean;
  snapshotId?: string;
}

const ALLOWED_ACTIONS = new Set<CaptionBatchAction>(['prepend_trigger', 'append_trigger', 'replace', 'replace_text', 'create_missing']);
const ALLOWED_PAYLOAD_KEYS = new Set(['action', 'triggerWord', 'find', 'replaceWith', 'dryRun']);
const MAX_TEXT_FIELD_LEN = 500;
const MAX_PREVIEW_ITEMS = 5;

export function tokenizeCaption(raw: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of raw.split(/[,，]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(trimmed);
  }
  return tokens;
}

function validateOptionalText(
  rec: Record<string, unknown>,
  field: 'triggerWord' | 'find' | 'replaceWith',
  issues: SchemaValidationIssue[],
): string | undefined {
  const val = rec[field];
  if (val === undefined) return undefined;
  if (typeof val !== 'string') {
    issues.push({ path: [field], message: `${field} 必须为字符串` });
    return undefined;
  }
  if (val.includes('\0')) {
    issues.push({ path: [field], message: `${field} 禁止包含空字节` });
    return undefined;
  }
  if (val.length > MAX_TEXT_FIELD_LEN) {
    issues.push({ path: [field], message: `${field} 长度不能超过 ${MAX_TEXT_FIELD_LEN} 字符` });
    return undefined;
  }
  return val;
}

export const CaptionBatchPayloadSchema = {
  safeParse(input: unknown): SchemaParseResult<CaptionBatchPayload> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      const msg = '请求体必须为 JSON 对象';
      return { success: false, error: { message: msg, issues: [{ path: [], message: msg }] } };
    }
    const rec = input as Record<string, unknown>;
    const issues: SchemaValidationIssue[] = [];
    for (const key of Object.keys(rec)) {
      if (!ALLOWED_PAYLOAD_KEYS.has(key) && rec[key] !== undefined) {
        issues.push({ path: [key], message: `不支持的参数字段：${key}` });
      }
    }
    const rawAction = rec.action;
    if (typeof rawAction !== 'string' || !ALLOWED_ACTIONS.has(rawAction as CaptionBatchAction)) {
      issues.push({ path: ['action'], message: 'action 必须为 prepend_trigger / append_trigger / replace / replace_text / create_missing' });
    }
    const triggerWord = validateOptionalText(rec, 'triggerWord', issues);
    const find = validateOptionalText(rec, 'find', issues);
    const replaceWith = validateOptionalText(rec, 'replaceWith', issues);
    if (rec.dryRun !== undefined && typeof rec.dryRun !== 'boolean') {
      issues.push({ path: ['dryRun'], message: 'dryRun 必须为布尔值' });
    }
    if (issues.length > 0) {
      return { success: false, error: { message: issues[0]?.message ?? '参数校验失败', issues } };
    }
    const action = rawAction as CaptionBatchAction;
    if ((action === 'prepend_trigger' || action === 'append_trigger') && tokenizeCaption(triggerWord ?? '').length === 0) {
      const msg = '前置或后置操作必须提供非空触发词';
      return { success: false, error: { message: msg, issues: [{ path: ['triggerWord'], message: msg }] } };
    }
    if ((action === 'replace' || action === 'replace_text') && !(find ?? '').trim()) {
      const msg = '查找替换操作必须提供非空查找词 find';
      return { success: false, error: { message: msg, issues: [{ path: ['find'], message: msg }] } };
    }
    return { success: true, data: { action, triggerWord, find, replaceWith, dryRun: rec.dryRun === true } };
  },
};

export function transformCaptionTokens(
  rawCaption: string | null,
  payload: Pick<CaptionBatchPayload, 'action' | 'triggerWord' | 'find' | 'replaceWith'>,
): { tokens: string[]; text: string; changed: boolean } {
  const existing = rawCaption ?? '';
  if (payload.action === 'prepend_trigger' || payload.action === 'append_trigger') {
    const triggerTokens = tokenizeCaption(payload.triggerWord ?? '');
    const triggerKeys = new Set(triggerTokens.map((t) => t.toLowerCase()));
    const baseTokens = tokenizeCaption(existing).filter((t) => !triggerKeys.has(t.toLowerCase()));
    const tokens = payload.action === 'prepend_trigger' ? [...triggerTokens, ...baseTokens] : [...baseTokens, ...triggerTokens];
    const text = tokens.join(', ');
    return { tokens, text, changed: rawCaption === null || rawCaption !== text };
  }
  if (payload.action === 'replace_text' && payload.find) {
    const text = existing.split(payload.find).join(payload.replaceWith ?? '');
    return { tokens: tokenizeCaption(text), text, changed: text !== existing };
  }
  if (payload.action === 'replace') {
    const findKey = (payload.find ?? '').trim().toLowerCase();
    const rawParts = existing.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    if (!rawParts.some((tok) => tok.toLowerCase() === findKey)) {
      return { tokens: tokenizeCaption(existing), text: existing, changed: false };
    }
    const replacementTokens = tokenizeCaption(payload.replaceWith ?? '');
    const replaced: string[] = [];
    for (const tok of rawParts) {
      if (tok.toLowerCase() === findKey) replaced.push(...replacementTokens);
      else replaced.push(tok);
    }
    const tokens = tokenizeCaption(replaced.join(', '));
    const text = tokens.join(', ');
    return { tokens, text, changed: rawCaption === null || rawCaption !== text };
  }
  if (rawCaption !== null && rawCaption.trim().length > 0) {
    return { tokens: tokenizeCaption(existing), text: existing, changed: false };
  }
  const tokens = tokenizeCaption(payload.triggerWord ?? '');
  const text = tokens.join(', ');
  return { tokens, text, changed: rawCaption === null || rawCaption !== text };
}

export function runCaptionBatch(
  datasetDir: string,
  payload: CaptionBatchPayload,
  undoStore?: CaptionUndoStore,
): CaptionBatchResult {
  const walked = walkDatasetFiles(datasetDir);
  const unsafeFiles: string[] = [];
  const readFailures: CaptionReadFailure[] = [];
  const planned: (CaptionDiffPreview & { capPath: string; previousBytes: Buffer | null })[] = [];

  for (const img of walked.images) {
    const cap = readSafeCaptionFile(datasetDir, img.fullPath);
    if (cap.readError) {
      readFailures.push({ filename: img.filename, capPath: cap.capPath ?? img.fullPath, code: cap.readError.code, message: cap.readError.message });
      continue;
    }
    if (cap.unsafeSymlink || !cap.capPath) {
      unsafeFiles.push(img.filename);
      continue;
    }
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

  const applied: CaptionUndoEntry[] = [];
  try {
    for (const plan of planned) {
      const afterBytes = Buffer.from(plan.after, 'utf8');
      writeCaptionAtomically(datasetDir, plan.capPath, afterBytes);
      const prevBytes = plan.hadCaptionFile ? (plan.previousBytes ?? Buffer.from(plan.before, 'utf8')) : null;
      applied.push({
        filename: plan.filename,
        capPath: plan.capPath,
        existed: plan.hadCaptionFile,
        previousContent: plan.before,
        previousBytesBase64: prevBytes ? prevBytes.toString('base64') : null,
        previousSha256: prevBytes ? hashCaptionBytes(prevBytes) : null,
        afterExisted: true,
        afterContent: plan.after,
        afterBytesBase64: afterBytes.toString('base64'),
        afterSha256: hashCaptionBytes(afterBytes),
      });
    }
  } catch (err) {
    for (let i = applied.length - 1; i >= 0; i--) {
      const entry = applied[i];
      if (!entry) continue;
      try { restoreCaptionUndoEntry(datasetDir, entry); } catch { /* best-effort rollback */ }
    }
    if (applied.length > 0) invalidateDatasetHealthCache(datasetDir);
    throw err;
  }

  let snapshotId: string | undefined;
  if (undoStore && applied.length > 0) {
    snapshotId = `undo-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    undoStore.push(datasetDir, { snapshotId, action: payload.action, createdAt: Date.now(), entries: applied });
  }
  if (applied.length > 0) invalidateDatasetHealthCache(datasetDir);

  return {
    ok: true, action: payload.action, dryRun: false, totalScanned: walked.images.length,
    affectedCount: applied.length, skippedCount: walked.images.length - applied.length,
    skippedUnsafeFiles: [], previews, undoAvailable: undoStore ? undoStore.hasUndo(datasetDir) : false,
    ...(snapshotId ? { snapshotId } : {}),
  };
}

export function undoLastCaptionBatch(datasetDir: string, undoStore: CaptionUndoStore): CaptionUndoResult | null {
  return executeCaptionUndo(datasetDir, undoStore);
}
