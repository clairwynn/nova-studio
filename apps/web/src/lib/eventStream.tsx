import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { StelaxisEvent, RunEventRecord } from '@stelaxis/plugin-sdk';
import { getApiBase, sendDesktopNotification } from './desktopBridge.js';
import { useToast } from './toast.js';
import type { PluginsApiResponse } from './hostDiscovery.js';

type EventListener = (event: StelaxisEvent) => void;

interface EventStreamCtxValue {
  connected: boolean;
  subscribe: (listener: EventListener) => () => void;
}

const EventStreamCtx = createContext<EventStreamCtxValue>({
  connected: false,
  subscribe: () => () => {},
});

export function useEventStream(): EventStreamCtxValue {
  return useContext(EventStreamCtx);
}

export const EventStreamProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [connected, setConnected] = useState(false);
  const listenersRef = useRef<Set<EventListener>>(new Set());

  const subscribe = useCallback((listener: EventListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    const url = `${getApiBase()}/api/core/events`;
    let closed = false;
    let hasConnectedOnce = false;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let catalogTimer: ReturnType<typeof setTimeout> | null = null;
    let catalogRevision = 0;

    const refreshCatalog = () => {
      void queryClient.invalidateQueries({ queryKey: ['plugins'] });
      void queryClient.invalidateQueries({ queryKey: ['capabilities'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard-business'] });
    };

    const refreshEnvironment = () => {
      void queryClient.cancelQueries({ queryKey: ['desktop-environment'] });
      void queryClient.invalidateQueries({ queryKey: ['desktop-environment'] });
    };

    const connect = () => {
      if (closed) return;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      const stream = new EventSource(url);
      es = stream;
      stream.addEventListener('connected', () => {
        if (closed || es !== stream) return;
        setConnected(true);
        catalogRevision = 0;
        // Bootstrap again after the stream is subscribed so a transition before connection cannot be missed.
        void queryClient.cancelQueries({ queryKey: ['plugins'] });
        void queryClient.cancelQueries({ queryKey: ['capabilities'] });
        void queryClient.cancelQueries({ queryKey: ['dashboard-business'] });
        refreshCatalog();
        if (hasConnectedOnce) {
          refreshEnvironment();
          queryClient.invalidateQueries({ queryKey: ['runs'] });
          queryClient.invalidateQueries({ queryKey: ['settings'] });
          queryClient.invalidateQueries({ queryKey: ['datasets'] });
        }
        hasConnectedOnce = true;
      });
      stream.addEventListener('stelaxis', (ev) => {
        if (closed || es !== stream) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as StelaxisEvent;
          if (parsed.type === 'plugin.changed') {
            if (!Array.isArray(parsed.plugins)) return;
            if (typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision)) {
              if (parsed.revision <= catalogRevision) return;
              catalogRevision = parsed.revision;
            }
            void queryClient.cancelQueries({ queryKey: ['plugins'] });
            void queryClient.cancelQueries({ queryKey: ['capabilities'] });
            void queryClient.cancelQueries({ queryKey: ['dashboard-business'] });
            queryClient.setQueryData<PluginsApiResponse>(['plugins'], { plugins: parsed.plugins });
            if (catalogTimer) clearTimeout(catalogTimer);
            catalogTimer = setTimeout(() => {
              catalogTimer = null;
              refreshCatalog();
              refreshEnvironment();
              void queryClient.invalidateQueries({ queryKey: ['settings'] });
            }, 100);
          } else if (parsed.type === 'workflow.queue.updated' || parsed.type === 'compute.changed' || parsed.type === 'storage.cache.changed') {
            void queryClient.invalidateQueries({ queryKey: ['dashboard-business'] });
          } else if (parsed.type === 'run.updated') {
            queryClient.invalidateQueries({ queryKey: ['runs'] });
            queryClient.invalidateQueries({ queryKey: ['run-detail', parsed.run.id] });
          } else if (parsed.type === 'run.log') {
            queryClient.setQueryData(
              ['run-detail', parsed.runId],
              (prev: { run: unknown; logs: RunEventRecord[] } | undefined) => {
                if (!prev) return prev;
                if (prev.logs.some((l) => l.seq === parsed.entry.seq)) return prev;
                return { ...prev, logs: [...prev.logs, parsed.entry].slice(-600) };
              },
            );
          } else if (parsed.type === 'settings.changed') {
            queryClient.invalidateQueries({ queryKey: ['settings'] });
            refreshEnvironment();
          } else if (parsed.type === 'dataset.changed') {
            queryClient.invalidateQueries({ queryKey: ['datasets'] });
          } else if (parsed.type === 'notification') {
            toast(parsed.level, parsed.title, parsed.body);
            sendDesktopNotification(parsed.title, parsed.body);
          }
          for (const fn of listenersRef.current) {
            try {
              fn(parsed);
            } catch {
              // isolate plugin subscriber errors
            }
          }
        } catch {
          // ignore malformed SSE frame
        }
      });
      stream.onerror = () => {
        if (closed || es !== stream) return;
        setConnected(false);
        stream.close();
        es = null;
        if (!closed && !retryTimer) {
          retryTimer = setTimeout(connect, 2500);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (catalogTimer) clearTimeout(catalogTimer);
      es?.close();
    };
  }, [queryClient, toast]);

  return (
    <EventStreamCtx.Provider value={{ connected, subscribe }}>{children}</EventStreamCtx.Provider>
  );
};
