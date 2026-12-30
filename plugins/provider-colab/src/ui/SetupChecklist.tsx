import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, Download, Globe, Key, RefreshCw, Square, Wrench, XCircle } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, InfoTooltip, TerminalLog } from '@stelaxis/ui';
import type { CliInstallState, EnvironmentReport, KeyringSlotStatus } from './types.js';
import { ProviderActionDialog } from './ProviderActionDialog.js';

interface PatchItemView { name: string; label: string; status: string; statusLabel: string; impact: string }
interface PatchCommandsView { apply: string; rollback: string; syncDeps?: string }
interface EnvironmentReportExt extends EnvironmentReport {
  patchDependencyMismatch?: boolean; patchItems?: readonly PatchItemView[]; patchCommands?: PatchCommandsView;
}
interface SetupChecklistProps {
  host: PluginClientHost; pluginId: string; env: EnvironmentReport; slotStatus: KeyringSlotStatus | null;
  cliInstall: CliInstallState; hasAccount: boolean; mode?: 'full' | 'banner'; issueSummary?: string | null;
  onRefresh: () => void; onOpenAddAccount: (forceReplace?: boolean) => void; onAdoptCli: () => Promise<void>;
}

const SURFACE_BOX = { background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' };
const WARN_BOX = { background: 'rgba(255,149,0,0.09)', color: 'var(--stelaxis-amber)' };

const PatchDetails: React.FC<{ env: EnvironmentReportExt }> = ({ env }) => {
  const vers = env.patchVersions;
  const verCli = env.cliVersion || vers?.cli || null;
  const mismatch = Boolean(env.patchDependencyMismatch || (vers?.requiredKernel && vers.kernel !== vers.requiredKernel));
  const items = env.patchItems ?? [];
  const cmds = env.patchCommands;
  if (!vers && items.length === 0 && !cmds) return null;
  const copyRows: { label: string; cmd: string }[] = cmds ? [
    { label: '复制修复命令', cmd: cmds.apply },
    { label: '复制回退命令', cmd: cmds.rollback },
    ...(cmds.syncDeps ? [{ label: '复制依赖命令', cmd: cmds.syncDeps }] : []),
  ] : [];
  return (
    <div style={{ ...SURFACE_BOX, color: 'var(--stelaxis-text)' }} className="rounded-xl p-3 space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold">CLI 补丁与依赖状态</span>
          {env.patchState === 'legacy_active' ? <Badge tone="warning">旧补丁生效</Badge> : null}
          {env.patchState === 'degraded' || mismatch ? <Badge tone="danger">补丁降级</Badge> : null}
        </div>
        {vers ? (
          <span className="text-[11px] font-mono" style={{ color: mismatch ? 'var(--stelaxis-red)' : 'var(--stelaxis-text-secondary)' }}>
            CLI {verCli ?? '未知'} · kernel-client {vers.kernel ?? '缺失'}{vers.requiredKernel ? ` (要求 ${vers.requiredKernel})` : ''}
          </span>
        ) : null}
      </div>
      {items.length > 0 ? (
        <div className="space-y-1.5">
          {items.map((item) => {
            const ok = item.status === 'active' || item.status === 'patched';
            const legacy = item.status === 'legacy_active';
            return (
              <div key={item.name} className="flex flex-wrap items-start justify-between gap-2 text-[11px]">
                <div className="min-w-0 flex-1">
                  <span className="font-medium">{item.label}</span>
                  {!ok && item.impact ? <span className="ml-1.5" style={{ color: 'var(--stelaxis-text-secondary)' }}>— {item.impact}</span> : null}
                </div>
                <Badge tone={ok ? 'success' : legacy ? 'warning' : 'danger'}>{item.statusLabel}</Badge>
              </div>
            );
          })}
        </div>
      ) : null}
      {copyRows.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pt-1" style={{ borderTop: '1px solid var(--stelaxis-border)' }}>
          {copyRows.map(({ label, cmd }) => (
            <button key={label} type="button" data-stelaxis-copy={cmd} title={cmd}
              style={{ background: 'var(--stelaxis-surface-elevated)', border: '1px solid var(--stelaxis-border)', color: 'var(--stelaxis-text-secondary)' }}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] cursor-pointer hover:border-[var(--stelaxis-border-strong)]">
              <Copy className="w-3 h-3 shrink-0" />{label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
};

export const SetupChecklist: React.FC<SetupChecklistProps> = ({
  host, pluginId, env, slotStatus, cliInstall, hasAccount, mode = 'full', issueSummary, onRefresh, onOpenAddAccount, onAdoptCli,
}) => {
  const envExt: EnvironmentReportExt = env;
  const [method, setMethod] = useState<'uv' | 'uv_install' | 'pip_user'>(
    env.uvAvailable ? 'uv' : env.pipAvailable ? 'pip_user' : 'uv_install',
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const actionPending = useRef(false);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [clearLegacyOpen, setClearLegacyOpen] = useState(false);
  const [showPatchDetail, setShowPatchDetail] = useState(false);

  useEffect(() => {
    if (cliInstall.running) return;
    setMethod((prev) => {
      if (prev === 'pip_user' && !env.pipAvailable) return env.uvAvailable ? 'uv' : 'uv_install';
      if (prev === 'uv' && !env.uvAvailable) return env.pipAvailable ? 'pip_user' : 'uv_install';
      if (prev === 'uv_install' && env.uvAvailable) return 'uv';
      return prev;
    });
  }, [env.uvAvailable, env.pipAvailable, cliInstall.running]);

  const anyBusy = busyKey !== null;
  const keyringBroken = Boolean(slotStatus && (!slotStatus.keyringAvailable || !slotStatus.ok));
  const patchMismatch = Boolean(envExt.patchDependencyMismatch || (envExt.patchVersions?.requiredKernel && envExt.patchVersions.kernel !== envExt.patchVersions.requiredKernel));
  const patchDegraded = envExt.patchState === 'degraded' || patchMismatch;
  const patchLegacy = !patchDegraded && envExt.patchState === 'legacy_active';
  const patchBad = env.cliOk && (!env.patchOk || patchDegraded || patchLegacy);
  const verCli = env.cliVersion || envExt.patchVersions?.cli || null;

  const runAction = async (key: string, fn: () => Promise<void>, failTitle: string) => {
    if (actionPending.current) return;
    actionPending.current = true; setBusyKey(key);
    try { await fn(); }
    catch (err) { host.toast('error', failTitle, err instanceof Error ? err.message : String(err)); }
    finally { actionPending.current = false; setBusyKey(null); }
  };

  const handleInstall = () => runAction('install', async () => {
    await host.fetchJson(`/api/plugins/${pluginId}/install-cli`, { method: 'POST', body: JSON.stringify({ method }) });
    host.toast('info', '正在安装 CLI');
  }, '启动安装失败');

  const handleReapplyPatch = (action: 'apply' | 'rollback' = 'apply') => runAction('patch', async () => {
    const res = await host.fetchJson<{ ok: boolean; degraded?: boolean; summary: string }>(
      `/api/plugins/${pluginId}/apply-patches`, { method: 'POST', body: JSON.stringify({ action }) },
    );
    if (res.ok && action === 'rollback') setRollbackOpen(false);
    host.toast(res.ok ? 'success' : res.degraded ? 'warning' : 'error', res.ok ? (action === 'apply' ? '补丁已就绪' : '补丁已回退') : '补丁异常', res.summary);
    onRefresh();
  }, '应用补丁失败');

  const handleSwitchDistro = (distro: string) => runAction(`distro-${distro}`, async () => {
    await host.fetchJson(`/api/core/settings/${encodeURIComponent(pluginId)}`, { method: 'PUT', body: JSON.stringify({ wslDistro: distro }) });
    host.toast('success', `已切换至 ${distro}`); onRefresh();
  }, '切换失败');

  const handleClearLegacy = () => runAction('legacy', async () => {
    await host.fetchJson(`/api/plugins/${pluginId}/accounts/clear-legacy`, { method: 'POST', body: '{}' });
    host.toast('success', '已清理旧令牌'); setClearLegacyOpen(false); onRefresh();
  }, '清理失败');

  const handleCancelInstall = () => { void host.fetchJson(`/api/plugins/${pluginId}/install-cli/cancel`, { method: 'POST', body: '{}' }).catch(() => {}); };

  const dialogs = (
    <>
      <ProviderActionDialog open={rollbackOpen} title="回退 CLI 补丁" confirmLabel="回退" busy={anyBusy}
        onClose={() => setRollbackOpen(false)} onConfirm={() => handleReapplyPatch('rollback')}>
        从完好的本地备份恢复 CLI 文件。回退后需要重新应用补丁才能申请云卡。
      </ProviderActionDialog>
      <ProviderActionDialog open={clearLegacyOpen} title="清理旧令牌" testId="provider-confirm-clear-legacy-token" confirmLabel="确认清理" busy={anyBusy}
        onClose={() => setClearLegacyOpen(false)} onConfirm={handleClearLegacy}>
        清理后，依赖这份旧令牌的 Colab CLI 需要重新登录。已保存的账号凭证会保留。
      </ProviderActionDialog>
    </>
  );

  if (mode === 'banner') {
    const netBad = env.networkOk === false;
    const text = issueSummary || (netBad ? env.networkDetail || '网络或代理不可达'
      : keyringBroken ? slotStatus?.error || '系统密钥环不可用'
      : patchBad ? env.patchSummary || 'CLI 补丁需修复' : '环境状态异常');
    return (
      <div className="space-y-2">
        <div style={{ ...WARN_BOX, border: '1px solid rgba(255,149,0,0.2)' }} className="rounded-xl px-3.5 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {netBad ? <Globe className="w-3.5 h-3.5 shrink-0" /> : <AlertTriangle className="w-3.5 h-3.5 shrink-0" />}
            {patchDegraded ? <Badge tone="danger">补丁降级</Badge> : patchLegacy ? <Badge tone="warning">旧补丁生效</Badge> : null}
            <span className="truncate" title={text}>{text}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {netBad ? <Button variant="secondary" size="sm" onClick={() => host.navigate('/settings')}>代理设置</Button> : null}
            {keyringBroken ? <Button variant="secondary" size="sm" disabled={anyBusy || netBad || cliInstall.running} onClick={() => void handleInstall()}>修复密钥环</Button> : null}
            {patchBad ? (
              <>
                <Button variant="secondary" size="sm" disabled={anyBusy} onClick={() => void handleReapplyPatch()}><Wrench className="w-3 h-3" />{busyKey === 'patch' ? '修复中...' : '修复补丁'}</Button>
                <Button variant="ghost" size="sm" disabled={anyBusy} onClick={() => setRollbackOpen(true)}>回退补丁</Button>
                <Button variant="ghost" size="sm" onClick={() => setShowPatchDetail((v) => !v)}>{showPatchDetail ? '收起详情' : '补丁详情'}</Button>
              </>
            ) : null}
            <Button variant="ghost" size="sm" disabled={anyBusy} onClick={onRefresh}><RefreshCw className="w-3 h-3" />重检</Button>
          </div>
        </div>
        {patchBad && showPatchDetail ? <PatchDetails env={envExt} /> : null}
        {dialogs}
      </div>
    );
  }

  const authDetail = hasAccount ? slotStatus?.slotEmail || '已登录'
    : keyringBroken ? slotStatus?.error || '密钥环不可用，请修复'
    : slotStatus?.legacyTokenPresent ? '需先清理旧版 token.json'
    : slotStatus?.unadoptedEmail
      ? slotStatus.emailError === 'network_error' ? `网络校验失败：${slotStatus.emailErrorDetail || '请检查代理'}`
      : slotStatus.emailError === 'auth_expired' ? '旧凭据已过期，请重新登录' : `可认领 ${slotStatus.unadoptedEmail}`
    : '未登录';
  const cliDetail = env.cliOk ? `${verCli ?? '版本未知'} · ${env.patchSummary}`
    : verCli ? `旧版 ${verCli}，需 ≥ 0.8.1`
    : env.cliPath ? '已安装，无法解析版本' : '未安装';
  const steps = [
    { id: 'wsl', label: `WSL2 · ${env.wslDistro}`, ok: env.wslOk, warn: false, detail: env.wslOk ? env.distros.join(', ') : env.shellToolsDetail },
    { id: 'tools', label: '基础工具', ok: env.shellToolsOk, warn: false, detail: env.shellToolsDetail },
    { id: 'network', label: '网络代理', ok: env.networkOk !== false, warn: false, detail: env.networkDetail || '检测中' },
    { id: 'cli', label: 'Colab CLI', ok: env.cliOk && !patchDegraded, warn: env.cliOk && patchLegacy, detail: cliDetail },
    { id: 'auth', label: 'Google 账号', ok: hasAccount, warn: false, detail: authDetail },
  ];
  const installOptions: { value: 'uv' | 'uv_install' | 'pip_user'; label: string; disabled: boolean }[] = [
    { value: 'uv', label: 'uv', disabled: !env.uvAvailable },
    ...(!env.uvAvailable ? [{ value: 'uv_install' as const, label: 'uv + CLI', disabled: false }] : []),
    { value: 'pip_user', label: 'pip', disabled: !env.pipAvailable },
  ];
  const showInstaller = env.wslOk && (!env.cliOk || keyringBroken || patchMismatch);

  return (
    <Card elevated>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle>环境配置</CardTitle><Badge tone="warning">待完成</Badge>
          <InfoTooltip content="完成 WSL2、代理、google-colab-cli 与账号登录后自动收起" />
        </div>
        <Button variant="secondary" size="sm" disabled={anyBusy} onClick={onRefresh}><RefreshCw className="w-3.5 h-3.5" />重检</Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {steps.map((s) => (
            <div key={s.id} style={SURFACE_BOX} className="rounded-xl p-3 flex items-start gap-2.5 min-w-0">
              {s.ok ? (s.warn ? <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--stelaxis-amber)' }} />
                : <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--stelaxis-green)' }} />)
                : <XCircle className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--stelaxis-amber)' }} />}
              <div className="min-w-0">
                <div className="text-xs font-semibold">{s.label}</div>
                <div className="text-[11px] mt-0.5 break-all" style={{ color: 'var(--stelaxis-text-secondary)' }}>{s.detail}</div>
              </div>
            </div>
          ))}
        </div>
        {patchBad ? <PatchDetails env={envExt} /> : null}
        {!env.wslOk && env.distros.length > 0 ? (
          <div style={SURFACE_BOX} className="rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span style={{ color: 'var(--stelaxis-text-secondary)' }}>未找到 {env.wslDistro}，可选用：</span>
            <div className="flex flex-wrap gap-2">
              {env.distros.map((d) => <Button key={d} variant="primary" size="sm" disabled={anyBusy} onClick={() => void handleSwitchDistro(d)}>{busyKey === `distro-${d}` ? '切换中...' : `使用 ${d}`}</Button>)}
            </div>
          </div>
        ) : null}
        {env.wslOk && env.networkOk === false ? (
          <div style={WARN_BOX} className="rounded-xl p-3 text-xs flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0"><Globe className="w-4 h-4 shrink-0" /><span className="truncate">{env.networkDetail || '网络不可达'}</span></div>
            <Button variant="secondary" size="sm" onClick={() => host.navigate('/settings')}>代理设置</Button>
          </div>
        ) : null}
        {showInstaller ? (
          <div style={SURFACE_BOX} className="rounded-xl p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold">{!env.cliOk ? '安装 Colab CLI' : keyringBroken ? '修复密钥环' : '对齐 CLI 依赖'}</span>
                <InfoTooltip content="安装固定版本范围的 google-colab-cli 与 keyrings.alt 依赖" />
                <div role="group" aria-label="安装方式" style={{ background: 'var(--stelaxis-surface-hover)', borderColor: 'var(--stelaxis-border)' }} className="inline-flex items-center p-0.5 border rounded-xl gap-0.5">
                  {installOptions.map((opt) => (
                    <button key={opt.value} type="button" disabled={opt.disabled || cliInstall.running} aria-pressed={method === opt.value} onClick={() => setMethod(opt.value)}
                      style={method === opt.value ? { background: 'var(--stelaxis-accent-soft)', color: 'var(--stelaxis-accent)', boxShadow: 'inset 0 0 0 1px var(--stelaxis-accent)' } : { color: 'var(--stelaxis-text-secondary)' }}
                      className="px-3 py-1 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">{opt.label}</button>
                  ))}
                </div>
              </div>
              {cliInstall.running
                ? <Button variant="danger" size="sm" onClick={handleCancelInstall}><Square className="w-3 h-3" />取消</Button>
                : <Button variant="primary" size="sm" disabled={anyBusy || env.networkOk === false} onClick={() => void handleInstall()}><Download className="w-3.5 h-3.5" />{busyKey === 'install' ? '启动中...' : env.cliOk ? '修复' : '安装'}</Button>}
            </div>
            {cliInstall.logs.length > 0 ? <TerminalLog lines={cliInstall.logs.map((message, idx) => ({ seq: Math.max(0, (cliInstall.logSeq ?? cliInstall.logs.length) - cliInstall.logs.length) + idx + 1, message }))} maxHeightClass="max-h-[160px]" /> : null}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {patchBad ? <Button variant="secondary" size="sm" disabled={anyBusy} onClick={() => void handleReapplyPatch()}><Wrench className="w-3.5 h-3.5" />{busyKey === 'patch' ? '应用中...' : '应用补丁'}</Button> : null}
          {env.wslOk && env.cliOk && env.patchState ? <Button variant="secondary" size="sm" disabled={anyBusy} onClick={() => setRollbackOpen(true)}>回退补丁</Button> : null}
          {env.wslOk && env.cliOk && slotStatus?.legacyTokenPresent ? <Button variant="secondary" size="sm" disabled={anyBusy} data-testid="provider-clear-legacy-token" onClick={() => setClearLegacyOpen(true)}>{busyKey === 'legacy' ? '清理中...' : '清理旧令牌'}</Button> : null}
          {env.wslOk && env.cliOk && !hasAccount && !keyringBroken ? (
            <>
              <Button variant="primary" size="sm" disabled={anyBusy || env.networkOk === false} onClick={() => onOpenAddAccount(false)}><Key className="w-3.5 h-3.5" />登录账号</Button>
              {slotStatus?.unadoptedEmail && slotStatus.emailError !== 'auth_expired' ? <Button variant="secondary" size="sm" disabled={anyBusy || env.networkOk === false} onClick={() => void runAction('adopt', onAdoptCli, '认领失败')}>{busyKey === 'adopt' ? '认领中...' : '认领账号'}</Button> : null}
              {slotStatus?.unadoptedEmail && slotStatus.emailError === 'network_error' ? <Button variant="ghost" size="sm" disabled={anyBusy || env.networkOk === false} onClick={() => onOpenAddAccount(true)}>重新登录</Button> : null}
            </>
          ) : null}
        </div>
        {dialogs}
      </CardContent>
    </Card>
  );
};
