import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ARCHIVE_WEIGHT_EXTENSIONS: readonly string[] = [
  '.safetensors', '.ckpt', '.pt', '.pth', '.bin', '.gguf', '.ggml', '.onnx', '.onnx_data',
  '.sft', '.msgpack', '.h5', '.hdf5', '.pkl', '.pickle', '.pb', '.model', '.ot', '.npz', '.npy',
];
export const ARCHIVE_MANIFEST_FILENAME = '.archive-manifest.json';
export const STAGE_PREFIX = '.stelaxis-archive-stage-';
export const MAX_SCAN_DEPTH = 32;
export const CTRL_RE = /[\x00-\x1f\x7f]/;

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_TARGETS = new Set<ArchiveTargetKind>(['localOutputDir', 'comfyLoraDir', 'cloudDriveSubdir']);

export type ArchiveTargetKind = 'localOutputDir' | 'comfyLoraDir' | 'cloudDriveSubdir';
export type ArchiveFailureCode = 'conflict_preserved' | 'unconfigured' | 'invalid_target' | 'io_error' | 'verify_failed';
export interface ArchiveTargetFailure { target: ArchiveTargetKind; path?: string; code: ArchiveFailureCode; error: string; }
export interface ArchiveManifestFile { relPath: string; bytes: number; sha256: string; }
export interface ArchiveManifest {
  version: 1; runId: string; jobName: string; safeJobName: string; target: ArchiveTargetKind;
  archivedAt: number; fileCount: number; weightCount: number; totalBytes: number; files: ArchiveManifestFile[];
}
export interface ScannedFile extends ArchiveManifestFile { absPath: string; }
export interface ScannedSource { srcAbs: string; srcReal: string; files: ScannedFile[]; weightCount: number; totalBytes: number; }

export class TargetArchiveError extends Error {
  readonly code: ArchiveFailureCode;
  constructor(code: ArchiveFailureCode, message: string) {
    super(message);
    this.name = 'TargetArchiveError';
    this.code = code;
  }
}

export const lstatOrNull = async (p: string): Promise<fs.Stats | null> => {
  try { return await fs.promises.lstat(p); } catch (e) { if ((e as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null; throw e; }
};
export const rmSafe = async (p: string): Promise<void> => { try { await fs.promises.rm(p, { recursive: true, force: true }); } catch { /* ignore */ } };
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const normCompare = (p: string): string => {
  const r = path.resolve(p), t = r.length > 1 ? r.replace(/[\\/]+$/, '') : r;
  return process.platform === 'win32' ? t.toLowerCase() : t;
};
export const isPathWithin = (parent: string, child: string): boolean => {
  const rel = path.relative(normCompare(parent), normCompare(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
export const matchWeightExt = (name: string): string | undefined =>
  ARCHIVE_WEIGHT_EXTENSIONS.find((ext) => name.toLowerCase().endsWith(ext));
export const isCountedWeightName = (name: string): boolean => {
  const ext = matchWeightExt(name);
  return Boolean(ext && !name.startsWith('.') && name.length > ext.length);
};
export const sha256File = (filePath: string): Promise<string> => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256'), s = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  s.on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex').toLowerCase()));
});

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const conflict = (msg: string): TargetArchiveError => new TargetArchiveError('conflict_preserved', msg);

function validateManifestRelPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || CTRL_RE.test(raw) || raw.includes('\\')) return null;
  if (raw.startsWith('/') || raw.endsWith('/')) return null;
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.' || seg === '..' || seg === ARCHIVE_MANIFEST_FILENAME || seg.startsWith(STAGE_PREFIX)) return null;
  }
  return raw;
}

