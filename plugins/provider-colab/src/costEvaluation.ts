import type { ManagedSessionRecord } from './ledger.js';
import type { AccountUsageSnapshot } from './usageMath.js';
import { usageAt } from './usageBalances.js';
import { protectsSession, isG4Tier } from './sessionProtection.js';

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
  const { session, nowMs } = opts;
  const usage = opts.usage?.accountId === session.accountId ? usageAt(opts.usage, nowMs) : null;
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

  if (protectsSession(session)) {
    const label = isG4Tier(session.hardware, session.gpuName) ? 'G4' : session.reused ? '复用会话' : '未确认硬件';
    if (stopReason) warnings.push(stopReason);
    warnings.push(label + '不自动停卡，使用期间持续计费');
    if (session.watchdogArmed) warnings.push('旧自动停卡任务尚未确认取消');
    return { warnings, shouldStop: false };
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
