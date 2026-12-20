import React, { useMemo } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PluginClientHost, PluginDescriptor } from '@nova/plugin-sdk';
import { AppShell } from './components/AppShell.js';
import { apiFetch } from './lib/api.js';
import { getApiBase, openExternalUrl, pickDirectory, pickFile } from './lib/desktopBridge.js';
import { useEventStream } from './lib/eventStream.js';
import { useToast } from './lib/toast.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { PluginRoutePage } from './pages/PluginRoutePage.js';
import { PluginsPage } from './pages/PluginsPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

export const App: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { subscribe } = useEventStream();

  const pluginsQuery = useQuery({
    queryKey: ['plugins'],
    queryFn: () => apiFetch<{ plugins: PluginDescriptor[] }>('/api/core/plugins'),
  });

  const plugins = pluginsQuery.data?.plugins ?? [];

  const host = useMemo<PluginClientHost>(
    () => ({
      apiBase: getApiBase(),
      fetchJson: (path, init) => apiFetch(path, init),
      toast,
      pickDirectory,
      pickFile,
      openExternal: openExternalUrl,
      subscribe,
      navigate: (p) => navigate(p),
    }),
    [toast, subscribe, navigate],
  );

  const handleScanPlugins = async () => {
    try {
      await apiFetch('/api/core/plugins/scan', { method: 'POST', body: '{}' });
      await queryClient.invalidateQueries({ queryKey: ['plugins'] });
      toast('success', '插件目录扫描完成');
    } catch (err) {
      toast('error', '扫描插件失败', err instanceof Error ? err.message : String(err));
    }
  };

  const handleReloadPlugin = async (pluginId: string) => {
    try {
      const res = await apiFetch<{ plugin?: PluginDescriptor }>(
        `/api/core/plugins/${encodeURIComponent(pluginId)}/reload`,
        {
          method: 'POST',
          body: '{}',
        },
      );
      await queryClient.invalidateQueries({ queryKey: ['plugins'] });
      if (res.plugin?.status === 'error') {
        toast('error', '插件重载后激活失败', res.plugin.lastError || pluginId);
      } else {
        toast('success', '插件已热重载', pluginId);
      }
    } catch (err) {
      toast('error', '热重载失败', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <AppShell plugins={plugins} host={host} onScanPlugins={handleScanPlugins} onReloadPlugin={handleReloadPlugin}>
      <Routes>
        <Route path="/" element={<DashboardPage plugins={plugins} />} />
        <Route
          path="/plugins"
          element={<PluginsPage plugins={plugins} onRefresh={() => pluginsQuery.refetch()} />}
        />
        <Route path="/settings" element={<SettingsPage />} />
        <Route
          path="/p/:pluginId/*"
          element={
            <PluginRoutePage
              plugins={plugins}
              pluginsLoading={pluginsQuery.isLoading}
              pluginsError={
                pluginsQuery.isError
                  ? pluginsQuery.error instanceof Error
                    ? pluginsQuery.error.message
                    : '无法读取插件清单'
                  : null
              }
              onRetryPlugins={() => void pluginsQuery.refetch()}
              host={host}
              onReloadPlugin={handleReloadPlugin}
            />
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  );
};
