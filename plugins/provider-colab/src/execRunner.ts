import crypto from 'node:crypto';
import type { ExecOptions, ExecResult } from '@stelaxis/plugin-sdk';
import { runDirectCell, type ExecRunnerDeps } from './directCell.js';
import { buildDetachedCell, buildKillCell, buildPollCell } from './execScripts.js';
import { buildWatchdogInstall, buildWatchdogUpdate } from './watchdogScripts.js';
export type { ExecRunnerDeps } from './directCell.js';

export const MAX_CODE_BYTES = 256 * 1024;
export const MAX_CONCURRENT_EXEC_SLOTS = 4;
const MAX_OUTPUT_BUFFER_CHARS = 262_144;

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
    return runDirectCell(this.deps, sessionName, accountId, pythonCode, opts);
  }

  private evictCompletedEntries(): void {
    if (this.tracked.size <= 40) return;
    for (const [id, entry] of this.tracked.entries()) {
      if (this.tracked.size <= 40) break;
      if (entry.state !== 'running') {
        this.tracked.delete(id);
      }
    }
  }

  private redactHistoryBestEffort(sessionName: string, script: string): void {
    const secrets = new Set<string>();
    for (const m of script.matchAll(/\b(hf_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9._-]{20,}|ghp_[A-Za-z0-9]{20,})\b/g)) {
      if (m[1]) secrets.add(m[1]);
    }
    if (secrets.size === 0) return;
    const payload = Buffer.from(JSON.stringify(Array.from(secrets)), 'utf8');
    void this.deps.accounts.callHelper('history-redact', [sessionName], payload, 10_000).catch(() => {});
  }

  /**
   * Executes a Bash or Python script detached inside `/root/.stelaxis/code/<id>/`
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
    // Never reject ignoreCancel teardown/kill commands even when normal slots are full (AGENTS.md §2.4)
    if (!opts?.ignoreCancel && activeCount >= MAX_CONCURRENT_EXEC_SLOTS) {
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
    this.evictCompletedEntries();

    try {
      const launcherPy = buildDetachedCell(runId, language, script);
      const startRes = await this.runDirectPython(sessionName, accountId, launcherPy, {
        timeoutSec: 60,
        signal: opts?.signal,
        ignoreCancel: opts?.ignoreCancel,
      });
      if (!startRes.ok || !startRes.stdout.includes(`STELAXIS_EXEC_STARTED:${runId}`)) {
        rec.state = 'failed';
        rec.finishedAt = Date.now();
        rec.error = startRes.error || '启动远端命令失败';
        return { ok: false, exitCode: null, stdout: '', stderr: startRes.stderr, error: rec.error };
      }

      const timeoutMs =
        typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? opts.timeoutMs
          : 600_000;
      const deadline = Date.now() + timeoutMs;
      let offset = 0;
      let pollErrs = 0;

      while (true) {
        const userAborted = (!opts?.ignoreCancel && Boolean(opts?.signal?.aborted)) || this.cancelFlags.has(runId);
        if (userAborted || Date.now() > deadline) {
          await this.killRemoteCode(sessionName, accountId, runId).catch(() => {});
          rec.state = userAborted ? 'cancelled' : 'failed';
          rec.finishedAt = Date.now();
          rec.error = userAborted ? '命令已取消' : '命令执行超时';
          return { ok: false, exitCode: rec.exitCode, stdout: rec.output, stderr: '', error: rec.error };
        }

        const pollPy = buildPollCell(runId, offset);
        const p = await this.runDirectPython(sessionName, accountId, pollPy, {
          timeoutSec: 45,
          signal: opts?.signal,
          ignoreCancel: opts?.ignoreCancel,
        });
        const abortedAfterPoll = (!opts?.ignoreCancel && Boolean(opts?.signal?.aborted)) || this.cancelFlags.has(runId);
        if (abortedAfterPoll) continue;
        if (!p.ok) {
          pollErrs++;
          if (pollErrs >= 5) {
            rec.state = 'failed';
            rec.finishedAt = Date.now();
            rec.error = p.error || '轮询命令输出失败';
            return { ok: false, exitCode: null, stdout: rec.output, stderr: p.stderr, error: rec.error };
          }
          await sleepAbortable(2000 * pollErrs, opts?.ignoreCancel ? undefined : opts?.signal);
          continue;
        }
        pollErrs = 0;
        const pollLine = p.stdout.split(/\r?\n/).find((l) => l.startsWith('STELAXIS_CODE_POLL:'));
        if (pollLine) {
          let parsed: { offset: number; rc: number | null; chunk: string } | null = null;
          try {
            parsed = JSON.parse(pollLine.slice('STELAXIS_CODE_POLL:'.length)) as {
              offset: number;
              rc: number | null;
              chunk: string;
            };
          } catch {
            parsed = null;
          }
          if (parsed) {
            offset = parsed.offset;
            if (parsed.chunk) {
              rec.output = (rec.output + parsed.chunk).slice(-MAX_OUTPUT_BUFFER_CHARS);
              opts?.onOutput?.(parsed.chunk);
            }
            if (parsed.rc !== null) {
              rec.exitCode = parsed.rc;
              rec.state = parsed.rc === 0 ? 'succeeded' : 'failed';
              rec.finishedAt = Date.now();
              const tail = rec.output.trim().slice(-400);
              const errMsg =
                parsed.rc === 0 ? undefined : tail ? `退出码 ${parsed.rc}：${tail}` : `退出码 ${parsed.rc}`;
              rec.error = errMsg;
              return {
                ok: parsed.rc === 0,
                exitCode: parsed.rc,
                stdout: rec.output,
                stderr: '',
                error: errMsg,
              };
            }
          }
        }
        await sleepAbortable(1500, opts?.ignoreCancel ? undefined : opts?.signal);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (rec.state === 'running') {
        rec.state = 'failed';
        rec.finishedAt = Date.now();
        rec.error = msg;
      }
      return { ok: false, exitCode: rec.exitCode, stdout: rec.output, stderr: '', error: msg };
    } finally {
      if (rec.state === 'running') {
        rec.state = 'failed';
        rec.finishedAt = Date.now();
      }
      this.cancelFlags.delete(runId);
      this.redactHistoryBestEffort(sessionName, script);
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
    const killPy = buildKillCell(runId);
    await this.runDirectPython(sessionName, accountId, killPy, { timeoutSec: 25, ignoreCancel: true });
  }

  async deployWatchdog(
    sessionName: string,
    accountId: string,
    pluginRootDir: string,
    config: {
      hardware: string;
      deadlineEpoch: number | null;
      idleTimeoutSec: number | null;
      graceSec: number;
    },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const py = buildWatchdogInstall(pluginRootDir, config);
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (signal?.aborted) return false;
      const r = await this.runDirectPython(sessionName, accountId, py, { timeoutSec: 45, signal });
      if (r.ok && r.stdout.includes('STELAXIS_WATCHDOG_ARMED')) return true;
      await sleepAbortable(1500, signal);
    }
    return false;
  }

  async updateWatchdogConfig(
    sessionName: string,
    accountId: string,
    patch: { deadline_epoch?: number | null; idle_timeout_s?: number | null; cancelled?: boolean },
  ): Promise<boolean> {
    const py = buildWatchdogUpdate(patch);
    const r = await this.runDirectPython(sessionName, accountId, py, { timeoutSec: 30 });
    return r.ok && r.stdout.includes('STELAXIS_WATCHDOG_UPDATED');
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
