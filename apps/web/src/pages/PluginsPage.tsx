import React, { useRef, useState } from 'react';
import { FolderPlus, Upload, RefreshCw, RotateCw, Trash2, AlertTriangle } from 'lucide-react';
import type { PluginDescriptor } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, EmptyState, Modal, SegmentedControl, StatusDot, Switch } from '@nova/ui';
import { ApiError, apiFetch } from '../lib/api.js';
import { pickDirectory } from '../lib/desktopBridge.js';
import { useToast } from '../lib/toast.js';

const CATEGORY_LABELS: Record<string, string> = {
  all: '全部',
  'compute-provider': '算力引擎',
  'training-engine': '训练器引擎',
  workload: '工作负载',
  dataset: '数据集',
  utility: '扩展工具',
};

export const PluginsPage: React.FC<{
  plugins: PluginDescriptor[];
  onRefresh: () => void;
}> = ({ plugins, onRefresh }) => {
  const { toast } = useToast();
  const [filter, setFilter] = useState('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<PluginDescriptor | null>(null);
  const [forceConfirm, setForceConfirm] = useState<{
    pluginId: string;
    action: 'disable' | 'uninstall';
    activeRuns: { id: string; title: string; status: string }[];
  } | null>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  const filtered = plugins.filter((p) => filter === 'all' || p.manifest.category === filter);

  const runAction = async (
    pluginId: string,
    action: 'enable' | 'disable' | 'reload' | 'uninstall',
    force = false,
  ) => {
    setBusyId(pluginId);
    try {
      const res = await apiFetch<{ plugin?: PluginDescriptor }>(
        `/api/core/plugins/${encodeURIComponent(pluginId)}/${action}`,
        { method: 'POST', body: JSON.stringify(force ? { force: true } : {}) },
      );
      if (res.plugin?.status === 'error') {
        toast('error', action === 'reload' ? '插件重载后激活失败' : '插件启用后激活失败', res.plugin.lastError || pluginId);
      } else {
        toast(
          'success',
          action === 'enable'
            ? '插件已热启用'
            : action === 'disable'
              ? '插件已停用并回收资源'
              : action === 'reload'
                ? '插件已热重载'
                : '外部插件已卸载',
          pluginId,
        );
      }
      onRefresh();
    } catch (err) {
      if (
        !force &&
        (action === 'disable' || action === 'uninstall') &&
        err instanceof ApiError &&
        err.status === 409 &&
        err.code === 'PLUGIN_IN_USE'
      ) {
        const activeRuns =
          ((err.payload as { activeRuns?: { id: string; title: string; status: string }[] } | undefined)?.activeRuns) ??
          [];
        setForceConfirm({ pluginId, action, activeRuns });
      } else {
        toast('error', '插件操作失败', err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleScan = async () => {
    setBusyId('__scan__');
    try {
      const res = await apiFetch<{ plugins: PluginDescriptor[] }>('/api/core/plugins/scan', {
        method: 'POST',
        body: '{}',
      });
      toast('success', '目录扫描完成', `当前共发现 ${res.plugins.length} 个插件`);
      onRefresh();
    } catch (err) {
      toast('error', '扫描失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleInstallFolder = async () => {
    const folderPath = await pickDirectory('选择外部插件目录（需包含 nova.plugin.json）');
    if (!folderPath) return;
    setBusyId('__install__');
    try {
      const res = await apiFetch<{ plugin: PluginDescriptor }>('/api/core/plugins/install-folder', {
        method: 'POST',
        body: JSON.stringify({ folderPath }),
      });
      if (res.plugin.status === 'error') {
        toast('error', '插件已安装但激活失败', res.plugin.lastError || res.plugin.manifest.id);
      } else {
        toast('success', '文件夹插件热安装成功', `${res.plugin.manifest.name} (${res.plugin.manifest.id})`);
      }
      onRefresh();
    } catch (err) {
      toast('error', '安装插件失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleZipChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusyId('__install__');
    try {
      const buf = await file.arrayBuffer();
      const res = await apiFetch<{ plugin: PluginDescriptor }>('/api/core/plugins/install-zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: buf,
      });
      if (res.plugin.status === 'error') {
        toast('error', 'ZIP 插件已解压但激活失败', res.plugin.lastError || res.plugin.manifest.id);
      } else {
        toast('success', 'ZIP 插件热安装成功', `${res.plugin.manifest.name} v${res.plugin.manifest.version}`);
      }
      onRefresh();
    } catch (err) {
      toast('error', 'ZIP 安装失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-7 py-7 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">插件中心</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
            运行时动态热插拔架构：支持本地目录或 `.zip` 包热安装、实时启停、热重载与崩溃隔离
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input ref={zipInputRef} type="file" accept=".zip" className="hidden" onChange={handleZipChange} />
          <Button variant="secondary" disabled={busyId !== null} onClick={handleScan}>
            <RefreshCw className={`w-3.5 h-3.5 ${busyId === '__scan__' ? 'animate-spin' : ''}`} />
            扫描目录
          </Button>
          <Button variant="secondary" disabled={busyId !== null} onClick={handleInstallFolder}>
            <FolderPlus className="w-3.5 h-3.5" />
            从文件夹安装
          </Button>
          <Button variant="primary" disabled={busyId !== null} onClick={() => zipInputRef.current?.click()}>
            <Upload className="w-3.5 h-3.5" />
            导入 .zip 插件
          </Button>
        </div>
      </div>

      <SegmentedControl
        value={filter}
        onChange={setFilter}
        options={Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label }))}
      />

      {plugins.length === 0 ? (
        <Card elevated>
          <EmptyState
            title="当前尚未安装任何插件"
            description="你可以直接导入包含 nova.plugin.json 的本地文件夹或 .zip 插件包，也可以将插件放入 plugins/ 目录后点击「扫描目录」。"
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button variant="secondary" disabled={busyId !== null} onClick={handleScan}>
                  <RefreshCw className="w-3.5 h-3.5" />
                  扫描目录
                </Button>
                <Button variant="secondary" disabled={busyId !== null} onClick={handleInstallFolder}>
                  <FolderPlus className="w-3.5 h-3.5" />
                  从文件夹安装
                </Button>
                <Button variant="primary" disabled={busyId !== null} onClick={() => zipInputRef.current?.click()}>
                  <Upload className="w-3.5 h-3.5" />
                  导入 .zip 插件
                </Button>
              </div>
            }
          />
        </Card>
      ) : filtered.length === 0 ? (
        <Card elevated>
          <EmptyState
            title={`「${CATEGORY_LABELS[filter] ?? filter}」分类下暂无插件`}
            description="你可以切换回「全部」查看已安装插件，或安装该分类的外部插件。"
            action={
              <Button variant="secondary" onClick={() => setFilter('all')}>
                查看全部插件
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filtered.map((p) => {
            const isAnyBusy = busyId !== null;
            const tone = p.status === 'active' ? 'active' : p.status === 'error' ? 'error' : 'idle';
            return (
              <Card key={p.manifest.id} elevated>
                <CardContent className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <StatusDot tone={tone} />
                        <span className="text-[15px] font-semibold">{p.manifest.name}</span>
                        <Badge tone="neutral">v{p.manifest.version}</Badge>
                        <Badge tone={p.sourceType === 'user' ? 'accent' : 'neutral'}>
                          {p.sourceType === 'user' ? '外部热装' : '官方内置'}
                        </Badge>
                      </div>
                      <div className="text-[11px] font-mono mt-0.5" style={{ color: 'var(--nova-text-muted)' }}>
                        {p.manifest.id} · {CATEGORY_LABELS[p.manifest.category] ?? p.manifest.category}
                      </div>
                    </div>
                    <Switch
                      checked={p.enabled}
                      disabled={isAnyBusy}
                      onChange={(next) => runAction(p.manifest.id, next ? 'enable' : 'disable')}
                    />
                  </div>

                  <p className="text-[13px] leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
                    {p.manifest.description || '无描述信息'}
                  </p>

                  {p.lastError ? (
                    <div
                      style={{ background: 'rgba(255,59,48,0.08)', color: 'var(--nova-red)' }}
                      className="rounded-xl p-2.5 text-xs flex items-start gap-2"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                      <span className="break-all">{p.lastError}</span>
                    </div>
                  ) : null}

                  <div className="flex items-center justify-between pt-2" style={{ borderTop: '1px solid var(--nova-border)' }}>
                    <div className="flex items-center gap-1 flex-wrap">
                      {p.manifest.permissions.map((perm) => (
                        <Badge key={perm} tone="neutral">
                          {perm}
                        </Badge>
                      ))}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isAnyBusy || !p.enabled}
                        onClick={() => runAction(p.manifest.id, 'reload')}
                      >
                        <RotateCw className="w-3.5 h-3.5" />
                        热重载
                      </Button>
                      {p.sourceType === 'user' ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={isAnyBusy}
                          onClick={() => setUninstallTarget(p)}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          卸载
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Modal
        open={forceConfirm !== null}
        title={forceConfirm?.action === 'uninstall' ? '插件正被活跃任务占用，确认强制卸载？' : '插件正被活跃任务占用，确认强制停用？'}
        onClose={() => setForceConfirm(null)}
      >
        {forceConfirm ? (
          <div className="space-y-4">
            <div
              style={{ background: 'rgba(255,149,0,0.1)', color: 'var(--nova-amber)' }}
              className="rounded-xl p-3 text-xs flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span>
                检测到以下 <strong>{forceConfirm.activeRuns.length}</strong> 个活跃任务正依赖插件 <code className="font-mono">{forceConfirm.pluginId}</code>。强制操作可能导致本地监控与看门狗暂停（重新启用后可自动重附着）。
              </span>
            </div>
            <div className="space-y-1.5 max-h-40 overflow-y-auto">
              {forceConfirm.activeRuns.map((r) => (
                <div
                  key={r.id}
                  style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
                  className="rounded-lg px-3 py-2 text-xs flex items-center justify-between gap-2"
                >
                  <span className="font-medium truncate">{r.title}</span>
                  <Badge tone="warning">{r.status}</Badge>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setForceConfirm(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                disabled={busyId !== null}
                onClick={async () => {
                  const target = forceConfirm;
                  setForceConfirm(null);
                  await runAction(target.pluginId, target.action, true);
                }}
              >
                {forceConfirm.action === 'uninstall' ? '仍要强制卸载' : '仍要强制停用'}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal open={uninstallTarget !== null} title="确认卸载外部插件？" onClose={() => setUninstallTarget(null)}>
        {uninstallTarget ? (
          <div className="space-y-4">
            <p className="text-xs leading-relaxed" style={{ color: 'var(--nova-text-secondary)' }}>
              卸载「{uninstallTarget.manifest.name}」（{uninstallTarget.manifest.id}）将立即停用其路由与能力，并永久清理该插件的安装目录、配置项与私有数据目录。
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setUninstallTarget(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                disabled={busyId !== null}
                onClick={async () => {
                  const id = uninstallTarget.manifest.id;
                  setUninstallTarget(null);
                  await runAction(id, 'uninstall');
                }}
              >
                确认卸载
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
};
