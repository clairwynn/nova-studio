import React, { useEffect, useState } from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ui from '@stelaxis/ui';
import {
  Cpu, Cloud, Play, Square, RefreshCw, Plus, Trash2, FolderOpen, FolderPlus,
  Upload, UploadCloud, Download, Check, X, AlertTriangle, Settings, Terminal,
  ExternalLink, Sparkles, Database, Layers, Sliders, Puzzle, Search, ChevronLeft,
  ChevronRight, ChevronDown, Clock, HardDrive, Shield, ShieldCheck, Zap, Copy,
  RotateCcw, RotateCw, Eye, FileCode, Image, Images, Pause, ArrowRight, ArrowLeft,
  Info, Key, Link2, CheckCircle2, XCircle, Loader2, Activity, Globe, Wrench,
  Monitor, Flame, SlidersHorizontal, LayoutGrid, Save, Sun, Moon, Server, Package,
} from 'lucide-react';
import type {
  PluginClientHandoff, PluginClientHost, PluginClientModule, PluginDescriptor, PluginSlotProps,
} from '@stelaxis/plugin-sdk';
import { getApiBase } from './desktopBridge.js';
import { scopePluginHost, type ReadPluginVersion } from './pluginRequests.js';

export const HOST_ICONS = {
  Cpu, Cloud, Play, Square, RefreshCw, Plus, Trash2, FolderOpen, FolderPlus,
  Upload, UploadCloud, Download, Check, X, AlertTriangle, Settings, Terminal,
  ExternalLink, Sparkles, Database, Layers, Sliders, Puzzle, Search, ChevronLeft,
  ChevronRight, ChevronDown, Clock, HardDrive, Shield, ShieldCheck, Zap, Copy,
  RotateCcw, RotateCw, Eye, FileCode, Image, Images, Pause, ArrowRight, ArrowLeft,
  Info, Key, Link2, CheckCircle2, XCircle, Loader2, Activity, Globe, Wrench,
  Monitor, Flame, SlidersHorizontal, LayoutGrid, Save, Sun, Moon, Server, Package,
};

declare global {
  // eslint-disable-next-line no-var
  var __STELAXIS_HOST__:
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
  globalThis.__STELAXIS_HOST__ = {
    React,
    jsxRuntime,
    ReactDOM,
    ui,
    icons: HOST_ICONS,
    defineClientPlugin: (mod) => mod,
  };
}

type Bundle = { default?: PluginClientModule & { retired?: true } };
interface ClientEntry {
  module?: PluginClientModule;
  promise?: Promise<PluginClientModule | null>;
}
const moduleCache = new Map<string, ClientEntry>();

export function retainActivePluginClients(plugins: readonly PluginDescriptor[]): void {
  const current = new Set(plugins.filter((plugin) => plugin.enabled && plugin.status === 'active' && plugin.manifest.entry.client)
    .map((plugin) => `${plugin.manifest.id}@${plugin.loadedAt}`));
  for (const key of moduleCache.keys()) {
    if (!current.has(key)) moduleCache.delete(key);
  }
}

/** Coalesce parallel page, slot and topbar imports for the same activation. */
export function loadPluginClientModule(
  pluginId: string, loadedAt: number, load: (url: string) => Promise<Bundle> = (url) => import(/* @vite-ignore */ url),
): Promise<PluginClientModule | null> {
  const key = `${pluginId}@${loadedAt}`;
  const cached = moduleCache.get(key);
  if (cached?.promise) return cached.promise;
  for (const k of moduleCache.keys()) if (k.startsWith(`${pluginId}@`)) moduleCache.delete(k);
  const entry: ClientEntry = {};
  moduleCache.set(key, entry);
  entry.promise = Promise.resolve().then(() => {
    if (moduleCache.get(key) !== entry) return null;
    return load(`${getApiBase()}/api/core/plugins/${encodeURIComponent(pluginId)}/client.mjs?v=${loadedAt}`);
  }).then((bundle) => {
    if (moduleCache.get(key) !== entry) return null;
    if (bundle?.default?.retired) { moduleCache.delete(key); return null; }
    if (!bundle?.default) throw new Error('插件未导出默认模块');
    entry.module = bundle.default;
    return bundle.default;
  }).catch((error: unknown) => {
    if (moduleCache.get(key) !== entry) return null;
    moduleCache.delete(key);
    throw error;
  });
  return entry.promise;
}

export function usePluginClientModule(
  pluginId: string | null,
  loadedAt: number | null,
  hasClient: boolean,
): { mod: PluginClientModule | null; loading: boolean; error: string | null } {
  const [st, setSt] = useState<{ k: string | null; mod: PluginClientModule | null; loading: boolean; error: string | null }>({
    k: null, mod: null, loading: false, error: null,
  });
  const key = pluginId && hasClient && loadedAt !== null ? `${pluginId}@${loadedAt}` : null;

  useEffect(() => {
    if (!key || !pluginId || loadedAt === null) return setSt({ k: null, mod: null, loading: false, error: null });
    if (moduleCache.get(key)?.module) return;
    let off = false;
    setSt({ k: key, mod: null, loading: true, error: null });
    loadPluginClientModule(pluginId, loadedAt)
      .then((mod) => {
        if (off) return;
        setSt({ k: key, mod, loading: false, error: mod ? null : '插件已停用' });
      })
      .catch((err: unknown) => {
        if (!off) setSt({ k: key, mod: null, loading: false, error: err instanceof Error ? err.message : String(err) });
      });
    return () => { off = true; };
  }, [key, pluginId, loadedAt]);

  const cached = key && moduleCache.get(key)?.module;
  if (cached) return { mod: cached, loading: false, error: null };
  return st.k !== key ? { mod: null, loading: Boolean(key), error: null } : { mod: st.mod, loading: st.loading, error: st.error };
}

