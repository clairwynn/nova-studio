import fs from 'node:fs';
import path from 'node:path';
import type { ModelPackMeta } from '@stelaxis/plugin-sdk';
import {capability,isPackSourceFile} from './packCapabilities.js';
import { parsePackManifest } from './manifest.js';
import {
  checkedText, MAX_MANIFEST_BYTES, MAX_PACK_BYTES, ORIGIN, PackError, PortablePaths, rejectPath, rejectSize, sha256,
} from './packSecurity.js';

export interface PackFile {
  path: string;
  size: number;
  sha256: string;
}

export interface CheckedFiles {
  meta: ModelPackMeta;
  files: PackFile[];
  contents: ReadonlyMap<string, Buffer>;
}

export function ensureDirectory(folder: string, create = false): void {
  const resolved = path.resolve(folder);
  const root = path.parse(resolved).root;
  let ancestor = root;
  for (const part of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    ancestor = path.join(ancestor, part);
    if (create && !fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
      try { fs.mkdirSync(ancestor, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const stats = fs.lstatSync(ancestor);
    if (stats.isSymbolicLink() || !stats.isDirectory()) rejectPath();
  }
}

function regularFile(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) rejectPath();
  return stat;
}

/** Limit reads by the original stat, even if a source grows or changes while importing. */
export function readPlainFile(file: string, limit = MAX_PACK_BYTES): Buffer {
  const initial = regularFile(file);
  const size = Number(initial.size);
  if (!Number.isSafeInteger(size) || size > limit) rejectSize();
  const handle = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const same = (stat: fs.BigIntStats) => initial.dev === stat.dev && initial.ino === stat.ino &&
      initial.size === stat.size && initial.mtimeNs === stat.mtimeNs && initial.ctimeNs === stat.ctimeNs;
    if (!same(fs.fstatSync(handle, { bigint: true }))) rejectPath();
    const result = Buffer.alloc(size);
    for (let n = 0; n < size;) {
      const read = fs.readSync(handle, result, n, size - n, n);
      if (!read) rejectPath();
      n += read;
    }
    if (!same(regularFile(file))) rejectPath();
    return result;
  } finally { fs.closeSync(handle); }
}

export function readPackDirectory(root: string, installed = false, skipPycache = false): Map<string, Buffer> {
  ensureDirectory(root);
  const paths = new PortablePaths();
  const result = new Map<string, Buffer>();
  function walk(relative: string): void {
    const folder = path.resolve(root, relative);
    const before = fs.lstatSync(folder, { bigint: true });
    if (before.isSymbolicLink() || !before.isDirectory()) rejectPath();
    for (const name of fs.readdirSync(folder)) {
      if (!relative && installed && name === ORIGIN) continue;
      if (skipPycache && name === '__pycache__') continue;
      const key = relative ? relative + '/' + name : name;
      const item = path.join(folder, name);
      const stat = fs.lstatSync(item);
      if (stat.isSymbolicLink()) rejectPath();
      if (stat.isDirectory()) {
        paths.add(key, true, 0);
        walk(key);
      } else {
        paths.add(key, false, stat.size);
        result.set(key, readPlainFile(item, stat.size));
      }
    }
    const after = fs.lstatSync(folder, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev || before.mtimeNs !== after.mtimeNs) rejectPath();
  }
  walk('');
  return result;
}

function verifySourceFile(file: string, bytes: Buffer): void {
  // A model pack ships source code and configuration, not a model binary, installer or precompiled extension.
  if (!isPackSourceFile(file)) {
    throw new PackError('PACK_FILE_TYPE', '模型包中含有不支持的文件类型');
  }
  const text = checkedText(bytes);
  if (text.includes('\0') || /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:hf_|ghp_|sk-)[a-zA-Z0-9_-]{15,}|\bBearer\s+[a-zA-Z0-9_./=-]{16,}/i.test(text)) {
    throw new PackError('PACK_CONTENT_INVALID', '模型包文件包含二进制数据或明文凭据');
  }
  if ((file === 'adapter.py' || file === 'README.md') && !text.trim()) {
    throw new PackError('PACK_INCOMPLETE', '模型包缺少有效的适配器或使用说明');
  }
}

export function verifyPackFiles(contents: ReadonlyMap<string, Buffer>): CheckedFiles {
  const manifest = contents.get('pack.json');
  if (!manifest || !contents.has('README.md')) throw new PackError('PACK_INCOMPLETE', '模型包必须包含 pack.json 和 README.md');
  if (manifest.length > MAX_MANIFEST_BYTES) throw new PackError('PACK_MANIFEST_INVALID', 'pack.json 超过 1 MiB');
  const files = [...contents.keys()].sort().map((file) => {
    const bytes = contents.get(file)!;
    verifySourceFile(file, bytes);
    return { path: file, size: bytes.length, sha256: sha256(bytes) };
  });
  const meta = parsePackManifest(manifest);
  const execution=capability(meta).execution;
  if(execution==='adapter'&&!contents.has('adapter.py'))throw new PackError('PACK_INCOMPLETE','适配器包缺少 adapter.py');
  if(execution==='declarative'&&[...contents.keys()].some(file=>file.toLowerCase().endsWith('.py')))
    throw new PackError('PACK_EXECUTION_LEVEL','声明式包请使用已注册加载器，不能附带 Python 源码');
  if(meta.templateFile&&!contents.has(meta.templateFile))throw new PackError('PACK_INCOMPLETE','声明的脚本模板文件不存在');
  for (const asset of meta.assets) {
    if (asset.sourceType === 'local_path' && !contents.has(asset.repoOrUrl)) {
      throw new PackError('PACK_ASSET_MISSING', '模型包缺少本地资源');
    }
  }
  return { meta, files, contents };
}

export function writeCheckedFiles(folder: string, contents: ReadonlyMap<string, Buffer>): void {
  for (const [name, bytes] of contents) {
    const dest = path.join(folder, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, bytes, { flag: 'wx', mode: 0o600 });
  }
}

/** Only remove an isolated sibling created or renamed by the store itself. */
export function removeScratch(root: string, scratch: string): void {
  ensureDirectory(root);
  const realRoot = fs.realpathSync.native(root);
  const realScratch = fs.realpathSync.native(scratch);
  if (path.dirname(realScratch) !== realRoot || fs.lstatSync(scratch).isSymbolicLink() ||
      !/^\.(?:pending|removed)-[\w-]+$/.test(path.basename(realScratch))) rejectPath();
  fs.rmSync(realScratch, { recursive: true, force: false, maxRetries: 3 });
}
