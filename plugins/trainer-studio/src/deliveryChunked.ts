import { collectRemoteDeliveryInventory } from './deliveryInventory.js';
export { collectRemoteDeliveryInventory, buildRemoteDeliveryInventoryScript } from './deliveryInventory.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeProvider, ComputeSession } from '@stelaxis/plugin-sdk';
import { classifyArtifactFile, computeFileSha256, DELIVERABLE_WEIGHT_EXTS, isUnchangedResumeInput, normalizeArtifactRelPath, parseWeightStep, type WeightFingerprint } from './artifactPolicy.js';
import { FORBIDDEN_STAGE_RE, isAllowedSampleRelPath, isSmokeArtifactPath, sanitizeDeliveryRelPath } from './deliveryArtifactPaths.js';
import { isDownloadNonEmpty, shQuote } from './policy.js';
import { checkScriptWeight, matchesScriptWeight, type ScriptWeights } from './v3/scriptArtifacts.js';

export { isSmokeArtifactPath, sanitizeDeliveryRelPath } from './deliveryArtifactPaths.js';

export const DELIVERY_CHUNK_BYTES = 12 * 1024 * 1024;
export const DELIVERY_STAGE_PREFIX = '.stelaxis-delivery-stage-';
const COPY_BUF_BYTES = 256 * 1024, MAX_SCAN_DEPTH = 16;
export type DeliveryFileKind = 'weight' | 'log' | 'sample' | 'adapter';
export type DeliveryStagingErrorCode = 'LOW_DISK_SPACE' | 'ABORTED' | 'NO_VALID_WEIGHTS' | 'INVENTORY_FAILED' | 'DOWNLOAD_FAILED' | 'SIZE_MISMATCH' | 'HASH_MISMATCH' | 'CORRUPT_WEIGHT' | 'INVALID_PATH' | 'INCOMPLETE_ARTIFACTS';
export interface RemoteDeliveryFileEntry { relPath: string; remotePath: string; kind: DeliveryFileKind; bytes: number; sha256: string; }
export interface RemoteDeliveryInventoryResult { ok: boolean; mode: 'inventory' | 'legacy_fallback'; entries: RemoteDeliveryFileEntry[]; totalBytes: number; weightCount: number; skippedCount: number; error?: string; }
export interface VerifiedStagedFile { relPath: string; stagingPath: string; kind: DeliveryFileKind; bytes: number; sha256: string; }
export interface DeliveryProgressInfo { fileRelPath: string; transferredBytes: number; totalBytes: number; chunkIndex: number; totalChunks: number; overallTransferredBytes: number; overallTotalBytes: number; }
export interface CollectRemoteDeliveryInventoryOptions { provider: Pick<ComputeProvider, 'exec'>; session: ComputeSession; remoteOutputDir: string; remoteRunDir?: string; resumeInputFingerprint?: WeightFingerprint | null; signal?: AbortSignal; timeoutMs?: number; scriptWeights?: ScriptWeights; }
export interface ExcludedWeightFingerprint { relPath?: string; size: number; sha256: string; }
export interface DownloadAndVerifyDeliveryStagingOptions {
  provider: ComputeProvider; session: ComputeSession; remoteOutputDir: string; remoteRunDir?: string; localOutputDir: string; runId: string;
  resumeInputFingerprint?: WeightFingerprint | null; excludeWeightFingerprints?: readonly ExcludedWeightFingerprint[]; signal?: AbortSignal; chunkBytes?: number;
  minFreeDiskBytes?: number; getFreeDiskBytes?: (targetPath: string) => number | Promise<number>; filterVerifiedWeights?: (candidates: readonly string[]) => string[];
  adapterRoot?: string;
  scriptWeights?: ScriptWeights;
  canRecordArtifactPath?: (value: string) => boolean;
  requireVerifiedWeights?: boolean; requireCompleteDelivery?: boolean; expectedSamplePaths?: readonly string[]; onProgress?: (info: DeliveryProgressInfo) => void; onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}
