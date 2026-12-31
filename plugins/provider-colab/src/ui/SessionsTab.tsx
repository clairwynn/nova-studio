import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Clock, Copy, ExternalLink, Link2, Plus, Shield, ShieldCheck, Square, Terminal, X } from 'lucide-react';
import type { ComputeAccount, ComputePendingAllocation, ComputeSession, PluginClientHost, PortForwardInfo } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Select, StatusDot } from '@stelaxis/ui';
import type { ActiveProvisionView, StoppedSessionView } from './types.js';
import { ProvisionCards } from './ProvisionCards.js';
import { PendingAllocations } from './PendingAllocations.js';
import { ProviderActionDialog } from './ProviderActionDialog.js';
import { formatCooldownBadge } from './poolBalance.js';
import { isG4Tier, protectsSession } from '../sessionProtection.js';

const ENDED_REASONS: Record<StoppedSessionView['reason'], string> = {
  user: '手动停卡', cli: 'CLI 停卡', cost_guard: '守卫自停', automatic: '自动停卡', vanished: '远端回收',
};
const FWD_STATE: Record<NonNullable<PortForwardInfo['state']>, string> = {
  starting: '连接中', up: '已连接', reconnecting: '重连中', error: '连接异常',
};
const FWD_HEALTH: Record<Exclude<NonNullable<PortForwardInfo['health']>, 'unknown'>, string> = {
  healthy: '健康', unhealthy: '异常',
};
type SortKey = 'started' | 'rate' | 'spend' | 'autoStop';

