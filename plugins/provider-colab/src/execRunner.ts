import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ExecOptions, ExecResult } from '@nova/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet, type WslHostKeepalive } from './wslHost.js';
import { runWslScript, shellQuote } from './wslTransport.js';

export const MAX_CODE_BYTES = 256 * 1024;
export const MAX_CONCURRENT_EXEC_SLOTS = 4;

export interface TrackedCodeRun {
  id: string;
  sessionName: string;
  accountId: string;
  language: 'bash' | 'python';
  state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  output: string;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  error?: string;
}

export interface ExecRunnerDeps {
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  keepalive: WslHostKeepalive;
  accounts: AccountStore;
}

/**
 * Runs both direct short Colab CLI cells (for probes/watchdog) and detached
 * process-group-tracked Python/Bash scripts (for trainer-studio, ComfyUI, and Quick Exec drawer).
 */
export class ColabExecRunner {
  private readonly tracked = new Map<string, TrackedCodeRun>();
  private readonly cancelFlags = new Set<string>();

  constructor(private readonly deps: ExecRunnerDeps) {}

  listTracked(): TrackedCodeRun[] {
    return Array.from(this.tracked.values()).sort((a, b) => b.startedAt - a.startedAt);
  }

  getTracked(runId: string): TrackedCodeRun | null {
    return this.tracked.get(runId) ?? null;
  }

  /**
   * Executes a single short Python snippet directly via `colab --config <state> exec -s <session>`.
   */
  async runDirectPython(
    sessionName: string,
    accountId: string,
    pythonCode: string,
    opts?: { timeoutSec?: number; signal?: AbortSignal; ignoreCancel?: boolean },
  ): Promise<ExecResult> {
    const distro = this.deps.getDistro();
    await this.deps.keepalive.ensure(distro);
    const timeoutSec = Math.max(15, Math.min(900, opts?.timeoutSec ?? 120));
    const stateExpr = buildAccountStatePathExpr(accountId);
    const codeB64 = Buffer.from(pythonCode.replace(/\r\n/g, '\n'), 'utf8').toString('base64');

    const wslScript = `set -euo pipefail
${buildColabResolveSnippet(this.deps.getColabPath(), this.deps.getPythonPath())}
STATE=${stateExpr}
TMP_PY=$(mktemp /tmp/nova_cell_XXXXXX.py)
trap 'rm -f "$TMP_PY"' EXIT
echo ${shellQuote(codeB64)} | base64 -d > "$TMP_PY"
if [ -f "$STATE" ]; then
  "$NOVA_COLAB" --config "$STATE" exec -s ${shellQuote(sessionName)} --timeout ${timeoutSec} -f "$TMP_PY"
else
  "$NOVA_COLAB" exec -s ${shellQuote(sessionName)} --timeout ${timeoutSec} -f "$TMP_PY"
fi`;

    return this.deps.accounts.slotLock.acquireRead(async () => {
      const r = await runWslScript(distro, wslScript, {
        timeoutMs: (timeoutSec + 30) * 1000,
        signal: opts?.ignoreCancel ? undefined : opts?.signal,
      });
      return {
        ok: r.ok,
        exitCode: r.exitCode,
        stdout: r.stdout,
        stderr: r.stderr,
        error: r.ok ? undefined : r.stderr || r.stdout || 'colab exec failed',
      };
    });
  }

  /**
   * Executes a Bash or Python script detached inside `/root/.nova-studio/code/<id>/`
   * so long commands never block the single-threaded Jupyter kernel and can be cancelled cleanly.
   */
  async runDetachedScript(
    sessionName: string,
    accountId: string,
    language: 'bash' | 'python',
    script: string,
    opts?: ExecOptions,
  ): Promise<ExecResult> {
    const bytes = Buffer.byteLength(script, 'utf8');
    if (bytes > MAX_CODE_BYTES) {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        error: `脚本体积超出上限（${bytes} > ${MAX_CODE_BYTES} 字节）`,
      };
    }

