import { HOOK_RUNNER } from '../hooks/hookRunner.js';
import { ARTIFACT_SCANNER } from '../scriptMode/artifactScanner.js';

const prelude = String.raw`import hashlib, json, os, re, shlex, shutil, signal, subprocess, sys, tempfile
from pathlib import Path
root = Path(__file__).resolve().parent
settings = json.loads((root / "_host_config.json").read_bytes())
mode = settings["mode"]
prefix = "__STELAXIS_TELEMETRY__ "
output = root / "output"
worker = None

def digest(file):
    key = hashlib.sha256()
    with file.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            key.update(chunk)
    return key.hexdigest()

def forward(sig, frame):
    if worker is not None and worker.poll() is None:
        if os.name == "posix":
            os.killpg(worker.pid, sig)
        else:
            worker.terminate()
    else:
        raise SystemExit(128 + sig)

def visible_line(text):
    if re.search(r"(?:api[_-]?key|secret|cookie|token|password|authorization)\s*[:=]|\bhf_[A-Za-z0-9]{12,}|Bearer\s+|https?://[^\s/]*@", text, re.I):
        return "__REDACTED__"
    return text.rstrip("\r\n")

def read_event(line):
    if not line.startswith(prefix) or len(line.encode("utf-8")) > 65536:
        return {}
    try:
        value = json.loads(line[len(prefix):])
        return value if isinstance(value, dict) else {}
    except (ValueError, RecursionError):
        return {}`;

const execution = String.raw`def install():
    run_hook("pre_install")
    script = settings.get("installScript")
    if script:
        subprocess.run([shutil.which("bash") or "bash", "-eu", "-o", "pipefail", "-c", script], check=True, cwd=root,
                       stdin=subprocess.DEVNULL, env=clean_environment(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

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

def invoke():
    global worker
    if settings.get("simulation"):
        folder = root / ".stelaxis-debug-sim"
        folder.mkdir(exist_ok=True)
        if folder.is_symlink():
            raise RuntimeError("invalid debug path")
        (folder / "environment.json").write_text(json.dumps({"python": sys.version.split()[0]}), encoding="utf-8")
        print("__STELAXIS_DEBUG__ simulation only", flush=True)
        return 86
    previous = artifact_scan(output, snapshot=True)
    run_hook("pre_train")
    if mode == "engine":
        directory = root / "runtime"
        if not (root / "provenance.json").is_file():
            raise RuntimeError("missing provenance")
        command = [sys.executable, "-B", "-m", "stelaxis_train.cli", "run", "--config", str(root / "config.json"),
                   "--run-dir", str(root), "--assets", str(root / "assets.json")]
        if settings.get("approvedOptimizer"):
            command.extend(["--approved-optimizer", settings["approvedOptimizer"]])
        environment = clean_environment()
    else:
        directory = root
        environment = clean_environment()
        for key, value in settings["env"].items():
            ref = re.fullmatch(r"\$(?:([A-Z_][A-Z0-9_]*)|\{([A-Z_][A-Z0-9_]*)\})", value)
            if ref:
                name = ref.group(1) or ref.group(2)
                if name not in os.environ:
                    raise RuntimeError("environment reference unavailable")
                value = os.environ[name]
            environment[key] = value
        command = [shutil.which("bash") or "bash", "-eu", "-o", "pipefail", "-c", settings["launchCommand"] + " " + shlex.join(settings["extraArgs"])]
    signal.signal(signal.SIGTERM, forward)
    signal.signal(signal.SIGINT, forward)
    worker = subprocess.Popen(command, cwd=directory, env=environment, start_new_session=True, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
    step, confirmed, seen = 0, None, set()
    try:
        for line in iter(lambda: worker.stdout.readline(65537), ""):
            if len(line) > 65536:
                raise RuntimeError("worker log line too long")
            event = read_event(line)
            if mode == "script" and event:
                # Script data can describe progress, never certify state or claim a control acknowledgement.
                event = {k:v for k,v in event.items() if k in ("step","totalSteps","loss","lossIssue","validationLoss",
                    "lr","lrMap","speedText","vramUsedGb","gpuUtilPct","etaSec","gradNorm","layerHealth","samplePath","oomDetected")}
                line = prefix + json.dumps(event)
            print(visible_line(line), flush=True)
            if type(event.get("step")) is int and event["step"] > step and "loss" in event:
                step = event["step"]
                run_hook("on_step", step)
            for field, stage in (("checkpointPath", "on_save"), ("samplePath", "on_sample")):
                artifact = event.get(field)
                if isinstance(artifact, str) and artifact not in seen:
                    seen.add(artifact)
                    run_hook(stage, step, artifact)
            if mode == "engine" and "status" in event:
                confirmed = event
        rc = worker.wait()
    except BaseException:
        terminate(worker, 90)
        raise
    if rc not in (0, 75):
        return rc if rc > 0 else 128 - rc
    created = new_weights(output, previous)
    if not created:
        raise RuntimeError("no new training weights")
    if mode == "engine":
        statuses = ("paused",) if rc == 75 else ("completed", "stopped")
        if not confirmed or confirmed.get("status") not in statuses or not step or confirmed.get("step") != step:
            raise RuntimeError("missing training completion evidence")
        if not any(file.name == Path(confirmed.get("checkpointPath", "")).name and digest(file) == confirmed.get("checkpointSha256")
                   for file in created):
            raise RuntimeError("checkpoint was not verified")
        if rc == 75 or confirmed.get("statePath") or confirmed.get("status") == "stopped":
            check_state(confirmed,created)
    else:
        if rc == 75:
            raise RuntimeError("script pause cannot be verified")
        for item in created:
            rel = "/output/" + item.relative_to(output).as_posix()
            run_hook("on_save", step, rel)
            print(prefix + json.dumps({"step":step,"checkpointPath":rel,"checkpointSha256":digest(item)}), flush=True)
    before = {file:digest(file) for file in created}
    if rc == 0:
        run_hook("post_train", step)
    for file, sha in before.items():
        if file.is_symlink() or not file.is_file() or file.resolve() != file.absolute() or digest(file) != sha:
            raise RuntimeError("published checkpoint changed")
    return rc

try:
    if sys.argv[1] == "install":
        install()
    elif sys.argv[1] == "run":
        raise SystemExit(invoke())
    else:
        raise SystemExit(2)
except Exception as exc:
    print(prefix + json.dumps({"status": "failed", "error": type(exc).__name__}), flush=True)
    raise SystemExit(1)`;

export const HOST_RUNNER = [prelude, HOOK_RUNNER, ARTIFACT_SCANNER, execution, ''].join('\n\n');
