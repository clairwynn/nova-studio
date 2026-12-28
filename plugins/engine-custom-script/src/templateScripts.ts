import { buildSubprocessTrainerScript, PYTHON_RESOLVER_BASH } from './templateRunner.js';

const DIFFUSERS_SETUP = `entry = (os.environ.get("STELAXIS_DIFFUSERS_SCRIPT") or os.environ.get("STELAXIS_TRAIN_ENTRYPOINT") or "").strip()
if not entry:
    print("[diffusers] ERROR: training entrypoint not configured (set STELAXIS_DIFFUSERS_SCRIPT or STELAXIS_TRAIN_ENTRYPOINT / extraConfig.diffusersScript)", file=sys.stderr, flush=True)
    sys.exit(2)
if not os.path.isfile(entry):
    print(f"[diffusers] ERROR: configured training entrypoint does not exist: {entry}", file=sys.stderr, flush=True)
    sys.exit(2)
try:
    import diffusers  # noqa: F401
except Exception as exc:
    print(f"[diffusers] ERROR: missing required dependency 'diffusers': {exc}", file=sys.stderr, flush=True)
    sys.exit(127)

launcher_bin = os.environ.get("STELAXIS_LAUNCHER_BIN", "").strip()
if launcher_bin:
    resolved_launcher = shutil.which(launcher_bin) or (launcher_bin if os.path.isfile(launcher_bin) else None)
    if not resolved_launcher:
        print(f"[diffusers] ERROR: configured launcher not found: {launcher_bin}", file=sys.stderr, flush=True)
        sys.exit(127)
    base_name = os.path.basename(resolved_launcher).lower()
    if base_name.startswith("python"):
        launch_prefix = [resolved_launcher]
    elif resolved_launcher.endswith(".py"):
        launch_prefix = [sys.executable, resolved_launcher, "launch"]
    else:
        launch_prefix = [resolved_launcher, "launch"]
else:
    launch_prefix = [sys.executable]

model_ref = (
    os.environ.get("STELAXIS_BASE_MODEL", "").strip()
    or (os.path.join(models_dir, "base") if models_dir else "black-forest-labs/FLUX.1-dev")
)
cmd = launch_prefix + [
    entry,
    "--pretrained_model_name_or_path", model_ref,
    "--instance_data_dir", dataset_dir,
    "--output_dir", str(output_dir),
    "--resolution", str(resolution),
    "--learning_rate", lr_raw,
    "--max_train_steps", str(steps),
    "--rank", str(rank),
    "--train_batch_size", str(batch_size),
    "--gradient_accumulation_steps", str(grad_accum),
    "--checkpointing_steps", str(save_every),
]
if trigger:
    cmd.extend(["--instance_prompt", trigger])
if resume_path:
    cmd.extend(["--resume_from_checkpoint", resume_path])`;

const KOHYA_SETUP = `sd_dir = os.environ.get("STELAXIS_SD_SCRIPTS_DIR", "").strip()
entry = (os.environ.get("STELAXIS_KOHYA_SCRIPT") or os.environ.get("STELAXIS_TRAIN_ENTRYPOINT") or "").strip()
if not entry and sd_dir:
    entry = os.path.join(sd_dir, "sdxl_train_network.py")
if not entry:
    default_entry = "/content/sd-scripts/sdxl_train_network.py"
    if os.path.isfile(default_entry):
        entry = default_entry
if not entry:
    print("[kohya] ERROR: training entrypoint not configured and /content/sd-scripts/sdxl_train_network.py not found (set STELAXIS_KOHYA_SCRIPT, STELAXIS_TRAIN_ENTRYPOINT, or STELAXIS_SD_SCRIPTS_DIR)", file=sys.stderr, flush=True)
    sys.exit(2)
if not os.path.isfile(entry):
    print(f"[kohya] ERROR: configured training entrypoint does not exist: {entry}", file=sys.stderr, flush=True)
    sys.exit(2)

launcher_bin = os.environ.get("STELAXIS_LAUNCHER_BIN", "").strip()
if launcher_bin:
    resolved_launcher = shutil.which(launcher_bin) or (launcher_bin if os.path.isfile(launcher_bin) else None)
    if not resolved_launcher:
        print(f"[kohya] ERROR: configured launcher not found: {launcher_bin}", file=sys.stderr, flush=True)
        sys.exit(127)
    base_name = os.path.basename(resolved_launcher).lower()
    if base_name.startswith("python"):
        launch_prefix = [resolved_launcher]
    elif resolved_launcher.endswith(".py"):
        launch_prefix = [sys.executable, resolved_launcher, "launch", "--num_cpu_threads_per_process=2"]
    else:
        launch_prefix = [resolved_launcher, "launch", "--num_cpu_threads_per_process=2"]
else:
    accel_bin = shutil.which("accelerate")
    if accel_bin:
        launch_prefix = [accel_bin, "launch", "--num_cpu_threads_per_process=2"]
    elif importlib.util.find_spec("accelerate") is not None and importlib.util.find_spec("accelerate.commands.launch") is not None:
        launch_prefix = [sys.executable, "-m", "accelerate.commands.launch", "--num_cpu_threads_per_process=2"]
    else:
        print("[kohya] ERROR: missing required dependency 'accelerate' (install accelerate or set STELAXIS_LAUNCHER_BIN)", file=sys.stderr, flush=True)
        sys.exit(127)

model_ref = (
    os.environ.get("STELAXIS_BASE_MODEL", "").strip()
    or (os.path.join(models_dir, "sdxl_base.safetensors") if models_dir else "stabilityai/stable-diffusion-xl-base-1.0")
)
cmd = launch_prefix + [
    entry,
    "--pretrained_model_name_or_path", model_ref,
    "--train_data_dir", dataset_dir,
    "--output_dir", str(output_dir),
    "--output_name", job_name,
    "--network_dim", str(rank),
    "--learning_rate", lr_raw,
    "--resolution", f"{resolution},{resolution}",
    "--max_train_steps", str(steps),
    "--train_batch_size", str(batch_size),
    "--gradient_accumulation_steps", str(grad_accum),
    "--save_every_n_steps", str(save_every),
]
if resume_path:
    cmd.extend(["--network_weights", resume_path])`;

