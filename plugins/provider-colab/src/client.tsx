import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import type { ComputeSession, PluginClientHost } from '@stelaxis/plugin-sdk';
import { Button, ErrorState, SegmentedControl, Skeleton } from '@stelaxis/ui';
import { AccountsTab, SwitchAccountModal } from './ui/AccountsTab.js';
import { GuardDefaultsTab } from './ui/GuardDefaultsTab.js';
import { NewSessionModal } from './ui/NewSessionModal.js';
import { QuickExecDrawer } from './ui/QuickExecDrawer.js';
import { SessionsTab } from './ui/SessionsTab.js';
import { SetupChecklist } from './ui/SetupChecklist.js';
import { PoolSummaryCapsule, TopbarWidget, type CooldownEntryView, type PoolSummaryView } from './ui/TopbarWidget.js';
import { NewForwardModal, TunnelsTab } from './ui/TunnelsTab.js';
import type { ColabWorkspaceState, SwitchImpactView } from './ui/types.js';

type WorkspaceStateExt = ColabWorkspaceState & {
  poolSummary?: PoolSummaryView;
  cooldowns?: Record<string, CooldownEntryView>;
};

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [state, setState] = useState<WorkspaceStateExt | null>(null);
  const [poolSummary, setPoolSummary] = useState<PoolSummaryView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState<'sessions' | 'accounts' | 'tunnels' | 'guard'>('sessions');
  const [newSessOpen, setNewSessOpen] = useState(false);
  const [addAccOpen, setAddAccOpen] = useState(false);
  const [forceReplaceOAuth, setForceReplaceOAuth] = useState(false);
  const [execSession, setExecSession] = useState<ComputeSession | null>(null);
  const [fwdModal, setFwdModal] = useState<{ open: boolean; session: ComputeSession | null }>({ open: false, session: null });
  const [switchImpact, setSwitchImpact] = useState<SwitchImpactView | null>(null);
  const [switching, setSwitching] = useState(false);
  const switchBusyRef = useRef(false);
  const switchPreviewRef = useRef<AbortController | null>(null);
  const handledHandoff = useRef<number | null>(null);
  const reqSeqRef = useRef(0);
  const sseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(
    async (fresh = false, showSpinner = fresh) => {
      const seq = ++reqSeqRef.current;
      if (showSpinner) setRefreshing(true);
      try {
        const suffix = fresh ? '?fresh=1' : '';
        const [data, summary] = await Promise.all([
          host.fetchJson<WorkspaceStateExt>(`/api/plugins/${pluginId}/state${suffix}`),
          host.fetchJson<PoolSummaryView>(`/api/plugins/${pluginId}/pool-summary${suffix}`).catch(() => null),
        ]);
        if (seq === reqSeqRef.current) {
          setState(data);
          setPoolSummary(summary ?? data.poolSummary ?? null);
          setLoadError(null);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (seq === reqSeqRef.current) setLoadError(msg);
        if (showSpinner) host.toast('error', '加载失败', msg);
      } finally {
        if (showSpinner && seq === reqSeqRef.current) setRefreshing(false);
      }
    },
    [host, pluginId],
  );

  useEffect(() => {
    void load(false, true);
    const unsub = host.subscribe((ev) => {
      const relevant =
        (ev.type === 'compute.changed' && ev.providerId === pluginId) ||
        (ev.type === 'settings.changed' && ev.scope === pluginId);
      if (!relevant) return;
      if (sseTimerRef.current) clearTimeout(sseTimerRef.current);
      sseTimerRef.current = setTimeout(() => { sseTimerRef.current = null; void load(false, false); }, 300);
    });
    return () => {
      unsub();
      if (sseTimerRef.current) clearTimeout(sseTimerRef.current);
    };
  }, [host, load, pluginId]);

  const requestSwitchAccount = useCallback(async (accountId: string) => {
    if (switchBusyRef.current) return;
    switchPreviewRef.current?.abort();
    const controller = new AbortController();
    switchPreviewRef.current = controller;
    setSwitchImpact(null);
    try {
      const res = await host.fetchJson<{ impact: SwitchImpactView }>(`/api/plugins/${pluginId}/accounts/switch-preview`, {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({ accountId }),
      });
      if (!controller.signal.aborted && res.impact?.targetAccount.id === accountId) setSwitchImpact(res.impact);
    } catch (err) {
      if (!controller.signal.aborted) host.toast('error', '预览切号失败', err instanceof Error ? err.message : String(err));
    } finally {
      if (switchPreviewRef.current === controller) switchPreviewRef.current = null;
    }
  }, [host, pluginId]);

  useEffect(() => () => switchPreviewRef.current?.abort(), [host, pluginId]);

  useEffect(() => {
    const request = host.handoff;
    if (!request || request.kind !== 'spotlight.account' || handledHandoff.current === request.id || !state || switchBusyRef.current) return;
    handledHandoff.current = request.id;
    setTab('accounts');
    const id = request.payload.accountId;
    if (typeof id !== 'string' || !id.trim()) return;
    const account = state.overview.accounts.find((entry) => entry.id === id);
    if (!account) { host.toast('warning', '算力账号已失效', '请重新选择账号'); return; }
    if (!account.active) void requestSwitchAccount(id);
  }, [host, requestSwitchAccount, state, switching]);

  const confirmSwitch = async () => {
    if (!switchImpact || switchBusyRef.current) return;
    switchBusyRef.current = true;
    setSwitching(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/switch-account`, {
        method: 'POST',
        body: JSON.stringify({ accountId: switchImpact.targetAccount.id }),
      });
      host.toast('success', '已切换账号', switchImpact.targetAccount.email);
      setSwitchImpact(null);
      await load(true, true);
    } catch (err) {
      host.toast('error', '切号失败', err instanceof Error ? err.message : String(err));
    } finally {
      switchBusyRef.current = false;
      setSwitching(false);
    }
  };

  const env = state?.environment;
  const ov = state?.overview;
  const hasAccount = Boolean(ov && ov.accounts.length > 0 && ov.activeAccountId);
  const setupReady = Boolean(env?.wslOk && env.shellToolsOk && env.cliOk && (env.patchOk || env.patchState === 'legacy_active') && hasAccount);
  const keyringBroken = Boolean(state?.slotStatus && (!state.slotStatus.keyringAvailable || !state.slotStatus.ok));
  const hasAnomaly = Boolean(env && (env.networkOk === false || !env.patchOk || keyringBroken));
  const derivedSummary: PoolSummaryView | null =
    poolSummary ??
    (ov && env
      ? {
          ready: setupReady,
          totalBalanceCu: ov.totalBalanceCu ?? null,
          burnRatePerHour: ov.totalBurnRateCuPerHour ?? null,
          activeSessionsCount: ov.sessions.length,
          proxyMode: env.proxyMode ?? (env.networkOk === false ? 'unreachable' : 'direct'),
          activeAccountEmail: ov.activeAccountEmail ?? null,
          activeAccountId: ov.activeAccountId ?? null,
          accountsCount: ov.accounts.length,
          issueSummary: env.networkOk === false ? env.networkDetail ?? '网络异常' : null,
        }
      : null);

  return (
    <div className="max-w-6xl mx-auto px-6 py-6 space-y-5 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold tracking-tight">云端算力</h1>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="secondary" disabled={refreshing} onClick={() => void load(true, true)}>
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            刷新
          </Button>
          <Button variant="primary" disabled={!setupReady} onClick={() => setNewSessOpen(true)}>
            <Plus className="w-3.5 h-3.5" />
            新建会话
          </Button>
        </div>
      </div>

      {!state ? (
        <div style={{ background: 'var(--stelaxis-surface-elevated)', border: '1px solid var(--stelaxis-border)' }} className="rounded-2xl p-8 text-center space-y-3">
          {loadError ? <ErrorState title="暂无法读取云端算力" description={loadError} onRetry={() => void load(true, true)} />
            : <Skeleton lines={4} label="正在检查云端算力" />}
        </div>
      ) : null}

      {state && (!setupReady || hasAnomaly) ? (
        <SetupChecklist
          mode={setupReady ? 'banner' : 'full'}
          issueSummary={poolSummary?.issueSummary ?? null}
          host={host}
          pluginId={pluginId}
          env={state.environment}
          slotStatus={state.slotStatus}
          cliInstall={state.cliInstall}
          hasAccount={hasAccount}
          onRefresh={() => void load(true, true)}
          onOpenAddAccount={(forceReplace = false) => { setForceReplaceOAuth(forceReplace); setTab('accounts'); setAddAccOpen(true); }}
          onAdoptCli={async () => {
            try {
              await host.fetchJson(`/api/plugins/${pluginId}/accounts/adopt`, { method: 'POST', body: '{}' });
              host.toast('success', '已认领账号');
              await load(true, true);
            } catch (err) {
              host.toast('error', '认领失败', err instanceof Error ? err.message : String(err));
            }
          }}
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <PoolSummaryCapsule
          host={host} pluginId={pluginId} summary={derivedSummary}
          accounts={ov?.accounts} cooldowns={state?.cooldowns} activeTunnelsCount={ov?.forwards.length}
          onRefresh={() => void load(true, true)} onRequestSwitch={(id) => void requestSwitchAccount(id)} align="left"
        />
        <SegmentedControl
          value={tab}
          onChange={(v) => setTab(v as typeof tab)}
          options={[
            { value: 'sessions', label: `会话 ${ov?.sessions.length ?? 0}` },
            { value: 'accounts', label: `账号 ${ov?.accounts.length ?? 0}` },
            { value: 'tunnels', label: `隧道 ${ov?.forwards.length ?? 0}` },
            { value: 'guard', label: '守卫' },
          ]}
        />
      </div>

      {state ? (
        tab === 'sessions' ? (
          <SessionsTab
            host={host} pluginId={pluginId} setupReady={setupReady}
            accounts={state.overview.accounts} sessions={state.overview.sessions} forwards={state.overview.forwards}
            activeProvisions={state.activeProvisions} pendingAllocations={state.pendingAllocations} recentlyEnded={state.recentlyEnded}
            defaultExtendMin={Math.round((state.defaults.maxRuntimeSec ?? 7200) / 60)}
            onRefresh={() => void load(false, false)} onOpenNewSession={() => setNewSessOpen(true)}
            onOpenQuickExec={(s) => setExecSession(s)} onOpenForward={(s) => setFwdModal({ open: true, session: s })}
            onSwitchAccount={(id) => void requestSwitchAccount(id)}
          />
        ) : tab === 'accounts' ? (
          <AccountsTab
            host={host} pluginId={pluginId}
            accounts={state.overview.accounts} cooldowns={state.cooldowns} sessions={state.overview.sessions}
            totalBalanceCu={state.overview.totalBalanceCu} totalBurnRateCuPerHour={state.overview.totalBurnRateCuPerHour}
            slotStatus={state.slotStatus} pendingOAuth={state.pendingOAuth}
            addModalOpen={addAccOpen} forceReplaceOAuth={forceReplaceOAuth}
            onOpenAddModal={(forceReplace = false) => { setForceReplaceOAuth(forceReplace); setAddAccOpen(true); }}
            onCloseAddModal={() => { setAddAccOpen(false); setForceReplaceOAuth(false); }}
            onRefresh={() => void load(true, true)} onRequestSwitch={(id) => void requestSwitchAccount(id)}
          />
        ) : tab === 'tunnels' ? (
          <TunnelsTab
            host={host} pluginId={pluginId} sessions={state.overview.sessions} forwards={state.overview.forwards}
            onRefresh={() => void load(false, false)} onOpenModal={() => setFwdModal({ open: true, session: null })}
          />
        ) : (
          <GuardDefaultsTab host={host} pluginId={pluginId} defaults={state.defaults} onUpdated={() => void load(false, false)} />
        )
      ) : null}

      {state ? (
        <>
          <NewSessionModal open={newSessOpen} onClose={() => setNewSessOpen(false)} host={host} pluginId={pluginId} defaults={state.defaults} onStarted={() => void load(false, false)} />
          <QuickExecDrawer session={execSession} onClose={() => setExecSession(null)} host={host} pluginId={pluginId} />
          <NewForwardModal
            open={fwdModal.open} defaultSession={fwdModal.session} sessions={state.overview.sessions}
            activeAccountId={state.overview.activeAccountId} host={host} pluginId={pluginId}
            onClose={() => setFwdModal({ open: false, session: null })} onCreated={() => void load(false, false)}
          />
          <SwitchAccountModal impact={switchImpact} busy={switching} onClose={() => {
            if (switchBusyRef.current) return;
            switchPreviewRef.current?.abort();
            setSwitchImpact(null);
          }} onConfirm={() => void confirmSwitch()} />
        </>
      ) : null}
    </div>
  );
};

export default { Page, TopbarWidget };
