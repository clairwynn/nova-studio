export function buildDetachedCell(runId: string, language: 'bash' | 'python', script: string): string {
  const ext = language === 'python' ? 'py' : 'sh';
  const payloadB64 = Buffer.from(script.replace(/\r\n/g, '\n'), 'utf8').toString('base64');
  const runnerCmd = language === 'python' ? '["python3", "-u", code_file]' : '["bash", code_file]';

  return `import base64, os, subprocess, sys
base = f"/root/.stelaxis/code/${runId}"
os.makedirs(base, exist_ok=True)
try:
    with open("/root/.stelaxis/heartbeat", "a"):
        os.utime("/root/.stelaxis/heartbeat", None)
except OSError:
    pass
code_file = os.path.join(base, "code.${ext}")
with open(code_file, "wb") as f:
    f.write(base64.b64decode(${JSON.stringify(payloadB64)}))
wrapper = os.path.join(base, "wrapper.py")
wrapper_src = """import os, subprocess, sys
base = sys.argv[1]
code_file = sys.argv[2]
log_p = os.path.join(base, "output.log")
exit_p = os.path.join(base, "exit")
pid_p = os.path.join(base, "pid")
os.chdir("/content" if os.path.isdir("/content") else "/")
rc = 1
try:
    with open(log_p, "ab", buffering=0) as log_f:
        p = subprocess.Popen(${runnerCmd}, stdout=log_f, stderr=subprocess.STDOUT, start_new_session=True)
        with open(pid_p + ".tmp", "w") as pf:
            pf.write(str(p.pid))
        os.replace(pid_p + ".tmp", pid_p)
        rc = p.wait()
except Exception as exc:
    try:
        with open(log_p, "ab") as log_f:
            log_f.write(f"\\n[stelaxis-exec] launch error: {exc}\\n".encode("utf-8", "replace"))
    except OSError:
        pass
    rc = 1
tmp_e = exit_p + ".tmp"
with open(tmp_e, "w") as ef:
    ef.write(str(rc))
os.replace(tmp_e, exit_p)
"""
with open(wrapper, "w", encoding="utf-8") as wf:
    wf.write(wrapper_src)
subprocess.Popen([sys.executable, wrapper, base, code_file], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
print("STELAXIS_EXEC_STARTED:${runId}")
`;
}

export function buildPollCell(runId: string, offset: number): string {
  return `import json, os, shutil
base = "/root/.stelaxis/code/${runId}"
log_p = os.path.join(base, "output.log")
exit_p = os.path.join(base, "exit")
off = ${offset}
chunk = ""
new_off = off
sz = 0
if os.path.exists(log_p):
    sz = os.path.getsize(log_p)
    if off < sz:
        with open(log_p, "rb") as f:
            f.seek(off)
            raw = f.read(131072)
            new_off = off + len(raw)
            chunk = raw.decode("utf-8", errors="replace")
rc = None
if os.path.exists(exit_p) and new_off >= sz:
    try:
        rc = int(open(exit_p).read().strip())
    except Exception:
        rc = 1
    shutil.rmtree(base, ignore_errors=True)
print("STELAXIS_CODE_POLL:" + json.dumps({"offset": new_off, "rc": rc, "chunk": chunk}))
`;
}

export function buildKillCell(runId: string): string {
  return `import os, shutil, signal, time
base = "/root/.stelaxis/code/${runId}"
pid_p = os.path.join(base, "pid")
if os.path.exists(pid_p):
    try:
        pid = int(open(pid_p).read().strip())
    except Exception:
        pid = None
    if pid:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(pid, sig)
            except Exception:
                try:
                    os.kill(pid, sig)
                except Exception:
                    pass
            if sig == signal.SIGTERM:
                time.sleep(2)
shutil.rmtree(base, ignore_errors=True)
`;
}
