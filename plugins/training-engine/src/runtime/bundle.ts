import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { isSafeRelative } from '../packs/packSecurity.js';

const MAX_BYTES = 100 * 1024 * 1024;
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

/** Only ship text modules from the app's runtime and the exact bytes approved by the pack store. */
export function bundleRuntime(root: string, pack: ReviewedPackage): RuntimePack {
  const packageName = 'stelaxis_train';
  const source = path.join(root, 'runtime', packageName);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(pack.id)) throw new Error('模型包标识无效');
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
  function walk(dir: string, rel: string) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== path.resolve(dir)) {
      throw new Error('训练运行时目录不可用');
    }
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, item.name);
      if (item.isSymbolicLink()) throw new Error('训练运行时含链接');
      if (item.name.startsWith('.') || ['__pycache__', 'tests', 'test', 'fixtures'].includes(item.name)) continue;
      const name = rel + '/' + item.name;
      if (name === packageName + '/model_packs/builtin') continue;
      if (item.isDirectory()) walk(file, name);
      else if (item.isFile() && (item.name.endsWith('.py') || item.name === 'pyproject.toml')) {
        if (fs.statSync(file).size > MAX_BYTES - total) throw new Error('训练模块过大');
        add(name, fs.readFileSync(file));
      }
    }
  }
  walk(source, packageName);
  for (const name of ['cli.py', 'trainer.py']) {
    if (!entries.get(packageName + '/' + name)?.content) throw new Error('缺少训练运行时模块 ' + name);
  }
  if (!pack.contents.get('pack.json')?.length || !pack.contents.get('adapter.py')?.length) {
    throw new Error('模型包清单或入口缺失');
  }
  const identities: [string, string][] = [];
  for (const [file, bytes] of pack.contents) {
    if (!/\.(?:py|json|toml|ya?ml|txt|csv)$/i.test(file) || file.split('/').includes('__pycache__')) continue;
    identities.push([file, sha(bytes)]);
    add(packageName + '/model_packs/builtin/' + pack.id + '/' + file, bytes);
  }
  const buffer = gzipSync(Buffer.from(JSON.stringify([...entries.values()])));
  identities.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const runtimePackSha256 = sha(Buffer.from(JSON.stringify(identities)));
  return { files: entries.size, sha256: sha(buffer), runtimePackSha256, content: buffer.toString('base64') };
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
