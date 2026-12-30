import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, AlertTriangle, XCircle, Info, X } from 'lucide-react';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

export interface ToastItem {
  id: number;
  level: ToastLevel;
  title: string;
  detail?: string;
  subject?: string;
}

export function mergeToastItems(items: readonly ToastItem[], incoming: ToastItem): ToastItem[] {
  const unique = items.filter(item => {
    if (incoming.subject && incoming.subject === item.subject && incoming.level === 'success' &&
        (item.level === 'success' || item.level === 'error')) return false;
    return item.level !== incoming.level || item.subject !== incoming.subject ||
      item.title !== incoming.title || item.detail !== incoming.detail;
  });
  const next = [...unique, incoming];
  const recent = new Set(next.filter(item => item.level !== 'error').slice(-2));
  return next.filter(item => item.level === 'error' || recent.has(item));
}

interface ToastCtxValue {
  dismiss: (id: number) => void;
  toast: (level: ToastLevel, title: string, detail?: string, subject?: string) => void;
}

const ToastCtx = createContext<ToastCtxValue>({ toast: () => {}, dismiss: () => {} });

export function useToast(): ToastCtxValue {
  return useContext(ToastCtx);
}

let seq = 1;
const appearance = {
  success: [CheckCircle2, 'green'], warning: [AlertTriangle, 'amber'],
  error: [XCircle, 'red'], info: [Info, 'accent'],
} as const;

function ToastCard({ item, dismiss }: { item: ToastItem; dismiss: (id: number) => void }) {
  const [Icon, color] = appearance[item.level];
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hover || focused;
  const remaining = useRef(item.level === 'warning' ? 6000 : 3000);
  useEffect(() => {
    if (item.level === 'error' || paused) return;
    const started = performance.now();
    const timer = setTimeout(() => dismiss(item.id), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - started));
    };
  }, [item, paused, dismiss]);
  return (
    <div className="stelaxis-toast-card pointer-events-auto flex items-start gap-2.5 min-w-0 px-3 py-2 rounded-xl"
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => setFocused(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}>
      <Icon aria-hidden className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--stelaxis-' + color + ')' }} />
      <div role={item.level === 'error' ? 'alert' : 'status'} className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <div className="text-[13px] font-medium leading-snug">{item.title}</div>
        {item.detail && <div className="mt-1 text-xs max-h-24 overflow-y-auto select-text text-[var(--stelaxis-text-secondary)]">
          {item.detail}
        </div>}
      </div>
      <button type="button" aria-label="关闭通知" onClick={() => dismiss(item.id)}
        className="rounded-md p-1 shrink-0 cursor-pointer text-[var(--stelaxis-text-secondary)] hover:bg-[var(--stelaxis-surface-hover)]">
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [items, setItems] = useState<ToastItem[]>([]);
  const [expanded, setExpanded] = useState(false);
  const dismiss = useCallback((id: number) => setItems(rows => rows.filter(row => row.id !== id)), []);
  const toast = useCallback((level: ToastLevel, title: string, detail?: string, subject?: string) => {
    const incoming = { id: seq++, level, title, detail, subject };
    setItems(rows => mergeToastItems(rows, incoming));
  }, []);
  const value = useMemo(() => ({ toast, dismiss }), [toast, dismiss]);
  const errors = items.filter(item => item.level === 'error').reverse();
  const recent = items.filter(item => item.level !== 'error').reverse();
  const card = (item: ToastItem) => <ToastCard key={item.id} item={item} dismiss={dismiss} />;
  const overflow = errors.length - 4;
  useEffect(() => { if (overflow <= 0) setExpanded(false); }, [overflow]);
  return (
    <ToastCtx.Provider value={value}>
      <div className="h-dvh min-w-0">{children}</div>
      {items.length > 0 && typeof document !== 'undefined' && createPortal(
        <div role="region" aria-label="通知" data-testid="toast-region"
          className="stelaxis-toast-rail fixed top-12 right-4 pointer-events-none grid gap-2">
          {recent.map(card)}
          {overflow > 0 && <div className="stelaxis-toast-card rounded-lg flex items-center justify-between text-xs pointer-events-auto">
            <button type="button" aria-expanded={expanded} onClick={() => setExpanded(x => !x)} className="px-3 py-2 rounded-lg cursor-pointer hover:bg-[var(--stelaxis-surface-hover)]">
              {expanded ? '收起较早的错误' : '还有 ' + overflow + ' 条错误'}</button>
            <button type="button" onClick={() => setItems(rows => rows.filter(row => row.level !== 'error'))}
              className="px-3 py-2 rounded-lg cursor-pointer hover:bg-[var(--stelaxis-surface-hover)]">清空错误</button>
          </div>}
          {errors.slice(0, expanded ? undefined : 4).map(card)}
        </div>, document.body)}
    </ToastCtx.Provider>
  );
};
