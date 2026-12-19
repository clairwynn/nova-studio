import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search, ArrowRight, Sun, Moon, Puzzle, Settings, LayoutGrid } from 'lucide-react';
import type { PluginDescriptor } from '@nova/plugin-sdk';
import { useTheme } from '../lib/theme.js';

interface SpotlightItem {
  id: string;
  label: string;
  subtitle: string;
  icon: React.ReactNode;
  action: () => void;
}

export const SpotlightModal: React.FC<{
  open: boolean;
  onClose: () => void;
  plugins: PluginDescriptor[];
  onNavigate: (path: string) => void;
  onScanPlugins: () => void;
}> = ({ open, onClose, plugins, onNavigate, onScanPlugins }) => {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const { resolved, setMode } = useTheme();

  useEffect(() => {
    if (open) {
      setQuery('');
      setIndex(0);
    }
  }, [open]);

  const items = useMemo<SpotlightItem[]>(() => {
    const base: SpotlightItem[] = [
      {
        id: 'nav-home',
        label: '工作室总控台',
        subtitle: '查看活跃云卡、运行中任务与快捷入口',
        icon: <LayoutGrid className="w-4 h-4" />,
        action: () => onNavigate('/'),
      },
      ...plugins
        .filter((p) => p.status === 'active')
        .flatMap((p) =>
          p.manifest.contributes.navItems.map((nav) => ({
            id: `plugin-${p.manifest.id}-${nav.id}`,
            label: nav.label,
            subtitle: `${p.manifest.name} · ${nav.description || p.manifest.description}`,
            icon: <Puzzle className="w-4 h-4" />,
            action: () => onNavigate(nav.path),
          })),
        ),
      {
        id: 'nav-plugins',
        label: '插件中心',
        subtitle: '扫描、热安装、启用/停用或重载动态插件',
        icon: <Puzzle className="w-4 h-4" />,
        action: () => onNavigate('/plugins'),
      },
      {
        id: 'nav-settings',
        label: '系统设置',
        subtitle: '管理全局路径、HF Token 与各插件独立设置',
        icon: <Settings className="w-4 h-4" />,
        action: () => onNavigate('/settings'),
      },
      {
        id: 'cmd-scan',
        label: '立即扫描外部插件目录',
        subtitle: '热发现 plugins/ 与 data/user-plugins/ 中的新插件',
        icon: <Puzzle className="w-4 h-4" />,
        action: () => onScanPlugins(),
      },
      {
        id: 'cmd-theme',
        label: resolved === 'light' ? '切换为深空暗黑主题' : '切换为 Apple 浅色极简主题',
        subtitle: '立即切换全局桌面外观',
        icon: resolved === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />,
        action: () => setMode(resolved === 'light' ? 'dark' : 'light'),
      },
    ];
    const q = query.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (i) => i.label.toLowerCase().includes(q) || i.subtitle.toLowerCase().includes(q),
    );
  }, [plugins, query, resolved, onNavigate, onScanPlugins, setMode]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (items.length > 0) setIndex((i) => Math.min(items.length - 1, i + 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setIndex((i) => Math.max(0, i - 1));
      } else if (e.key === 'Enter' && items[index]) {
        e.preventDefault();
        items[index]!.action();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, items, index, onClose]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[index]?.scrollIntoView({ block: 'nearest' });
  }, [open, index]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-start justify-center pt-[14vh] px-4 bg-black/20 backdrop-blur-[3px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          background: 'var(--nova-surface-elevated)',
          border: '1px solid var(--nova-border)',
          boxShadow: 'var(--nova-shadow-md)',
        }}
        className="w-full max-w-[560px] rounded-2xl overflow-hidden"
      >
        <div
          style={{ borderBottom: '1px solid var(--nova-border)' }}
          className="px-4 h-12 flex items-center gap-3"
        >
          <Search className="w-4 h-4 flex-shrink-0" style={{ color: 'var(--nova-text-muted)' }} />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索功能、插件页面或快捷操作..."
            className="w-full bg-transparent text-[14px] outline-none placeholder:text-[color:var(--nova-text-muted)]"
          />
          <kbd
            style={{ background: 'var(--nova-surface-hover)', color: 'var(--nova-text-muted)' }}
            className="text-[11px] px-1.5 py-0.5 rounded font-mono"
          >
            ESC
          </kbd>
        </div>
        <div className="max-h-[340px] overflow-y-auto p-1.5">
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--nova-text-muted)' }}>
              没有匹配的命令或插件
            </div>
          ) : (
            items.map((item, idx) => {
              const selected = idx === index;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  onMouseEnter={() => setIndex(idx)}
                  onClick={() => {
                    item.action();
                    onClose();
                  }}
                  style={selected ? { background: 'var(--nova-surface-hover)' } : undefined}
                  className="w-full text-left px-3 py-2.5 rounded-xl flex items-center gap-3 transition-colors cursor-pointer"
                >
                  <span style={{ color: selected ? 'var(--nova-accent)' : 'var(--nova-text-secondary)' }}>
                    {item.icon}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium truncate">{item.label}</div>
                    <div className="text-[11px] truncate" style={{ color: 'var(--nova-text-secondary)' }}>
                      {item.subtitle}
                    </div>
                  </div>
                  {selected ? <ArrowRight className="w-3.5 h-3.5 opacity-60" /> : null}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
