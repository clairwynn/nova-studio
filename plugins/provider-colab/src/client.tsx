import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, ExternalLink, Square, Clock, Cloud, X } from 'lucide-react';
import type { ComputeOverview, PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Select, StatusDot } from '@nova/ui';

const TopbarWidget: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [ov, setOv] = useState<ComputeOverview | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await host.fetchJson<ComputeOverview>(`/api/plugins/${pluginId}/overview`);
      setOv(data);
    } catch {
      setOv(null);
    }
  }, [host, pluginId]);

  useEffect(() => {
    void load();
    const unsub = host.subscribe((ev) => {
      if (ev.type === 'compute.changed' || ev.type === 'run.updated') void load();
    });
    return unsub;
  }, [host, load]);

  const activeAcc = ov?.accounts.find((a) => a.active);
  const tone = !ov?.connected ? 'idle' : ov.sessions.length > 0 ? 'active' : 'warning';
  const label = !ov?.connected
    ? 'Colab 离线'
    : `${ov.sessions.length > 0 ? `${ov.sessions.length} 卡运行` : 'Colab 就绪'}${
        typeof activeAcc?.balanceCu === 'number' ? ` · ${activeAcc.balanceCu.toFixed(1)} CU` : ''
      }`;

  return (
    <button
      type="button"
      onClick={() => host.navigate(`/p/${pluginId}`)}
      style={{
        background: 'var(--nova-surface-elevated)',
        border: '1px solid var(--nova-border)',
      }}
      className="h-7 px-2.5 rounded-lg inline-flex items-center gap-2 text-xs hover:border-[var(--nova-border-strong)] transition-colors cursor-pointer"
    >
      <StatusDot tone={tone} pulse={ov?.sessions.length ? ov.sessions.length > 0 : false} />
      <span className="tabular-nums font-medium">{label}</span>
    </button>
  );
};

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [ov, setOv] = useState<ComputeOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    async (fresh = false) => {
      setLoading(true);
      try {
        const data = await host.fetchJson<ComputeOverview>(
          `/api/plugins/${pluginId}/overview${fresh ? '?fresh=1' : ''}`,
        );
        setOv(data);
      } catch (err) {
        host.toast('error', '获取 Colab 状态失败', err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [host, pluginId],
  );

  useEffect(() => {
    void load(false);
    return host.subscribe((ev) => {
      if (ev.type === 'compute.changed') void load(false);
    });
  }, [host, load]);

  const act = async (key: string, endpoint: string, body: Record<string, unknown>, okTitle: string) => {
    setBusy(key);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}${endpoint}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      host.toast('success', okTitle);
      await load(true);
    } catch (err) {
      host.toast('error', '操作失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-7 py-7 space-y-6">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">算力中心 · Google Colab</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
            由插件 <code className="font-mono text-xs">{pluginId}</code> 提供 · 2 秒 IPC 合并缓存，零无效轮询
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" disabled={loading} onClick={() => load(true)}>
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新状态
          </Button>
          {!ov?.connected ? (
            <Button
              variant="primary"
              disabled={busy !== null}
              onClick={() => act('launch', '/launch-client', {}, '已拉起 Colab Playground')}
            >
              <Cloud className="w-3.5 h-3.5" />
              启动 Colab Playground
            </Button>
          ) : null}
        </div>
      </div>

      {!ov?.connected ? (
        <Card elevated>
          <EmptyState
            title="Colab Playground 未连接"
            description={ov?.error?.message || '请先启动本机 Colab Playground 客户端并登录 Google 账号。'}
            action={
              <Button variant="primary" onClick={() => act('launch', '/launch-client', {}, '正在启动 Colab Playground')}>
                一键启动客户端
              </Button>
            }
          />
        </Card>
      ) : (
        <>
          <Card elevated>
            <CardHeader>
              <CardTitle>活跃 Google 账号与 CU 余额</CardTitle>
              <StatusDot tone={ov.canMutate ? 'active' : 'warning'} label={ov.canMutate ? '控制权限正常' : '只读 / 忙碌'} />
            </CardHeader>
            <CardContent className="flex flex-wrap items-center justify-between gap-4">
              <div className="w-full sm:w-80">
                <Select
                  value={ov.activeAccountId || ''}
                  disabled={busy !== null}
                  onChange={(e) => act('switch', '/switch-account', { accountId: e.target.value }, '已切换 Google 账号')}
                >
                  {ov.accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.email || a.label}
                      {typeof a.balanceCu === 'number' ? ` (${a.balanceCu.toFixed(1)} CU)` : ''}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="flex items-center gap-2">
                {ov.accounts
                  .filter((a) => a.active)
                  .map((a) => (
                    <Badge key={a.id} tone="accent">
                      剩余 {typeof a.balanceCu === 'number' ? `${a.balanceCu.toFixed(1)} CU` : '未知'}
                    </Badge>
                  ))}
              </div>
            </CardContent>
          </Card>

          <Card elevated>
            <CardHeader>
              <CardTitle>运行中的云端 GPU 会话（{ov.sessions.length}）</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {ov.sessions.length === 0 ? (
                <EmptyState title="当前无计费中的云卡" description="前往「云端炼丹」或「ComfyUI 隧道」自动抢卡启动。" />
              ) : (
                <div className="divide-y" style={{ borderColor: 'var(--nova-border)' }}>
                  {ov.sessions.map((s) => (
                    <div key={s.name} className="px-5 py-3.5 flex items-center justify-between gap-4">
                      <div>
                        <div className="flex items-center gap-2">
                          <StatusDot tone="active" pulse />
                          <span className="text-[14px] font-semibold font-mono">{s.name}</span>
                          <Badge tone="accent">{s.gpuName || s.hardware}</Badge>
                          {s.vramMib ? <Badge tone="neutral">{(s.vramMib / 1024).toFixed(1)} GB</Badge> : null}
                        </div>
                        <div className="text-xs mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
                          {s.estimatedRateCuPerHour ? `约 ${s.estimatedRateCuPerHour.toFixed(2)} CU/小时` : 'Colab 云端会话运行中'}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => act(`ext-${s.name}`, '/extend', { sessionName: s.name, accountId: s.accountId }, `已为 ${s.name} 续期`)}
                        >
                          <Clock className="w-3.5 h-3.5" />
                          续期
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => act(`stop-${s.name}`, '/stop', { sessionName: s.name, accountId: s.accountId }, `已停止云卡 ${s.name}`)}
                        >
                          <Square className="w-3.5 h-3.5" />
                          停卡
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card elevated>
            <CardHeader>
              <CardTitle>本机端口转发（{ov.forwards.length}）</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {ov.forwards.length === 0 ? (
                <EmptyState title="暂无活跃端口转发" description="启动云端 ComfyUI 隧道后将在此显示本机映射端口。" />
              ) : (
                <div className="divide-y" style={{ borderColor: 'var(--nova-border)' }}>
                  {ov.forwards.map((f) => (
                    <div key={f.localPort} className="px-5 py-3 flex items-center justify-between gap-4">
                      <div className="text-[13px] font-mono">
                        {f.url} <span style={{ color: 'var(--nova-text-muted)' }}>→ {f.sessionName}:{f.remotePort}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button variant="secondary" size="sm" onClick={() => host.openExternal(f.url)}>
                          <ExternalLink className="w-3.5 h-3.5" />
                          打开
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => act(`fwd-${f.localPort}`, '/close-forward', { localPort: f.localPort }, `已关闭端口 ${f.localPort}`)}
                        >
                          <X className="w-3.5 h-3.5" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
};

export default { Page, TopbarWidget };
