import React, { useMemo } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import type { PluginClientHandoff, PluginClientHost, PluginDescriptor } from '@nova/plugin-sdk';
import { Button, EmptyState } from '@nova/ui';
import { PluginErrorBoundary, usePluginClientModule } from '../lib/pluginHost.js';
import { activePluginVersion, scopePluginHost } from '../lib/pluginRequests.js';

export const PluginRoutePage: React.FC<{
  plugins: PluginDescriptor[];
  pluginsLoading?: boolean;
  pluginsError?: string | null;
  onRetryPlugins?: () => void;
  host: PluginClientHost;
  handoff?: PluginClientHandoff;
  readPluginVersion?: (pluginId: string) => number | null | undefined;
  onReloadPlugin: (pluginId: string) => void;
}> = ({ plugins, pluginsLoading, pluginsError, onRetryPlugins, host, handoff, readPluginVersion, onReloadPlugin }) => {
  useLocation();
  const params = useParams<{ pluginId: string; '*': string }>();
  const pluginId = params.pluginId;
  const subPath = params['*'] || '';
  const desc = plugins.find((p) => p.manifest.id === pluginId);
  const loadedAt = desc?.loadedAt ?? null;
  const scopedHost = useMemo(() => pluginId
    ? scopePluginHost(host, readPluginVersion ?? ((id) => activePluginVersion(plugins, id)), pluginId, loadedAt, handoff)
    : host, [host, pluginId, loadedAt, handoff, readPluginVersion, readPluginVersion ? null : plugins]);

  const { mod, loading, error } = usePluginClientModule(
    desc?.manifest.id ?? null,
    desc?.loadedAt ?? null,
    Boolean(desc && desc.status === 'active' && desc.manifest.entry.client),
  );

  if (pluginsLoading && !desc) {
    return (
      <div className="p-10 text-center text-xs" style={{ color: 'var(--nova-text-secondary)' }}>
        正在加载插件清单...
      </div>
    );
  }

  if (pluginsError && !desc) {
    return (
      <EmptyState
        title="无法连接微内核获取插件列表"
        description={pluginsError}
        action={
          onRetryPlugins ? (
            <Button variant="primary" onClick={onRetryPlugins}>
              重试连接
            </Button>
          ) : undefined
        }
      />
    );
  }

  if (!desc) {
    return (
      <EmptyState
        title="未找到该插件"
        description={`插件 ${pluginId ?? ''} 未安装或已被卸载。`}
        action={<Button onClick={() => host.navigate('/plugins')}>前往插件中心</Button>}
      />
    );
  }

  if (desc.status === 'error') {
    return (
      <EmptyState
        title={`插件「${desc.manifest.name}」激活失败`}
        description={desc.lastError || '插件后端激活时发生异常，可尝试热重载或前往插件中心查看详情。'}
        action={
          <div className="flex items-center gap-2">
            <Button variant="primary" onClick={() => onReloadPlugin(desc.manifest.id)}>
              重新加载插件
            </Button>
            <Button variant="secondary" onClick={() => host.navigate('/plugins')}>
              前往插件中心
            </Button>
          </div>
        }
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

  const PageComp = mod.Page as React.FC<{ host: PluginClientHost; pluginId: string; subPath?: string }>;
  return (
    <PluginErrorBoundary
      pluginId={desc.manifest.id}
      resetKey={`${desc.manifest.id}@${desc.loadedAt}`}
      onReload={() => onReloadPlugin(desc.manifest.id)}
    >
      <div data-plugin-page={desc.manifest.id} style={{ display: 'contents' }}>
        <PageComp key={`${desc.manifest.id}@${desc.loadedAt}`} host={scopedHost} pluginId={desc.manifest.id} subPath={subPath} />
      </div>
    </PluginErrorBoundary>
  );
};
