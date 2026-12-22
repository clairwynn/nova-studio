import React, { useMemo } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PluginClientHost, PluginDescriptor } from '@nova/plugin-sdk';
import { AppShell } from './components/AppShell.js';
import { apiFetch } from './lib/api.js';
import { getApiBase, openExternalUrl, pickDirectory, pickFile } from './lib/desktopBridge.js';
import { useEventStream } from './lib/eventStream.js';
import type { PluginsApiResponse } from './lib/hostDiscovery.js';
import { useToast } from './lib/toast.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { PluginRoutePage } from './pages/PluginRoutePage.js';
import { PluginsPage } from './pages/PluginsPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

export const App: React.FC = () => {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { subscribe } = useEventStream();
  const q = useQuery({ queryKey: ['plugins'], queryFn: () => apiFetch<PluginsApiResponse>('/api/core/plugins') });
  const { plugins = [], groups, navigation } = q.data ?? {};
  const pluginsLoading = q.isPending && !q.data;
  const pluginsError = q.isError ? ((q.error instanceof Error && q.error.message) || '无法读取插件列表') : null;
  const retry = () => { void q.refetch(); };

  const host = useMemo<PluginClientHost>(
    () => ({ apiBase: getApiBase(), fetchJson: apiFetch, toast, pickDirectory, pickFile, openExternal: openExternalUrl, subscribe, navigate }),
    [toast, subscribe, navigate],
  );

  const runOp = async (id?: string) => {
    const verb = id ? '重载' : '扫描';
    try {
      const { plugin } = await apiFetch<{ plugin?: PluginDescriptor }>(
        `/api/core/plugins/${id ? `${encodeURIComponent(id)}/reload` : 'scan'}`,
        { method: 'POST', body: '{}' },
      );
      await qc.invalidateQueries({ queryKey: ['plugins'] });
      if (id && plugin?.status === 'error') toast('error', `${verb}激活失败`, plugin.lastError || id);
      else toast('success', `已${verb}`, id);
    } catch (e) {
      toast('error', `${verb}失败`, e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <AppShell plugins={plugins} groups={groups} navigation={navigation} pluginsLoading={pluginsLoading} pluginsError={pluginsError} host={host} onScanPlugins={() => runOp()} onReloadPlugin={runOp}>
      <Routes>
        <Route path="/" element={<DashboardPage plugins={plugins} groups={groups} navigation={navigation} pluginsLoading={pluginsLoading} pluginsError={pluginsError} onRetryPlugins={retry} />} />
        <Route path="/plugins" element={<PluginsPage plugins={plugins} groups={groups} pluginsLoading={pluginsLoading} pluginsError={pluginsError} onRefresh={retry} />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/p/:pluginId/*" element={<PluginRoutePage plugins={plugins} pluginsLoading={pluginsLoading} pluginsError={pluginsError} onRetryPlugins={retry} host={host} onReloadPlugin={runOp} />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  );
};
