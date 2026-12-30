import crypto from 'node:crypto';
import fs from 'node:fs';
import {hashCachedFile, verifyCachedBytes, knownTree} from './cacheFileChecks.js';
import path from 'node:path';
import {
  CACHE_COMPLETE_FILENAME, CACHE_INDEX_FILENAME, CACHE_MODELS_DIRNAME, CACHE_SCHEMA_VERSION,
  CacheCompleteMarkerSchema, CacheIndexRecordSchema, CacheValidationError,
  buildCachedModelDetail, buildInvalidCachedModelDetail, computeModelCacheKey, deriveCacheDisplayName,
  isModelWeightFile, isValidCacheKey, normalizeModelCacheKeyInput, shouldSkipCacheMetaFile,
  toCacheIndexRecord, validateCacheMarkerData, validateSafeCacheRelPath,
  type CacheCompleteMarker, type CacheFileRecord, type CacheIndexFile, type CacheIndexRecord,
  type CacheVerificationResult, type CacheVolumeSummary, type CachedModelDetail,
  type ListCachedModelsOptions, type VerifyCacheEntryOptions, type WriteCacheEntryInput, type WriteCacheEntryResult,
} from './cacheTypes.js';

export * from './cacheTypes.js';

const MAX_MARKER_BYTES = 16 * 1024 * 1024;
const HASH_CHUNK_BYTES = 1024 * 1024;
const normCase = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const lstatSafe = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };
const isRealDir = (st: fs.Stats | null): st is fs.Stats => Boolean(st && !st.isSymbolicLink() && st.isDirectory());
const isRealFile = (st: fs.Stats | null): st is fs.Stats => Boolean(st && !st.isSymbolicLink() && st.isFile());
const rmSafe = (p: string): void => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } };
const randTag = (): string => `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
const normalizeLocalRoot = (root: string): string | null =>
  typeof root === 'string' && root.trim() && !root.includes('\0') ? path.resolve(root.trim()) : null;

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) {
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function writeJsonFileAtomic(filePath: string, payload: unknown): void {
  const st = lstatSafe(filePath);
  if (st && !isRealFile(st)) throw new CacheValidationError(`目标文件为非法对象或软链接，拒绝写入：${path.basename(filePath)}`);
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randTag()}.tmp`);
  try { fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8'); fs.renameSync(tmp, filePath); }
  catch (err) { rmSafe(tmp); throw err; }
}
function readIndexMapSafe(root: string): Record<string, CacheIndexRecord> {
  const indexPath = path.join(root, CACHE_INDEX_FILENAME);
  const st = lstatSafe(indexPath);
  if (!isRealFile(st) || st.size > MAX_MARKER_BYTES) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')); } catch { return {}; }
  const raw = parsed && typeof parsed === 'object' ? (parsed as { entries?: unknown }).entries : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, CacheIndexRecord> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const res = isValidCacheKey(k) ? CacheIndexRecordSchema.safeParse(v) : null;
    if (res?.success && res.data.key === k) out[k] = res.data;
  }
  return out;
}
function writeIndexMapAtomic(root: string, entries: Record<string, CacheIndexRecord>, nowMs: number): void {
  const payload: CacheIndexFile = { version: CACHE_SCHEMA_VERSION, updatedAt: nowMs, entries };
  writeJsonFileAtomic(path.join(root, CACHE_INDEX_FILENAME), payload);
}
function upsertIndexRecord(root: string, marker: CacheCompleteMarker, entryDir: string, nowMs: number): void {
  const map = readIndexMapSafe(root);
  const mergedHit = Math.max(marker.lastHitAt ?? 0, map[marker.cacheKey]?.lastHitAt ?? 0);
  map[marker.cacheKey] = toCacheIndexRecord(mergedHit > 0 ? { ...marker, lastHitAt: mergedHit } : marker, entryDir);
  writeIndexMapAtomic(root, map, nowMs);
}

