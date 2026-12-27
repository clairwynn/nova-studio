import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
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
  const unique = items.filter((item) => {
    if (item.level !== incoming.level || item.subject !== incoming.subject) return true;
    if (incoming.level === 'success' && incoming.subject) return false;
    return item.title !== incoming.title || item.detail !== incoming.detail;
  });
  const candidates = [...unique, incoming];
  const errors = candidates.filter((item) => item.level === 'error').slice(-3);
  const room = 3 - errors.length;
  const others = room > 0 ? candidates.filter((item) => item.level !== 'error').slice(-room) : [];
  const retained = new Set([...errors, ...others].map((item) => item.id));
  return candidates.filter((item) => retained.has(item.id));
}

interface ToastCtxValue {
  toast: (level: ToastLevel, title: string, detail?: string, subject?: string) => void;
}

const ToastCtx = createContext<ToastCtxValue>({ toast: () => {} });

export function useToast(): ToastCtxValue {
  return useContext(ToastCtx);
}

let seq = 1;

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [items, setItems] = useState<ToastItem[]>([]);
  const itemsRef = useRef<ToastItem[]>([]);
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const publish = useCallback((next: ToastItem[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const dismiss = useCallback((id: number) => {
    const t = timersRef.current.get(id);
    if (t) {
      clearTimeout(t);
      timersRef.current.delete(id);
    }
    publish(itemsRef.current.filter((x) => x.id !== id));
  }, [publish]);

  useEffect(() => {
    return () => {
      for (const t of timersRef.current.values()) clearTimeout(t);
      timersRef.current.clear();
    };
  }, []);

  const toast = useCallback(
    (level: ToastLevel, title: string, detail?: string, subject?: string) => {
      const id = seq++;
      const next = mergeToastItems(itemsRef.current, { id, level, title, detail, subject });
      const kept = new Set(next.map((item) => item.id));
      for (const [tid, handle] of timersRef.current.entries()) {
        if (!kept.has(tid)) {
          clearTimeout(handle);
          timersRef.current.delete(tid);
        }
      }
      publish(next);
      if (!kept.has(id)) return;
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        publish(itemsRef.current.filter((item) => item.id !== id));
      }, 4200);
      timersRef.current.set(id, timer);
    },
    [publish],
  );

  return (
    <ToastCtx.Provider value={{ toast }}>
      <div className="h-dvh min-w-0 flex flex-col">
        <div className="flex-1 min-h-0 min-w-0">{children}</div>
        {items.length > 0 && <div role="region" aria-label="通知" data-testid="toast-region"
          className="nova-toast-rail shrink-0 grid gap-2 px-3 py-2 border-t border-[var(--nova-border)] bg-[var(--nova-surface)]">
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
                className="min-w-0 rounded-xl px-3 py-2 flex items-start gap-2.5"  
              >  
                <Icon aria-hidden className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color }} />  
                <div role={item.level === 'error' ? 'alert' : 'status'} className="min-w-0 flex-1 [overflow-wrap:anywhere]">  
                  <div className="text-[13px] font-medium leading-snug">{item.title}</div>  
                  {item.detail ? (  
                    <div className="text-xs mt-0.5" style={{ color: 'var(--nova-text-secondary)' }}>  
                      {item.detail}  
                    </div>  
                  ) : null}  
                </div>  
                <button  
                  type="button"  
                  aria-label="关闭通知"  
                  onClick={() => dismiss(item.id)}  
                  className="rounded-md p-1 shrink-0 text-[var(--nova-text-secondary)] hover:bg-[var(--nova-surface-hover)]"  
                >  
                  <X className="w-3.5 h-3.5" />  
                </button>  
              </div>  
            );
          })}
        </div>}
      </div>
    </ToastCtx.Provider>
  );
};
