import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Cpu, Sparkles } from 'lucide-react';
import type { ComputeAccount, ComputeOverview, PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, isTopOverlay, Skeleton, StatusDot, useOverlayLayer } from '@nova/ui';

export interface PoolSummaryView {
  ready: boolean;
  totalBalanceCu: number | null;
  burnRatePerHour: number | null;
  activeSessionsCount: number;
  proxyMode: 'direct' | 'custom_proxy' | 'windows_bridge' | 'unreachable';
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
  align?: 'left' | 'right';
}

export function formatCooldownBadge(cooldownUntilMs?: number): string | null {
  if (typeof cooldownUntilMs !== 'number') return null;
  const remMs = cooldownUntilMs - Date.now();
  return remMs > 0 ? `冷却 ${Math.max(1, Math.ceil(remMs / 60_000))}m` : null;
}

export const PoolSummaryCapsule: React.FC<PoolSummaryCapsuleProps> = ({
  host, pluginId, summary, accounts: providedAccounts, cooldowns, activeTunnelsCount,
  onRefresh, onRequestSwitch, showOpenPage = false, align = 'right',
}) => {
  const [open, setOpen] = useState(false);
  const [lazyOverview, setLazyOverview] = useState<ComputeOverview | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const [autoSelecting, setAutoSelecting] = useState(false);
  const autoSelectPending = useRef(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listScope = useRef<AbortController | null>(null);
  const panelId = useId();
  const loadLazyOverview = useCallback(async (signal: AbortSignal) => {
    if (providedAccounts) return;
    setLoadingList(true);
    setListFailed(false);
    try {
      const report = await host.fetchJson<ComputeOverview>(`/api/plugins/${pluginId}/overview`, { signal });
      if (!signal.aborted) setLazyOverview(report);
    } catch {
      if (!signal.aborted) { setLazyOverview(null); setListFailed(true); }
    } finally {
      if (!signal.aborted) setLoadingList(false);
    }
  }, [host, pluginId, providedAccounts]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    listScope.current = controller;
    if (!providedAccounts) void loadLazyOverview(controller.signal);
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && isTopOverlay(wrapRef.current) && !wrapRef.current.contains(e.target as Node)
          && !(e.target as Element | null)?.closest?.('[data-open-spotlight]')) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => {
      controller.abort();
      if (listScope.current === controller) listScope.current = null;
      window.removeEventListener('mousedown', onDown);
    };
  }, [open, providedAccounts, loadLazyOverview]);

  useOverlayLayer({
    open, containerRef: wrapRef, trapFocus: false, autoFocus: false,
    onKeyDown: (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
    },
  });

  const accounts: AccountWithCooldown[] = providedAccounts ?? lazyOverview?.accounts ?? [];
  const activeCount = summary?.activeSessionsCount ?? lazyOverview?.sessions.length ?? 0;
  const tunnelsCount = activeTunnelsCount ?? summary?.activeTunnelsCount ?? lazyOverview?.forwards.length ?? 0;
  const burnRate = summary?.burnRatePerHour ?? lazyOverview?.totalBurnRateCuPerHour ?? null;
  const cuValue =
    typeof summary?.totalBalanceCu === 'number'
      ? summary.totalBalanceCu
      : typeof summary?.activeAccountBalanceCu === 'number'
        ? summary.activeAccountBalanceCu
        : null;

  const tone = !summary
    ? 'idle'
    : !summary.ready || summary.proxyMode === 'unreachable'
      ? 'warning'
      : activeCount > 0 || summary.activeAccountEmail
        ? 'active'
        : 'idle';
  const statusText = !summary
    ? '云端检测中'
    : summary.proxyMode === 'unreachable'
      ? '云端异常'
      : !summary.ready
        ? '云端待配置'
        : activeCount > 0
          ? `云端 ${activeCount} 卡`
          : '云端就绪';
  const statusDetail = summary?.proxyMode === 'unreachable' ? 'Colab 网络异常' : statusText;
  const requestSwitch = (accountId: string) => {
    setOpen(false);
    if (onRequestSwitch) {
      onRequestSwitch(accountId);
    } else {
      host.navigate(`/p/${pluginId}`, { kind: 'spotlight.account', payload: { accountId } });
    }
  };

  const handleAutoSelect = async () => {
    const scope = listScope.current;
    if (!scope || scope.signal.aborted || autoSelectPending.current) return;
    autoSelectPending.current = true;
    setAutoSelecting(true);
    try {
      const res = await host.fetchJson<AutoSelectResponseView>(`/api/plugins/${pluginId}/accounts/auto-select`, {
        method: 'POST',
        signal: scope.signal,
        body: JSON.stringify({ dryRun: true }),
      });
      if (scope.signal.aborted || !isTopOverlay(wrapRef.current)) return;
      if (res.ok) {
        if (res.accountId && !accounts.find((account) => account.id === res.accountId)?.active) requestSwitch(res.accountId);
        else { host.toast('info', '当前已是最佳账号', res.reason); onRefresh(); }
      } else {
        host.toast('warning', '未切换账号', res.reason);
      }
    } catch (err) {
      if (scope.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      host.toast(msg.includes('隧道') ? 'warning' : 'error', '智能选号失败', msg);
    } finally {
      autoSelectPending.current = false;
      setAutoSelecting(false);
    }
  };

  return (
    <div ref={wrapRef} className="relative flex items-center gap-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`云端算力详情，${statusDetail}`}
        title={statusDetail}
        onClick={() => setOpen((v) => !v)}
        style={{ background: 'var(--nova-surface-elevated)', border: '1px solid var(--nova-border)' }}
        className="h-8 px-3 rounded-full inline-flex items-center gap-1.5 text-xs hover:border-[var(--nova-border-strong)] transition-colors cursor-pointer shrink-0"
      >
        <StatusDot tone={tone} pulse={activeCount > 0} />
        <span className="tabular-nums font-medium whitespace-nowrap">{statusText}</span>
        <ChevronDown className={`w-3 h-3 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {cuValue !== null && <span title="可用算力额度" className="text-xs tabular-nums whitespace-nowrap text-[var(--nova-text-secondary)]">{cuValue.toFixed(1)} CU</span>}

      {open ? (
        <div
          id={panelId}
          role="region"
          aria-label="云端算力详情"
          style={{ background: 'var(--nova-surface-elevated)', border: '1px solid var(--nova-border)', boxShadow: 'var(--nova-shadow-md)' }}
          className={`absolute top-full ${align === 'left' ? 'left-0' : 'right-0'} mt-1.5 w-72 max-w-[calc(100vw-1rem)] rounded-2xl p-3 z-50 space-y-2.5`}
        >
          <div className="flex items-center justify-between text-xs pb-2" style={{ borderBottom: '1px solid var(--nova-border)' }}>
            <span className="font-semibold flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5" style={{ color: 'var(--nova-accent)' }} />
              云端算力
            </span>
            {typeof burnRate === 'number' && burnRate > 0 ? (
              <span className="tabular-nums text-[11px]" style={{ color: 'var(--nova-amber)' }}>{burnRate.toFixed(2)} CU/h</span>
            ) : null}
          </div>

          {summary?.issueSummary ? (
            <div style={{ background: 'color-mix(in srgb, var(--nova-amber) 9%, var(--nova-surface-elevated))', color: 'var(--nova-amber)' }}
              className="rounded-lg px-2.5 py-1.5 text-xs [overflow-wrap:anywhere]">
              {summary.issueSummary}
            </div>
          ) : null}

          {loadingList && accounts.length === 0 ? (
            <Skeleton lines={2} label="加载账号" />
          ) : !providedAccounts && listFailed ? (
            <div className="flex items-center justify-between gap-2 text-xs" role="alert">
              暂无法读取账号
              <Button size="sm" onClick={() => { if (listScope.current) void loadLazyOverview(listScope.current.signal); }}>重试</Button>
            </div>
          ) : accounts.length > 0 ? (
            <div className="space-y-1 max-h-44 overflow-y-auto">
              {accounts.map((a) => {
                const cd = formatCooldownBadge(cooldowns?.[a.id]?.untilMs ?? a.cooldownUntilMs);
                return (
                  <button
                    key={a.id}
                    type="button"
                    disabled={autoSelecting || a.active}
                    onClick={() => { if (!autoSelectPending.current) requestSwitch(a.id); }}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 hover:bg-[var(--nova-surface-hover)] disabled:opacity-90 cursor-pointer"
                  >
                    <span className="flex items-start gap-1.5 min-w-0">
                      {a.active ? <Check className="w-3 h-3 shrink-0" style={{ color: 'var(--nova-accent)' }} /> : <span className="w-3 shrink-0" />}
                      <span className="[overflow-wrap:anywhere]">{a.email || a.label}</span>
                      {cd ? <Badge tone="warning" className="shrink-0">{cd}</Badge> : null}
                    </span>
                    <span className="tabular-nums shrink-0 text-xs" style={{ color: 'var(--nova-text-muted)' }}>
                      {typeof a.balanceCu === 'number' ? `${a.balanceCu.toFixed(1)} CU` : '—'}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="text-[11px] py-2 text-center" style={{ color: 'var(--nova-text-muted)' }}>暂无账号</div>
          )}

          <div className="pt-2 flex gap-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
            <Button variant="secondary" size="sm" className="flex-1" disabled={autoSelecting || accounts.length === 0} onClick={() => void handleAutoSelect()}>
              <Sparkles className="w-3.5 h-3.5" />
              {autoSelecting ? '选号中…' : '推荐账号'}
            </Button>
            {showOpenPage ? (
              <Button variant="primary" size="sm" className="flex-1" onClick={() => { setOpen(false); host.navigate(`/p/${pluginId}`); }}>
                打开算力
              </Button>
            ) : null}
          </div>
          {tunnelsCount > 0 && <p className="text-xs text-[var(--nova-text-secondary)] tabular-nums">${""}{tunnelsCount} 条活跃隧道</p>}
        </div>
      ) : null}
    </div>
  );
};

export const TopbarWidget: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [summary, setSummary] = useState<PoolSummaryView | null>(null);
  const reqSeqRef = useRef(0);
  const sseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    try {
      const data = await host.fetchJson<PoolSummaryView>(`/api/plugins/${pluginId}/pool-summary`);
      if (seq === reqSeqRef.current) setSummary(data);
    } catch {
      if (seq === reqSeqRef.current) setSummary(null);
    }
  }, [host, pluginId]);

  useEffect(() => {
    void load();
    const unsub = host.subscribe((ev) => {
      const relevant =
        (ev.type === 'compute.changed' && ev.providerId === pluginId) ||
        (ev.type === 'settings.changed' && ev.scope === pluginId);
      if (!relevant) return;
      if (sseTimerRef.current) clearTimeout(sseTimerRef.current);
      sseTimerRef.current = setTimeout(() => { sseTimerRef.current = null; void load(); }, 300);
    });
    return () => {
      unsub();
      if (sseTimerRef.current) clearTimeout(sseTimerRef.current);
    };
  }, [host, load, pluginId]);

  return <PoolSummaryCapsule host={host} pluginId={pluginId} summary={summary} onRefresh={() => void load()} showOpenPage align="right" />;
};
