import React, { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutGrid,
  Puzzle,
  Settings,
  Search,
  Sun,
  Moon,
  PanelLeftClose,
  PanelLeft,
  Minus,
  Square,
  X,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import type { PluginClientHost, PluginDescriptor } from '@nova/plugin-sdk';
import { StatusDot, cn } from '@nova/ui';
import { apiFetch } from '../lib/api.js';
import {
  closeOrHideWindow,
  isTauriDesktop,
  minimizeWindow,
  toggleMaximizeWindow,
} from '../lib/desktopBridge.js';
import { useTheme } from '../lib/theme.js';
import { useEventStream } from '../lib/eventStream.js';
import { HOST_ICONS, PluginTopbarSlot } from '../lib/pluginHost.js';
import { QuitGuardModal } from './QuitGuardModal.js';
import { SpotlightModal } from './SpotlightModal.js';

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = HOST_ICONS;

const EXTRA_SECTIONS: { id: 'compute' | 'assets'; label: string }[] = [
  { id: 'compute', label: '云端算力' },
  { id: 'assets', label: '数据与资产' },
];

export const AppShell: React.FC<{
  plugins: PluginDescriptor[];
  host: PluginClientHost;
  onScanPlugins: () => void;
  onReloadPlugin?: (pluginId: string) => void;
  children: React.ReactNode;
}> = ({ plugins, host, onScanPlugins, onReloadPlugin, children }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const { resolved, setMode } = useTheme();
  const { connected } = useEventStream();
  const [collapsed, setCollapsed] = useState(false);
  const [spotlightOpen, setSpotlightOpen] = useState(false);
  const isDesktop = isTauriDesktop();
  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: () => apiFetch<{ scopes: { scope: string; values: Record<string, unknown> }[] }>('/api/core/settings'),
    enabled: isDesktop,
  });
  const closeToTray = settingsQuery.data?.scopes.find((s) => s.scope === 'core')?.values?.closeToTray !== false;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSpotlightOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pluginNavItems = useMemo(() => {
    return plugins
      .filter((p) => p.status === 'active')
      .flatMap((p) =>
        p.manifest.contributes.navItems
          .filter((nav) => !nav.hiddenInSidebar)
          .map((nav) => ({
            ...nav,
            pluginId: p.manifest.id,
          })),
      )
      .sort(
        (a, b) => a.order - b.order || a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id),
      );
  }, [plugins]);

  const activeNavPath = useMemo(() => {
    let best: string | null = null;
    for (const nav of pluginNavItems) {
      const matched = location.pathname === nav.path || location.pathname.startsWith(`${nav.path}/`);
      if (matched && (!best || nav.path.length > best.length)) {
        best = nav.path;
      }
    }
    return best;
  }, [pluginNavItems, location.pathname]);

  const workspaceNavs = useMemo(
    () => pluginNavItems.filter((n) => n.section === 'workspace'),
    [pluginNavItems],
  );
  const systemPluginNavs = useMemo(
    () => pluginNavItems.filter((n) => n.section === 'system'),
    [pluginNavItems],
  );

  const topbarPlugins = useMemo(
    () =>
      plugins.filter(
        (p) => p.status === 'active' && p.manifest.contributes.topbarWidget && Boolean(p.manifest.entry.client),
      ),
    [plugins],
  );

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden select-none">
      {/* Custom Apple-style Borderless Integrated Titlebar */}
      <header
        data-tauri-drag-region
        style={{
          background: 'var(--nova-sidebar)',
          borderBottom: '1px solid var(--nova-border)',
        }}
        className="h-10 px-3 flex items-center justify-between gap-3 flex-shrink-0"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="p-1.5 rounded-lg hover:bg-[var(--nova-surface-hover)] transition-colors cursor-pointer"
            title={collapsed ? '展开侧边栏' : '收起侧边栏'}
          >
            {collapsed ? <PanelLeft className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
          </button>
          <div data-tauri-drag-region className="flex items-center gap-2">
            <span
              style={{ background: 'var(--nova-ink)', color: 'var(--nova-ink-fg)' }}
              className="w-5 h-5 rounded-[6px] text-[11px] font-bold inline-flex items-center justify-center pointer-events-none"
            >
              星
            </span>
            <span className="text-[13px] font-semibold tracking-tight pointer-events-none">星枢</span>
            <span className="text-[11px] pointer-events-none" style={{ color: 'var(--nova-text-muted)' }}>
              Nova Studio
            </span>
          </div>
        </div>

        <div data-tauri-drag-region className="flex-1 h-full min-w-[16px]" />

        {/* Center Spotlight Search Trigger */}
        <button
          type="button"
          onClick={() => setSpotlightOpen(true)}
          style={{
            background: 'var(--nova-surface-elevated)',
            border: '1px solid var(--nova-border)',
            color: 'var(--nova-text-secondary)',
          }}
          className="hidden sm:flex items-center gap-2 h-7 px-3 rounded-lg text-xs w-64 hover:border-[var(--nova-border-strong)] transition-colors cursor-pointer"
        >
          <Search className="w-3.5 h-3.5 opacity-60" />
          <span className="flex-1 text-left truncate">搜索功能与插件...</span>
          <kbd className="text-[10px] opacity-60 font-mono">Ctrl K</kbd>
        </button>

        <div data-tauri-drag-region className="flex-1 h-full min-w-[16px]" />

        {/* Right Controls: Plugin Topbar Widgets + Connection + Theme + Native Window Buttons */}
        <div className="flex items-center gap-2 min-w-0">
          {topbarPlugins.length > 0 ? (
            <div className="flex items-center gap-1.5 max-w-[42vw] overflow-x-auto">
              {topbarPlugins.map((p) => (
                <PluginTopbarSlot
                  key={`${p.manifest.id}@${p.loadedAt}`}
                  pluginId={p.manifest.id}
                  loadedAt={p.loadedAt}
                  host={host}
                  onReload={onReloadPlugin ? () => onReloadPlugin(p.manifest.id) : undefined}
                />
              ))}
            </div>
          ) : null}
          <StatusDot tone={connected ? 'active' : 'warning'} label={connected ? '内核在线' : '重连中'} />
          <button
            type="button"
            onClick={() => setMode(resolved === 'light' ? 'dark' : 'light')}
            className="p-1.5 rounded-lg hover:bg-[var(--nova-surface-hover)] transition-colors cursor-pointer"
            title={resolved === 'light' ? '切换深色模式' : '切换 Apple 浅色模式'}
          >
            {resolved === 'light' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
          </button>

          {isDesktop ? (
            <div
              style={{ borderLeft: '1px solid var(--nova-border)' }}
              className="flex items-center pl-1.5 ml-0.5 gap-0.5"
            >
              <button
                type="button"
                onClick={() => void minimizeWindow().catch(() => {})}
                className="w-7 h-7 rounded-md hover:bg-[var(--nova-surface-hover)] inline-flex items-center justify-center cursor-pointer"
                title="最小化"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void toggleMaximizeWindow().catch(() => {})}
                className="w-7 h-7 rounded-md hover:bg-[var(--nova-surface-hover)] inline-flex items-center justify-center cursor-pointer"
                title="最大化 / 还原"
              >
                <Square className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => void closeOrHideWindow().catch(() => {})}
                className="w-7 h-7 rounded-md hover:bg-red-500 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer"
                title={closeToTray ? '最小化到系统托盘' : '退出星枢'}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : null}
        </div>
      </header>

      {/* Main Split: Frosted Apple Sidebar + Pure Canvas */}
      <div className="flex-1 flex min-h-0">
        <aside
          style={{
            background: 'var(--nova-sidebar)',
            borderRight: '1px solid var(--nova-border)',
          }}
          className={cn(
            'flex flex-col py-3 transition-all duration-150 flex-shrink-0',
            collapsed ? 'w-[60px] px-2' : 'w-[224px] px-3',
          )}
        >
          <nav className="flex-1 space-y-5 overflow-y-auto">
            <div>
              {!collapsed ? (
                <div
                  className="px-2.5 mb-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--nova-text-muted)' }}
                >
                  工作台
                </div>
              ) : null}
              <ul className="space-y-0.5">
                <li>
                  <NavLinkItem
                    to="/"
                    label="总控台"
                    icon={<LayoutGrid className="w-4 h-4" />}
                    active={location.pathname === '/'}
                    collapsed={collapsed}
                  />
                </li>
                {workspaceNavs.map((nav) => {
                  const Icon = ICON_MAP[nav.icon] ?? Puzzle;
                  const active = activeNavPath === nav.path;
                  return (
                    <li key={`${nav.pluginId}-${nav.id}`}>
                      <NavLinkItem
                        to={nav.path}
                        label={nav.label}
                        icon={<Icon className="w-4 h-4" />}
                        active={active}
                        collapsed={collapsed}
                      />
                    </li>
                  );
                })}
              </ul>
            </div>

            {EXTRA_SECTIONS.map((sec) => {
              const items = pluginNavItems.filter((n) => n.section === sec.id);
              if (items.length === 0) return null;
              return (
                <div key={sec.id}>
                  {!collapsed ? (
                    <div
                      className="px-2.5 mb-1.5 text-[11px] font-medium"
                      style={{ color: 'var(--nova-text-muted)' }}
                    >
                      {sec.label}
                    </div>
                  ) : null}
                  <ul className="space-y-0.5">
                    {items.map((nav) => {
                      const Icon = ICON_MAP[nav.icon] ?? Puzzle;
                      const active = activeNavPath === nav.path;
                      return (
                        <li key={`${nav.pluginId}-${nav.id}`}>
                          <NavLinkItem
                            to={nav.path}
                            label={nav.label}
                            icon={<Icon className="w-4 h-4" />}
                            active={active}
                            collapsed={collapsed}
                          />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}

            <div>
              {!collapsed ? (
                <div
                  className="px-2.5 mb-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--nova-text-muted)' }}
                >
                  系统
                </div>
              ) : null}
              <ul className="space-y-0.5">
                {systemPluginNavs.map((nav) => {
                  const Icon = ICON_MAP[nav.icon] ?? Puzzle;
                  const active = activeNavPath === nav.path;
                  return (
                    <li key={`${nav.pluginId}-${nav.id}`}>
                      <NavLinkItem
                        to={nav.path}
                        label={nav.label}
                        icon={<Icon className="w-4 h-4" />}
                        active={active}
                        collapsed={collapsed}
                      />
                    </li>
                  );
                })}
                <li>
                  <NavLinkItem
                    to="/plugins"
                    label="插件中心"
                    icon={<Puzzle className="w-4 h-4" />}
                    active={location.pathname === '/plugins'}
                    collapsed={collapsed}
                  />
                </li>
                <li>
                  <NavLinkItem
                    to="/settings"
                    label="系统设置"
                    icon={<Settings className="w-4 h-4" />}
                    active={location.pathname === '/settings'}
                    collapsed={collapsed}
                  />
                </li>
              </ul>
            </div>
          </nav>

          {!collapsed ? (
            <div
              style={{ borderTop: '1px solid var(--nova-border)', color: 'var(--nova-text-muted)' }}
              className="pt-3 px-2.5 flex items-center justify-between text-[11px]"
            >
              <span>v2.0.0</span>
              <Link to="/plugins" className="hover:underline">
                {plugins.filter((p) => p.status === 'active').length} 插件活跃
              </Link>
            </div>
          ) : null}
        </aside>

        <main
          style={{ background: 'var(--nova-bg)' }}
          className="flex-1 min-w-0 overflow-y-auto select-text"
        >
          {children}
        </main>
      </div>

      <SpotlightModal
        open={spotlightOpen}
        onClose={() => setSpotlightOpen(false)}
        plugins={plugins}
        onNavigate={(p) => navigate(p)}
        onScanPlugins={onScanPlugins}
      />
      <QuitGuardModal />
    </div>
  );
};

const NavLinkItem: React.FC<{
  to: string;
  label: string;
  icon: React.ReactNode;
  active: boolean;
  collapsed: boolean;
}> = ({ to, label, icon, active, collapsed }) => (
  <Link
    to={to}
    title={collapsed ? label : undefined}
    style={
      active
        ? { background: 'var(--nova-surface-active)', color: 'var(--nova-text)' }
        : { color: 'var(--nova-text-secondary)' }
    }
    className={cn(
      'flex items-center gap-2.5 rounded-[10px] transition-colors',
      collapsed ? 'justify-center h-9 w-9 mx-auto' : 'px-2.5 h-8',
      !active && 'hover:bg-[var(--nova-surface-hover)] hover:text-[var(--nova-text)]',
    )}
  >
    <span style={active ? { color: 'var(--nova-accent)' } : undefined}>{icon}</span>
    {!collapsed ? <span className={cn('text-[13px] truncate', active ? 'font-semibold' : 'font-medium')}>{label}</span> : null}
  </Link>
);
