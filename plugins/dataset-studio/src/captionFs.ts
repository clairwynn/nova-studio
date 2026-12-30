import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isPathContainedOrEqualReal,
  normalizePathForCmp,
  resolveSingleSegmentChild,
  withTrailingSep,
} from './pathSafety.js';
export class UnsafeCaptionPathError extends Error {
  readonly unsafePaths: string[];

  constructor(message: string, unsafePaths: string | string[]) {
    super(message);
    this.name = 'UnsafeCaptionPathError';
    this.unsafePaths = Array.isArray(unsafePaths) ? unsafePaths : [unsafePaths];
  }
}
export interface CaptionReadFailure {
  filename?: string;
  capPath: string;
  code: string;
  message: string;
}
export class CaptionReadError extends Error {
  readonly code: string;
  readonly failures: CaptionReadFailure[];

  constructor(message: string, failures: CaptionReadFailure[]) {
    super(message);
    this.name = 'CaptionReadError';
    this.failures = failures;
    this.code = failures[0]?.code || 'CAPTION_READ_ERROR';
  }
}
export const MAX_CAPTION_BYTES=2*1024**2;
export const INVALID_UTF8_ERROR_CODE = 'INVALID_UTF8';
export const UNSAFE_SYMLINK_ERROR_CODE = 'UNSAFE_SYMLINK';
export type CaptionStatus = 'ok' | 'empty' | 'missing' | 'read_error';
export interface SafeCaptionReadErrorDetail {
  code: string;
  message: string;
}
export interface SafeCaptionReadResult {
  exists: boolean;
  fileExists?: boolean;
  content: string;
  rawBytes: Buffer | null;
  capPath: string | null;
  unsafeSymlink: boolean;
  readError?: SafeCaptionReadErrorDetail;
}
export function hashCaptionBytes(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
export function hashCaptionContent(content: string): string {
  return hashCaptionBytes(Buffer.from(content, 'utf8'));
}
function getErrCode(err: unknown): string {
  return err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
}
function formatErrMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
function checkRealContainment(
  datasetDir: string,
  targetPath: string,
  allowEqual: boolean,
  knownRealRoot?: string,
): { contained: boolean; targetMissing?: boolean; readError?: SafeCaptionReadErrorDetail } {
  let realRoot = knownRealRoot ?? '';
  if (!realRoot) {
    try { realRoot = fs.realpathSync.native(datasetDir); }
    catch (err) {
      const code = getErrCode(err);
      return { contained: false, readError: { code: code || 'REALPATH_ERROR', message: formatErrMessage(err) } };
    }
  }
  let realTarget: string;
  try {
    realTarget = targetPath === realRoot || datasetDir === targetPath ? realRoot : fs.realpathSync.native(targetPath);
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ENOENT') return { contained: false, targetMissing: true };
    return { contained: false, readError: { code: code || 'REALPATH_ERROR', message: formatErrMessage(err) } };
  }
  const rootCmp = normalizePathForCmp(realRoot);
  const targetCmp = normalizePathForCmp(realTarget);
  const contained = allowEqual
    ? targetCmp === rootCmp || targetCmp.startsWith(withTrailingSep(rootCmp))
    : targetCmp.startsWith(withTrailingSep(rootCmp));
  return { contained };
}
export function readCaptionFileAtPath(datasetDir: string, rawCapPath: string, rootVerified = false): SafeCaptionReadResult {
  const parentDir = path.dirname(rawCapPath);
  const capPath = resolveSingleSegmentChild(parentDir, path.basename(rawCapPath));
  if (!capPath) return { exists: false, content: '', rawBytes: null, capPath: null, unsafeSymlink: true };
  const sameAsVerifiedRoot = rootVerified && parentDir === datasetDir;
  const knownRoot = rootVerified ? datasetDir : undefined;

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(capPath);
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ENOENT') {
      if (!sameAsVerifiedRoot) {
        const parentCheck = checkRealContainment(datasetDir, parentDir, true, knownRoot);
        if (parentCheck.readError) {
          return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false, readError: parentCheck.readError };
        }
        if (!parentCheck.contained && !parentCheck.targetMissing) {
          return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: true };
        }
      }
      return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false };
    }
    return {
      exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false,
      readError: { code: code || 'STAT_ERROR', message: `检查标注文件 ${path.basename(capPath)} 状态失败（${code || 'STAT_ERROR'}）：${formatErrMessage(err)}` },
    };
  }
  if (lst.isSymbolicLink()) return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: true };
  if (lst.isDirectory()) {
    return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false, readError: { code: 'EISDIR', message: `标注目标 ${path.basename(capPath)} 为目录而非文件` } };
  }
  if (!lst.isFile()) {
    return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false, readError: { code: 'ENOTFILE', message: `标注目标 ${path.basename(capPath)} 不是普通文件` } };
  }
  if (!sameAsVerifiedRoot) {
    const realCheck = checkRealContainment(datasetDir, parentDir, true, knownRoot);
    if (realCheck.readError) return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false, readError: realCheck.readError };
    if (realCheck.targetMissing) return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false };
    if (!realCheck.contained) return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: true };
  }

  function tooLarge():SafeCaptionReadResult{
    return {exists:false,fileExists:true,content:'',rawBytes:null,capPath,unsafeSymlink:false,
      readError:{code:'CAPTION_TOO_LARGE',message:'标注文件超过 2 MiB，已锁定只读'}};
  }
  if(lst.size>MAX_CAPTION_BYTES)return tooLarge();
  let rawBytes: Buffer;
  try {
    const fd=fs.openSync(capPath,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
    try{
      const current=fs.fstatSync(fd);
      if(!current.isFile()||current.dev!==lst.dev||current.ino!==lst.ino)
        throw Object.assign(new Error('标注路径在读取期间变化'),{code:'CAPTION_CHANGED'});
      if(current.size>MAX_CAPTION_BYTES)return tooLarge();
      const buf=Buffer.allocUnsafe(Math.min(current.size+1,MAX_CAPTION_BYTES+1));
      let offset=0;
      while(offset<buf.length){
        const read=fs.readSync(fd,buf,offset,buf.length-offset,null);
        if(!read)break;
        offset+=read;
      }
      if(offset>MAX_CAPTION_BYTES)return tooLarge();
      if(offset!==current.size)throw Object.assign(new Error('标注长度在读取期间变化'),{code:'CAPTION_CHANGED'});
      rawBytes=buf.subarray(0,offset);
    }finally{fs.closeSync(fd);}
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ENOENT') {
      return { exists: false, content: '', rawBytes: null, capPath, unsafeSymlink: false };
    }
    return {
      exists: false,
      fileExists: true,
      content: '',
      rawBytes: null,
      capPath,
      unsafeSymlink: false,
      readError: { code: code || 'READ_ERROR', message: `读取标注文件 ${path.basename(capPath)} 失败（${code || 'READ_ERROR'}）：${formatErrMessage(err)}` },
    };
  }
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    return { exists: true, fileExists: true, content, rawBytes, capPath, unsafeSymlink: false };
  } catch {
    return {
      exists: false,
      fileExists: true,
      content: '',
      rawBytes,
      capPath,
      unsafeSymlink: false,
      readError: {
        code: INVALID_UTF8_ERROR_CODE,
        message: `标注文件 ${path.basename(capPath)} 不是有效的 UTF-8 编码，无法无损解码`,
      },
    };
  }
}
export function readSafeCaptionFile(datasetDir: string, imgFullPath: string): SafeCaptionReadResult {
  const ext = path.extname(imgFullPath);
  const capFileName = `${path.basename(imgFullPath, ext)}.txt`;
  const capPath = resolveSingleSegmentChild(path.dirname(imgFullPath), capFileName);
  if (!capPath) return { exists: false, content: '', rawBytes: null, capPath: null, unsafeSymlink: true };
  return readCaptionFileAtPath(datasetDir, capPath);
}
export function assertSafeCaptionTarget(datasetDir: string, capPath: string, rootVerified = false): void {
  const parentDir = path.dirname(capPath);
  if (!resolveSingleSegmentChild(parentDir, path.basename(capPath))) {
    throw new UnsafeCaptionPathError('非法标注文件名', capPath);
  }
  if (!(rootVerified && parentDir === datasetDir) &&
      !isPathContainedOrEqualReal(datasetDir, parentDir, rootVerified ? datasetDir : undefined)) {
    throw new UnsafeCaptionPathError('标注目录越出数据集根目录', capPath);
  }
  let lst: fs.Stats | null = null;
  try {
    lst = fs.lstatSync(capPath);
  } catch (err) {
    if (getErrCode(err) !== 'ENOENT') {
      throw new UnsafeCaptionPathError('无法校验标注目标路径', capPath);
    }
  }
  if (lst) {
    if (lst.isSymbolicLink()) {
      throw new UnsafeCaptionPathError('检测到符号链接标注文件，已拒绝写入', capPath);
    }
    if (!lst.isFile()) {
      throw new UnsafeCaptionPathError('标注目标越出数据集根目录或不是普通文件', capPath);
    }
  }
}
export function writeCaptionAtomically(datasetDir: string, capPath: string, content: string | Buffer): void {
  assertSafeCaptionTarget(datasetDir, capPath);
  const parentDir = path.dirname(capPath);
  const tmpName = `.stelaxis-cap-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(parentDir, tmpName);
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    assertSafeCaptionTarget(datasetDir, capPath);
    fs.renameSync(tmpPath, capPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure so original error is preserved
    }
    throw err;
  }
}
export function removeCaptionSafely(datasetDir: string, capPath: string): boolean {
  assertSafeCaptionTarget(datasetDir, capPath);
  try {
    const lst = fs.lstatSync(capPath);
    if (!lst.isSymbolicLink() && lst.isFile()) {
      fs.unlinkSync(capPath);
      return true;
    }
    return false;
  } catch (err) {
    if (getErrCode(err) === 'ENOENT') return false;
    throw err;
  }
}
