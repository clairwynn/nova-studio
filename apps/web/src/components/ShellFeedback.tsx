import React, { useEffect, useState } from 'react';
import { useToast } from '../lib/toast.js';

export function ShellFeedback({ connected }: { connected: boolean }) {
  const [disconnected, show] = useState(false);
  const { toast } = useToast();
  useEffect(() => {
    if (connected) { show(false); return; }
    const timer = window.setTimeout(() => show(true), 750);
    return () => window.clearTimeout(timer);
  }, [connected]);

  useEffect(() => {
    function copy(event: MouseEvent | KeyboardEvent) {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const source = event.target.closest<HTMLElement>('[data-stelaxis-copy]');
      const control = event.target.closest('button,a,input,select,textarea,[role=button],[contenteditable=true]');
      if (!source || (control && control !== source) || source.closest('input,textarea,[contenteditable=true],[inert]')) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (event.repeat || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
      } else if (event.button !== 0 || window.getSelection()?.toString()) return;
      const text = source.dataset.stelaxisCopy;
      if (!text || !text.trim()) return;
      event.preventDefault();
      const fail = () => toast('error', '未能复制', '请选中文字后按 Ctrl+C');
      try {
        void navigator.clipboard.writeText(text).then(() => toast('success', '已复制'), fail);
      } catch { fail(); }
    }
    document.addEventListener('click', copy);
    document.addEventListener('keydown', copy);
    return () => {
      document.removeEventListener('click', copy);
      document.removeEventListener('keydown', copy);
    };
  }, [toast]);

  if (connected || !disconnected) return null;
  return <div role="status" className="px-3 py-1 shrink-0 text-xs text-center border-b"
    style={{ background: 'var(--stelaxis-surface)', color: 'var(--stelaxis-text-secondary)', borderColor: 'var(--stelaxis-border)' }}>
    正在重新连接本机服务，页面数据可能延迟
  </div>;
}
