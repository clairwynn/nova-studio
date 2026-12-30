import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip, gzipSync } from 'node:zlib';
import { isPackSourceFile } from '../packs/packCapabilities.js';
import { isSafeRelative } from '../packs/packSecurity.js';

const gzipAsync = promisify(gzip);
const PACKAGE_NAME = 'stelaxis_train';
const MAX_BYTES = 100 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 16;
const SKIP_DIRS = new Set(['__pycache__', 'tests', 'test', 'fixtures']);
const PRIVATE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:hf_|ghp_|sk-)[A-Za-z0-9_-]{15,}|\bBearer\s+[a-zA-Z0-9_./=-]{16,}/i;
const localData = /[a-z]:[\\/](?:Users|Documents and Settings)[\\/]|\/(?:home|Users)\/[^/]+\/(?:\.config|\.ssh|\.cache)\//i;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export interface RuntimePack {
  files: number;
  sha256: string;
  content: string;
  runtimePackSha256: string;
}
export interface ReviewedPackage {
  id: string;
  contents: ReadonlyMap<string, Buffer>;
}

interface StatEntry {
  file: string;
  name: string;
  size: number;
  stamp: string;
}

const bundleCache = new Map<string, RuntimePack>();

export function clearRuntimeBundleCache(): void {
  bundleCache.clear();
}

function getCached(key: string): RuntimePack | undefined {
  const hit = bundleCache.get(key);
  if (!hit) return undefined;
  bundleCache.delete(key);
  bundleCache.set(key, hit);
  return hit;
}

function setCached(key: string, pack: RuntimePack): void {
  bundleCache.delete(key);
  bundleCache.set(key, pack);
  if (bundleCache.size > MAX_CACHE_ENTRIES) {
    bundleCache.delete(bundleCache.keys().next().value!);
  }
}

function preparePack(pack: ReviewedPackage) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(pack.id)) throw new Error('模型包标识无效');
  if (!pack.contents.get('pack.json')?.length || !pack.contents.get('adapter.py')?.length) {
    throw new Error('模型包清单或入口缺失');
  }
  const identities: [string, string][] = [];
  const files: [string, Buffer][] = [];
  for (const [file, bytes] of pack.contents) {
    if (!isPackSourceFile(file) || file.split('/').includes('__pycache__')) continue;
    identities.push([file, sha(bytes)]);
    files.push([file, bytes]);
  }
  identities.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const runtimePackSha256 = sha(Buffer.from(JSON.stringify(identities)));
  return { files, runtimePackSha256 };
}

function collectBuilder() {
  const entries = new Map<string, { path: string; sha256: string; content: string }>();
  let total = 0;
  function add(name: string, bytes: Buffer) {
    total += bytes.length;
    if (total > MAX_BYTES || entries.size >= 2048) throw new Error('训练运行时超出传输上限');
    if (!isSafeRelative(name) || entries.has(name.toLowerCase())) throw new Error('运行时文件名无效或重复');
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (PRIVATE.test(content) || localData.test(content) || content.includes('\0')) throw new Error('运行时包含非公开内容');
    entries.set(name.toLowerCase(), { path: name, sha256: sha(bytes), content: bytes.toString('base64') });
  }
  return { entries, add, remaining: () => MAX_BYTES - total };
}

function finalizeEntries(
  entries: Map<string, { path: string; sha256: string; content: string }>,
  add: (name: string, bytes: Buffer) => void,
  packId: string,
  packFiles: [string, Buffer][],
): Buffer {
  for (const name of ['cli.py', 'trainer.py']) {
    if (!entries.get(PACKAGE_NAME + '/' + name)?.content) throw new Error('缺少训练运行时模块 ' + name);
  }
  for (const [file, bytes] of packFiles) {
    add(PACKAGE_NAME + '/model_packs/builtin/' + packId + '/' + file, bytes);
  }
  return Buffer.from(JSON.stringify([...entries.values()]));
}

function isRuntimeSource(name: string): boolean {
  return name.endsWith('.py') || name === 'pyproject.toml';
}

function statSignature(source: string, packId: string, runtimePackSha256: string, files: StatEntry[]): string {
  return sha(Buffer.from(JSON.stringify([
    path.resolve(source), packId, runtimePackSha256, files.map((f) => [f.name, f.stamp]),
  ])));
}

async function scanRuntimeAsync(source: string): Promise<StatEntry[]> {
  const files: StatEntry[] = [];
  let total = 0;
  async function walk(dir: string, rel: string): Promise<void> {
    const stat = await fs.promises.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.promises.realpath(dir)) !== path.resolve(dir)) {
      throw new Error('训练运行时目录不可用');
    }
    const items = (await fs.promises.readdir(dir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const file = path.join(dir, item.name);
      if (item.isSymbolicLink()) throw new Error('训练运行时含链接');
      if (item.name.startsWith('.') || SKIP_DIRS.has(item.name)) continue;
      const name = rel + '/' + item.name;
      if (name === PACKAGE_NAME + '/model_packs/builtin') continue;
      if (item.isDirectory()) {
        await walk(file, name);
      } else if (item.isFile() && isRuntimeSource(item.name)) {
        const meta = await fs.promises.lstat(file, { bigint: true });
        if (meta.isSymbolicLink() || !meta.isFile()) throw new Error('训练运行时含链接');
        const size = Number(meta.size);
        total += size;
        if (!Number.isSafeInteger(size) || total > MAX_BYTES) throw new Error('训练模块过大');
        files.push({
          file, name, size,
          stamp: `${meta.dev}:${meta.ino}:${meta.size}:${meta.mtimeNs}:${meta.ctimeNs}`,
        });
      }
    }
  }
  await walk(source, PACKAGE_NAME);
  return files;
}

