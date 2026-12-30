import { createHash } from 'node:crypto';
import type { RemoteFilePayload, RemoteTrainContext, TrainingLaunchBundle, TrainJobSpec } from '@stelaxis/plugin-sdk';
import { UNPACK_RUNTIME } from './bundle.js';
import { CHECK_ENV, environmentPlan, PREPARE_ENV, SELECT_ENV } from './environment.js';
import { buildJobFiles, buildJobFilesAsync, readJob, sha256, type RuntimeServices } from './jobFiles.js';
import { ENGINE_ID, PYTHON, asBase64, runId, shQuote } from './security.js';

const VERIFY_UPLOAD = String.raw`import base64, hashlib, json, sys
from pathlib import Path
root = Path(sys.argv[1])
if not root.is_dir() or root.is_symlink() or root.resolve() != root.absolute():
    raise SystemExit("invalid run directory")
for item in json.loads(base64.b64decode(sys.argv[2])):
    file = root / item["name"]
    if file.is_symlink() or not file.is_file() or file.stat().st_size != item["bytes"]:
        raise SystemExit("missing job file")
    if hashlib.sha256(file.read_bytes()).hexdigest() != item["digest"]:
        raise SystemExit("job file changed")
for name in ("control", "output", "models"):
    path = root / name
    if path.is_symlink():
        raise SystemExit("invalid run path")
    if sys.argv[3] == "install" or name == "models":
        path.mkdir(exist_ok=True)`;

function python(source: string, ...args: string[]) {
  return ['"$PY" -I - ' + args.map(shQuote).join(' ') + " <<'STELAXIS_PY'", source, 'STELAXIS_PY'].join('\n');
}
const header = (root: string) => ['#!/usr/bin/env bash', 'set -euo pipefail', 'umask 077', 'root=' + shQuote(root), PYTHON];

const CHECK_RUNTIME = String.raw`import base64, gzip, hashlib, json, sys
from pathlib import Path
root = Path(sys.argv[1])
base = root / "runtime"
if not base.is_dir() or base.is_symlink() or base.resolve() != base.absolute():
    raise SystemExit("invalid runtime directory")
archive = base64.b64decode((root / "runtime.pack").read_bytes(), validate=True)
if hashlib.sha256(archive).hexdigest() != sys.argv[2]:
    raise SystemExit("runtime bundle changed")
expected = {item["path"]: item["sha256"] for item in json.loads(gzip.decompress(archive))}
for file in base.rglob("*"):
    if file.is_symlink() or file.resolve() != file.absolute():
        raise SystemExit("linked runtime component")
    if file.is_dir():
        continue
    name = file.relative_to(base).as_posix()
    if name not in expected or not file.is_file() or hashlib.sha256(file.read_bytes()).hexdigest() != expected.pop(name):
        raise SystemExit("runtime files changed")
if expected:
    raise SystemExit("missing runtime component")`;

function prepare(spec: TrainJobSpec, ctx: RemoteTrainContext, services: RuntimeServices,
  phase: 'install' | 'run' | 'inspect' | 'smoke', prepared?:RemoteFilePayload[]) {
  const config = readJob(spec, ctx, services);
  const files = prepared ?? buildJobFiles(spec, ctx, services);
  if (config.mode === 'engine' && (phase === 'run' || phase === 'smoke') &&
      !files.some((f) => f.remotePath.endsWith('/provenance.json'))) throw new Error('尚未确认权重来源');
  const manifest = files.map(({ remotePath, content }) => ({
    name: remotePath.slice(ctx.remoteRunDir.length + 1), bytes: Buffer.byteLength(content), digest: sha256(content),
  }));
  let verify = python(VERIFY_UPLOAD, ctx.remoteRunDir, asBase64(manifest), phase);
  if (config.mode === 'engine' && phase !== 'install') {
    const content = files.find((f) => f.remotePath.endsWith('/runtime.pack'))!.content;
    const digest = createHash('sha256').update(Buffer.from(content, 'base64')).digest('hex');
    verify += '\n' + python(CHECK_RUNTIME, ctx.remoteRunDir, digest);
  }
  const steps: string[] = [];
  if (config.mode === 'engine') {
    const hw = spec.extraConfig.__stelaxisHardware;
    const {inspectionFamily}=services.packs.resolveForTrainingSync(config.modelPackId);
    const plan = asBase64(environmentPlan(config,hw,inspectionFamily));
    if (hw === 'CPU') steps.push("export CUDA_VISIBLE_DEVICES=''");
    if (spec.extraConfig.__stelaxisPrepareEnv === true) {
      if (phase === 'install') steps.push(python(PREPARE_ENV, ctx.remoteRunDir, plan));
      steps.push(SELECT_ENV);
    }
    steps.push(python(CHECK_ENV, ctx.remoteRunDir, plan, phase));
  }
  const check = steps.join('\n');
  return { config, files, verify, check };
}

