import React, { useEffect, useState } from 'react';
import { CheckCircle2, XCircle, RefreshCw, Download, Key, Square, Wrench, Globe, AlertTriangle } from 'lucide-react';
import type { PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, SegmentedControl, TerminalLog } from '@nova/ui';
import type { CliInstallState, EnvironmentReport, KeyringSlotStatus } from './types.js';

interface SetupChecklistProps {
  host: PluginClientHost;
  pluginId: string;
  env: EnvironmentReport;
  slotStatus: KeyringSlotStatus | null;
  cliInstall: CliInstallState;
  hasAccount: boolean;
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
  onRefresh,
  onOpenAddAccount,
  onAdoptCli,
}) => {
  const [method, setMethod] = useState<'uv' | 'uv_install' | 'pip_user'>(
    env.uvAvailable ? 'uv' : env.pipAvailable ? 'pip_user' : 'uv_install',
  );
  const [busy, setBusy] = useState(false);
  const [patching, setPatching] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [switchingDistro, setSwitchingDistro] = useState<string | null>(null);

  useEffect(() => {
    if (cliInstall.running) return;
    setMethod((prev) => {
      if (prev === 'uv' && !env.uvAvailable) return env.pipAvailable ? 'pip_user' : 'uv_install';
      if (prev === 'uv_install' && env.uvAvailable) return 'uv';
      return prev;
    });
  }, [env.uvAvailable, env.pipAvailable, cliInstall.running]);

  const keyringBroken = Boolean(slotStatus && (!slotStatus.keyringAvailable || !slotStatus.ok));
  const authDetail = hasAccount
    ? `已登录（${slotStatus?.slotEmail || '活跃账号就绪'}）`
    : keyringBroken
      ? `WSL 密钥环或助手不可用：${slotStatus?.error || '请点击下方重装/补齐 keyrings.alt'}`
      : slotStatus?.legacyTokenPresent
        ? '检测到旧版 ~/.config/colab-cli/token.json，需清理后方可启用多账号凭证库'
        : slotStatus?.unadoptedEmail
          ? slotStatus.emailError === 'network_error'
            ? `检测到旧 CLI 凭据，但当前网络校验失败：${slotStatus.emailErrorDetail || '请检查代理'}`
            : slotStatus.emailError === 'auth_expired'
              ? '检测到旧 CLI 凭据已过期，可直接点击「登录 Google 账号」重新授权'
              : `检测到标准 CLI 已登录 ${slotStatus.unadoptedEmail}，可直接认领或新增 OAuth 登录`
          : '尚未登录 Google 账号';

  const steps = [
    {
      id: 'wsl',
      label: `1. WSL2 发行版（${env.wslDistro}）`,
      ok: env.wslOk,
      detail: env.wslOk ? `可用发行版：${env.distros.join(', ')}` : env.shellToolsDetail,
    },
    {
      id: 'tools',
      label: '2. SSH 与 Shell 基础工具',
      ok: env.shellToolsOk,
      detail: env.shellToolsDetail,
    },
    {
      id: 'network',
      label: '3. Google 网络与代理桥接',
      ok: env.networkOk !== false,
      detail: env.networkDetail || '正在检测 Google Colab 网络连通性',
    },
    {
      id: 'cli',
      label: '4. google-colab-cli (>= 0.8.1) 与热修复补丁',
      ok: env.cliOk && (env.patchOk || Boolean(env.patchDegraded)),
      warn: env.cliOk && !env.patchOk && Boolean(env.patchDegraded),
      detail: env.cliOk
        ? `${env.cliVersion} · ${env.patchSummary}`
        : env.cliVersion
          ? `检测到旧版 ${env.cliVersion}，请一键升级至 >= 0.8.1`
          : '尚未安装 google-colab-cli，可在下方一键安装',
    },
    {
      id: 'auth',
      label: '5. 登录首个 Google Colab 账号',
      ok: hasAccount,
      detail: authDetail,
    },
  ];

  const handleInstall = async () => {
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/install-cli`, {
        method: 'POST',
        body: JSON.stringify({ method }),
      });
      host.toast('info', '正在 WSL 中安装 google-colab-cli（含 keyrings.alt）');
    } catch (err) {
      host.toast('error', '启动安装失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelInstall = async () => {
    await host.fetchJson(`/api/plugins/${pluginId}/install-cli/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
  };

  const handleReapplyPatch = async () => {
    setPatching(true);
    try {
      const res = await host.fetchJson<{ ok: boolean; degraded?: boolean; summary: string }>(
        `/api/plugins/${pluginId}/apply-patches`,
        { method: 'POST', body: '{}' },
      );
      host.toast(res.ok ? 'success' : res.degraded ? 'warning' : 'error', res.ok ? '热修复补丁已就绪' : '补丁执行结果', res.summary);
      onRefresh();
    } catch (err) {
      host.toast('error', '应用补丁失败', err instanceof Error ? err.message : String(err));
    } finally {
      setPatching(false);
    }
  };

  const handleSwitchDistro = async (distro: string) => {
    setSwitchingDistro(distro);
    try {
      await host.fetchJson(`/api/core/settings/${encodeURIComponent(pluginId)}`, {
        method: 'PUT',
        body: JSON.stringify({ wslDistro: distro }),
      });
      host.toast('success', `已切换 WSL2 发行版至 ${distro}`);
      onRefresh();
    } catch (err) {
      host.toast('error', '切换发行版失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchingDistro(null);
    }
  };

  const handleClearLegacy = async () => {
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/accounts/clear-legacy`, { method: 'POST', body: '{}' });
      host.toast('success', '已清理旧版 token.json，请重新登录 Google 账号');
      onRefresh();
    } catch (err) {
      host.toast('error', '清理失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAdopt = async () => {
    setAdopting(true);
    try {
      await onAdoptCli();
    } finally {
      setAdopting(false);
    }
  };

  const showInstaller = env.wslOk && (!env.cliOk || (slotStatus && !slotStatus.keyringAvailable));

  return (
    <Card elevated>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle>首次运行环境引导（5 步完成原生态就绪）</CardTitle>
          <Badge tone="warning">待完成</Badge>
        </div>
        <Button variant="secondary" size="sm" onClick={onRefresh}>
          <RefreshCw className="w-3.5 h-3.5" />
          重新检测
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {steps.map((s) => (
            <div
              key={s.id}
              style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
              className="rounded-xl p-3 flex items-start gap-2.5"
            >
              {s.ok ? (
                s.warn ? (
                  <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color: 'var(--nova-amber)' }} />
                ) : (
                  <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color: 'var(--nova-green)' }} />
                )
              ) : (
                <XCircle className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color: 'var(--nova-amber)' }} />
              )}
              <div className="min-w-0">
                <div className="text-xs font-semibold">{s.label}</div>
                <div className="text-[11px] mt-0.5 break-all" style={{ color: 'var(--nova-text-secondary)' }}>
                  {s.detail}
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* One-click WSL distro switcher when configured distro doesn't exist */}
        {!env.wslOk && env.distros.length > 0 ? (
          <div
            style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
            className="rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
              未找到默认配置的 <code className="font-mono">{env.wslDistro}</code>，可一键切换至已检测到的发行版：
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {env.distros.map((d) => (
                <Button
                  key={d}
                  variant="primary"
                  size="sm"
                  disabled={switchingDistro !== null}
                  onClick={() => void handleSwitchDistro(d)}
                >
                  {switchingDistro === d ? '切换中...' : `使用 ${d}`}
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        {/* Network unreachable guidance */}
        {env.wslOk && env.networkOk === false ? (
          <div
            style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--nova-amber)' }}
            className="rounded-xl p-3 text-xs flex flex-wrap items-center justify-between gap-2"
          >
            <div className="flex items-start gap-2">
              <Globe className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span>{env.networkDetail}</span>
            </div>
            <Button variant="secondary" size="sm" onClick={() => host.navigate('/settings')}>
              打开代理设置
            </Button>
          </div>
        ) : null}

        {showInstaller ? (
          <div
            style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
            className="rounded-xl p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="text-xs font-semibold">
                  {env.cliOk ? '修复 WSL 密钥环后端（补齐 keyrings.alt）' : '一键安装 / 升级 google-colab-cli'}
                </div>
                <SegmentedControl
                  value={method}
                  onChange={(v) => setMethod(v as 'uv' | 'uv_install' | 'pip_user')}
                  options={[
                    { value: 'uv', label: 'uv tool（推荐）' },
                    { value: 'uv_install', label: '安装 uv + CLI' },
                    { value: 'pip_user', label: 'pip --user' },
                  ]}
                />
              </div>
              <div className="flex items-center gap-2">
                {cliInstall.running ? (
                  <Button variant="danger" size="sm" onClick={handleCancelInstall}>
                    <Square className="w-3 h-3" />
                    取消安装
                  </Button>
                ) : (
                  <Button variant="primary" size="sm" disabled={busy} onClick={handleInstall}>
                    <Download className="w-3.5 h-3.5" />
                    {env.cliOk ? '一键修复并重装' : '开始安装'}
                  </Button>
                )}
              </div>
            </div>
            {cliInstall.logs.length > 0 ? (
              <TerminalLog
                lines={cliInstall.logs.map((message, idx) => {
                  const baseSeq = Math.max(0, (cliInstall.logSeq ?? cliInstall.logs.length) - cliInstall.logs.length);
                  return { seq: baseSeq + idx + 1, message };
                })}
                maxHeightClass="max-h-[180px]"
              />
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {env.wslOk && env.cliOk && !env.patchOk ? (
            <Button variant="secondary" size="sm" disabled={patching} onClick={handleReapplyPatch}>
              <Wrench className="w-3.5 h-3.5" />
              {patching ? '应用中...' : '重新应用热修复补丁'}
            </Button>
          ) : null}

          {env.wslOk && env.cliOk && slotStatus?.legacyTokenPresent ? (
            <Button variant="secondary" size="sm" disabled={busy} onClick={handleClearLegacy}>
              清理旧版 token.json
            </Button>
          ) : null}

          {env.wslOk && env.cliOk && !hasAccount && !keyringBroken ? (
            <>
              <Button variant="primary" size="sm" onClick={() => onOpenAddAccount(false)}>
                <Key className="w-3.5 h-3.5" />
                登录 Google 账号（OAuth）
              </Button>
              {slotStatus?.unadoptedEmail && slotStatus.emailError !== 'auth_expired' ? (
                <Button variant="secondary" size="sm" disabled={adopting} onClick={handleAdopt}>
                  {adopting ? '认领中...' : `认领当前 CLI 账号（${slotStatus.unadoptedEmail}）`}
                </Button>
              ) : null}
              {slotStatus?.unadoptedEmail && slotStatus.emailError === 'network_error' ? (
                <Button variant="ghost" size="sm" onClick={() => onOpenAddAccount(true)}>
                  跳过旧凭据直接重新登录
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
};
