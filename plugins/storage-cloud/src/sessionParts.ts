import { createHash } from 'node:crypto';
import path from 'node:path';
import type { CachedModelEntry, ComputeProvider, ComputeSession, PluginContext } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import { planAssets } from './cacheBridge.js';
import { computeModelCacheKey } from './cacheIndex.js';
import { held, sessionAnchor, type Transfer } from './transferQueue.js';
import { readStorageSettings } from './runtimeContext.js';
import { remotePath } from './verifiedTransfer.js';

const hex = (s: string) => createHash('sha256').update(s).digest('hex');
type Part = { dir: string; key: string; role: 'upload' | 'download'; shape:'upload'|'legacy'|'stable'|'failed'|'stage'; refs: string[]; label: string };

export function partsFor(ctx: PluginContext, session: ComputeSession, jobs: Transfer[]) {
  const identity = sessionAnchor(session).identity;
  const candidates = new Map<string, Part>(), reserved = new Set<string>();
  for (const { plan, anchor, label, ...rest } of jobs) {
    if (anchor.identity !== identity || plan.kind === 'return') continue;
    const add = (dir:string,refs:string[],shape:Part['shape']) => {
      if ((!dir.startsWith('/content/')&&!dir.startsWith('/root/.stelaxis/')) || /^\/content\/(drive|gdrive)(\/|$)/i.test(dir)) return;
      const key = hex(identity + ':partial:' + dir);
      if (held({ plan, anchor, label, ...rest })) reserved.add(key);
      else candidates.set(key, { dir, refs, key, role: plan.kind === 'upload' ? 'upload' : 'download', shape,label });
    };
    try {
      if (plan.kind === 'upload') {
        if (plan.expected) add('/content/.stelaxis/transfers/' + hex(remotePath(plan.target) + '@' + plan.expected), [plan.local],'upload');
      } else {
        const batch = planAssets({ session, assets: plan.assets, remoteTargetDir: plan.target, preferMirror: plan.preferMirror },
          readStorageSettings(ctx));
        for (const [index,entry] of batch.entries.entries()) {
          const asset=entry.plan.asset,cache=computeModelCacheKey(asset);
          const refs=[...(plan.sourceIds??[]),cache],target=remotePath(entry.finalPath);
          if(entry.plan.downloadMode==='repo'){
            add(target+'.stage.'+rest.id+'.'+index,refs,'stage');
          }else{
            const dir=path.posix.dirname(target),legacy=hex(cache+(asset.sha256?.toLowerCase()||'')+entry.finalPath);
            add(dir+'/.stelaxis-parts-'+legacy,refs,'legacy');
            add('/content/.stelaxis/parts/'+cache,refs,'stable');
            add(target+'.failed-'+rest.id+'.part',refs,'failed');
          }
        }
      }
    } catch {
      if (held({ plan, anchor, label, ...rest })) return [];
    }
  }
  return [...candidates.values()].filter(p => !reserved.has(p.key));
}

