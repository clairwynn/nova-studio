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
type Part = { dir: string; key: string; role: 'upload' | 'download'; refs: string[]; label: string };

export function partsFor(ctx: PluginContext, session: ComputeSession, jobs: Transfer[]) {
  const identity = sessionAnchor(session).identity;
  const candidates = new Map<string, Part>(), reserved = new Set<string>();
  for (const { plan, anchor, label, ...rest } of jobs) {
    if (anchor.identity !== identity || plan.kind === 'return') continue;
    const add = (dir: string, refs: string[]) => {
      if (!dir.startsWith('/content/') || /^\/content\/(drive|gdrive)(\/|$)/i.test(dir)) return;
      const key = hex(identity + ':partial:' + dir);
      if (held({ plan, anchor, label, ...rest })) reserved.add(key);
      else candidates.set(key, { dir, refs, key, role: plan.kind === 'upload' ? 'upload' : 'download', label });
    };
    try {
      if (plan.kind === 'upload') {
        if (plan.expected) add('/content/.stelaxis/transfers/' + hex(remotePath(plan.target) + '@' + plan.expected), [plan.local]);
      } else {
        const batch = planAssets({ session, assets: plan.assets, remoteTargetDir: plan.target, preferMirror: plan.preferMirror },
          readStorageSettings(ctx));
        for (const entry of batch.entries) {
          if (entry.plan.downloadMode !== 'file') continue;
          const asset = entry.plan.asset;
          const cache = computeModelCacheKey(asset);
          const dir = path.posix.dirname(remotePath(entry.finalPath));
          const key = hex(cache + (asset.sha256?.toLowerCase() || '') + entry.finalPath);
          add(dir + '/.stelaxis-parts-' + key, [...(plan.sourceIds ?? []), cache]);
        }
      }
    } catch {
      if (held({ plan, anchor, label, ...rest })) return [];
    }
  }
  return [...candidates.values()].filter(p => !reserved.has(p.key));
}

export const partProgram = String.raw`import json,base64,re,os,hashlib,sys
from pathlib import Path
payload=json.loads(base64.b64decode(sys.argv[1]))
result=[]
for part in payload:
    folder=Path(part["dir"])
    upload=part["role"]=="upload"
    prefix=r"[0-9a-f]{64}" if upload else r"\.stelaxis-parts-[0-9a-f]{64}"
    if not re.fullmatch(prefix,folder.name) or not folder.is_dir() or folder.resolve()!=folder or folder.is_symlink():continue
    allowed=r"[0-9]{1,9}" if upload else r"(?:[0-9]{1,9}\.part|identity)"
    entries=[]
    for child in sorted(folder.iterdir()):
        st=child.lstat()
        if not re.fullmatch(allowed,child.name) or not child.is_file() or child.is_symlink() or st.st_nlink!=1:
            entries=[]
            break
        entries.append((child.name,st.st_size,st.st_mtime_ns,st.st_ino))
    if not entries:continue
    signature=hashlib.sha256(json.dumps(entries).encode()).hexdigest()
    if part.get("remove"):
        if signature!=part["remove"]:continue
        for name,size,mtime,ino in entries:
            p=folder/name
            st=p.lstat()
            if (size,mtime,ino)!=(st.st_size,st.st_mtime_ns,st.st_ino) or p.is_symlink() or st.st_nlink!=1:raise ValueError()
            p.unlink()
        folder.rmdir()
    result.append(dict(key=part["key"],signature=signature,size=sum(e[1] for e in entries),updated=max(e[2] for e in entries)//1000000))
print("STELAXIS_PARTS:"+json.dumps(result,separators=(",",":")))
`;

const key = z.string().regex(/^[0-9a-f]{64}$/);
const rows = z.array(z.object({ key,signature:key,size:z.number().safe().nonnegative(),updated:z.number().safe().nonnegative() }));
async function inspect(provider: ComputeProvider, session: ComputeSession, batch: Part[], signal?: AbortSignal, remove?: string) {
  const data = Buffer.from(JSON.stringify(batch.map(({ dir, role, key }) => ({ dir, role, key, remove })))).toString('base64');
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
