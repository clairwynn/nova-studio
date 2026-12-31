import { HOOK_PROCESS } from '../hooks/hookProcess.js';
import { SCRIPT_GRACEFUL_CLEANUP } from '../scriptMode/gracefulStop.js';
import { SCRIPT_TELEMETRY } from './scriptTelemetry.js';
import { HOOK_RUNNER } from '../hooks/hookRunner.js';
import { ARTIFACT_SCANNER } from '../scriptMode/artifactScanner.js';

const prelude = String.raw`import hashlib, json, math, os, re, shlex, shutil, signal, subprocess, sys, tempfile, threading, time
from pathlib import Path
root = Path(__file__).resolve().parent
settings = json.loads((root / "_host_config.json").read_bytes())
mode = settings["mode"]
prefix = "__STELAXIS_TELEMETRY__ "
output = root / "output"
worker = None
secret_values = set()
last_progress = {}
failed_post_ran = False

def digest(file):
    key = hashlib.sha256()
    with file.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            key.update(chunk)
    return key.hexdigest()

def forward(sig, frame):
    cancelled.set()
    if worker is not None and worker.poll() is None:
        signal_tree(worker)
`;

const execution = String.raw`def install():
    if settings.get("simulation"):
        return
    run_hook("pre_install")
    script = settings.get("installScript")
    if script:
        code, stdout, stderr, elapsed = capture_process(
            [bash_path(), "--noprofile", "--norc", "-eu", "-o", "pipefail", "-c", script],
            root, script_environment(), settings.get("installTimeoutSec", 1800), cancelled)
        for label, text in (("stdout", stdout), ("stderr", stderr)):
            for line in text.splitlines():
                log_line("[install] " + label + " " + visible_line(line), sys.stderr if label == "stderr" else sys.stdout)
        log_line("[install] exit=" + str(code) + " elapsedMs=" + str(elapsed), sys.stderr if code else sys.stdout)
        if code:
            raise RuntimeError("install script failed")

def script_environment():
    environment = clean_environment()
    values = settings["env"]
    memo = {}
    secret_name = re.compile(r"(?:KEY|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|AUTH)", re.I)
    for key, value in os.environ.items():
        if secret_name.search(key) and len(value) >= 4:
            secret_values.add(value)
    reference = re.compile(r"(?<![$\\])\$(?:\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))")
    def resolve(key, stack):
        if key in memo:
            return memo[key]
        if key in stack or len(stack) >= 32:
            raise RuntimeError("environment reference cycle")
        if key not in values:
            if key not in os.environ:
                raise RuntimeError("environment reference unavailable")
            return os.environ[key]
        raw = values[key]
        if raw == "__REDACTED__":
            raise RuntimeError("environment reference unavailable")
        memo[key] = raw if key.startswith("STELAXIS_") else reference.sub(
            lambda part: resolve(part.group(1) or part.group(2), stack | {key}), raw)
        if secret_name.search(key) and len(memo[key]) >= 4:
            secret_values.add(memo[key])
        return memo[key]
    environment.update({key: resolve(key, set()) for key in values})
    return environment

def check_state(event, created):
    reference = event.get("statePath")
    if not isinstance(reference,str):
        raise RuntimeError("no complete state")
    folder = Path(reference)
    if os.name=="nt" and reference.startswith("/output/"):
        folder = root / reference[1:]
    if (folder.parent != output/"state" or folder.resolve()!=folder.absolute() or folder.is_symlink() or
            {f.name for f in folder.iterdir()}!={"state_manifest.json","training.safetensors","state.json"}):
        raise RuntimeError("unexpected state path")
    manifest = folder/"state_manifest.json"
    if manifest.is_symlink() or manifest.stat().st_size>65536 or digest(manifest)!=event.get("stateManifestSha256"):
        raise RuntimeError("state digest mismatch")
    data = json.loads(manifest.read_bytes())
    checkpoint = data.get("checkpoint",{})
    if (data.get("schemaVersion")!=3 or data.get("step")!=event["step"] or
            checkpoint.get("sha256")!=event["checkpointSha256"] or
            checkpoint.get("name")!=Path(event["checkpointPath"]).name):
        raise RuntimeError("state is not bound to checkpoint")
    for name in ("training.safetensors","state.json"):
        item = folder/name
        if (not item.is_file() or item.is_symlink() or data["files"].get(name)!=
                {"size":item.stat().st_size,"sha256":digest(item)}):
            raise RuntimeError("incomplete state")

def report_failure():
    global failed_post_ran
    if failed_post_ran or cancelled.is_set() or settings.get("simulation"):
        return
    failed_post_ran = True
    run_hook("post_train", last_progress.get("step", 0),
             {**last_progress, "status":"failed", "artifacts":[]})

def invoke():
    global worker
    if settings.get("simulation"):
        folder = root / ".stelaxis-debug-sim"
        folder.mkdir(exist_ok=True)
        if folder.is_symlink():
            raise RuntimeError("invalid debug path")
        (folder / "environment.json").write_text(json.dumps({"python": sys.version.split()[0]}), encoding="utf-8")
        log_line("__STELAXIS_DEBUG__ simulation only")
        return 86
    previous = artifact_scan(output, snapshot=True)
    step, confirmed, seen, metrics = 0, None, set(), last_progress
    stopped = None
    if cancelled.is_set():
        return 130
    run_hook("pre_train")
    if cancelled.is_set():
        return 130
    if mode == "engine":
        directory = root / "runtime"
        if not (root / "provenance.json").is_file():
            raise RuntimeError("missing provenance")
        command = [sys.executable, "-B", "-m", "stelaxis_train.cli", "run", "--config", str(root / "config.json"),
                   "--run-dir", str(root), "--assets", str(root / "assets.json")]
        if settings.get("approvedOptimizer"):
            command.extend(["--approved-optimizer", settings["approvedOptimizer"]])
        environment = clean_environment()
        expressions = (None, None)
    else:
        directory = root
        environment = script_environment()
        expressions = text_log_regex()
        args = settings["extraArgs"]
        command = [bash_path(), "--noprofile", "--norc", "-eu", "-o", "pipefail", "-c",
                   settings["launchCommand"] + (" " + shlex.join(args) if args else "")]
    worker = subprocess.Popen(command, cwd=directory, env=environment, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **process_group())
    hooks = StepHooks(lambda: terminate(worker, 5))

    def published(event, field, stage):
        path = safe_output_path(event.get(field))
        if path is None:
            return
        if stage == "on_save":
            if not any(hook["stage"] == "on_save" for hook in settings["hooks"]) and mode == "engine":
                return
            identity = verified_weight(path, previous) if mode == "script" else event.get("checkpointSha256")
            if not identity:
                return
        else:
            if path.suffix.lower() not in (".png", ".jpg", ".jpeg", ".webp"):
                return
            identity = path.stat().st_mtime_ns
        key = (stage, path, identity)
        if key not in seen:
            seen.add(key)
            data = {**metrics, "artifact": output_label(path)}
            if stage == "on_save":
                data["checkpointSha256"] = identity
                if mode == "engine":
                    for name in ("statePath", "emaPath"):
                        safe = safe_output_path(event.get(name)) if name == "emaPath" else event.get(name)
                        if safe and (name != "statePath" or isinstance(safe, str) and (
                                safe.startswith("/output/state/") or safe.startswith(str(output / "state") + os.sep))):
                            data[name] = str(safe)
            run_hook(stage, step, data)
            if mode == "script" and stage == "on_save":
                if path.resolve() != path.absolute() or not path.is_file() or digest(path) != identity:
                    raise RuntimeError("published checkpoint changed")
                emit_event({"step":step, "checkpointPath":output_label(path), "checkpointSha256":identity,
                            "checkpointBytes":path.stat().st_size})
            elif mode == "script" and stage == "on_sample":
                emit_event({"step":step, "samplePath":output_label(path)})

    try:
        for line, clipped in worker_lines(worker.stdout):
            if hooks.failed or cancelled.is_set():
                break
            event = read_event(line.lstrip()) if not clipped else {}
            if mode == "script":
                source = event
                if source.get("status") == "stopped":
                    stopped = acknowledged_script_stop(root,source) or stopped
                event = {k:v for k,v in source.items() if k in ("step","totalSteps","loss","lossIssue","validationLoss",
                    "lr","lrMap","speedText","vramUsedGb","gpuUtilPct","etaSec","gradNorm","layerHealth","oomDetected","epoch")}
                if not source:
                    event = script_progress(line, expressions)
                    log_line(visible_line("[script] " + line if line.lstrip().startswith(prefix) else line))
                if event:
                    emit_event(event)
                event.update({key:source[key] for key in ("checkpointPath","samplePath") if key in source})
            else:
                log_line(visible_line(line))
            for key in ("loss", "lr", "gradNorm", "vramUsedGb", "epoch"):
                if key in event:
                    metrics[key] = event[key]
            if type(event.get("step")) is int and event["step"] > step:
                step = event["step"]
                metrics["step"] = step
                hooks.offer(step, metrics)
            for field, stage in (("checkpointPath", "on_save"), ("samplePath", "on_sample")):
                published(event, field, stage)
            if mode == "engine" and "status" in event:
                confirmed = event
        rc = terminate(worker, 5) if cancelled.is_set() or hooks.failed else worker.wait()
    except BaseException:
        terminate(worker, 5)
        hooks.close(False)
        raise
    hooks.close(rc in (0, 75) and not cancelled.is_set())
    if cancelled.is_set():
        return 130
    if rc not in (0, 75):
        report_failure()
        return rc if rc > 0 else 128 - rc
    created = new_weights(output, previous)
    if not created:
        emit_event({"status":"failed", "error":"SCRIPT_OUTPUT_EMPTY"})
        report_failure()
        return 1
    if mode == "engine":
        statuses = ("paused",) if rc == 75 else ("completed", "stopped")
        if not confirmed or confirmed.get("status") not in statuses or not step or confirmed.get("step") != step:
            raise RuntimeError("missing training completion evidence")
        if not any(file.name == Path(confirmed.get("checkpointPath", "")).name and digest(file) == confirmed.get("checkpointSha256")
                   for file in created):
            raise RuntimeError("checkpoint was not verified")
        if rc == 75 or confirmed.get("statePath") or confirmed.get("status") == "stopped":
            check_state(confirmed, created)
    else:
        if rc == 75:
            raise RuntimeError("script pause cannot be verified")
        for item in created:
            published({"checkpointPath": output_label(item)}, "checkpointPath", "on_save")
    before = {file:digest(file) for file in created}
    status = confirmed["status"] if confirmed is not None else ("stopped" if stopped else "completed")
    post = {**metrics, "status":status, "artifacts":[{"path":output_label(file), "sha256":sha} for file, sha in before.items()]}
    if confirmed:
        post.update({k:confirmed[k] for k in ("statePath","checkpointSha256","emaPath") if k in confirmed})
    run_hook("post_train", step, post)
    for file, sha in before.items():
        if file.is_symlink() or not file.is_file() or file.resolve() != file.absolute() or digest(file) != sha:
            raise RuntimeError("published checkpoint changed")
    if mode == "script" and stopped:
        final = created[-1]
        emit_event({"status":"stopped","requestId":stopped,"step":step,"checkpointPath":output_label(final),
                    "checkpointSha256":before[final],"checkpointBytes":final.stat().st_size,
                    "controlAck":{"kind":"graceful_stop","status":"applied","requestId":stopped}})
    return rc

try:
    signal.signal(signal.SIGTERM, forward)
    signal.signal(signal.SIGINT, forward)
    if sys.argv[1] == "install":
        install()
    elif sys.argv[1] == "run":
        try:
            raise SystemExit(invoke())
        finally:
            if mode == "script" and not settings.get("simulation"):
                clear_script_graceful_marker(root)
    else:
        raise SystemExit(2)
except Exception as exc:
    if sys.argv[1] == "run":
        try:
            report_failure()
        except Exception:
            log_line("[hook] post_train failure hook also failed", sys.stderr)
    import traceback
    for frame in traceback.extract_tb(exc.__traceback__)[-6:]:
        log_line("[trace] " + frame.name + ":" + str(frame.lineno), sys.stderr)
    summary = visible_line(str(exc).replace("\n", " ").replace("\r", " "))[:240]
    log_line("[failure] " + type(exc).__name__ + " " + summary, sys.stderr)
    emit_event({"status": "failed", "error": type(exc).__name__})
    raise SystemExit(1)`;

export const HOST_RUNNER = [prelude, HOOK_PROCESS, SCRIPT_GRACEFUL_CLEANUP, SCRIPT_TELEMETRY, HOOK_RUNNER, ARTIFACT_SCANNER, execution, ''].join('\n\n');