export function buildInstallScript(ctx: RemoteTrainContext, spec: TrainJobSpec | undefined, services: RuntimeServices, prepared?:RemoteFilePayload[]): string {
  if (!spec) throw new Error('部署前需要任务配置');
  const { config, files, verify, check } = prepare(spec, ctx, services, 'install', prepared);
  const script = [...header(ctx.remoteRunDir), verify, '"$PY" -I -B "$root/_stelaxis_host.py" install'];
  if (config.mode === 'engine') {
    const bundle = files.find((f) => f.remotePath.endsWith('/runtime.pack'))!;
    const digest = createHash('sha256').update(Buffer.from(bundle.content, 'base64')).digest('hex');
    script.push(check, python(UNPACK_RUNTIME, ctx.remoteRunDir, digest));
  }
  return [...script, ''].join('\n');
}

export function buildLaunchScript(spec: TrainJobSpec, ctx: RemoteTrainContext, services: RuntimeServices, prepared?:RemoteFilePayload[]): string {
  const { verify, check } = prepare(spec, ctx, services, 'run', prepared);
  return [
    ...header(ctx.remoteRunDir),
    'finish() { code=$?; trap - EXIT; printf "%s\\n" "$code" > "$root/train.exit.tmp"; mv -f -- "$root/train.exit.tmp" "$root/train.exit"; exit "$code"; }',
    'trap finish EXIT', verify, check,
    '"$PY" -I -B "$root/_stelaxis_host.py" run &',
    'child=$!', 'trap \'kill -TERM "$child" 2>/dev/null || true\' TERM INT',
    'set +e', 'while true; do wait "$child"; rc=$?; if ! kill -0 "$child" 2>/dev/null; then break; fi; done',
    'exit "$rc"', '',
  ].join('\n');
}

export function buildProbeScript(
  spec: TrainJobSpec, ctx: RemoteTrainContext, services: RuntimeServices, kind: 'smoke' | 'inspect', prepared?:RemoteFilePayload[],
): string {
  const { config, verify, check } = prepare(spec, ctx, services, kind, prepared);
  if (config.mode !== 'engine') throw new Error('自定义脚本不能提供受控的单步训练凭证');
  const args = [kind, '--config', ctx.remoteRunDir + '/config.json', '--run-dir', ctx.remoteRunDir,
    '--assets', ctx.remoteRunDir + '/assets.json'];
  if (kind === 'smoke') {
    if (config.optimizer.type.includes('.')) args.push('--approved-optimizer', config.optimizer.type);
    const probe = runId.parse(spec.extraConfig.__stelaxisSmokeProbeId);
    args.push('--probe-id', probe, '--run-id', ctx.runId, '--engine-id', ENGINE_ID);
  }
  return [
    ...header(ctx.remoteRunDir), verify, check, 'unset PYTHONPATH PYTHONHOME', 'cd -- "$root/runtime"',
    '"$PY" -B -m stelaxis_train.cli ' + args.map(shQuote).join(' '), '',
  ].join('\n');
}

// The remote verifier checks each uploaded byte. Locally pin the exact spec,
// pack and approvals and reuse the same archive in every launch phase.
export async function buildLaunchBundle(
  spec:TrainJobSpec, ctx:RemoteTrainContext, services:RuntimeServices,
): Promise<TrainingLaunchBundle> {
  const readIdentity = () => {
    const cfg = readJob(spec,ctx,services);
    let pack = '', decision = '';
    if (cfg.mode === 'engine') {
      const snapshot = services.packs.resolveForTrainingSync(cfg.modelPackId);
      pack = snapshot.sha256;
      if (!services.reviews || typeof spec.extraConfig.stelaxisProofId !== 'string') throw new Error('尚未确认权重来源');
      decision = JSON.stringify(services.reviews.proof(spec.extraConfig.stelaxisProofId,cfg.modelPackId,pack));
    }
    return sha256(JSON.stringify([spec, ctx, cfg, pack, decision]));
  };
  const initial = readIdentity();
  const files = await buildJobFilesAsync(spec,ctx,services);
  const seal = () => sha256(JSON.stringify(files.map(f=>[f.remotePath,f.mode,sha256(f.content)])));
  const original = seal();
  const install = buildInstallScript(ctx,spec,services,files);
  const probe = spec.extraConfig.__stelaxisSmokeRequested === true
    ? buildProbeScript(spec,ctx,services,'smoke',files) : undefined;
  const start = buildLaunchScript(spec,ctx,services,files);
  const revalidate = () => {
    if (initial !== readIdentity() || original !== seal()) {
      throw new Error('训练参数、上传内容、模型包或授权已经改变，请重新检查后启动');
    }
  };
  return { files,install,...(probe ? {probe}:{}),start,revalidate };
}
