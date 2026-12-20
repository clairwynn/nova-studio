import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Plus, ChevronDown, Check, Cpu } from 'lucide-react';
import type { ComputeOverview, ComputeSession, PluginClientHost } from '@nova/plugin-sdk';
import { Button, SegmentedControl, StatusDot } from '@nova/ui';
import { AccountsTab, SwitchAccountModal } from './ui/AccountsTab.js';
import { GuardDefaultsTab } from './ui/GuardDefaultsTab.js';
import { NewSessionModal } from './ui/NewSessionModal.js';
import { QuickExecDrawer } from './ui/QuickExecDrawer.js';
import { SessionsTab } from './ui/SessionsTab.js';
import { SetupChecklist } from './ui/SetupChecklist.js';
import { NewForwardModal, TunnelsTab } from './ui/TunnelsTab.js';
import type { ColabWorkspaceState, SwitchImpactView } from './ui/types.js';

const TopbarWidget: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [ov, setOv] = useState<ComputeOverview | null>(null);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const reqSeqRef = useRef(0);
  const sseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    try {
      const data = await host.fetchJson<ComputeOverview>(`/api/plugins/${pluginId}/overview`);
      if (seq === reqSeqRef.current) setOv(data);
    } catch {
      if (seq === reqSeqRef.current) setOv(null);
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
      sseTimerRef.current = setTimeout(() => {
        sseTimerRef.current = null;
        void load();
      }, 300);
    });
    return () => {
      unsub();
      if (sseTimerRef.current) clearTimeout(sseTimerRef.current);
    };
  }, [host, load, pluginId]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const activeAcc = ov?.accounts.find((a) => a.active);
  const tone = !ov ? 'idle' : !ov.connected ? 'warning' : ov.sessions.length > 0 || activeAcc ? 'active' : 'idle';
  const label = !ov
    ? 'Colab 检测中...'
    : !ov.connected
      ? 'Colab 待引导'
      : !activeAcc
        ? 'Colab 未登录'
        : `${ov.sessions.length > 0 ? `${ov.sessions.length} 卡运行` : 'Colab 就绪'}${
            typeof activeAcc.balanceCu === 'number' ? ` · ${activeAcc.balanceCu.toFixed(1)} CU` : ''
          }`;

  const quickSwitch = async (accountId: string) => {
    const outgoingLive = ov?.sessions.filter((s) => s.accountId === ov.activeAccountId) ?? [];
    const activeTunnels = ov?.forwards ?? [];
    if (outgoingLive.length > 0 || activeTunnels.length > 0) {
      setOpen(false);
      host.toast(
        'warning',
        '切换账号前请先确认影响',
        `当前有 ${outgoingLive.length} 张云卡或 ${activeTunnels.length} 条隧道运行中，请在算力中心「账号与额度」中确认切换。`,
      );
      host.navigate(`/p/${pluginId}`);
      return;
    }
    setSwitching(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/switch-account`, {
        method: 'POST',
        body: JSON.stringify({ accountId }),
      });
      host.toast('success', '已切换 Google 账号');
      setOpen(false);
      await load();
    } catch (err) {
      host.toast('error', '切换账号失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{ background: 'var(--nova-surface-elevated)', border: '1px solid var(--nova-border)' }}
        className="h-7 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-xs hover:border-[var(--nova-border-strong)] transition-colors cursor-pointer"
      >
        <StatusDot tone={tone} pulse={Boolean(ov?.sessions.length)} />
        <span className="tabular-nums font-medium">{label}</span>
        <ChevronDown className="w-3 h-3 opacity-60" />
      </button>

      {open ? (
        <div
          style={{
            background: 'var(--nova-surface-elevated)',
            border: '1px solid var(--nova-border)',
            boxShadow: 'var(--nova-shadow-md)',
          }}
          className="absolute right-0 mt-1.5 w-72 rounded-2xl p-3 z-50 space-y-2.5"
        >
          <div className="flex items-center justify-between text-xs pb-2" style={{ borderBottom: '1px solid var(--nova-border)' }}>
            <span className="font-semibold flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5" style={{ color: 'var(--nova-accent)' }} />
              Google Colab 算力
            </span>
            {typeof ov?.totalBurnRateCuPerHour === 'number' && ov.totalBurnRateCuPerHour > 0 ? (
              <span className="tabular-nums text-[11px]" style={{ color: 'var(--nova-amber)' }}>
                {ov.totalBurnRateCuPerHour.toFixed(2)} CU/h
              </span>
            ) : null}
          </div>

          {ov?.accounts.length ? (
            <div className="space-y-1 max-h-44 overflow-y-auto">
              {ov.accounts.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  disabled={switching || a.active}
                  onClick={() => quickSwitch(a.id)}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 hover:bg-[var(--nova-surface-hover)] disabled:opacity-90 cursor-pointer"
                >
                  <span className="truncate flex items-center gap-1.5">
                    {a.active ? <Check className="w-3 h-3" style={{ color: 'var(--nova-accent)' }} /> : <span className="w-3" />}
                    <span className="truncate">{a.email || a.label}</span>
                  </span>
                  <span className="tabular-nums flex-shrink-0 text-[11px]" style={{ color: 'var(--nova-text-muted)' }}>
                    {typeof a.balanceCu === 'number' ? `${a.balanceCu.toFixed(1)} CU` : '—'}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="text-[11px] py-2 text-center" style={{ color: 'var(--nova-text-muted)' }}>
              尚未登录 Google 账号，点击下方进入算力中心完成引导
            </div>
          )}

          <div className="pt-1 flex gap-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
            <Button
              variant="primary"
              size="sm"
              className="flex-1"
              onClick={() => {
                setOpen(false);
                host.navigate(`/p/${pluginId}`);
              }}
            >
              打开算力中心
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
};

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [state, setState] = useState<ColabWorkspaceState | null>(null);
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
  const reqSeqRef = useRef(0);
  const sseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(
    async (fresh = false, showSpinner = fresh) => {
      const seq = ++reqSeqRef.current;
      if (showSpinner) setRefreshing(true);
      try {
        const data = await host.fetchJson<ColabWorkspaceState>(
          `/api/plugins/${pluginId}/state${fresh ? '?fresh=1' : ''}`,
        );
        if (seq === reqSeqRef.current) {
          setState(data);
          setLoadError(null);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (seq === reqSeqRef.current) {
          setLoadError(msg);
        }
        if (showSpinner) {
          host.toast('error', '加载算力工作台失败', msg);
        }
      } finally {
        if (showSpinner && seq === reqSeqRef.current) {
          setRefreshing(false);
        }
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
      sseTimerRef.current = setTimeout(() => {
        sseTimerRef.current = null;
        void load(false, false);
      }, 300);
    });
    return () => {
      unsub();
      if (sseTimerRef.current) clearTimeout(sseTimerRef.current);
    };
  }, [host, load, pluginId]);

  const requestSwitchAccount = async (accountId: string) => {
    try {
      const res = await host.fetchJson<{ impact: SwitchImpactView }>(`/api/plugins/${pluginId}/accounts/switch-preview`, {
        method: 'POST',
        body: JSON.stringify({ accountId }),
      });
      setSwitchImpact(res.impact);
    } catch (err) {
      host.toast('error', '无法预览切号影响', err instanceof Error ? err.message : String(err));
    }
  };

  const confirmSwitch = async () => {
    if (!switchImpact) return;
    setSwitching(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/switch-account`, {
        method: 'POST',
        body: JSON.stringify({ accountId: switchImpact.targetAccount.id }),
      });
      host.toast('success', '已切换 Google 账号', switchImpact.targetAccount.email);
      setSwitchImpact(null);
      await load(true);
    } catch (err) {
      host.toast('error', '切换账号失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSwitching(false);
    }
  };

  const env = state?.environment;
  const ov = state?.overview;
  const hasAccount = Boolean(ov && ov.accounts.length > 0 && ov.activeAccountId);
  const patchAcceptable = Boolean(env?.patchOk || env?.patchDegraded);
  const setupReady = Boolean(env?.wslOk && env.shellToolsOk && env.cliOk && patchAcceptable && hasAccount);
  const showChecklist = Boolean(state && (!setupReady || env?.networkOk === false || !env?.patchOk));

  return (
    <div className="max-w-6xl mx-auto px-7 py-7 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">云端算力中心 · Google Colab</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
            星枢原生驱动 · 多账号独立 Keyring · 自动代理桥接 · 双层防烧卡看门狗 · 原生 OpenSSH 隧道
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" disabled={refreshing} onClick={() => load(true, true)}>
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            刷新额度与会话
          </Button>
          <Button variant="primary" disabled={!setupReady} onClick={() => setNewSessOpen(true)}>
            <Plus className="w-3.5 h-3.5" />
            新建云端会话
          </Button>
        </div>
      </div>

      {!state ? (
        <div
          style={{ background: 'var(--nova-surface-elevated)', border: '1px solid var(--nova-border)' }}
          className="rounded-2xl p-8 text-center space-y-3"
        >
          {loadError ? (
            <>
              <div className="text-sm font-semibold" style={{ color: 'var(--nova-red)' }}>
                加载云端算力中心失败
              </div>
              <div className="text-xs break-all" style={{ color: 'var(--nova-text-secondary)' }}>
                {loadError}
              </div>
              <Button variant="primary" size="sm" onClick={() => void load(true, true)}>
                重新加载
              </Button>
            </>
          ) : (
            <div className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
              正在探测 WSL2 环境、代理连通性与 Google Colab 账号状态...
            </div>
          )}
        </div>
      ) : null}

      {state && showChecklist ? (
        <SetupChecklist
          host={host}
          pluginId={pluginId}
          env={state.environment}
          slotStatus={state.slotStatus}
          cliInstall={state.cliInstall}
          hasAccount={hasAccount}
          onRefresh={() => load(true, true)}
          onOpenAddAccount={(forceReplace = false) => {
            setForceReplaceOAuth(forceReplace);
            setTab('accounts');
            setAddAccOpen(true);
          }}
          onAdoptCli={async () => {
            try {
              await host.fetchJson(`/api/plugins/${pluginId}/accounts/adopt`, { method: 'POST', body: '{}' });
              host.toast('success', '已认领当前标准 CLI 账号');
              await load(true, true);
            } catch (err) {
              host.toast('error', '认领失败', err instanceof Error ? err.message : String(err));
            }
          }}
        />
      ) : null}

      <SegmentedControl
        value={tab}
        onChange={(v) => setTab(v as typeof tab)}
        options={[
          { value: 'sessions', label: `会话与开卡 (${ov?.sessions.length ?? 0})` },
          { value: 'accounts', label: `账号与额度 (${ov?.accounts.length ?? 0})` },
          { value: 'tunnels', label: `端口隧道 (${ov?.forwards.length ?? 0})` },
          { value: 'guard', label: '计费守卫策略' },
        ]}
      />

      {state ? (
        tab === 'sessions' ? (
          <SessionsTab
            host={host}
            pluginId={pluginId}
            setupReady={setupReady}
            accounts={state.overview.accounts}
            sessions={state.overview.sessions}
            forwards={state.overview.forwards}
            activeProvisions={state.activeProvisions}
            recentlyEnded={state.recentlyEnded}
            defaultExtendMin={Math.round((state.defaults.maxRuntimeSec ?? 7200) / 60)}
            onRefresh={() => load(false, false)}
            onOpenNewSession={() => setNewSessOpen(true)}
            onOpenQuickExec={(s) => setExecSession(s)}
            onOpenForward={(s) => setFwdModal({ open: true, session: s })}
            onSwitchAccount={requestSwitchAccount}
          />
        ) : tab === 'accounts' ? (
          <AccountsTab
            host={host}
            pluginId={pluginId}
            accounts={state.overview.accounts}
            sessions={state.overview.sessions}
            totalBalanceCu={state.overview.totalBalanceCu}
            totalBurnRateCuPerHour={state.overview.totalBurnRateCuPerHour}
            slotStatus={state.slotStatus}
            pendingOAuth={state.pendingOAuth}
            addModalOpen={addAccOpen}
            forceReplaceOAuth={forceReplaceOAuth}
            onOpenAddModal={(forceReplace = false) => {
              setForceReplaceOAuth(forceReplace);
              setAddAccOpen(true);
            }}
            onCloseAddModal={() => {
              setAddAccOpen(false);
              setForceReplaceOAuth(false);
            }}
            onRefresh={() => load(true, true)}
            onRequestSwitch={requestSwitchAccount}
          />
        ) : tab === 'tunnels' ? (
          <TunnelsTab
            host={host}
            pluginId={pluginId}
            sessions={state.overview.sessions}
            forwards={state.overview.forwards}
            onRefresh={() => load(false, false)}
            onOpenModal={() => setFwdModal({ open: true, session: null })}
          />
        ) : (
          <GuardDefaultsTab
            host={host}
            pluginId={pluginId}
            defaults={state.defaults}
            onUpdated={() => load(false)}
          />
        )
      ) : null}

      {state ? (
        <>
          <NewSessionModal
            open={newSessOpen}
            onClose={() => setNewSessOpen(false)}
            host={host}
            pluginId={pluginId}
            defaults={state.defaults}
            onStarted={() => load(false)}
          />
          <QuickExecDrawer
            session={execSession}
            onClose={() => setExecSession(null)}
            host={host}
            pluginId={pluginId}
          />
          <NewForwardModal
            open={fwdModal.open}
            defaultSession={fwdModal.session}
            sessions={state.overview.sessions}
            activeAccountId={state.overview.activeAccountId}
            host={host}
            pluginId={pluginId}
            onClose={() => setFwdModal({ open: false, session: null })}
            onCreated={() => load(false, false)}
          />
          <SwitchAccountModal
            impact={switchImpact}
            busy={switching}
            onClose={() => setSwitchImpact(null)}
            onConfirm={confirmSwitch}
          />
        </>
      ) : null}
    </div>
  );
};

export default { Page, TopbarWidget };
