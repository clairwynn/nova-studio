#!/usr/bin/env python3
"""Stelaxis VM-side watchdog (stdlib only).

Runs detached at /root/.stelaxis/watchdog.py and enforces absolute deadline
and idle GPU rules independently of the desktop app, releasing the runtime via
POST http://$TBE_RUNTIME_ADDR/unassign.
"""

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request

GPU_BUSY_PERCENT = 5
RELEASE_ATTEMPTS = 3


class Watchdog:
    def __init__(self, config_path):
        self.config_path = config_path
        self.marker = os.path.join(os.path.dirname(os.path.abspath(config_path)), "winddown")
        self.config = {}
        self.log_path = "/root/.stelaxis/watchdog.log"
        self.last_gpu_busy = 0.0
        self.started = time.time()

    def log(self, message):
        line = "%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S%z"), message)
        try:
            with open(self.log_path or "/tmp/stelaxis-watchdog.log", "a") as fh:
                fh.write(line)
        except OSError:
            pass

    def load(self):
        try:
            with open(self.config_path) as fh:
                value = json.load(fh)
            if isinstance(value, dict):
                self.config = value
        except (OSError, ValueError) as exc:
            self.log("config unreadable (%s); keeping previous" % type(exc).__name__)
        self.log_path = self.config.get("log") or self.log_path
        started = self.config.get("started")
        if isinstance(started, (int, float)):
            self.started = float(started)

    def gpu_utilisation(self):
        try:
            out = subprocess.run(
                ["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
                capture_output=True, text=True, timeout=20, check=True,
            ).stdout
        except Exception:
            return None
        vals = []
        for line in out.splitlines():
            try:
                vals.append(float(line.strip()))
            except ValueError:
                pass
        return max(vals) if vals else None

    def runtime_addr(self):
        addr = self.config.get("runtime_addr") or os.environ.get("TBE_RUNTIME_ADDR")
        if addr:
            return addr
        for pid in os.listdir("/proc"):
            if not pid.isdigit():
                continue
            try:
                with open("/proc/%s/environ" % pid, "rb") as fh:
                    for item in fh.read().split(b"\0"):
                        if item.startswith(b"TBE_RUNTIME_ADDR="):
                            return item.split(b"=", 1)[1].decode()
            except OSError:
                continue
        return None

    def matches_hardware(self):
        expected = self.config.get("expected_hardware")
        gpu_tiers = {"T4", "L4", "A100", "H100"}
        if expected not in gpu_tiers | {"CPU", "V5E1", "V6E1"}:
            return False
        try:
            rows = subprocess.run(
                ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                capture_output=True, text=True, timeout=10, check=True,
            ).stdout.strip().upper().splitlines()
        except FileNotFoundError:
            return expected in {"CPU", "V5E1", "V6E1"}
        except (OSError, subprocess.SubprocessError):
            return False
        if len(rows) != 1:
            return False
        words = re.findall(r"[A-Z0-9]+", rows[0])
        return ("G4" not in words and "RTXPRO6000" not in "".join(words)
                and (set(words) & gpu_tiers) == {expected})

    def release(self, reason):
        addr = self.runtime_addr()
        if not addr:
            self.log("cannot release (%s): TBE_RUNTIME_ADDR unknown" % reason)
            return False
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        for attempt in range(1, RELEASE_ATTEMPTS + 1):
            try:
                # A reuse or extension can cancel an earlier release even during backoff.
                if not self.matches_hardware():
                    self.log("automatic release blocked: hardware not confirmed")
                    return False
                with open(self.config_path + ".lock", "a", encoding="utf-8") as timer_lock:
                    if os.name == "posix":
                        import fcntl
                        fcntl.flock(timer_lock, fcntl.LOCK_EX)
                    with open(self.config_path, encoding="utf-8") as source:
                        latest = json.load(source)
                    if not isinstance(latest, dict) or latest != self.config or latest.get("cancelled") is not False:
                        self.log("automatic release cancelled or superseded")
                        return False
                    req = urllib.request.Request("http://%s/unassign" % addr, data=b"", method="POST")
                    with opener.open(req, timeout=30) as resp:
                        status = resp.status
                if status == 200:
                    self.log("released runtime (%s)" % reason)
                    return True
                self.log("unassign returned HTTP %d (attempt %d)" % (status, attempt))
            except Exception as exc:
                self.log("unassign failed (%s, attempt %d)" % (type(exc).__name__, attempt))
            time.sleep(10)
        return False

    def idle_for(self, now):
        last = self.started
        has_heartbeat = False
        heartbeat = self.config.get("heartbeat")
        if heartbeat:
            try:
                last = max(last, os.path.getmtime(heartbeat))
                has_heartbeat = True
            except OSError:
                pass
        util = self.gpu_utilisation()
        if util is None and not has_heartbeat:
            # Non-GPU VM (CPU/TPU) without explicit heartbeat: do not falsely treat as idle
            return 0.0
        if util is not None and util >= GPU_BUSY_PERCENT:
            self.last_gpu_busy = now
        return now - max(last, self.last_gpu_busy)

    def run(self):
        self.load()
        self.log("watchdog started (pid %d)" % os.getpid())
        while True:
            self.load()
            if self.config.get("cancelled"):
                self.log("cancelled; exiting without releasing")
                return 0
            now = time.time()
            deadline = self.config.get("deadline_epoch")
            if isinstance(deadline, (int, float)):
                grace = self.config.get("grace_s", 300)
                grace = grace if isinstance(grace, (int, float)) and grace >= 0 else 300
                if deadline - grace <= now < deadline and not os.path.exists(self.marker):
                    try:
                        tmp_m = self.marker + ".tmp"
                        with open(tmp_m, "w") as fh:
                            json.dump({"deadline_epoch": deadline, "started": now}, fh)
                        os.replace(tmp_m, self.marker)
                    except OSError:
                        pass
                if now >= deadline and self.release("deadline"):
                    return 0
            idle = self.config.get("idle_timeout_s")
            if isinstance(idle, (int, float)) and idle > 0:
                idle_s = self.idle_for(now)
                if idle_s >= idle and self.release("idle for %ds" % idle_s):
                    return 0
            poll = self.config.get("poll_s", 15)
            time.sleep(max(5, min(60, poll if isinstance(poll, (int, float)) else 15)))


def main():
    parser = argparse.ArgumentParser(description="Stelaxis VM watchdog")
    parser.add_argument("--config", required=True)
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    pid_path = os.path.join(os.path.dirname(os.path.abspath(args.config)), "watchdog.pid")
    try:
        tmp_pid = pid_path + ".tmp"
        with open(tmp_pid, "w") as fh:
            fh.write(str(os.getpid()))
        os.replace(tmp_pid, pid_path)
    except OSError:
        pass
    return Watchdog(args.config).run()


if __name__ == "__main__":
    sys.exit(main())
