import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeProvider, ComputeSession } from '@stelaxis/plugin-sdk';
import { buildBashArtifactFilterSnippet, classifyArtifactPath, computeFileSha256, DELIVERABLE_WEIGHT_EXTS, isUnchangedResumeInput, normalizeArtifactRelPath, parseWeightStep, type WeightFingerprint } from './artifactPolicy.js';
import { FORBIDDEN_STAGE_RE, isAllowedSampleRelPath, isSmokeArtifactPath, sanitizeDeliveryRelPath, SMOKE_ERE } from './deliveryArtifactPaths.js';
import { isDownloadNonEmpty, shQuote } from './policy.js';

export { isSmokeArtifactPath, sanitizeDeliveryRelPath } from './deliveryArtifactPaths.js';

export const DELIVERY_CHUNK_BYTES = 12 * 1024 * 1024;
export const DELIVERY_STAGE_PREFIX = '.stelaxis-delivery-stage-';
const [INVENTORY_PREFIX, SHA256_RE, COPY_BUF_BYTES, MAX_SCAN_DEPTH] = ['STELAXIS_DELIVERY_INVENTORY:', /^[0-9a-f]{64}$/i, 256 * 1024, 16];
export type DeliveryFileKind = 'weight' | 'log' | 'sample';
export type DeliveryStagingErrorCode = 'LOW_DISK_SPACE' | 'ABORTED' | 'NO_VALID_WEIGHTS' | 'INVENTORY_FAILED' | 'DOWNLOAD_FAILED' | 'SIZE_MISMATCH' | 'HASH_MISMATCH' | 'CORRUPT_WEIGHT' | 'INVALID_PATH' | 'INCOMPLETE_ARTIFACTS';
export interface RemoteDeliveryFileEntry { relPath: string; remotePath: string; kind: DeliveryFileKind; bytes: number; sha256: string; }
export interface RemoteDeliveryInventoryResult { ok: boolean; mode: 'inventory' | 'legacy_fallback'; entries: RemoteDeliveryFileEntry[]; totalBytes: number; weightCount: number; skippedCount: number; error?: string; }
export interface VerifiedStagedFile { relPath: string; stagingPath: string; kind: DeliveryFileKind; bytes: number; sha256: string; }
export interface DeliveryProgressInfo { fileRelPath: string; transferredBytes: number; totalBytes: number; chunkIndex: number; totalChunks: number; overallTransferredBytes: number; overallTotalBytes: number; }
export interface CollectRemoteDeliveryInventoryOptions { provider: Pick<ComputeProvider, 'exec'>; session: ComputeSession; remoteOutputDir: string; remoteRunDir?: string; resumeInputFingerprint?: WeightFingerprint | null; signal?: AbortSignal; timeoutMs?: number; }
export interface ExcludedWeightFingerprint { relPath?: string; size: number; sha256: string; }
export interface DownloadAndVerifyDeliveryStagingOptions {
  provider: ComputeProvider; session: ComputeSession; remoteOutputDir: string; remoteRunDir?: string; localOutputDir: string; runId: string;
  resumeInputFingerprint?: WeightFingerprint | null; excludeWeightFingerprints?: readonly ExcludedWeightFingerprint[]; signal?: AbortSignal; chunkBytes?: number;
  minFreeDiskBytes?: number; getFreeDiskBytes?: (targetPath: string) => number | Promise<number>; filterVerifiedWeights?: (candidates: readonly string[]) => string[];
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
const rmSafe = (p: string): void => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } };
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isExcludedWeight = (rel: string, size: number, sha256: string, resumeFp: WeightFingerprint | null, extras?: readonly ExcludedWeightFingerprint[]): boolean =>
  Boolean((resumeFp && isUnchangedResumeInput({ size, sha256 }, resumeFp)) || extras?.some((e) => e.size === size && e.sha256.toLowerCase() === sha256.toLowerCase() && (!e.relPath || normalizeArtifactRelPath(e.relPath) === rel)));

