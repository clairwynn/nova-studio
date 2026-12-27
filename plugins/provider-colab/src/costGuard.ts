import type { ComputeConfirmedRelease, ComputeSession } from '@nova/plugin-sdk';
import type { ColabExecRunner } from './execRunner.js';
import type { AccountStore } from './accountStore.js';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import type { AccountUsageSnapshot } from './usageTracker.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet } from './wslHost.js';
import { runWslScript, shellQuote } from './wslTransport.js';
import { isG4Tier } from './provisionerGuards.js';

export interface GuardEvaluation {
  warnings: string[];
  shouldStop: boolean;
  stopReason?: string;
}

/**
 * Pure, testable Layer-2 app-side Cost Guard evaluation:
 * - maxRuntimeSec: warn at 80%, stop at 100%
 * - maxSpendCu: warn at 80%, stop at 100%
 * - minBalanceCu: warn within 25% above floor (or stale usage), stop at <= floor
 */
export function evaluateSessionCostGuard(opts: {
  session: ManagedSessionRecord;
  usage: AccountUsageSnapshot | null;
  nowMs: number;
}): GuardEvaluation {
  const { session, usage, nowMs } = opts;
  const warnings: string[] = [];
  let shouldStop = false;
  let stopReason: string | undefined;

  if (session.autoStopAtMs !== null) {
    const totalMs = Math.max(60_000, session.autoStopAtMs - session.startedAtMs);
    const remainingMs = session.autoStopAtMs - nowMs;
    if (remainingMs <= 0) {
      shouldStop = true;
      stopReason = '达到最大运行时长上限';
    } else if (remainingMs <= totalMs * 0.2 || remainingMs <= 15 * 60_000) {
      const mins = Math.max(1, Math.ceil(remainingMs / 60_000));
      warnings.push(`距离自动停卡还剩约 ${mins} 分钟`);
    }
  }

  if (session.policy.maxSpendCu !== null && session.policy.maxSpendCu > 0) {
    const ratio = session.estimatedSpendCu / session.policy.maxSpendCu;
    if (ratio >= 1) {
      shouldStop = true;
      stopReason = stopReason ?? `已达本次会话 CU 消费上限（${session.policy.maxSpendCu} CU）`;
    } else if (ratio >= 0.8) {
      warnings.push(
        `本次估算花费已达 ${session.estimatedSpendCu.toFixed(2)} / ${session.policy.maxSpendCu} CU`,
      );
    }
  }

  if (session.policy.minBalanceCu !== null) {
    if (!usage || usage.balanceCu === null || usage.stale) {
      warnings.push('CU 余额数据过期，请刷新以保障余额下限守卫准确');
    } else if (usage.balanceCu <= session.policy.minBalanceCu) {
      shouldStop = true;
      stopReason = stopReason ?? `账号余额（${usage.balanceCu.toFixed(1)} CU）已触及保底下限（${session.policy.minBalanceCu} CU）`;
    } else if (usage.balanceCu <= session.policy.minBalanceCu * 1.25 + 1) {
      warnings.push(`账号剩余 ${usage.balanceCu.toFixed(1)} CU，接近保底下限 ${session.policy.minBalanceCu} CU`);
    }
  }

  if (!session.watchdogArmed && session.autoStopAtMs !== null) {
    warnings.push('仅本机守卫生效（VM 独立看门狗未武装，退出软件后不会自动停卡）');
  }

  return { warnings, shouldStop, stopReason };
}

/**
 * Computes the next auto-stop deadline in either:
 * - `additive` mode (manual UI/CLI `+N` button): adds `durationSec` to `max(now, currentDeadline)`
 * - `sliding` mode (automated workload keepalive heartbeat): ensures deadline is at least `now + durationSec`
 *   without compounding indefinitely on every tick.
 */
export function computeNextAutoStopDeadline(opts: {
  nowMs: number;
  currentAutoStopAtMs: number | null;
  durationSec: number;
  mode: 'additive' | 'sliding';
}): number {
  const safeSec = Math.max(300, Math.min(86_400, Math.round(opts.durationSec)));
  if (opts.mode === 'sliding') {
    const floorMs = opts.nowMs + safeSec * 1000;
    return opts.currentAutoStopAtMs !== null ? Math.max(opts.currentAutoStopAtMs, floorMs) : floorMs;
  }
  const baseMs = Math.max(opts.nowMs, opts.currentAutoStopAtMs ?? opts.nowMs);
  return baseMs + safeSec * 1000;
}

