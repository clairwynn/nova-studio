import React, { useEffect, useState } from 'react';
import { CheckCircle2, XCircle, RefreshCw, Download, Key, Square } from 'lucide-react';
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
  onOpenAddAccount: () => void;
  onAdoptCli: () => void;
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

  useEffect(() => {
    if (cliInstall.running) return;
    setMethod((prev) => {
      if (prev === 'uv' && !env.uvAvailable) return env.pipAvailable ? 'pip_user' : 'uv_install';
      if (prev === 'uv_install' && env.uvAvailable) return 'uv';
      return prev;
    });
  }, [env.uvAvailable, env.pipAvailable, cliInstall.running]);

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
      id: 'cli',
      label: '3. google-colab-cli (>= 0.8.1) 与热修复补丁',
      ok: env.cliOk && env.patchOk,
      detail: env.cliOk
        ? `${env.cliVersion} · ${env.patchSummary}`
        : env.cliVersion
          ? `检测到旧版 ${env.cliVersion}，请一键升级至 >= 0.8.1`
          : '尚未安装 google-colab-cli，可在下方一键安装',
    },
    {
      id: 'auth',
      label: '4. 登录首个 Google Colab 账号',
      ok: hasAccount,
      detail: hasAccount
        ? `已登录（${slotStatus?.slotEmail || '活跃账号就绪'}）`
        : slotStatus?.unadoptedEmail
          ? `检测到标准 CLI 已登录 ${slotStatus.unadoptedEmail}，可直接认领或新增 OAuth 登录`
          : '尚未登录 Google 账号',
    },
  ];

  const handleInstall = async () => {
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/install-cli`, {
        method: 'POST',
        body: JSON.stringify({ method }),
      });
      host.toast('info', '正在 WSL 中安装 google-colab-cli');
    } catch (err) {
      host.toast('error', '启动安装失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelInstall = async () => {
    await host.fetchJson(`/api/plugins/${pluginId}/install-cli/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
  };

  return (
    <Card elevated>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle>首次运行环境引导（4 步完成原生态就绪）</CardTitle>
          <Badge tone="warning">待完成</Badge>
        </div>
        <Button variant="secondary" size="sm" onClick={onRefresh}>
          <RefreshCw className="w-3.5 h-3.5" />
          重新检测
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {steps.map((s) => (
            <div
              key={s.id}
              style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
              className="rounded-xl p-3 flex items-start gap-2.5"
            >
              {s.ok ? (
                <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color: 'var(--nova-green)' }} />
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

        {env.wslOk && !env.cliOk ? (
          <div
            style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
            className="rounded-xl p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="text-xs font-semibold">一键安装 / 升级 google-colab-cli</div>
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
                    开始安装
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

        {env.wslOk && env.cliOk && !hasAccount ? (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button variant="primary" size="sm" onClick={onOpenAddAccount}>
              <Key className="w-3.5 h-3.5" />
              登录 Google 账号（OAuth）
            </Button>
            {slotStatus?.unadoptedEmail ? (
              <Button variant="secondary" size="sm" onClick={onAdoptCli}>
                认领当前 CLI 账号（{slotStatus.unadoptedEmail}）
              </Button>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
};
