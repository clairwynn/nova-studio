import fs from 'node:fs';
import path from 'node:path';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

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
  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED.test(cleaned)) {
    return '';
  }
  return cleaned;
}

export function resolveSafeChildPath(rootDir: string, name: string): string | null {
  if (!name || name.includes('\0')) return null;
  const root = path.resolve(rootDir);
  const full = path.resolve(root, name);
  const rootCmp = process.platform === 'win32' ? root.toLowerCase() : root;
  const fullCmp = process.platform === 'win32' ? full.toLowerCase() : full;
  if (!fullCmp.startsWith(rootCmp + path.sep)) return null;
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
  const rootCmp = process.platform === 'win32' ? root.toLowerCase() : root;
  const parentCmp = process.platform === 'win32' ? path.dirname(full).toLowerCase() : path.dirname(full);
  if (parentCmp !== rootCmp) return null;
  return full;
}

export function isPathContainedReal(rootDir: string, candidatePath: string): boolean {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realCandidate = fs.realpathSync(candidatePath);
    const rootCmp = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const candCmp = process.platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
    return candCmp.startsWith(rootCmp + path.sep);
  } catch {
    return false;
  }
}

export function isSameOrNested(a: string, b: string): boolean {
  const ra = path.resolve(a).toLowerCase();
  const rb = path.resolve(b).toLowerCase();
  return ra === rb || ra.startsWith(rb + path.sep) || rb.startsWith(ra + path.sep);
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
  const rootCmp = path.resolve(destRoot).toLowerCase();
  if (!full.toLowerCase().startsWith(rootCmp + path.sep)) {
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

export function scanDatasetStats(dirPath: string): { fileCount: number; imageCount: number; totalBytes: number } {
  let fileCount = 0;
  let imageCount = 0;
  let totalBytes = 0;
  const walk = (cur: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        fileCount++;
        const ext = path.extname(ent.name).toLowerCase();
        if (IMAGE_EXTS.has(ext)) imageCount++;
        try {
          totalBytes += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  };
  walk(dirPath, 0);
  return { fileCount, imageCount, totalBytes };
}

export function scanDatasetItems(dirPath: string): { filename: string; caption: string; size: number }[] {
  const items: { filename: string; caption: string; size: number }[] = [];
  const walk = (cur: string, relPrefix: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(cur, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!IMAGE_EXTS.has(ext)) continue;
        const capFile = path.join(cur, `${path.basename(ent.name, ext)}.txt`);
        const caption = fs.existsSync(capFile) ? fs.readFileSync(capFile, 'utf8') : '';
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          // ignore
        }
        items.push({ filename: rel, caption, size });
      }
    }
  };
  walk(dirPath, '', 0);
  return items.sort((a, b) => a.filename.localeCompare(b.filename));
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
