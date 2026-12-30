import path from 'node:path';
import { computeSessionKey, type TrainTelemetryEventV3, type VerifiedHandoff } from '@stelaxis/plugin-sdk';
import { stateList, verifyLocal } from './checkpoints.js';
import { record } from './compute.js';
import type { Watch } from './observe.js';

type Entry = { saved: VerifiedHandoff; remote: string; state?: string };
const ring = new WeakMap<Watch['ctrl'], Entry[]>();

// Never walk the output tree. Remove only the exact names corresponding to an independently verified copy.
export const retireProgram = String.raw`import base64,hashlib,json,os,re,sys
from pathlib import Path
payload=json.loads(base64.b64decode(sys.argv[1]))
root=Path(payload["root"])
if root.resolve()!=root or not root.is_dir():raise ValueError()
key=payload["name"]
match=re.fullmatch(r"[\w.-]+_step([1-9][0-9]*)_([0-9a-f]{14})\.safetensors",key)
if not match or int(match[1])!=payload["step"]:raise ValueError()
def check(p,expected):
    if not p.is_file() or p.is_symlink() or p.resolve()!=p or p.stat().st_nlink!=1:raise ValueError()
    h=hashlib.sha256()
    with p.open("rb") as stream:
        for b in iter(lambda:stream.read(4194304),b""):h.update(b)
    if h.hexdigest()!=expected:raise ValueError()
    return p.stat()
weight=root/key
state=root/"state"/("state_step_"+match[1]+"_"+match[2])
paths={weight:check(weight,payload["sha"])}
if weight.with_name(weight.stem+"_ema.safetensors").exists():raise ValueError()
if state.exists() or payload.get("state"):
    if not payload.get("state") or state.resolve()!=state or state.is_symlink():raise ValueError()
    if set(p.name for p in state.iterdir())!={"state.json","training.safetensors","state_manifest.json"}:raise ValueError()
    manifest=state/"state_manifest.json"
    paths[manifest]=check(manifest,payload["state"])
    if paths[manifest].st_size>65536:raise ValueError()
    doc=json.loads(manifest.read_text("utf-8"))
    if doc.get("reason")!="periodic" or doc.get("step")!=payload["step"]:raise ValueError()
    if doc["checkpoint"]!={"name":key,"sha256":payload["sha"]}:raise ValueError()
    for name in ("state.json","training.safetensors"):
        p=state/name
        paths[p]=check(p,doc["files"][name]["sha256"])
for p,before in paths.items():
    now=p.lstat()
    if not os.path.samestat(before,now) or before.st_size!=now.st_size or before.st_mtime_ns!=now.st_mtime_ns:raise ValueError()
for p in paths:p.unlink()
if payload.get("state"):state.rmdir()
control=root.parent/"control"
if control.is_dir() and control.resolve()==control:
    retired=control/"retired"
    retired.mkdir(mode=0o700,exist_ok=True)
    if retired.resolve()!=retired:raise ValueError()
    receipt=retired/(payload["sha"]+".json")
    tmp=receipt.with_suffix(".part")
    with tmp.open("x",encoding="utf-8") as out:
        json.dump({"name":key,"sha":payload["sha"],"state":payload.get("state")},out)
    os.replace(tmp,receipt)
print("STELAXIS_RETIRED")
`;

async function eligible(w: Watch, item: Entry) {
  const { saved, remote, state } = item;
  const { ctx, id, session, ctrl } = w;
  const signal = ctrl.abort.signal;
  if (!ctx.registry.listResourceRefs || !remote.startsWith(w.remote.remoteOutputDir + '/')) return false;
  const file = saved.weights;
  await verifyLocal(file.path, signal, file.sha256, file.size);
  if (saved.state) {
    const doc = await stateList(saved, signal);
    if (doc.reason !== 'periodic') return false;
    for (const [key, part] of Object.entries(doc.files)) {
      await verifyLocal(path.join(saved.state.path, key), signal, part.sha256, part.size);
    }
  }
  for (const ref of [remote, state, file.path, saved.state?.path]) {
    if (!ref) continue;
    for (const kind of ['checkpoint', 'artifact'] as const) {
      if ((await ctx.registry.listResourceRefs(kind, ref)).length) return false;
    }
  }
  const run = ctx.runs.getRun(id);
  return !signal.aborted && run?.status === 'running' && (run.metrics.verifiedHandoff?.step ?? 0) > saved.step &&
    run.remoteRunDir === w.remote.remoteRunDir && ctx.runs.getSessionLockOwner?.(computeSessionKey(session))?.ownerRunId === id;
}

export async function retireOld(w: Watch, event: TrainTelemetryEventV3, saved: VerifiedHandoff) {
  const { ctx, id, ctrl, session, provider } = w;
  const config = record(record(ctx.runs.getRun(id)?.config.extraConfig).stelaxisV3);
  const max = record(config.saving).maxSavesToKeep;
  if (config.outputFormat === 'diffusers' || record(record(config.saving).ema).enabled || !Number.isSafeInteger(max) || Number(max) <= 0 || w.script ||
      event.saveReason !== 'periodic' || !event.checkpointPath || event.status) return;
  const items = ring.get(ctrl) ?? [];
  if (items.some(i => i.remote === event.checkpointPath)) return;
  items.push({ saved, remote: event.checkpointPath, state: event.statePath });
  ring.set(ctrl, items);
  for (const old of items.slice(0, -Number(max))) {
    try {
      if (!await eligible(w, old)) continue;
      const data = { root: w.remote.remoteOutputDir, name: path.posix.basename(old.remote), step: old.saved.step,
        sha: old.saved.weights.sha256, state: old.saved.state?.manifestSha256 };
      const script = "python3 -I -B - " + Buffer.from(JSON.stringify(data)).toString('base64') +
        " <<'STELAXIS_KEEP'\n" + retireProgram + "\nSTELAXIS_KEEP\n";
      const r = await provider.exec(session, script, { timeoutMs: 300000, signal: ctrl.abort.signal });
      if (r.ok && r.exitCode === 0 && r.stdout.trim() === 'STELAXIS_RETIRED') items.splice(items.indexOf(old), 1);
    } catch { ctrl.abort.signal.throwIfAborted(); }
  }
}