    const activeCount = Array.from(this.tracked.values()).filter((t) => t.state === 'running').length;
    if (activeCount >= MAX_CONCURRENT_EXEC_SLOTS) {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        error: `并发执行槽位已满（上限 ${MAX_CONCURRENT_EXEC_SLOTS}），请稍候再试`,
      };
    }

    const runId = `exec-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const rec: TrackedCodeRun = {
      id: runId,
      sessionName,
      accountId,
      language,
      state: 'running',
      output: '',
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
    };
    this.tracked.set(runId, rec);
    // Keep only latest 40 tracked runs in memory
    if (this.tracked.size > 40) {
      const oldest = Array.from(this.tracked.keys())[0];
      if (oldest && this.tracked.get(oldest)?.state !== 'running') this.tracked.delete(oldest);
    }

    const ext = language === 'python' ? 'py' : 'sh';
    const payloadB64 = Buffer.from(script.replace(/\r\n/g, '\n'), 'utf8').toString('base64');
    const runnerCmd = language === 'python' ? '["python3", "-u", code_file]' : '["bash", code_file]';

    const launcherPy = `import base64, os, subprocess, sys
base = f"/root/.nova-studio/code/${runId}"
os.makedirs(base, exist_ok=True)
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
with open(log_p, "ab", buffering=0) as log_f:
    p = subprocess.Popen(${runnerCmd}, stdout=log_f, stderr=subprocess.STDOUT, start_new_session=True)
    with open(pid_p, "w") as pf:
        pf.write(str(p.pid))
    rc = p.wait()
tmp_e = exit_p + ".tmp"
with open(tmp_e, "w") as ef:
    ef.write(str(rc))