function resolveEntryFileSafe(realEntryDir: string, relPath: string): { absPath: string; size: number } | { error: string } {
  const segs = relPath.split('/');
  const prefix = normCase(realEntryDir.endsWith(path.sep) ? realEntryDir : `${realEntryDir}${path.sep}`);
  let cur = realEntryDir;
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, segs[i]!);
    const st = lstatSafe(cur);
    if (!st) return { error: `缓存文件缺失：${relPath}` };
    if (st.isSymbolicLink()) return { error: `缓存路径包含非法软链接：${relPath}` };
    if (i < segs.length - 1) { if (!st.isDirectory()) return { error: `缓存父路径非目录：${relPath}` }; continue; }
    if (!st.isFile()) return { error: `缓存条目非普通文件：${relPath}` };
    try { if (!normCase(fs.realpathSync(cur)).startsWith(prefix)) return { error: `缓存文件路径超出条目目录边界：${relPath}` }; }
    catch { return { error: `无法解析缓存文件路径：${relPath}` }; }
    return { absPath: cur, size: st.size };
  }
  return { error: `缓存文件路径非法：${relPath}` };
}
function scanEntryForIllegalItems(dirPath: string, relPrefix = ''): string | null {
  let names: string[];
  try { names = fs.readdirSync(dirPath); } catch { return '无法读取缓存条目目录'; }
  for (const name of names) {
    if (!relPrefix && name === CACHE_COMPLETE_FILENAME) continue;
    const full = path.join(dirPath, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const st = lstatSafe(full);
    if (!st || st.isSymbolicLink()) return `缓存目录包含非法软链接：${rel}`;
    if (st.isDirectory()) { const err = scanEntryForIllegalItems(full, rel); if (err) return err; }
    else if (st.isFile()) { if (isModelWeightFile(rel) && st.size <= 0) return `缓存目录包含 0 字节空权重文件：${rel}`; }
    else return `缓存目录包含非常规对象：${rel}`;
  }
  return null;
}
function collectRepoSourceFiles(dirPath: string, relPrefix = ''): { srcPath: string; relPath: string; size: number }[] {
  const out: { srcPath: string; relPath: string; size: number }[] = [];
  for (const name of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, name);
    const st = lstatSafe(full);
    if (!st || st.isSymbolicLink()) throw new CacheValidationError(`源目录包含非法软链接，拒绝写入缓存：${name}`);
    if (st.isDirectory()) { if (!name.startsWith('.')) out.push(...collectRepoSourceFiles(full, relPrefix ? `${relPrefix}/${name}` : name)); }
    else if (st.isFile()) {
      if (shouldSkipCacheMetaFile(name)) continue;
      const relPath = validateSafeCacheRelPath(relPrefix ? `${relPrefix}/${name}` : name, '缓存仓库文件');
      if (isModelWeightFile(relPath) && st.size <= 0) throw new CacheValidationError(`源目录包含 0 字节空权重文件，拒绝写入缓存：${relPath}`);
      out.push({ srcPath: full, relPath, size: st.size });
    } else throw new CacheValidationError(`源目录包含非常规文件对象，拒绝写入缓存：${name}`);
  }
  return out;
}
async function copyAndHashFile(srcPath: string, tmpDir: string, relPath: string, expectedSize: number): Promise<CacheFileRecord> {
  const dest = path.join(tmpDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await fs.promises.copyFile(srcPath, dest, fs.constants.COPYFILE_EXCL);
  const copied = fs.statSync(dest);
  if (copied.size !== expectedSize) throw new CacheValidationError(`缓存文件复制大小不一致：${relPath}`);
  return { relPath, bytes: copied.size, sha256: await hashCachedFile(dest) };
}
async function stageCacheFiles(input: WriteCacheEntryInput, tmpDir: string, defaultFilename: string): Promise<CacheFileRecord[]> {
  const srcStat = lstatSafe(input.sourcePath);
  if (!srcStat || srcStat.isSymbolicLink()) throw new CacheValidationError('待写入缓存的源路径不存在或为非法软链接');
  if (input.mode === 'file') {
    if (!srcStat.isFile() || srcStat.size <= 0) throw new CacheValidationError('单文件缓存源必须为非空普通文件');
    const relPath = validateSafeCacheRelPath(input.entryFileRelPath?.trim() || defaultFilename || path.basename(input.sourcePath), '缓存文件名');
    if (!isModelWeightFile(relPath)) throw new CacheValidationError(`单文件缓存必须为有效模型权重文件：${relPath}`);
    const rec = await copyAndHashFile(input.sourcePath, tmpDir, relPath, srcStat.size);
    if (input.expectedSha256 !== undefined) {
      const exp = input.expectedSha256.trim().toLowerCase();
      if (!isValidCacheKey(exp) || rec.sha256 !== exp) throw new CacheValidationError('待写入缓存文件 SHA-256 与期望值不匹配');
    }
    return [rec];
  }
  if (!srcStat.isDirectory()) throw new CacheValidationError('整仓缓存源必须为常规目录');
  const items = collectRepoSourceFiles(input.sourcePath).sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const files:CacheFileRecord[]=[];
  for(const item of items)files.push(await copyAndHashFile(item.srcPath,tmpDir,item.relPath,item.size));
  if (!files.some((f) => isModelWeightFile(f.relPath) && f.bytes > 0)) throw new CacheValidationError('整仓缺少有效非空模型权重文件，拒绝写入缓存');
  return files;
}
export function isCacheVolumeMounted(cacheRoot: string): boolean {
  const root = normalizeLocalRoot(cacheRoot);
  if (!root || !isRealDir(lstatSafe(root))) return false;
  const modelsStat = lstatSafe(path.join(root, CACHE_MODELS_DIRNAME));
  return !modelsStat || isRealDir(modelsStat);
}

export function verifyCacheEntry(
  cacheRoot: string, cacheKey: string, opts: VerifyCacheEntryOptions = {},
): CacheVerificationResult {
  const root = normalizeLocalRoot(cacheRoot) ?? '';
  const entryDir = root ? path.join(root, CACHE_MODELS_DIRNAME, cacheKey) : '';
  const fail = (reason: string): CacheVerificationResult => ({ valid: false, cacheKey, entryDir, totalBytes: 0, fileCount: 0, reason });
  if (!isValidCacheKey(cacheKey)) return fail('无效的缓存键（必须为 64 位小写十六进制）');
  if (!root || !isCacheVolumeMounted(root)) return fail('缓存卷未挂载或路径无效');
  if (!isRealDir(lstatSafe(path.join(root, CACHE_MODELS_DIRNAME)))) return fail('缓存 models 目录不存在或非法');
  if (!isRealDir(lstatSafe(entryDir))) return fail('缓存条目目录不存在或为非法软链接');
  let realEntryDir: string;
  try { realEntryDir = fs.realpathSync(entryDir); } catch { return fail('无法解析缓存条目真实路径'); }
  const markerPath = path.join(realEntryDir, CACHE_COMPLETE_FILENAME);
  const markerStat = lstatSafe(markerPath);
  if (!isRealFile(markerStat) || markerStat.size <= 0 || markerStat.size > MAX_MARKER_BYTES) return fail('缺少有效缓存完成标记 .complete.json');
  let rawJson: unknown;
  try { rawJson = JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { return fail('缓存完成标记 .complete.json JSON 损坏'); }
  const parsed = CacheCompleteMarkerSchema.safeParse(rawJson);
  if (!parsed.success) return fail('缓存完成标记 .complete.json Schema 校验失败');
  const marker = parsed.data;
  const err = validateCacheMarkerData(marker, cacheKey, opts.expectedSha256) ?? scanEntryForIllegalItems(realEntryDir);
  if (err) return fail(err);
  for (const f of marker.files) {
    const resolved = resolveEntryFileSafe(realEntryDir, f.relPath);
    if ('error' in resolved) return fail(resolved.error);
    if (resolved.size !== f.bytes) return fail(`缓存文件字节大小不匹配：${f.relPath}`);
    if (opts.verifySha256 !== false && sha256File(resolved.absPath) !== f.sha256) return fail(`缓存文件 SHA-256 校验失败：${f.relPath}`);
  }
  return { valid: true, cacheKey, entryDir, marker, totalBytes: marker.bytes, fileCount: marker.files.length };
}
export async function writeCacheEntryAtomic(input: WriteCacheEntryInput): Promise<WriteCacheEntryResult> {
  const root = normalizeLocalRoot(input.cacheRoot);
  if (!root) throw new CacheValidationError('缓存根目录路径无效');
  const norm = normalizeModelCacheKeyInput(input.keyInput);
  const key = computeModelCacheKey(input.keyInput);
  if (input.cacheKey !== undefined && input.cacheKey !== key) throw new CacheValidationError('显式传入的 cacheKey 与规范化计算结果不一致');
  const now = input.nowMs ?? Date.now();
  if (!Number.isInteger(now) || now < 0) throw new CacheValidationError('缓存时间戳必须为非负整数毫秒');
  const rootStat = lstatSafe(root);
  if (rootStat && !isRealDir(rootStat)) throw new CacheValidationError('缓存根目录为非法对象或软链接');
  const modelsDir = path.join(root, CACHE_MODELS_DIRNAME);
  fs.mkdirSync(modelsDir, { recursive: true });
  if (!isRealDir(lstatSafe(modelsDir))) throw new CacheValidationError('缓存 models 目录非法或为软链接');
  const finalDir = path.join(modelsDir, key);
  const preserveIfValid = async (): Promise<WriteCacheEntryResult|null> => {
    if(input.replaceExisting)return null;
    const cur = await verifyCachedBytes(root,key,input.expectedSha256);
    if (!cur.valid || !cur.marker) return null;
    upsertIndexRecord(root, cur.marker, finalDir, now);
    return { written: false, preservedExisting: true, cacheKey: key, entryDir: finalDir, marker: cur.marker };
  };
  const already = await preserveIfValid();
  if (already) return already;
  const tmpDir = fs.mkdtempSync(path.join(modelsDir,".stage-"));
  try {
    const files = await stageCacheFiles(input, tmpDir, norm.filename);
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    if (totalBytes <= 0) throw new CacheValidationError('缓存产物总大小为 0 字节，拒绝写入');
    const marker: CacheCompleteMarker = CacheCompleteMarkerSchema.parse({
      version: CACHE_SCHEMA_VERSION, cacheKey: key, sourceType: norm.sourceType, repoOrUrl: norm.repoOrUrl,
      revision: norm.revision, filename: norm.filename, mode: input.mode, ...input.metadata, name: input.name?.trim() || deriveCacheDisplayName(norm),
      bytes: totalBytes, ...(input.mode === 'file' ? { sha256: files[0]!.sha256 } : {}), files, ts: now, updatedAt: now,
    });
    writeJsonFileAtomic(path.join(tmpDir, CACHE_COMPLETE_FILENAME), marker);
    const recheck = await preserveIfValid();
    if (recheck) return recheck;
    const existingFinal = lstatSafe(finalDir);
    if (existingFinal) {
      if (!existingFinal.isDirectory() || existingFinal.isSymbolicLink()) throw new CacheValidationError('缓存目标路径为非法软链接，拒绝覆写');
      const brokenDir = path.join(modelsDir, `.broken.${key}.${randTag()}`);
      fs.renameSync(finalDir, brokenDir);
      try { fs.renameSync(tmpDir, finalDir); } catch (err) {
        if (!lstatSafe(finalDir) && lstatSafe(brokenDir)) { try { fs.renameSync(brokenDir, finalDir); } catch { /* ignore */ } }
        throw err;
      }
      if(knownTree(brokenDir,key))rmSafe(brokenDir);
    } else {
      try { fs.renameSync(tmpDir, finalDir); } catch (err) {
        const concurrent = await preserveIfValid();
        if (concurrent) return concurrent;
        throw err;
      }
    }
    upsertIndexRecord(root, marker, finalDir, now);
    return { written: true, preservedExisting: false, cacheKey: key, entryDir: finalDir, marker };
  } finally { if (lstatSafe(tmpDir)) rmSafe(tmpDir); }
}
export function inspectCacheVolume(cacheRoot: string, opts: ListCachedModelsOptions = {}): CacheVolumeSummary {
  const root = normalizeLocalRoot(cacheRoot);
  if (!root || !isCacheVolumeMounted(root)) return { cacheRoot: root ?? '', mounted: false, entries: [], totalBytes: 0, entryCount: 0, invalidCount: 0 };
  const indexMap = readIndexMapSafe(root);
  const keys = new Set<string>(Object.keys(indexMap));
  const modelsDir = path.join(root, CACHE_MODELS_DIRNAME);
  if (isRealDir(lstatSafe(modelsDir))) { try { for (const n of fs.readdirSync(modelsDir)) { if (isValidCacheKey(n)) keys.add(n); } } catch { /* ignore */ } }
  const entries: CachedModelDetail[] = [];
  let totalBytes = 0, entryCount = 0, invalidCount = 0, latestHit = 0;
  for (const key of keys) {
    const res = verifyCacheEntry(root, key, { verifySha256: opts.verifySha256 });
    const idxRec = indexMap[key];
    if (res.valid && res.marker) {
      const detail = buildCachedModelDetail(res.marker, res.entryDir, res.totalBytes, res.fileCount, idxRec);
      latestHit = Math.max(latestHit, detail.lastHitAt ?? 0); totalBytes += res.totalBytes; entryCount += 1; entries.push(detail);
    } else {
      invalidCount += 1;
      if (opts.includeInvalid) entries.push(buildInvalidCachedModelDetail(key, res.entryDir, res.reason ?? '缓存条目校验失败', idxRec));
    }
  }
  entries.sort((a, b) => (b.lastHitAt ?? b.updatedAt) - (a.lastHitAt ?? a.updatedAt) || a.key.localeCompare(b.key));
  return { cacheRoot: root, mounted: true, entries, totalBytes, entryCount, invalidCount, ...(latestHit > 0 ? { lastHitAt: latestHit } : {}) };
}

export const listCachedModels = (cacheRoot: string, opts: ListCachedModelsOptions = {}): CachedModelDetail[] =>
  inspectCacheVolume(cacheRoot, opts).entries;
export function evictCacheEntry(cacheRoot: string, key: string): boolean {
  const root = isValidCacheKey(key) ? normalizeLocalRoot(cacheRoot) : null;
  if (!root || !isCacheVolumeMounted(root)) return false;
  const modelsDir = path.join(root, CACHE_MODELS_DIRNAME);
  let removedDir = false;
  if (isRealDir(lstatSafe(modelsDir))) {
    const entryDir = path.join(modelsDir, key);
    const st = path.dirname(entryDir) === modelsDir ? lstatSafe(entryDir) : null;
    if (st) { if (st.isSymbolicLink()||!knownTree(entryDir,key)) return false; fs.rmSync(entryDir, { recursive: true, force: true }); removedDir = true; }
  }
  const indexMap = readIndexMapSafe(root);
  if (Object.prototype.hasOwnProperty.call(indexMap, key)) {
    delete indexMap[key];
    try { writeIndexMapAtomic(root, indexMap, Date.now()); } catch { /* ignore */ }
  }
  return removedDir;
}
export function touchCacheHit(cacheRoot: string, key: string, nowMs: number = Date.now()): boolean {
  const root = isValidCacheKey(key) && Number.isInteger(nowMs) && nowMs >= 0 ? normalizeLocalRoot(cacheRoot) : null;
  const verified = root && isCacheVolumeMounted(root) ? verifyCacheEntry(root, key, { verifySha256: false }) : null;
  if (!root || !verified?.valid || !verified.marker) return false;
  const nextHit = Math.max(verified.marker.lastHitAt ?? 0, readIndexMapSafe(root)[key]?.lastHitAt ?? 0, nowMs);
  const updatedMarker: CacheCompleteMarker = { ...verified.marker, lastHitAt: nextHit };
  const markerPath = path.join(verified.entryDir, CACHE_COMPLETE_FILENAME);
  if (!isRealFile(lstatSafe(markerPath))) return false;
  writeJsonFileAtomic(markerPath, updatedMarker);
  upsertIndexRecord(root, updatedMarker, verified.entryDir, nextHit);
  return true;
}
