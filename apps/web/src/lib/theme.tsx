import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { apiFetch } from './api.js';
import { useEventStream } from './eventStream.js';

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
  const { subscribe } = useEventStream();
  const [mode, setModeState] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('stelaxis.theme');
    return saved === 'dark' || saved === 'system' || saved === 'light' ? saved : 'system';
  });
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)').matches : false,
  );

  // Hydrate theme from SQLite core settings on boot and keep synced on settings.changed
  const syncThemeFromServer = useCallback(() => {
    apiFetch<{ scopes: { scope: string; values: Record<string, unknown> }[] }>('/api/core/settings')
      .then((res) => {
        const core = res.scopes.find((s) => s.scope === 'core');
        const serverTheme = core?.values?.theme;
        if (serverTheme === 'light' || serverTheme === 'dark' || serverTheme === 'system') {
          setModeState(serverTheme);
          localStorage.setItem('stelaxis.theme', serverTheme);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    syncThemeFromServer();
    return subscribe((ev) => {
      if (ev.type === 'settings.changed' && ev.scope === 'core') {
        syncThemeFromServer();
      }
    });
  }, [subscribe, syncThemeFromServer]);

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
    localStorage.setItem('stelaxis.theme', m);
    if (persistToServer) {
      apiFetch('/api/core/settings/core', {
        method: 'PUT',
        body: JSON.stringify({ theme: m }),
      }).catch(() => {});
    }
  }, []);

  return <ThemeCtx.Provider value={{ mode, resolved, setMode }}>{children}</ThemeCtx.Provider>;
};