export function parseArchiveManifestStrict(rawBuf: Buffer): ArchiveManifest {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(rawBuf);
  } catch {
    throw conflict('目标目录的归档清单 .archive-manifest.json 包含非法 UTF-8 字节，已保留原目录拒绝覆盖');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw conflict('目标目录的归档清单 .archive-manifest.json JSON 损坏，已保留原目录拒绝覆盖');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw conflict('目标目录的归档清单 .archive-manifest.json 顶层结构非法，已保留原目录拒绝覆盖');
  }
  const rec = parsed as Record<string, unknown>;
  for (const k of ['version', 'runId', 'jobName', 'safeJobName', 'target', 'archivedAt', 'fileCount', 'weightCount', 'totalBytes', 'files']) {
    if (!hasOwn(rec, k)) throw conflict(`目标目录的归档清单缺少必填字段 ${k}，已保留原目录拒绝覆盖`);
  }
  const { version, runId, jobName, safeJobName, target, archivedAt, fileCount, weightCount, totalBytes, files } = rec;
  if (version !== 1) throw conflict('目标目录的归档清单版本不支持，已保留原目录拒绝覆盖');
  if (typeof runId !== 'string' || !runId || runId !== runId.trim() || CTRL_RE.test(runId)) {
    throw conflict('目标目录的归档清单 runId 缺失或非法，已保留原目录拒绝覆盖');
  }
  if (typeof jobName !== 'string') throw conflict('目标目录的归档清单 jobName 类型非法，已保留原目录拒绝覆盖');
  if (typeof safeJobName !== 'string' || !safeJobName || CTRL_RE.test(safeJobName)) {
    throw conflict('目标目录的归档清单 safeJobName 缺失或非法，已保留原目录拒绝覆盖');
  }
  if (typeof target !== 'string' || !VALID_TARGETS.has(target as ArchiveTargetKind)) {
    throw conflict('目标目录的归档清单 target 非法，已保留原目录拒绝覆盖');
  }
  if (typeof archivedAt !== 'number' || !Number.isInteger(archivedAt) || archivedAt < 0) {
    throw conflict('目标目录的归档清单 archivedAt 非法，已保留原目录拒绝覆盖');
  }
  if (
    typeof fileCount !== 'number' || !Number.isInteger(fileCount) || fileCount <= 0 ||
    typeof weightCount !== 'number' || !Number.isInteger(weightCount) || weightCount <= 0 ||
    typeof totalBytes !== 'number' || !Number.isInteger(totalBytes) || totalBytes <= 0 ||
    !Array.isArray(files) || files.length === 0
  ) {
    throw conflict('目标目录的归档清单聚合计数或文件列表非法，已保留原目录拒绝覆盖');
  }
  const parsedFiles: ArchiveManifestFile[] = [], seen = new Set<string>();
  let sumBytes = 0, countedWeights = 0;
  for (const item of files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw conflict('目标目录的归档清单包含非法文件项，已保留原目录拒绝覆盖');
    }
    const fRec = item as Record<string, unknown>;
    if (!hasOwn(fRec, 'relPath') || !hasOwn(fRec, 'bytes') || !hasOwn(fRec, 'sha256')) {
      throw conflict('目标目录的归档清单文件项缺少字段，已保留原目录拒绝覆盖');
    }
    const relPath = validateManifestRelPath(fRec.relPath);
    if (!relPath || seen.has(relPath)) throw conflict('目标目录的归档清单包含非法或重复路径，已保留原目录拒绝覆盖');
    if (typeof fRec.bytes !== 'number' || !Number.isInteger(fRec.bytes) || fRec.bytes < 0) {
      throw conflict(`目标目录的归档清单文件字节数非法（${relPath}），已保留原目录拒绝覆盖`);
    }
    if (typeof fRec.sha256 !== 'string' || !SHA256_HEX_RE.test(fRec.sha256)) {
      throw conflict(`目标目录的归档清单文件校验和非法（${relPath}），已保留原目录拒绝覆盖`);
    }
    const base = relPath.split('/').pop() ?? '';
    if (matchWeightExt(base) && fRec.bytes <= 0) {
      throw conflict(`目标目录的归档清单包含 0 字节权重项（${relPath}），已保留原目录拒绝覆盖`);
    }
    if (isCountedWeightName(base)) countedWeights += 1;
    seen.add(relPath);
    sumBytes += fRec.bytes;
    parsedFiles.push({ relPath, bytes: fRec.bytes, sha256: fRec.sha256 });
  }
  if (parsedFiles.length !== fileCount || countedWeights !== weightCount || sumBytes !== totalBytes) {
    throw conflict('目标目录的归档清单汇总统计与文件列表不一致，已保留原目录拒绝覆盖');
  }
  return {
    version: 1, runId, jobName, safeJobName, target: target as ArchiveTargetKind,
    archivedAt, fileCount, weightCount, totalBytes, files: parsedFiles,
  };
}

export interface VerifyExistingArchiveInput {
  finalDir: string; parentReal: string; expectedRunId: string; expectedJobName: string;
  expectedSafeJobName: string; expectedTarget: ArchiveTargetKind; src: ScannedSource;
}

