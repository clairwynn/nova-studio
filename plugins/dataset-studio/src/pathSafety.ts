import fs from 'node:fs';
import path from 'node:path';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

export function normalizePathForCmp(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function withTrailingSep(p: string): string {
  return p.endsWith(path.sep) ? p : p + path.sep;
}

export function getImageMime(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.bmp':
      return 'image/bmp';
    default:
      return 'image/jpeg';
  }
}

export function pathExistsOrSymlink(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeDatasetName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\.+$/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 80);
  if (!cleaned || /^[._]/.test(cleaned) || WINDOWS_RESERVED.test(cleaned)) {
    return '';
  }
  return cleaned;
}

export function resolveSafeChildPath(rootDir: string, name: string): string | null {
  if (!name || name.includes('\0')) return null;
  const root = path.resolve(rootDir);
  const full = path.resolve(root, name);
  const rootCmp = withTrailingSep(normalizePathForCmp(root));
  const fullCmp = normalizePathForCmp(full);
  if (!fullCmp.startsWith(rootCmp)) return null;
  return full;
}

export function resolveSingleSegmentChild(rootDir: string, name: string): string | null {
  if (!name || name.includes('\0') || name.includes('/') || name.includes('\\')) return null;
  if (name === '.' || name === '..') return null;
  if (/[<>:"|?*\x00-\x1F]/.test(name)) return null;
  const trimmed = name.replace(/[. ]+$/g, '');
  if (!trimmed || WINDOWS_RESERVED.test(trimmed)) return null;
  const root = path.resolve(rootDir);
  const full = path.resolve(root, name);
  const rootCmp = normalizePathForCmp(root);
  const parentCmp = normalizePathForCmp(path.dirname(full));
  if (parentCmp !== rootCmp) return null;
  return full;
}

export function isPathContainedReal(rootDir: string, candidatePath: string, knownRealRoot?: string): boolean {
  try {
    const realRoot = knownRealRoot ?? fs.realpathSync.native(rootDir);
    const realCandidate = candidatePath === realRoot || rootDir === candidatePath ? realRoot : fs.realpathSync.native(candidatePath);
    const rootCmp = withTrailingSep(normalizePathForCmp(realRoot));
    const candCmp = normalizePathForCmp(realCandidate);
    return candCmp.startsWith(rootCmp);
  } catch {
    return false;
  }
}

export function isPathContainedOrEqualReal(rootDir: string, candidatePath: string, knownRealRoot?: string): boolean {
  try {
    const realRoot = knownRealRoot ?? fs.realpathSync.native(rootDir);
    const realCandidate = candidatePath === realRoot || rootDir === candidatePath ? realRoot : fs.realpathSync.native(candidatePath);
    const rootCmp = normalizePathForCmp(realRoot);
    const candCmp = normalizePathForCmp(realCandidate);
    return candCmp === rootCmp || candCmp.startsWith(withTrailingSep(rootCmp));
  } catch {
    return false;
  }
}

export function isSameOrNested(a: string, b: string): boolean {
  const ra = normalizePathForCmp(path.resolve(a));
  const rb = normalizePathForCmp(path.resolve(b));
  return ra === rb || ra.startsWith(withTrailingSep(rb)) || rb.startsWith(withTrailingSep(ra));
}

export function validateArchiveEntryPath(destRoot: string, rawName: string): string | null {
  if (!rawName || rawName.includes('\0')) {
    throw new Error(`检测到非法空字节路径：${rawName}`);
  }
  const norm = rawName.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) {
    throw new Error(`压缩包包含绝对路径，已拦截：${rawName}`);
  }
  const parts: string[] = [];
  for (const seg of norm.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new Error(`压缩包包含越权上级目录引用，已拦截：${rawName}`);
    }
    if (/[<>:"|?*\x00-\x1F]/.test(seg)) {
      throw new Error(`压缩包包含 Windows 非法字符，已拦截：${rawName}`);
    }
    const trimmed = seg.replace(/[. ]+$/g, '');
    if (!trimmed || WINDOWS_RESERVED.test(trimmed)) {
      throw new Error(`压缩包包含 Windows 保留文件名，已拦截：${rawName}`);
    }
    parts.push(trimmed);
  }
  if (parts.length === 0) return null;
  const full = path.resolve(destRoot, ...parts);
  const rootCmp = withTrailingSep(normalizePathForCmp(path.resolve(destRoot)));
  if (!normalizePathForCmp(full).startsWith(rootCmp)) {
    throw new Error(`压缩包条目越出目标目录：${rawName}`);
  }
  return full;
}

export function decodeZipEntryName(rawBuf: Buffer, isUtf8Flag: boolean): string {
  if (isUtf8Flag) return rawBuf.toString('utf8');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(rawBuf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(rawBuf);
    } catch {
      return rawBuf.toString('latin1');
    }
  }
}

export function safeDeleteDatasetDir(targetPath: string): 'unlinked' | 'deleted' {
  const lst = fs.lstatSync(targetPath);
  if (lst.isSymbolicLink()) {
    fs.unlinkSync(targetPath);
    return 'unlinked';
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
  return 'deleted';
}