export interface DeliveryStagingResult {
  ok: boolean; deliveryVerified: boolean; mode: 'inventory' | 'legacy_fallback'; stagingDir?: string; files: VerifiedStagedFile[]; weights: VerifiedStagedFile[];
  loraFiles: string[]; totalBytes: number; totalWeightBytes: number; primaryWeight?: { file: string; bytes: number; sha256: string };
  skippedCorruptCount?: number; errorCode?: DeliveryStagingErrorCode; error?: string;
}

class StageError extends Error { constructor(readonly code: DeliveryStagingErrorCode, message: string) { super(message); } }
const normCmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const isInsideReal = (rootReal: string, targetReal: string): boolean => normCmp(targetReal).startsWith(normCmp(rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep));
const rmSafe = async (p: string): Promise<void> => { try { await fs.promises.rm(p, { recursive: true, force: true }); } catch { /* ignore */ } };
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isExcludedWeight = (rel: string, size: number, sha256: string, resumeFp: WeightFingerprint | null, extras?: readonly ExcludedWeightFingerprint[]): boolean =>
  Boolean((resumeFp && isUnchangedResumeInput({ size, sha256 }, resumeFp)) || extras?.some((e) => e.size === size && e.sha256.toLowerCase() === sha256.toLowerCase() && (!e.relPath || normalizeArtifactRelPath(e.relPath) === rel)));

async function pathExists(p: string): Promise<boolean> {
  try { await fs.promises.access(p); return true; } catch { return false; }
}

