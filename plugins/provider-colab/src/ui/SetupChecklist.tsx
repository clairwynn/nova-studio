import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, Globe, Key, RefreshCw, Square, Wrench, XCircle } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, InfoTooltip, SegmentedControl, TerminalLog } from '@stelaxis/ui';
import type { CliInstallState, EnvironmentReport, KeyringSlotStatus } from './types.js';
import { ProviderActionDialog } from './ProviderActionDialog.js';

interface SetupChecklistProps {
  host: PluginClientHost;
  pluginId: string;
  env: EnvironmentReport;
  slotStatus: KeyringSlotStatus | null;
  cliInstall: CliInstallState;
  hasAccount: boolean;
  mode?: 'full' | 'banner';
  issueSummary?: string | null;
  onRefresh: () => void;
  onOpenAddAccount: (forceReplace?: boolean) => void;
  onAdoptCli: () => Promise<void>;
}

export const SetupChecklist: React.FC<SetupChecklistProps> = ({
  host,
  pluginId,
  env,
  slotStatus,
  cliInstall,
  hasAccount,
  mode = 'full',
  issueSummary,
  onRefresh,
  onOpenAddAccount,
  onAdoptCli,
}) => {
  const [method, setMethod] = useState<'uv' | 'uv_install' | 'pip_user'>(
    env.uvAvailable ? 'uv' : env.pipAvailable ? 'pip_user' : 'uv_install',
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const actionPending = useRef(false);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [clearLegacyOpen, setClearLegacyOpen] = useState(false);

  useEffect(() => {
    if (cliInstall.running) return;
    setMethod((prev) => {
      if (prev === 'uv' && !env.uvAvailable) return env.pipAvailable ? 'pip_user' : 'uv_install';
      if (prev === 'uv_install' && env.uvAvailable) return 'uv';
      return prev;
    });
  }, [env.uvAvailable, env.pipAvailable, cliInstall.running]);

  const anyBusy = busyKey !== null;
  const keyringBroken = Boolean(slotStatus && (!slotStatus.keyringAvailable || !slotStatus.ok));

  const runAction = async (key: string, fn: () => Promise<void>, failTitle: string) => {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusyKey(key);
    try {
      await fn();
    } catch (err) {
      host.toast('error', failTitle, err instanceof Error ? err.message : String(err));
    } finally {
      actionPending.current = false;
      setBusyKey(null);
    }
  };

  const handleInstall = () =>
    runAction('install', async () => {
      await host.fetchJson(`/api/plugins/${pluginId}/install-cli`, { method: 'POST', body: JSON.stringify({ method }) });
      host.toast('info', '正在安装 CLI');
    }, '启动安装失败');

  const handleReapplyPatch = (action: 'apply' | 'rollback' = 'apply') =>
    runAction('patch', async () => {
      const res = await host.fetchJson<{ ok: boolean; degraded?: boolean; summary: string }>(
        `/api/plugins/${pluginId}/apply-patches`, { method: 'POST', body: JSON.stringify({ action }) },
      );
      if (res.ok && action === 'rollback') setRollbackOpen(false);
      host.toast(res.ok ? 'success' : res.degraded ? 'warning' : 'error', res.ok ? (action === 'apply' ? '补丁已就绪' : '补丁已回退') : '补丁异常', res.summary);
      onRefresh();
    }, '应用补丁失败');

  const handleSwitchDistro = (distro: string) =>
    runAction(`distro-${distro}`, async () => {
      await host.fetchJson(`/api/core/settings/${encodeURIComponent(pluginId)}`, {
        method: 'PUT', body: JSON.stringify({ wslDistro: distro }),
      });
      host.toast('success', `已切换至 ${distro}`);
      onRefresh();
    }, '切换失败');

  const handleClearLegacy = () =>
    runAction('legacy', async () => {
      await host.fetchJson(`/api/plugins/${pluginId}/accounts/clear-legacy`, { method: 'POST', body: '{}' });
      host.toast('success', '已清理旧令牌');
      setClearLegacyOpen(false);
      onRefresh();
    }, '清理失败');

  const handleCancelInstall = () => {
    void host.fetchJson(`/api/plugins/${pluginId}/install-cli/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
  };

  if (mode === 'banner') {
    const netBad = env.networkOk === false;
    const patchBad = env.cliOk && !env.patchOk;
    const text =
      issueSummary ||
      (netBad
        ? env.networkDetail || '网络或代理不可达'
        : keyringBroken
          ? slotStatus?.error || '系统密钥环不可用'
          : patchBad
            ? env.patchSummary || 'CLI 补丁需修复'
            : '环境状态异常');
    return (
      <div
        style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--stelaxis-amber)', border: '1px solid rgba(255,149,0,0.2)' }}
        className="rounded-xl px-3.5 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {netBad ? <Globe className="w-3.5 h-3.5 shrink-0" /> : <AlertTriangle className="w-3.5 h-3.5 shrink-0" />}
          <span className="truncate" title={text}>{text}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {netBad ? <Button variant="secondary" size="sm" onClick={() => host.navigate('/settings')}>代理设置</Button> : null}
          {patchBad ? (
            <Button variant="secondary" size="sm" disabled={anyBusy} onClick={() => void handleReapplyPatch()}>
              <Wrench className="w-3 h-3" />{busyKey === 'patch' ? '修复中...' : '修复补丁'}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" disabled={anyBusy} onClick={onRefresh}>
            <RefreshCw className="w-3 h-3" />重检
          </Button>
        </div>
      </div>
    );
  }

  const authDetail = hasAccount
    ? slotStatus?.slotEmail || '已登录'
    : keyringBroken
      ? slotStatus?.error || '密钥环不可用，请修复'
      : slotStatus?.legacyTokenPresent
        ? '需先清理旧版 token.json'
        : slotStatus?.unadoptedEmail
          ? slotStatus.emailError === 'network_error'
            ? `网络校验失败：${slotStatus.emailErrorDetail || '请检查代理'}`
            : slotStatus.emailError === 'auth_expired'
              ? '旧凭据已过期，请重新登录'
              : `可认领 ${slotStatus.unadoptedEmail}`
          : '未登录';

  const steps = [
    { id: 'wsl', label: `WSL2 · ${env.wslDistro}`, ok: env.wslOk, warn: false, detail: env.wslOk ? env.distros.join(', ') : env.shellToolsDetail },
    { id: 'tools', label: '基础工具', ok: env.shellToolsOk, warn: false, detail: env.shellToolsDetail },
    { id: 'network', label: '网络代理', ok: env.networkOk !== false, warn: false, detail: env.networkDetail || '检测中' },
    {
      id: 'cli',
      label: 'Colab CLI',
      ok: env.cliOk && (env.patchOk || env.patchState === 'legacy_active'),
      warn: env.cliOk && env.patchState === 'legacy_active',
      detail: env.cliOk ? `${env.cliVersion} · ${env.patchSummary}` : env.cliVersion ? `旧版 ${env.cliVersion}，需 ≥ 0.8.1` : '未安装',
    },
    { id: 'auth', label: 'Google 账号', ok: hasAccount, warn: false, detail: authDetail },
  ];

  const showInstaller = env.wslOk && (!env.cliOk || Boolean(slotStatus && !slotStatus.keyringAvailable));

  return (
    <Card elevated>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle>环境配置</CardTitle>
          <Badge tone="warning">待完成</Badge>
          <InfoTooltip content="完成 WSL2、代理、google-colab-cli 与账号登录后自动收起" />
        </div>
        <Button variant="secondary" size="sm" disabled={anyBusy} onClick={onRefresh}>
          <RefreshCw className="w-3.5 h-3.5" />重检
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {steps.map((s) => (
            <div key={s.id} style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="rounded-xl p-3 flex items-start gap-2.5 min-w-0">
              {s.ok ? (
                s.warn ? <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--stelaxis-amber)' }} />
                  : <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--stelaxis-green)' }} />
              ) : (
                <XCircle className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--stelaxis-amber)' }} />
              )}
              <div className="min-w-0">
                <div className="text-xs font-semibold">{s.label}</div>
                <div className="text-[11px] mt-0.5 break-all" style={{ color: 'var(--stelaxis-text-secondary)' }}>{s.detail}</div>
              </div>
            </div>
          ))}
        </div>

        {!env.wslOk && env.distros.length > 0 ? (
          <div style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span style={{ color: 'var(--stelaxis-text-secondary)' }}>未找到 {env.wslDistro}，可选用：</span>
            <div className="flex flex-wrap gap-2">
              {env.distros.map((d) => (
                <Button key={d} variant="primary" size="sm" disabled={anyBusy} onClick={() => void handleSwitchDistro(d)}>
                  {busyKey === `distro-${d}` ? '切换中...' : `使用 ${d}`}
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        {env.wslOk && env.networkOk === false ? (
          <div style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--stelaxis-amber)' }} className="rounded-xl p-3 text-xs flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Globe className="w-4 h-4 shrink-0" /><span className="truncate">{env.networkDetail || '网络不可达'}</span>
            </div>
            <Button variant="secondary" size="sm" onClick={() => host.navigate('/settings')}>代理设置</Button>
          </div>
        ) : null}

        {showInstaller ? (
          <div style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="rounded-xl p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold">{env.cliOk ? '修复密钥环' : '安装 Colab CLI'}</span>
                <InfoTooltip content="自动安装 google-colab-cli 与 keyrings.alt 依赖" />
                <SegmentedControl
                  value={method}
                  onChange={(v) => setMethod(v as 'uv' | 'uv_install' | 'pip_user')}
                  options={[{ value: 'uv', label: 'uv' }, { value: 'uv_install', label: 'uv + CLI' }, { value: 'pip_user', label: 'pip' }]}
                />
              </div>
              {cliInstall.running ? (
                <Button variant="danger" size="sm" onClick={handleCancelInstall}><Square className="w-3 h-3" />取消</Button>
              ) : (
                <Button variant="primary" size="sm" disabled={anyBusy} onClick={() => void handleInstall()}>
                  <Download className="w-3.5 h-3.5" />{busyKey === 'install' ? '启动中...' : env.cliOk ? '修复' : '安装'}
                </Button>
              )}
            </div>
            {cliInstall.logs.length > 0 ? (
              <TerminalLog
                lines={cliInstall.logs.map((message, idx) => ({
                  seq: Math.max(0, (cliInstall.logSeq ?? cliInstall.logs.length) - cliInstall.logs.length) + idx + 1,
                  message,
                }))}
                maxHeightClass="max-h-[160px]"
              />
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {env.wslOk && env.cliOk && !env.patchOk ? (
            <Button variant="secondary" size="sm" disabled={anyBusy} onClick={() => void handleReapplyPatch()}>
              <Wrench className="w-3.5 h-3.5" />{busyKey === 'patch' ? '应用中...' : '应用补丁'}
            </Button>
          ) : null}
          {env.wslOk && env.cliOk && env.patchState && (
            <Button variant="secondary" size="sm" disabled={anyBusy} onClick={() => setRollbackOpen(true)}>回退补丁</Button>
          )}
          {env.wslOk && env.cliOk && slotStatus?.legacyTokenPresent ? (
            <Button variant="secondary" size="sm" disabled={anyBusy} data-testid="provider-clear-legacy-token" onClick={() => setClearLegacyOpen(true)}>
              {busyKey === 'legacy' ? '清理中...' : '清理旧令牌'}
            </Button>
          ) : null}
          {env.wslOk && env.cliOk && !hasAccount && !keyringBroken ? (
            <>
              <Button variant="primary" size="sm" disabled={anyBusy} onClick={() => onOpenAddAccount(false)}>
                <Key className="w-3.5 h-3.5" />登录账号
              </Button>
              {slotStatus?.unadoptedEmail && slotStatus.emailError !== 'auth_expired' ? (
                <Button variant="secondary" size="sm" disabled={anyBusy} onClick={() => void runAction('adopt', onAdoptCli, '认领失败')}>
                  {busyKey === 'adopt' ? '认领中...' : '认领账号'}
                </Button>
              ) : null}
              {slotStatus?.unadoptedEmail && slotStatus.emailError === 'network_error' ? (
                <Button variant="ghost" size="sm" disabled={anyBusy} onClick={() => onOpenAddAccount(true)}>重新登录</Button>
              ) : null}
            </>
          ) : null}
        </div>
        <ProviderActionDialog open={rollbackOpen} title="回退 CLI 补丁" confirmLabel="回退" busy={anyBusy}
          onClose={() => setRollbackOpen(false)} onConfirm={() => handleReapplyPatch('rollback')}>
          从完好的本地备份恢复 CLI 文件。回退后需要重新应用补丁才能申请云卡。
        </ProviderActionDialog>
        <ProviderActionDialog open={clearLegacyOpen} title="清理旧令牌" testId="provider-confirm-clear-legacy-token" confirmLabel="确认清理" busy={anyBusy}
          onClose={() => setClearLegacyOpen(false)} onConfirm={handleClearLegacy}>
          清理后，依赖这份旧令牌的 Colab CLI 需要重新登录。已保存的账号凭证会保留。
        </ProviderActionDialog>
      </CardContent>
    </Card>
  );
};
