import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Trash2, Key, ExternalLink, Copy, AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { ComputeAccount, ComputeSession, PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Modal, StatusDot } from '@nova/ui';
import type { KeyringSlotStatus, PendingOAuthState, SwitchImpactView } from './types.js';

interface AccountsTabProps {
  host: PluginClientHost;
  pluginId: string;
  accounts: ComputeAccount[];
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
  host,
  pluginId,
  accounts,
  sessions,
  totalBalanceCu,
  totalBurnRateCuPerHour,
  slotStatus,
  pendingOAuth,
  addModalOpen,
  forceReplaceOAuth = false,
  onOpenAddModal,
  onCloseAddModal,
  onRefresh,
  onRequestSwitch,
}) => {
  const [busy, setBusy] = useState(false);
  const [oauthLocal, setOauthLocal] = useState<PendingOAuthState | null>(pendingOAuth);
  const [authCode, setAuthCode] = useState('');
  const [removeTarget, setRemoveTarget] = useState<ComputeAccount | null>(null);
  const wasAddOpenRef = useRef(false);
  const oauthSeqRef = useRef(0);

  // Sync server-driven OAuth transitions (e.g. background exit -> failed or cleared)
  useEffect(() => {
    if (!addModalOpen) {
      setOauthLocal(null);
      return;
    }
    if (pendingOAuth?.phase === 'failed') {
      setOauthLocal(pendingOAuth);
    }
  }, [pendingOAuth, addModalOpen]);

  const activeOAuth = oauthLocal ?? pendingOAuth;

  const startOAuth = useCallback(
    async (forceReplace = forceReplaceOAuth) => {
      const seq = ++oauthSeqRef.current;
      setBusy(true);
      setAuthCode('');
      setOauthLocal({ phase: 'starting', authUrl: null });
      onOpenAddModal(forceReplace);
      try {
        const res = await host.fetchJson<{ state: PendingOAuthState }>(`/api/plugins/${pluginId}/accounts/oauth/start`, {
          method: 'POST',
          body: JSON.stringify({ forceReplaceUnadopted: forceReplace }),
        });
        if (oauthSeqRef.current === seq) {
          setOauthLocal(res.state);
        }
      } catch (err) {
        if (oauthSeqRef.current !== seq) return;
        const msg = err instanceof Error ? err.message : String(err);
        setOauthLocal({ phase: 'failed', authUrl: null, error: msg });
        host.toast('error', '启动 OAuth 登录失败', msg);
      } finally {
        if (oauthSeqRef.current === seq) {
          setBusy(false);
        }
      }
    },
    [host, pluginId, onOpenAddModal, forceReplaceOAuth],
  );

  useEffect(() => {
    const justOpened = addModalOpen && !wasAddOpenRef.current;
    wasAddOpenRef.current = addModalOpen;
    if (justOpened && !busy && (!pendingOAuth || pendingOAuth.phase === 'failed')) {
      void startOAuth(forceReplaceOAuth);
    }
  }, [addModalOpen, pendingOAuth, busy, startOAuth, forceReplaceOAuth]);

  const submitOAuth = async () => {
    if (!authCode.trim()) return;
    setBusy(true);
    setOauthLocal((prev) => (prev ? { ...prev, phase: 'verifying' } : { phase: 'verifying', authUrl: null }));
    try {
      const res = await host.fetchJson<{ account: { email: string } }>(`/api/plugins/${pluginId}/accounts/oauth/submit`, {
        method: 'POST',
        body: JSON.stringify({ code: authCode.trim() }),
      });
      host.toast('success', 'Google 账号登录成功', res.account.email);
      oauthSeqRef.current++;
      setOauthLocal(null);
      setAuthCode('');
      onCloseAddModal();
      onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOauthLocal({ phase: 'failed', authUrl: null, error: msg });
      host.toast('error', '授权验证失败', msg);
    } finally {
      setBusy(false);
    }
  };

  const cancelOAuth = async () => {
    if (activeOAuth?.phase === 'verifying' && busy) return;
    oauthSeqRef.current++;
    await host.fetchJson(`/api/plugins/${pluginId}/accounts/oauth/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
    setOauthLocal(null);
    setAuthCode('');
    setBusy(false);
    onCloseAddModal();
  };

  const clearLegacyToken = async () => {
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/accounts/clear-legacy`, { method: 'POST', body: '{}' });
      host.toast('success', '已清理旧版 token.json');
      onRefresh();
    } catch (err) {
      host.toast('error', '清理失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const adoptCli = async () => {
    setBusy(true);
    try {
      const res = await host.fetchJson<{ account: { email: string } }>(`/api/plugins/${pluginId}/accounts/adopt`, {
        method: 'POST',
        body: '{}',
      });
      host.toast('success', '已认领标准 colab-cli 账号', res.account.email);
      onRefresh();
    } catch (err) {
      host.toast('error', '认领失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async () => {
    if (!removeTarget) return;
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/accounts/remove`, {
        method: 'POST',
        body: JSON.stringify({ accountId: removeTarget.id }),
      });
      host.toast('success', '已移除账号', removeTarget.email || removeTarget.label);
      setRemoveTarget(null);
      onRefresh();
    } catch (err) {
      host.toast('error', '移除账号失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {slotStatus && !slotStatus.keyringAvailable ? (
        <div
          style={{ background: 'rgba(255,59,48,0.09)', color: 'var(--nova-red)' }}
          className="rounded-xl p-3.5 text-xs flex items-start gap-2.5"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <div>WSL 系统密钥环（SecretService）当前不可用或已锁定：{slotStatus.error}</div>
        </div>
      ) : null}

      {slotStatus?.legacyTokenPresent ? (
        <div
          style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--nova-amber)' }}
          className="rounded-xl p-3.5 text-xs flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <span>
              检测到旧版明文令牌 <code className="font-mono">~/.config/colab-cli/token.json</code>，清理后方可添加多账号 OAuth 凭证。
            </span>
          </div>
          <Button variant="secondary" size="sm" disabled={busy} onClick={clearLegacyToken}>
            清理旧版令牌
          </Button>
        </div>
      ) : null}

      {slotStatus?.unadoptedEmail ? (
        <div
          style={{ background: 'var(--nova-accent-soft)', border: '1px solid var(--nova-border)' }}
          className="rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="text-xs">
            检测到 WSL 标准 <code className="font-mono">google-colab-cli</code> 已有账号凭据{' '}
            <strong>{slotStatus.unadoptedEmail}</strong>
            {slotStatus.emailErrorDetail ? `（状态：${slotStatus.emailErrorDetail}）` : '，可一键认领纳入 Nova Studio 独立凭证库。'}
          </div>
          <div className="flex items-center gap-2">
            {slotStatus.emailError !== 'auth_expired' ? (
              <Button variant="primary" size="sm" disabled={busy} onClick={adoptCli}>
                <CheckCircle2 className="w-3.5 h-3.5" />
                认领此账号
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void startOAuth(true)}>
              跳过旧凭据重新登录
            </Button>
          </div>
        </div>
      ) : null}

      {/* Combined CU Summary Card */}
      <Card elevated>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
          <div className="flex items-center gap-6 tabular-nums">
            <div>
              <div className="text-[11px]" style={{ color: 'var(--nova-text-muted)' }}>
                全部账号总余额
              </div>
              <div className="text-xl font-semibold">
                {typeof totalBalanceCu === 'number' ? `${totalBalanceCu.toFixed(1)} CU` : '—'}
              </div>
            </div>
            <div>
              <div className="text-[11px]" style={{ color: 'var(--nova-text-muted)' }}>
                合计消耗速率
              </div>
              <div className="text-xl font-semibold">
                {typeof totalBurnRateCuPerHour === 'number' ? `${totalBurnRateCuPerHour.toFixed(2)} CU/h` : '0.00 CU/h'}
              </div>
            </div>
            <div>
              <div className="text-[11px]" style={{ color: 'var(--nova-text-muted)' }}>
                已保存账号
              </div>
              <div className="text-xl font-semibold">{accounts.length}</div>
            </div>
          </div>
          <Button variant="primary" disabled={busy} onClick={() => void startOAuth(false)}>
            <Plus className="w-3.5 h-3.5" />
            添加 Google 账号
          </Button>
        </CardContent>
      </Card>

      {accounts.length === 0 ? (
        <Card elevated>
          <EmptyState
            title="尚未添加任何 Google Colab 账号"
            description="所有 OAuth 凭证均安全存储于 WSL 系统 Keyring 的独立 `nova-studio` 空间，明文令牌永不落盘。"
            action={
              <Button variant="primary" disabled={busy} onClick={() => void startOAuth(false)}>
                <Key className="w-3.5 h-3.5" />
                立即登录首个账号
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {accounts.map((acc) => {
            const liveCount = sessions.filter((s) => s.accountId === acc.id).length;
            return (
              <Card key={acc.id} elevated style={acc.active ? { borderColor: 'var(--nova-accent)' } : undefined}>
                <CardHeader>
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusDot tone={acc.active ? 'active' : 'idle'} />
                    <span className="text-[13px] font-semibold truncate">{acc.email || acc.label}</span>
                    {acc.active ? <Badge tone="accent">当前活跃</Badge> : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!acc.active ? (
                      <Button variant="secondary" size="sm" onClick={() => onRequestSwitch(acc.id)}>
                        切换
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={acc.active || liveCount > 0}
                      title={acc.active ? '不能移除当前活跃账号' : liveCount > 0 ? '该账号仍有运行中的云卡' : '移除账号'}
                      onClick={() => setRemoveTarget(acc)}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </CardHeader>
                <CardContent className="grid grid-cols-3 gap-2 text-xs tabular-nums">
                  <div>
                    <div className="text-[10px]" style={{ color: 'var(--nova-text-muted)' }}>
                      CU 余额
                    </div>
                    <div className="font-semibold mt-0.5">
                      {typeof acc.balanceCu === 'number' ? `${acc.balanceCu.toFixed(1)} CU` : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px]" style={{ color: 'var(--nova-text-muted)' }}>
                      速率 / ETA
                    </div>
                    <div className="font-semibold mt-0.5">
                      {typeof acc.burnRateCuPerHour === 'number' ? `${acc.burnRateCuPerHour.toFixed(2)}/h` : '0/h'}
                      {typeof acc.etaHours === 'number' ? ` · ${acc.etaHours}h` : ''}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px]" style={{ color: 'var(--nova-text-muted)' }}>
                      状态
                    </div>
                    <div className="mt-0.5 flex items-center gap-1">
                      <Badge tone={liveCount > 0 ? 'accent' : 'neutral'}>{liveCount} 卡</Badge>
                      {acc.usageStale ? <Badge tone="warning">过期</Badge> : null}
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* OAuth Add Account Modal */}
      <Modal open={addModalOpen} title="登录 Google Colab 账号（OAuth）" onClose={cancelOAuth}>
        <div className="space-y-4">
          {activeOAuth?.phase === 'failed' ? (
            <div className="space-y-3 py-2">
              <div
                style={{ background: 'rgba(255,59,48,0.09)', color: 'var(--nova-red)' }}
                className="rounded-xl p-3 text-xs flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                <div className="break-all">{activeOAuth.error || '生成 Google OAuth 授权链接失败，请检查代理或网络配置后重试。'}</div>
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="secondary" onClick={cancelOAuth}>
                  关闭
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => void startOAuth(true)}>
                  跳过旧凭据强制重试
                </Button>
                <Button variant="primary" disabled={busy} onClick={() => void startOAuth(false)}>
                  重试生成授权链接
                </Button>
              </div>
            </div>
          ) : !activeOAuth?.authUrl ? (
            <div className="text-xs py-4 text-center" style={{ color: 'var(--nova-text-secondary)' }}>
              正在生成 Google OAuth 授权链接...
            </div>
          ) : (
            <>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
                1. 在浏览器打开下方 Google 授权页并登录目标账号；2. 复制页面返回的授权码粘贴至下方输入框提交。取消或失败将自动回滚原活跃账号。
              </p>
              <div className="flex items-center gap-2">
                <Button variant="primary" size="sm" onClick={() => host.openExternal(activeOAuth.authUrl!)}>
                  <ExternalLink className="w-3.5 h-3.5" />
                  在浏览器打开授权页
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(activeOAuth.authUrl!);
                    host.toast('info', '已复制授权链接');
                  }}
                >
                  <Copy className="w-3.5 h-3.5" />
                  复制链接
                </Button>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium">粘贴 Google 授权码</label>
                <Input
                  value={authCode}
                  onChange={(e) => setAuthCode(e.target.value)}
                  placeholder="4/0A..."
                  className="font-mono"
                />
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="secondary" disabled={busy} onClick={cancelOAuth}>
                  取消并回滚
                </Button>
                <Button variant="primary" disabled={busy || !authCode.trim()} onClick={submitOAuth}>
                  {busy ? '验证中...' : '提交授权码'}
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>

      {/* Remove Account Confirm Modal */}
      <Modal open={removeTarget !== null} title="确认移除 Google 账号？" onClose={() => setRemoveTarget(null)}>
        {removeTarget ? (
          <div className="space-y-4">
            <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
              将从 Nova Studio 独立 Keyring 中移除 <strong>{removeTarget.email}</strong> 的登录凭证，后续需要时可重新 OAuth 登录。
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setRemoveTarget(null)}>
                取消
              </Button>
              <Button variant="danger" disabled={busy} onClick={confirmRemove}>
                确认移除
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
};

export const SwitchAccountModal: React.FC<{
  impact: SwitchImpactView | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}> = ({ impact, busy, onClose, onConfirm }) => (
  <Modal open={impact !== null} title="确认切换 Google 账号？" onClose={onClose}>
    {impact ? (
      <div className="space-y-4">
        <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
          即将切换活跃账号至 <strong>{impact.targetAccount.email}</strong>：
        </p>
        {impact.closingTunnels.length > 0 ? (
          <div style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--nova-amber)' }} className="rounded-xl p-3 text-xs">
            将自动关闭 {impact.closingTunnels.length} 条当前活跃的本地端口转发隧道。
          </div>
        ) : null}
        {impact.runningOnOutgoing.length > 0 ? (
          <div style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }} className="rounded-xl p-3 text-xs space-y-1">
            <div className="font-semibold">原账号仍有 {impact.runningOnOutgoing.length} 张云卡在后台继续计费：</div>
            {impact.runningOnOutgoing.map((s) => (
              <div key={s.name} className="font-mono text-[11px]">
                · {s.name}（{s.gpuName || s.hardware} · {s.watchdogArmed ? 'VM 看门狗已武装' : '无 VM 看门狗'}）
              </div>
            ))}
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={busy} onClick={onConfirm}>
            {busy ? '切换中...' : '确认切换账号'}
          </Button>
        </div>
      </div>
    ) : null}
  </Modal>
);