async function checkLocalDiskSpace(targetDir: string, totalBytes: number, minFree?: number, custom?: (p: string) => number | Promise<number>): Promise<{ ok: true } | { ok: false; freeBytes: number; requiredBytes: number }> {
  const safeTotal = Math.max(0, Math.ceil(totalBytes)), requiredBytes = typeof minFree === 'number' && Number.isFinite(minFree) && minFree >= 0 ? Math.max(Math.ceil(minFree), safeTotal) : safeTotal + (safeTotal > 0 ? Math.min(64 * 1024 * 1024, Math.max(4 * 1024 * 1024, Math.ceil(safeTotal * 0.1))) : 16 * 1024 * 1024);
  let freeBytes: number | null = null;
  if (custom) { const v = await custom(targetDir); freeBytes = typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0; }
  else if (typeof fs.promises.statfs === 'function') {
    let cur = path.resolve(targetDir); for (let i = 0; i < 64 && !(await pathExists(cur)) && path.dirname(cur) !== cur; i += 1) cur = path.dirname(cur);
    try { const st = await fs.promises.statfs(cur), f = Number(st.bavail ?? st.bfree) * Number(st.bsize); if (Number.isFinite(f) && f >= 0) freeBytes = f; } catch { /* ignore */ }
  }
  return freeBytes !== null && freeBytes < requiredBytes ? { ok: false, freeBytes, requiredBytes } : { ok: true };
}
async function appendFileToHandle(srcPath: string, destHandle: fs.promises.FileHandle): Promise<number> {
  const buf = Buffer.allocUnsafe(COPY_BUF_BYTES);
  const srcHandle = await fs.promises.open(srcPath, 'r');
  let copied = 0;
  try {
    while (true) {
      const { bytesRead } = await srcHandle.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      for (let off = 0; off < bytesRead;) {
        const { bytesWritten } = await destHandle.write(buf, off, bytesRead - off);
        off += bytesWritten;
      }
      copied += bytesRead;
    }
  } finally { await srcHandle.close(); }
  return copied;
}
function pickPrimaryWeight(weights: readonly VerifiedStagedFile[]): { file: string; bytes: number; sha256: string } | undefined {
  if (weights.length === 0) return undefined;
  const top = [...weights].sort((a, b) => {
    const d = a.relPath.split('/').length - b.relPath.split('/').length, [sa, sb] = [parseWeightStep(a.relPath), parseWeightStep(b.relPath)];
    if (d !== 0) return d;
    return (sa === undefined && sb !== undefined ? -1 : sa !== undefined && sb === undefined ? 1 : sa !== undefined && sb !== undefined ? sb - sa : 0) || b.bytes - a.bytes || b.relPath.localeCompare(a.relPath);
  })[0]!;
  return { file: top.relPath, bytes: top.bytes, sha256: top.sha256 };
}
async function downloadEntryIntoStaging(opts: DownloadAndVerifyDeliveryStagingOptions, entry: RemoteDeliveryFileEntry, stagingDir: string, targetPath: string, chunkBytes: number, overallBase: number, overallTotal: number): Promise<void> {
  if (opts.signal?.aborted) throw new StageError('ABORTED', '产物下载已中止');
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  if (entry.bytes <= chunkBytes) {
    await opts.provider.downloadFile(opts.session, entry.remotePath, targetPath, { signal: opts.signal });
    if (opts.signal?.aborted) throw new StageError('ABORTED', '产物下载已中止');
    opts.onProgress?.({ fileRelPath: entry.relPath, transferredBytes: entry.bytes, totalBytes: entry.bytes, chunkIndex: 1, totalChunks: 1, overallTransferredBytes: overallBase + entry.bytes, overallTotalBytes: overallTotal });
    return;
  }
  const totalChunks = Math.ceil(entry.bytes / chunkBytes), tid = crypto.randomBytes(4).toString('hex');
  const rBase = opts.remoteRunDir?.trim() || path.posix.dirname(opts.remoteOutputDir.replace(/\/+$/, ''));
  const remotePrefix = `${rBase && rBase !== '/' && rBase !== '.' ? rBase.replace(/\/+$/, '') : '/tmp'}/.stelaxis_dl_chunk_${tid}_`, partsDir = path.join(stagingDir, '.chunks');
  let destHandle: fs.promises.FileHandle | undefined;
  try {
    const splitRes = await opts.provider.exec(opts.session, `set -euo pipefail\nsplit -b ${chunkBytes} -d -a 4 ${shQuote(entry.remotePath)} ${shQuote(remotePrefix)}\nls -1 ${shQuote(remotePrefix)}* | wc -l | awk '{print "STELAXIS_SPLIT_PARTS:"$1}'`, { timeoutMs: 180_000, signal: opts.signal });
    if (opts.signal?.aborted) throw new StageError('ABORTED', '产物分片下载已中止');
    if (!splitRes.ok) throw new StageError('DOWNLOAD_FAILED', `远端分片切分失败（${entry.relPath}）：${splitRes.error || splitRes.stderr}`);
    const pm = /STELAXIS_SPLIT_PARTS:(\d+)/.exec(splitRes.stdout ?? '');
    if (pm && Number(pm[1]) !== totalChunks) throw new StageError('SIZE_MISMATCH', `远端分片数量异常（期望 ${totalChunks}，实际 ${pm[1]}）`);
    await fs.promises.mkdir(partsDir, { recursive: true }); destHandle = await fs.promises.open(targetPath, 'w');
    for (let i = 0, transferred = 0; i < totalChunks; i += 1) {
      if (opts.signal?.aborted) throw new StageError('ABORTED', '产物分片下载已中止');
      const idx = String(i).padStart(4, '0'), localPart = path.join(partsDir, `c_${idx}.part`);
      await opts.provider.downloadFile(opts.session, `${remotePrefix}${idx}`, localPart, { signal: opts.signal });
      if (opts.signal?.aborted) throw new StageError('ABORTED', '产物分片下载已中止');
      let st: fs.Stats;
      try { st = await fs.promises.lstat(localPart); } catch { throw new StageError('DOWNLOAD_FAILED', `分片 ${i + 1}/${totalChunks} 未落盘（${entry.relPath}）`); }
      const expectedPart = i === totalChunks - 1 ? entry.bytes - i * chunkBytes : chunkBytes;
      if (st.isSymbolicLink() || !st.isFile() || st.size !== expectedPart) throw new StageError('SIZE_MISMATCH', `分片 ${i + 1}/${totalChunks} 字节数不匹配（期望 ${expectedPart}，实际 ${st.size}）`);
      transferred += await appendFileToHandle(localPart, destHandle); await rmSafe(localPart);
      opts.onProgress?.({ fileRelPath: entry.relPath, transferredBytes: transferred, totalBytes: entry.bytes, chunkIndex: i + 1, totalChunks, overallTransferredBytes: overallBase + transferred, overallTotalBytes: overallTotal });
    }
  } finally {
    if (destHandle) { try { await destHandle.close(); } catch { /* ignore */ } }
    await rmSafe(partsDir); await opts.provider.exec(opts.session, `rm -f ${shQuote(remotePrefix)}*`, { timeoutMs: 30_000, ignoreCancel: true }).catch(() => {});
  }
}
async function scanAndPruneLegacyStaging(stagingDir: string, resumeFp: WeightFingerprint | null, extras?: readonly ExcludedWeightFingerprint[], canRecordPath?: (value: string) => boolean): Promise<{ files: VerifiedStagedFile[]; rawCount: number; corruptCount: number }> {
  const stagingReal = await fs.promises.realpath(stagingDir), files: VerifiedStagedFile[] = [];
  let [rawCount, corruptCount] = [0, 0];
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH) return;
    const ents = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      const full = path.join(dir, ent.name), rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      let st: fs.Stats; try { st = await fs.promises.lstat(full); } catch { continue; }
      if (st.isSymbolicLink() || !isInsideReal(stagingReal, await fs.promises.realpath(full))) { await rmSafe(full); continue; }
      if (canRecordPath && !canRecordPath(rel)) { rawCount += 1; await rmSafe(full); continue; }
      if (st.isDirectory()) {
        if (isSmokeArtifactPath(rel) || FORBIDDEN_STAGE_RE.test(ent.name)) { await rmSafe(full); continue; }
        await walk(full, rel, depth + 1); try { if ((await fs.promises.readdir(full)).length === 0) await fs.promises.rmdir(full); } catch { /* ignore */ } continue;
      }
      if (!st.isFile()) { await rmSafe(full); continue; }
      rawCount += 1;
      const safeRel = sanitizeDeliveryRelPath(rel);
      if (!safeRel || st.size <= 0 || isSmokeArtifactPath(safeRel)) { await rmSafe(full); continue; }
      if (DELIVERABLE_WEIGHT_EXTS.has(path.posix.extname(safeRel).toLowerCase())) {
        const cls = await classifyArtifactFile(safeRel, { fullPath: full });
        if (!cls.ok) { if (cls.kind === 'corrupt_safetensors' || cls.kind === 'corrupt_archive') corruptCount += 1; await rmSafe(full); continue; }
        const sha256 = (await computeFileSha256(full)).toLowerCase();
        if (isExcludedWeight(safeRel, st.size, sha256, resumeFp, extras)) { await rmSafe(full); continue; }
        files.push({ relPath: safeRel, stagingPath: full, kind: 'weight', bytes: st.size, sha256 });
      } else if (safeRel.toLowerCase() === 'train.log' || isAllowedSampleRelPath(safeRel)) files.push({ relPath: safeRel, stagingPath: full, kind: safeRel.toLowerCase() === 'train.log' ? 'log' : 'sample', bytes: st.size, sha256: (await computeFileSha256(full)).toLowerCase() });
      else await rmSafe(full);
    }
  };
  await walk(stagingDir, '', 0); return { files, rawCount, corruptCount };
}
export async function downloadAndVerifyDeliveryStaging(opts: DownloadAndVerifyDeliveryStagingOptions): Promise<DeliveryStagingResult> {
  const fail = (mode: 'inventory' | 'legacy_fallback', errorCode: DeliveryStagingErrorCode, error: string, skippedCorruptCount = 0): DeliveryStagingResult => {
    opts.onLog?.('error', `[!] ${error}`); return { ok: false, deliveryVerified: false, mode, files: [], weights: [], loraFiles: [], totalBytes: 0, totalWeightBytes: 0, ...(skippedCorruptCount > 0 ? { skippedCorruptCount } : {}), errorCode, error };
  };
  if (opts.signal?.aborted) return fail('inventory', 'ABORTED', '产物下载已中止');
  if (!opts.localOutputDir?.trim() || opts.localOutputDir.includes('\0') || !opts.remoteOutputDir?.trim() || opts.remoteOutputDir.includes('\0')) return fail('inventory', 'INVALID_PATH', '本地或远端产物目录路径非法');
  const localAbs = path.resolve(opts.localOutputDir), parentDir = path.dirname(localAbs), stageParent = parentDir && parentDir !== localAbs ? parentDir : os.tmpdir();
  const resumeFp = opts.resumeInputFingerprint ?? null, chunkBytes = opts.chunkBytes && Number.isSafeInteger(opts.chunkBytes) && opts.chunkBytes > 0 ? opts.chunkBytes : DELIVERY_CHUNK_BYTES;
  const inv = typeof opts.provider.exec === 'function' && typeof opts.provider.downloadFile === 'function' ? await collectRemoteDeliveryInventory({ provider: opts.provider, session: opts.session, remoteOutputDir: opts.remoteOutputDir, remoteRunDir: opts.remoteRunDir, resumeInputFingerprint: resumeFp, signal: opts.signal, scriptWeights:opts.scriptWeights }) : { ok: false, mode: 'legacy_fallback' as const, entries: [], totalBytes: 0, weightCount: 0, skippedCount: 0 };
  if (opts.signal?.aborted) return fail(inv.mode, 'ABORTED', '产物下载已中止');
  if (inv.mode === 'inventory' && !inv.ok) return fail('inventory', 'INVENTORY_FAILED', inv.error || '远端交付清单采集失败');
  const canRecordPath = opts.canRecordArtifactPath;
  const entries = inv.entries.filter(entry => {
    if (canRecordPath && (!canRecordPath(entry.relPath) || !canRecordPath(entry.remotePath))) return false;
    if (entry.kind === 'adapter' || opts.adapterRoot !== undefined && entry.relPath.startsWith('exports/')) {
      return !!opts.adapterRoot && entry.relPath.startsWith(opts.adapterRoot);
    }
    return true;
  });
  if (inv.mode === 'inventory' && !entries.some((entry) => entry.kind === 'weight')) return fail('inventory', 'NO_VALID_WEIGHTS', '远端清单未包含有效可交付模型权重（已排除冒烟/状态/未变更续训输入）');
  if (inv.mode === 'legacy_fallback' && typeof opts.provider.downloadAndExtractDir !== 'function') return fail('legacy_fallback', 'INVENTORY_FAILED', inv.error || '当前算力插件不支持清单分片下载或目录下载');
  if (opts.requireCompleteDelivery) {
    if (inv.mode !== 'inventory') return fail('inventory', 'INVENTORY_FAILED', '未取得完整远端产物清单，无法验证并交付');
    if (!entries.some((entry) => entry.kind === 'log')) return fail('inventory', 'INCOMPLETE_ARTIFACTS', '未取得完整训练日志 train.log');
    const samples = new Set(entries.filter((entry) => entry.kind === 'sample').flatMap((entry) => [entry.relPath, entry.remotePath]));
    const missingSample = opts.expectedSamplePaths?.find((raw) => {
      const normalized = path.posix.normalize(raw.trim());
      return !isSmokeArtifactPath(normalized) && !samples.has(normalized)
        && (!opts.remoteRunDir || !samples.has(path.posix.join(opts.remoteRunDir, normalized)));
    });
    if (missingSample) return fail('inventory', 'INCOMPLETE_ARTIFACTS', '已产出的采样图缺少清单校验信息：' + missingSample);
  }
  const allowedWeights = opts.requireCompleteDelivery && opts.filterVerifiedWeights
    ? new Set(opts.filterVerifiedWeights(entries.filter((file) => file.kind === 'weight').map((file) => file.relPath)))
    : null;
  const selected = allowedWeights ? entries.filter((file) => file.kind !== 'weight' || allowedWeights.has(file.relPath)) : entries;
  const declared=[...(opts.scriptWeights?.keys()??[])];
  const expectedScripts=declared.length&&opts.filterVerifiedWeights?opts.filterVerifiedWeights(declared).filter(name=>opts.scriptWeights?.has(name)):declared;
  if (declared.length && (inv.mode!=='inventory'||expectedScripts.some(name=>!selected.some(f=>f.kind==='weight'&&
      f.relPath===name&&matchesScriptWeight(opts.scriptWeights,name,f.bytes,f.sha256))))) {
    return fail('inventory','INCOMPLETE_ARTIFACTS','脚本权重清单不全，或文件与脚本核验回执不一致');
  }
  if (allowedWeights?.size === 0) return fail('inventory', 'NO_VALID_WEIGHTS', '清单未包含当前步有效权重');
  const downloadBytes = selected.reduce((sum, file) => sum + file.bytes, 0);
  const disk = await checkLocalDiskSpace(stageParent, downloadBytes, opts.minFreeDiskBytes, opts.getFreeDiskBytes);
  if (!disk.ok) return fail(inv.mode, 'LOW_DISK_SPACE', `本机磁盘可用空间不足（剩余 ${disk.freeBytes} B，至少需要 ${disk.requiredBytes} B），已阻断下载`);
  const stagingDir = path.join(stageParent, `${DELIVERY_STAGE_PREFIX}${(opts.runId || 'run').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'run'}-${crypto.randomBytes(4).toString('hex')}`);
  if (normCmp(stagingDir) === normCmp(localAbs) || isInsideReal(localAbs, stagingDir)) return fail(inv.mode, 'INVALID_PATH', '暂存目录不得位于正式输出目录内部');
  try {
    await fs.promises.mkdir(stageParent, { recursive: true }); await fs.promises.mkdir(stagingDir);
    const stagingReal = await fs.promises.realpath(stagingDir);
    let stagedFiles: VerifiedStagedFile[] = [], skippedCorruptCount = 0;
    let rejectedOptimizerReason: string | undefined;
    if (inv.mode === 'inventory') {
      for (let i = 0, overallDone = 0; i < selected.length; i += 1) {
        const entry = selected[i]!;
        const targetPath = path.join(stagingDir, ...entry.relPath.split('/'));
        await downloadEntryIntoStaging(opts, entry, stagingDir, targetPath, chunkBytes, overallDone, downloadBytes);
        overallDone += entry.bytes;
        let st: fs.Stats; try { st = await fs.promises.lstat(targetPath); } catch { throw new StageError('DOWNLOAD_FAILED', `暂存文件缺失：${entry.relPath}`); }
        if (st.isSymbolicLink() || !st.isFile() || !isInsideReal(stagingReal, await fs.promises.realpath(targetPath))) throw new StageError('INVALID_PATH', `暂存文件非合法常规文件或路径越界：${entry.relPath}`);
        if (st.size !== entry.bytes) throw new StageError('SIZE_MISMATCH', `文件字节数校验不匹配（${entry.relPath}：期望 ${entry.bytes}，实际 ${st.size}）`);
        const sha256 = (await computeFileSha256(targetPath)).toLowerCase();
        if (sha256 !== entry.sha256) throw new StageError('HASH_MISMATCH', `文件 SHA-256 校验不匹配（${entry.relPath}）`);
        if (entry.kind === 'weight') {
          if (isSmokeArtifactPath(entry.relPath)) throw new StageError('INVALID_PATH', `拒绝交付冒烟产物：${entry.relPath}`);
          const extended=matchesScriptWeight(opts.scriptWeights,entry.relPath,st.size,sha256);
          const cls: Awaited<ReturnType<typeof classifyArtifactFile>> = extended
            ? (await checkScriptWeight(targetPath,entry.relPath,st.size) ? {ok:true,kind:'model_weight'} :
              {ok:false,kind:'corrupt_archive',reason:'脚本权重结构无效'})
            : await classifyArtifactFile(entry.relPath, { fullPath: targetPath });
          if (!cls.ok) {
            if (cls.kind === 'optimizer_archive') {
              rejectedOptimizerReason ??= cls.reason || '检测到纯优化器归档：' + entry.relPath;
              await rmSafe(targetPath);
              continue;
            }
            if (cls.kind === 'corrupt_safetensors' || cls.kind === 'corrupt_archive') {
              throw new StageError('CORRUPT_WEIGHT', '检测到截断或损坏的模型权重：' + entry.relPath + (cls.reason ? '，' + cls.reason : ''));
            }
            throw new StageError('DOWNLOAD_FAILED', cls.reason || '权重校验未通过：' + entry.relPath);
          }
          if (isExcludedWeight(entry.relPath, st.size, sha256, resumeFp, opts.excludeWeightFingerprints)) { await rmSafe(targetPath); continue; }
        }
        stagedFiles.push({ relPath: entry.relPath, stagingPath: targetPath, kind: entry.kind, bytes: st.size, sha256 });
      }
    } else {
      const dl = await opts.provider.downloadAndExtractDir!(opts.session, opts.remoteOutputDir, stagingDir, { signal: opts.signal, onProgress: (p) => opts.onProgress?.({ fileRelPath: '', transferredBytes: p.transferredBytes, totalBytes: p.totalBytes, chunkIndex: p.chunkIndex ?? 1, totalChunks: p.totalChunks ?? 1, overallTransferredBytes: p.transferredBytes, overallTotalBytes: p.totalBytes }) });
      if (opts.signal?.aborted) throw new StageError('ABORTED', '产物下载已中止');
      if (!isDownloadNonEmpty(dl)) throw new StageError('NO_VALID_WEIGHTS', '远端输出目录为空，未核验到有效模型权重');
      const scanned = await scanAndPruneLegacyStaging(stagingDir, resumeFp, opts.excludeWeightFingerprints, opts.canRecordArtifactPath);
      skippedCorruptCount = scanned.corruptCount; stagedFiles = scanned.files;
      if (opts.requireVerifiedWeights === false && scanned.rawCount === 0) return { ok: true, deliveryVerified: true, mode: 'legacy_fallback', stagingDir, files: [], weights: [], loraFiles: [], totalBytes: dl.downloadedBytes, totalWeightBytes: 0 };
    }
    let weights = stagedFiles.filter((f) => f.kind === 'weight');
    if (opts.filterVerifiedWeights && weights.length > 0) {
      const allowed = new Set(opts.filterVerifiedWeights(weights.map((w) => w.relPath)));
      for (const w of weights) if (!allowed.has(w.relPath)) await rmSafe(w.stagingPath);
      stagedFiles = stagedFiles.filter((f) => f.kind !== 'weight' || allowed.has(f.relPath)); weights = stagedFiles.filter((f) => f.kind === 'weight');
    }
    if (weights.length === 0 && rejectedOptimizerReason) throw new StageError('DOWNLOAD_FAILED', rejectedOptimizerReason);
    if (weights.length === 0) throw new StageError(skippedCorruptCount > 0 ? 'CORRUPT_WEIGHT' : 'NO_VALID_WEIGHTS', skippedCorruptCount > 0 ? '检测到截断或损坏的模型权重，未核验到完整有效模型权重' : '未核验到至少 1 个有效可交付模型权重');
    if(expectedScripts.some(name=>!weights.some(f=>f.relPath===name)))throw new StageError('INCOMPLETE_ARTIFACTS','脚本权重未通过完整交付核验');
    const loraFiles=weights.filter(w=>!opts.scriptWeights?.has(w.relPath)).map(w=>w.relPath);
    return { ok: true, deliveryVerified: true, mode: inv.mode, stagingDir, files: stagedFiles, weights, loraFiles, totalBytes: stagedFiles.reduce((s, f) => s + f.bytes, 0), totalWeightBytes: weights.reduce((s, f) => s + f.bytes, 0), primaryWeight: pickPrimaryWeight(weights), ...(skippedCorruptCount > 0 ? { skippedCorruptCount } : {}) };
  } catch (err) {
    await rmSafe(stagingDir);
    return err instanceof StageError ? fail(inv.mode, err.code, err.message) : opts.signal?.aborted ? fail(inv.mode, 'ABORTED', '产物下载已中止') : fail(inv.mode, 'DOWNLOAD_FAILED', `产物暂存下载失败：${errMsg(err)}`);
  }
}
