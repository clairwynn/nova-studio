import { createHash } from 'node:crypto';
import type { StelaxisTrainConfig } from '../config/schema.js';

export interface ExecutionReview {
  sha256: string;
  stages: string[];
  required: boolean;
}

/** Approval is in memory, bound to a normalized user document and lost on reload. */
export function executionReview(config: StelaxisTrainConfig): ExecutionReview {
  const stages: string[] = config.hooks.map((hook) => hook.stage);
  if (config.mode === 'script') {
    if (config.scriptMode.installScript.trim()) stages.push('script.install');
    stages.push('script.launch');
  } else {
    if (config.saving.postExportCommand) stages.push('post_export');
    if (config.optimizer.type.includes('.')) stages.push('optimizer.class');
  }
  const sha256 = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  return { sha256, stages, required: stages.length > 0 };
}

export class ExecutionApprovals {
  private readonly accepted = new Set<string>();
  confirm(config: StelaxisTrainConfig, digest: string): ExecutionReview {
    const review = executionReview(config);
    if (review.sha256 !== digest || !review.required) throw new Error('执行内容已变更或无需确认');
    this.accepted.add(digest);
    return review;
  }
  check(config: StelaxisTrainConfig): void {
    const review = executionReview(config);
    if (review.required && !this.accepted.has(review.sha256)) throw new Error('此配置包含尚未确认的可执行内容');
  }
}

/** Executed by the remote supervisor, never by the local configuration or import routes. */
export const HOOK_RUNNER = String.raw`def terminate(proc, grace):
    if proc.poll() is not None:
        return proc.returncode
    def send(sig):
        try:
            if os.name == "posix":
                os.killpg(proc.pid, sig)
            elif sig == signal.SIGTERM:
                proc.terminate()
            else:
                proc.kill()
        except ProcessLookupError:
            pass
    send(signal.SIGTERM)
    try:
        return proc.wait(timeout=grace)
    except subprocess.TimeoutExpired:
        send(getattr(signal, "SIGKILL", 9))
        return proc.wait(timeout=5)

def clean_environment():
    allowed = {"PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "SYSTEMROOT", "TEMP", "TMP",
               "VIRTUAL_ENV", "CUDA_VISIBLE_DEVICES", "LD_LIBRARY_PATH"}
    return {k: v for k, v in os.environ.items() if k in allowed}

def run_hook(stage, step=0, artifact=None):
    for index, hook in enumerate(settings["hooks"]):
        if stage != hook["stage"]:
            continue
        if stage == "on_step" and (step < 1 or step % hook["everyNSteps"]):
            continue
        env = clean_environment()
        event = {"stage": stage, "runId": settings["runId"], "step": step}
        if artifact:
            event["artifact"] = artifact
        with tempfile.TemporaryDirectory(prefix=".hook-", dir=root) as place:
            location = Path(place)
            event_file = location / "event.json"
            event_file.write_text(json.dumps(event), encoding="utf-8")
            env["STELAXIS_HOOK_EVENT_FILE"] = str(event_file)
            env["STELAXIS_RUN_DIR"] = str(root)
            target = location / ("hook.py" if hook["language"] == "python" else "hook.sh")
            target.write_text(hook["script"], encoding="utf-8")
            cmd = [sys.executable, "-I", str(target)] if hook["language"] == "python" else [shutil.which("bash") or "bash", str(target)]
            try:
                proc = subprocess.Popen(cmd, cwd=root, env=env, start_new_session=True,
                                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                try:
                    rc = proc.wait(timeout=hook["timeoutSec"])
                except subprocess.TimeoutExpired:
                    terminate(proc, 3)
                    rc = 124
            except OSError:
                rc = 126
            if rc:
                print("[hook]", stage, index, "exit", rc, flush=True)
                if hook["onError"] == "abort":
                    raise RuntimeError("hook failed")`;
