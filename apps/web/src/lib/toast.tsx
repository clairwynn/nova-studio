import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { CheckCircle2, AlertTriangle, XCircle, Info, X } from 'lucide-react';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

interface ToastItem {
  id: number;
  level: ToastLevel;
  title: string;
  detail?: string;
}

interface ToastCtxValue {
  toast: (level: ToastLevel, title: string, detail?: string) => void;
}

const ToastCtx = createContext<ToastCtxValue>({ toast: () => {} });

export function useToast(): ToastCtxValue {
  return useContext(ToastCtx);
}

let seq = 1;

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [items, setItems] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = useCallback((id: number) => {
    const t = timersRef.current.get(id);
    if (t) {
      clearTimeout(t);
      timersRef.current.delete(id);
    }
    setItems((prev) => prev.filter((x) => x.id !== id));
  }, []);

  useEffect(() => {
    return () => {
      for (const t of timersRef.current.values()) clearTimeout(t);
      timersRef.current.clear();
    };
  }, []);

  const toast = useCallback(
    (level: ToastLevel, title: string, detail?: string) => {
      const id = seq++;
      setItems((prev) => {
        const next = [...prev.slice(-3), { id, level, title, detail }];
        const kept = new Set(next.map((x) => x.id));
        for (const [tid, handle] of timersRef.current.entries()) {
          if (!kept.has(tid)) {
            clearTimeout(handle);
            timersRef.current.delete(tid);
          }
        }
        return next;
      });
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setItems((prev) => prev.filter((x) => x.id !== id));
      }, 4200);
      timersRef.current.set(id, timer);
    },
    [],
  );

  return (
    <ToastCtx.Provider value={{ toast }}>
      {children}
      <div className="fixed top-12 right-4 z-[90] flex flex-col gap-2 w-80 pointer-events-none">
        {items.map((item) => {
          const Icon =
            item.level === 'success'
              ? CheckCircle2
              : item.level === 'warning'
                ? AlertTriangle
                : item.level === 'error'
                  ? XCircle
                  : Info;
          const color =
            item.level === 'success'
              ? 'var(--nova-green)'
              : item.level === 'warning'
                ? 'var(--nova-amber)'
                : item.level === 'error'
                  ? 'var(--nova-red)'
                  : 'var(--nova-accent)';
          return (
            <div
              key={item.id}
              style={{
                background: 'var(--nova-surface-elevated)',
                border: '1px solid var(--nova-border)',
                boxShadow: 'var(--nova-shadow-md)',
              }}
              className="pointer-events-auto rounded-xl px-3.5 py-2.5 flex items-start gap-2.5"
            >
              <Icon className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color }} />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium leading-snug">{item.title}</div>
                {item.detail ? (
                  <div className="text-[11px] mt-0.5 break-words" style={{ color: 'var(--nova-text-secondary)' }}>
                    {item.detail}
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                aria-label="关闭通知"
                onClick={() => dismiss(item.id)}
                className="opacity-50 hover:opacity-100 p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastCtx.Provider>
  );
};