interface SessionsTabProps {
  host: PluginClientHost; pluginId: string; setupReady: boolean;
  accounts: ComputeAccount[]; sessions: ComputeSession[]; forwards: PortForwardInfo[];
  activeProvisions: ActiveProvisionView[]; pendingAllocations?: readonly ComputePendingAllocation[];
  recentlyEnded: StoppedSessionView[]; defaultExtendMin: number;
  onRefresh: () => void; onOpenNewSession: () => void;
  onOpenQuickExec: (session: ComputeSession) => void; onOpenForward: (session: ComputeSession) => void;
  onSwitchAccount: (accountId: string) => void;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export const SessionsTab: React.FC<SessionsTabProps> = ({
  host, pluginId, setupReady, accounts, sessions, forwards,
  activeProvisions, pendingAllocations = [], recentlyEnded, defaultExtendMin,
  onRefresh, onOpenNewSession, onOpenQuickExec, onOpenForward, onSwitchAccount,
}) => {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [stopTarget, setStopTarget] = useState<ComputeSession | null>(null);
  const [cancelWatchTarget, setCancelWatchTarget] = useState<ComputeSession | null>(null);
  const [provisionTarget, setProvisionTarget] = useState<ActiveProvisionView | null>(null);
  const [forwardTarget, setForwardTarget] = useState<PortForwardInfo | null>(null);
  const actPending = useRef(false);
  const [filterAccount, setFilterAccount] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('started');
  const [historyPage, setHistoryPage] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasTickingCooldown = accounts.some((a) => typeof a.cooldownUntilMs === 'number' && a.cooldownUntilMs > nowMs && a.cooldownUntilMs < 8.64e15);

  // Local display clock via recursive setTimeout (zero network polling; 1s when cooldown active)
  useEffect(() => {
    if (sessions.length === 0 && !hasTickingCooldown) return;
    setNowMs(Date.now());
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stepMs = hasTickingCooldown ? 1_000 : 15_000;
    const schedule = () => { timer = setTimeout(() => { setNowMs(Date.now()); schedule(); }, stepMs); };
    schedule();
    return () => { if (timer) clearTimeout(timer); };
  }, [sessions.length, hasTickingCooldown]);

  const act = async (key: string, endpoint: string, body: Record<string, unknown>, okTitle: string) => {
    if (actPending.current) return false;
    actPending.current = true;
    setBusyKey(key);
    try {
      const res = await host.fetchJson<{ ok?: boolean; message?: string; watchdogArmed?: boolean }>(`/api/plugins/${pluginId}${endpoint}`, { method: 'POST', body: JSON.stringify(body) });
      if (res.ok === false) throw new Error(res.message || '会话状态已变化，请刷新后重试');
      if ((endpoint === '/sessions/set-auto-stop' || endpoint === '/extend') && res.watchdogArmed === false) {
        host.toast('warning', '云端定时状态未确认', '本机守卫已启用，退出后请核对会话');
      } else host.toast('success', okTitle);
      onRefresh();
      return true;
    } catch (err) {
      host.toast('error', '操作失败', err instanceof Error ? err.message : String(err));
      return false;
    } finally { actPending.current = false; setBusyKey(null); }
  };

  const sortSessions = (a: ComputeSession, b: ComputeSession) => {
    if (sortBy === 'rate') return (b.estimatedRateCuPerHour ?? -1) - (a.estimatedRateCuPerHour ?? -1);
    if (sortBy === 'spend') return (b.estimatedSpendCu ?? -1) - (a.estimatedSpendCu ?? -1);
    if (sortBy === 'autoStop') return (a.autoStopAt ?? Infinity) - (b.autoStopAt ?? Infinity);
    return (b.startedAt ?? '').localeCompare(a.startedAt ?? '');
  };
  const historyTotalPages = Math.max(1, Math.ceil(recentlyEnded.length / 8));
  const historyOffset = Math.min(historyPage * 8, (historyTotalPages - 1) * 8);
  const sortedAccounts = accounts.filter((acc) => !filterAccount || filterAccount === acc.id).sort((a, b) => Number(b.active) - Number(a.active));
  const grouped = sortedAccounts
    .map((acc) => ({ acc, items: sessions.filter((s) => s.accountId === acc.id).sort(sortSessions) }))
    .filter((g) => g.items.length > 0);
  const ungrouped = sessions.filter((s) => !accounts.some((a) => a.id === s.accountId)).sort(sortSessions);
  if (!filterAccount && ungrouped.length > 0) grouped.push({ acc: { id: '__other__', label: '其他', active: false }, items: ungrouped });

  return (
    <div className="space-y-4">
      <PendingAllocations host={host} pluginId={pluginId} records={pendingAllocations} onRefresh={onRefresh} />
      <ProvisionCards items={activeProvisions} disabled={busyKey !== null} onCancel={setProvisionTarget} />

      {(accounts.length > 1 || sessions.length > 1) && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {accounts.length > 1 && (
            <label className="flex items-center gap-2">账号筛选
              <Select value={filterAccount} onChange={(event) => setFilterAccount(event.target.value)}>
                <option value="">全部账号</option>
                {accounts.map((account) => <option key={account.id} value={account.id}>{account.email || account.label}</option>)}
              </Select>
            </label>
          )}
          {sessions.length > 1 && (
            <label className="flex items-center gap-2">排序
              <Select value={sortBy} onChange={(event) => setSortBy(event.target.value as SortKey)}>
                <option value="started">按启动时间</option>
                <option value="rate">按消耗速率</option>
                <option value="spend">按累计花费</option>
                <option value="autoStop">按自停剩余</option>
              </Select>
            </label>
          )}
        </div>
      )}
      {grouped.length === 0 ? (
        <Card elevated><EmptyState title="暂无活跃云卡" description="新建会话或从其他模块自动调度"
          action={<Button variant="primary" disabled={!setupReady} onClick={onOpenNewSession}><Plus className="w-3.5 h-3.5" />新建会话</Button>} /></Card>
      ) : (
        grouped.map(({ acc, items }) => {
          const cd = formatCooldownBadge(acc.cooldownUntilMs, nowMs);
          return (
          <div key={acc.id} className="space-y-3">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-semibold truncate">{acc.email || acc.label}</span>
                <Badge tone={acc.active ? 'accent' : 'neutral'}>{acc.active ? '当前' : '后台'}</Badge>
                {cd ? <Badge tone="warning">{cd}</Badge> : null}
              </div>
              {!acc.active && acc.id !== '__other__' ? <Button variant="ghost" size="sm" onClick={() => onSwitchAccount(acc.id)}>切换</Button> : null}
            </div>

            {items.map((s) => {
              const sForwards = acc.active ? forwards.filter((f) => f.sessionName === s.name) : [];
              const startedMs = s.startedAt ? Date.parse(s.startedAt) : NaN;
              const uptime = Number.isFinite(startedMs) ? formatDuration(nowMs - startedMs) : '未知';
              const protectedSession = protectsSession(s);
              const lockReason = s.lockOwner ? '正由任务 ' + s.lockOwner.label + ' 使用' : undefined;
              const holdBlocksManualStop = Boolean(s.lockOwner || (s.releaseHold && s.releaseHold !== 'reused'));
              const holdBlocksDeadline = Boolean(s.lockOwner || s.releaseHold);
              const holdBadgeLabel = s.releaseHold === 'paused' ? '训练已暂停'
                : s.releaseHold === 'unarchived' ? '未归档'
                : s.releaseHold === 'pending' ? '待核实'
                : s.releaseHold === 'busy' && !s.lockOwner ? '任务占用中' : null;
              const deadlineReason = lockReason ?? holdBadgeLabel ?? (s.releaseHold === 'reused' ? '复用会话不可设自动停卡' : undefined);
              const stopReason = lockReason ?? (holdBlocksManualStop ? holdBadgeLabel ?? '会话受保护' : undefined) ?? (isG4Tier(s.hardware, s.gpuName) ? 'G4 会话受保护' : undefined);
              const autoStopRemain = typeof s.autoStopAt === 'number'
                ? s.autoStopAt <= nowMs ? '即将停卡' : formatDuration(s.autoStopAt - nowMs)
                : null;
              return (
                <Card key={`${s.accountId}-${s.endpoint || s.name}`} elevated>
                  <CardHeader className="flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap min-w-0">
                      <StatusDot tone="active" pulse />
                      <span className="text-sm font-semibold font-mono min-w-0 [overflow-wrap:anywhere]">{s.name}</span>
                      <Badge tone="accent">{s.gpuName || s.hardware}</Badge>
                      {s.vramMib ? <Badge tone="neutral" className="tabular-nums">{(s.vramMib / 1024).toFixed(1)} GB</Badge> : null}
                      {s.highMem ? <Badge tone="neutral">高内存</Badge> : null}
                      {s.driveMounted ? <Badge tone="success">Drive</Badge> : null}
                      {s.unmanaged ? <Badge tone="warning">未纳管</Badge> : null}
                      {s.reused && <Badge tone="neutral">复用</Badge>}
                      {s.lockOwner && <Badge tone="warning">占用中 · {s.lockOwner.label}</Badge>}
                      {holdBadgeLabel && <Badge tone="warning">{holdBadgeLabel}</Badge>}
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {!s.unmanaged && acc.active ? (
                        <>
                          <span className="inline-flex" title={lockReason}><Button variant="secondary" size="sm" title={lockReason} disabled={Boolean(lockReason)} onClick={() => onOpenQuickExec(s)}><Terminal className="w-3.5 h-3.5" />终端</Button></span>
                          <span className="inline-flex" title={lockReason}><Button variant="secondary" size="sm" title={lockReason} disabled={Boolean(lockReason)} onClick={() => onOpenForward(s)}><Link2 className="w-3.5 h-3.5" />转发</Button></span>
                          {protectedSession ? (s.watchdogArmed ?
                            <span className="inline-flex" title={lockReason}><Button variant="ghost" size="sm" title={lockReason} disabled={busyKey !== null || Boolean(lockReason)} onClick={() => setCancelWatchTarget(s)}>取消自停</Button></span>
                            : null) : s.autoStopAt ? (
                            <>
                              <span className="inline-flex" title={deadlineReason}><Button variant="secondary" size="sm" title={deadlineReason} disabled={busyKey !== null || holdBlocksDeadline} onClick={() => void act(`ext-${s.name}`, '/extend', { sessionName: s.name, endpoint: s.endpoint, accountId: s.accountId, bySec: defaultExtendMin * 60 }, `已续期 +${defaultExtendMin} 分钟`)}><Clock className="w-3.5 h-3.5" />续期 +{defaultExtendMin}m</Button></span>
                              <span className="inline-flex" title={lockReason}><Button variant="ghost" size="sm" title={lockReason} disabled={busyKey !== null || Boolean(lockReason)} onClick={() => setCancelWatchTarget(s)}>取消自停</Button></span>
                            </>
                          ) : (
                            <span className="inline-flex" title={deadlineReason}><Button variant="ghost" size="sm" title={deadlineReason} disabled={busyKey !== null || holdBlocksDeadline} onClick={() => void act(`arm-${s.name}`, '/sessions/set-auto-stop', { sessionName: s.name, endpoint: s.endpoint, accountId: s.accountId, inSec: defaultExtendMin * 60 }, `已设 ${defaultExtendMin} 分钟自停`)}>设自停 {defaultExtendMin}m</Button></span>
                          )}
                        </>
                      ) : null}
                      <span className="inline-flex" title={stopReason}><Button variant="danger" size="sm" data-testid={`session-stop-${s.name}`} title={stopReason} disabled={busyKey !== null || holdBlocksManualStop || isG4Tier(s.hardware, s.gpuName)} onClick={() => setStopTarget(s)}><Square className="w-3 h-3" />停卡</Button></span>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs tabular-nums">
                      <StatCell label="硬件" value={s.gpuName || s.hardware} />
                      <StatCell label="区域" value={s.region || '未知'} />
                      <StatCell label="运行时长" value={uptime} />
                      <StatCell label="速率" value={typeof s.estimatedRateCuPerHour === 'number' ? `${s.estimatedRateCuPerHour.toFixed(2)} CU/h` : '测算中'} />
                      <StatCell label="花费" value={!s.unmanaged && typeof s.estimatedSpendCu === 'number' ? `${s.estimatedSpendCu.toFixed(2)} CU` : '—'} />
                      <StatCell label="自动停卡" value={protectedSession ? (s.watchdogArmed ? '取消待核实' : '已禁用') : autoStopRemain ? (
                        <span className="inline-flex items-center gap-1" title={s.watchdogArmed ? 'VM 看门狗已武装' : '云端看门狗状态未确认'}>
                          {s.watchdogArmed ? <ShieldCheck className="w-3 h-3" style={{ color: 'var(--stelaxis-green)' }} /> : <Shield className="w-3 h-3" style={{ color: 'var(--stelaxis-amber)' }} />}
                          {autoStopRemain}
                        </span>
                      ) : '未设置'} />
                    </div>
                    {[...(s.guardWarnings ?? []), ...(!protectedSession && s.autoStopAt && !s.watchdogArmed && !(s.guardWarnings ?? []).some((w) => w.includes('看门狗')) ? ['云端看门狗状态未确认，退出后请核对会话'] : [])].map((w, idx) => (
                      <div key={idx} style={{ background: 'color-mix(in srgb, var(--stelaxis-amber) 9%, transparent)', color: 'var(--stelaxis-amber)' }} className="rounded-xl px-3 py-2 text-xs flex items-center gap-2">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" /><span>{w}</span>
                      </div>
                    ))}
                    {sForwards.length > 0 ? (
                      <div className="space-y-1.5">
                        {sForwards.map((f) => (
                          <div key={f.localPort} style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="rounded-lg px-3 py-2 flex items-center justify-between gap-2 text-xs">
                            <div className="flex flex-wrap items-center gap-2 font-mono min-w-0">
                              <StatusDot tone={f.state === 'up' ? 'active' : f.state === 'error' ? 'error' : 'warning'} />
                              <span className="[overflow-wrap:anywhere]">{f.url}</span>
                              <span style={{ color: 'var(--stelaxis-text-muted)' }}>→ :{f.remotePort}</span>
                              {f.state ? <Badge tone={f.state === 'up' ? 'success' : f.state === 'error' ? 'danger' : 'warning'}>{FWD_STATE[f.state]}</Badge> : null}
                              {f.health && f.health !== 'unknown' ? <Badge tone={f.health === 'healthy' ? 'success' : 'danger'}>{FWD_HEALTH[f.health]}</Badge> : null}
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <Button variant="ghost" size="sm" aria-label="复制地址" onClick={() => { void navigator.clipboard?.writeText(f.url); host.toast('info', '已复制地址', f.url); }}><Copy className="w-3 h-3" /></Button>
                              <Button variant="ghost" size="sm" aria-label="打开地址" onClick={() => host.openExternal(f.url)}><ExternalLink className="w-3 h-3" /></Button>
                              <Button variant="ghost" size="sm" aria-label="关闭隧道" disabled={busyKey !== null} onClick={() => setForwardTarget(f)}><X className="w-3 h-3" /></Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              );
            })}
          </div>
          );
        })
      )}

      {recentlyEnded.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="tabular-nums">最近结束 {recentlyEnded.length}</CardTitle>
            {recentlyEnded.length > 8 && <div className="flex items-center gap-2 text-xs tabular-nums">
              <span style={{ color: 'var(--stelaxis-text-muted)' }}>{historyOffset / 8 + 1}/{historyTotalPages}</span>
              <Button size="sm" variant="secondary" disabled={historyOffset === 0} onClick={() => setHistoryPage(historyOffset / 8 - 1)}>上一页</Button>
              <Button size="sm" variant="secondary" disabled={historyOffset + 8 >= recentlyEnded.length} onClick={() => setHistoryPage(historyOffset / 8 + 1)}>下一页</Button>
            </div>}
          </CardHeader>
          <CardContent className="p-0 divide-y" style={{ borderColor: 'var(--stelaxis-border)' }}>
            {recentlyEnded.slice(historyOffset, historyOffset + 8).map((r) => (
              <div key={`${r.endpoint}-${r.stoppedAtMs}`} className="px-5 py-2.5 flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-mono font-medium truncate">{r.name}</span>
                  <Badge tone="neutral">{r.gpuName || r.hardware}</Badge>
                  <Badge tone={r.reason === 'cost_guard' ? 'warning' : 'neutral'}>{ENDED_REASONS[r.reason] ?? '已停卡'}</Badge>
                </div>
                <span className="tabular-nums shrink-0" style={{ color: 'var(--stelaxis-text-muted)' }}>
                  {r.estimatedSpendCu.toFixed(2)} CU · {new Date(r.stoppedAtMs).toLocaleTimeString('zh-CN', { hour12: false })}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <ProviderActionDialog open={stopTarget !== null} title="确认停卡" confirmLabel="确认停卡" testId="provider-confirm-stop" busy={busyKey !== null}
        onClose={() => setStopTarget(null)} onConfirm={async () => {
          if (stopTarget && await act(`stop-${stopTarget.name}`, '/stop', { sessionName: stopTarget.name, endpoint: stopTarget.endpoint, accountId: stopTarget.accountId }, `已停卡 ${stopTarget.name}`)) setStopTarget(null);
        }}>释放「{stopTarget?.name}」后停止计费。临时目录中未保存的文件将丢失。</ProviderActionDialog>
      <ProviderActionDialog open={cancelWatchTarget !== null} title="取消自动停卡" confirmLabel="取消自停" busy={busyKey !== null}
        onClose={() => setCancelWatchTarget(null)} onConfirm={async () => {
          if (cancelWatchTarget && await act(`cws-${cancelWatchTarget.name}`, '/sessions/cancel-auto-stop', { sessionName: cancelWatchTarget.name, endpoint: cancelWatchTarget.endpoint, accountId: cancelWatchTarget.accountId }, '已取消自停')) setCancelWatchTarget(null);
        }}>「{cancelWatchTarget?.name}」会继续运行和计费，直至手动停卡。</ProviderActionDialog>
      <ProviderActionDialog open={provisionTarget !== null} title="取消开卡" confirmLabel="确认取消开卡" busy={busyKey !== null}
        onClose={() => setProvisionTarget(null)} onConfirm={async () => {
          if (provisionTarget && await act(`cp-${provisionTarget.id}`, '/sessions/cancel-provision', { taskId: provisionTarget.id }, '已取消开卡')) setProvisionTarget(null);
        }}>停止「{provisionTarget?.sessionName}」的后续申请。云端已受理的申请可能留下待核对记录。</ProviderActionDialog>
      <ProviderActionDialog open={forwardTarget !== null} title="关闭转发" confirmLabel="确认关闭" busy={busyKey !== null}
        onClose={() => setForwardTarget(null)} onConfirm={async () => {
          if (forwardTarget && await act(`cf-${forwardTarget.localPort}`, '/close-forward', { localPort: forwardTarget.localPort }, '已关闭本地转发')) setForwardTarget(null);
        }}>本机端口 {forwardTarget?.localPort} 的连接会关闭，云端会话继续运行。</ProviderActionDialog>
    </div>
  );
};

const StatCell: React.FC<{ label: string; value: React.ReactNode }> = ({ label, value }) => (
  <div style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="rounded-xl px-2.5 py-2 min-w-0">
    <div className="text-[10px]" style={{ color: 'var(--stelaxis-text-muted)' }}>{label}</div>
    <div className="text-xs font-semibold mt-0.5 truncate">{value}</div>
  </div>
);
