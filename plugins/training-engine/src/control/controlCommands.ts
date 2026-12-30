import { SCRIPT_GRACEFUL_MARKER } from '../scriptMode/gracefulStop.js';
import { randomUUID } from 'node:crypto';
import {
  MAX_TRAIN_TELEMETRY_BYTES, TrainControlCommandSchema,
  type RemoteTrainContext, type TrainControlCommand,
} from '@stelaxis/plugin-sdk';
import { PYTHON, checkedContext, shQuote } from '../runtime/security.js';

/** A successful write is a delivery receipt. It never implies a completed optimizer step or a confirmed pause. */
const submit = String.raw`import base64, hashlib, json, os, sys
from pathlib import Path

${SCRIPT_GRACEFUL_MARKER}
root, kind, body = Path(sys.argv[1]), sys.argv[2], base64.b64decode(sys.argv[3], validate=True)
command = json.loads(body)
if root.is_symlink() or not root.is_dir() or (root / "train.exit").exists():
    raise SystemExit("inactive run directory")
inbox = root / "control"
receipts = inbox / "submitted"
for folder in (inbox, receipts):
    folder.mkdir(exist_ok=True)
    if folder.is_symlink() or folder.resolve() != folder.absolute():
        raise SystemExit("invalid control directory")
lock = inbox / ".writer"
if lock.is_symlink():
    raise SystemExit("invalid writer lock")
with lock.open("a+b") as handle:
    if os.name == "nt":
        import msvcrt
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
    identity = hashlib.sha256(command["requestId"].encode()).hexdigest()
    receipt, done = receipts / identity, inbox / "processed" / (identity + ".json")
    expected = hashlib.sha256(kind.encode() + b":" + body).hexdigest()
    slot, tmp = inbox / (kind + ".json"), inbox / (kind + ".tmp")
    if any(p.is_symlink() for p in (receipt, done, slot, tmp)):
        raise SystemExit("invalid control entry")
    if receipt.exists() and receipt.read_text(encoding="ascii") != expected:
        raise SystemExit("requestId conflict")
    if receipt.exists() or done.exists():
        result = "duplicate"
    elif slot.exists():
        if slot.read_bytes() != body:
            raise SystemExit("pending control command")
        result = "duplicate"
    else:
        with tmp.open("xb") as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, slot)
        with receipt.open("x", encoding="ascii") as f:
            f.write(expected)
            f.flush()
            os.fsync(f.fileno())
        result = "queued"
    if kind == "graceful_stop":
        publish_script_graceful_marker(root, body)
    print("__STELAXIS_CONTROL__", json.dumps({"requestId": command["requestId"], "delivery": result}))`;

export function buildControlCommandScript(ctx: RemoteTrainContext, command: TrainControlCommand): string {
  const { kind, ...payload } = TrainControlCommandSchema.parse(command);
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.byteLength > MAX_TRAIN_TELEMETRY_BYTES) throw new Error('控制文件超过 64 KiB');
  const root = checkedContext(ctx).remoteRunDir;
  return [
    'set -euo pipefail', 'umask 077', PYTHON,
    '"$PY" -I - ' + [root, kind, body.toString('base64')].map(shQuote).join(' ') + " <<'STELAXIS_CONTROL'",
    submit, 'STELAXIS_CONTROL', '',
  ].join('\n');
}

export function controlExecutionOptions(command: TrainControlCommand) {
  return { ignoreCancel: command.kind === 'pause' || command.kind === 'graceful_stop', timeoutMs: 20_000 };
}

export function buildGracefulStopScript(ctx: RemoteTrainContext): string {
  return buildControlCommandScript(ctx, { kind: 'graceful_stop', requestId: randomUUID() });
}

export function buildSampleScript(ctx: RemoteTrainContext, prompt: string): string {
  return buildControlCommandScript(ctx, {
    kind: 'sample_now', requestId: randomUUID(), prompt, steps: ctx.sampling?.steps ?? 20,
    guidanceScale: ctx.sampling?.guidanceScale ?? 4, width: ctx.sampling?.width ?? 1024, height: ctx.sampling?.height ?? 1024,
  });
}
