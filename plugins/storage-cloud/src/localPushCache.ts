import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Worker } from './transferQueue.js';
import { hashFile, pushVerified, remotePath } from './verifiedTransfer.js';

export const cacheProgram = String.raw`import base64,hashlib,json,os,sys,time,shutil,tempfile
from pathlib import Path
a=json.loads(base64.b64decode(sys.argv[1]))
key=a["key"]
base=Path(a["root"])/"models"
slot=base/key
dest=Path(a["dest"])
def safe(p):
    if not p.is_absolute() or p.resolve()!=p or any(x.is_symlink() for x in (p,*p.parents)):
        raise ValueError("invalid model path")
def valid(p):
    safe(p)
    if not p.is_file() or p.stat().st_nlink!=1 or p.stat().st_size!=a["bytes"]:return False
    h=hashlib.sha256()
    with p.open("rb") as f:
        for block in iter(lambda:f.read(4*1024**2),b""):h.update(block)
    return h.hexdigest()==a["sha256"]
safe(slot)
safe(dest)
if a["op"]=="probe":
    ok=False
    if slot.is_dir():
        stamp=slot/".complete.json"
        safe(stamp)
        if stamp.is_file() and stamp.stat().st_size<=65536:
            data=json.loads(stamp.read_text("utf-8"))
            ok=(data.get("version")==1 and data.get("cacheKey")==key and data.get("sha256")==a["sha256"]
                and data.get("bytes")==a["bytes"] and valid(slot/"weight"))
    if ok and not dest.exists():
        dest.parent.mkdir(parents=True,exist_ok=True)
        safe(dest.parent)
        with tempfile.TemporaryDirectory(prefix=".restore-",dir=dest.parent) as stage:
            fp=Path(stage)/"weight"
            shutil.copyfile(slot/"weight",fp)
            if not valid(fp): raise ValueError()
            os.link(fp,dest)
    if ok and not valid(dest):raise ValueError()
    print("STELAXIS_LOCAL_CACHE:"+("hit" if ok else "miss"))
else:
    if not valid(dest):raise ValueError("invalid upload")
    if not slot.exists():
        base.mkdir(parents=True,exist_ok=True)
        safe(base)
        with tempfile.TemporaryDirectory(prefix=".cache-",dir=base) as stage:
            folder=Path(stage)/"entry"
            folder.mkdir()
            fp=folder/"weight"
            shutil.copyfile(dest,fp)
            if not valid(fp): raise ValueError()
            now=int(time.time()*1000)
            marker=dict(version=1,mode="file",cacheKey=key,sha256=a["sha256"],bytes=a["bytes"],ts=now,updatedAt=now,
                sourceType="local_path",repoOrUrl="local",revision="",filename=a["name"],
                files=[dict(relPath="weight",bytes=a["bytes"],sha256=a["sha256"])])
            (folder/".complete.json").write_text(json.dumps(marker),"utf-8")
            if not slot.exists():os.rename(folder,slot)
    print("STELAXIS_LOCAL_CACHE:done")
`;

export const cacheKeyForUpload = (sha: string) =>
  createHash('sha256').update('stelaxis-local-v3:' + sha).digest('hex');

export async function cachedPush(io: Parameters<typeof pushVerified>[0], local: string, target: string,
  expected: string, root: string, progress: Parameters<Worker>[2]) {
  const source = await hashFile(local, io.signal);
  if (source.sha256 !== expected) throw new Error('缓存核对前本机模型已变化');
  const data = { ...source, root: remotePath(root), dest: remotePath(target),
    name: path.basename(local), key: cacheKeyForUpload(expected) };
  const command = async (op: 'probe' | 'store') => {
    io.signal?.throwIfAborted();
    const args = Buffer.from(JSON.stringify({ ...data, op })).toString('base64');
    const script = "python3 -I -B - " + args + " <<'STELAXIS_LOCAL_PY'\n" + cacheProgram + "\nSTELAXIS_LOCAL_PY\n";
    const result = await io.provider.exec(io.session, script, { signal: io.signal, timeoutMs: 1800000 });
    io.signal?.throwIfAborted();
    if (!result.ok || result.exitCode !== 0) return false;
    return result.stdout.trim().endsWith('STELAXIS_LOCAL_CACHE:hit');
  };
  progress({ stage: 'checking_cache', done: 0, total: source.bytes });
  if (await command('probe').catch(() => false)) {
    progress({ stage: 'verifying', done: source.bytes, total: source.bytes, cacheHit: true });
    return source;
  }
  io.signal?.throwIfAborted();
  const r = await pushVerified(io, local, target, expected);
  // A cache write is optional. The destination already passed independent readback.
  await command('store').catch(() => false);
  io.signal?.throwIfAborted();
  return r;
}