os.replace(tmp_e, exit_p)
"""
with open(wrapper, "w", encoding="utf-8") as wf:
    wf.write(wrapper_src)
subprocess.Popen([sys.executable, wrapper, base, code_file], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
print("NOVA_EXEC_STARTED:${runId}")
`;

    const startRes = await this.runDirectPython(sessionName, accountId, launcherPy, {
      timeoutSec: 60,
      signal: opts?.signal,
      ignoreCancel: opts?.ignoreCancel,
    });
    if (!startRes.ok || !startRes.stdout.includes(`NOVA_EXEC_STARTED:${runId}`)) {
      rec.state = 'failed';
      rec.finishedAt = Date.now();
      rec.error = startRes.error || '启动远端命令失败';
      return { ok: false, exitCode: null, stdout: '', stderr: startRes.stderr, error: rec.error };
    }

    const deadline = Date.now() + (opts?.timeoutMs ?? 600_000);
    let offset = 0;
    let pollErrs = 0;

    while (true) {
      const userAborted = (!opts?.ignoreCancel && Boolean(opts?.signal?.aborted)) || this.cancelFlags.has(runId);
      if (userAborted || Date.now() > deadline) {
        await this.killRemoteCode(sessionName, accountId, runId).catch(() => {});
        rec.state = userAborted ? 'cancelled' : 'failed';
        rec.finishedAt = Date.now();
        rec.error = userAborted ? '命令已取消' : '命令执行超时';
        this.cancelFlags.delete(runId);
        return { ok: false, exitCode: rec.exitCode, stdout: rec.output, stderr: '', error: rec.error };
      }

      const pollPy = `import json, os
base = "/root/.nova-studio/code/${runId}"
log_p = os.path.join(base, "output.log")
exit_p = os.path.join(base, "exit")
off = ${offset}
chunk = ""
new_off = off
if os.path.exists(log_p):
    sz = os.path.getsize(log_p)
    if off < sz:
        with open(log_p, "rb") as f:
            f.seek(off)
            raw = f.read(32768)
            new_off = off + len(raw)
            chunk = raw.decode("utf-8", errors="replace")
rc = None
if os.path.exists(exit_p):
    try:
        rc = int(open(exit_p).read().strip())
    except Exception:
        rc = 1
print("NOVA_CODE_POLL:" + json.dumps({"offset": new_off, "rc": rc, "chunk": chunk}))
`;
      const p = await this.runDirectPython(sessionName, accountId, pollPy, {
        timeoutSec: 45,
        signal: opts?.signal,
        ignoreCancel: opts?.ignoreCancel,
      });
      if (!p.ok) {
        pollErrs++;
        if (pollErrs >= 5) {
          rec.state = 'failed';
          rec.finishedAt = Date.now();
          rec.error = p.error || '轮询命令输出失败';
          return { ok: false, exitCode: null, stdout: rec.output, stderr: p.stderr, error: rec.error };
        }
        await sleep(2000 * pollErrs);
        continue;
      }
      pollErrs = 0;
      const m = p.stdout.match(/NOVA_CODE_POLL:(\{.*\})/);
      if (m) {
        const parsed = JSON.parse(m[1]!) as { offset: number; rc: number | null; chunk: string };
        offset = parsed.offset;
        if (parsed.chunk) {
          rec.output = (rec.output + parsed.chunk).slice(-65_536);
          opts?.onOutput?.(parsed.chunk);
        }
        if (parsed.rc !== null) {
          rec.exitCode = parsed.rc;
          rec.state = parsed.rc === 0 ? 'succeeded' : 'failed';
          rec.finishedAt = Date.now();
          return {
            ok: parsed.rc === 0,
            exitCode: parsed.rc,
            stdout: rec.output,
            stderr: '',
            error: parsed.rc === 0 ? undefined : `退出码 ${parsed.rc}`,
          };
        }
      }
      await sleep(1500);
    }
  }

  async cancelTracked(runId: string): Promise<boolean> {
    const rec = this.tracked.get(runId);
    if (!rec || rec.state !== 'running') return false;
    this.cancelFlags.add(runId);
    await this.killRemoteCode(rec.sessionName, rec.accountId, runId).catch(() => {});
    return true;
  }

  private async killRemoteCode(sessionName: string, accountId: string, runId: string): Promise<void> {
    const killPy = `import os, signal, time
pid_p = "/root/.nova-studio/code/${runId}/pid"
if os.path.exists(pid_p):
    pid = int(open(pid_p).read().strip())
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
`;
    await this.runDirectPython(sessionName, accountId, killPy, { timeoutSec: 25, ignoreCancel: true });
  }

  async deployWatchdog(
    sessionName: string,
    accountId: string,
    pluginRootDir: string,
    config: {
      deadlineEpoch: number | null;
      idleTimeoutSec: number | null;
      graceSec: number;
    },
  ): Promise<boolean> {
    const watchdogSrc = fs.readFileSync(path.join(pluginRootDir, 'scripts', 'nova_watchdog.py'), 'utf8');
    const srcB64 = Buffer.from(watchdogSrc, 'utf8').toString('base64');
    const cfgJson = JSON.stringify({
      deadline_epoch: config.deadlineEpoch,
      idle_timeout_s: config.idleTimeoutSec,
      cancelled: false,
      heartbeat: '/root/.nova-studio/heartbeat',
      log: '/root/.nova-studio/watchdog.log',
      poll_s: 15,
      grace_s: config.graceSec,
      started: Date.now() / 1000,
    });
    const py = `import base64, json, os, subprocess, sys
base = "/root/.nova-studio"
os.makedirs(base, exist_ok=True)
wp = os.path.join(base, "watchdog.py")
cp = os.path.join(base, "watchdog.json")
with open(wp, "wb") as f:
    f.write(base64.b64decode(${JSON.stringify(srcB64)}))
cfg = json.loads(${JSON.stringify(cfgJson)})
cfg["runtime_addr"] = os.environ.get("TBE_RUNTIME_ADDR") or ""
with open(cp, "w", encoding="utf-8") as f:
    json.dump(cfg, f)
pid_p = os.path.join(base, "watchdog.pid")
if os.path.exists(pid_p):
    try:
        os.kill(int(open(pid_p).read().strip()), 15)
    except Exception:
        pass
subprocess.Popen([sys.executable, wp, "--config", cp], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
print("NOVA_WATCHDOG_ARMED")
`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await this.runDirectPython(sessionName, accountId, py, { timeoutSec: 45 });
      if (r.ok && r.stdout.includes('NOVA_WATCHDOG_ARMED')) return true;
      await sleep(1500);
    }
    return false;
  }

  async updateWatchdogConfig(
    sessionName: string,
    accountId: string,
    patch: { deadline_epoch?: number | null; idle_timeout_s?: number | null; cancelled?: boolean },
  ): Promise<boolean> {
    const py = `import json, os
cp = "/root/.nova-studio/watchdog.json"
cfg = {}
if os.path.exists(cp):
    try:
        cfg = json.load(open(cp))
    except Exception:
        cfg = {}
cfg.update(json.loads(${JSON.stringify(JSON.stringify(patch))}))
os.makedirs("/root/.nova-studio", exist_ok=True)
tmp = cp + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(cfg, f)
os.replace(tmp, cp)
print("NOVA_WATCHDOG_UPDATED")
`;
    const r = await this.runDirectPython(sessionName, accountId, py, { timeoutSec: 30 });
    return r.ok && r.stdout.includes('NOVA_WATCHDOG_UPDATED');
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
