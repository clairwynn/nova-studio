import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Square, ExternalLink, RefreshCw, Sparkles, CheckCircle2, Monitor, UploadCloud, AlertTriangle } from 'lucide-react';
import type { PluginClientHost, RunEventRecord, RunRecord } from '@nova/plugin-sdk';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Modal,
  Select,
  StatusDot,
  Switch,
  TerminalLog,
} from '@nova/ui';

interface LocalComfyMeta {
  desktopExe: string;
  desktopExists: boolean;
  workflowsDir: string;
  workflowCount: number;
  loras: { relPath: string; sizeMb: number }[];
  providers?: {
    id: string;
    displayName: string;
    supportsStorageMount?: boolean;
    supportsDirTransfer?: boolean;
  }[];
}

const ACTIVE_STATUSES = ['grabbing', 'mounting', 'awaiting_auth', 'installing', 'uploading', 'running', 'cancelling'];

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const [meta, setMeta] = useState<LocalComfyMeta | null>(null);
  const [providerId, setProviderId] = useState('');
  const [hardware, setHardware] = useState('L4');
  const [localPort, setLocalPort] = useState('8188');
  const [reuseSession, setReuseSession] = useState('');
  const [driveSubdir, setDriveSubdir] = useState('ai-toolkit');
  const [syncWorkflows, setSyncWorkflows] = useState(true);
  const [useDrive, setUseDrive] = useState(false);
  const [selectedLoras, setSelectedLoras] = useState<string[]>([]);
  const [activeRun, setActiveRun] = useState<RunRecord | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRun?.id ?? null;

  const [logs, setLogs] = useState<RunEventRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [confirmingDrive, setConfirmingDrive] = useState(false);
  const [launchingDesktop, setLaunchingDesktop] = useState(false);
  const [confirmRedeploy, setConfirmRedeploy] = useState(false);

  const loadMeta = useCallback(async () => {
    try {
      const m = await host.fetchJson<LocalComfyMeta>(`/api/plugins/${pluginId}/meta`);
      setMeta(m);
      const validPaths = new Set(m.loras.map((l) => l.relPath));
      setSelectedLoras((prev) => prev.filter((p) => validPaths.has(p)));
      const provs = m.providers ?? [];
      setProviderId((prev) => (prev && provs.some((p) => p.id === prev) ? prev : provs[0]?.id || ''));
    } catch {
      // ignore
    }
  }, [host, pluginId]);

  useEffect(() => {
    let cancelled = false;
    void loadMeta();
    host
      .fetchJson<{ runs: RunRecord[] }>(`/api/core/runs?kind=comfyui&pluginId=${encodeURIComponent(pluginId)}&limit=1`)
      .then((res) => {
        if (cancelled) return;
        const latest = res.runs[0];
        if (latest) {
          setActiveRun((prev) => (!prev || latest.startedAt >= prev.startedAt ? latest : prev));
          host
            .fetchJson<{ logs: RunEventRecord[] }>(`/api/core/runs/${encodeURIComponent(latest.id)}/logs?limit=300`)
            .then((l) => {
              if (!cancelled && (!activeRunIdRef.current || activeRunIdRef.current === latest.id)) {
                setLogs(l.logs);
              }
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [host, pluginId, loadMeta]);

  useEffect(() => {
    return host.subscribe((ev) => {
      if (ev.type === 'run.updated' && ev.run.pluginId === pluginId) {
        setActiveRun((prev) => (!prev || ev.run.id === prev.id || ev.run.startedAt >= prev.startedAt ? ev.run : prev));
      } else if (ev.type === 'run.log' && activeRunIdRef.current && ev.runId === activeRunIdRef.current) {
        setLogs((prev) => [...prev.slice(-299), ev.entry]);
      } else if (ev.type === 'plugin.changed' || (ev.type === 'settings.changed' && (ev.scope === pluginId || ev.scope === 'core'))) {
        void loadMeta();
      }
    });
  }, [host, pluginId, loadMeta]);

  const providers = meta?.providers ?? [];
  const currentProvider = providers.find((p) => p.id === providerId) ?? providers[0] ?? null;

  const executeStart = async () => {
    if (providers.length === 0) {
      host.toast('warning', '请先在插件中心启用至少一个云端算力插件');
      return;
    }
    const parsedPort = Number(localPort.trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535 || parsedPort === 8080) {
      host.toast('error', '本地转发端口无效', '请填写 1024~65535 之间的整数（不能为 8080）');
      return;
    }
    setConfirmRedeploy(false);
    setBusy(true);
    setLogs([]);
    try {
      const res = await host.fetchJson<{ run: RunRecord }>(`/api/plugins/${pluginId}/start`, {
        method: 'POST',
        body: JSON.stringify({
          providerId: providerId || undefined,
          hardware,
          localPort: parsedPort,
          reuseSession: reuseSession.trim() || undefined,
          syncWorkflows,
          syncLoras: selectedLoras,
          useDrive: Boolean(useDrive && currentProvider?.supportsStorageMount),
          driveSubdir: driveSubdir.trim() || 'ai-toolkit',
        }),
      });
      setActiveRun(res.run);
      host.toast('success', '正在启动 ComfyUI 云显卡隧道');
    } catch (err) {
      host.toast('error', '启动失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStartClick = () => {
    if (activeRun?.status === 'running') {
      setConfirmRedeploy(true);
      return;
    }
    void executeStart();
  };

  const handleSyncAssets = async () => {
    if (!activeRun) return;
    setSyncing(true);
    try {
      const res = await host.fetchJson<{ workflowFiles: number; loraFiles: number }>(
        `/api/plugins/${pluginId}/sync-assets`,
        {
          method: 'POST',
          body: JSON.stringify({ runId: activeRun.id, syncWorkflows, syncLoras: selectedLoras }),
        },
      );
      host.toast('success', '资产同步完成', `已同步 ${res.workflowFiles} 个工作流与 ${res.loraFiles} 个 LoRA`);
    } catch (err) {
      host.toast('error', '同步资产失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  };

  const handleStop = async (stopSession: boolean) => {
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/stop`, {
        method: 'POST',
        body: JSON.stringify({ runId: activeRun?.id, stopSession }),
      });
      host.toast('info', stopSession ? '已关闭隧道并释放云卡' : '已关闭端口转发');
    } catch (err) {
      host.toast('error', '停止失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDrive = async () => {
    if (confirmingDrive) return;
    setConfirmingDrive(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/confirm-drive`, {
        method: 'POST',
        body: JSON.stringify({ runId: activeRun?.id }),
      });
      host.toast('info', '已确认授权，正在继续挂载 Drive');
    } catch (err) {
      host.toast('error', '确认授权失败', err instanceof Error ? err.message : String(err));
    } finally {
      setConfirmingDrive(false);
    }
  };

  const handleLaunchDesktop = async () => {
    if (launchingDesktop) return;
    setLaunchingDesktop(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/launch-desktop`, { method: 'POST', body: '{}' });
      host.toast('success', '已拉起本机 Comfy Desktop');
    } catch (err) {
      host.toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => setLaunchingDesktop(false), 1500);
    }
  };

  const isRunning = Boolean(activeRun && ACTIVE_STATUSES.includes(activeRun.status));
  const showAuthBanner = activeRun?.status === 'awaiting_auth' && Boolean(activeRun.metrics.authUrl);

  return (
    <div className="max-w-5xl mx-auto px-7 py-7 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">ComfyUI 云显卡隧道</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
            轻量隧道模式：外部浏览器直连或拉起本机 Comfy Desktop（绝不修改本机 installations.json）
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => loadMeta()}>
            <RefreshCw className="w-3.5 h-3.5" />
            刷新本地资产
          </Button>
          {meta?.desktopExists ? (
            <Button variant="secondary" disabled={launchingDesktop} onClick={() => void handleLaunchDesktop()}>
              <Monitor className="w-3.5 h-3.5" />
              {launchingDesktop ? '启动中...' : '打开 Comfy Desktop'}
            </Button>
          ) : null}
          {activeRun?.status === 'running' ? (
            <>
              <Button variant="secondary" disabled={syncing} onClick={handleSyncAssets}>
                <UploadCloud className="w-3.5 h-3.5" />
                {syncing ? '同步中...' : '同步工作流/LoRA'}
              </Button>
              {activeRun.metrics.forwardUrl ? (
                <Button variant="primary" onClick={() => host.openExternal(activeRun.metrics.forwardUrl!)}>
                  <ExternalLink className="w-3.5 h-3.5" />
                  在浏览器打开 ComfyUI
                </Button>
              ) : null}
              <Button variant="secondary" disabled={busy} onClick={handleStartClick}>
                重新部署
              </Button>
            </>
          ) : (
            <Button variant="primary" disabled={busy || isRunning || providers.length === 0} onClick={handleStartClick}>
              <Play className="w-3.5 h-3.5" />
              一键启动云端 ComfyUI
            </Button>
          )}
        </div>
      </div>

      {meta && providers.length === 0 ? (
        <div
          style={{ background: 'rgba(255,149,0,0.1)', border: '1px solid rgba(255,149,0,0.3)', color: 'var(--nova-amber)' }}
          className="rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span>当前未启用任何云端算力插件，请前往插件中心启用后再部署 ComfyUI。</span>
          </div>
          <Button variant="secondary" size="sm" onClick={() => host.navigate('/plugins')}>
            前往插件中心
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card elevated>
          <CardHeader>
            <CardTitle>显卡与转发配置</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3.5">
            {providers.length > 1 ? (
              <div className="space-y-1.5">
                <label className="text-xs font-medium">云端算力插件</label>
                <Select value={providerId} onChange={(e) => setProviderId(e.target.value)}>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.displayName}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium">云端显卡</label>
                <Select value={hardware} onChange={(e) => setHardware(e.target.value)}>
                  <option value="L4">L4 · 22.5 GB（推荐）</option>
                  <option value="T4">T4 · 15 GB</option>
                  <option value="A100">A100 · 40 / 80 GB</option>
                  <option value="H100">H100 · 80 GB（旗舰）</option>
                </Select>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium">本机转发端口（禁 8080）</label>
                <Input value={localPort} onChange={(e) => setLocalPort(e.target.value)} className="font-mono" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium">复用已有会话（选填）</label>
                <Input
                  value={reuseSession}
                  onChange={(e) => setReuseSession(e.target.value)}
                  placeholder="留空自动抢新卡"
                  className="font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium">Drive 输出子目录</label>
                <Input value={driveSubdir} onChange={(e) => setDriveSubdir(e.target.value)} placeholder="ai-toolkit" />
              </div>
            </div>
            <div className="space-y-2.5 pt-1">
              <Switch
                checked={syncWorkflows}
                onChange={setSyncWorkflows}
                label={`自动同步本机工作流（已扫到 ${meta?.workflowCount ?? 0} 个 .json）`}
              />
              <Switch
                checked={Boolean(useDrive && currentProvider?.supportsStorageMount)}
                disabled={!currentProvider?.supportsStorageMount}
                onChange={setUseDrive}
                label={
                  currentProvider && !currentProvider.supportsStorageMount
                    ? '当前算力插件不支持云盘挂载'
                    : '挂载云端持久化存储保存生图输出'
                }
              />
            </div>
          </CardContent>
        </Card>

        <Card elevated>
          <CardHeader>
            <CardTitle>勾选要同步的本机 LoRA（{meta?.loras.length ?? 0}）</CardTitle>
            <Badge tone="neutral">按任务子目录同步防重名</Badge>
          </CardHeader>
          <CardContent>
            {!meta || meta.loras.length === 0 ? (
              <div className="text-xs py-6 text-center" style={{ color: 'var(--nova-text-muted)' }}>
                本地产物目录暂无 `.safetensors` LoRA 文件
              </div>
            ) : (
              <div className="max-h-44 overflow-y-auto space-y-1.5">
                {meta.loras.map((l) => {
                  const checked = selectedLoras.includes(l.relPath);
                  return (
                    <label
                      key={l.relPath}
                      className="flex items-center justify-between gap-2 text-xs px-2.5 py-1.5 rounded-lg hover:bg-[var(--nova-surface-hover)] cursor-pointer"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedLoras((prev) =>
                              checked ? prev.filter((x) => x !== l.relPath) : [...prev, l.relPath],
                            )
                          }
                        />
                        <span className="truncate font-mono">{l.relPath}</span>
                      </span>
                      <span className="tabular-nums flex-shrink-0" style={{ color: 'var(--nova-text-muted)' }}>
                        {l.sizeMb} MB
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {activeRun ? (
        <Card elevated>
          <CardHeader>
            <div className="flex items-center gap-2">
              <StatusDot
                tone={
                  activeRun.status === 'running'
                    ? 'active'
                    : activeRun.status === 'failed'
                      ? 'error'
                      : isRunning
                        ? 'warning'
                        : 'idle'
                }
                pulse={isRunning}
              />
              <Sparkles className="w-4 h-4" />
              <CardTitle>{activeRun.title}</CardTitle>
              <Badge tone="neutral">{activeRun.status}</Badge>
            </div>
            {isRunning ? (
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => handleStop(false)}>
                  仅关转发
                </Button>
                <Button variant="danger" size="sm" disabled={busy} onClick={() => handleStop(true)}>
                  <Square className="w-3 h-3" />
                  关闭并停卡
                </Button>
              </div>
            ) : null}
          </CardHeader>
          <CardContent className="space-y-4">
            {showAuthBanner ? (
              <div
                style={{ background: 'rgba(255,149,0,0.1)', border: '1px solid rgba(255,149,0,0.3)' }}
                className="rounded-xl p-3.5 flex items-center justify-between gap-3"
              >
                <span className="text-xs font-medium">请在浏览器完成 Google Drive 授权后继续</span>
                <div className="flex gap-2">
                  <Button variant="secondary" size="sm" onClick={() => host.openExternal(activeRun.metrics.authUrl!)}>
                    打开授权页
                  </Button>
                  <Button variant="primary" size="sm" disabled={confirmingDrive} onClick={handleConfirmDrive}>
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {confirmingDrive ? '确认中...' : '已完成授权'}
                  </Button>
                </div>
              </div>
            ) : null}
            <div className="text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
              {activeRun.metrics.message || activeRun.status}
            </div>
            <TerminalLog lines={logs} maxHeightClass="max-h-[280px]" />
          </CardContent>
        </Card>
      ) : null}

      <Modal open={confirmRedeploy} title="确认重新部署 ComfyUI 云显卡？" onClose={() => setConfirmRedeploy(false)}>
        <div className="space-y-4">
          <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
            {reuseSession.trim()
              ? `当前已有运行中的 ComfyUI 实例（${activeRun?.title}）。重新部署将在复用会话「${reuseSession.trim()}」上重启 ComfyUI 并重建转发隧道，请确认当前画布已保存。`
              : `当前已有运行中的 ComfyUI 实例（${activeRun?.title}）。重新部署新卡将先关闭现有端口转发并释放旧云卡（非复用卡），未保存到 Drive 或本机的临时生图将会丢失。`}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirmRedeploy(false)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void executeStart()}>
              {reuseSession.trim() ? '确认重部署' : '确认释放旧卡并重部署'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default { Page };