export const DIFFUSERS_LAUNCH = buildSubprocessTrainerScript(
  'diffusers',
  'Diffusers LoRA wrapper: validates entrypoint & diffusers dependency, runs real subprocess, forwards SIGTERM, verifies template model weights',
  DIFFUSERS_SETUP,
  'diffusers',
);

export const KOHYA_LAUNCH = buildSubprocessTrainerScript(
  'kohya',
  'Kohya/sd-scripts wrapper: validates entrypoint & accelerate launcher, runs real subprocess, forwards SIGTERM, verifies template model weights',
  KOHYA_SETUP,
  'kohya',
);

export const PYTHON_DEBUG_LAUNCH = `# [SIMULATION / DEBUG ONLY] Telemetry protocol & graceful-stop dry-run example; isolated from $STELAXIS_OUTPUT_DIR, never writes formal weights or samples
set -euo pipefail
${PYTHON_RESOLVER_BASH}
exec "$PYTHON_BIN" - <<'PY'
import json, math, os, pathlib, signal, sys, tempfile, time

run_id = os.environ.get("STELAXIS_RUN_ID", "sim-debug")
raw_run_dir = os.environ.get("STELAXIS_RUN_DIR", "").strip()
run_dir = pathlib.Path(raw_run_dir) if raw_run_dir else (pathlib.Path(tempfile.gettempdir()) / "stelaxis-debug-sim")
raw_output_dir = os.environ.get("STELAXIS_OUTPUT_DIR", "").strip()
output_resolved = pathlib.Path(raw_output_dir).resolve() if raw_output_dir else None
debug_dir = pathlib.Path(os.environ.get("STELAXIS_DEBUG_DIR", "").strip() or str(run_dir / ".stelaxis-debug-sim"))
debug_resolved = debug_dir.resolve()
if output_resolved is not None and (debug_resolved == output_resolved or output_resolved in debug_resolved.parents):
    print(f"[simulation-debug] ERROR: debug_dir ({debug_resolved}) must be isolated from STELAXIS_OUTPUT_DIR ({output_resolved})", file=sys.stderr, flush=True)
    sys.exit(2)

debug_dir.mkdir(parents=True, exist_ok=True)
log_file = debug_dir / "simulation_telemetry.jsonl"
steps = max(1, int(os.environ.get("STELAXIS_STEPS", "20")))
try:
    lr = float(os.environ.get("STELAXIS_LR", "0.0001"))
except ValueError:
    lr = float("nan")
if not math.isfinite(lr) or lr < 0:
    print("[simulation-debug] ERROR: invalid STELAXIS_LR", file=sys.stderr, flush=True)
    sys.exit(2)
stop_file = os.environ.get("STELAXIS_GRACEFUL_STOP_FILE", "").strip()
term_marker = str(run_dir / ".stelaxis_term_requested")
models_dir = os.environ.get("STELAXIS_MODELS_DIR", "")
stop_requested = False

def on_stop(_signum, _frame):
    global stop_requested
    stop_requested = True

signal.signal(signal.SIGTERM, on_stop)
if hasattr(signal, "SIGINT"):
    signal.signal(signal.SIGINT, on_stop)

print(f"[simulation-debug][isSimulation=true] run={run_id} debug_dir={debug_resolved} models_dir={models_dir or '(not-set)'} (模拟调试示例，不写入正式产物目录)", flush=True)

with open(log_file, "a", encoding="utf-8") as fh:
    for step in range(1, steps + 1):
        if term_marker and os.path.exists(term_marker):
            sys.exit(143)
        if stop_requested or (stop_file and os.path.exists(stop_file)):
            stop_rec = {"simulation": True, "event": "graceful_stop", "step": step, "totalSteps": steps}
            fh.write(json.dumps(stop_rec) + "\\n")
            fh.flush()
            print(f"[simulation-debug][isSimulation=true] graceful stop received at step={step}; exiting 0 without formal artifacts", flush=True)
            sys.exit(0)
        payload = {
            "simulation": True,
            "step": step,
            "totalSteps": steps,
            "loss": round(1.0 / (step + 1), 6),
            "lr": lr,
            "speedText": "simulation",
        }
        line = json.dumps(payload)
        fh.write(line + "\\n")
        fh.flush()
        print("__STELAXIS_TELEMETRY__ " + line, flush=True)
        time.sleep(0.01)
PY`;
