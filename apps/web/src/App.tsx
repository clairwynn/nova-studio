import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PluginClientHost, PluginDescriptor } from '@stelaxis/plugin-sdk';
import { matchingVisit, prepareHandoff, type PendingHandoff } from './lib/pluginHandoff.js';
import { AppShell } from './components/AppShell.js';
import { apiFetch } from './lib/api.js';
import { getApiBase, isTauriDesktop, openExternalUrl, pickDirectory, pickFile, reportDesktopFirstPaint } from './lib/desktopBridge.js';
import { useEventStream } from './lib/eventStream.js';
import type { PluginsApiResponse } from './lib/hostDiscovery.js';
import { activePluginVersion, fetchActivePlugin, pluginIdFromPath } from './lib/pluginRequests.js';
import { PluginDirectory, renderPluginSlot, retainActivePluginClients } from './lib/pluginHost.js';
import { useToast } from './lib/toast.js';
import { RouteMemory } from './components/RouteMemory.js';
import { Skeleton } from '@stelaxis/ui';

const DashboardPage = React.lazy(async () => ({ default: (await import('./pages/DashboardPage.js')).DashboardPage }));
const PluginRoutePage = React.lazy(async () => ({ default: (await import('./pages/PluginRoutePage.js')).PluginRoutePage }));
const PluginsPage = React.lazy(async () => ({ default: (await import('./pages/PluginsPage.js')).PluginsPage }));
const SettingsPage = React.lazy(async () => ({ default: (await import('./pages/SettingsPage.js')).SettingsPage }));
const LocalPanel = React.lazy(() => import('./pages/LocalPanel.js'));

const pluginsQuery = {
  queryKey: ['plugins'],
  queryFn: ({ signal }: { signal: AbortSignal }) => apiFetch<PluginsApiResponse>('/api/core/plugins', { signal }),
};

export const App: React.FC = () => {
  useEffect(() => {
    if (!isTauriDesktop()) return;
    document.getElementById('launch')?.remove();
    const root = document.getElementById('root');
    if (root) root.inert = false;
    void reportDesktopFirstPaint().catch(() => {
      // The native supervisor owns renderer startup errors and timeout reporting.
    });
  }, []);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { subscribe } = useEventStream();
  const q = useQuery(pluginsQuery);
  const location = useLocation();
  const path = location.pathname + location.search + location.hash;
  const nextHandoffId = useRef(0);
  const [pending, setPending] = useState<PendingHandoff | null>(null);
  const visit = matchingVisit(pending, path, location.state);
  const handoff = visit && activePluginVersion(q.data?.plugins, visit.pluginId) === visit.version
    ? visit.handoff : undefined;
  useEffect(() => {
    setPending((current) => matchingVisit(current, path, location.state));
  }, [path, location.key, location.state]);
  const readVersion = useCallback((id: string) =>
    activePluginVersion(qc.getQueryData<PluginsApiResponse>(pluginsQuery.queryKey)?.plugins, id), [qc]);
  const { plugins = [], groups, navigation, compatibility } = q.data ?? {};
  const pluginsLoading = q.isPending && !q.data;
  useEffect(() => { if (q.data) retainActivePluginClients(q.data.plugins); }, [q.data]);
  const pluginsError = q.isError ? ((q.error instanceof Error && q.error.message) || '无法读取插件列表') : null;
  const retry = () => { void q.refetch(); };

  const host = useMemo<PluginClientHost>(() => ({
    apiBase: getApiBase(),
    fetchJson: <T,>(requestPath: string, init?: RequestInit): Promise<T> => {
      if (requestPath === '/api/core/plugins' && (!init?.method || init.method === 'GET')) {
        return qc.ensureQueryData(pluginsQuery) as Promise<T>;
      }
      return fetchActivePlugin<T>(readVersion, subscribe, requestPath, init);
    },
    toast, pickDirectory, pickFile, openExternal: openExternalUrl, subscribe, renderPluginSlot,
    isPluginActive: (id) => readVersion(id) !== undefined,
    navigate: (destination, data) => {
      const id = pluginIdFromPath(destination, '/p/');
      const version = id ? readVersion(id) : undefined;
      if (id && version === undefined) return;
      let next: PendingHandoff | null = null;
      if (id && data && version !== undefined) {
        try {
          next = prepareHandoff(destination, id, version, ++nextHandoffId.current, data);
        } catch {
          toast('error', '无法传递页面数据', '页面已打开，附带的数据无法复制。');
        }
      }
      setPending(next);
      navigate(destination, next ? { state: { stelaxisVisit: next.visit } } : undefined);
    },
  }), [qc, readVersion, toast, subscribe, navigate]);
  const directory = useMemo(() => ({ plugins, host, readVersion }), [plugins, host, readVersion]);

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
    <PluginDirectory.Provider value={directory}>
      <AppShell plugins={plugins} groups={groups} navigation={navigation} pluginsLoading={pluginsLoading} pluginsError={pluginsError} host={host} readPluginVersion={readVersion} onScanPlugins={() => runOp()} onReloadPlugin={runOp}>
        <RouteMemory ready={!!q.data && !pluginsLoading && !pluginsError} plugins={plugins}/>
        <React.Suspense fallback={<div className="p-6"><Skeleton lines={5} label="读取页面"/></div>}>
        <Routes>
          <Route path="/" element={<DashboardPage environment={<React.Suspense fallback={null}><LocalPanel compact/></React.Suspense>} plugins={plugins} groups={groups} navigation={navigation} pluginsLoading={pluginsLoading} pluginsError={pluginsError} onRetryPlugins={retry} />} />
          <Route path="/plugins" element={<PluginsPage plugins={plugins} groups={groups} compatibility={compatibility} pluginsLoading={pluginsLoading} pluginsError={pluginsError} onRefresh={retry} />} />
          <Route path="/settings" element={<SettingsPage><LocalPanel plugins={plugins} navigation={navigation}/></SettingsPage>} />
          <Route path="/p/:pluginId/*" element={<PluginRoutePage plugins={plugins} pluginsLoading={pluginsLoading} pluginsError={pluginsError} onRetryPlugins={retry} host={host} readPluginVersion={readVersion} handoff={handoff} onReloadPlugin={runOp} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </React.Suspense>
      </AppShell>
    </PluginDirectory.Provider>
  );
};