export const partProgram = String.raw`import json,base64,re,os,hashlib,sys,stat
from pathlib import Path
payload=json.loads(base64.b64decode(sys.argv[1]))
result=[]
patterns={
    "upload":r"[0-9a-f]{64}","stable":r"[0-9a-f]{64}","legacy":r"\.stelaxis-parts-[0-9a-f]{64}",
    "failed":r".+\.failed-[0-9a-f-]{36}\.part","stage":r".+\.stage\.[0-9a-f-]{36}\.\d{1,4}"
}
def inspect(p):
    info=p.lstat()
    if p.resolve()!=p or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) and info.st_nlink==1):
        raise ValueError("unexpected part type")
    return (info.st_mode,info.st_size,info.st_mtime_ns,info.st_dev,info.st_ino)
def snapshot(folder,shape):
    entries={folder:inspect(folder)}
    if shape=="failed":
        if not stat.S_ISREG(entries[folder][0]):raise ValueError()
        return entries
    if not folder.is_dir():raise ValueError()
    for p in sorted(folder.rglob("*") if shape=="stage" else folder.iterdir()):
        info=inspect(p)
        allowed=r"[0-9]{1,9}" if shape=="upload" else r"(?:[0-9]{1,9}\.part|identity|identity\.json|identity\.json\.next)"
        if shape!="stage" and (not re.fullmatch(allowed,p.name) or not stat.S_ISREG(info[0])):raise ValueError()
        entries[p]=info
        if len(entries)>10_000:raise ValueError()
    return entries
for part in payload:
    folder,shape=Path(part["dir"]),part["shape"]
    if not re.fullmatch(patterns[shape],folder.name):continue
    if shape=="stable" and folder.parent!=Path("/content/.stelaxis/parts"):continue
    lock=None
    try:
        if shape=="stable" and part.get("remove"):
            import fcntl
            fd=os.open(str(folder)+".lock",os.O_NOFOLLOW|os.O_RDWR)
            lock=os.fdopen(fd,"rb")
            info=os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1:continue
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        entries=snapshot(folder,shape)
        files=[info for info in entries.values() if stat.S_ISREG(info[0])]
        if not files:continue
        signature=hashlib.sha256(json.dumps([(str(p),info) for p,info in entries.items()]).encode()).hexdigest()
        if part.get("remove"):
            if signature!=part["remove"] or snapshot(folder,shape)!=entries:continue
            for p in sorted(entries,key=lambda node:len(node.parts),reverse=True):
                if stat.S_ISDIR(entries[p][0]):p.rmdir()
                else:
                    if inspect(p)!=entries[p]:raise ValueError()
                    p.unlink()
        result.append(dict(key=part["key"],signature=signature,size=sum(f[1] for f in files),updated=max(f[2] for f in files)//1000000))
    except (OSError,ValueError):continue
    finally:
        if lock:lock.close()
print("STELAXIS_PARTS:"+json.dumps(result,separators=(",",":")))
`;

const key = z.string().regex(/^[0-9a-f]{64}$/);
const rows = z.array(z.object({ key,signature:key,size:z.number().safe().nonnegative(),updated:z.number().safe().nonnegative() }));
async function inspect(provider: ComputeProvider, session: ComputeSession, batch: Part[], signal?: AbortSignal, remove?: string) {
  const data = Buffer.from(JSON.stringify(batch.map(({dir,shape,key})=>({dir,shape,key,remove})))).toString('base64');
  const r = await provider.exec(session, "python3 -I -B - " + data + " <<'STELAXIS_PARTS_PY'\n" + partProgram +
    "\nSTELAXIS_PARTS_PY", { signal, timeoutMs: 60000 });
  const line = r.stdout.split(/\r?\n/).findLast(s => s.startsWith('STELAXIS_PARTS:'));
  if (!r.ok || r.exitCode !== 0 || !line) throw new Error('未能核实传输分片');
  return rows.parse(JSON.parse(line.slice('STELAXIS_PARTS:'.length)));
}

export async function inspectParts(ctx: PluginContext, provider: ComputeProvider, session: ComputeSession,
  jobs: Transfer[], signal?: AbortSignal, removeKey?: string) {
  const out: CachedModelEntry[] = [];
  const list = partsFor(ctx, session, jobs);
  const unused = async (p: Part) => {
    if (!ctx.registry.listResourceRefs) return false;
    for (const r of p.refs) {
      const kinds = p.role === 'upload' ? ['artifact','checkpoint'] as const : ['model_source'] as const;
      for (const kind of kinds) if ((await ctx.registry.listResourceRefs(kind, r)).length) return false;
    }
    return true;
  };
  for (let i = 0; i < list.length; i += 32) {
    const batch = list.slice(i, i + 32);
    signal?.throwIfAborted();
    for (const row of await inspect(provider,session,batch,signal)) {
      const item = batch.find(p => p.key === row.key);
      const id = hex(row.key + row.signature);
      if (!item || (removeKey && id !== removeKey) || !await unused(item)) continue;
      if (removeKey && !(await inspect(provider,session,[item],signal,row.signature)).some(s => s.key === item.key)) return [];
      out.push({ key:id, repoOrUrl:'', sizeBytes:row.size, updatedAt:row.updated, location:'临时分片 · ' + item.label });
    }
  }
  return out;
}