export interface CostGuardDeps {
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  getProxyUrl?: () => string;
  accounts: AccountStore;
  ledger: ColabLedgerStore;
  execRunner: ColabExecRunner;
  getAccountUsage: (accountId: string) => AccountUsageSnapshot | null;
  closeTunnelsForSession: (sessionName: string) => Promise<void>;
  onEndpointStopped?: (accountId: string, endpoint: string) => void;
  onNotify: (level: 'info' | 'warning' | 'error', title: string, body: string) => void;
}

export class ComputeSessionChangedError extends Error {
  readonly code = 'compute_session_changed';
  constructor() { super('已核准会话无法确认'); }
}

export class ColabCostGuard {
  private readonly stoppingEndpoints = new Set<string>();

  constructor(private readonly deps: CostGuardDeps) {}

  async runGuardRound(): Promise<void> {
    const now = Date.now();
    const stops: Promise<void>[] = [];
    for (const rec of this.deps.ledger.listManaged()) {
      const usage = this.deps.getAccountUsage(rec.accountId);
      const evalRes = evaluateSessionCostGuard({ session: rec, usage, nowMs: now });
      this.deps.ledger.patchManaged(rec.endpoint, { guardWarnings: evalRes.warnings }, rec.accountId);

      if (evalRes.shouldStop) {
        const stopKey = `${rec.accountId}:${rec.endpoint}`;
        if (this.stoppingEndpoints.has(stopKey)) continue;
        this.stoppingEndpoints.add(stopKey);
        this.deps.onNotify('warning', `计费守卫触发停卡：${rec.name}`, evalRes.stopReason || '已达到预设安全上限');
        stops.push(
          this.stopSession({ name: rec.name, endpoint: rec.endpoint, accountId: rec.accountId }, 'cost_guard')
            .catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              this.deps.ledger.patchManaged(rec.endpoint, { guardStopError: msg }, rec.accountId);
              this.deps.onNotify('error', `计费守卫停卡失败：${rec.name}`, `云卡可能仍在计费，请手动停卡：${msg}`);
            })
            .finally(() => {
              this.stoppingEndpoints.delete(stopKey);
            }),
        );
      }
    }
    if (stops.length > 0) await Promise.allSettled(stops);
  }

  async extendSession(
    nameOrEp: string,
    accountId?: string,
    bySec?: number,
    mode: 'additive' | 'sliding' = 'additive',
  ): Promise<{ ok: boolean; autoStopAtMs: number | null; message?: string }> {
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) return { ok: false, autoStopAtMs: null, message: '仅已纳管会话支持自动停卡续期' };

    // Sliding keepalive must NEVER silently re-arm an explicitly unlimited session
    if (mode === 'sliding' && rec.autoStopAtMs === null) {
      return { ok: true, autoStopAtMs: null };
    }

    const defaultSec = this.deps.ledger.getDefaults().maxRuntimeSec ?? 7200;
    let durationSec = defaultSec;
    if (bySec !== undefined) {
      if (typeof bySec !== 'number' || !Number.isFinite(bySec) || bySec <= 0) {
        throw new Error('续期时长必须是大于 0 的有效秒数');
      }
      durationSec = bySec;
    }

    const nextAutoStopAtMs = computeNextAutoStopDeadline({
      nowMs: Date.now(),
      currentAutoStopAtMs: rec.autoStopAtMs,
      durationSec,
      mode,
    });

    // In sliding keepalive mode, skip unnecessary remote exec if deadline didn't actually move by >= 5 min
    if (mode === 'sliding' && rec.autoStopAtMs !== null && rec.watchdogArmed && nextAutoStopAtMs - rec.autoStopAtMs < 300_000) {
      return { ok: true, autoStopAtMs: rec.autoStopAtMs };
    }

    let armed = rec.watchdogArmed;
    if (armed) {
      armed = await this.deps.execRunner.updateWatchdogConfig(rec.name, rec.accountId, {
        deadline_epoch: nextAutoStopAtMs / 1000,
        cancelled: false,
      });
    }
    if (!armed) {
      armed = await this.deps.execRunner.deployWatchdog(rec.name, rec.accountId, this.deps.pluginRootDir, {
        deadlineEpoch: nextAutoStopAtMs / 1000,
        idleTimeoutSec: rec.policy.idleTimeoutSec,
        graceSec: rec.policy.winddownGraceSec,
      });
    }
    this.deps.ledger.patchManaged(rec.endpoint, { autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed }, rec.accountId);
    return { ok: true, autoStopAtMs: nextAutoStopAtMs };
  }

  async setAutoStop(
    nameOrEp: string,
    accountId: string | undefined,
    inSec: number,
  ): Promise<{ ok: boolean; autoStopAtMs: number; watchdogArmed: boolean }> {
    if (typeof inSec !== 'number' || !Number.isFinite(inSec) || inSec <= 0) {
      throw new Error('自动停卡倒计时必须是大于 0 的有效秒数');
    }
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) throw new Error('找不到对应的已纳管会话');
    const safeSec = Math.max(300, Math.min(86_400, Math.round(inSec)));
    const nextAutoStopAtMs = Date.now() + safeSec * 1000;
    const armed = await this.deps.execRunner.deployWatchdog(rec.name, rec.accountId, this.deps.pluginRootDir, {
      deadlineEpoch: nextAutoStopAtMs / 1000,
      idleTimeoutSec: rec.policy.idleTimeoutSec,
      graceSec: rec.policy.winddownGraceSec,
    });
    this.deps.ledger.patchManaged(
      rec.endpoint,
      { autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed, policy: { ...rec.policy, maxRuntimeSec: safeSec } },
      rec.accountId,
    );
    return { ok: true, autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed };
  }

  async cancelAutoStop(nameOrEp: string, accountId?: string): Promise<{ ok: boolean }> {
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) throw new Error('找不到对应的已纳管会话');
    const keepIdleWatchdog = rec.policy.idleTimeoutSec !== null && rec.policy.idleTimeoutSec > 0;
    if (rec.watchdogArmed) {
      const updated = await this.deps.execRunner.updateWatchdogConfig(
        rec.name,
        rec.accountId,
        keepIdleWatchdog ? { deadline_epoch: null, cancelled: false } : { deadline_epoch: null, cancelled: true },
      );
      if (!updated) {
        throw new Error('无法更新云端 VM 看门狗配置，原定时停卡可能仍在生效，请检查连接后重试');
      }
    }
    this.deps.ledger.patchManaged(
      rec.endpoint,
      {
        autoStopAtMs: null,
        watchdogArmed: keepIdleWatchdog ? rec.watchdogArmed : false,
        policy: { ...rec.policy, maxRuntimeSec: null },
      },
      rec.accountId,
    );
    return { ok: true };
  }

  /** Exit confirmation uses the approved account and immutable remote endpoint. */
  async stopConfirmedSession({ session, expectedActiveAccountId, deadlineMs, signal }: ComputeConfirmedRelease): Promise<void> {
    const { accountId, endpoint, hardware, gpuName, name, startedAt, id } = session;
    const mayDispatch = () => {
      if (signal.aborted || Date.now() >= deadlineMs || !expectedActiveAccountId ||
          this.deps.accounts.isOAuthInProgress() || this.deps.accounts.getActiveAccountId() !== expectedActiveAccountId ||
          !this.deps.accounts.listSaved().some((account) => account.id === accountId) ||
          session.unmanaged || session.reused || session.status !== 'running' || id !== name || isG4Tier(hardware, gpuName)) return false;
      const matches = this.deps.ledger.listManaged().filter((rec) =>
        rec.accountId === accountId && (rec.endpoint === endpoint || rec.name === name || rec.name === endpoint));
      const match = matches[0];
      return matches.length === 1 && match !== undefined && match.name === name && match.endpoint === endpoint &&
        match.startedAtMs === Date.parse(startedAt) && match.hardware === hardware.toUpperCase() &&
        (match.gpuName ?? match.hardware).trim().toUpperCase() === (gpuName ?? hardware).trim().toUpperCase() &&
        !isG4Tier(match.hardware, match.gpuName) &&
        !this.deps.ledger.listPendingAllocations().some((item) =>
          item.accountId === accountId && (item.endpoint === endpoint || item.sessionName === name));
    };
    const stopKey = accountId + ':' + endpoint;
    if (!mayDispatch() || this.stoppingEndpoints.has(stopKey)) throw new ComputeSessionChangedError();
    this.stoppingEndpoints.add(stopKey);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const pending = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => { expired = true; reject(new ComputeSessionChangedError()); }, Math.max(0, deadlineMs - Date.now()));
    });
    const operation = this.deps.accounts.slotLock.acquireRead(async () => {
      if (expired || !mayDispatch()) throw new ComputeSessionChangedError();
      // Once dispatched, wait for the result. The helper separately enforces
      // the same deadline and identity before issuing the irreversible call.
      const result = await this.deps.accounts.callHelper(
        'unassign-confirmed', [accountId, endpoint, hardware.toUpperCase(), expectedActiveAccountId!, String(deadlineMs)],
        undefined, 30_000, { check: () => !expired && mayDispatch(), onDispatch: () => clearTimeout(deadline) },
      );
      if (!result.ok) {
        if (result.error?.kind === 'compute_session_changed') throw new ComputeSessionChangedError();
        throw new Error('停卡结果未能核实');
      }
      this.deps.onEndpointStopped?.(accountId, endpoint);
      const current = this.deps.ledger.getManaged(endpoint, accountId);
      if (current?.endpoint === endpoint && current.startedAtMs === Date.parse(startedAt)) {
        this.deps.ledger.markEnded(endpoint, 'user', accountId);
      }
    });
    try {
      await Promise.race([operation, pending]);
    } finally {
      this.stoppingEndpoints.delete(stopKey);
      clearTimeout(deadline);
    }
  }

  /**
   * Stops ANY runtime across ANY saved account (managed, CLI-created, or browser unmanaged).
   */
  async stopSession(
    target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>,
    reason: 'user' | 'cli' | 'cost_guard' = 'user',
  ): Promise<void> {
    const managed = this.deps.ledger.getManaged(target.endpoint || target.name, target.accountId);
    await this.deps.closeTunnelsForSession(target.name);
    if (managed?.name && managed.name !== target.name) {
      await this.deps.closeTunnelsForSession(managed.name);
    }

    const accountId = target.accountId || managed?.accountId || this.deps.accounts.getActiveAccountId();
    const inferredEndpoint = !target.endpoint && !managed?.endpoint && /^m-s-/i.test(target.name) ? target.name : undefined;
    const endpoint = target.endpoint || managed?.endpoint || inferredEndpoint;
    const activeId = this.deps.accounts.getActiveAccountId();
    const cliSessionName = managed?.name || (!inferredEndpoint ? target.name : undefined);

    let stopped = false;
    // 1. Try `colab stop` when session belongs to active account and has a CLI name
    if (accountId && accountId === activeId && cliSessionName) {
      const stateExpr = buildAccountStatePathExpr(accountId);
      const r = await this.deps.accounts.slotLock.acquireRead(() =>
        runWslScript(
          this.deps.getDistro(),
          `${buildColabResolveSnippet(this.deps.getColabPath(), this.deps.getPythonPath(), this.deps.getProxyUrl?.())}
STATE=${stateExpr}
if [ -f "$STATE" ]; then "$NOVA_COLAB" --config "$STATE" stop -s ${shellQuote(cliSessionName)}; else "$NOVA_COLAB" stop -s ${shellQuote(cliSessionName)}; fi`,
          { timeoutMs: 45_000 },
        ),
      );
      if (r.ok) stopped = true;
    }

    // 2. Fallback / cross-account / unmanaged VM: direct `helper.unassign(accountId, endpoint)`
    if (!stopped && accountId && endpoint) {
      const u = await this.deps.accounts.callHelper('unassign', [accountId, endpoint], undefined, 30_000);
      if (u.ok || u.error?.kind === 'session_gone') {
        stopped = true;
      } else {
        throw new Error(u.error?.detail || `释放云端实例 ${endpoint} 失败`);
      }
    }

    if (!stopped) {
      throw new Error(`无法定位要停止的云端会话：${target.name}`);
    }

    // 3. Verify endpoint disappeared from assignments (with brief retry for eventual consistency)
    if (accountId && endpoint) {
      let verifiedGone = false;
      let lastVerifyErr = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        const verify = await this.deps.accounts.callHelper<{
          accounts?: { id: string; ok: boolean; assignments?: { endpoint: string }[] }[];
        }>('assignments', [accountId], undefined, 25_000);
        const acc = verify.data?.accounts?.find((a) => a.id === accountId);
        if (!verify.ok || !acc?.ok) {
          lastVerifyErr = verify.error?.detail || '无法获取 Google Colab 分配列表进行核验';
        } else {
          const stillPresent = (acc.assignments ?? []).some((a) => a.endpoint === endpoint);
          if (!stillPresent) {
            verifiedGone = true;
            break;
          }
          lastVerifyErr = `实例 ${endpoint} 仍在 Google Colab 活跃列表中`;
        }
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      if (!verifiedGone) {
        throw new Error(`停卡核验失败：${lastVerifyErr}`);
      }
    }

    if (accountId && endpoint) {
      this.deps.onEndpointStopped?.(accountId, endpoint);
    }
    this.deps.ledger.markEnded(endpoint || target.name, reason, accountId || undefined);
  }
}