async function checkLocalDiskSpace(targetDir: string, totalBytes: number, minFree?: number, custom?: (p: string) => number | Promise<number>): Promise<{ ok: true } | { ok: false; freeBytes: number; requiredBytes: number }> {
  const safeTotal = Math.max(0, Math.ceil(totalBytes)), requiredBytes = typeof minFree === 'number' && Number.isFinite(minFree) && minFree >= 0 ? Math.max(Math.ceil(minFree), safeTotal) : safeTotal + (safeTotal > 0 ? Math.min(64 * 1024 * 1024, Math.max(4 * 1024 * 1024, Math.ceil(safeTotal * 0.1))) : 16 * 1024 * 1024);
  let freeBytes: number | null = null;
  if (custom) { const v = await custom(targetDir); freeBytes = typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0; }
  else if (typeof fs.statfsSync === 'function') {
    let cur = path.resolve(targetDir); for (let i = 0; i < 64 && !fs.existsSync(cur) && path.dirname(cur) !== cur; i += 1) cur = path.dirname(cur);
    try { const st = fs.statfsSync(cur), f = Number(st.bavail ?? st.bfree) * Number(st.bsize); if (Number.isFinite(f) && f >= 0) freeBytes = f; } catch { /* ignore */ }
  }
  return freeBytes !== null && freeBytes < requiredBytes ? { ok: false, freeBytes, requiredBytes } : { ok: true };
}
export function buildRemoteDeliveryInventoryScript(opts: { remoteOutputDir: string; remoteRunDir?: string; resumeInputSha256?: string }): string {
  const cleanResume = typeof opts.resumeInputSha256 === 'string' && SHA256_RE.test(opts.resumeInputSha256.trim()) ? opts.resumeInputSha256.trim().toLowerCase() : '';
  return [
    `set -euo pipefail\nS=${shQuote(opts.remoteOutputDir)};R=${shQuote(opts.remoteRunDir ?? '')};RF=${shQuote(cleanResume)}\n[ "$S" = / ]||S="\${S%/}";[ -z "$R" ]||[ "$R" = / ]||R="\${R%/}";echo '${INVENTORY_PREFIX}BEGIN'`,
    `inventory_error(){ printf '${INVENTORY_PREFIX}ERROR:%s\\n' "$1";exit 1; }\n[ -d "$S" ]&&[ ! -L "$S" ]||inventory_error 'remote artifact directory is unavailable'`,
    buildBashArtifactFilterSnippet(),
    `_SMK=${shQuote(SMOKE_ERE)}\nstelaxis_is_smoke_rel(){ local l="\${1,,}" g b s _d;l="\${l#./}";IFS=/ read -ra _d<<<"$l";for g in "\${_d[@]}";do [ -n "$g" ]&&[[ "$g" =~ $_SMK ]]&&return 0;done;b="\${l##*/}";s="\${b%.*}";[[ "$s" =~ $_SMK ]];}`,
    'has(){ command -v "$1" >/dev/null 2>&1;};nh(){ local o="${1,,}";o="${o//[^0-9a-f]/}";[[ "$o" =~ ^[0-9a-f]{64}$ ]]&&printf %s "$o";}\nnsz(){ local z;z=$(wc -c < "$1" 2>/dev/null||true);z="${z//[^0-9]/}";printf %s "$z";}',
    'nsha(){ local f="$1" h="" c;for c in "sha256sum --" "shasum -a 256 --";do if has ${c%% *};then h=$($c "$f" 2>/dev/null||true);nh "${h%% *}"&&return 0;fi;done;if has openssl;then h=$(openssl dgst -sha256 < "$f" 2>/dev/null||true);nh "${h##* }"&&return 0;fi;for p in python3 python;do if has "$p";then h=$("$p" -I -c \'import hashlib,sys;h=hashlib.sha256();f=open(sys.argv[1],"rb");[h.update(b)for b in iter(lambda:f.read(65536),b"")];print(h.hexdigest())\' "$f" 2>/dev/null||true);nh "$h"&&return 0;fi;done;return 1;}',
    'inventory_fingerprint(){ sz=$(nsz "$1");sh=$(nsha "$1")||inventory_error "cannot hash artifact: $1";[[ "$sz" =~ ^[0-9]+$ ]]&&[ "$sz" -gt 0 ]||inventory_error "artifact is empty or unreadable: $1"; }',
    `L=$(mktemp)\ntrap 'rm -f -- "$L"' EXIT\n(cd "$S"&&find . -type f -print0|sort -z) >"$L"||inventory_error 'cannot enumerate remote artifacts'`,
    `while IFS= read -r -d '' rr;do rel="\${rr#./}";[ -n "$rel" ]||continue;f="$S/$rel";[ ! -L "$f" ]&&[ -f "$f" ]||inventory_error "artifact changed during inventory: $rel"\nif stelaxis_is_smoke_rel "$rel";then echo "${INVENTORY_PREFIX}SKIPPED:smoke:$rel";continue;fi;lc="\${rel,,}";case "$lc" in`,
    `*.safetensors|*.ckpt|*.pt) stelaxis_is_model_rel "$rel"||{ echo "${INVENTORY_PREFIX}SKIPPED:non_model:$rel";continue;};inventory_fingerprint "$f";if [ -n "$RF" ]&&[ "$sh" = "$RF" ];then echo "${INVENTORY_PREFIX}SKIPPED:resume:$rel";continue;fi;echo "${INVENTORY_PREFIX}FILE:weight:$sz:$sh:$rel";;`,
    `*.png|*.jpg|*.jpeg|*.webp) case "/$lc/" in */.*|*/tmp/*|*/temp/*|*/cache/*|*/__pycache__/*|*/optimizer_state/*|*/optimizer_states/*|*/resume_inputs/*) echo "${INVENTORY_PREFIX}SKIPPED:sample:$rel";continue;;esac;inventory_fingerprint "$f";echo "${INVENTORY_PREFIX}FILE:sample:$sz:$sh:$rel";;`,
    `esac;done < "$L"\nF="\${R:-$S}/train.log"\nif [ ! -L "$F" ]&&[ -f "$F" ];then inventory_fingerprint "$F";echo "${INVENTORY_PREFIX}LOG:$sz:$sh:$F";fi\necho '${INVENTORY_PREFIX}END'`,
  ].join('\n');
}
function parseInventoryStdout(stdout: string, remoteOutputDir: string, resumeFp: WeightFingerprint | null, remoteRunDir?: string): RemoteDeliveryInventoryResult {
  const baseOut = remoteOutputDir.replace(/\/+$/, ''), byRel = new Map<string, RemoteDeliveryFileEntry>();
  let [hasBegin, hasEnd, malformed, skippedCount] = [false, false, false, 0];
  const push = (kind: DeliveryFileKind, rawRel: string, remotePath: string, bytes: number, shaRaw: string): void => {
    const sha256 = shaRaw.toLowerCase(), relPath = sanitizeDeliveryRelPath(rawRel);
    if (!relPath || !remotePath || !Number.isSafeInteger(bytes) || bytes <= 0 || !SHA256_RE.test(sha256)
      || (kind === 'log' && (relPath !== 'train.log' || path.posix.normalize(remotePath) !== path.posix.join(remoteRunDir || baseOut, 'train.log')))
      || (kind !== 'log' && path.posix.normalize(remotePath) !== path.posix.join(baseOut, relPath))) { malformed = true; return; }
    if (isSmokeArtifactPath(relPath)
      || (kind === 'weight' && (!classifyArtifactPath(relPath).ok || (resumeFp && isUnchangedResumeInput({ size: bytes, sha256 }, resumeFp))))
      || (kind === 'sample' && !isAllowedSampleRelPath(relPath))) { skippedCount += 1; return; }
    const key = normCmp(relPath);
    if (byRel.has(key)) { malformed = true; return; }
    byRel.set(key, { relPath, remotePath, kind, bytes, sha256 });
  };
  for (const raw of stdout.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line.startsWith(INVENTORY_PREFIX)) continue;
    const body = line.slice(INVENTORY_PREFIX.length);
    if (body === 'BEGIN' && !hasBegin && !hasEnd) { hasBegin = true; continue; }
    if (body === 'END' && hasBegin && !hasEnd) { hasEnd = true; continue; }
    if (!hasBegin || hasEnd) { malformed = true; continue; }
    if (body.startsWith('ERROR:')) return { ok: false, mode: 'inventory', entries: [], totalBytes: 0, weightCount: 0, skippedCount, error: body.slice(6).trim() || '远端清单采集失败' };
    if (body.startsWith('SKIPPED:')) { skippedCount += 1; continue; }
    const fm = /^FILE:(weight|sample|log):(\d+):([0-9a-fA-F]{64}):(.+)$/.exec(body), lm = fm ? null : /^LOG:(\d+):([0-9a-fA-F]{64}):(.+)$/.exec(body);
    if (fm) push(fm[1] as DeliveryFileKind, fm[4]!, `${baseOut}/${fm[4]!}`, Number(fm[2]), fm[3]!);
    else if (lm) push('log', 'train.log', lm[3]!.trim(), Number(lm[1]), lm[2]!);
    else if (body.startsWith('JSON:')) {
      try {
        const parsed: unknown = JSON.parse(body.slice(5));
        for (const it of Array.isArray(parsed) ? parsed : [parsed]) {
          if (!it || typeof it !== 'object' || Array.isArray(it)) { malformed = true; continue; }
          const r = it as Record<string, unknown>, k = r.kind === 'weight' || r.kind === 'log' || r.kind === 'sample' ? r.kind : null;
          if (k && typeof r.relPath === 'string' && typeof r.bytes === 'number' && typeof r.sha256 === 'string') push(k, r.relPath, typeof r.remotePath === 'string' && r.remotePath.trim() ? r.remotePath.trim() : `${baseOut}/${r.relPath}`, r.bytes, r.sha256);
          else malformed = true;
        }
      } catch { malformed = true; }
    } else malformed = true;
  }
  if (!hasBegin && byRel.size === 0 && !hasEnd && !malformed) return { ok: false, mode: 'legacy_fallback', entries: [], totalBytes: 0, weightCount: 0, skippedCount };
  if (malformed || !hasBegin || !hasEnd) return { ok: false, mode: 'inventory', entries: [], totalBytes: 0, weightCount: 0, skippedCount, error: '远端交付清单不完整或包含无效条目' };
  const entries = Array.from(byRel.values()).sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { ok: true, mode: 'inventory', entries, totalBytes: entries.reduce((s, e) => s + e.bytes, 0), weightCount: entries.filter((e) => e.kind === 'weight').length, skippedCount };
}
export async function collectRemoteDeliveryInventory(opts: CollectRemoteDeliveryInventoryOptions): Promise<RemoteDeliveryInventoryResult> {
  const empty = (mode: 'inventory' | 'legacy_fallback', error?: string): RemoteDeliveryInventoryResult => ({ ok: false, mode, entries: [], totalBytes: 0, weightCount: 0, skippedCount: 0, ...(error ? { error } : {}) });
  if (opts.signal?.aborted) return empty('inventory', '产物清单采集已取消');
  if (typeof opts.provider.exec !== 'function') return empty('legacy_fallback');
  try {
    const res = await opts.provider.exec(opts.session, buildRemoteDeliveryInventoryScript({ remoteOutputDir: opts.remoteOutputDir, remoteRunDir: opts.remoteRunDir, resumeInputSha256: opts.resumeInputFingerprint?.sha256 }), { timeoutMs: opts.timeoutMs ?? 120_000, signal: opts.signal });
    if (opts.signal?.aborted) return empty('inventory', '产物清单采集已取消');
    if (!res.ok || (res.exitCode !== null && res.exitCode !== undefined && res.exitCode !== 0)) return empty('inventory', res.error || res.stderr || '远端交付清单采集失败');
    if (!(res.stdout ?? '').includes(INVENTORY_PREFIX)) return empty('legacy_fallback');
    return parseInventoryStdout(res.stdout ?? '', opts.remoteOutputDir, opts.resumeInputFingerprint ?? null, opts.remoteRunDir);
  } catch (err) { return empty('inventory', errMsg(err)); }
}
function appendFileToFd(srcPath: string, destFd: number): number {
  const [buf, srcFd] = [Buffer.allocUnsafe(COPY_BUF_BYTES), fs.openSync(srcPath, 'r')];
  let copied = 0;
  try { for (let n = fs.readSync(srcFd, buf, 0, buf.length, null); n > 0; n = fs.readSync(srcFd, buf, 0, buf.length, null)) { for (let off = 0; off < n;) off += fs.writeSync(destFd, buf, off, n - off); copied += n; } }
  finally { fs.closeSync(srcFd); }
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
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (entry.bytes <= chunkBytes) {
    await opts.provider.downloadFile(opts.session, entry.remotePath, targetPath, { signal: opts.signal });
    if (opts.signal?.aborted) throw new StageError('ABORTED', '产物下载已中止');
    opts.onProgress?.({ fileRelPath: entry.relPath, transferredBytes: entry.bytes, totalBytes: entry.bytes, chunkIndex: 1, totalChunks: 1, overallTransferredBytes: overallBase + entry.bytes, overallTotalBytes: overallTotal });
    return;
  }
  const totalChunks = Math.ceil(entry.bytes / chunkBytes), tid = crypto.randomBytes(4).toString('hex');
  const rBase = opts.remoteRunDir?.trim() || path.posix.dirname(opts.remoteOutputDir.replace(/\/+$/, ''));
  const remotePrefix = `${rBase && rBase !== '/' && rBase !== '.' ? rBase.replace(/\/+$/, '') : '/tmp'}/.stelaxis_dl_chunk_${tid}_`, partsDir = path.join(stagingDir, '.chunks');
  let destFd = -1;
  try {
    const splitRes = await opts.provider.exec(opts.session, `set -euo pipefail\nsplit -b ${chunkBytes} -d -a 4 ${shQuote(entry.remotePath)} ${shQuote(remotePrefix)}\nls -1 ${shQuote(remotePrefix)}* | wc -l | awk '{print "STELAXIS_SPLIT_PARTS:"$1}'`, { timeoutMs: 180_000, signal: opts.signal });
    if (opts.signal?.aborted) throw new StageError('ABORTED', '产物分片下载已中止');
    if (!splitRes.ok) throw new StageError('DOWNLOAD_FAILED', `远端分片切分失败（${entry.relPath}）：${splitRes.error || splitRes.stderr}`);
    const pm = /STELAXIS_SPLIT_PARTS:(\d+)/.exec(splitRes.stdout ?? '');
    if (pm && Number(pm[1]) !== totalChunks) throw new StageError('SIZE_MISMATCH', `远端分片数量异常（期望 ${totalChunks}，实际 ${pm[1]}）`);
    fs.mkdirSync(partsDir, { recursive: true }); destFd = fs.openSync(targetPath, 'w');
    for (let i = 0, transferred = 0; i < totalChunks; i += 1) {
      if (opts.signal?.aborted) throw new StageError('ABORTED', '产物分片下载已中止');
      const idx = String(i).padStart(4, '0'), localPart = path.join(partsDir, `c_${idx}.part`);
      await opts.provider.downloadFile(opts.session, `${remotePrefix}${idx}`, localPart, { signal: opts.signal });
      if (opts.signal?.aborted) throw new StageError('ABORTED', '产物分片下载已中止');
      let st: fs.Stats;
      try { st = fs.lstatSync(localPart); } catch { throw new StageError('DOWNLOAD_FAILED', `分片 ${i + 1}/${totalChunks} 未落盘（${entry.relPath}）`); }
      const expectedPart = i === totalChunks - 1 ? entry.bytes - i * chunkBytes : chunkBytes;
      if (st.isSymbolicLink() || !st.isFile() || st.size !== expectedPart) throw new StageError('SIZE_MISMATCH', `分片 ${i + 1}/${totalChunks} 字节数不匹配（期望 ${expectedPart}，实际 ${st.size}）`);
      transferred += appendFileToFd(localPart, destFd); rmSafe(localPart);
      opts.onProgress?.({ fileRelPath: entry.relPath, transferredBytes: transferred, totalBytes: entry.bytes, chunkIndex: i + 1, totalChunks, overallTransferredBytes: overallBase + transferred, overallTotalBytes: overallTotal });
    }
  } finally {
    if (destFd >= 0) { try { fs.closeSync(destFd); } catch { /* ignore */ } }
    rmSafe(partsDir); await opts.provider.exec(opts.session, `rm -f ${shQuote(remotePrefix)}*`, { timeoutMs: 30_000, ignoreCancel: true }).catch(() => {});
  }
}
function scanAndPruneLegacyStaging(stagingDir: string, resumeFp: WeightFingerprint | null, extras?: readonly ExcludedWeightFingerprint[], canRecordPath?: (value: string) => boolean): { files: VerifiedStagedFile[]; rawCount: number; corruptCount: number } {
  const stagingReal = fs.realpathSync(stagingDir), files: VerifiedStagedFile[] = [];
  let [rawCount, corruptCount] = [0, 0];
  const walk = (dir: string, prefix: string, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name), rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      let st: fs.Stats; try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink() || !isInsideReal(stagingReal, fs.realpathSync(full))) { rmSafe(full); continue; }
      if (canRecordPath && !canRecordPath(rel)) { rawCount += 1; rmSafe(full); continue; }
      if (st.isDirectory()) {
        if (isSmokeArtifactPath(rel) || FORBIDDEN_STAGE_RE.test(ent.name)) { rmSafe(full); continue; }
        walk(full, rel, depth + 1); try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch { /* ignore */ } continue;
      }
      if (!st.isFile()) { rmSafe(full); continue; }
      rawCount += 1;
      const safeRel = sanitizeDeliveryRelPath(rel);
      if (!safeRel || st.size <= 0 || isSmokeArtifactPath(safeRel)) { rmSafe(full); continue; }
      if (DELIVERABLE_WEIGHT_EXTS.has(path.posix.extname(safeRel).toLowerCase())) {
        const cls = classifyArtifactPath(safeRel, { fullPath: full });
        if (!cls.ok) { if (cls.kind === 'corrupt_safetensors' || cls.kind === 'corrupt_archive') corruptCount += 1; rmSafe(full); continue; }
        const sha256 = computeFileSha256(full).toLowerCase();
        if (isExcludedWeight(safeRel, st.size, sha256, resumeFp, extras)) { rmSafe(full); continue; }
        files.push({ relPath: safeRel, stagingPath: full, kind: 'weight', bytes: st.size, sha256 });
      } else if (safeRel.toLowerCase() === 'train.log' || isAllowedSampleRelPath(safeRel)) files.push({ relPath: safeRel, stagingPath: full, kind: safeRel.toLowerCase() === 'train.log' ? 'log' : 'sample', bytes: st.size, sha256: computeFileSha256(full).toLowerCase() });
      else rmSafe(full);
    }
  };
  walk(stagingDir, '', 0); return { files, rawCount, corruptCount };
}
export async function downloadAndVerifyDeliveryStaging(opts: DownloadAndVerifyDeliveryStagingOptions): Promise<DeliveryStagingResult> {
  const fail = (mode: 'inventory' | 'legacy_fallback', errorCode: DeliveryStagingErrorCode, error: string, skippedCorruptCount = 0): DeliveryStagingResult => {
    opts.onLog?.('error', `[!] ${error}`); return { ok: false, deliveryVerified: false, mode, files: [], weights: [], loraFiles: [], totalBytes: 0, totalWeightBytes: 0, ...(skippedCorruptCount > 0 ? { skippedCorruptCount } : {}), errorCode, error };
  };
  if (opts.signal?.aborted) return fail('inventory', 'ABORTED', '产物下载已中止');
  if (!opts.localOutputDir?.trim() || opts.localOutputDir.includes('\0') || !opts.remoteOutputDir?.trim() || opts.remoteOutputDir.includes('\0')) return fail('inventory', 'INVALID_PATH', '本地或远端产物目录路径非法');
  const localAbs = path.resolve(opts.localOutputDir), parentDir = path.dirname(localAbs), stageParent = parentDir && parentDir !== localAbs ? parentDir : os.tmpdir();
  const resumeFp = opts.resumeInputFingerprint ?? null, chunkBytes = opts.chunkBytes && Number.isSafeInteger(opts.chunkBytes) && opts.chunkBytes > 0 ? opts.chunkBytes : DELIVERY_CHUNK_BYTES;
  const inv = typeof opts.provider.exec === 'function' && typeof opts.provider.downloadFile === 'function' ? await collectRemoteDeliveryInventory({ provider: opts.provider, session: opts.session, remoteOutputDir: opts.remoteOutputDir, remoteRunDir: opts.remoteRunDir, resumeInputFingerprint: resumeFp, signal: opts.signal }) : { ok: false, mode: 'legacy_fallback' as const, entries: [], totalBytes: 0, weightCount: 0, skippedCount: 0 };
  if (opts.signal?.aborted) return fail(inv.mode, 'ABORTED', '产物下载已中止');
  if (inv.mode === 'inventory' && !inv.ok) return fail('inventory', 'INVENTORY_FAILED', inv.error || '远端交付清单采集失败');
  const canRecordPath = opts.canRecordArtifactPath;
  const entries = canRecordPath
    ? inv.entries.filter((entry) => canRecordPath(entry.relPath) && canRecordPath(entry.remotePath))
    : inv.entries;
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
  if (allowedWeights?.size === 0) return fail('inventory', 'NO_VALID_WEIGHTS', '清单未包含当前步有效权重');
  const downloadBytes = selected.reduce((sum, file) => sum + file.bytes, 0);
  const disk = await checkLocalDiskSpace(stageParent, downloadBytes, opts.minFreeDiskBytes, opts.getFreeDiskBytes);
  if (!disk.ok) return fail(inv.mode, 'LOW_DISK_SPACE', `本机磁盘可用空间不足（剩余 ${disk.freeBytes} B，至少需要 ${disk.requiredBytes} B），已阻断下载`);
  const stagingDir = path.join(stageParent, `${DELIVERY_STAGE_PREFIX}${(opts.runId || 'run').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'run'}-${crypto.randomBytes(4).toString('hex')}`);
  if (normCmp(stagingDir) === normCmp(localAbs) || isInsideReal(localAbs, stagingDir)) return fail(inv.mode, 'INVALID_PATH', '暂存目录不得位于正式输出目录内部');
  try {
    fs.mkdirSync(stageParent, { recursive: true }); fs.mkdirSync(stagingDir);
    const stagingReal = fs.realpathSync(stagingDir);
    let stagedFiles: VerifiedStagedFile[] = [], skippedCorruptCount = 0;
    let rejectedOptimizerReason: string | undefined;
    if (inv.mode === 'inventory') {
      for (let i = 0, overallDone = 0; i < selected.length; i += 1) {
        const entry = selected[i]!;
        const targetPath = path.join(stagingDir, ...entry.relPath.split('/'));
        await downloadEntryIntoStaging(opts, entry, stagingDir, targetPath, chunkBytes, overallDone, downloadBytes);
        overallDone += entry.bytes;
        let st: fs.Stats; try { st = fs.lstatSync(targetPath); } catch { throw new StageError('DOWNLOAD_FAILED', `暂存文件缺失：${entry.relPath}`); }
        if (st.isSymbolicLink() || !st.isFile() || !isInsideReal(stagingReal, fs.realpathSync(targetPath))) throw new StageError('INVALID_PATH', `暂存文件非合法常规文件或路径越界：${entry.relPath}`);
        if (st.size !== entry.bytes) throw new StageError('SIZE_MISMATCH', `文件字节数校验不匹配（${entry.relPath}：期望 ${entry.bytes}，实际 ${st.size}）`);
        const sha256 = computeFileSha256(targetPath).toLowerCase();
        if (sha256 !== entry.sha256) throw new StageError('HASH_MISMATCH', `文件 SHA-256 校验不匹配（${entry.relPath}）`);
        if (entry.kind === 'weight') {
          if (isSmokeArtifactPath(entry.relPath)) throw new StageError('INVALID_PATH', `拒绝交付冒烟产物：${entry.relPath}`);
          const cls = classifyArtifactPath(entry.relPath, { fullPath: targetPath });
          if (!cls.ok) {
            if (cls.kind === 'optimizer_archive') {
              rejectedOptimizerReason ??= cls.reason || '检测到纯优化器归档：' + entry.relPath;
              rmSafe(targetPath);
              continue;
            }
            if (cls.kind === 'corrupt_safetensors' || cls.kind === 'corrupt_archive') {
              throw new StageError('CORRUPT_WEIGHT', '检测到截断或损坏的模型权重：' + entry.relPath + (cls.reason ? '，' + cls.reason : ''));
            }
            throw new StageError('DOWNLOAD_FAILED', cls.reason || '权重校验未通过：' + entry.relPath);
          }
          if (isExcludedWeight(entry.relPath, st.size, sha256, resumeFp, opts.excludeWeightFingerprints)) { rmSafe(targetPath); continue; }
        }
        stagedFiles.push({ relPath: entry.relPath, stagingPath: targetPath, kind: entry.kind, bytes: st.size, sha256 });
      }
    } else {
      const dl = await opts.provider.downloadAndExtractDir!(opts.session, opts.remoteOutputDir, stagingDir, { signal: opts.signal, onProgress: (p) => opts.onProgress?.({ fileRelPath: '', transferredBytes: p.transferredBytes, totalBytes: p.totalBytes, chunkIndex: p.chunkIndex ?? 1, totalChunks: p.totalChunks ?? 1, overallTransferredBytes: p.transferredBytes, overallTotalBytes: p.totalBytes }) });
      if (opts.signal?.aborted) throw new StageError('ABORTED', '产物下载已中止');
      if (!isDownloadNonEmpty(dl)) throw new StageError('NO_VALID_WEIGHTS', '远端输出目录为空，未核验到有效模型权重');
      const scanned = scanAndPruneLegacyStaging(stagingDir, resumeFp, opts.excludeWeightFingerprints, opts.canRecordArtifactPath);
      skippedCorruptCount = scanned.corruptCount; stagedFiles = scanned.files;
      if (opts.requireVerifiedWeights === false && scanned.rawCount === 0) return { ok: true, deliveryVerified: true, mode: 'legacy_fallback', stagingDir, files: [], weights: [], loraFiles: [], totalBytes: dl.downloadedBytes, totalWeightBytes: 0 };
    }
    let weights = stagedFiles.filter((f) => f.kind === 'weight');
    if (opts.filterVerifiedWeights && weights.length > 0) {
      const allowed = new Set(opts.filterVerifiedWeights(weights.map((w) => w.relPath)));
      for (const w of weights) if (!allowed.has(w.relPath)) rmSafe(w.stagingPath);
      stagedFiles = stagedFiles.filter((f) => f.kind !== 'weight' || allowed.has(f.relPath)); weights = stagedFiles.filter((f) => f.kind === 'weight');
    }
    if (weights.length === 0 && rejectedOptimizerReason) throw new StageError('DOWNLOAD_FAILED', rejectedOptimizerReason);
    if (weights.length === 0) throw new StageError(skippedCorruptCount > 0 ? 'CORRUPT_WEIGHT' : 'NO_VALID_WEIGHTS', skippedCorruptCount > 0 ? '检测到截断或损坏的模型权重，未核验到完整有效模型权重' : '未核验到至少 1 个有效可交付模型权重');
    return { ok: true, deliveryVerified: true, mode: inv.mode, stagingDir, files: stagedFiles, weights, loraFiles: weights.map((w) => w.relPath), totalBytes: stagedFiles.reduce((s, f) => s + f.bytes, 0), totalWeightBytes: weights.reduce((s, f) => s + f.bytes, 0), primaryWeight: pickPrimaryWeight(weights), ...(skippedCorruptCount > 0 ? { skippedCorruptCount } : {}) };
  } catch (err) {
    rmSafe(stagingDir);
    return err instanceof StageError ? fail(inv.mode, err.code, err.message) : opts.signal?.aborted ? fail(inv.mode, 'ABORTED', '产物下载已中止') : fail(inv.mode, 'DOWNLOAD_FAILED', `产物暂存下载失败：${errMsg(err)}`);
  }
}