function scanRuntimeSync(source: string): StatEntry[] {
  const files: StatEntry[] = [];
  let total = 0;
  function walk(dir: string, rel: string): void {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== path.resolve(dir)) {
      throw new Error('训练运行时目录不可用');
    }
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, item.name);
      if (item.isSymbolicLink()) throw new Error('训练运行时含链接');
      if (item.name.startsWith('.') || SKIP_DIRS.has(item.name)) continue;
      const name = rel + '/' + item.name;
      if (name === PACKAGE_NAME + '/model_packs/builtin') continue;
      if (item.isDirectory()) {
        walk(file, name);
      } else if (item.isFile() && isRuntimeSource(item.name)) {
        const meta = fs.lstatSync(file, { bigint: true });
        if (meta.isSymbolicLink() || !meta.isFile()) throw new Error('训练运行时含链接');
        const size = Number(meta.size);
        total += size;
        if (!Number.isSafeInteger(size) || total > MAX_BYTES) throw new Error('训练模块过大');
        files.push({
          file, name, size,
          stamp: `${meta.dev}:${meta.ino}:${meta.size}:${meta.mtimeNs}:${meta.ctimeNs}`,
        });
      }
    }
  }
  walk(source, PACKAGE_NAME);
  return files;
}

/** Async, (mtime, size)-cached runtime bundler for launch flows. */
export async function bundleRuntimeAsync(root: string, pack: ReviewedPackage): Promise<RuntimePack> {
  const source = path.join(root, 'runtime', PACKAGE_NAME);
  const { files: packFiles, runtimePackSha256 } = preparePack(pack);
  const scanned = await scanRuntimeAsync(source);
  const cacheKey = statSignature(source, pack.id, runtimePackSha256, scanned);
  const cached = getCached(cacheKey);
  if (cached) return cached;
  const { entries, add, remaining } = collectBuilder();
  for (const entry of scanned) {
    if (entry.size > remaining()) throw new Error('训练模块过大');
    add(entry.name, await fs.promises.readFile(entry.file));
  }
  const payload = finalizeEntries(entries, add, pack.id, packFiles);
  const buffer = await gzipAsync(payload);
  const result: RuntimePack = {
    files: entries.size, sha256: sha(buffer), runtimePackSha256, content: buffer.toString('base64'),
  };
  setCached(cacheKey, result);
  return result;
}

/** Synchronous compatibility entry for V2 buildJobFiles; shares the same (mtime, size) cache. */
export function bundleRuntime(root: string, pack: ReviewedPackage): RuntimePack {
  const source = path.join(root, 'runtime', PACKAGE_NAME);
  const { files: packFiles, runtimePackSha256 } = preparePack(pack);
  const scanned = scanRuntimeSync(source);
  const cacheKey = statSignature(source, pack.id, runtimePackSha256, scanned);
  const cached = getCached(cacheKey);
  if (cached) return cached;
  const { entries, add, remaining } = collectBuilder();
  for (const entry of scanned) {
    if (entry.size > remaining()) throw new Error('训练模块过大');
    add(entry.name, fs.readFileSync(entry.file));
  }
  const payload = finalizeEntries(entries, add, pack.id, packFiles);
  const buffer = gzipSync(payload);
  const result: RuntimePack = {
    files: entries.size, sha256: sha(buffer), runtimePackSha256, content: buffer.toString('base64'),
  };
  setCached(cacheKey, result);
  return result;
}

/** Runs on the target with Python's standard library. Never extract archive-supplied absolute paths. */
export const UNPACK_RUNTIME = String.raw`import base64, gzip, hashlib, io, json, os, shutil, sys, tempfile
from pathlib import Path, PurePosixPath
root = Path(sys.argv[1])
source = root / "runtime.pack"
if source.is_symlink() or not source.is_file() or source.stat().st_size > 200 * 1024**2:
    raise SystemExit("missing runtime bundle")
compressed = base64.b64decode(source.read_bytes(), validate=True)
if hashlib.sha256(compressed).hexdigest() != sys.argv[2]:
    raise SystemExit("runtime digest mismatch")
with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as gz:
    payload = gz.read(150 * 1024**2 + 1)
if len(payload) > 150 * 1024**2:
    raise SystemExit("runtime payload too large")
items = json.loads(payload)
target = root / "runtime"
if target.exists() or target.is_symlink():
    raise SystemExit("runtime directory already exists")
stage = Path(tempfile.mkdtemp(prefix=".runtime-", dir=root))
try:
    for item in items:
        name = PurePosixPath(item["path"])
        if (not name.parts or name.parts[0] != "stelaxis_train" or "\\" in str(name)
                or any(s.startswith(".") or ":" in s for s in name.parts)):
            raise ValueError("invalid module path")
        b = base64.b64decode(item["content"], validate=True)
        if hashlib.sha256(b).hexdigest() != item["sha256"]:
            raise ValueError("module digest mismatch")
        output = stage.joinpath(*name.parts)
        output.parent.mkdir(parents=True, exist_ok=True)
        with output.open("xb") as file:
            file.write(b)
            file.flush()
            os.fsync(file.fileno())
    os.rename(stage, target)
finally:
    if stage.exists():
        shutil.rmtree(stage)`;
