import { useCallback, useEffect, useRef, useState } from 'react';
import { cancelDesktopQuit, getDesktopQuitRequest, onDesktopQuitRequested } from '../lib/desktopBridge.js';
import { useToast } from '../lib/toast.js';
import type { QuitGuardModalProps } from './QuitGuardModal.js';

export function QuitGuardEntry({ onActiveChange }: Pick<QuitGuardModalProps, 'onActiveChange'>) {
  const [Guard, setGuard] = useState<typeof import('./QuitGuardModal.js').QuitGuardModal>();
  const consumer = useRef<(() => void) | undefined>(undefined);
  const queued = useRef<string | null>(null);
  const active = useRef(onActiveChange);
  active.current = onActiveChange;
  const { toast } = useToast();

  const subscribeToQuit = useCallback(async (handler: () => void) => {
    consumer.current = handler;
    const request = queued.current;
    queued.current = null;
    if (request && request === getDesktopQuitRequest()) handler();
    return () => { if (consumer.current === handler) consumer.current = undefined; };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let loading = false;
    void onDesktopQuitRequested(() => {
      if (disposed) return;
      if (consumer.current) { consumer.current(); return; }
      queued.current = getDesktopQuitRequest();
      active.current?.(true);
      if (loading) return;
      loading = true;
      void import('./QuitGuardModal.js').then(({ QuitGuardModal }) => {
        if (!disposed) setGuard(() => QuitGuardModal);
      }).catch(() => {
        if (disposed) return;
        loading = false;
        queued.current = null;
        void cancelDesktopQuit();
        active.current?.(false);
        toast('error', '退出检查未加载', '请重新发起退出。');
      });
    }).then(stop => { if (disposed) stop(); else unlisten = stop; }).catch(() => undefined);
    return () => { disposed = true; unlisten?.(); };
  }, [toast]);

  return Guard ? <Guard withRunSnapshot onActiveChange={onActiveChange} subscribeToQuit={subscribeToQuit} /> : null;
}
