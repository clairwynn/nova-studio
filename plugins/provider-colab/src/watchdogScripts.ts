import fs from 'node:fs';
import path from 'node:path';

export function buildWatchdogInstall(
  pluginRootDir: string, config: { deadlineEpoch: number | null; idleTimeoutSec: number | null; graceSec: number },
): string {
  const watchdogSrc = fs.readFileSync(path.join(pluginRootDir, 'scripts', 'stelaxis_watchdog.py'), 'utf8');
  const srcB64 = Buffer.from(watchdogSrc, 'utf8').toString('base64');
  const cfgJson = JSON.stringify({
    deadline_epoch: config.deadlineEpoch,
    idle_timeout_s: config.idleTimeoutSec,
    cancelled: false,
    heartbeat: '/root/.stelaxis/heartbeat',
    log: '/root/.stelaxis/watchdog.log',
    poll_s: 15,
    grace_s: config.graceSec,
    started: Date.now() / 1000,
  });
  return `import base64, json, os, subprocess, sys
base = "/root/.stelaxis"
os.makedirs(base, exist_ok=True)
wp = os.path.join(base, "watchdog.py")
cp = os.path.join(base, "watchdog.json")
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
cfg["runtime_addr"] = os.environ.get("TBE_RUNTIME_ADDR") or ""
with open(cp + ".tmp", "w", encoding="utf-8") as f:
    json.dump(cfg, f)
os.replace(cp + ".tmp", cp)
pid_p = os.path.join(base, "watchdog.pid")
if os.path.exists(pid_p):
    try:
        os.kill(int(open(pid_p).read().strip()), 15)
    except Exception:
        pass
subprocess.Popen([sys.executable, wp, "--config", cp], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
print("STELAXIS_WATCHDOG_ARMED")
`;
}

export function buildWatchdogUpdate(
  patch: { deadline_epoch?: number | null; idle_timeout_s?: number | null; cancelled?: boolean },
): string {
  return `import json, os
base = "/root/.stelaxis"
cp = os.path.join(base, "watchdog.json")
pid_p = os.path.join(base, "watchdog.pid")
marker = os.path.join(base, "winddown")
cfg = {}
if os.path.exists(cp):
    try:
        cfg = json.load(open(cp))
    except Exception:
        cfg = {}
patch = json.loads(${JSON.stringify(JSON.stringify(patch))})
cfg.update(patch)
os.makedirs(base, exist_ok=True)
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
        os.kill(int(open(pid_p).read().strip()), 0)
        alive = True
    except Exception:
        alive = False
print("STELAXIS_WATCHDOG_UPDATED" if (alive or patch.get("cancelled")) else "STELAXIS_WATCHDOG_DEAD")
`;
}
