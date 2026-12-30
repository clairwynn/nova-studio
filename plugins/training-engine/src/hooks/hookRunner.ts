export { ExecutionApprovals, executionReview, type ExecutionReview } from './executionApprovals.js';

/** Explicit synchronous vs bounded-asynchronous execution contract for all 6 hook stages. */
export const HOOK_STAGE_EXECUTION_MODE = {
  pre_install: 'sync',
  pre_train: 'sync',
  on_step: 'async_bounded',
  on_save: 'sync',
  on_sample: 'sync',
  post_train: 'sync',
} as const;

export const HOOK_RUNNER = String.raw`def hook_command(hook, location):
    language = hook["language"]
    ext = {"python": "py", "bash": "sh", "powershell": "ps1"}[language]
    target = location / ("hook." + ext)
    target.write_text(hook["script"], encoding="utf-8")
    if language == "python":
        return [sys.executable, "-I", "-B", str(target)]
    if language == "bash":
        return [bash_path(), "--noprofile", "--norc", str(target)]
    executable = powershell_path()
    if not executable:
        raise OSError("PowerShell is not installed")
    return [executable, "-NoProfile", "-NonInteractive", "-File", str(target)]

def hook_cwd(hook, location):
    scope = hook.get("cwd", "run")
    if scope == "isolated":
        return location
    options = {"run": root, "output": root / "output"}
    selected = options[scope]
    if not selected.is_dir() or selected.is_symlink() or selected.resolve() != selected.absolute():
        raise OSError("invalid hook working directory")
    return selected

def execute_hook(hook, event, cancellation=cancelled):
    with tempfile.TemporaryDirectory(prefix=".hook-", dir=root) as place:
        location = Path(place)
        event_file = location / "event.json"
        event_file.write_text(json.dumps(event, ensure_ascii=False), encoding="utf-8")
        env = clean_environment()
        env["STELAXIS_HOOK_EVENT_FILE"] = str(event_file)
        env["STELAXIS_RUN_DIR"] = str(root)
        if event["stage"] == "post_train":
            manifest = location / "artifacts.json"
            manifest.write_text(json.dumps(event.get("artifacts", []), ensure_ascii=False), encoding="utf-8")
            env["STELAXIS_ARTIFACTS_FILE"] = str(manifest)
        try:
            return capture_process(hook_command(hook, location), hook_cwd(hook, location),
                                   env, hook["timeoutSec"], cancellation)
        except OSError as exc:
            return 126, "", type(exc).__name__, 0

def hook_event(stage, step, details=None):
    event = {"stage": stage, "runId": settings["runId"], "step": step}
    for key in ("loss", "lr", "gradNorm", "vramUsedGb", "statePath", "checkpointSha256", "emaPath",
                "artifact", "artifacts", "status", "epoch"):
        if details is not None and key in details:
            event[key] = details[key]
    return event

def run_one_hook(index, hook, event, cancellation=cancelled):
    if cancellation.is_set():
        return
    code, stdout, stderr, elapsed = execute_hook(hook, event, cancellation)
    tag = "[hook] " + event["stage"] + " " + str(index)
    for label, text in (("stdout", stdout), ("stderr", stderr)):
        for line in text.splitlines():
            log_line(tag + " " + label + " " + visible_line(line), sys.stderr if label == "stderr" else sys.stdout)
    log_line(tag + " exit=" + str(code) + " elapsedMs=" + str(elapsed), sys.stderr if code else sys.stdout)
    if code and not cancellation.is_set() and hook["onError"] == "abort":
        raise RuntimeError("hook failed: " + event["stage"])

def run_hook(stage, step=0, details=None):
    event = hook_event(stage, step, details)
    for index, hook in enumerate(settings["hooks"]):
        if stage != hook["stage"]:
            continue
        if stage == "post_train":
            status = "completed" if event.get("status") == "stopped" else event.get("status")
            if status not in hook.get("postTrainOn", ["completed"]):
                continue
        run_one_hook(index, hook, event)

class StepHooks:
    def __init__(self, on_abort):
        self.pending = None
        self.buckets = {}
        self.condition = threading.Condition()
        self.done = False
        self.stop = threading.Event()
        self.failed = False
        self.dropped = 0
        self.on_abort = on_abort
        self.thread = threading.Thread(target=self.work, daemon=True)
        self.thread.start()

    def is_set(self):
        return cancelled.is_set() or self.stop.is_set()

    def wait(self, seconds):
        return self.stop.wait(seconds) or cancelled.is_set()

    def offer(self, step, details):
        ready = []
        for index, hook in enumerate(settings["hooks"]):
            if hook["stage"] == "on_step":
                bucket = step // hook.get("everyNSteps", 100)
                if bucket > self.buckets.get(index, 0):
                    self.buckets[index] = bucket
                    ready.append((index, hook))
        if ready:
            with self.condition:
                if self.done or self.failed:
                    return
                if self.pending:
                    self.dropped += 1
                    # Keep hooks that were due in the old batch, using the latest observed event.
                    ready = list(dict(self.pending[0] + ready).items())
                self.pending = (ready, hook_event("on_step", step, details))
                self.condition.notify()

    def work(self):
        while True:
            with self.condition:
                self.condition.wait_for(lambda: self.pending is not None or self.done)
                if self.pending is None:
                    return
                hooks, event = self.pending
                self.pending = None
            try:
                for index, hook in hooks:
                    run_one_hook(index, hook, event, self)
            except Exception:
                self.failed = True
                self.on_abort()
                return

    def close(self, drain):
        with self.condition:
            self.done = True
            if not drain:
                self.pending = None
                self.stop.set()
            self.condition.notify()
        self.thread.join()
        if self.dropped:
            log_line("[hook] hook_dropped=" + str(self.dropped), sys.stderr)
        if self.failed:
            raise RuntimeError("hook failed: on_step")`;
