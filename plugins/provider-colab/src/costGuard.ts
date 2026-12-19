import type { ComputeSession } from '@nova/plugin-sdk';
import type { ColabExecRunner } from './execRunner.js';
import type { AccountStore } from './accountStore.js';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import type { AccountUsageSnapshot } from './usageTracker.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet } from './wslHost.js';
import { runWslScript, shellQuote } from './wslTransport.js';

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

export interface CostGuardDeps {
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  accounts: AccountStore;
  ledger: ColabLedgerStore;
  execRunner: ColabExecRunner;
  getAccountUsage: (accountId: string) => AccountUsageSnapshot | null;
  closeTunnelsForSession: (sessionName: string) => Promise<void>;
  onNotify: (level: 'info' | 'warning' | 'error', title: string, body: string) => void;
}

export class ColabCostGuard {
  constructor(private readonly deps: CostGuardDeps) {}

  async runGuardRound(): Promise<void> {
    const now = Date.now();
    for (const rec of this.deps.ledger.listManaged()) {
      const usage = this.deps.getAccountUsage(rec.accountId);
      const evalRes = evaluateSessionCostGuard({ session: rec, usage, nowMs: now });
      this.deps.ledger.patchManaged(rec.endpoint, { guardWarnings: evalRes.warnings }, rec.accountId);

      if (evalRes.shouldStop) {
        this.deps.onNotify('warning', `计费守卫触发停卡：${rec.name}`, evalRes.stopReason || '已达到预设安全上限');
        try {
          await this.stopSession(
            { name: rec.name, endpoint: rec.endpoint, accountId: rec.accountId },
            'cost_guard',
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.deps.ledger.patchManaged(rec.endpoint, { guardStopError: msg }, rec.accountId);
          this.deps.onNotify('error', `计费守卫停卡失败：${rec.name}`, `云卡可能仍在计费，请手动停卡：${msg}`);
        }
      }
    }
  }

  async extendSession(nameOrEp: string, accountId?: string, bySec?: number): Promise<{ ok: boolean; autoStopAtMs: number | null; message?: string }> {
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) return { ok: false, autoStopAtMs: null, message: '仅已纳管会话支持自动停卡续期' };
    const addSec = bySec ?? this.deps.ledger.getDefaults().maxRuntimeSec ?? 7200;
    const baseMs = Math.max(Date.now(), rec.autoStopAtMs ?? Date.now());
    const nextAutoStopAtMs = baseMs + addSec * 1000;

    let armed = rec.watchdogArmed;
    if (armed) {
      armed = await this.deps.execRunner.updateWatchdogConfig(rec.name, rec.accountId, {
        deadline_epoch: nextAutoStopAtMs / 1000,
        cancelled: false,
      });
    } else {
      armed = await this.deps.execRunner.deployWatchdog(rec.name, rec.accountId, this.deps.pluginRootDir, {
        deadlineEpoch: nextAutoStopAtMs / 1000,
        idleTimeoutSec: rec.policy.idleTimeoutSec,
        graceSec: rec.policy.winddownGraceSec,
      });
    }
    this.deps.ledger.patchManaged(rec.endpoint, { autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed }, rec.accountId);
    return { ok: true, autoStopAtMs: nextAutoStopAtMs };
  }

  async setAutoStop(nameOrEp: string, accountId: string | undefined, inSec: number): Promise<{ ok: boolean; autoStopAtMs: number }> {
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) throw new Error('找不到对应的已纳管会话');
    const nextAutoStopAtMs = Date.now() + Math.max(300, inSec) * 1000;
    const armed = await this.deps.execRunner.deployWatchdog(rec.name, rec.accountId, this.deps.pluginRootDir, {
      deadlineEpoch: nextAutoStopAtMs / 1000,
      idleTimeoutSec: rec.policy.idleTimeoutSec,
      graceSec: rec.policy.winddownGraceSec,
    });
    this.deps.ledger.patchManaged(
      rec.endpoint,
      { autoStopAtMs: nextAutoStopAtMs, watchdogArmed: armed, policy: { ...rec.policy, maxRuntimeSec: inSec } },
      rec.accountId,
    );
    return { ok: true, autoStopAtMs: nextAutoStopAtMs };
  }

  async cancelAutoStop(nameOrEp: string, accountId?: string): Promise<{ ok: boolean }> {
    const rec = this.deps.ledger.getManaged(nameOrEp, accountId);
    if (!rec) throw new Error('找不到对应的已纳管会话');
    if (rec.watchdogArmed) {
      await this.deps.execRunner.updateWatchdogConfig(rec.name, rec.accountId, { cancelled: true }).catch(() => {});
    }
    this.deps.ledger.patchManaged(
      rec.endpoint,
      { autoStopAtMs: null, watchdogArmed: false, policy: { ...rec.policy, maxRuntimeSec: null } },
      rec.accountId,
    );
    return { ok: true };
  }

  /**
   * Stops ANY runtime across ANY saved account (managed, CLI-created, or browser unmanaged).
   */
  async stopSession(
    target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>,
    reason: 'user' | 'cli' | 'cost_guard' = 'user',
  ): Promise<void> {
    await this.deps.closeTunnelsForSession(target.name);
    const managed = this.deps.ledger.getManaged(target.endpoint || target.name, target.accountId);
    const accountId = target.accountId || managed?.accountId || this.deps.accounts.getActiveAccountId();
    const endpoint = target.endpoint || managed?.endpoint;
    const activeId = this.deps.accounts.getActiveAccountId();

    let stopped = false;
    // 1. Try `colab stop` when session belongs to active account and has a CLI name
    if (accountId && accountId === activeId && managed?.name) {
      const stateExpr = buildAccountStatePathExpr(accountId);
      const r = await this.deps.accounts.slotLock.acquireRead(() =>
        runWslScript(
          this.deps.getDistro(),
          `${buildColabResolveSnippet(this.deps.getColabPath(), this.deps.getPythonPath())}
STATE=${stateExpr}
if [ -f "$STATE" ]; then "$NOVA_COLAB" --config "$STATE" stop -s ${shellQuote(managed.name)}; else "$NOVA_COLAB" stop -s ${shellQuote(managed.name)}; fi`,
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

    // 3. Verify endpoint disappeared from assignments
    if (accountId && endpoint) {
      const verify = await this.deps.accounts.callHelper<{
        accounts?: { id: string; ok: boolean; assignments?: { endpoint: string }[] }[];
      }>('assignments', [accountId], undefined, 25_000);
      const list = verify.data?.accounts?.find((a) => a.id === accountId)?.assignments ?? [];
      if (list.some((a) => a.endpoint === endpoint)) {
        throw new Error(`停卡核验失败：实例 ${endpoint} 仍在 Google Colab 活跃列表中`);
      }
    }

    this.deps.ledger.markEnded(endpoint || target.name, reason, accountId || undefined);
  }
}
