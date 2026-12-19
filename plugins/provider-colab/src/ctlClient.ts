import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeOverview } from '@nova/plugin-sdk';
import {
  isCanMutateProbeAllowed,
  parseAccountsAndUsage,
  parseCtlStdout,
  parseExecOperationData,
  parseSessionsAndForwards,
  TRANSIENT_CTL_CODES,
  translateCtlError,
  type CtlResponse,
} from './ctlProtocol.js';

export {
  BENIGN_CAN_MUTATE_CODES,
  isCanMutateProbeAllowed,
  parseAccountsAndUsage,
  parseCtlStdout,
  parseExecOperationData,
  parseProvisionProgressEvent,
  parseSessionsAndForwards,
  TRANSIENT_CTL_CODES,
  translateCtlError,
  type CtlResponse,
} from './ctlProtocol.js';

export type CtlRunner = <T = unknown>(args: string[], timeoutMs?: number) => Promise<CtlResponse<T>>;

export class ColabCtlClient {
  private overviewCache: { ts: number; data: ComputeOverview } | null = null;
  private inflightOverview: Promise<ComputeOverview> | null = null;

  constructor(
    private readonly getExePath: () => string,
    private readonly customRunner?: CtlRunner,
  ) {}

  resolveExePath(): string {
    return this.getExePath();
  }

  invalidateCache(): void {
    this.overviewCache = null;
  }

