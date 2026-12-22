import React, { useEffect, useId, useRef, useState } from 'react';
import { Search, ArrowRight, Sun, Moon, Puzzle, Settings, LayoutGrid } from 'lucide-react';
import type { PluginDescriptor } from '@nova/plugin-sdk';
import { useOverlayLayer } from '@nova/ui';
import { summarizeDescription } from '../lib/hostDiscovery.js';
import { useTheme } from '../lib/theme.js';

type Icon = React.ComponentType<{ className?: string }>;
type Item = [string, string, string, Icon, () => void];

const spotIdx = (n: unknown) => {
  const r = (n as { closest?: (s: string) => { getAttribute?: (k: string) => string | null } | null })?.closest?.('[data-spot-idx]')?.getAttribute?.('data-spot-idx');
  return r ? +r : -1;
};

export const SpotlightModal: React.FC<{
  open: boolean;
  onClose: () => void;
  plugins: PluginDescriptor[];
  onNavigate: (path: string) => void;
  onScanPlugins: () => void;
}> = ({ open, onClose, plugins, onNavigate, onScanPlugins }) => {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const idxRef = useRef(0);
  const lid = useId();
  const { resolved, setMode } = useTheme();
  const light = resolved === 'light';
  const setIdx = (n: number) => ((idxRef.current = n), setIndex(n));
  const q = query.trim().toLowerCase();
  const items = ([
    ['h', '总控台', '查看任务与主线入口', LayoutGrid, () => onNavigate('/')],
    ...plugins.flatMap<Item>((p) => {
      const m = p.manifest;
      return p.status !== 'active' || p.enabled === false ? [] : m.contributes.navItems.map((n): Item => {
        const d = summarizeDescription(n.description?.trim() || m.description, 18).short;
        return [`${m.id}:${n.id}`, n.label, d ? `${m.name} · ${d}` : m.name, Puzzle, () => onNavigate(n.path)];
      });
    }),
    ['p', '插件中心', '管理与筛选插件', Puzzle, () => onNavigate('/plugins')],
    ['s', '系统设置', '路径、密钥与自检', Settings, () => onNavigate('/settings')],
    ['c', '扫描外部插件', '发现目录中的新插件', Puzzle, onScanPlugins],
    ['t', `切换${light ? '深' : '浅'}色主题`, '切换界面外观', light ? Moon : Sun, () => setMode(light ? 'dark' : 'light')],
  ] as Item[]).filter((it) => !q || `${it[1]}\n${it[2]}`.toLowerCase().includes(q));
  const clamp = (n: number) => Math.max(0, Math.min(items.length - 1, n));
  const safe = clamp(index);

  useOverlayLayer({
    open,
    containerRef: dialogRef,
    onKeyDown(e) {
      if (e.isComposing || e.keyCode === 229) return;
      const k = e.key;
      const d = k === 'ArrowDown' ? 1 : k === 'ArrowUp' ? -1 : 0;
      if (k !== 'Escape' && !d && k !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      if (k === 'Escape') return onClose();
      if (!items.length) return;
      const bi = spotIdx(document.activeElement);
      if (d) {
        const n = clamp(clamp(bi < 0 ? idxRef.current : bi) + d);
        setIdx(n);
        if (bi >= 0) (dialogRef.current?.children[1]?.children[n] as HTMLElement | undefined)?.focus?.();
      } else if (!e.repeat) {
        const p = items[spotIdx(e.target)] ?? items[bi] ?? items[clamp(idxRef.current)];
        if (p) (p[4](), onClose());
      }
    },
  });

  useEffect(() => {
    if (open) {
      setQuery('');
      setIdx(0);
      dialogRef.current?.querySelector?.('input')?.focus?.();
    }
  }, [open]);

  useEffect(() => {
    open && dialogRef.current?.children[1]?.children[safe]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, safe, items.length]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[80] flex items-start justify-center pt-[14vh] px-3 bg-black/20 backdrop-blur-sm" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal
        aria-label="命令面板"
        style={{ background: 'var(--nova-surface-elevated)', border: '1px solid var(--nova-border)', boxShadow: 'var(--nova-shadow-md)' }}
        className="w-full max-w-[560px] min-w-0 max-h-[76vh] flex flex-col rounded-2xl overflow-hidden outline-none"
      >
        <div style={{ borderBottom: '1px solid var(--nova-border)' }} className="px-3 h-12 flex items-center gap-3 shrink-0">
          <Search aria-hidden className="size-4 shrink-0" style={{ color: 'var(--nova-text-muted)' }} />
          <input
            role="combobox"
            aria-expanded
            aria-controls={lid}
            aria-activedescendant={items[safe] ? `${lid}-${safe}` : undefined}
            aria-label="搜索页面、插件或命令"
            value={query}
            onFocus={() => setIdx(0)}
            onChange={(e) => (setQuery(e.target.value), setIdx(0))}
            placeholder="搜索页面、插件或命令..."
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-[color:var(--nova-text-muted)]"
          />
          <kbd aria-hidden style={{ background: 'var(--nova-surface-hover)', color: 'var(--nova-text-muted)' }} className="shrink-0 text-[11px] px-1.5 py-0.5 rounded font-mono">Esc</kbd>
        </div>
        <div id={lid} role="listbox" className="flex-1 min-h-0 max-h-[340px] overflow-y-auto p-1.5">
          {items.length ? items.map(([id, label, sub, I, run], idx) => {
            const sel = idx === safe;
            return (
              <button
                key={id}
                id={`${lid}-${idx}`}
                data-spot-idx={idx}
                type="button"
                role="option"
                aria-selected={sel}
                onMouseEnter={() => setIdx(idx)}
                onFocus={() => setIdx(idx)}
                onClick={() => (run(), onClose())}
                style={sel ? { background: 'var(--nova-surface-hover)' } : undefined}
                className="w-full min-w-0 text-left px-3 py-2.5 rounded-xl flex items-center gap-3 cursor-pointer"
              >
                <span aria-hidden className="shrink-0" style={{ color: sel ? 'var(--nova-accent)' : 'var(--nova-text-secondary)' }}><I className="size-4" /></span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium truncate">{label}</div>
                  <div className="text-[11px] truncate" style={{ color: 'var(--nova-text-secondary)' }}>{sub}</div>
                </div>
                {sel && <ArrowRight aria-hidden className="size-3.5 shrink-0 opacity-60" />}
              </button>
            );
          }) : (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--nova-text-muted)' }}>没有匹配的命令或插件</div>
          )}
        </div>
      </div>
    </div>
  );
};
