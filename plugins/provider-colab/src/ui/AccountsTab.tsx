import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, ExternalLink, Key, Plus, Sparkles, Trash2 } from 'lucide-react';
import type { ComputeSession, PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, EmptyState, InfoTooltip, Input, Modal, StatusDot } from '@stelaxis/ui';
import { ProviderActionDialog } from './ProviderActionDialog.js';
import { formatCooldownBadge, type AccountWithCooldown, type AutoSelectResponseView, type CooldownEntryView } from './TopbarWidget.js';
import type { KeyringSlotStatus, PendingOAuthState, SwitchImpactView } from './types.js';
import { accountState, balanceText, poolState } from '../balances.js';
import { useBalanceClock } from './poolBalance.js';

interface AccountsTabProps {
  host: PluginClientHost;
  pluginId: string;
  accounts: AccountWithCooldown[];
  cooldowns?: Record<string, CooldownEntryView>;
  sessions: ComputeSession[];
  totalBalanceCu?: number | null;
  totalBurnRateCuPerHour?: number | null;
  slotStatus: KeyringSlotStatus | null;
  pendingOAuth: PendingOAuthState | null;
  addModalOpen: boolean;
  forceReplaceOAuth?: boolean;
  onOpenAddModal: (forceReplace?: boolean) => void;
  onCloseAddModal: () => void;
  onRefresh: () => void;
  onRequestSwitch: (accountId: string) => void;
}

