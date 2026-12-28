export const PYTHON_RESOLVER_BASH = `PYTHON_BIN="\${STELAXIS_PYTHON_BIN:-}"
if [ -z "$PYTHON_BIN" ]; then
  if command -v python3 >/dev/null 2>&1 && python3 -c "import sys" >/dev/null 2>&1; then
    PYTHON_BIN="python3"
  elif command -v python >/dev/null 2>&1 && python -c "import sys" >/dev/null 2>&1; then
    PYTHON_BIN="python"
  else
    echo "[stelaxis] ERROR: python3/python executable not found" >&2
    exit 127
  fi
fi`;

export type TemplateArtifactProfile = 'kohya' | 'diffusers';

export function buildSubprocessTrainerScript(
  tag: string,
  headerComment: string,
  setupBlock: string,
  artifactProfile: TemplateArtifactProfile,
): string {
  return `# ${headerComment}
set -euo pipefail
${PYTHON_RESOLVER_BASH}
exec "$PYTHON_BIN" - <<'PY'
import importlib.util, json, math, os, pathlib, re, shutil, signal, subprocess, sys, time

tag = ${JSON.stringify(tag)}
artifact_profile = ${JSON.stringify(artifactProfile)}
run_dir = os.environ.get("STELAXIS_RUN_DIR", "")
job_name = os.environ.get("STELAXIS_JOB_NAME", f"{tag}_lora")
dataset_dir = os.environ.get("STELAXIS_DATASET_DIR", "/content/dataset")
output_dir = pathlib.Path(os.environ.get("STELAXIS_OUTPUT_DIR", "/content/output"))
models_dir = os.environ.get("STELAXIS_MODELS_DIR", "")
trigger = os.environ.get("STELAXIS_TRIGGER_WORD", "")
def pos_int(key, default_val, min_val=1):
    raw = os.environ.get(key, "").strip()
    try:
        return max(min_val, int(raw))
    except ValueError:
        return max(min_val, default_val)

steps = pos_int("STELAXIS_STEPS", 1000, 1)
lr_raw = os.environ.get("STELAXIS_LR", "0.0001").strip()
try:
    lr_val = float(lr_raw)
except ValueError:
    lr_val = float("nan")
if not math.isfinite(lr_val) or lr_val <= 0:
    print(f"[{tag}] ERROR: invalid STELAXIS_LR={lr_raw!r}", file=sys.stderr, flush=True)
    sys.exit(2)
rank = pos_int("STELAXIS_RANK", 16, 1)
resolution = pos_int("STELAXIS_RESOLUTION", 1024, 64)
batch_size = pos_int("STELAXIS_BATCH_SIZE", 1, 1)
grad_accum = pos_int("STELAXIS_GRAD_ACCUM", 1, 1)
save_every = pos_int("STELAXIS_SAVE_EVERY", 250, 1)
resume_path = os.environ.get("STELAXIS_RESUME_PATH", "").strip()
stop_file = os.environ.get("STELAXIS_GRACEFUL_STOP_FILE", "").strip()
term_marker = os.path.join(run_dir, ".stelaxis_term_requested") if run_dir else ""
grace_sec = min(300, pos_int("STELAXIS_STOP_GRACE_SEC", 60, 1))
ALLOWED_MODEL_EXTS = {".safetensors", ".ckpt", ".pt", ".bin"}
EXCLUDED_DIR_EXACT = {
    "logs", "log", "runs", "sample", "samples", "sample_images",
    "preview", "previews", "tmp", "temp", "cache",
}
EXCLUDED_DIR_RE = re.compile(
    r"(?:^|[._-])(?:state|states|optimizer|optimizers|optim|scheduler|schedulers"
    r"|rng|random_states?|scaler|grad_scaler|deepspeed|fsdp|tensorboard|tb_logs|__pycache__)(?:$|[._-])"
    r"|^(?:states?|optimizer|optim|scheduler|scaler|rng_states?|random_states?)\\d+$"
)
NON_MODEL_EXACT_STEMS = {
    "optimizer", "optim", "scheduler", "lr_scheduler", "scaler", "grad_scaler", "amp_scaler",
    "training_args", "train_args", "trainer_state", "training_state", "train_state",
    "accelerator_state", "accelerate_state", "state", "states",
    "rng_state", "rng_states", "random_state", "random_states",
    "prng_state", "prng_states", "dataloader_state", "sampler_state",
    "custom_checkpoint", "ema_state",
}
NON_MODEL_STEM_RE = re.compile(
    r"(?:^|[._-])(?:optimizer|optimizers|optim_states?|optimizer_states?"
    r"|scheduler|schedulers|lr_scheduler|random_states?\\d*|rng_states?\\d*|prng_states?\\d*"
    r"|scaler|grad_scaler|amp_scaler|training_args|train_args|trainer_state|training_state|train_state"
    r"|accelerator_state|accelerate_state|custom_checkpoint|model_states?"
    r"|checkpoint_states?|step_states?|epoch_states?|lr_states?|rank_states?|grad_states?|shard_states?|amp_states?"
    r"|zero_pp_rank\\d*|mp_rank\\d*|pp_rank\\d*|dp_rank\\d*"
    r"|fsdp|deepspeed|dataloader_state|sampler_state|ema_state)(?:$|[._-])"
    r"|^(?:optim|states?)[._-]?\\d+$"
)
TRAILING_STATE_STEM_RE = re.compile(r"(?:^|[._-])states?(?:[._-]?\\d+)?$")
CANONICAL_LORA_STEM_RE = re.compile(r"^(?:pytorch_lora_weights|adapter_model|diffusion_pytorch_model)(?:[._-].*)?$")
CANONICAL_MODEL_STEM_RE = re.compile(r"^(?:pytorch_lora_weights|adapter_model|diffusion_pytorch_model|pytorch_model)(?:[._-].*)?$")

def is_excluded_dir_name(name):
    low = name.lower()
    return low in EXCLUDED_DIR_EXACT or bool(EXCLUDED_DIR_RE.search(low))

def classify_model_artifact(fname, rel_dir_parts):
    p = pathlib.Path(fname)
    ext = p.suffix.lower()
    if ext not in ALLOWED_MODEL_EXTS:
        return 0
    stem = p.stem.lower()
    if not stem or stem in NON_MODEL_EXACT_STEMS or NON_MODEL_STEM_RE.search(stem):
        return 0
    if ext in (".pt", ".bin") and TRAILING_STATE_STEM_RE.search(stem):
        return 0
    depth = len(rel_dir_parts)
    is_canonical_lora = bool(CANONICAL_LORA_STEM_RE.match(stem))
    is_canonical_model = bool(CANONICAL_MODEL_STEM_RE.match(stem))
    if artifact_profile == "diffusers":
        if ext == ".safetensors":
            return (4 if depth == 0 else 3) if is_canonical_lora else (3 if depth == 0 else 2)
        if ext == ".bin":
            return 2 if is_canonical_lora else (1 if is_canonical_model else 0)
        return 1 if ext in (".pt", ".ckpt") and is_canonical_model else 0
    if ext == ".safetensors":
        return 3 if depth == 0 else 2
    if ext in (".ckpt", ".pt"):
        return 2 if depth == 0 else 1
    return 1 if ext == ".bin" and is_canonical_model else 0

def scan_artifacts(root):
    found = {}
    if not root.is_dir():
        return found
    try:
        root_resolved = root.resolve()
    except OSError:
        return found
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        cur_dir = pathlib.Path(dirpath)
        dirnames[:] = [
            d for d in dirnames
            if not d.startswith(".") and not is_excluded_dir_name(d) and not (cur_dir / d).is_symlink()
        ]
        try:
            rel_dir = cur_dir.relative_to(root)
        except ValueError:
            continue
        rel_dir_parts = () if rel_dir == pathlib.Path(".") else rel_dir.parts
        for fname in filenames:
            if fname.startswith("."):
                continue
            fp = cur_dir / fname
            if fp.is_symlink():
                continue
            tier = classify_model_artifact(fname, rel_dir_parts)
            if tier <= 0:
                continue
            try:
                if not fp.is_file():
                    continue
                resolved = fp.resolve(strict=True)
                resolved.relative_to(root_resolved)
                st = fp.stat()
                if st.st_size > 0:
                    found[resolved] = (st.st_mtime_ns, st.st_size, st.st_ino, tier, len(rel_dir_parts), fp)
            except (OSError, ValueError):
                pass
    return found

def format_reported_path(file_path):
    raw_out = os.environ.get("STELAXIS_OUTPUT_DIR", "")
    if raw_out.startswith("/"):
        try:
            rel = file_path.resolve().relative_to(output_dir.resolve()).as_posix()
            return raw_out.rstrip("/") + "/" + rel
        except Exception:
            pass
    return file_path.resolve().as_posix()

${setupBlock}

output_dir.mkdir(parents=True, exist_ok=True)
pre_artifacts = scan_artifacts(output_dir)

if stop_file and os.path.exists(stop_file):
    print(f"[{tag}] graceful stop marker already present before launch; exiting without starting training", file=sys.stderr, flush=True)
    sys.exit(0)

print(f"[{tag}] launching entry={entry} model={model_ref} steps={steps} output_dir={output_dir}", flush=True)
try:
    proc = subprocess.Popen(cmd)
except OSError as exc:
    print(f"[{tag}] ERROR: failed to launch training subprocess: {exc}", file=sys.stderr, flush=True)
    sys.exit(126)
stop_forwarded = False
stop_sig_sent = False
stop_detected_at = None
grace_deadline = None

def send_child_term(reason):
    global stop_forwarded, stop_sig_sent, grace_deadline
    if proc.poll() is not None:
        return
    stop_forwarded = True
    if grace_deadline is None:
        grace_deadline = time.monotonic() + grace_sec
    if not stop_sig_sent:
        stop_sig_sent = True
        print(f"[{tag}] forwarding SIGTERM to training subprocess pid={proc.pid} ({reason})", flush=True)
        try:
            if os.name == "posix":
                proc.send_signal(signal.SIGTERM)
            else:
                proc.terminate()
        except OSError:
            pass

def handle_signal(signum, _frame):
    send_child_term(f"signal={signum}")

signal.signal(signal.SIGTERM, handle_signal)
if hasattr(signal, "SIGINT"):
    signal.signal(signal.SIGINT, handle_signal)

while True:
    rc = proc.poll()
    if rc is not None:
        break
    if term_marker and os.path.exists(term_marker):
        try:
            os.remove(term_marker)
        except OSError:
            pass
        send_child_term("term_marker")
        try:
            proc.wait(timeout=min(grace_sec, 2))
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:
                pass
            proc.wait()
        sys.exit(143)
    if not stop_forwarded and stop_file and os.path.exists(stop_file):
        stop_forwarded = True
        stop_detected_at = time.monotonic()
        grace_deadline = stop_detected_at + grace_sec
        print(f"[{tag}] graceful stop file detected; awaiting training subprocess pid={proc.pid}", flush=True)
    if (
        stop_forwarded
        and not stop_sig_sent
        and os.name == "posix"
        and stop_detected_at is not None
        and time.monotonic() - stop_detected_at >= 0.3
    ):
        send_child_term("stop_file")
    if stop_forwarded and grace_deadline is not None and time.monotonic() >= grace_deadline:
        print(f"[{tag}] graceful stop timeout ({grace_sec}s); killing pid={proc.pid}", file=sys.stderr, flush=True)
        try:
            proc.kill()
        except OSError:
            pass
        rc = proc.wait()
        break
    time.sleep(0.05)

if rc != 0:
    exit_code = rc if rc > 0 else (128 + abs(rc))
    print(f"[{tag}] ERROR: training subprocess exited with code {exit_code}", file=sys.stderr, flush=True)
    sys.exit(exit_code)

post_artifacts = scan_artifacts(output_dir)
new_artifacts = [
    (tier, mtime_ns, -depth, resolved.as_posix(), path_obj)
    for resolved, (mtime_ns, size, ino, tier, depth, path_obj) in post_artifacts.items()
    if resolved not in pre_artifacts or pre_artifacts[resolved][:3] != (mtime_ns, size, ino)
]
if new_artifacts:
    new_artifacts.sort(key=lambda item: (item[0], item[1], item[2], item[3]))
    latest_ckpt = new_artifacts[-1][4]
    try:
        if latest_ckpt.is_file() and not latest_ckpt.is_symlink() and latest_ckpt.stat().st_size > 0:
            print(
                "__STELAXIS_TELEMETRY__ " + json.dumps({"checkpointPath": format_reported_path(latest_ckpt)}),
                flush=True,
            )
    except OSError:
        pass
else:
    print(f"[{tag}] subprocess exited 0 with no new non-empty model weight artifact in output_dir; omitting checkpointPath", flush=True)
sys.exit(0)
PY`;
}
