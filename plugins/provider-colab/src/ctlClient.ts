import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeAccount, ComputeOverview, ComputeSession, PortForwardInfo } from '@nova/plugin-sdk';

export interface CtlResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string };
}

const ERROR_ZH: Record<string, string> = {
  not_running: 'Colab Playground 未启动，请先启动客户端',
  connection_failed: '无法连接到 Colab Playground 本地 IPC',
  timeout: '等待 Colab Playground 响应超时',
  auth_required: 'Google 账号登录已过期，请在 Colab Playground 重新登录',
  no_active_account: '当前未激活 Google 账号，请在 Colab Playground 登录',
  capacity_refused: 'Google Colab 当前所选显卡暂无空闲算力',
  allocation_timeout: '云端分配 GPU 超时',
  start_under_way: '已有另一项开卡操作正在进行中',
  code_limit_reached: '云端并发执行槽位已满（上限 4），将自动退避重试',
  no_such_runtime: '找不到对应的云端会话（可能已被释放）',
  session_gone: '云端会话已断开或过期',
  already_refreshing: 'Colab 正在自动刷新会话列表',
};

export const TRANSIENT_CTL_CODES = new Set([
  'timeout',
  'connection_failed',
  'exec_failed',
  'bad_response',
  'code_limit_reached',
  'already_refreshing',
]);

export const BENIGN_CAN_MUTATE_CODES = new Set([
  'already_refreshing',
  'not_ready',
  'account_changing',
]);

export function isCanMutateProbeAllowed(probe: CtlResponse<unknown>): boolean {
  if (probe.ok) return true;
  const code = probe.error?.code ?? '';
  return BENIGN_CAN_MUTATE_CODES.has(code);
}

export function translateCtlError(code: string, raw?: string): { code: string; message: string } {
  return { code, message: ERROR_ZH[code] ?? raw ?? `Colab IPC 错误（${code}）` };
}

export class ColabCtlClient {
  private overviewCache: { ts: number; data: ComputeOverview } | null = null;
  private inflightOverview: Promise<ComputeOverview> | null = null;

  constructor(private readonly getExePath: () => string) {}

  resolveExePath(): string {
    return this.getExePath();
  }

