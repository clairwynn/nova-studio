import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { apiFetch } from './api.js';
import { useQuery } from '@tanstack/react-query';

export type ThemeMode = 'light' | 'dark' | 'system';

interface ThemeCtxValue {
  mode: ThemeMode;
  resolved: 'light' | 'dark';
  setMode: (m: ThemeMode, persistToServer?: boolean) => void;
}

const ThemeCtx = createContext<ThemeCtxValue>({
  mode: 'light',
  resolved: 'light',
  setMode: () => {},
});

export function useTheme(): ThemeCtxValue {
  return useContext(ThemeCtx);
}

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [mode, setModeState] = useState<ThemeMode>(() => {
    let saved: string | null = null;
    try { saved = localStorage.getItem('stelaxis.theme'); } catch { /* Use the system choice. */ }
    return saved === 'dark' || saved === 'system' || saved === 'light' ? saved : 'system';
  });
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)').matches : false,
  );

  const activeTheme = useQuery({
    queryKey: ['settings'],
    queryFn: ({ signal }) => apiFetch<{ scopes: { scope: string; values: Record<string, unknown> }[] }>(
      '/api/core/settings', { signal },
    ),
  }).data?.scopes.find(scope => scope.scope === 'core')?.values.theme;
  useEffect(() => {
    if (activeTheme !== 'light' && activeTheme !== 'dark' && activeTheme !== 'system') return;
    setModeState(activeTheme);
    try { localStorage.setItem('stelaxis.theme', activeTheme); } catch { /* Appearance still applies. */ }
  }, [activeTheme]);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const resolved: 'light' | 'dark' = mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;

  useEffect(() => {
    const root = document.documentElement;
    if (resolved === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [resolved]);

  const setMode = useCallback((m: ThemeMode, persistToServer = true) => {
    setModeState(m);
    try { localStorage.setItem('stelaxis.theme', m); } catch { /* Server settings remain available. */ }
    if (persistToServer) {
      apiFetch('/api/core/settings/core', {
        method: 'PUT',
        body: JSON.stringify({ theme: m }),
      }).catch(() => {});
    }
  }, []);

  const value = useMemo<ThemeCtxValue>(() => ({ mode, resolved, setMode }), [mode, resolved, setMode]);
  return <ThemeCtx.Provider value={value}>{children}</ThemeCtx.Provider>;
};