  async runCtl<T = unknown>(args: string[], timeoutMs = 60_000): Promise<CtlResponse<T>> {
    if (this.customRunner) {
      return this.customRunner<T>(args, timeoutMs);
    }
    const exe = this.getExePath();
    if (!exe || !fs.existsSync(exe)) {
      return {
        ok: false,
        error: { code: 'exe_missing', message: `找不到 Colab Playground 程序：${exe || '(未配置)'}` },
      };
    }
    return new Promise((resolve) => {
      // colab-playground ctl outputs one-line JSON by default; never pass --json
      execFile(
        exe,
        ['ctl', ...args],
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const parsed = parseCtlStdout<T>(stdout || '');
          if (parsed) {
            resolve(parsed);
            return;
          }
          if (err) {
            const killed = (err as { killed?: boolean }).killed;
            if (killed) {
              resolve({ ok: false, error: translateCtlError('timeout') });
              return;
            }
            const errMsg = (stderr || err.message || '').trim();
            if (/not running|pipe|connect/i.test(errMsg)) {
              resolve({ ok: false, error: translateCtlError('not_running', errMsg) });
              return;
            }
            resolve({ ok: false, error: translateCtlError('exec_failed', errMsg) });
            return;
          }
          resolve({ ok: false, error: translateCtlError('bad_response', stderr) });
        },
      );
    });
  }

  async launchClient(): Promise<{ ok: boolean; message: string }> {
    const exe = this.getExePath();
    if (!exe || !fs.existsSync(exe)) {
      return { ok: false, message: `找不到 Colab Playground 程序：${exe || '(请前往系统设置配置)'}` };
    }
    const child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true, message: '已启动 Colab Playground 客户端' };
  }

  async getOverview(bypassCache = false): Promise<ComputeOverview> {
    if (!bypassCache && this.overviewCache && Date.now() - this.overviewCache.ts < 2_000) {
      return this.overviewCache.data;
    }
    if (!bypassCache && this.inflightOverview) {
      return this.inflightOverview;
    }
    const task = this.fetchOverviewFresh()
      .then((data) => {
        this.overviewCache = { ts: Date.now(), data };
        return data;
      })
      .finally(() => {
        this.inflightOverview = null;
      });
    this.inflightOverview = task;
    return task;
  }

  private async fetchOverviewFresh(): Promise<ComputeOverview> {
    const statusRes = await this.runCtl<Record<string, unknown>>(['status'], 10_000);
    if (!statusRes.ok) {
      return {
        providerId: 'nova.provider-colab',
        connected: false,
        canMutate: false,
        accounts: [],
        sessions: [],
        forwards: [],
        error: statusRes.error,
      };
    }

    // Dry-run `ctl refresh` (WITHOUT --yes) probes allows_cli_changes without mutating anything.
    // `ctl sessions` already includes active `tunnels[]` per runtime (there is no `ctl forwards`).
    const [accRes, usageRes, sessRes, probeRes] = await Promise.all([
      this.runCtl<Record<string, unknown>>(['accounts'], 12_000),
      this.runCtl<Record<string, unknown>>(['usage'], 12_000),
      this.runCtl<Record<string, unknown>>(['sessions'], 12_000),
      this.runCtl(['refresh'], 10_000),
    ]);

    const { accounts, activeAccount } = parseAccountsAndUsage(accRes.data, usageRes.data);
    const { sessions, forwards } = parseSessionsAndForwards(sessRes.data, accounts, activeAccount);

    return {
      providerId: 'nova.provider-colab',
      connected: true,
      canMutate: isCanMutateProbeAllowed(probeRes),
      activeAccountId: activeAccount?.id,
      activeAccountEmail: activeAccount?.email,
      accounts,
      sessions,
      forwards,
    };
  }

  async cancelOperationWithRetry(opId: string): Promise<boolean> {
    for (let i = 1; i <= 3; i++) {
      const res = await this.runCtl(['cancel', opId, '--yes'], 15_000);
      if (res.ok || res.error?.code === 'no_such_operation') return true;
      await sleep(1000 * i);
    }
    return false;
  }

  async waitOperation(
    opId: string,
    opts: {
      getTimeoutMs: (ctx: { elapsedMs: number; idleMs: number }) => number;
      signal?: AbortSignal;
      onProgress?: (ev: Record<string, unknown>) => void;
      cancelSettleMs?: number;
    },
  ): Promise<{
    ok: boolean;
    lateSucceeded?: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  }> {
    const start = Date.now();
    let lastProgressAt = start;
    let cursor = 0;
    let consecutiveTransient = 0;
    let cancelSentAt: number | null = null;
    let cancelReason: 'aborted' | 'timeout' | null = null;
    const cancelSettleMs = opts.cancelSettleMs ?? 15_000;

    while (true) {
      const elapsedMs = Date.now() - start;
      const idleMs = Date.now() - lastProgressAt;
      const limitMs = opts.getTimeoutMs({ elapsedMs, idleMs });

      if (cancelSentAt === null && (opts.signal?.aborted || elapsedMs > limitMs)) {
        cancelReason = opts.signal?.aborted ? 'aborted' : 'timeout';
        await this.cancelOperationWithRetry(opId);
        cancelSentAt = Date.now();
      }

      if (cancelSentAt !== null && Date.now() - cancelSentAt > cancelSettleMs) {
        return {
          ok: false,
          error: translateCtlError(
            cancelReason === 'aborted' ? 'cancelled' : 'timeout',
            cancelReason === 'aborted'
              ? '操作已取消（等待服务端确认终态超时）'
              : `操作超时（已等待 ${Math.round(elapsedMs / 1000)}s）`,
          ),
        };
      }

      const res = await this.runCtl<Record<string, unknown>>(['operation', opId], 20_000);
      if (!res.ok) {
        if (TRANSIENT_CTL_CODES.has(res.error?.code || '') && consecutiveTransient < 6) {
          consecutiveTransient++;
          await sleep(1500 * consecutiveTransient);
          continue;
        }
        return { ok: false, error: res.error };
      }
      consecutiveTransient = 0;
      const op = res.data ?? {};
      const progress = Array.isArray(op.progress) ? (op.progress as Record<string, unknown>[]) : [];
      if (progress.length < cursor) cursor = 0;
      while (cursor < progress.length) {
        lastProgressAt = Date.now();
        opts.onProgress?.(progress[cursor]!);
        cursor++;
      }

      const state = String(op.state ?? op.status ?? '');
      if (state === 'completed' || state === 'succeeded') {
        if (cancelSentAt !== null) {
          return {
            ok: false,
            lateSucceeded: true,
            data: op,
            error: translateCtlError(
              cancelReason === 'aborted' ? 'cancelled' : 'timeout',
              '操作在取消前已完成分配，正在自动回收',
            ),
          };
        }
        return { ok: true, data: op };
      }
      if (state === 'failed' || state === 'cancelled') {
        const errObj = (op.error ?? {}) as Record<string, unknown>;
        return {
          ok: false,
          data: op,
          error: translateCtlError(
            String(errObj.kind ?? errObj.code ?? (cancelReason === 'timeout' ? 'timeout' : state)),
            String(errObj.message ?? ''),
          ),
        };
      }
      await sleep(1200);
    }
  }

  async execScriptContent(
    sessionName: string,
    script: string,
    opts?: { accountId?: string; timeoutMs?: number; signal?: AbortSignal; ignoreCancel?: boolean },
  ): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }> {
    const tmpFile = path.join(os.tmpdir(), `nova-exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sh`);
    fs.writeFileSync(tmpFile, script.replace(/\r\n/g, '\n'), 'utf8');
    try {
      const args = ['exec', sessionName, '--file', tmpFile, '--bash', '--yes'];
      if (opts?.accountId) args.push('--account', opts.accountId);

      let startRes: CtlResponse<{ id?: string; operation_id?: string }> | null = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        startRes = await this.runCtl(args, 20_000);
        if (startRes.ok) break;
        if (startRes.error?.code === 'code_limit_reached' && attempt < 4) {
          await sleep(2000 * attempt);
          continue;
        }
        break;
      }
      if (!startRes?.ok) {
        return { ok: false, exitCode: null, stdout: '', stderr: '', error: startRes?.error?.message };
      }
      const opId = String(startRes.data?.id ?? startRes.data?.operation_id ?? '');
      if (!opId) {
        const direct = parseExecOperationData(startRes.data as Record<string, unknown>, true);
        return { ok: direct.exitCode === 0, ...direct };
      }
      const timeoutMs = opts?.timeoutMs ?? 600_000;
      const done = await this.waitOperation(opId, {
        getTimeoutMs: () => timeoutMs,
        signal: opts?.ignoreCancel ? undefined : opts?.signal,
      });
      const parsed = parseExecOperationData(done.data, done.ok);
      return {
        ok: done.ok && parsed.exitCode === 0,
        exitCode: parsed.exitCode,
        stdout: parsed.stdout,
        stderr: parsed.stderr,
        error: done.error?.message,
      };
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  async stopRuntimeAndWait(sessionName: string, accountId?: string): Promise<void> {
    const args = ['stop', sessionName, '--yes'];
    if (accountId) args.push('--account', accountId);
    const res = await this.runCtl<{ id?: string; operation_id?: string }>(args, 20_000);
    if (res.ok) {
      const opId = String(res.data?.id ?? res.data?.operation_id ?? '');
      if (opId) {
        await this.waitOperation(opId, { getTimeoutMs: () => 90_000 });
      }
    } else if (res.error?.code === 'no_such_runtime') {
      await this.runCtl(['refresh', '--yes'], 12_000);
      for (let i = 0; i < 6; i++) {
        const ov = await this.getOverview(true);
        const stillThere = ov.sessions.find(
          (s) => s.name === sessionName && (!accountId || !s.accountId || s.accountId === accountId),
        );
        if (!stillThere) return;
        await sleep(2000);
      }
      throw new Error(`停卡校验失败：会话 ${sessionName} 在刷新后仍处于活跃列表`);
    } else {
      throw new Error(res.error?.message || `停卡失败：${sessionName}`);
    }
    this.overviewCache = null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