  async runCtl<T = unknown>(args: string[], timeoutMs = 60_000): Promise<CtlResponse<T>> {
    const exe = this.getExePath();
    if (!exe || !fs.existsSync(exe)) {
      return { ok: false, error: { code: 'exe_missing', message: `找不到 Colab Playground 程序：${exe || '(未配置)'}` } };
    }
    return new Promise((resolve) => {
      execFile(
        exe,
        ['ctl', ...args, '--json'],
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const text = (stdout || '').trim();
          if (text) {
            try {
              const parsed = JSON.parse(text) as { ok?: boolean; data?: T; error?: { code?: string; message?: string } };
              if (parsed.ok === false) {
                resolve({
                  ok: false,
                  error: translateCtlError(parsed.error?.code || 'ctl_error', parsed.error?.message),
                });
                return;
              }
              resolve({ ok: true, data: (parsed.data !== undefined ? parsed.data : (parsed as unknown as T)) });
              return;
            } catch {
              // fall through
            }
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

    const [accRes, sessRes, fwdRes, probeRes] = await Promise.all([
      this.runCtl<{ accounts?: Record<string, unknown>[] }>(['accounts'], 12_000),
      this.runCtl<{ runtimes?: Record<string, unknown>[] }>(['sessions'], 12_000),
      this.runCtl<{ forwards?: Record<string, unknown>[] }>(['forwards'], 12_000),
      this.runCtl(['refresh'], 10_000),
    ]);

    const rawAccounts = accRes.data?.accounts ?? [];
    const accounts: ComputeAccount[] = rawAccounts.map((a) => ({
      id: String(a.id ?? a.account_id ?? ''),
      label: String(a.label ?? a.email ?? a.id ?? ''),
      email: typeof a.email === 'string' ? a.email : undefined,
      active: Boolean(a.active),
      balanceCu: typeof a.balance === 'number' ? a.balance : typeof a.balance_cu === 'number' ? a.balance_cu : null,
      tier: typeof a.tier === 'string' ? a.tier : undefined,
    }));
    const activeAcc = accounts.find((a) => a.active);

    const rawRuntimes = sessRes.data?.runtimes ?? [];
    const sessions: ComputeSession[] = rawRuntimes.map((r) => {
      const idObj = (r.id ?? {}) as Record<string, unknown>;
      const name = String(idObj.name ?? r.name ?? '');
      return {
        id: name || String(r.endpoint ?? ''),
        name,
        providerId: 'nova.provider-colab',
        accountId: typeof r.account === 'string' ? r.account : activeAcc?.id,
        accountEmail: activeAcc?.email,
        hardware: String(r.accelerator ?? r.hardware ?? 'GPU'),
        gpuName: typeof r.gpu_name === 'string' ? r.gpu_name : undefined,
        vramMib: typeof r.vram_mib === 'number' ? r.vram_mib : undefined,
        status: r.stopping ? 'stopping' : 'running',
        endpoint: typeof r.endpoint === 'string' ? r.endpoint : undefined,
        startedAt: typeof r.started_at === 'string' ? r.started_at : undefined,
        estimatedRateCuPerHour:
          typeof r.estimated_rate_cu_per_hour === 'number' ? r.estimated_rate_cu_per_hour : null,
      };
    });

    const rawFwds = fwdRes.data?.forwards ?? [];
    const forwards: PortForwardInfo[] = rawFwds.map((f) => ({
      localPort: Number(f.local_port ?? f.localPort ?? 0),
      remotePort: Number(f.remote_port ?? f.remotePort ?? 0),
      sessionName: String(f.runtime ?? f.session ?? ''),
      url: `http://127.0.0.1:${Number(f.local_port ?? f.localPort ?? 0)}`,
    }));

    return {
      providerId: 'nova.provider-colab',
      connected: true,
      canMutate: isCanMutateProbeAllowed(probeRes),
      activeAccountId: activeAcc?.id,
      activeAccountEmail: activeAcc?.email,
      accounts,
      sessions,
      forwards,
    };
  }

  async cancelOperationWithRetry(opId: string): Promise<boolean> {
    for (let i = 1; i <= 3; i++) {
      const res = await this.runCtl(['cancel', opId], 15_000);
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
    },
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } }> {
    const start = Date.now();
    let lastProgressAt = start;
    let cursor = 0;
    let consecutiveTransient = 0;
    let cancelSent = false;

    while (true) {
      const elapsedMs = Date.now() - start;
      const idleMs = Date.now() - lastProgressAt;
      const limitMs = opts.getTimeoutMs({ elapsedMs, idleMs });

      if ((opts.signal?.aborted || elapsedMs > limitMs) && !cancelSent) {
        cancelSent = await this.cancelOperationWithRetry(opId);
        if (!opts.signal?.aborted && elapsedMs > limitMs) {
          return { ok: false, error: translateCtlError('timeout', `操作超时（已等待 ${Math.round(elapsedMs / 1000)}s）`) };
        }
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
      if (progress.length < cursor) cursor = 0; // handle push_step shrink
      while (cursor < progress.length) {
        lastProgressAt = Date.now();
        opts.onProgress?.(progress[cursor]!);
        cursor++;
      }

      const state = String(op.state ?? op.status ?? '');
      if (state === 'completed' || state === 'succeeded') {
        return { ok: true, data: op };
      }
      if (state === 'failed' || state === 'cancelled') {
        const errObj = (op.error ?? {}) as Record<string, unknown>;
        return {
          ok: false,
          data: op,
          error: translateCtlError(String(errObj.kind ?? errObj.code ?? state), String(errObj.message ?? '')),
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
      const args = ['exec', sessionName, '--file', tmpFile, '--shell', 'bash'];
      if (opts?.accountId) args.push('--account', opts.accountId);

      let startRes: CtlResponse<{ operation_id?: string; id?: string }> | null = null;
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
      const opId = String(startRes.data?.operation_id ?? startRes.data?.id ?? '');
      if (!opId) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      const timeoutMs = opts?.timeoutMs ?? 600_000;
      const done = await this.waitOperation(opId, {
        getTimeoutMs: () => timeoutMs,
        signal: opts?.ignoreCancel ? undefined : opts?.signal,
      });
      const result = (done.data?.result ?? done.data ?? {}) as Record<string, unknown>;
      const stdout = String(result.stdout ?? result.output ?? '');
      const stderr = String(result.stderr ?? '');
      const exitCode = typeof result.exit_code === 'number' ? result.exit_code : done.ok ? 0 : 1;
      return {
        ok: done.ok && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        error: done.error?.message,
      };
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  async stopRuntimeAndWait(sessionName: string, accountId?: string): Promise<void> {
    const args = ['stop', sessionName];
    if (accountId) args.push('--account', accountId);
    const res = await this.runCtl<{ operation_id?: string; id?: string }>(args, 20_000);
    if (res.ok) {
      const opId = String(res.data?.operation_id ?? res.data?.id ?? '');
      if (opId) {
        await this.waitOperation(opId, { getTimeoutMs: () => 90_000 });
      }
    } else if (res.error?.code === 'no_such_runtime') {
      // Refresh and verify session is truly gone before concluding stopped
      await this.runCtl(['refresh'], 12_000);
      for (let i = 0; i < 6; i++) {
        const ov = await this.getOverview(true);
        const stillThere = ov.sessions.find(
          (s) => s.name === sessionName && (!accountId || !s.accountId || s.accountId === accountId),
        );
        if (!stillThere) return;
        await sleep(2000);
      }
      throw new Error(`停卡校验失败：会话 ${sessionName} 在刷新后仍处于活跃列表`);
    } else if (!res.ok) {
      throw new Error(res.error?.message || `停卡失败：${sessionName}`);
    }
    this.overviewCache = null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
