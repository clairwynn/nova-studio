import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, ExternalLink, Copy, X, AlertTriangle } from 'lucide-react';
import type { ComputeSession, PluginClientHost, PortForwardInfo } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Modal, Select, StatusDot } from '@nova/ui';

interface TunnelsTabProps {
  host: PluginClientHost;
  pluginId: string;
  sessions: ComputeSession[];
  forwards: PortForwardInfo[];
  onRefresh: () => void;
  onOpenModal: () => void;
}

export const TunnelsTab: React.FC<TunnelsTabProps> = ({
  host,
  pluginId,
  forwards,
  onRefresh,
  onOpenModal,
}) => {
  const [closing, setClosing] = useState<number | null>(null);

  const handleClose = async (localPort: number) => {
    setClosing(localPort);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/close-forward`, {
        method: 'POST',
        body: JSON.stringify({ localPort }),
      });
      host.toast('info', `已关闭本地端口 ${localPort}`);
      onRefresh();
    } catch (err) {
      host.toast('error', '关闭转发失败', err instanceof Error ? err.message : String(err));
    } finally {
      setClosing(null);
    }
  };

  return (
    <Card elevated>
      <CardHeader>
        <div>
          <CardTitle>原生 OpenSSH 端口转发隧道（{forwards.length}）</CardTitle>
          <p className="text-xs mt-0.5" style={{ color: 'var(--nova-text-secondary)' }}>
            内置防误开卡 ProxyCommand 守卫 + FD-3 防孤儿 + 15s 健康检查与断线自动重连
          </p>
        </div>
        <Button variant="primary" size="sm" onClick={onOpenModal}>
          <Plus className="w-3.5 h-3.5" />
          新建端口转发
        </Button>
      </CardHeader>
      <CardContent className="p-0">
        {forwards.length === 0 ? (
          <EmptyState
            title="暂无活跃端口转发"
            description="点击「新建端口转发」将云端任意服务端口（禁止 8080）映射至本机 127.0.0.1。"
            action={
              <Button variant="secondary" onClick={onOpenModal}>
                新建端口转发
              </Button>
            }
          />
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--nova-border)' }}>
            {forwards.map((f) => (
              <div key={f.localPort} className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 font-mono text-[13px]">
                    <StatusDot
                      tone={f.state === 'up' ? 'active' : f.state === 'error' ? 'error' : 'warning'}
                      pulse={f.state === 'starting' || f.state === 'reconnecting'}
                    />
                    <span className="font-semibold">{f.url}</span>
                    <span style={{ color: 'var(--nova-text-muted)' }}>
                      → {f.sessionName}:{f.remotePort}
                    </span>
                    {f.health && f.health !== 'unknown' ? (
                      <Badge tone={f.health === 'healthy' ? 'success' : 'danger'}>{f.health}</Badge>
                    ) : null}
                  </div>
                  {f.error ? (
                    <div className="text-[11px]" style={{ color: 'var(--nova-red)' }}>
                      {f.error}
                    </div>
                  ) : f.healthPath ? (
                    <div className="text-[11px] font-mono" style={{ color: 'var(--nova-text-muted)' }}>
                      健康检查：{f.healthPath}
                    </div>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      void navigator.clipboard?.writeText(f.url);
                      host.toast('info', '已复制地址', f.url);
                    }}
                  >
                    <Copy className="w-3.5 h-3.5" />
                    复制
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => host.openExternal(f.url)}>
                    <ExternalLink className="w-3.5 h-3.5" />
                    打开
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={closing === f.localPort}
                    onClick={() => handleClose(f.localPort)}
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
  );
};

export const NewForwardModal: React.FC<{
  open: boolean;
  defaultSession: ComputeSession | null;
  sessions: ComputeSession[];
  activeAccountId?: string;
  host: PluginClientHost;
  pluginId: string;
  onClose: () => void;
  onCreated: () => void;
}> = ({ open, defaultSession, sessions, activeAccountId, host, pluginId, onClose, onCreated }) => {
  const [sessionName, setSessionName] = useState('');
  const [remotePort, setRemotePort] = useState('8188');
  const [localPort, setLocalPort] = useState('8188');
  const [healthPath, setHealthPath] = useState('');
  const [busy, setBusy] = useState(false);
  const wasOpenRef = useRef(false);

  const eligibleSessions = useMemo(
    () => sessions.filter((s) => !s.unmanaged && (!activeAccountId || s.accountId === activeAccountId)),
    [sessions, activeAccountId],
  );

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    const initial =
      defaultSession && !defaultSession.unmanaged && (!activeAccountId || defaultSession.accountId === activeAccountId)
        ? defaultSession.name
        : eligibleSessions[0]?.name || '';
    setSessionName(initial);
    setRemotePort('8188');
    setLocalPort('8188');
    setHealthPath('');
  }, [open, defaultSession, activeAccountId, eligibleSessions]);

  const remoteNum = Number(remotePort);
  const localNum = Number(localPort.trim() || remotePort);
  const isReserved = remoteNum === 8080;
  const trimmedHealth = healthPath.trim();
  const healthValid =
    !trimmedHealth ||
    (trimmedHealth.startsWith('/') &&
      !trimmedHealth.startsWith('//') &&
      /^\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*$/.test(trimmedHealth));
  const portsValid =
    Number.isInteger(remoteNum) &&
    remoteNum >= 1 &&
    remoteNum <= 65535 &&
    Number.isInteger(localNum) &&
    localNum >= 1 &&
    localNum <= 65535 &&
    !isReserved;

  const handleSubmit = async () => {
    if (!sessionName || !portsValid || !healthValid) return;
    setBusy(true);
    try {
      const target = eligibleSessions.find((s) => s.name === sessionName);
      await host.fetchJson(`/api/plugins/${pluginId}/forward`, {
        method: 'POST',
        body: JSON.stringify({
          sessionName,
          accountId: target?.accountId,
          remotePort: remoteNum,
          localPort: localNum,
          healthPath: healthPath.trim() || undefined,
        }),
      });
      host.toast('success', `端口转发已建立：127.0.0.1:${localNum}`);
      onCreated();
      onClose();
    } catch (err) {
      host.toast('error', '建立端口转发失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} title="新建 OpenSSH 端口转发" onClose={onClose}>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label className="text-xs font-medium">目标云端会话（仅当前活跃账号托管会话）</label>
          <Select value={sessionName} onChange={(e) => setSessionName(e.target.value)}>
            {eligibleSessions.length === 0 ? <option value="">当前活跃账号无可用托管会话</option> : null}
            {eligibleSessions.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name} ({s.gpuName || s.hardware})
              </option>
            ))}
          </Select>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label className="text-xs font-medium">云端服务端口（禁止 8080）</label>
            <Input
              type="number"
              value={remotePort}
              onChange={(e) => setRemotePort(e.target.value)}
              className="font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium">本机监听端口</label>
            <Input
              type="number"
              value={localPort}
              onChange={(e) => setLocalPort(e.target.value)}
              className="font-mono"
            />
          </div>
        </div>

        {isReserved ? (
          <div style={{ background: 'rgba(255,59,48,0.09)', color: 'var(--nova-red)' }} className="rounded-xl p-2.5 text-xs flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>云端端口 8080 为 Colab 内部保留端口，禁止转发。</span>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <label className="text-xs font-medium">HTTP 健康检查路径（选填，例如 /health 或 /system_stats）</label>
          <Input value={healthPath} onChange={(e) => setHealthPath(e.target.value)} placeholder="/health" className="font-mono" />
          {!healthValid ? (
            <div className="text-[11px]" style={{ color: 'var(--nova-red)' }}>
              健康检查路径须以单个 / 开头且不能包含空白或非法字符
            </div>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={busy || !sessionName || !portsValid || !healthValid} onClick={handleSubmit}>
            {busy ? '连接中...' : '建立转发'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
