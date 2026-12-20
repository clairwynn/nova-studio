import React, { useEffect, useState } from 'react';
import {
  Clock,
  Square,
  Terminal,
  ExternalLink,
  Copy,
  X,
  AlertTriangle,
  ShieldCheck,
  Shield,
  Plus,
  Link2,
} from 'lucide-react';
import type { ComputeAccount, ComputeSession, PluginClientHost, PortForwardInfo } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Modal, StatusDot } from '@nova/ui';
import type { ActiveProvisionView, StoppedSessionView } from './types.js';

interface SessionsTabProps {
  host: PluginClientHost;
  pluginId: string;
  setupReady: boolean;
  accounts: ComputeAccount[];
  sessions: ComputeSession[];
  forwards: PortForwardInfo[];
  activeProvisions: ActiveProvisionView[];
  recentlyEnded: StoppedSessionView[];
  defaultExtendMin: number;
  onRefresh: () => void;
  onOpenNewSession: () => void;
  onOpenQuickExec: (session: ComputeSession) => void;
  onOpenForward: (session: ComputeSession) => void;
  onSwitchAccount: (accountId: string) => void;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export const SessionsTab: React.FC<SessionsTabProps> = ({
  host,
  pluginId,
  setupReady,
  accounts,
  sessions,
  forwards,
  activeProvisions,
  recentlyEnded,
  defaultExtendMin,
  onRefresh,
  onOpenNewSession,
  onOpenQuickExec,
  onOpenForward,
  onSwitchAccount,
}) => {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [stopTarget, setStopTarget] = useState<ComputeSession | null>(null);
  const [cancelWatchTarget, setCancelWatchTarget] = useState<ComputeSession | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Local display clock for live uptime & auto-stop countdown (zero network polling)
  useEffect(() => {
    if (sessions.length === 0) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [sessions.length]);

  const act = async (key: string, endpoint: string, body: Record<string, unknown>, okTitle: string) => {
    setBusyKey(key);
    try {
      const res = await host.fetchJson<{ watchdogArmed?: boolean }>(`/api/plugins/${pluginId}${endpoint}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (endpoint === '/sessions/set-auto-stop' && res.watchdogArmed === false) {
        host.toast('warning', '仅启用本机自动停卡', 'VM 独立看门狗部署失败，关闭客户端后不会自动停卡');
      } else {
        host.toast('success', okTitle);
      }
      onRefresh();
    } catch (err) {
      host.toast('error', '操作失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  // Group sessions by account (active account first)
  const sortedAccounts = [...accounts].sort((a, b) => Number(b.active) - Number(a.active));
  const grouped = sortedAccounts
    .map((acc) => ({ acc, items: sessions.filter((s) => s.accountId === acc.id) }))
    .filter((g) => g.items.length > 0);
  const ungrouped = sessions.filter((s) => !accounts.some((a) => a.id === s.accountId));
  if (ungrouped.length > 0) {
    grouped.push({
      acc: { id: '__other__', label: '其他会话', active: false },
      items: ungrouped,
    });
  }

  return (
    <div className="space-y-5">
      {/* Active Background Provisioning Progress */}
      {activeProvisions.map((p) => (
        <Card key={p.id} elevated style={{ borderColor: 'var(--nova-accent)' }}>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <StatusDot tone="warning" pulse />
              <div className="min-w-0">
                <div className="text-xs font-semibold">
                  正在申请 {p.hardware}（{p.sessionName}）· 第 {p.attempt}/{p.maxAttempts} 次
                </div>
                <div className="text-[11px] truncate" style={{ color: 'var(--nova-text-secondary)' }}>
                  {p.message}
                </div>
              </div>
            </div>
            <Button
              variant="danger"
              size="sm"
              onClick={() => act(`cp-${p.id}`, '/sessions/cancel-provision', { taskId: p.id }, '已取消开卡')}
            >
              取消开卡
            </Button>
          </CardContent>
        </Card>
      ))}

      {grouped.length === 0 ? (
        <Card elevated>
          <EmptyState
            title="当前没有运行中的云端 GPU 会话"
            description="点击右上角「新建会话」按需抢卡（支持 8 档硬件、显存猎卡与 VM 独立看门狗），或前往「云端炼丹」/「ComfyUI 隧道」自动调度。"
            action={
              <Button variant="primary" disabled={!setupReady} onClick={onOpenNewSession}>
                <Plus className="w-3.5 h-3.5" />
                新建云端会话
              </Button>
            }
          />
        </Card>
      ) : (
        grouped.map(({ acc, items }) => (
          <div key={acc.id} className="space-y-3">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold">{acc.email || acc.label}</span>
                {acc.active ? <Badge tone="accent">当前活跃账号</Badge> : <Badge tone="neutral">后台计费账号</Badge>}
              </div>
              {!acc.active && acc.id !== '__other__' ? (
                <Button variant="ghost" size="sm" onClick={() => onSwitchAccount(acc.id)}>
                  切换到此账号
                </Button>
              ) : null}
            </div>

            {items.map((s) => {
              const sForwards = acc.active ? forwards.filter((f) => f.sessionName === s.name) : [];
              const startedMs = s.startedAt ? Date.parse(s.startedAt) : NaN;
              const uptime = Number.isFinite(startedMs) ? formatDuration(nowMs - startedMs) : '未知';
              const autoStopRemain =
                typeof s.autoStopAt === 'number'
                  ? s.autoStopAt <= nowMs
                    ? '已到期（即将停卡）'
                    : formatDuration(s.autoStopAt - nowMs)
                  : null;

              return (
                <Card key={`${s.accountId}-${s.endpoint || s.name}`} elevated>
                  <CardHeader>
                    <div className="flex items-center gap-2 flex-wrap">
                      <StatusDot tone="active" pulse />
                      <span className="text-[14px] font-semibold font-mono">{s.name}</span>
                      <Badge tone="accent">{s.gpuName || s.hardware}</Badge>
                      {s.vramMib ? <Badge tone="neutral">{(s.vramMib / 1024).toFixed(1)} GB</Badge> : null}
                      {s.highMem ? <Badge tone="neutral">High-RAM</Badge> : null}
                      {s.driveMounted ? <Badge tone="success">Drive 已挂载</Badge> : null}
                      {s.unmanaged ? <Badge tone="warning">未纳管 / 浏览器会话</Badge> : null}
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {!s.unmanaged && acc.active ? (
                        <>
                          <Button variant="secondary" size="sm" onClick={() => onOpenQuickExec(s)}>
                            <Terminal className="w-3.5 h-3.5" />
                            快捷终端
                          </Button>
                          <Button variant="secondary" size="sm" onClick={() => onOpenForward(s)}>
                            <Link2 className="w-3.5 h-3.5" />
                            转发端口
                          </Button>
                          {s.autoStopAt ? (
                            <>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={busyKey !== null}
                                onClick={() =>
                                  act(
                                    `ext-${s.name}`,
                                    '/extend',
                                    { sessionName: s.name, endpoint: s.endpoint, accountId: s.accountId },
                                    `已为 ${s.name} 续期 +${defaultExtendMin} 分钟`,
                                  )
                                }
                              >
                                <Clock className="w-3.5 h-3.5" />
                                续期
                              </Button>
                              <Button variant="ghost" size="sm" onClick={() => setCancelWatchTarget(s)}>
                                取消自停
                              </Button>
                            </>
                          ) : (
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busyKey !== null}
                              onClick={() =>
                                act(
                                  `arm-${s.name}`,
                                  '/sessions/set-auto-stop',
                                  {
                                    sessionName: s.name,
                                    endpoint: s.endpoint,
                                    accountId: s.accountId,
                                    inSec: defaultExtendMin * 60,
                                  },
                                  `已启用 ${defaultExtendMin} 分钟自动停卡`,
                                )
                              }
                            >
                              设自动停卡
                            </Button>
                          )}
                        </>
                      ) : null}
                      <Button variant="danger" size="sm" disabled={busyKey !== null} onClick={() => setStopTarget(s)}>
                        <Square className="w-3 h-3" />
                        停卡结束计费
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {/* 6 Runtime Stats */}
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs tabular-nums">
                      <StatCell label="硬件" value={s.gpuName || s.hardware} />
                      <StatCell label="区域" value={s.region || '未知'} />
                      <StatCell label="已运行" value={uptime} />
                      <StatCell
                        label="估算速率"
                        value={typeof s.estimatedRateCuPerHour === 'number' ? `≈ ${s.estimatedRateCuPerHour.toFixed(2)} CU/h` : '测算中'}
                      />
                      <StatCell
                        label="估算花费"
                        value={
                          !s.unmanaged && typeof s.estimatedSpendCu === 'number'
                            ? `≈ ${s.estimatedSpendCu.toFixed(2)} CU`
                            : '—'
                        }
                      />
                      <StatCell
                        label="自动停卡"
                        value={
                          autoStopRemain ? (
                            <span className="inline-flex items-center gap-1">
                              {s.watchdogArmed ? (
                                <ShieldCheck className="w-3 h-3" style={{ color: 'var(--nova-green)' }} />
                              ) : (
                                <Shield className="w-3 h-3" style={{ color: 'var(--nova-amber)' }} />
                              )}
                              {autoStopRemain}
                            </span>
                          ) : (
                            '未设置'
                          )
                        }
                      />
                    </div>

                    {(s.guardWarnings ?? []).map((w, idx) => (
                      <div
                        key={idx}
                        style={{ background: 'rgba(255,149,0,0.09)', color: 'var(--nova-amber)' }}
                        className="rounded-xl px-3 py-2 text-xs flex items-center gap-2"
                      >
                        <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
                        <span>{w}</span>
                      </div>
                    ))}

                    {sForwards.length > 0 ? (
                      <div className="space-y-1.5 pt-1">
                        {sForwards.map((f) => (
                          <div
                            key={f.localPort}
                            style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
                            className="rounded-lg px-3 py-2 flex items-center justify-between gap-2 text-xs"
                          >
                            <div className="flex items-center gap-2 font-mono">
                              <StatusDot
                                tone={f.state === 'up' ? 'active' : f.state === 'error' ? 'error' : 'warning'}
                              />
                              <span>{f.url}</span>
                              <span style={{ color: 'var(--nova-text-muted)' }}>→ :{f.remotePort}</span>
                              {f.health && f.health !== 'unknown' ? (
                                <Badge tone={f.health === 'healthy' ? 'success' : 'danger'}>{f.health}</Badge>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-1">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(f.url);
                                  host.toast('info', '已复制转发地址', f.url);
                                }}
                              >
                                <Copy className="w-3 h-3" />
                              </Button>
                              <Button variant="ghost" size="sm" onClick={() => host.openExternal(f.url)}>
                                <ExternalLink className="w-3 h-3" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => act(`cf-${f.localPort}`, '/close-forward', { localPort: f.localPort }, `已关闭端口 ${f.localPort}`)}
                              >
                                <X className="w-3 h-3" />
                              </Button>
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
        ))
      )}

      {recentlyEnded.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>最近已结束的会话（{recentlyEnded.length}）</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y" style={{ borderColor: 'var(--nova-border)' }}>
              {recentlyEnded.slice(0, 8).map((r) => (
                <div key={`${r.endpoint}-${r.stoppedAtMs}`} className="px-5 py-2.5 flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-medium">{r.name}</span>
                    <Badge tone="neutral">{r.gpuName || r.hardware}</Badge>
                    <Badge tone={r.reason === 'cost_guard' ? 'warning' : 'neutral'}>
                      {r.reason === 'cost_guard' ? '计费守卫自停' : r.reason === 'vanished' ? '云端回收' : '手动停卡'}
                    </Badge>
                  </div>
                  <div className="tabular-nums" style={{ color: 'var(--nova-text-muted)' }}>
                    ≈ {r.estimatedSpendCu.toFixed(2)} CU · {new Date(r.stoppedAtMs).toLocaleTimeString('zh-CN', { hour12: false })}
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Confirm Stop Modal */}
      <Modal open={stopTarget !== null} title="确认停卡并结束计费？" onClose={() => setStopTarget(null)}>
        {stopTarget ? (
          <div className="space-y-4">
            <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
              停止云端会话 <code className="font-mono font-semibold">{stopTarget.name}</code> 将立即释放 GPU 并结束 CU 计费。云端临时磁盘（`/content`）内未回传本机或未存 Drive 的文件将被清空。
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setStopTarget(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                disabled={busyKey !== null}
                onClick={async () => {
                  const target = stopTarget;
                  setStopTarget(null);
                  await act(
                    `stop-${target.name}`,
                    '/stop',
                    { sessionName: target.name, endpoint: target.endpoint, accountId: target.accountId },
                    `已释放云卡 ${target.name}`,
                  );
                }}
              >
                确认停卡
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      {/* Confirm Cancel Auto-Stop Modal */}
      <Modal open={cancelWatchTarget !== null} title="确认取消自动停卡？" onClose={() => setCancelWatchTarget(null)}>
        {cancelWatchTarget ? (
          <div className="space-y-4">
            <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
              取消 <code className="font-mono font-semibold">{cancelWatchTarget.name}</code> 的自动停卡后，VM 侧独立看门狗将退出，该云卡会持续计费直到你手动停卡或被 Google Colab 回收。
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setCancelWatchTarget(null)}>
                保留守卫
              </Button>
              <Button
                variant="danger"
                onClick={async () => {
                  const target = cancelWatchTarget;
                  setCancelWatchTarget(null);
                  await act(
                    `cws-${target.name}`,
                    '/sessions/cancel-auto-stop',
                    { sessionName: target.name, endpoint: target.endpoint, accountId: target.accountId },
                    `已取消 ${target.name} 自动停卡`,
                  );
                }}
              >
                确认取消自停
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
};

const StatCell: React.FC<{ label: string; value: React.ReactNode }> = ({ label, value }) => (
  <div
    style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
    className="rounded-xl px-2.5 py-2"
  >
    <div className="text-[10px]" style={{ color: 'var(--nova-text-muted)' }}>
      {label}
    </div>
    <div className="text-xs font-semibold mt-0.5 truncate">{value}</div>
  </div>
);
