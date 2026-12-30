import { useEffect, useState } from 'react';
import type { ComputeAccount, PluginClientHost } from '@stelaxis/plugin-sdk';
import { balanceText, poolState, USAGE_STALE_AFTER_MS, type BalanceState } from '../balances.js';

export interface PoolSummaryView {
  ready: boolean;
  totalBalanceCu: number | null;
  balanceState?: BalanceState;
  balanceUpdatedAt?: number | null;
  burnRatePerHour: number | null;
  activeSessionsCount: number;
  proxyMode: 'direct' | 'custom_proxy' | 'windows_bridge' | 'unreachable' | 'unchecked';
  activeAccountEmail: string | null;
  activeAccountId?: string | null;
  activeAccountBalanceCu?: number | null;
  accountsCount?: number;
  activeTunnelsCount?: number;
  issueSummary?: string | null;
}
export interface CooldownEntryView {
  accountId?: string;
  kind?: string;
  untilMs: number;
  reason?: string;
}
export interface AutoSelectResponseView {
  ok: boolean;
  accountId: string | null;
  switched: boolean;
  reason: string;
  activeAccountEmail?: string | null;
  conflictTunnels?: number;
  dryRun?: boolean;
}
export type AccountWithCooldown = ComputeAccount & { cooldownUntilMs?: number };
export interface PoolSummaryCapsuleProps {
  host: PluginClientHost;
  pluginId: string;
  summary: PoolSummaryView | null;
  accounts?: AccountWithCooldown[];
  cooldowns?: Record<string, CooldownEntryView>;
  activeTunnelsCount?: number;
  onRefresh: () => void;
  onRequestSwitch?: (accountId: string) => void;
  showOpenPage?: boolean;
  unavailable?: boolean;
  align?: 'left' | 'right';
}

export function formatCooldownBadge(cooldownUntilMs?: number, nowMs = Date.now()): string | null {
  if (typeof cooldownUntilMs !== 'number') return null;
  const remMs = cooldownUntilMs - nowMs;
  if (cooldownUntilMs >= 8.64e15) return '需重新授权';
  return remMs > 0 ? `冷却 ${Math.max(1, Math.ceil(remMs / 60_000))}m` : null;
}

/** Let visible values expire even while disconnected. This timer does not make a request. */
export function useBalanceClock(accounts: ComputeAccount[], updatedAt?: number | null): number {
  const [, rerender] = useState(0);
  const now = Date.now();
  const deadlines = [...accounts.map((a) => a.usageUpdatedAt), updatedAt]
    .filter((ts): ts is number => typeof ts === 'number' && ts <= now)
    .map((ts) => ts + USAGE_STALE_AFTER_MS).filter((deadline) => deadline > now);
  const cooldownActive = accounts.some((account) => account.cooldownUntilMs && account.cooldownUntilMs > now && account.cooldownUntilMs < 8.64e15);
  const next = cooldownActive ? now + 1000 : deadlines.length ? Math.min(...deadlines) : null;
  useEffect(() => {
    if (!next) return;
    const timer = setTimeout(() => rerender((count) => count + 1), Math.max(1, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next]);
  return now;
}

export function summaryBalanceText(summary: PoolSummaryView, accounts: ComputeAccount[], now: number): string {
  const stamp = summary.balanceUpdatedAt;
  if (stamp != null && (stamp > now || now - stamp >= USAGE_STALE_AFTER_MS)) return '已过期';
  const state = summary.balanceState ?? 'known';
  const visible = accounts.length && state === 'known' ? poolState(accounts, now) : state;
  return balanceText(summary.totalBalanceCu, visible);
}
