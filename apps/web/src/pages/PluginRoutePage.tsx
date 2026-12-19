import React from 'react';
import { useParams } from 'react-router-dom';
import type { PluginClientHost, PluginDescriptor } from '@nova/plugin-sdk';
import { Button, EmptyState } from '@nova/ui';
import { PluginErrorBoundary, usePluginClientModule } from '../lib/pluginHost.js';

export const PluginRoutePage: React.FC<{
  plugins: PluginDescriptor[];
  host: PluginClientHost;
  onReloadPlugin: (pluginId: string) => void;
}> = ({ plugins, host, onReloadPlugin }) => {
  const { pluginId } = useParams<{ pluginId: string }>();
  const desc = plugins.find((p) => p.manifest.id === pluginId);

  const { mod, loading, error } = usePluginClientModule(
    desc?.manifest.id ?? null,
    desc?.loadedAt ?? null,
    Boolean(desc && desc.status === 'active' && desc.manifest.entry.client),
  );

  if (!desc) {
    return (
      <EmptyState
        title="未找到该插件"
        description={`插件 ${pluginId ?? ''} 未安装或已被卸载。`}
        action={<Button onClick={() => host.navigate('/plugins')}>前往插件中心</Button>}
      />
    );
  }

  if (desc.status !== 'active') {
    return (
      <EmptyState
        title={`插件「${desc.manifest.name}」当前未启用`}
        description={desc.lastError || '你可以在插件中心重新启用该插件。'}
        action={<Button onClick={() => host.navigate('/plugins')}>前往插件中心</Button>}
      />
    );
  }

  if (loading) {
    return (
      <div className="p-10 text-center text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
        正在动态加载插件界面...
      </div>
    );
  }

  if (error || !mod?.Page) {
    return (
      <EmptyState
        title="无法加载插件前端模块"
        description={error || '该插件未提供前端页面组件。'}
        action={<Button onClick={() => onReloadPlugin(desc.manifest.id)}>热重载插件</Button>}
      />
    );
  }

  const PageComp = mod.Page as React.FC<{ host: PluginClientHost; pluginId: string }>;
  return (
    <PluginErrorBoundary pluginId={desc.manifest.id} onReload={() => onReloadPlugin(desc.manifest.id)}>
      <PageComp key={`${desc.manifest.id}@${desc.loadedAt}`} host={host} pluginId={desc.manifest.id} />
    </PluginErrorBoundary>
  );
};