export async function verifyExistingArchiveDir(opts: VerifyExistingArchiveInput): Promise<void> {
  const dirStat = await lstatOrNull(opts.finalDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw conflict('目标隔离位置已存在非目录对象或符号链接，已保留原对象拒绝覆盖');
  }
  let finalReal: string;
  try { finalReal = await fs.promises.realpath(opts.finalDir); } catch {
    throw conflict('无法解析已有目标目录真实路径，已保留原目录拒绝覆盖');
  }
  if (!isPathWithin(opts.parentReal, finalReal)) {
    throw conflict('已有目标目录路径越界，已保留原目录拒绝覆盖');
  }
  const manifestPath = path.join(opts.finalDir, ARCHIVE_MANIFEST_FILENAME);
  const mStat = await lstatOrNull(manifestPath);
  if (!mStat) throw conflict('目标目录已存在但缺少归档清单 .archive-manifest.json，已保留原目录拒绝覆盖或混入');
  if (mStat.isSymbolicLink() || !mStat.isFile()) {
    throw conflict('目标目录的归档清单 .archive-manifest.json 为软链接或非常规文件，已保留原目录拒绝覆盖');
  }
  let manifestReal: string;
  try { manifestReal = await fs.promises.realpath(manifestPath); } catch {
    throw conflict('无法解析目标目录归档清单真实路径，已保留原目录拒绝覆盖');
  }
  if (!isPathWithin(finalReal, manifestReal) || mStat.size <= 0 || mStat.size > MAX_MANIFEST_BYTES) {
    throw conflict('目标目录的归档清单路径越界或大小异常，已保留原目录拒绝覆盖');
  }
  let rawBuf: Buffer;
  try { rawBuf = await fs.promises.readFile(manifestPath); } catch (err) {
    throw conflict(`读取目标目录归档清单失败（${errMsg(err)}），已保留原目录拒绝覆盖`);
  }
  const existing = parseArchiveManifestStrict(rawBuf);
  if (existing.runId !== opts.expectedRunId) {
    throw conflict(`目标目录已归属其他任务（已有 runId=${existing.runId}，当前 runId=${opts.expectedRunId}），已保留原目录与清单`);
  }
  if (existing.jobName !== opts.expectedJobName) {
    throw conflict('目标目录的原始任务名与当前任务不一致（清洗后重名冲突），已保留原目录与清单');
  }
  if (existing.safeJobName !== opts.expectedSafeJobName || existing.target !== opts.expectedTarget) {
    throw conflict('目标目录的归档清单任务标识或目标类型不匹配，已保留原目录与清单');
  }
  if (
    existing.fileCount !== opts.src.files.length ||
    existing.weightCount !== opts.src.weightCount ||
    existing.totalBytes !== opts.src.totalBytes ||
    existing.files.length !== opts.src.files.length
  ) {
    throw conflict('目标目录已有清单的文件数量、权重数或总字节数与当前源产物不一致，已保留原目录拒绝覆盖或误跳');
  }
  const expectedMap = new Map<string, ArchiveManifestFile>();
  const expectedDirs = new Set<string>();
  for (const mf of existing.files) {
    expectedMap.set(mf.relPath, mf);
    const segs = mf.relPath.split('/');
    for (let i = 1; i < segs.length; i += 1) expectedDirs.add(segs.slice(0, i).join('/'));
  }
  for (const sf of opts.src.files) {
    const mf = expectedMap.get(sf.relPath);
    if (!mf || mf.bytes !== sf.bytes || mf.sha256 !== sf.sha256) {
      throw conflict(`目标目录已有清单与当前源产物不一致（${sf.relPath}），已保留原目录拒绝覆盖或误跳`);
    }
  }
  const seenFiles = new Set<string>();
  const walkDisk = async (curDir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH) throw conflict('目标目录层级过深，已保留原目录拒绝覆盖或误跳');
    let entries: fs.Dirent[];
    try { entries = (await fs.promises.readdir(curDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { throw conflict(`扫描目标目录失败（${errMsg(err)}），已保留原目录拒绝覆盖或误跳`); }
    for (const ent of entries) {
      if (depth === 0 && ent.name === ARCHIVE_MANIFEST_FILENAME) continue;
      const abs = path.join(curDir, ent.name), rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const st = await lstatOrNull(abs);
      if (!st || st.isSymbolicLink()) throw conflict(`目标目录包含符号链接或消失项（${rel}），已保留原目录拒绝覆盖或误跳`);
      let itemReal: string;
      try { itemReal = await fs.promises.realpath(abs); } catch { throw conflict(`无法解析目标目录项真实路径（${rel}），已保留原目录拒绝覆盖或误跳`); }
      if (!isPathWithin(finalReal, itemReal)) throw conflict(`目标目录项路径越界（${rel}），已保留原目录拒绝覆盖或误跳`);
      if (st.isDirectory()) {
        if (!expectedDirs.has(rel)) throw conflict(`目标目录存在清单外多余子目录（${rel}），已保留原目录拒绝覆盖或误跳`);
        await walkDisk(abs, rel, depth + 1);
        continue;
      }
      if (!st.isFile()) throw conflict(`目标目录包含非常规文件对象（${rel}），已保留原目录拒绝覆盖或误跳`);
      const exp = expectedMap.get(rel);
      if (!exp) throw conflict(`目标目录存在清单外多余文件（${rel}），已保留原目录拒绝覆盖或误跳`);
      if (st.size !== exp.bytes) throw conflict(`目标目录文件大小与清单不一致（${rel}），已保留原目录拒绝覆盖或误跳`);
      let actualSha: string;
      try { actualSha = await sha256File(abs); } catch (err) {
        throw conflict(`校验目标目录文件失败（${rel}：${errMsg(err)}），已保留原目录拒绝覆盖或误跳`);
      }
      const st2 = await lstatOrNull(abs);
      if (!st2 || st2.isSymbolicLink() || !st2.isFile() || st2.size !== exp.bytes || actualSha !== exp.sha256) {
        throw conflict(`目标目录文件内容或 SHA-256 与清单不一致（${rel}），已保留原目录拒绝覆盖或误跳`);
      }
      seenFiles.add(rel);
    }
  };
  await walkDisk(opts.finalDir, '', 0);
  if (seenFiles.size !== expectedMap.size) {
    const missing = Array.from(expectedMap.keys()).find((k) => !seenFiles.has(k)) ?? 'unknown';
    throw conflict(`目标目录缺失清单登记文件（${missing}），已保留原目录拒绝覆盖或误跳`);
  }
}