export const AccountsTab: React.FC<AccountsTabProps> = ({
  host, pluginId, accounts, cooldowns, sessions, totalBalanceCu, totalBurnRateCuPerHour,
  slotStatus, pendingOAuth, addModalOpen, forceReplaceOAuth = false,
  onOpenAddModal, onCloseAddModal, onRefresh, onRequestSwitch,
}) => {
  const balanceNow = useBalanceClock(accounts);
  const [busy, setBusy] = useState(false); const [selecting, setSelecting] = useState(false);
  const [oauthLocal, setOauthLocal] = useState<PendingOAuthState | null>(pendingOAuth);
  const [authCode, setAuthCode] = useState(''); const [removeTarget, setRemoveTarget] = useState<AccountWithCooldown | null>(null);
  const [clearLegacyOpen, setClearLegacyOpen] = useState(false);
  const postPendingRef = useRef(false);
  const wasAddOpenRef = useRef(false); const oauthSeqRef = useRef(0);

  useEffect(() => {
    if (!addModalOpen) { setOauthLocal(null); return; }
    if (pendingOAuth?.phase === 'failed') setOauthLocal(pendingOAuth);
  }, [pendingOAuth, addModalOpen]);

  const activeOAuth = oauthLocal ?? pendingOAuth;

  const startOAuth = useCallback(async (forceReplace = forceReplaceOAuth) => {
    const seq = ++oauthSeqRef.current;
    setBusy(true); setAuthCode(''); setOauthLocal({ phase: 'starting', authUrl: null }); onOpenAddModal(forceReplace);
    try {
      const res = await host.fetchJson<{ state: PendingOAuthState }>(`/api/plugins/${pluginId}/accounts/oauth/start`, {
        method: 'POST', body: JSON.stringify({ forceReplaceUnadopted: forceReplace }),
      });
      if (oauthSeqRef.current === seq) setOauthLocal(res.state);
    } catch (err) {
      if (oauthSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : String(err);
      setOauthLocal({ phase: 'failed', authUrl: null, error: msg });
      host.toast('error', '启动登录失败', msg);
    } finally {
      if (oauthSeqRef.current === seq) setBusy(false);
    }
  }, [host, pluginId, onOpenAddModal, forceReplaceOAuth]);

  useEffect(() => {
    const justOpened = addModalOpen && !wasAddOpenRef.current;
    wasAddOpenRef.current = addModalOpen;
    if (justOpened && !busy && (!pendingOAuth || pendingOAuth.phase === 'failed')) void startOAuth(forceReplaceOAuth);
  }, [addModalOpen, pendingOAuth, busy, startOAuth, forceReplaceOAuth]);

  const postAction = async (path: string, body: Record<string, unknown>, okMsg: string, failMsg: string, after?: () => void) => {
    if (busy || postPendingRef.current) return;
    postPendingRef.current = true;
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}${path}`, { method: 'POST', body: JSON.stringify(body) });
      host.toast('success', okMsg); after?.(); onRefresh();
    } catch (err) {
      host.toast('error', failMsg, err instanceof Error ? err.message : String(err));
    } finally {
      postPendingRef.current = false;
      setBusy(false);
    }
  };

  const submitOAuth = async () => {
    if (!authCode.trim() || busy) return;
    setBusy(true); setOauthLocal((p) => (p ? { ...p, phase: 'verifying' } : { phase: 'verifying', authUrl: null }));
    try {
      const res = await host.fetchJson<{ account: { email: string } }>(`/api/plugins/${pluginId}/accounts/oauth/submit`, {
        method: 'POST', body: JSON.stringify({ code: authCode.trim() }),
      });
      host.toast('success', '登录成功', res.account.email);
      oauthSeqRef.current++; setOauthLocal(null); setAuthCode(''); onCloseAddModal(); onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOauthLocal({ phase: 'failed', authUrl: null, error: msg });
      host.toast('error', '验证失败', msg);
    } finally {
      setBusy(false);
    }
  };

  const cancelOAuth = async () => {
    if (activeOAuth?.phase === 'verifying' && busy) return;
    oauthSeqRef.current++;
    await host.fetchJson(`/api/plugins/${pluginId}/accounts/oauth/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
    setOauthLocal(null); setAuthCode(''); setBusy(false); onCloseAddModal();
  };

  const handleAutoSelect = async () => {
    if (selecting || busy) return;
    setSelecting(true);
    try {
      const res = await host.fetchJson<AutoSelectResponseView>(`/api/plugins/${pluginId}/accounts/auto-select`, { method: 'POST', body: '{}' });
      if (res.ok) { host.toast('success', res.switched ? '已切至最优账号' : '当前已是最佳账号', res.reason); onRefresh(); }
      else host.toast('warning', '未切换账号', res.reason);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      host.toast(msg.includes('隧道') ? 'warning' : 'error', '自动选号失败', msg);
    } finally {
      setSelecting(false);
    }
  };

  const locked = busy || selecting;

  return (
    <div className="space-y-4">
      {slotStatus && !slotStatus.keyringAvailable ? (
        <div style={{ background: 'rgba(255,59,48,0.09)', color: 'var(--stelaxis-red)' }} className="rounded-xl px-3.5 py-2.5 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /><span className="truncate">系统密钥环不可用：{slotStatus.error}</span>
          <InfoTooltip content="WSL SecretService 未就绪或已锁定，请前往环境配置修复" />
        </div>
      ) : null}

      {slotStatus?.legacyTokenPresent ? (
        <div style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--stelaxis-amber)' }} className="rounded-xl px-3.5 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2"><AlertTriangle className="w-4 h-4 shrink-0" /><span>检测到旧版 token.json</span><InfoTooltip content="清理旧版 ~/.config/colab-cli/token.json 后方可启用多账号凭证库" /></div>
          <Button variant="secondary" size="sm" disabled={locked} data-testid="provider-clear-legacy-token" onClick={() => setClearLegacyOpen(true)}>清理旧令牌</Button>
        </div>
      ) : null}

      {slotStatus?.unadoptedEmail ? (
        <div style={{ background: 'var(--stelaxis-accent-soft)', border: '1px solid var(--stelaxis-border)' }} className="rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="truncate">发现 CLI 账号 <strong>{slotStatus.unadoptedEmail}</strong>{slotStatus.emailErrorDetail ? `（${slotStatus.emailErrorDetail}）` : ''}</span>
          <div className="flex items-center gap-2">
            {slotStatus.emailError !== 'auth_expired' ? <Button variant="primary" size="sm" disabled={locked} onClick={() => void postAction('/accounts/adopt', {}, '已认领账号', '认领失败')}><CheckCircle2 className="w-3.5 h-3.5" />认领账号</Button> : null}
            <Button variant="secondary" size="sm" disabled={locked} onClick={() => void startOAuth(true)}>重新登录</Button>
          </div>
        </div>
      ) : null}

      <Card elevated>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
          <div className="flex items-center gap-6 tabular-nums">
            <Metric label="总余额" value={balanceText(totalBalanceCu, poolState(accounts, balanceNow))} />
            <Metric label="速率" value={typeof totalBurnRateCuPerHour === 'number' ? `${totalBurnRateCuPerHour.toFixed(2)} CU/h` : '未知'} />
            <Metric label="账号" value={String(accounts.length)} />
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" disabled={locked || accounts.length === 0} onClick={() => void handleAutoSelect()}><Sparkles className="w-3.5 h-3.5" />{selecting ? '选号中...' : '自动选号'}</Button>
            <Button variant="primary" disabled={locked} onClick={() => void startOAuth(false)}><Plus className="w-3.5 h-3.5" />添加账号</Button>
          </div>
        </CardContent>
      </Card>

      {accounts.length === 0 ? (
        <Card elevated><EmptyState title="暂无账号" description="凭证安全隔离于本地系统密钥环" action={<Button variant="primary" disabled={locked} onClick={() => void startOAuth(false)}><Key className="w-3.5 h-3.5" />登录账号</Button>} /></Card>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
          {accounts.map((acc) => {
            const liveCount = sessions.filter((s) => s.accountId === acc.id).length;
            const cd = formatCooldownBadge(cooldowns?.[acc.id]?.untilMs ?? acc.cooldownUntilMs);
            return (
              <Card key={acc.id} elevated style={acc.active ? { borderColor: 'var(--stelaxis-accent)' } : undefined}>
                <CardHeader>
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusDot tone={acc.active ? 'active' : cd ? 'warning' : 'idle'} />
                    <span className="text-[13px] font-semibold truncate">{acc.email || acc.label}</span>
                    {acc.active ? <Badge tone="accent">当前</Badge> : null}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!acc.active ? <Button variant="secondary" size="sm" disabled={locked} onClick={() => onRequestSwitch(acc.id)}>切换</Button> : null}
                    <Button variant="ghost" size="sm" disabled={locked || acc.active || liveCount > 0} onClick={() => setRemoveTarget(acc)} aria-label="移除账号">
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </CardHeader>
                <CardContent className="grid grid-cols-3 gap-2 text-xs tabular-nums">
                  <Metric small label="余额" value={balanceText(acc.balanceCu, accountState(acc, balanceNow))} />
                  <Metric small label="速率" value={`${typeof acc.burnRateCuPerHour === 'number' ? acc.burnRateCuPerHour.toFixed(2) : '未知'}/h${typeof acc.etaHours === 'number' ? ` · ${acc.etaHours}h` : ''}`} />
                  <div>
                    <div className="text-[10px]" style={{ color: 'var(--stelaxis-text-muted)' }}>状态</div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1">
                      <Badge tone={liveCount > 0 ? 'accent' : 'neutral'}>{liveCount} 卡</Badge>
                      {cd ? <Badge tone="warning">{cd}</Badge> : null}
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Modal open={addModalOpen} title="登录账号" onClose={() => void cancelOAuth()} closeDisabled={busy && activeOAuth?.phase === 'verifying'}>
        <div className="space-y-4">
          {activeOAuth?.phase === 'failed' ? (
            <div className="space-y-3">
              <div style={{ background: 'rgba(255,59,48,0.09)', color: 'var(--stelaxis-red)' }} className="rounded-xl p-3 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /><span className="break-all">{activeOAuth.error || '生成授权链接失败'}</span>
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="secondary" onClick={() => void cancelOAuth()}>关闭</Button>
                <Button variant="secondary" disabled={busy} onClick={() => void startOAuth(true)}>强制重试</Button>
                <Button variant="primary" disabled={busy} onClick={() => void startOAuth(false)}>重试</Button>
              </div>
            </div>
          ) : !activeOAuth?.authUrl ? (
            <div className="text-xs py-4 text-center" style={{ color: 'var(--stelaxis-text-secondary)' }}>正在生成授权链接...</div>
          ) : (
            <>
              <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                <span>打开授权页登录，粘贴授权码提交。</span>
                <InfoTooltip content="取消或验证失败时将自动回滚原活跃账号凭证" />
              </div>
              <div className="flex items-center gap-2">
                <Button variant="primary" size="sm" onClick={() => host.openExternal(activeOAuth.authUrl!)}><ExternalLink className="w-3.5 h-3.5" />打开授权页</Button>
                <Button variant="secondary" size="sm" onClick={() => { void navigator.clipboard?.writeText(activeOAuth.authUrl!); host.toast('info', '已复制链接'); }}><Copy className="w-3.5 h-3.5" />复制链接</Button>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium">授权码</label>
                <Input value={authCode} onChange={(e) => setAuthCode(e.target.value)} placeholder="4/0A..." className="font-mono" />
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="secondary" disabled={busy} onClick={() => void cancelOAuth()}>取消</Button>
                <Button variant="primary" disabled={busy || !authCode.trim()} onClick={() => void submitOAuth()}>{busy ? '验证中...' : '提交'}</Button>
              </div>
            </>
          )}
        </div>
      </Modal>

      <ProviderActionDialog open={clearLegacyOpen} title="清理旧令牌" testId="provider-confirm-clear-legacy-token" confirmLabel="确认清理" busy={busy} onClose={() => setClearLegacyOpen(false)}
        onConfirm={() => postAction('/accounts/clear-legacy', {}, '已清理旧令牌', '清理失败', () => setClearLegacyOpen(false))}>
        清理后，依赖这份旧令牌的 Colab CLI 需要重新登录。已保存的账号凭证会保留。
      </ProviderActionDialog>
      <Modal dangerous open={removeTarget !== null} title="移除账号？" onClose={() => setRemoveTarget(null)} closeDisabled={busy}>
        {removeTarget ? (
          <div className="space-y-4">
            <p className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>将移除 <strong>{removeTarget.email}</strong> 的本地凭证，可随时重新登录。</p>
            <div className="flex justify-end gap-2">
              <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={() => setRemoveTarget(null)}>取消</Button>
              <Button type="button" data-stelaxis-confirm variant="danger" disabled={busy} onClick={() => void postAction('/accounts/remove', { accountId: removeTarget.id }, '已移除账号', '移除失败', () => setRemoveTarget(null))}>{busy ? '移除中...' : '确认移除'}</Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
};

const Metric: React.FC<{ label: string; value: string; small?: boolean }> = ({ label, value, small }) => (
  <div className="min-w-0">
    <div className={small ? 'text-[10px]' : 'text-[11px]'} style={{ color: 'var(--stelaxis-text-muted)' }}>{label}</div>
    <div className={small ? 'font-semibold mt-0.5 truncate' : 'text-xl font-semibold'}>{value}</div>
  </div>
);

export const SwitchAccountModal: React.FC<{
  impact: SwitchImpactView | null; busy: boolean; onClose: () => void; onConfirm: () => void;
}> = ({ impact, busy, onClose, onConfirm }) => (
  <Modal dangerous open={impact !== null} title="切换账号？" onClose={onClose} closeDisabled={busy}>
    {impact ? (
      <div className="space-y-4">
        <p className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>切换活跃账号至 <strong>{impact.targetAccount.email}</strong></p>
        {impact.closingTunnels.length > 0 ? (
          <div style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--stelaxis-amber)' }} className="rounded-xl p-3 text-xs">将关闭 {impact.closingTunnels.length} 条活跃隧道</div>
        ) : null}
        {impact.runningOnOutgoing.length > 0 ? (
          <div style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="rounded-xl p-3 text-xs space-y-1">
            <div className="font-semibold">原账号仍有 {impact.runningOnOutgoing.length} 张云卡运行中：</div>
            {impact.runningOnOutgoing.map((s) => (
              <div key={s.name} className="font-mono text-[11px]">· {s.name}（{s.gpuName || s.hardware} · {s.watchdogArmed ? '看门狗已启用' : '无看门狗'}）</div>
            ))}
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" data-stelaxis-confirm variant="primary" disabled={busy} onClick={onConfirm}>{busy ? '切换中...' : '确认切换'}</Button>
        </div>
      </div>
    ) : null}
  </Modal>
);
