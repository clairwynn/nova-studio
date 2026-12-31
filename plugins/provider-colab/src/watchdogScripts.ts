import fs from 'node:fs';
import path from 'node:path';

let revision = 0;

/** Serialize VM-side timer writes. A delayed install must not undo an acknowledged cancellation. */
function timerWrite(source: string): string {
  revision = Math.max(revision + 1, Date.now());
  return `import fcntl, json, os
base = "/root/.stelaxis"
os.makedirs(base, exist_ok=True)
cp = os.path.join(base, "watchdog.json")
with open(cp + ".lock", "a", encoding="utf-8") as timer_lock:
    fcntl.flock(timer_lock, fcntl.LOCK_EX)
    cfg = {}
    if os.path.exists(cp):
        with open(cp, encoding="utf-8") as previous:
            cfg = json.load(previous)
    revision_ms = ${revision}
    if not isinstance(cfg, dict) or cfg.get("revision_ms", 0) > revision_ms:
        raise RuntimeError("timer write superseded")
${source.split('\n').map(line => line ? '    ' + line : '').join('\n')}`;
}

export function buildWatchdogInstall(
  pluginRootDir: string, config: { hardware: string; deadlineEpoch: number | null; idleTimeoutSec: number | null; graceSec: number },
): string {
  const watchdogSrc = fs.readFileSync(path.join(pluginRootDir, 'scripts', 'stelaxis_watchdog.py'), 'utf8');
  const srcB64 = Buffer.from(watchdogSrc, 'utf8').toString('base64');
  const cfgJson = JSON.stringify({
    expected_hardware: config.hardware,
    deadline_epoch: config.deadlineEpoch,
    idle_timeout_s: config.idleTimeoutSec,
    cancelled: false,
    heartbeat: '/root/.stelaxis/heartbeat',
    log: '/root/.stelaxis/watchdog.log',
    poll_s: 15,
    grace_s: config.graceSec,
    started: Date.now() / 1000,
  });
  return timerWrite(`import base64, subprocess, sys
wp = os.path.join(base, "watchdog.py")
marker = os.path.join(base, "winddown")
if os.path.exists(marker):
    try:
        os.remove(marker)
    except OSError:
        pass
with open(wp + ".tmp", "wb") as f:
    f.write(base64.b64decode(${JSON.stringify(srcB64)}))
os.replace(wp + ".tmp", wp)
cfg = json.loads(${JSON.stringify(cfgJson)})
cfg["revision_ms"] = revision_ms
cfg["runtime_addr"] = os.environ.get("TBE_RUNTIME_ADDR") or ""
with open(cp + ".tmp", "w", encoding="utf-8") as f:
    json.dump(cfg, f)
os.replace(cp + ".tmp", cp)
pid_p = os.path.join(base, "watchdog.pid")
if os.path.exists(pid_p):
    try:
        with open(pid_p, encoding="utf-8") as old:
            pid = int(old.read().strip())
        with open("/proc/%d/cmdline" % pid, "rb") as command:
            argv = command.read().split(bytes([0]))
        if pid > 1 and argv[1:4] == [os.fsencode(wp), b"--config", os.fsencode(cp)]:
            os.kill(pid, 15)
    except Exception:
        pass
subprocess.Popen([sys.executable, wp, "--config", cp], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
print("STELAXIS_WATCHDOG_ARMED")
`);
}

export function buildWatchdogUpdate(
  patch: { deadline_epoch?: number | null; idle_timeout_s?: number | null; cancelled?: boolean },
): string {
  return timerWrite(`pid_p = os.path.join(base, "watchdog.pid")
marker = os.path.join(base, "winddown")
patch = json.loads(${JSON.stringify(JSON.stringify(patch))})
cfg.update(patch)
cfg["revision_ms"] = revision_ms
tmp = cp + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(cfg, f)
os.replace(tmp, cp)
with open(cp, encoding="utf-8") as check:
    verified = json.load(check)
if not isinstance(verified, dict) or any(verified.get(key) != value for key, value in patch.items()):
    raise RuntimeError("timer update not confirmed")
if (patch.get("deadline_epoch") is not None or patch.get("cancelled")) and os.path.exists(marker):
    try:
        os.remove(marker)
    except OSError:
        pass
try:
    with open(os.path.join(base, "heartbeat"), "a"):
        os.utime(os.path.join(base, "heartbeat"), None)
except OSError:
    pass
alive = False
if os.path.exists(pid_p):
    try:
        with open(pid_p, encoding="utf-8") as owner:
            pid = int(owner.read().strip())
        with open("/proc/%d/cmdline" % pid, "rb") as command:
            argv = command.read().split(bytes([0]))
        alive = pid > 1 and argv[1:4] == [os.fsencode(os.path.join(base, "watchdog.py")), b"--config", os.fsencode(cp)]
    except Exception:
        alive = False
print("STELAXIS_WATCHDOG_UPDATED" if (alive or patch.get("cancelled")) else "STELAXIS_WATCHDOG_DEAD")
`);
}
