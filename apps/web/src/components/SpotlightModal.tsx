import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Search, ArrowRight, Sun, Moon, Puzzle, Settings, LayoutGrid } from 'lucide-react';
import type { PluginClientHost, PluginDescriptor, SidebarNavItem } from '@stelaxis/plugin-sdk';
import { renderOverlayPortal, useOverlayLayer } from '@stelaxis/ui';
import { resolveSidebarGroups, summarizeDescription } from '../lib/hostDiscovery.js';
import { matchesSpotlight, spotlightDestinations, useSpotlightSearch } from '../lib/spotlightSearch.js';
import { useTheme } from '../lib/theme.js';

type Icon = React.ComponentType<{ className?: string }>;
interface Command {
  id: string; label: string; detail: string; terms?: string; icon: Icon;
  pluginIds?: readonly string[]; run: () => void;
}

const optionKey = (node: unknown): string | undefined =>
  (node as { closest?: (selector: string) => HTMLElement | null } | null)?.closest?.('[data-spot-id]')?.getAttribute('data-spot-id') ?? undefined;

export const SpotlightModal: React.FC<{
  open: boolean;
  onClose: () => void;
  plugins: PluginDescriptor[];
  navigation?: readonly SidebarNavItem[];
  host?: PluginClientHost;
  readPluginVersion?: (id: string) => number | null | undefined;
  onNavigate: PluginClientHost['navigate'];
  onScanPlugins: () => void;
}> = ({ open, onClose, plugins, navigation, host, readPluginVersion, onNavigate, onScanPlugins }) => {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string | undefined>();
  const activeRef = useRef<string | undefined>(undefined);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const { resolved, setMode } = useTheme();
  const light = resolved === 'light';
  const destinations = spotlightDestinations(plugins, navigation);
  const search = useSpotlightSearch(host, open, query, plugins, destinations);
  const available = (id: string) => {
    const plugin = plugins.find((candidate) => candidate.manifest.id === id);
    return Boolean(plugin?.status === 'active' && plugin.enabled !== false && host?.isPluginActive?.(id) !== false
      && (!readPluginVersion || readPluginVersion(id) === plugin.loadedAt));
  };
  const commands: Command[] = [
    { id: 'home', label: '总控台', detail: '查看任务与主线入口', icon: LayoutGrid, run: () => onNavigate('/') },
    ...resolveSidebarGroups(plugins, navigation).flatMap((group) => group.items).map((nav): Command => {
      const manifest = plugins.find((p) => p.manifest.id === nav.pluginId)?.manifest;
      return { id: `nav:${nav.pluginId}:${nav.id}`, label: nav.label,
        detail: summarizeDescription(nav.description?.trim() || manifest?.description || '', 24).short,
        terms: manifest?.name, icon: Puzzle, pluginIds: [nav.pluginId], run: () => onNavigate(nav.path) };
    }),
    ...destinations.flatMap(({ nav, module, plugin }): Command[] => {
      const capabilities = plugin.manifest.contributes.spotlight;
      if (module === 'comfyui' && capabilities?.launch) return [{
        id: `action:launch:${nav.pluginId}`, label: '启动 ComfyUI', detail: plugin.manifest.name, terms: '云端画布 打开启动配置',
        icon: Puzzle, pluginIds: [nav.pluginId], run: () => onNavigate(nav.path, { kind: 'spotlight.comfy', payload: {} }),
      }];
      if (module === 'compute' && capabilities?.accountOverview) return [{
        id: `action:account:${nav.pluginId}`, label: '切换算力账号', detail: plugin.manifest.name, terms: 'Colab 切号 打开账号列表',
        icon: Puzzle, pluginIds: [nav.pluginId], run: () => onNavigate(nav.path, { kind: 'spotlight.account', payload: {} }),
      }];
      return [];
    }),
    { id: 'plugins', label: '插件中心', detail: '管理与筛选插件', icon: Puzzle, run: () => onNavigate('/plugins') },
    { id: 'settings', label: '系统设置', detail: '路径、密钥与自检', icon: Settings, run: () => onNavigate('/settings') },
    { id: 'scan', label: '扫描外部插件', detail: '发现目录中的新插件', icon: Puzzle, run: onScanPlugins },
    { id: 'theme', label: `切换${light ? '深' : '浅'}色主题`, detail: '切换界面外观', icon: light ? Moon : Sun,
      run: () => setMode(light ? 'dark' : 'light') },
    ...search.matches.map((match): Command => ({
      ...match, icon: Puzzle, run: () => onNavigate(match.path, match.handoff),
    })),
  ];
  const isAvailable = (item: Command) => !item.pluginIds || item.pluginIds.every(available);
  const items = Array.from(new Map(commands
    .filter((item) => isAvailable(item) && matchesSpotlight(query, item.label, item.detail, item.terms ?? ''))
    .map((item) => [item.id, item])).values()).slice(0, 60);
  const selected = active ?? items[0]?.id;
  const select = (id: string | undefined) => { activeRef.current = id; setActive(id); };
  const optionElement = (id: string) =>
    Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('[data-spot-id]') ?? []).find((row) => row.getAttribute('data-spot-id') === id);
  const visible = (id: string | undefined) => items.find((item) => item.id === id && isAvailable(item));
  const execute = (id: string | undefined) => {
    const item = visible(id);
    if (!item) return;
    item.run();
    onClose();
  };

  useOverlayLayer({
    open,
    containerRef: dialogRef,
    onKeyDown(e) {
      if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey) return;
      const key = e.key;
      const offset = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0;
      if (key !== 'Escape' && !offset && key !== 'Enter') return;
      const targetOption = optionKey(e.target) ?? optionKey(document.activeElement);
      if (key === 'Enter' && !targetOption && (e.target as HTMLElement | null)?.closest?.('button')) return;
      e.preventDefault();
      e.stopPropagation();
      if (key === 'Escape') return onClose();
      const wanted = targetOption ?? activeRef.current ?? selected;
      if (offset) {
        const current = items.findIndex((item) => item.id === wanted);
        const index = current < 0 ? (offset > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, current + offset));
        const id = items[index]?.id;
        select(id);
        if (targetOption && id) optionElement(id)?.focus();
      } else if (!e.repeat) execute(wanted);
    },
  });

  useEffect(() => {
    if (open) {
      setQuery('');
      select('home');
      (inputRef.current ?? dialogRef.current?.querySelector<HTMLInputElement>('input'))?.focus();
    }
  }, [open]);
  useLayoutEffect(() => {
    if (!open || !selected) return;
    if (activeRef.current === undefined) select(selected);
    optionElement(selected)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, selected]);

  if (!open) return null;
  return renderOverlayPortal(
    <div data-stelaxis-overlay className="fixed inset-0 z-[80] flex items-start justify-center pt-[12vh] px-3 bg-[var(--stelaxis-overlay-scrim)] backdrop-blur-sm"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal aria-label="命令面板"
        style={{ background: 'var(--stelaxis-surface-elevated)', border: '1px solid var(--stelaxis-border)', boxShadow: 'var(--stelaxis-shadow-md)' }}
        className="w-full max-w-[596px] min-w-0 max-h-[76dvh] flex flex-col rounded-2xl overflow-hidden outline-none">
        <div style={{ borderBottom: '1px solid var(--stelaxis-border)' }} className="px-3 h-12 flex items-center gap-3 shrink-0">
          <Search aria-hidden className="size-4 shrink-0 text-[var(--stelaxis-text-muted)]" />
          <input ref={inputRef} role="combobox" aria-expanded aria-controls={listId}
            aria-activedescendant={items.some((item) => item.id === selected) ? `${listId}-${encodeURIComponent(selected!)}` : undefined}
            aria-label="搜索页面、插件或命令" value={query}
            onChange={(event) => { setQuery(event.target.value); select(undefined); }}
            onFocus={(event) => {
              const from = optionKey(event.relatedTarget);
              const pinned = activeRef.current;
              if (!dialogRef.current?.contains(event.relatedTarget) || !visible(from) || (pinned !== undefined && !visible(pinned))) return;
              select(items.find(isAvailable)?.id);
            }}
            placeholder="搜索数据集、画像、历史或命令"
            className="min-w-0 h-8 flex-1 bg-transparent text-sm rounded-md px-1.5 placeholder:text-[color:var(--stelaxis-text-muted)]" />
          <kbd aria-hidden className="shrink-0 text-xs px-1.5 py-0.5 rounded font-mono bg-[var(--stelaxis-surface-hover)] text-[var(--stelaxis-text-muted)]">Esc</kbd>
        </div>
        <div id={listId} role="listbox" className="flex-1 min-h-0 max-h-[60dvh] overflow-y-auto p-1.5">
          {items.map(({ id, label, detail, icon: I }, index) => {
            const highlighted = id === selected;
            return (
              <button key={id} id={`${listId}-${encodeURIComponent(id)}`} data-spot-id={id} data-spot-idx={index}
                type="button" role="option" aria-selected={highlighted}
                onPointerMove={() => select(id)} onFocus={() => select(id)} onClick={() => execute(id)}
                style={highlighted ? { background: 'var(--stelaxis-surface-hover)' } : undefined}
                className="w-full min-w-0 text-left px-3 py-2.5 rounded-xl flex items-center gap-3 cursor-pointer transition-colors">
                <span aria-hidden className="shrink-0" style={{ color: highlighted ? 'var(--stelaxis-accent)' : 'var(--stelaxis-text-secondary)' }}><I className="size-4" /></span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium break-words">{label}</span>
                  <span className="block text-xs text-[var(--stelaxis-text-secondary)] [overflow-wrap:anywhere]">{detail}</span>
                </span>
                {highlighted && <ArrowRight aria-hidden className="size-3.5 shrink-0 opacity-60" />}
              </button>
            );
          })}
          {!items.length && <p role="status" className="py-8 text-center text-sm text-[var(--stelaxis-text-muted)]">
            {search.loading ? '正在搜索…' : search.failed ? '部分搜索暂不可用' : '没有匹配的命令或插件'}
          </p>}
        </div>
        {search.failed && <div className="flex items-center justify-end border-t border-[var(--stelaxis-border)] px-3 py-2">
          <button type="button" onClick={search.retry} className="rounded-md px-2 py-1 text-xs text-[var(--stelaxis-accent)]">重试搜索</button>
        </div>}
      </div>
    </div>,
  );
};
