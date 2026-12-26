import React, { useEffect, useState } from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ui from '@nova/ui';
import {
  Cpu, Cloud, Play, Square, RefreshCw, Plus, Trash2, FolderOpen, FolderPlus,
  Upload, UploadCloud, Download, Check, X, AlertTriangle, Settings, Terminal,
  ExternalLink, Sparkles, Database, Layers, Sliders, Puzzle, Search, ChevronLeft,
  ChevronRight, ChevronDown, Clock, HardDrive, Shield, ShieldCheck, Zap, Copy,
  RotateCcw, RotateCw, Eye, FileCode, Image, Images, Pause, ArrowRight, ArrowLeft,
  Info, Key, Link2, CheckCircle2, XCircle, Loader2, Activity, Globe, Wrench,
  Monitor, Flame, LayoutGrid, Save, Sun, Moon, Server, Package,
} from 'lucide-react';
import type { PluginClientHost, PluginClientModule, PluginDescriptor } from '@nova/plugin-sdk';
import { getApiBase } from './desktopBridge.js';

export const HOST_ICONS = {
  Cpu, Cloud, Play, Square, RefreshCw, Plus, Trash2, FolderOpen, FolderPlus,
  Upload, UploadCloud, Download, Check, X, AlertTriangle, Settings, Terminal,
  ExternalLink, Sparkles, Database, Layers, Sliders, Puzzle, Search, ChevronLeft,
  ChevronRight, ChevronDown, Clock, HardDrive, Shield, ShieldCheck, Zap, Copy,
  RotateCcw, RotateCw, Eye, FileCode, Image, Images, Pause, ArrowRight, ArrowLeft,
  Info, Key, Link2, CheckCircle2, XCircle, Loader2, Activity, Globe, Wrench,
  Monitor, Flame, LayoutGrid, Save, Sun, Moon, Server, Package,
};

declare global {
  // eslint-disable-next-line no-var
  var __NOVA_HOST__:
    | {
        React: typeof React;
        jsxRuntime: typeof jsxRuntime;
        ReactDOM: typeof ReactDOM;
        ui: typeof ui;
        icons: typeof HOST_ICONS;
        defineClientPlugin: (mod: PluginClientModule) => PluginClientModule;
      }
    | undefined;
}

export function installPluginHostGlobals(): void {
  globalThis.__NOVA_HOST__ = {
    React,
    jsxRuntime,
    ReactDOM,
    ui,
    icons: HOST_ICONS,
    defineClientPlugin: (mod) => mod,
  };
}

const moduleCache = new Map<string, PluginClientModule>();

export function retainActivePluginClients(plugins: readonly PluginDescriptor[]): void {
  const current = new Set(plugins.filter((plugin) => plugin.enabled && plugin.status === 'active')
    .map((plugin) => `${plugin.manifest.id}@${plugin.loadedAt}`));
  for (const key of moduleCache.keys()) {
    if (!current.has(key)) moduleCache.delete(key);
  }
}

export function usePluginClientModule(
  pluginId: string | null,
  loadedAt: number | null,
  hasClient: boolean,
): { mod: PluginClientModule | null; loading: boolean; error: string | null } {
  const [st, setSt] = useState<{ k: string | null; mod: PluginClientModule | null; loading: boolean; error: string | null }>({
    k: null, mod: null, loading: false, error: null,
  });
  const key = pluginId && hasClient && loadedAt ? `${pluginId}@${loadedAt}` : null;

  useEffect(() => {
    if (!key || !pluginId || !loadedAt) return setSt({ k: null, mod: null, loading: false, error: null });
    const cached = moduleCache.get(key);
    if (cached) return setSt({ k: key, mod: cached, loading: false, error: null });
    let off = false;
    setSt({ k: key, mod: null, loading: true, error: null });
    import(/* @vite-ignore */ `${getApiBase()}/api/core/plugins/${encodeURIComponent(pluginId)}/client.mjs?v=${loadedAt}`)
      .then((res: { default?: PluginClientModule & { retired?: true } }) => {
        if (off || res.default?.retired) return;
        const mod = res.default ?? null;
        if (!mod) throw new Error('插件未导出默认模块');
        for (const k of moduleCache.keys()) if (k.startsWith(`${pluginId}@`) && k !== key) moduleCache.delete(k);
        moduleCache.set(key, mod);
        setSt({ k: key, mod, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (!off) setSt({ k: key, mod: null, loading: false, error: err instanceof Error ? err.message : String(err) });
      });
    return () => { off = true; };
  }, [key, pluginId, loadedAt]);

  return st.k !== key ? { mod: null, loading: Boolean(key), error: null } : { mod: st.mod, loading: st.loading, error: st.error };
}

interface BoundaryProps {
  pluginId: string;
  resetKey?: string | number | null;
  compact?: boolean;
  onReload?: () => void;
  children: React.ReactNode;
}

interface BoundaryState {
  error: Error | null;
}

export class PluginErrorBoundary extends React.Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  override componentDidUpdate(prevProps: BoundaryProps): void {
    if (
      (prevProps.pluginId !== this.props.pluginId || prevProps.resetKey !== this.props.resetKey) &&
      this.state.error
    ) {
      this.setState({ error: null });
    }
  }

  override render(): React.ReactNode {
    const err = this.state.error;
    if (!err) return this.props.children;
    const retry = () => { this.setState({ error: null }); this.props.onReload?.(); };
    if (this.props.compact) {
      return (
        <button
          type="button"
          title={`${this.props.pluginId} 异常：${err.message}`}
          onClick={retry}
          style={{ background: 'rgba(255,59,48,0.12)', color: 'var(--nova-red)', border: '1px solid rgba(255,59,48,0.3)' }}
          className="h-7 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[11px] font-medium cursor-pointer shrink-0"
        >
          <AlertTriangle className="w-3 h-3" /><span>挂件异常</span>
        </button>
      );
    }
    return (
      <ui.Card elevated className="p-6 max-w-xl mx-auto mt-10">
        <div className="text-[15px] font-semibold mb-1.5">插件界面异常</div>
        <p className="text-xs mb-3" style={{ color: 'var(--nova-text-secondary)' }}>
          插件 <code className="font-mono">{this.props.pluginId}</code> 渲染失败，其余功能正常。
        </p>
        <pre style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }} className="text-xs p-3 rounded-xl overflow-x-auto mb-4">
          {err.message}
        </pre>
        <ui.Button variant="primary" onClick={retry}>重新加载</ui.Button>
      </ui.Card>
    );
  }
}

export const PluginTopbarSlot: React.FC<{
  pluginId: string;
  loadedAt: number | null;
  host: PluginClientHost;
  onReload?: () => void;
}> = ({ pluginId, loadedAt, host, onReload }) => {
  const { mod } = usePluginClientModule(pluginId, loadedAt, true);
  if (!mod?.TopbarWidget) return null;
  const Widget = mod.TopbarWidget as React.FC<{ host: PluginClientHost; pluginId: string }>;
  return (
    <PluginErrorBoundary pluginId={pluginId} resetKey={loadedAt} compact onReload={onReload}>
      <Widget host={host} pluginId={pluginId} />
    </PluginErrorBoundary>
  );
};