interface BoundaryProps {
  pluginId: string;
  resetKey?: string | number | null;
  compact?: boolean;
  fallback?: React.ReactNode;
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
    if (this.props.fallback !== undefined) return this.props.fallback;
    const retry = () => { this.setState({ error: null }); this.props.onReload?.(); };
    if (this.props.compact) {
      return (
        <button
          type="button"
          title={`${this.props.pluginId} 异常：${err.message}`}
          onClick={retry}
          style={{ background: 'var(--stelaxis-surface)', color: 'var(--stelaxis-red)', border: '1px solid var(--stelaxis-border)' }}
          className="h-7 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[11px] font-medium cursor-pointer shrink-0"
        >
          <AlertTriangle className="w-3 h-3" /><span>挂件异常</span>
        </button>
      );
    }
    return (
      <ui.Card elevated className="p-6 max-w-xl mx-auto mt-10">
        <div className="text-[15px] font-semibold mb-1.5">插件界面异常</div>
        <p className="text-xs mb-3" style={{ color: 'var(--stelaxis-text-secondary)' }}>
          插件 <code className="font-mono">{this.props.pluginId}</code> 渲染失败，其余功能正常。
        </p>
        <pre style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="text-xs p-3 rounded-xl overflow-x-auto mb-4">
          {err.message}
        </pre>
        <ui.Button variant="primary" onClick={retry}>重新加载</ui.Button>
      </ui.Card>
    );
  }
}

interface ClientDirectory {
  host: PluginClientHost;
  plugins: readonly PluginDescriptor[];
  readVersion: ReadPluginVersion;
}
export const PluginDirectory = React.createContext<ClientDirectory | null>(null);
const Owners = React.createContext<readonly string[]>([]);

export function PluginOwner({ id, children }: { id: string; children: React.ReactNode }) {
  const parents = React.useContext(Owners);
  const path = React.useMemo(() => [...parents, id], [parents, id]);
  return <Owners.Provider value={path}>{children}</Owners.Provider>;
}

export function useScopedPluginHost(
  host: PluginClientHost, readVersion: ReadPluginVersion, pluginId: string, loadedAt: number | null,
  handoff?: PluginClientHandoff,
): PluginClientHost {
  const lifetime = React.useMemo(() => ({ scope: new AbortController() }), [pluginId, loadedAt]);
  React.useLayoutEffect(() => {
    // React StrictMode can remount the same component immediately after exercising its cleanup.
    if (lifetime.scope.signal.aborted) lifetime.scope = new AbortController();
    return () => lifetime.scope.abort();
  }, [lifetime]);
  return React.useMemo(() => scopePluginHost(
    host, readVersion, pluginId, loadedAt, handoff, () => lifetime.scope.signal,
  ), [host, readVersion, pluginId, loadedAt, handoff, lifetime]);
}

type SlotProps = PluginSlotProps<React.ReactNode>;

function MountedSlot({ pluginId, path, fallback, current, version }: SlotProps & {
  current: ClientDirectory; version: number;
}) {
  const { mod } = usePluginClientModule(pluginId, version, true);
  const host = useScopedPluginHost(current.host, current.readVersion, pluginId, version);
  if (!mod?.Page || current.readVersion(pluginId) !== version) return fallback ?? null;
  const Page = mod.Page as React.FC<{ host: PluginClientHost; pluginId: string; subPath?: string }>;
  return (
    <PluginOwner id={pluginId}>
      <PluginErrorBoundary pluginId={pluginId} fallback={fallback ?? null}>
        <Page host={host} pluginId={pluginId} subPath={path} />
      </PluginErrorBoundary>
    </PluginOwner>
  );
}

/** Hidden plugins use the same activation, cancellation and reload semantics as full pages. */
export function PluginSlot(props: SlotProps) {
  const current = React.useContext(PluginDirectory);
  const parents = React.useContext(Owners);
  const { pluginId, fallback } = props;
  const desc = current?.plugins.find((item) => item.manifest.id === pluginId);
  if (!current || !desc?.enabled || desc.status !== 'active' || desc.loadedAt === null
      || !desc.manifest.entry.client || parents.includes(pluginId)
      || current.readVersion(pluginId) !== desc.loadedAt) return fallback ?? null;
  return <MountedSlot key={`${pluginId}@${desc.loadedAt}`} {...props} current={current} version={desc.loadedAt} />;
}

export function renderPluginSlot({ pluginId, path, fallback }: PluginSlotProps) {
  return <PluginSlot pluginId={pluginId} path={path} fallback={fallback as React.ReactNode} />;
}

export const PluginTopbarSlot: React.FC<{
  pluginId: string;
  loadedAt: number | null;
  host: PluginClientHost;
  onReload?: () => void;
}> = ({ pluginId, loadedAt, host, onReload }) => {
  const current = React.useContext(PluginDirectory);
  const readVersion = current?.readVersion ?? (() => loadedAt);
  const scopedHost = useScopedPluginHost(host, readVersion, pluginId, loadedAt);
  const { mod } = usePluginClientModule(pluginId, loadedAt, readVersion(pluginId) === loadedAt);
  if (!mod?.TopbarWidget) return null;
  const Widget = mod.TopbarWidget as React.FC<{ host: PluginClientHost; pluginId: string }>;
  return (
    <PluginErrorBoundary pluginId={pluginId} resetKey={loadedAt} compact onReload={onReload}>
      <PluginOwner id={pluginId}><Widget host={scopedHost} pluginId={pluginId} /></PluginOwner>
    </PluginErrorBoundary>
  );
};
