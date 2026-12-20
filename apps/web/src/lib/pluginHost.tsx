import React, { useEffect, useState } from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ui from '@nova/ui';
import {
  Cpu,
  Cloud,
  Play,
  Square,
  RefreshCw,
  Plus,
  Trash2,
  FolderOpen,
  FolderPlus,
  Upload,
  UploadCloud,
  Download,
  Check,
  X,
  AlertTriangle,
  Settings,
  Terminal,
  ExternalLink,
  Sparkles,
  Database,
  Layers,
  Sliders,
  Puzzle,
  Search,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Clock,
  HardDrive,
  Shield,
  ShieldCheck,
  Zap,
  Copy,
  RotateCcw,
  RotateCw,
  Eye,
  FileCode,
  Image,
  Images,
  Pause,
  ArrowRight,
  ArrowLeft,
  Info,
  Key,
  Link2,
  CheckCircle2,
  XCircle,
  Loader2,
  Activity,
  Globe,
  Wrench,
  Monitor,
  Flame,
  LayoutGrid,
  Save,
  Sun,
  Moon,
  Server,
  Package,
} from 'lucide-react';
import type { PluginClientHost, PluginClientModule } from '@nova/plugin-sdk';
import { getApiBase } from './desktopBridge.js';

export const HOST_ICONS = {
  Cpu,
  Cloud,
  Play,
  Square,
  RefreshCw,
  Plus,
  Trash2,
  FolderOpen,
  FolderPlus,
  Upload,
  UploadCloud,
  Download,
  Check,
  X,
  AlertTriangle,
  Settings,
  Terminal,
  ExternalLink,
  Sparkles,
  Database,
  Layers,
  Sliders,
  Puzzle,
  Search,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Clock,
  HardDrive,
  Shield,
  ShieldCheck,
  Zap,
  Copy,
  RotateCcw,
  RotateCw,
  Eye,
  FileCode,
  Image,
  Images,
  Pause,
  ArrowRight,
  ArrowLeft,
  Info,
  Key,
  Link2,
  CheckCircle2,
  XCircle,
  Loader2,
  Activity,
  Globe,
  Wrench,
  Monitor,
  Flame,
  LayoutGrid,
  Save,
  Sun,
  Moon,
  Server,
  Package,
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

function prunePluginCache(pluginId: string, keepKey: string): void {
  const prefix = `${pluginId}@`;
  for (const k of moduleCache.keys()) {
    if (k.startsWith(prefix) && k !== keepKey) {
      moduleCache.delete(k);
    }
  }
}

export function usePluginClientModule(
  pluginId: string | null,
  loadedAt: number | null,
  hasClient: boolean,
): { mod: PluginClientModule | null; loading: boolean; error: string | null } {
  const [state, setState] = useState<{
    cacheKey: string | null;
    mod: PluginClientModule | null;
    loading: boolean;
    error: string | null;
  }>({ cacheKey: null, mod: null, loading: false, error: null });

  const targetKey = pluginId && hasClient && loadedAt ? `${pluginId}@${loadedAt}` : null;

  useEffect(() => {
    if (!targetKey || !pluginId || !loadedAt) {
      setState({ cacheKey: null, mod: null, loading: false, error: null });
      return;
    }
    const cached = moduleCache.get(targetKey);
    if (cached) {
      setState({ cacheKey: targetKey, mod: cached, loading: false, error: null });
      return;
    }
    let cancelled = false;
    setState({ cacheKey: targetKey, mod: null, loading: true, error: null });

    const url = `${getApiBase()}/api/core/plugins/${encodeURIComponent(pluginId)}/client.mjs?v=${loadedAt}`;
    import(/* @vite-ignore */ url)
      .then((imported: { default?: PluginClientModule }) => {
        if (cancelled) return;
        const mod = imported.default ?? null;
        if (!mod) throw new Error('插件前端模块未默认导出 defineClientPlugin(...)');
        prunePluginCache(pluginId, targetKey);
        moduleCache.set(targetKey, mod);
        setState({ cacheKey: targetKey, mod, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({
          cacheKey: targetKey,
          mod: null,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [targetKey, pluginId, loadedAt]);

  if (state.cacheKey !== targetKey) {
    return { mod: null, loading: Boolean(targetKey), error: null };
  }
  return { mod: state.mod, loading: state.loading, error: state.error };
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
    if (this.state.error) {
      if (this.props.compact) {
        return (
          <button
            type="button"
            title={`顶栏挂件 ${this.props.pluginId} 渲染异常：${this.state.error.message}（点击重载）`}
            onClick={() => {
              this.setState({ error: null });
              this.props.onReload?.();
            }}
            style={{ background: 'rgba(255,59,48,0.12)', color: 'var(--nova-red)', border: '1px solid rgba(255,59,48,0.3)' }}
            className="h-7 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[11px] font-medium cursor-pointer flex-shrink-0"
          >
            <AlertTriangle className="w-3 h-3" />
            <span>挂件异常</span>
          </button>
        );
      }
      return (
        <ui.Card elevated className="p-6 max-w-xl mx-auto mt-10">
          <div className="text-[15px] font-semibold mb-1.5">插件界面运行异常（已安全隔离）</div>
          <p className="text-xs mb-3" style={{ color: 'var(--nova-text-secondary)' }}>
            插件 <code className="font-mono">{this.props.pluginId}</code> 渲染报错，主程序与其他插件未受影响。
          </p>
          <pre
            style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
            className="text-xs p-3 rounded-xl overflow-x-auto mb-4"
          >
            {this.state.error.message}
          </pre>
          <ui.Button
            variant="primary"
            onClick={() => {
              this.setState({ error: null });
              this.props.onReload?.();
            }}
          >
            重新加载该插件
          </ui.Button>
        </ui.Card>
      );
    }
    return this.props.children;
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
